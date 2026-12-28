# MVP validation run

This is a record of an unattended end-to-end run of `swarm run` against a real
temporary git repository using real isolated OpenCode 2.6.7 lanes and the two
zero-retention free models. It was executed on the development host on
2026-12-28.

## Setup

- Temporary fixture repository `/tmp/opencode/swarm-real` (Bun/TypeScript
  package, `package.json` with `typecheck`, `lint`, `test` gates, one initial
  commit `5a9e590` on `main`; not part of this repository).
- `swarm init` created `.swarm/config.json`; `.swarm/` and `node_modules/` were
  excluded via `.git/info/exclude`.
- Two spawned lanes (`--lanes 2 --max-parallel 2`), default
  `privacy: "zero-retention"`, default `maxRetriesPerTask: 2`, autopilot on,
  review on, no proxies (host egress shared by both lanes).
- Goal:

  > Add two small helper modules with tests and re-export them. (1) src/math.ts
  > must export add(a: number, b: number): number and mul(a: number, b: number):
  > number. (2) src/greet.ts must export greet(name: string): string returning
  > 'Hello, <name>!'. Each module needs bun:test tests in tests/. Then update
  > src/index.ts to keep APP_NAME and re-export all helpers from both modules,
  > with a test in tests/index.test.ts.

Command:

```sh
swarm run "<goal>" --lanes 2 --max-parallel 2 --run-id real-smoke-1
```

## What happened

1. The orchestrator stopped `opencode-unlimited-guard.service` and took the
   rotation lock, then started two isolated lanes:
   `lane-1` on `127.0.0.1:43100` and `lane-2` on `127.0.0.1:43101`
   (each with its own XDG dirs, credential-copied DB and log).
2. Planner turn on `lane-1` with `opencode/deepseek-v4.1-flash-free` (2
   requests, 11.0 s) produced a 3-task DAG:
   - **T1** Implement math helpers with tests — `src/math.ts`,
     `tests/math.test.ts`
   - **T2** Implement greet helper with tests — `src/greet.ts`,
     `tests/greet.test.ts`
   - **T3** Re-export helpers from index with tests (depends on T1, T2) —
     `src/index.ts`, `tests/index.test.ts`
3. T1 and T2 ran in parallel on separate lanes and worktrees. Both passed
   local gates, passed independent review (`opencode/hy4-flash-free`), and
   merged into `swarm/real-smoke-1`. T3 then ran, passed gates and review, and
   merged.
4. Final integration gates (`typecheck`, `lint`, `test`) passed on the
   integration head.
5. Autopilot fast-forwarded `main` to `swarm/real-smoke-1` (`75440ff5`).
6. Lanes were stopped, the guard unit was restarted, and the report/summary
   were written. No lane servers were left running.

## Result

- Run status: **succeeded**
- Tasks merged: **3/3**, each on **attempt 1** (0 retries; budget is 2)
- Scope violations: **0** (all changes matched declared `touches`; protected
  paths untouched)
- Review: **3/3 approved** by `opencode/hy4-flash-free` (different family from
  the DeepSeek coder model)
- Model requests: **37 total**
  - `opencode/deepseek-v4.1-flash-free`: 19 (planner 2, coder 17)
  - `opencode/hy4-flash-free`: 18 (reviewer)
- Duration: **1m16s** (75.5 s)
- Quota events: **0**
- Final gates: `typecheck` passed, `lint` passed, `test` passed (13 tests, 24
  expectations across 4 files)
- Integration branch: `swarm/real-smoke-1` @ `75440ff5`; `main` fast-forwarded
  to the same commit

Commit history on `main` after the run:

```
75440ff swarm: merge T3 - Re-export helpers from index with tests
fb61263 swarm(T3): Re-export helpers from index with tests (attempt 1)
0d41e2e swarm: merge T2 - Implement greet helper with tests
0a3062a swarm: merge T1 - Implement math helpers with tests
fe2ddb1 swarm(T1): Implement math helpers with tests (attempt 1)
647fbec swarm(T2): Implement greet helper with tests (attempt 1)
5a9e590 initial fixture
```

Per-task details from the generated `report.md`:

| Task | Status | Attempts | Model | Merge commit | Files |
|---|---|---|---|---|---|
| T1 | merged | 1 | opencode/deepseek-v4.1-flash-free | 0a3062ad | `src/math.ts`, `tests/math.test.ts` |
| T2 | merged | 1 | opencode/deepseek-v4.1-flash-free | 0d41e2eb | `src/greet.ts`, `tests/greet.test.ts` |
| T3 | merged | 1 | opencode/deepseek-v4.1-flash-free | 75440ff5 | `src/index.ts`, `tests/index.test.ts` |

After the run, `swarm status` and `swarm logs` read the persisted state
normally, `git worktree list` showed only the main working tree (task worktrees
removed), and `systemctl --user is-active opencode-unlimited-guard.service`
reported `active`.

## MVP criterion checklist

| Criterion | Result |
|---|---|
| Test repository | Temporary Bun/TS fixture repo with typecheck/lint/test gates |
| ≥ 3 tasks | 3 tasks in a DAG (T1, T2 parallel → T3) |
| Unattended `swarm run` | Ran to completion without human intervention |
| Integration branch green | `swarm/real-smoke-1`: typecheck, lint, test all passed |
| Scope respected | 0 scope violations; each task touched only declared files |
| ≤ 2 retries/task | 0 retries used (each task merged on attempt 1) |
| Report with request counts | `report.md` / `summary.json` with 37 requests split by model/role |

## Caveats

- Both lanes shared the host egress bucket in this run; per-lane WARP egress
  and per-`/64` quota measurement were not exercised here (see
  [phase-0-findings.md](phase-0-findings.md)).
- Retry paths (scope violation, test tampering, review rejection, merge
  conflict/resolver, quota parking/failover) are covered by the deterministic
  mock-lane tests rather than this happy-path real run.
- Gate auto-detection used `npm run ...` for the fixture because it had no
  lockfile; projects with a lockfile get the matching package manager.
