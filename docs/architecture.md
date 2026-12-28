# Architecture

`opencode-free-swarm` is an **external** orchestrator: a single Bun/TypeScript
process that drives real `opencode serve` instances ("lanes") over HTTP and owns
all git worktree/branch/merge operations itself. It is not an OpenCode plugin
and does not rely on native subagents, except optionally in single-lane
`shared` mode where sessions are created on the already running service.

## Process model

```
swarm CLI (Bun)
│
├─ reads .swarm/config.json, .swarm/state.db (bun:sqlite)
├─ owns rotation lock (.swarm/rotation.lock) and stops/restarts
│  opencode-unlimited-guard.service for the duration of the run
│
├─ lane-1: opencode serve 127.0.0.1:<port>   (own XDG_* dirs, own egress)
├─ lane-2: opencode serve 127.0.0.1:<port>   ...
│
├─ integration worktree: .swarm/worktrees/<runId>/integration  (branch swarm/<runId>)
└─ task worktrees:       .swarm/worktrees/<runId>/<taskId>     (branch swarm/<runId>-task-<taskId>)
```

Sessions created in the lanes are ordinary OpenCode sessions, so the standard
OpenCode web/TUI can still be used against the shared service (`--shared` mode)
or against a lane URL/password printed in `lane.json` / `events.jsonl` while a
spawned lane is alive.

### Lane isolation

Spawned lanes use `opencode serve --hostname <lanes.listenHost> --port <port>`
with a clean environment: `OPENCODE_*` variables and proxy variables from the
parent are stripped, and `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`
and `XDG_CACHE_HOME` point inside `.swarm/runs/<runId>/lanes/<laneId>/`. Each
lane therefore has its own config (no user MCP servers such as the AWS MCP, no
user plugins), its own SQLite database and its own log
(`lanes/<laneId>/data/opencode/log/opencode.log`).

OpenCode 2.6 does not accept `OPENCODE_API_KEY` for the `opencode` provider:
setting it leaves `/api/model` empty. Instead, the orchestrator performs a
two-phase boot:

1. start the lane server once so it creates `data/opencode/opencode.db`,
2. stop it, copy the active `credential` rows with
   `integration_id = 'opencode'` from the main `~/.local/share/opencode/opencode.db`
   into the lane DB (read-only open of the main DB),
3. restart the lane server and wait for it to print `server listening on ...`
   and `server password ...`.

The password is used for HTTP Basic auth (`opencode:<password>`) and the lane
is recorded in `.swarm/runs/<runId>/lanes/<laneId>/lane.json` (URL, PID, port,
proxy, version). The orchestrator stops lanes on exit/interrupt (process group
SIGTERM, then SIGKILL) and `swarm stop` cleans up leftover lane PIDs.

Binary resolution (`resolveOpenCodeBin`): `lanes.opencodeBin` → `SWARM_OPENCODE_BIN`
→ `/usr/bin/opencode` → managed real binary → `opencode` on `PATH`. Shell
wrappers (e.g. rotation wrappers detected by name/content) are flagged and
avoided because they can hang when spawned non-interactively.

### Lane modes

| `lanes.mode` | Behaviour |
|---|---|
| `spawn` (default) | Start `lanes.count` isolated `opencode serve` processes; one optional proxy per lane (`lanes.proxies[i]` is exported as `HTTP(S)_PROXY`/`ALL_PROXY` with `NO_PROXY=127.0.0.1,localhost,::1`). |
| `shared` | One lane connected to the already running local OpenCode service (`sharedUrl`/`sharedPassword` override; otherwise discovered from `~/.local/state/opencode/service.json`). Shares the host egress bucket. |
| `external` | Connect to already running servers listed in `lanes.externals[{url,password,proxy?}]`, up to `lanes.count`. |

For network namespaces, `lanes.laneExec[i]` is an exec prefix such as
`["ip","netns","exec","swarm-lane-1"]`, `lanes.listenHost` can be `0.0.0.0` and
`lanes.connectHosts[i]` tells the orchestrator which address to use for the
lane URL.

## Run lifecycle

1. **Validate & filter.** Load config (defaults + `.swarm/config.json` +
   CLI overrides), validate, apply privacy filter. Disallowed models are
   dropped with a warning; a role with no allowed model aborts the run. A
   one-shot run lock (`.swarm/lock`) prevents concurrent runs in one repo.
2. **Base checks.** Resolve the repository, base branch (config/CLI or current
   branch) and base SHA. Refuse to run with uncommitted changes to tracked
   files. Add `.swarm/` and `node_modules/` to `.git/info/exclude` so
   orchestrator state and dependency installs never pollute diffs.
3. **Rotation ownership.** If `rotation.lockGuard` is true, stop
   `rotation.guardUnit` if active, write `.swarm/rotation.lock`, and restart
   the unit on release. See "Quota & rotation".
4. **Start lanes.** Create lanes in parallel; a lane that fails to start is
   recorded as a warning. If none start, the run fails.
5. **Plan.** Unless `--tasks <file>` is given, a planner turn on the `plan`
   agent (read-only, offline) receives the goal, tracked file list (up to
   `planner.includeFiles`), manifest summary and `planner.maxTasks`. Output
   must be JSON; it is extracted, validated (`validateTasks`: unique ids,
   non-empty `touches`, known `dependsOn`, acyclicity, role in
   `coder|tester`) and repaired up to `planner.repairAttempts` times.
   `tasks.json` is written to the run directory and tasks are persisted in
   `state.db`. With `--dry-plan` (or `swarm plan`) the run stops here with
   status `planned`.
6. **Integration branch.** A worktree/branch `swarm/<runId>` is created at the
   base SHA.
7. **Execute DAG.** A scheduler loop repeatedly:
   - marks dependents of failed/blocked tasks as `blocked`;
   - starts pending tasks whose dependencies are all `merged`, up to
     `maxParallelTasks` active tasks, skipping tasks whose `touches` overlap
     an active task (`touchesOverlap`);
   - waits for state changes (or 400 ms).

   Each task runs its own pipeline in a fresh worktree branched from the
   current integration head at start time:

   ```
   coder/tester turn (build agent, model picked by attempt)
        │
        ├─ stage all, require ≥1 changed file
        ├─ scope check: every changed path must match `touches`, none protected
        ├─ test integrity check (when enabled): no removed test files/tests/assertions
        │     └─ on violation: reset worktree to base, feed reason back, retry
        ├─ commit "swarm(<id>): <title> (attempt N)"
        ├─ local gates (install deps if needed, then typecheck/lint/test)
        │     └─ on failure: feed gate output back, retry
        ├─ independent review (plan agent, different model family)
        │     ├─ reject / invalid verdict: feed issues back, retry
        │     └─ approve (or reviewer unavailable with required=false)
        └─ enqueue merge stage (serialized)
   ```

   **Retry budget.** `attempts` counts every coder/tester turn and every
   resolver turn for a task; the maximum is `1 + maxRetriesPerTask` (default
   3). Feedback from previous attempts is included in the next coder prompt
   (last 3 entries, truncated). Scope violations and test tampering reset the
   worktree to the task base; gate and review failures keep the working tree
   (the coder sees the previous state plus feedback) and continue with the
   next attempt.

8. **Merge queue.** The merge stage is serialized with a promise chain. For
   the task branch it attempts `git merge --no-ff` into the integration
   worktree:
   - **clean merge + integration gates pass** → task is `merged`, the merge
     commit is recorded, the task worktree and branch are removed;
   - **merge conflict or integration gates fail** → integration is reset to
     its pre-merge SHA, the integration branch is merged into the *task*
     worktree, a resolver turn on the `build` agent is run there, and its
     changes are committed.
   - Resolver output is validated: no protected paths, no weakened/deleted
     tests (when integrity checks are on), local gates must pass. The task
     branch is then retried in the merge queue. Resolver turns consume the
     same retry budget; when exhausted the task is marked `failed` and its
     worktree/branch are cleaned up.
   - If all retries are consumed by merge problems the task fails; its
     dependents become `blocked`. Tasks that already merged stay in the
     integration branch.

9. **Final gates & autopilot.** If any task merged, the full gate suite runs
   once more on the integration head. Only when there is no failure, no
   interruption and every task merged does autopilot attempt
   `git merge --ff-only swarm/<runId>` on the base branch. Autopilot is skipped
   with a warning if the repository is not currently on the base branch, the
   tracked files are dirty, or fast-forward is impossible (`autopilotNote` in
   the summary). `swarm/<runId>` is left in place as a reference; task branches
   and all worktrees are removed.
10. **Report & cleanup.** `report.md`, `summary.json`, `tasks.json` and
    `events.jsonl` are written under `.swarm/runs/<runId>/`; state is finalized
    in `state.db`; lanes are stopped; the rotation lock is released (guard
    restarted); the run lock is removed. Status is `succeeded`, `failed`,
    `interrupted` or `planned`.

## Task model and contracts

A task is `{id, title, description, touches[], acceptance[], dependsOn[], role}`.
`role` is `coder` (default) or `tester`.

- **touches** is a file-ownership contract: repo-relative literal paths or
  globs (`Bun.Glob` semantics; `src/lib` also matches files beneath `src/lib/`).
  The scope check runs against `git diff --cached --name-status` relative to the
  task base, so anything the worker changed — including dependency lockfiles
  the worker produced — must be inside the contract. Allow a lockfile pattern
  explicitly when a task legitimately updates dependencies.
- **Protected paths** are always rejected: `.swarm/**`, `.git/**`, and nested
  `.git` entries. `README.md`, `package.json` etc. are only rejected if they
  are outside the task's `touches`.
- **Overlap detection** is conservative: two tasks are not scheduled
  concurrently if their `touches` patterns *might* overlap (identical literal,
  one pattern's static prefix covers the other, or a glob segment match).
  Shared files (barrel `index.ts`, config, lockfiles) should therefore be
  assigned to one task or ordered with `dependsOn`.
- **Test integrity** is heuristic (added/removed `test`/`it`/`describe` blocks
  and `expect`/`assert` calls in the diff): adding tests/assertions is allowed,
  removing tests or assertions without replacements fails the attempt.
  Deleted or modified test files are checked; new test files are fine. Set
  `gates.detectTestIntegrity: false` or `gates.allowTestEdits: true` to relax
  it. This is a guardrail against accidental/lazy test weakening, not a proof.
- **Gates** run independently of the model. With empty `gates.commands`,
  detection picks `typecheck`/`type-check`/`types`, `lint`, `test`/`test:unit`
  from `package.json` (using the lockfile's package manager), plus
  `go test ./...`, `cargo test --quiet`, `python3 -m pytest -q` when the
  respective project markers exist. `no-op`/`no test specified` scripts are
  ignored. When `gates.autoInstall` is true and a JS/TS project has
  dependencies but no `node_modules` in the worktree, the matching frozen
  install command runs first (`bun install --frozen-lockfile`, `pnpm`, `yarn`,
  `npm ci`/`npm install`). `CI=1`, `NO_COLOR=1` and `gates.env` are applied;
  each command has `gates.timeoutMs` (or per-command timeout).
- **Workers are allowed network access and dependency installs** ("broader
  autonomy"): the `build` agent keeps `shell`/`edit` permissions with a deny
  list rather than a whitelist. Guardrails are the scope/test/gate checks plus
  permission rules (below).

### Agents and permissions

- **Planner/reviewer** run with the built-in `plan` agent and session
  permissions denying `shell`, `edit`, `webfetch`, `websearch`, `subagent`,
  `external_directory`, and reads of `*.env`/`*.env.*`. They only see the
  prompt (repo file list for planning; changed files + diff for review).
- **Coder/tester/resolver** run with the built-in `build` agent and deny rules
  for: `sudo *`, `git push`/`git push *`, `rm -rf /*`/`rm -fr /*`, `mkfs*`,
  `dd if=* of=/dev/*`, `shutdown *`, `reboot *`; edits to `.swarm/*` and
  `.git/*`; reads of `*.env`, `*.env.*` (except `*.env.example`), `~/.ssh/*`,
  `~/.aws/*`, `~/.config/opencode/*`, `~/.local/share/opencode/*`.

These session-level rules are appended to the agent's own rules; OpenCode
evaluates the last matching rule (so the explicit `allow` for
`*.env.example` wins over the `*.env.*` deny). Permission requests that still
reach `ask` are rejected by `HttpLane` and recorded as events.

### Prompts and markers

Every prompt starts with machine-readable markers used for event logs and
tests: `[ROLE:planner]`, `[ROLE:coder] [TASK:T1] [ATTEMPT:2]`,
`[ROLE:reviewer] [TASK:T1]`, `[ROLE:resolver] [TASK:T1] [ATTEMPT:1]`. The coder
prompt includes the task, touches, acceptance criteria, previous feedback and
rules; the reviewer prompt includes the task, changed files and diff (truncated
to `review.maxDiffChars`); the resolver prompt includes the conflict files
and/or failing gate output.

## Models, routing and privacy

`FREE_MODELS` in `src/models.ts` is a deliberately static, conservative catalog
of free OpenCode models with family and retention metadata (none, logs, train,
30-day). Only `opencode/deepseek-v4.1-flash-free` and
`opencode/hy4-flash-free` are marked zero-retention. Unknown models are never
allowed in `zero-retention` mode.

- `privacy: "zero-retention"` (default) filters every role's model list to
  documented zero-retention free models. `privacy: "open"` allows any model
  reference listed in `models`.
- Routing (`ModelRouter.pick`) rotates the configured list by attempt:
  `index = (attempt - 1) % list.length`. Reviewer picks add
  `avoidFamily = modelFamily(coderModel)`, preferring a different model family
  from the coder when one is configured.
- Model references are `providerID/modelID` with an optional `#variant` suffix.
- Requests are counted from the lane's message list: each assistant message
  (including tool-call steps) counts as one request; tokens come from the
  message `tokens` object.

## Quota detection, parking and rotation

Free-limit and rate-limit conditions are detected in two ways:

1. **Structured errors** on a failed turn (`Session.StructuredError` with type,
   message, status, response body, `retryAfterMs`). `classifyStructuredError`
   returns `{quota, kind, ...}`: HTTP 429 (or text `rate limit`, `too many
   requests`) → `rate-limit`; text `free usage limit`, `usage limit reached`,
   `out of usage`, `insufficient credits`, `payment required`, `quota
   exceeded` → `free-limit`; HTTP 402/403 with quota text → `free-limit`.
2. **Lane log watcher**: each spawned lane tails its own
   `data/opencode/log/opencode.log` for new lines matching the same patterns
   (derived from OpenCode-Unlimited's `log-watch.js`, see
   [oss-review.md](oss-review.md)). `INFO`/`DEBUG`/`TRACE` lines are ignored
   unless they contain an explicit limit phrase. Events seen during a turn are
   drained after the turn; a failed turn with log events counts as a quota
   failure.

When a turn hits quota (`executeTurn`):

1. Record a `quota.hit` event (lane, model, role, kind, text) and a `turns`
   row with status `quota`;
2. park the lane for `rotation.quotaParkMs` (default 15 minutes);
3. if `rotation.command` is set and fewer than `rotation.maxRotationsPerTurn`
   hooks ran for this turn, run the hook with environment variables
   `SWARM_LANE_ID`, `SWARM_LANE_INDEX`, `SWARM_PROXY`, `SWARM_REASON` (timeout
   `hookTimeoutMs`). On success the lane is re-parked for `rotation.cooldownMs`
   (default 5 s) and becomes eligible again; on failure it stays parked for the
   full `quotaParkMs`;
4. retry the turn on another available lane (the failed lane is skipped until
   unparked);
5. if every lane is parked and the next unpark time is farther than
   `rotation.maxQuotaWaitMs`, throw `QuotaExhaustedError` (the task attempt is
   failed with that message). The scheduler continues polling every 400 ms
   while lanes are busy; parked lanes become eligible when their park expires.

`rotation.lockGuard` (default true): while a run is active the orchestrator
stops the host guard unit (`rotation.guardUnit`, default
`opencode-unlimited-guard.service`) if it was active, so two rotators do not
fight over WARP/egress. It writes `.swarm/rotation.lock` with run/pid info and
restarts the unit when the run finishes (including failures and interrupts).
`swarm doctor` reports the guard state and any stale lock.

## Repository state layout

```
.swarm/
├── config.json                 # committed? no — excluded via .git/info/exclude
├── state.db                    # runs, tasks, turns (SQLite WAL)
├── lock                        # active run lock {pid, runId}
├── rotation.lock               # rotation ownership {runId, pid, stoppedUnit}
├── worktrees/<runId>/          # transient; removed at end of run
└── runs/<runId>/
    ├── events.jsonl            # one JSON event per line
    ├── tasks.json              # validated task DAG
    ├── summary.json            # RunSummary
    ├── report.md               # human report
    └── lanes/lane-1/
        ├── lane.json           # url, pid, port, proxy, version, stoppedAt
        ├── server.out          # server stdout/stderr
        ├── data/config/state/cache/   # isolated XDG dirs
        └── data/opencode/log/opencode.log
```

`state.db` tables:

- `runs(id, goal, status, base_branch, integration_branch, created_at,
  updated_at, finished_at, pid, config_json, summary_json, report_path, error)`
- `tasks(run_id, id, title, description, status, role, depends_on, touches,
  acceptance, branch, worktree, base_sha, attempts, model, error, merge_commit,
  files_json, review_json, created_at, updated_at)` — statuses `pending`,
  `running`, `ready_to_merge`, `merging`, `merged`, `failed`, `blocked`.
- `turns(id, run_id, task_id, role, lane_id, model, agent, status, requests,
  tokens_json, duration_ms, error, started_at, created_at)`.

Key event types (`events.jsonl`): `run.started`, `rotation.guard_locked`,
`rotation.guard_restored`, `lane.ready`, `lane.failed`, `lane.credentials`,
`lanes.binary`, `planner.plan`, `planner.invalid`, `planner.dry_run`,
`integration.created`, `task.started`, `task.attempt`, `task.scope_violation`,
`task.test_tamper`, `task.gates_passed`, `task.gates_failed`,
`task.review_approved`, `task.review_rejected`, `task.turn_failed`,
`task.merging`, `task.merged`, `task.failed`, `task.blocked`,
`merge.conflict`, `merge.integration_gates_failed`, `merge.resolver_started`,
`merge.resolver_succeeded`, `merge.resolver_failed`,
`merge.resolver_gates_failed`, `merge.resolver_test_tamper`,
`integration.gates_passed`, `integration.gates_failed`, `autopilot.merged`,
`autopilot.skipped`, `autopilot.failed`, `quota.hit`, `quota.event`,
`rotation.hook`, `rotation.hook_failed`, `turn.complete`, `run.finished`.
All events carry `ts`, `runId`, `type`, `level`, and a human `summary` when
logged via `info`/`warn`/`error`; tool events may add `taskId`, `laneId`,
`model`, `attempt`, etc.

## CLI reference

```
swarm init [--dir <path>] [--force]
swarm doctor [--probe] [--json]
swarm plan "<goal>" | --goal-file <file> [run options]
swarm run  "<goal>" | --goal-file <file> [--tasks <file>] [run options]
swarm status [--run <id>] [--json] [--watch]
swarm stop   [--run <id>] [--force]
swarm logs   [--run <id>] [--follow|-f] [--events <n>] [--json]
swarm help [command]
swarm --version
```

Run options: `--lanes <n>`, `--max-parallel <n>`, `--privacy <mode>`,
`--base-branch <name>`, `--max-retries <n>`, `--rotation-command <cmd>`,
`--autopilot` / `--no-autopilot`, `--review` / `--no-review`,
`--config <file>`, `--run-id <id>`, `--dry-plan`, `--shared`, `--json`,
`--quiet`.

- `init` ensures `.swarm/` and `node_modules/` are in `.git/info/exclude` and
  writes a default `.swarm/config.json` (refuses to overwrite without `--force`).
- `doctor` checks Bun, git, repository/HEAD/worktree cleanliness, exclude
  entries, the OpenCode binary/version, the main credential DB, shared service
  discovery, the rotation guard unit and state, egress tools and configured
  proxies, gate detection and the privacy/model setup. `--probe` starts one
  real isolated lane, lists models, verifies zero-retention models are present
  and sends a tiny read-only prompt to up to 4 configured models, then stops and
  removes the probe lane. Exit code is 0 only if no checks fail (and the probe
  passes when requested).
- `plan` is `run --dry-plan`: runs lanes + planner, writes `tasks.json`, no
  worktree or task execution.
- `run` runs the full pipeline. SIGINT/SIGTERM trigger graceful abort
  (lanes stopped, rotation released, partial state marked `interrupted`);
  a second signal exits immediately with code 130. Exit code: 0 succeeded or
  planned, 130 interrupted, 1 failed.
- `status` reads `state.db` + `runs/<id>` (lanes and last events); `--watch`
  refreshes every 2 s until the run is no longer `running`.
- `stop` sends SIGTERM to the run PID (SIGKILL with `--force` or after 15 s),
  cleans up leftover lane PIDs, marks a still-`running` row as `interrupted`,
  and removes matching/stale `.swarm/lock` and `.swarm/rotation.lock` files.
- `logs` prints formatted or JSON events; `--follow` tails the file until the
  run finishes.

## Configuration reference

`.swarm/config.json` is a JSON object merged deeply over defaults; arrays
replace the defaults. `version` must be `1`.

| Key | Default | Meaning |
|---|---|---|
| `privacy` | `"zero-retention"` | `"zero-retention"` or `"open"` |
| `autopilot` | `true` | fast-forward base branch after a fully green run |
| `maxParallelTasks` | `2` | max concurrent task pipelines |
| `maxRetriesPerTask` | `2` | shared coder/review/merge retry budget (total attempts = 1 + this) |
| `baseBranch` | `null` | base branch; `null` = current branch |
| `worktreeDir` | `".swarm/worktrees"` | worktree root (relative to repo or absolute) |
| `lanes.mode` | `"spawn"` | `spawn`, `shared`, `external` |
| `lanes.count` | `2` | number of spawn lanes (1–16); `shared` supports only 1 |
| `lanes.proxies` | `[]` | per-lane proxy URL (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`) |
| `lanes.opencodeBin` | `null` | path to the real `opencode` binary |
| `lanes.portBase` | `43100` | first port searched for spawned lanes |
| `lanes.listenHost` | `"127.0.0.1"` | `--hostname` passed to `opencode serve` |
| `lanes.connectHosts` | `[]` | per-lane URL host override (e.g. netns veth IPs) |
| `lanes.startupTimeoutMs` | `30000` | time for a lane server to print listen URL + password |
| `lanes.turnTimeoutMs` | `600000` | default timeout per model turn |
| `lanes.pollIntervalMs` | `1000` | message polling interval |
| `lanes.extraEnv` | `{}` | extra env vars for spawned lanes |
| `lanes.laneExec` | `[]` | per-lane exec prefix (e.g. `["ip","netns","exec","swarm-lane-1"]`) |
| `lanes.sharedUrl` / `sharedPassword` | `null` | explicit shared service (else auto-discovered) |
| `lanes.externals` | `[]` | `[{url, password, proxy?}]` for `mode: "external"` |
| `models.planner` | `["opencode/deepseek-v4.1-flash-free"]` | planner model list |
| `models.coder` | `["opencode/deepseek-v4.1-flash-free","opencode/hy4-flash-free"]` | coder list; rotated by attempt |
| `models.tester` | `["opencode/hy4-flash-free","opencode/deepseek-v4.1-flash-free"]` | tester list |
| `models.reviewer` | `["opencode/hy4-flash-free","opencode/deepseek-v4.1-flash-free"]` | reviewer list; avoids coder family |
| `models.resolver` | `["opencode/deepseek-v4.1-flash-free","opencode/hy4-flash-free"]` | resolver list |
| `gates.commands` | `[]` | explicit `[{name, command, timeoutMs?}]`; empty = auto-detect |
| `gates.autoDetect` | `true` | auto-detect gates when `commands` is empty |
| `gates.autoInstall` | `true` | run package install in worktrees lacking `node_modules` |
| `gates.timeoutMs` | `300000` | per-gate/install timeout |
| `gates.allowTestEdits` | `false` | disable test-tamper rejection for modified/deleted tests |
| `gates.detectTestIntegrity` | `true` | enable heuristic test integrity check |
| `gates.env` | `{}` | extra env vars for gate commands |
| `review.enabled` | `true` | run independent reviewer after local gates pass |
| `review.required` | `true` | missing/invalid verdict rejects the attempt; `false` skips with warning |
| `review.maxDiffChars` | `30000` | diff truncation limit for review |
| `planner.maxTasks` | `12` | max tasks planner may produce (1–50) |
| `planner.repairAttempts` | `1` | planner repair turns after invalid JSON/graph |
| `planner.includeFiles` | `150` | tracked files shown to the planner |
| `rotation.lockGuard` | `true` | stop host guard unit while the swarm runs |
| `rotation.guardUnit` | `"opencode-unlimited-guard.service"` | systemd user unit to pause |
| `rotation.command` | `""` | hook shell command run after a quota hit |
| `rotation.hookTimeoutMs` | `120000` | hook timeout |
| `rotation.cooldownMs` | `5000` | re-park time after successful rotation hook |
| `rotation.quotaParkMs` | `900000` | park time for quota-limited lane |
| `rotation.maxQuotaWaitMs` | `60000` | max wait before `QuotaExhaustedError` |
| `rotation.maxRotationsPerTurn` | `4` | hook invocations cap per turn |

CLI overrides applied after loading: `--lanes`, `--max-parallel`, `--privacy`,
`--autopilot`/`--no-autopilot`, `--base-branch`, `--max-retries`,
`--rotation-command`, `--shared`, `--review`/`--no-review`.

## Safety, limits and fair use

- **Autopilot** merges to the base branch with no human review. Gates, scope
  checks, protected paths, test-integrity checks and (by default) independent
  review still apply. Use `--no-autopilot` to leave `swarm/<runId>` for manual
  review/merge.
- **Trust boundary:** models are untrusted. Hard git/merge/commit operations
  happen in the orchestrator, never in the model. Permission rules are a second
  layer (OpenCode enforces them), but are pattern-based; scope/protected/test
  checks run on actual git diffs after the turn.
- **Test integrity is heuristic** (regex counts of test blocks and assertions);
  it catches naive weakening but not rewrites that keep assertion counts while
  changing meaning. Code review and integration gates remain the backstop.
- **Network autonomy:** workers may install dependencies and fetch from the
  network; there is no sandbox beyond the worktree and permission rules. Lanes
  start with clean XDG configs so user MCP servers are not loaded.
- **Rotation / fair use:** each lane starts a separate OpenCode server with its
  own egress only if you configure proxies or netns. Without that all lanes
  share the host egress bucket. Rotating egress to stretch free tiers goes
  against the spirit of flat-rate free plans; expect breakage and use
  responsibly.
- **Privacy:** `zero-retention` is enforced against the static catalog in
  `src/models.ts`; it is not a legal guarantee about provider behaviour. Keep
  the catalog updated if provider policies change.

## Testing

`bun test` runs 53 tests across 5 files without needing network or OpenCode:

- `test/scope.test.ts` — glob normalization/matching, overlap detection,
  scope/protected checks, test integrity heuristics.
- `test/dag.test.ts` — JSON extraction, task validation (duplicates, unknown
  deps, cycles, limits, roles), topo sort, review verdict parsing.
- `test/quota.test.ts` — text/structured error classification, log watcher
  incremental reads.
- `test/config.test.ts` — deep merge, validation, loading, privacy filtering,
  model router rotation/avoidFamily.
- `test/orchestrator.test.ts` — end-to-end with a temporary git fixture repo
  and mock lanes: 3-task DAG, parallel execution, scope-violation rollback,
  review reject/retry, resolver conflict/gate handling through the merge
  queue, autopilot fast-forward, state/report/event assertions, and a quota
  failover test where a 429 parks lane-1 and lane-2 completes the work.

The real lane path is covered by `swarm doctor --probe` (it starts one
isolated `opencode serve`, copies credentials, lists models and sends a tiny
prompt). The full real-model end-to-end run depends on the free model quota
available on the host at the time.

## Known limitations / roadmap

- Quota per `/64` egress bucket is not measured conclusively; the lane/turn
  accounting and `doctor --probe` are the instrumentation for doing so (see
  [phase-0-findings.md](phase-0-findings.md)).
- Autopilot requires fast-forward; if the base branch moved during the run the
  merge is skipped with a warning rather than auto-rebased.
- Version 2.6 of OpenCode's V2 API is the tested target; newer API changes may
  require updating `src/opencode-client.ts`.
- The resolver may touch files outside the task's `touches` for semantic
  integration fixes (intentional), but still may not touch protected paths or
  weaken tests. Its changes are not scope-checked against `touches`.
- Only one swarm run per repository at a time; different repositories can run
  concurrently.
