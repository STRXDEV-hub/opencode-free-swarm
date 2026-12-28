# OpenCode skill

The repository ships an agent skill for OpenCode in
[`skills/opencode-free-swarm/`](../skills/opencode-free-swarm/):

- `SKILL.md` — workflow and safety rules for driving the swarm
- `scripts/swarm` — helper that locates the checkout and Bun, then runs the CLI

A skill is different from the [Desktop GUI plugin](desktop-plugin.md): the GUI
plugin adds buttons, a panel and a titlebar item to Desktop; a skill teaches an
OpenCode agent in a normal session how to call the external `opencode-free-swarm`
CLI with its shell tool. The skill does not replace the orchestrator — it only
runs `bun src/cli.ts ...` in the active repository.

## Install

### Global (recommended, works in every project)

```sh
mkdir -p ~/.config/opencode/skills
rm -rf ~/.config/opencode/skills/opencode-free-swarm
cp -r /path/to/opencode-free-swarm/skills/opencode-free-swarm \
  ~/.config/opencode/skills/opencode-free-swarm
```

Or symlink so updates to the checkout apply immediately:

```sh
ln -sfn /path/to/opencode-free-swarm/skills/opencode-free-swarm \
  ~/.config/opencode/skills/opencode-free-swarm
```

### Per project

Copy (or symlink) the `opencode-free-swarm` skill folder to
`.opencode/skills/opencode-free-swarm` inside that project.

### Via `opencode.json`

Point the `skills` array at the `skills` folder in this checkout (absolute path;
relative paths resolve from the active working directory):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "skills": ["/absolute/path/to/opencode-free-swarm/skills"]
}
```

OpenCode watches config and skill sources live; no restart is needed. The skill
ID is the directory name, `opencode-free-swarm`. You can load it explicitly with
`@opencode-free-swarm` in a prompt, or just ask to "use the swarm" for a goal.
The `skill` tool permission rules in `opencode.json` (`permissions` with action
`skill`, resource `opencode-free-swarm`) control whether it is allowed; the
agent also needs its normal shell/bash tool enabled.

## Requirements

- A clean git repository with at least one commit (the target project)
- `bun` >= 1.3 and this checkout of `opencode-free-swarm`
- The helper finds the CLI from `SWARM_CLI`, then `SWARM_REPO/src/cli.ts`, then
  the repo root relative to the skill, then `~/Projects/opencode-free-swarm` and
  `~/opencode-free-swarm`; Bun from `SWARM_BUN`, `PATH`, then common install
  locations (`~/.bun/bin/bun`, `/usr/local/bin`, `/usr/bin`, `/opt/homebrew/bin`).

## Workflow

The skill tells the agent to:

1. Check the repository is a clean git repo, inspect `status --json` for an
   already-running run, and run `doctor --json`.
2. Optionally run `plan "<goal>" --json` and summarize the task DAG from
   `status --json`.
3. Start long runs **detached** with `nohup ... run "<goal>" --json > log 2>&1 &`
   and poll `status --json` and `logs --run <id> --json --events 40`.
4. Report status, merged/total tasks, requests, autopilot fast-forward, failed
   task errors and the report path.
5. Use `stop` for graceful cancellation (same as Ctrl-C; lanes stopped, rotation
   guard restored).

Guardrails in `SKILL.md`: do not edit the repo while a run is active, do not
start a second run in the same repo, do not commit/stash for the user, keep
`zero-retention` privacy for private code, keep default lanes/autopilot/review
unless requested, and never kill lanes manually.

## Manual helper usage

The helper is a plain wrapper; you can use it without OpenCode too:

```sh
bash skills/opencode-free-swarm/scripts/swarm --help
bash skills/opencode-free-swarm/scripts/swarm doctor --json
bash skills/opencode-free-swarm/scripts/swarm status --json
```
