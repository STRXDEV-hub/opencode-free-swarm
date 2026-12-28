# Phase 0 findings

Phase 0 was a spike to verify that an external orchestrator can (a) drive
OpenCode programmatically, (b) start isolated lanes with their own state and
credentials, (c) identify free models and their retention policies, and (d) see
and classify quota errors. Results below were gathered on the development host
(Linux, Bun 1.5.0, OpenCode 2.6.7 at `/usr/bin/opencode`, shared OpenCode
service running on the host).

## 1. OpenCode V2 HTTP API (verified against 2.6.7)

`opencode serve --hostname 127.0.0.1 --port <N>` prints two lines on startup:

```
server listening on http://127.0.0.1:<N>
server password <password>
```

All requests use HTTP Basic auth `opencode:<password>`.

| Purpose | Request | Notes |
|---|---|---|
| Server info | `GET /api/info` | returns version, pid, urls |
| Model catalog | `GET /api/model?directory=<abs path>` | after provider sync (~2 s in a fresh lane) an isolated lane lists 9 `opencode` models; the shared host service listed 180 models across all providers |
| Create session | `POST /api/session` | body includes `location: {directory}`, `agent`, `model: {providerID, id}`, `title`, `permissions: [{action, resource, effect}]`; returns `{data: Session.Info}` |
| Send prompt | `POST /api/session/{id}/prompt` `{text}` | asynchronous |
| Poll messages | `GET /api/session/{id}/message?order=asc&limit=200` | `limit` max is 200 (larger values return HTTP 400); list ends with an item `type === "idle"` with `outcome: "succeeded" \| "failed" \| "interrupted"` and optional `error: {type, message, status, response: {body}, retryAfterMs}` |
| Permission list | `GET /api/session/{id}/permission` | reply with `POST /api/session/{id}/permission/{requestID}/reply {decision: "once" \| "always" \| "reject", message?}` |
| Interrupt | `POST /api/session/{id}/interrupt?resume=false` | used on timeout/abort |

Observed message shape: assistant items are
`{type: "assistant", model, content: [{type: "text", text} | {type: "reasoning"} | {type: "tool", name: "shell", state: {status, input, content: [{type: "text", text}]}}], tokens: {input, output, reasoning, cache: {read, write}}, finish, error?}`.
A single prompt that used a tool produced two assistant messages, so each
assistant message is counted as roughly one model request. Token usage is read
from the same items.

Permission actions in V2: `shell` (not `bash`), `read`, `edit`, `webfetch`,
`websearch`, `subagent`, `external_directory`. Effects: `allow`, `deny`, `ask`;
the last matching rule wins. Built-in agents observed: `build`, `general`,
`explore`, `compaction`, `title`, `summary`, `plan` (`plan` is read-only).

## 2. Isolated lane experiment

A lane started with fresh `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`
and `XDG_CACHE_HOME` under the lane directory creates its own database at
`<laneDir>/data/opencode/opencode.db` and its own log at
`<laneDir>/data/opencode/log/opencode.log`. Initially it has no credentials
and `/api/model` returns no `opencode` models.

- Setting `OPENCODE_API_KEY` in the lane environment did **not** authenticate
  the `opencode` provider and left `/api/model` empty; the orchestrator
  therefore deliberately never sets it.
- Copying the active `credential` rows with `integration_id = 'opencode'` from
  the main account DB (`~/.local/share/opencode/opencode.db`, table
  `credential(id, integration_id, label, value, connector_id, method_id,
  active, time_created, time_updated)`) into the lane's DB works: after a
  restart the lane exposes 9 free `opencode` models and responds to prompts.
- Because the lane creates its DB schema on first start, the lane must be
  started once, stopped, have credentials copied in, and then be started again
  (two-phase boot, implemented in `SpawnedLane.start`).
- The production implementation of this flow lives in `src/lane.ts`
  (`SpawnedLane.start`), and `swarm doctor --probe` exercises it end to end.

## 3. Free models and retention

Catalog observed via `/api/model` (9 `opencode` free models at probe time).
Retention classifications below are the conservative policy used by
`src/models.ts`; only models documented as zero-retention are marked `none`.

| Model | Display name | Retention class | Allowed in `zero-retention` |
|---|---|---|---|
| `opencode/deepseek-v4.1-flash-free` | DeepSeek V4.1 Flash 1214 Free | `none` (zero-retention policy) | yes |
| `opencode/hy4-flash-free` | Hy4.1 flash Free | `none` (zero-retention policy) | yes |
| `opencode/mimo-v2.6-flash-free` | MiMo-V2.6-Flash Free | `logs` | no |
| `opencode/nemotron-3.5-lightning-free` | Nemotron 3.5 Lightning Free | `train` | no |
| `opencode/nemotron-3.5-super-vl-free` | Nemotron 3.5 Super VL Free | `train` | no |
| `opencode/big-pickle` | Big Pickle | `train` | no |
| `opencode/muse-ember-1.1-free` | Muse Ember 1.1 Free | `30-day` (region-limited) | no |
| `opencode/flint-v1.1-free` | Flint 1.1 Free | `train` | no |
| `opencode/iceman-free` | Iceman Free | `train` | no |

`hy4-flash-free` and `deepseek-v4.1-flash-free` were both verified to reply
through an isolated lane after credential copy. The catalog is static on
purpose: privacy decisions must not depend on whatever metadata a runtime
server happens to return. If OpenCode changes its free lineup, update
`src/models.ts`.

## 4. Quota per `/64`: what was and was not measured

**Status: not conclusively measured in Phase 0.**

The host's Cloudflare WARP client reported `Disconnected` (`warp-cli --accept-tos
status`). `wg` and `warp-cli` are installed, but `wgcf`, `wireproxy` and
`wireguard-go` were not available; `sudo` requires a password we do not have,
so network namespaces with real WireGuard interfaces could not be set up
non-interactively. Unprivileged user namespaces (`unshare -rm`) work on this
host, so rootless namespace tests are possible in principle, but a real WARP
tunnel still needs either `wireproxy` + a `wgcf` profile or root.

What is known and implemented instead:

- Free-model failures observed during probing included rate-limit/free-limit
  errors that are now classified in `src/quota.ts` (structured HTTP 429/402/403
  plus text patterns from OpenCode-Unlimited's log watcher).
- Every model turn is recorded in `state.db` (`turns` table: role, lane, model,
  requests, tokens, duration, status, error) and summarized in
  `report.md`/`summary.json` (`requestsByModel`, `requestsTotal`,
  `quotaEvents`). A per-`/64` quota measurement is therefore an operational
  step: run a known workload through `swarm run` with a specific egress and
  count requests per model bucket until the first `quota.hit` event appears.
- `swarm doctor` checks egress tools/proxies; `swarm doctor --probe` verifies
  that a real isolated lane works on the current network.
- Two egress helpers are provided for the follow-up measurement:
  `scripts/egress-wireproxy.sh` (userspace WARP via `wgcf` + `wireproxy`, no
  root, one proxy per lane) and `scripts/egress-netns.sh` (root netns + veth +
  per-lane WireGuard). Neither was exercised against live WARP in Phase 0
  because the required binaries/privileges were absent.

Two operational conclusions follow from the above and are reflected in the
design:

1. Do not assume quota is per-account or per-server; keep lanes isolated so
   each can be attached to a different egress, and make lane parking/rotation
   observable (`quota.hit`, `quotaEvents`).
2. Because egress setup is environment-specific, keep the core lane logic
   independent of any particular egress scheme: lanes accept proxies via env
   vars (`lanes.proxies`) or arbitrary exec prefixes (`lanes.laneExec` +
   `listenHost`/`connectHosts` for netns).

## 5. OSS review (summary)

Detailed notes are in [oss-review.md](oss-review.md). Summary of the repos
reviewed as requested:

| Repo | What it is | Relevance to this project |
|---|---|---|
| `ZaxbyHub/opencode-swarm` (~579★, MIT, TS) | OpenCode plugin with architect hub-and-spoke, writer/reviewer/tester agents and evidence-based gates | Ideas: role separation, status/evidence commands; but it runs inside one shared OpenCode server, so it cannot isolate egress per worker |
| `joelhooks/swarm-tools` (~766★, TS, no license field) | OpenCode plugin + MCP server with git-backed Hive task tracker, parallel decomposition, review before approval | Ideas: git-backed task graph, review-before-approval; no license → no code reuse; still tied to one server |
| `jonwiggins/optio` (~1172★, MIT, TS) | Self-hosted AI software factory on Kubernetes/Docker with issues→PR, worktrees, CI follow-up, auto-merge, execution pools | Ideas: per-task worktrees, auto-merge pipeline, pools/ownership; much heavier infrastructure than a single-machine MVP needs |
| `Tazmyan/OpenCode-Unlimited` (local clone) + LarpCode link | Unmaintained quota-rotation guard (README points to `LarpCode`, whose GitHub repo returned not found at review time) | Reused concept: quota regexes from `lib/log-watch.js`; insight that only one rotator should own egress |

No code was copied from these projects; the standalone orchestrator was
written from scratch using their design patterns as references.

## 6. Decisions confirmed by the spike

- External orchestrator with one `opencode serve` per lane, not a plugin or
  native subagent setup (only optional single-lane `shared` mode connects to
  the existing service).
- Two-phase lane boot with credential DB copy (not `OPENCODE_API_KEY`).
- Static model privacy catalog with `zero-retention` default and `open` opt-in.
- Lanes support proxy env vars and exec prefixes so egress can be attached per
  lane without changing the orchestrator.
- Rotation ownership: stop the host guard unit while the swarm runs, write a
  lock file, restart on exit; hook-based per-lane rotation on quota events.
- Honest gap: per-`/64` quota numbers and live WARP egress are left to an
  environment with `wgcf`/`wireproxy` or root; instrumentation is in place.

## 7. End-to-end validation

After Phase 0, a real unattended 3-task run was executed against a temporary
fixture repository with two isolated lanes. It succeeded in 1m16s with 37
model requests, all gates green, no retries and autopilot fast-forward of the
base branch. Details and raw metrics are in
[mvp-validation.md](mvp-validation.md).

## 8. Open questions / next steps

- Run a controlled quota measurement with `scripts/egress-wireproxy.sh` (or
  the netns script with root) and record requests-until-limit per model per
  egress bucket in a follow-up doc.
- Verify the lane credential-copy approach against future OpenCode versions
  (the `credential` table schema may change).
- Optionally add a `quota.measure` helper command that runs N requests per
  lane/model and writes a table of requests until first quota hit.
