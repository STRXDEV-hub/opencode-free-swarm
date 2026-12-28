# OSS review (Phase 0)

As part of Phase 0, four existing projects were reviewed for ideas and possible
reuse. The review was based on their GitHub repository metadata/READMEs (and a
local clone for OpenCode-Unlimited) at the time of writing (late December
2026). Star counts and push dates are snapshots and will drift.

None of these projects is a runtime dependency. `opencode-free-swarm` is a
standalone external orchestrator (Bun + `opencode serve` lanes + own git
worktree handling), whereas all reviewed tools are plugins, in-process
extensions, or full hosting platforms. We took design patterns and, where
noted, conceptual regex lists; no source code was copied.

## ZaxbyHub/opencode-swarm

- URL: <https://github.com/ZaxbyHub/opencode-swarm>
- Snapshot: TypeScript, ~579 stars, MIT, last push 2026-12-27.
- What it is: an OpenCode plugin (for OpenCode 1.x/2.x) that adds an
  "architect-centric hub-and-spoke" swarm with separate writer, reviewer and
  tester agents. It exposes inspectable gate evidence via commands such as
  `/swarm status` and `/swarm evidence`. Runtime requirements in its README:
  Bun ≥ 1.3.13 / Node ≥ 22.13; installable with `bunx opencode-swarm install`.
- Strengths: clear role separation (writer/reviewer/tester), evidence-based
  gates instead of trusting agent prose, good user-facing status/evidence
  commands, mature TypeScript packaging.
- Limits for our requirements: it is a plugin running inside one OpenCode
  server, so every worker shares that server's config and egress; it cannot
  start isolated per-lane servers with separate XDG state or proxies. Its
  coordination model is architect-driven within the plugin rather than an
  external DAG scheduler with git worktrees and a merge queue.
- What we borrowed conceptually: separate reviewer/tester roles, gate
  evidence attached to the run, and human-readable status/evidence reporting
  (`swarm report.md`, events, `swarm status`).
- What we did not reuse: plugin code/architecture (different execution model
  and license-compatible but unnecessary).

## joelhooks/swarm-tools

- URL: <https://github.com/joelhooks/swarm-tools>
- Snapshot: TypeScript, ~766 stars, **no license field** in repository
  metadata, plugin (`opencode-swarm-plugin`) plus an MCP server.
- What it is: an OpenCode plugin + MCP toolset centred on a git-backed "Hive"
  task tracker. It decomposes work into parallel subtasks, requires review
  before approval, and records events/learning for later use.
- Strengths: durable git-backed task state, explicit review-before-approval
  workflow, parallel subtask decomposition, event capture for learning.
- Limits: license is unspecified, so we treated it as reference-only and
  copied no code. Like other plugins it runs within a single OpenCode
  server/egress context, and its MCP integration adds surface area we did not
  want inside worker lanes.
- What we borrowed conceptually: a persisted task DAG (our `tasks.json` +
  SQLite `tasks` table), review as a mandatory gate before merge (our reviewer
  pass), and an append-only event log (`events.jsonl`).
- What we did not reuse: any code; MCP server integration inside lanes.

## jonwiggins/optio

- URL: <https://github.com/jonwiggins/optio>
- Snapshot: TypeScript, ~1172 stars, MIT.
- What it is: a self-hosted "AI software factory" running on Kubernetes/Docker.
  It supports multiple coding agents (OpenCode, Claude Code, Codex, others),
  turns issues into PRs, uses per-task worktrees, follows CI, auto-merges,
  and has schedules plus explicit execution pools and ownership.
- Strengths: the closest architectural analogue on the pipeline side —
  worktree per task, automated CI-follow-up and auto-merge, explicit pools and
  ownership for concurrency, clear separation of orchestrator from agent
  runtimes.
- Limits: designed around container/Kubernetes infrastructure and git hosting
  (PR-based) workflows; too heavy for a single-machine MVP that runs against
  local git branches and free OpenCode lanes. No built-in free-model quota
  lane/rotation handling.
- What we borrowed conceptually: git worktree per task, a serialized merge
  stage followed by verification, autopilot auto-merge only after gates pass,
  and lane pools with ownership (our `LanePool`, `touches` contract and merge
  queue).
- What we did not reuse: code or the container orchestration stack.

## Tazmyan/OpenCode-Unlimited (and LarpCode)

- A local clone of the `Tazmyan` fork was reviewed at review time.
- The README describes the project as unmaintained and points to `LarpCode`.
  At review time `api.github.com/repos/LarpCode/opencode-unlimited` returned
  not found (the target repository could not be inspected).
- What it does: watches for provider quota/rate-limit messages and rotates
  egress (WARP) via a background guard.
- Reused concept: its `lib/log-watch.js` regexes for quota text:

  - rotate / free-limit: `/free usage limit/i`, `/usage limit reached/i`,
    `/out of usage/i`, `/insufficient credits/i`, `/payment required/i`,
    `/quota exceeded/i`
  - rate-limit / ask: `/rate[ _-]?limit/i`, `/too many requests/i`,
    `/\b429\b/i`

  These informed `src/quota.ts` (`classifyQuotaText` and `LaneLogWatcher`),
  re-implemented in TypeScript and extended with structured-error
  classification and lane-aware log tailing. Also borrowed conceptually: only
  one component should rotate egress at a time, which became our rotation
  lock + guard-unit pause/resume mechanism.
- Not reused: guard/watcher code itself (unmaintained, shell/Javascript
  glue tied to its own environment) or its WARP rotation scripts.

## Conclusion

- **Reuse level:** design ideas only; zero third-party runtime dependencies.
  The only near-verbatim reuse is the quota regex list from
  OpenCode-Unlimited, re-implemented and documented above.
- **License posture:** our project is MIT. `opencode-swarm` and `optio` are
  MIT; `swarm-tools` has no declared license and was not copied.
- **Differentiation:** isolated per-lane `opencode serve` processes with own
  XDG state and per-lane egress, an external deterministic DAG/worktree/merge
  orchestrator, static privacy catalog for free models, quota classification
  with lane parking/rotation hooks, and a CLI with JSON/JSONL state that keeps
  runs inspectable.
