# opencode-free-swarm

Deterministic swarm orchestrator for **OpenCode** running on free models.

It takes a goal, asks a planner model to split it into a task DAG, then executes
independent tasks in parallel with different free models, each in its own git
worktree. Every task goes through automated gates (scope check, tests, lint,
typecheck), an independent review pass, and a serialized merge queue. When the
autopilot is enabled, the integration branch is merged back into the base branch
once everything is green.

> **Status:** early MVP (`0.1.x`). The interfaces and config format may change.
> See [docs/architecture.md](docs/architecture.md),
> [docs/phase-0-findings.md](docs/phase-0-findings.md),
> [docs/mvp-validation.md](docs/mvp-validation.md) (a real unattended 3-task
> run), [docs/desktop-plugin.md](docs/desktop-plugin.md) (the OpenCode Desktop
> GUI plugin), [docs/skill.md](docs/skill.md) (the OpenCode agent skill) and
> [docs/oss-review.md](docs/oss-review.md).

## Why

OpenCode's free models are rate-limited per egress bucket, and the stock shared
OpenCode service executes every session through one process and one egress
path. Running several sessions there just burns one bucket faster.

`opencode-free-swarm` is an **external orchestrator** that:

- spawns one isolated OpenCode server per **lane** (`opencode serve` with its
  own XDG directories and its own proxy/egress);
- splits work into a **DAG of tasks** with `touches` (file ownership contracts)
  so parallel workers do not fight over the same files;
- runs each task in a fresh **git worktree** and merges through a serialized
  queue with conflict/gate-failure resolution and bounded retries;
- enforces **gates** independently of the model (the agent cannot "fix" tests
  by deleting them);
- routes **roles to models** (planner / coder / tester / reviewer / resolver),
  keeps the reviewer in a different model family, and respects a privacy filter
  (`zero-retention` vs `open`);
- tracks **quota events** per lane and rotates/parks lanes when the free limit
  is hit, while pausing any host rotation guard
  (`opencode-unlimited-guard.service`) for the duration of the run so only the
  swarm performs rotation.

## Requirements

- [Bun](https://bun.sh) >= 1.3
- OpenCode V2 (`opencode` >= 2.6) with an authenticated OpenCode account that
  can use the free models
- `git`

## Quick start

```sh
bun install
bun link                      # puts `swarm` on PATH (optional)

# In your project (must be a clean git repository with at least one commit):
swarm init                    # writes .swarm/config.json and excludes .swarm/
swarm doctor                  # checks git, OpenCode, credential, free models
swarm doctor --probe          # starts one isolated lane and sends a tiny prompt
swarm plan "Add a greeting helper with tests"   # planner only, writes tasks.json
swarm run "Add a greeting helper with tests"
swarm status                  # or: swarm status --watch
swarm logs -f                # follow events.jsonl
swarm stop                    # stop the active run and its lane servers
```

Useful flags:

```sh
swarm run "<goal>" --lanes 2 --max-parallel 2 --privacy zero-retention
swarm run "<goal>" --dry-plan          # plan only, no execution
swarm run --tasks examples/tasks.example.json --no-autopilot
swarm run "<goal>" --no-autopilot      # keep the integration branch, don't touch base
swarm run "<goal>" --shared            # use the running shared OpenCode service (1 lane)
swarm status --json
```

Exit codes: `0` success/planned, `1` failed, `2` usage/config error, `130`
interrupted. During `run`, the first Ctrl-C performs a graceful abort (lanes
stopped, rotation guard restored, state marked `interrupted`); a second
Ctrl-C forces exit.

## OpenCode Desktop GUI plugin

A real GUI plugin lives in [`plugin/gui/`](plugin/gui/) (`id = "swarm-buttons"`,
GUI contract `1.22`, `capabilities = ["process"]`). It adds a **Swarm** panel
and titlebar item to OpenCode Desktop that drives the CLI in the active project
repository: goal editor, lanes / autopilot / review toggles, **Doctor**
(+ model probe), **Plan**, **Run**, **Stop**, live status/tasks/lanes, **Logs**
events and toasts. It also registers `/swarm [goal]` and palette commands.

Install by copying the folder into `~/.config/opencode/plugins/swarm-buttons`,
then approve/enable **Swarm** in Desktop (Settings › Extensions › Plugins).
After updating plugin files, reload and re-approve the plugin (approval is tied
to the files' SHA-256). Full guide, options (`repoPath`/`cliPath`/`bunPath`) and
troubleshooting: [docs/desktop-plugin.md](docs/desktop-plugin.md).

## OpenCode skill

For agent-driven use in any project there is an OpenCode skill in
[`skills/opencode-free-swarm/`](skills/opencode-free-swarm/) (`SKILL.md` +
`scripts/swarm` helper). It teaches an OpenCode agent to run the CLI safely:
clean-repo/doctor preflight, optional plan, detached `run` with log capture,
`status --json` / `logs --json` polling, result summary and `stop`.

Install it globally with a copy or symlink:

```sh
mkdir -p ~/.config/opencode/skills
rm -rf ~/.config/opencode/skills/opencode-free-swarm
ln -sfn /path/to/opencode-free-swarm/skills/opencode-free-swarm \
  ~/.config/opencode/skills/opencode-free-swarm
```

Then ask OpenCode to use the swarm for a goal (or reference
`@opencode-free-swarm`). Full guide and `opencode.json` options:
[docs/skill.md](docs/skill.md).

## How a run works

```
goal ──► planner (plan agent) ──► tasks.json (DAG + touches + acceptance)
                                      │
                 ┌────────────────────┼────────────────────┐
                 ▼                    ▼                    ▼
            lane-1 / worktree    lane-2 / worktree    lane-N / worktree
            coder (free model)   coder (free model)   ...
                 │ gates + review     │ gates + review
                 └────────────────────┼────────────────────┘
                                      ▼
                         serialized merge queue
                    (merge → gates → conflict resolver → retry)
                                      ▼
                      integration branch → base (autopilot)
                                      ▼
                          .swarm/runs/<id>/report.md
```

State lives in `.swarm/` inside the project (SQLite `state.db`, JSONL events,
worktrees, parked lanes). `.swarm/` is added to `.git/info/exclude`
automatically.

## Configuration

`.swarm/config.json` is created by `swarm init`. Highlights:

```jsonc
{
  "privacy": "zero-retention",        // "zero-retention" | "open"
  "autopilot": true,                  // merge integration branch into base when green
  "maxParallelTasks": 2,
  "lanes": {
    "mode": "spawn",                  // "spawn" | "shared" | "external"
    "count": 2,
    "proxies": ["http://127.0.0.1:25344", "http://127.0.0.1:25345"]
  },
  "models": {
    "planner": ["opencode/deepseek-v4.1-flash-free"],
    "coder": ["opencode/deepseek-v4.1-flash-free", "opencode/hy4-flash-free"],
    "tester": ["opencode/hy4-flash-free", "opencode/deepseek-v4.1-flash-free"],
    "reviewer": ["opencode/hy4-flash-free", "opencode/deepseek-v4.1-flash-free"],
    "resolver": ["opencode/deepseek-v4.1-flash-free", "opencode/hy4-flash-free"]
  },
  "review": { "enabled": true, "required": true },
  "gates": { "commands": [] },        // empty = auto-detect
  "rotation": {
    "lockGuard": true,                // pause opencode-unlimited-guard.service while running
    "command": ""                     // optional per-lane rotation hook on quota events
  }
}
```

Full option reference: [docs/architecture.md](docs/architecture.md).
Ready-to-copy configs and a task file live in [`examples/`](examples/):
`config.example.json` (all defaults), `config.wireproxy.json`,
`config.netns.example.json`, `tasks.example.json`.

## Egress lanes

Free quota is observed per egress bucket. Two ways to give lanes different
exits:

1. **Userspace WireGuard (no root):** `scripts/egress-wireproxy.sh start 2`
   starts N `wireproxy` instances, each registered as its own Cloudflare WARP
   profile via `wgcf`, and prints local proxy URLs for `lanes.proxies`. Manage
   them with `status` / `stop`. Needs `wgcf` and `wireproxy` in `PATH`.
2. **Network namespaces (root):** `sudo scripts/egress-netns.sh profiles 2`
   registers WARP profiles; `sudo scripts/egress-netns.sh up 2` creates one
   netns + veth + WireGuard interface per lane and prints the `lanes` config
   snippet (`listenHost`, `connectHosts`, `laneExec`). `down` and `status` are
   also available.

Without extra egress each lane still works, it just shares the machine's
current egress bucket. Phase 0 could not validate live WARP on the development
host (see [docs/phase-0-findings.md](docs/phase-0-findings.md)); the scripts
are provided as-is for an environment with the required tools/root.

## Development

```sh
bun run typecheck     # tsc --noEmit
bun test              # 53 tests, no network or OpenCode needed
bun run src/cli.ts --help
```

The orchestrator tests use mock lanes and a temporary git fixture repository:
3-task DAG, parallel lanes, scope violation rollback, review rejection/retry,
merge-queue conflict resolver, autopilot fast-forward, and quota failover.

## Safety, limits and fair use

- This project was built to get more useful work out of the **free** OpenCode
  models, including rotating egress buckets when the free wall is reached.
  Rotation is explicitly against the spirit of flat-rate free tiers and may
  break at any time (Cloudflare edge changes, WARP pool exhaustion, account
  limits). Use at your own risk.
- With `privacy: "zero-retention"` only models with a zero-retention policy
  are used. The `open` profile also allows models that log or train on data —
  never use it for private code.
- Full autopilot (`autopilot: true`) merges to the base branch without human
  review. Gates, diff-scope checks and test-tampering checks are still
  enforced. Set `autopilot: false` if you want a human in the loop.

## License

MIT
