---
name: OpenCode Free Swarm
description: Plan, run, monitor and stop the external opencode-free-swarm orchestrator in the current git repository using isolated free-model lanes, gates, review and a merge queue. Use when the user asks to use the swarm or opencode-free-swarm for a multi-task implementation goal, or to check, inspect or stop a swarm run.
---

# OpenCode Free Swarm

`opencode-free-swarm` is a deterministic multi-agent orchestrator. It splits a
goal into a task DAG, executes tasks in separate git worktrees on isolated
`opencode serve` lanes with free models, runs gates and an independent review,
and merges through a serialized queue. This skill drives its external CLI; it
does not reimplement the orchestrator in the current session.

Supporting files, relative to this skill's base directory:

- `scripts/swarm` — helper that locates the checkout and Bun, then execs the
  CLI. It honors `SWARM_CLI`, `SWARM_REPO` and `SWARM_BUN`.
- `SKILL.md` — this workflow.

Below, `<skill-dir>` means the absolute skill base directory shown when this
skill is loaded. Run the helper as `bash "<skill-dir>/scripts/swarm" ...`.

## Hard rules

- Start `plan` / `run` only for a concrete goal the user asked to give to the
  swarm. `run` edits code and spends free-model quota.
- The target repository is the current working directory. It must be a git
  repository with at least one commit and a clean tracked worktree. If
  `git status --short` is non-empty, show it and stop; do not commit or stash on
  your own.
- Only one swarm run per repository. Check `status --json` first; if a run is
  already `running`, monitor or stop it instead of starting another.
- While a run is active, do not edit files, commit, switch branches or touch
  `.swarm/` yourself. The orchestrator owns worktrees, branches and the merge
  queue. Do not kill lane or `opencode` processes manually; use `stop`.
- Keep the privacy policy at its default `zero-retention` for private code.
  Never pass `--privacy open` unless the user explicitly asks for it and
  accepts that models may retain or train on the code.
- Keep defaults unless the user requests otherwise: 2 lanes, autopilot on,
  review on. The CLI adds `.swarm/` to `.git/info/exclude` automatically; never
  commit `.swarm/`, worktrees or lane state.
- Do not run `doctor --probe` by default: it starts an isolated lane and sends
  a small prompt. Use it only when diagnosing model/lane problems and the user
  agrees.

## Workflow

### 1. Preflight

Run from the target repository:

```sh
git rev-parse --show-toplevel
git status --short
bash "<skill-dir>/scripts/swarm" status --json
bash "<skill-dir>/scripts/swarm" doctor --json
```

- If this is not a git repository, has no commits, or the worktree is dirty,
  report that and stop.
- `status --json` prints a plain sentence (`No swarm runs found in this
  repository (.swarm/state.db is missing).`) with exit 0 when there is no state
  database yet. Treat that as "no runs", not an error.
- If status shows a run with `run.status == "running"`, report its progress and
  do not launch another run.
- Parse `doctor --json`. If `ok` is false or any check has `status: "fail"`,
  summarize the failing checks and stop. Warnings can be mentioned and the
  workflow may continue.
- `.swarm/config.json` is optional; defaults apply without it. Do not create or
  edit config unless the user asks. A user can customize the repo with
  `swarm init` in the terminal.

### 2. Plan (optional)

To preview the task DAG without executing:

```sh
bash "<skill-dir>/scripts/swarm" plan "<goal>" --json
```

This prints a RunSummary JSON with `status: "planned"`, `tasksTotal`, etc.
Immediately after planning, `status --json` contains `tasks[]` with `id`,
`title`, `touches`, `dependsOn` and `status`. Summarize the plan for the user.
If the user only asked to plan, stop here; if they asked to run, continue.

### 3. Start a run (detached)

`run` blocks until the whole swarm finishes, so never run it in the
foreground. Start it detached, redirecting output to a log outside the repo:

```sh
mkdir -p /tmp/opencode
log="/tmp/opencode/swarm-run-$(date +%s).log"
nohup bash "<skill-dir>/scripts/swarm" run "<goal>" --json \
  >"$log" 2>&1 </dev/null &
echo "pid=$! log=$log"
```

Add flags only when the user asks for them:

- `--lanes N` — number of isolated lanes (default from config, normally 2)
- `--no-autopilot` — keep the integration branch, do not touch the base branch
- `--no-review` — skip the independent reviewer pass
- `--tasks <file>` — execute a prepared tasks JSON instead of planning
- `--goal-file <file>`, `--base-branch <name>`, `--max-parallel N`,
  `--max-retries N`, `--config <file>`

Wait a couple of seconds, then poll:

```sh
bash "<skill-dir>/scripts/swarm" status --json
```

If no run appears yet, wait briefly and check again. If the background process
exited without creating a run, read the log (`tail -n 40 "$log"`) and report
the stderr, e.g. dirty worktree, missing goal or config error.

### 4. Monitor

Poll with short commands and short waits; do not block one shell call for
minutes:

```sh
bash "<skill-dir>/scripts/swarm" status --json
bash "<skill-dir>/scripts/swarm" logs --run <runId> --json --events 40
```

- `run.status`: `running`, `planned`, `succeeded`, `failed` or `interrupted`.
- `summary`: `tasksMerged`, `tasksTotal`, `tasksFailed`, `requestsTotal`,
  `quotaEvents`, `warnings`, `mergedToBase`, `mergedBaseSha`, `autopilotNote`,
  `reportPath`.
- `tasks[]`: `id`, `title`, `status`, `attempts`, `model`, `error`.
- `lanes[]`: lane ids, ports and pids.
- `logs --json` prints one JSON event per line. Summarize notable events (task
  started/merged/failed, review rejection, quota/rotation, run finished) instead
  of pasting every line.

If the run is still going when your turn budget is nearly used, report current
progress and the log path, note that the detached run continues, and tell the
user they can ask to check status again.

### 5. Report the result

When `run.status` is terminal:

- Read the final `status --json` (the detached process also writes the final
  RunSummary JSON to `$log` when it completes).
- Report concisely: run id, status, `tasksMerged/tasksTotal`, failed count, base
  branch and whether autopilot fast-forwarded it (`mergedToBase` /
  `mergedBaseSha` / `autopilotNote`), total requests, warnings/quota events if
  any, failed task errors, and the report path (`run.report_path` or
  `summary.reportPath`).
- Read the report file only if more detail is needed; do not paste full JSON
  unless the user asks.

### 6. Stop

```sh
bash "<skill-dir>/scripts/swarm" stop
bash "<skill-dir>/scripts/swarm" status --json
```

`stop` performs the same graceful abort as Ctrl-C: it stops lane servers,
restores the rotation guard and marks the run `interrupted`. Do not use `kill`
yourself. Confirm the resulting status to the user.

## Useful options

- `run "<goal>" --dry-plan` — plan only through the `run` command.
- `--json` — machine-readable output; keep it for plan/run/status/logs.
- `--shared` — use the running shared OpenCode service (single lane); only when
  the user explicitly asks.
- Full flag list: `bash "<skill-dir>/scripts/swarm" --help`.
