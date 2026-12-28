# OpenCode Desktop GUI plugin

The repository ships a real OpenCode Desktop GUI plugin in [`plugin/gui/`](../plugin/gui/):

- `plugin.toml` — manifest (`id = "swarm-buttons"`, contract `1.22`, capability `process`, one store `settings`)
- `init.ts` — panel, titlebar item, slash/palette commands and all action logic

It replaces the earlier placeholder panel with real Swarm controls that operate on
the **active project repository** (the directory of the current session/route).

The orchestrator core remains completely independent of OpenCode: the plugin is
only a thin UI in front of the existing CLI (`bun src/cli.ts ...`). It requires
the OpenCode Desktop GUI plugin API (experimental, contract `1.22`; tested on
OpenCode Desktop / rune `2.6.7`).

## What you get

**Titlebar item** (always visible): `Swarm` when idle, `Swarm …` while planning /
starting / stopping, `Swarm <merged>/<total>` while a run is active, `Swarm !`
when the latest run failed. Clicking it opens the panel and refreshes state.
The active-run label deliberately avoids the host's `busy` spinner because a
busy titlebar item swallows clicks.

**Swarm panel** (right side, `branch` icon), three tabs:

| Tab | Contents |
| --- | --- |
| **Run** | Goal editor, lane count (1/2/3/4/6/8), `Autopilot` and `Review` checkboxes, `Doctor`, `Plan`, `Run`, `Stop`, `Refresh`. Busy and error boxes. Latest run card: status badge, elapsed time, goal, merged/total, requests, quota events, warnings, lanes (id/port/pid), autopilot fast-forward note or reason, report path, and the task list with status/attempt/model/dependencies/errors. |
| **Logs** | Latest run's events (timestamp + summary + level), live badge and `Refresh`. Up to 120 events from `swarm logs --run <id> --json --events 120`. |
| **Doctor** | `Doctor` and `Probe models` buttons. Shows the `doctor --json` report (healthy / needs attention, pass/warn/fail count, config path, every check with status and detail) and the `doctor --probe` result (lane URL, free models found, zero-retention list, per-model probe replies/errors). |

**Commands** (palette and slash):

- `/swarm [goal]` — opens the panel and, if given, puts the text into the goal editor
- `Swarm: Open panel`, `Swarm: Doctor`, `Swarm: Plan goal`, `Swarm: Run goal`,
  `Swarm: Stop run`, `Swarm: Status`, `Swarm: Logs`

**Behavior details:**

- `Plan` runs `swarm plan <goal> --json --lanes N --autopilot|--no-autopilot --review|--no-review`.
  `Run` spawns a detached `swarm run <goal> --json ...` and follows it by polling
  `status --json` and `logs --json` (every 1.5 s while running/launching/operating,
  every 6 s idle), so the panel stays responsive and the run survives closing the
  panel or the window.
- `Stop` runs `swarm stop` (same graceful abort as Ctrl-C in the terminal: lanes
  stopped, rotation guard restored, state marked `interrupted`).
- The settings (`lanes`, `autopilot`, `review`) are stored globally in the
  plugin's `settings` store (defaults: 2 lanes, autopilot on, review on). For runs
  started from the plugin they are passed as CLI flags and therefore override
  `lanes.count`, `autopilot` and `review.enabled` from `.swarm/config.json`.
  Other settings (models, privacy, gates, proxies, rotation) come from the repo
  config/defaults.
- Toasts announce plan/doctor/probe/stop completion and run finish/failure, and
  launch failures show the CLI's stderr inline.
- Code, git and `.swarm/` state stay in the active repository; the plugin asks
  for no network, workspace-write or terminal capability.

## Requirements

- OpenCode Desktop >= 2.6 with the GUI plugin API (rune stable; contract 1.22)
- [Bun](https://bun.sh) >= 1.3 for the CLI (the plugin looks for `bun` on `PATH`
  and then in `~/.bun/bin`, `/usr/local/bin`, `/usr/bin`, `/opt/homebrew/bin`)
- This checkout of `opencode-free-swarm` (contains `src/cli.ts`)
- The active repository must be a git repository with at least one commit and a
  clean working tree (the same rules as running `swarm` in a terminal)

## Install

Copy (or symlink) the plugin folder into the user plugin directory:

```sh
mkdir -p ~/.config/opencode/plugins
rm -rf ~/.config/opencode/plugins/swarm-buttons
cp -r /path/to/opencode-free-swarm/plugin/gui ~/.config/opencode/plugins/swarm-buttons
```

OpenCode Desktop picks up `~/.config/opencode/plugins` automatically and watches
that directory for changes. On first use it asks you to enable the plugin and
shows its origin and the requested **`process`** capability. Approve it.

> **After updating the plugin files** the approval is invalidated because
> approval is tied to the SHA-256 hash of the plugin files (and the new version
> needs `process`). Open **Settings › Extensions › Plugins**, find **Swarm**, and
> use **Reload** / re-enable it, then approve the capability prompt again. If the
> old panel is still shown, save or touch a plugin file, toggle the plugin, or
> restart Desktop.

Check that OpenCode indexed it (optional):

```sh
opencode-desktop --plugin-dir /path/to/opencode-free-swarm/plugin/gui --plugin-index | grep swarm
# plugin index: plugin: swarm-buttons 0.2.0 (contract 1.22, Dev, On) from ...
# plugin index: panel: swarm-buttons.swarm Swarm
# plugin index: command: swarm-buttons.open Swarm: Open panel ...
```

### Options

By default the plugin auto-discovers the CLI: `SWARM_CLI` env, then
`SWARM_REPO` + `/src/cli.ts`, then `~/Projects/opencode-free-swarm/src/cli.ts`,
then `~/opencode-free-swarm/src/cli.ts`. On this machine the default checkout
path works with no configuration.

When the checkout or Bun lives elsewhere, pass options through the plugin entry
in `~/.config/opencode/opencode.json` (or a project `opencode.jsonc`):

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-free-swarm/plugin/gui",
      "options": {
        "repoPath": "/absolute/path/to/opencode-free-swarm",
        "bunPath": "/home/me/.bun/bin/bun"
      }
    }
  ]
}
```

| Option | Meaning |
| --- | --- |
| `repoPath` | Checkout directory; the plugin runs `<repoPath>/src/cli.ts` |
| `cliPath` | Explicit path to `src/cli.ts` (takes precedence over `repoPath`) |
| `bunPath` | Explicit Bun executable (takes precedence over PATH probing) |

A plain string entry (`"plugins": ["/absolute/path/plugin/gui"]`) also works
when the defaults are fine.

## Use

1. Open a project folder in OpenCode Desktop (a git repo with a commit and a
   clean working tree).
2. Click **Swarm** in the titlebar (or run `/swarm` or `Swarm: Open panel`).
3. Type the goal, pick lanes / toggles, and press:
   - **Doctor** → checks Bun, git, OpenCode, credentials, models, guard, gates;
   - **Plan** → planner only, shows the task DAG in the Run card and Logs;
   - **Run** → plans, executes in worktrees on isolated lanes, runs gates +
     review, merges to the integration branch and fast-forwards the base branch
     when autopilot is on;
   - **Stop** → stops the active run and its lane servers;
   - **Refresh** / **Logs › Refresh** → immediate poll.
4. Follow progress in the Run card and Logs tab. The report path is shown on the
   run card (`.swarm/runs/<id>/report.md`). When the run finishes a toast reports
   success/failure.

The first `run` can take a while (planning, then per-task coder/gates/review).
You can close the panel while it runs; the detached orchestrator continues.

## Privacy and safety

- Only `capabilities = ["process"]` is declared. The plugin does not make HTTP
  requests, edit workspace files or open terminals; it only runs the local CLI
  (`bun <cli.ts> ...`) and stores its own 3-field settings.
- The CLI still enforces the repo's privacy policy (`zero-retention` by default),
  gates, scope checks, review, merge queue, guard locking and quota parking — the
  GUI changes none of that.
- `Run` always passes explicit `--autopilot`/`--no-autopilot` and
  `--review`/`--no-review` flags from the panel checkboxes; uncheck them if you
  want to keep the integration branch or skip the reviewer.
- `Stop` sends the same graceful abort as Ctrl-C in the terminal (lanes stopped,
  rotation guard restored).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Panel still shows the old empty "Swarm controls" placeholder | The GUI plugin was replaced and its file hash changed. In Desktop open **Settings › Extensions › Plugins**, reload/re-enable **Swarm** and approve the new `process` capability; if it still shows stale UI, touch `init.ts` or restart Desktop. |
| "Cannot locate opencode-free-swarm (src/cli.ts)" | Set `repoPath` or `cliPath` in the plugin options (or move the checkout to `~/Projects/opencode-free-swarm` / set `SWARM_REPO` before launching Desktop). |
| "Cannot run Bun" | Install Bun or set `bunPath`; a menu-launched Desktop may not inherit `~/.bun/bin` on PATH (the plugin already probes common paths). |
| "Status unavailable" | The active route is not a git repo or the CLI failed; its stderr is shown. Open a git repository folder and press Refresh or run `Doctor`. |
| "Not inside a git repository" / "working tree is dirty" on Run | The active folder must be a git repo with at least one commit and no uncommitted tracked changes. Commit/stash first; `.swarm/` is added to `.git/info/exclude` automatically. |
| Run finishes with failures | Open the Run card / report path, and check the Logs tab. Doctor's model probe checks lane servers without running tasks. |

## Development

The plugin source is type-checked strictly against the OpenCode GUI contract
declarations (`opencode.d.ts`, `types/*.d.ts` from the installed host):

```sh
tsc --noEmit --strict --skipLibCheck -p /tmp/opencode/plugin-types/tsconfig.swarm.json
```

It was exercised through a mock Desktop host harness covering real CLI status /
logs / doctor against a real run, and fake-CLI scenarios for Plan, Run
lifecycle (launching → running → succeeded), Stop, launch failure, Doctor and
model probe success/failure, settings changes, slash commands and route
switching. The plugin is experimental and may need updates if the GUI API
changes.
