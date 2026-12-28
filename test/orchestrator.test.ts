import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { StateStore } from "../src/db.ts";
import { runSwarm, type LaneFactory } from "../src/orchestrator.ts";
import type {
  LaneBackend,
  ModelTurnResult,
  QuotaEvent,
  StructuredError,
  SwarmConfig,
  TurnRequest,
} from "../src/types.ts";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.com",
};

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, env: GIT_ENV, encoding: "utf8" }).trim();
}

const TYPECHECK_SCRIPT = String.raw`import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

const transpiler = new Bun.Transpiler({ loader: "ts" });
let failed = false;
for (const dir of ["src", "tests"]) {
  let files: string[] = [];
  try {
    files = walk(dir);
  } catch {
    continue;
  }
  for (const file of files) {
    try {
      transpiler.transformSync(readFileSync(file, "utf8"));
    } catch (err) {
      failed = true;
      console.error("typecheck " + file + ": " + err);
    }
  }
}
if (failed) process.exit(1);
console.log("typecheck ok");
`;

const LINT_SCRIPT = String.raw`import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

let failed = false;
for (const dir of ["src", "tests"]) {
  let files: string[] = [];
  try {
    files = walk(dir);
  } catch {
    continue;
  }
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    if (/console\.log\(|debugger|\bTODO\b/.test(text)) {
      failed = true;
      console.error("lint " + file + ": forbidden pattern");
    }
  }
}
if (existsSync("src/math.ts") && existsSync("src/greet.ts")) {
  const index = existsSync("src/index.ts") ? readFileSync("src/index.ts", "utf8") : "";
  if (!/export \* from "\.\/greet"/.test(index)) {
    failed = true;
    console.error("lint src/index.ts: must re-export greet when both math and greet modules exist");
  }
}
if (failed) process.exit(1);
console.log("lint ok");
`;

const TEST_SCRIPT = String.raw`import { spawnSync } from "node:child_process";

const res = spawnSync(process.execPath, ["test", "tests"], { stdio: "inherit" });
process.exit(res.status ?? 1);
`;

const INITIAL_README = "swarm fixture repository\n";

function createFixtureRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "swarm-orch-"));
  mkdirSync(join(repo, "gates"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "tests"), { recursive: true });
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify(
      {
        name: "swarm-fixture",
        private: true,
        type: "module",
        scripts: {
          typecheck: "bun run gates/typecheck.ts",
          lint: "bun run gates/lint.ts",
          test: "bun run gates/test.ts",
        },
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(join(repo, "gates", "typecheck.ts"), TYPECHECK_SCRIPT);
  writeFileSync(join(repo, "gates", "lint.ts"), LINT_SCRIPT);
  writeFileSync(join(repo, "gates", "test.ts"), TEST_SCRIPT);
  writeFileSync(join(repo, "src", "index.ts"), 'export const APP_NAME = "swarm-fixture";\n');
  writeFileSync(
    join(repo, "tests", "fixture.test.ts"),
    [
      'import { expect, test } from "bun:test";',
      'import { APP_NAME } from "../src/index";',
      "",
      'test("fixture loads", () => {',
      '  expect(APP_NAME).toBe("swarm-fixture");',
      "});",
      "",
    ].join("\n"),
  );
  writeFileSync(join(repo, "README.md"), INITIAL_README);
  git(repo, "init", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "initial fixture");
  return repo;
}

const PLANNER_JSON = JSON.stringify({
  tasks: [
    {
      id: "T1",
      title: "Add math helpers",
      description: "Implement add(a, b) and mul(a, b) in src/math.ts with bun:test tests.",
      touches: ["src/math.ts", "tests/math.test.ts"],
      acceptance: ["add(2, 3) === 5", "mul(2, 3) === 6"],
      dependsOn: [],
    },
    {
      id: "T2",
      title: "Export helpers from index",
      description: "Re-export all helpers from src/index.ts while keeping APP_NAME, with tests.",
      touches: ["src/index.ts", "tests/index.test.ts"],
      acceptance: ["src/index.ts exports add, mul and greet when present", "APP_NAME is preserved"],
      dependsOn: ["T1", "T3"],
    },
    {
      id: "T3",
      title: "Add greet helper",
      description: "Implement greet(name) in src/greet.ts returning 'Hello, <name>!' with tests.",
      touches: ["src/greet.ts", "tests/greet.test.ts"],
      acceptance: ["greet('Ada') === 'Hello, Ada!'"],
      dependsOn: [],
    },
  ],
});

interface MockOutcome {
  text?: string;
  outcome?: "succeeded" | "failed";
  error?: StructuredError;
  quota?: boolean;
}

interface MockOptions {
  quotaLaneId?: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class MockController {
  readonly stats = {
    activeTurns: 0,
    maxActiveTurns: 0,
    busyViolations: 0,
    turnsByLane: new Map<string, number>(),
  };
  private readonly reviewCounts = new Map<string, number>();
  private quotaConsumed = false;

  constructor(private readonly opts: MockOptions = {}) {}

  private writeFile(dir: string, rel: string, content: string): void {
    const file = join(dir, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }

  private writeTaskFiles(dir: string, taskId: string, attempt: number): string {
    if (taskId === "T1") {
      const header = attempt > 1 ? "// math helpers reviewed in attempt 2\n" : "";
      this.writeFile(
        dir,
        "src/math.ts",
        header +
          "export function add(a: number, b: number): number {\n  return a + b;\n}\n\n" +
          "export function mul(a: number, b: number): number {\n  return a * b;\n}\n",
      );
      this.writeFile(
        dir,
        "tests/math.test.ts",
        [
          'import { expect, test } from "bun:test";',
          'import { add, mul } from "../src/math";',
          "",
          'test("add", () => {',
          "  expect(add(2, 3)).toBe(5);",
          "});",
          "",
          'test("mul", () => {',
          "  expect(mul(2, 3)).toBe(6);",
          "});",
          "",
        ].join("\n"),
      );
      return "Implemented math helpers with tests.";
    }
    if (taskId === "T3") {
      this.writeFile(
        dir,
        "src/greet.ts",
        'export function greet(name: string): string {\n  return "Hello, " + name + "!";\n}\n',
      );
      this.writeFile(
        dir,
        "tests/greet.test.ts",
        [
          'import { expect, test } from "bun:test";',
          'import { greet } from "../src/greet";',
          "",
          'test("greet", () => {',
          '  expect(greet("Ada")).toBe("Hello, Ada!");',
          "});",
          "",
        ].join("\n"),
      );
      if (attempt === 1) {
        // Deliberate scope violation: README.md is outside T3's touches contract.
        this.writeFile(dir, "README.md", "out of scope change by T3 attempt 1\n");
      }
      return `Implemented greet helper (attempt ${attempt}).`;
    }
    if (taskId === "T2") {
      const indexPath = join(dir, "src/index.ts");
      const current = existsSync(indexPath) ? readFileSync(indexPath, "utf8") : "";
      const keepGreet = current.includes('export * from "./greet"') ? 'export * from "./greet";\n' : "";
      this.writeFile(
        dir,
        "src/index.ts",
        'export const APP_NAME = "swarm-fixture";\n' + keepGreet + 'export * from "./math";\n',
      );
      this.writeFile(
        dir,
        "tests/index.test.ts",
        [
          'import { expect, test } from "bun:test";',
          'import { APP_NAME, add } from "../src/index";',
          "",
          'test("index re-exports math", () => {',
          '  expect(APP_NAME).toBe("swarm-fixture");',
          "  expect(add(4, 5)).toBe(9);",
          "});",
          "",
        ].join("\n"),
      );
      return "Re-exported helpers from src/index.ts with tests.";
    }
    return `Implemented ${taskId} (attempt ${attempt}).`;
  }

  private resolve(dir: string, taskId: string): string {
    // Rebuild the barrel file from what is present in this worktree. This also
    // discards merge conflict markers if the sync merge conflicted.
    const hasGreet = existsSync(join(dir, "src/greet.ts"));
    const hasMath = existsSync(join(dir, "src/math.ts"));
    let out = 'export const APP_NAME = "swarm-fixture";\n';
    if (hasGreet) out += 'export * from "./greet";\n';
    if (hasMath) out += 'export * from "./math";\n';
    this.writeFile(dir, "src/index.ts", out);
    return `Resolver rebuilt src/index.ts for ${taskId} (math=${hasMath}, greet=${hasGreet}).`;
  }

  async handle(lane: MockLane, req: TurnRequest): Promise<MockOutcome> {
    const role = /\[ROLE:([a-z]+)\]/.exec(req.prompt)?.[1] ?? "unknown";
    const taskId = /\[TASK:([^\]]+)\]/.exec(req.prompt)?.[1] ?? "";
    const attempt = Number(/\[ATTEMPT:(\d+)\]/.exec(req.prompt)?.[1] ?? "1");

    if (this.opts.quotaLaneId === lane.id && !this.quotaConsumed && role === "coder") {
      this.quotaConsumed = true;
      return {
        outcome: "failed",
        error: { type: "RateLimitError", message: "Too many requests", status: 429 },
        quota: true,
      };
    }

    await delay(role === "coder" ? 70 : 15);

    if (role === "planner") return { text: PLANNER_JSON };
    if (role === "coder" || role === "tester") {
      return { text: this.writeTaskFiles(req.directory, taskId, attempt) };
    }
    if (role === "reviewer") {
      const count = (this.reviewCounts.get(taskId) ?? 0) + 1;
      this.reviewCounts.set(taskId, count);
      if (taskId === "T1" && count === 1) {
        return {
          text: JSON.stringify({
            verdict: "reject",
            issues: ["Add a clarifying comment to the math helpers and keep the tests intact."],
            summary: "needs a clarifying comment",
          }),
        };
      }
      return { text: JSON.stringify({ verdict: "approve", issues: [], summary: "looks good" }) };
    }
    if (role === "resolver") {
      return { text: this.resolve(req.directory, taskId) };
    }
    return { text: "ok" };
  }
}

class MockLane implements LaneBackend {
  readonly kind = "mock";
  private busy = false;
  private queue: QuotaEvent[] = [];

  constructor(
    readonly id: string,
    readonly index: number,
    private readonly controller: MockController,
  ) {}

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  drainQuotaEvents(): QuotaEvent[] {
    const out = this.queue;
    this.queue = [];
    return out;
  }

  async runTurn(req: TurnRequest): Promise<ModelTurnResult> {
    if (this.busy) this.controller.stats.busyViolations += 1;
    this.busy = true;
    this.controller.stats.activeTurns += 1;
    this.controller.stats.maxActiveTurns = Math.max(
      this.controller.stats.maxActiveTurns,
      this.controller.stats.activeTurns,
    );
    this.controller.stats.turnsByLane.set(this.id, (this.controller.stats.turnsByLane.get(this.id) ?? 0) + 1);
    const startedAt = Date.now();
    try {
      const out = await this.controller.handle(this, req);
      if (out.quota) {
        this.queue.push({
          laneId: this.id,
          at: Date.now(),
          kind: "rate-limit",
          text: out.error?.message ?? "quota limit",
        });
      }
      const result: ModelTurnResult = {
        sessionId: `mock-${this.id}-${startedAt}`,
        laneId: this.id,
        model: req.model,
        agent: req.agent,
        directory: req.directory,
        outcome: out.outcome ?? "succeeded",
        texts: out.text ? [out.text] : [],
        toolCalls: [],
        requests: out.quota ? 0 : 1,
        tokens: { input: 120, output: 60, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        durationMs: Date.now() - startedAt,
        quota: out.quota ?? false,
      };
      if (out.error) result.error = out.error;
      return result;
    } finally {
      this.busy = false;
      this.controller.stats.activeTurns -= 1;
    }
  }
}

function makeFactory(controller: MockController): LaneFactory {
  return async ({ config }) => ({
    lanes: Array.from({ length: config.lanes.count }, (_, i) => new MockLane(`lane-${i + 1}`, i, controller)),
    errors: [],
  });
}

function testConfig(overrides: Partial<SwarmConfig> = {}): SwarmConfig {
  const cfg = defaultConfig();
  cfg.rotation.lockGuard = false;
  cfg.gates.timeoutMs = 60_000;
  cfg.lanes.count = 2;
  cfg.maxParallelTasks = 2;
  cfg.maxRetriesPerTask = 2;
  return { ...cfg, ...overrides };
}

function readEvents(repo: string, runId: string): Array<Record<string, unknown>> {
  const file = join(repo, ".swarm", "runs", runId, "events.jsonl");
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("orchestrator end-to-end with mock lanes", () => {
  test(
    "runs a DAG of 3 tasks in parallel worktrees with scope checks, review, resolver, merge queue and autopilot",
    async () => {
      const repo = createFixtureRepo();
      const controller = new MockController();
      const config = testConfig();
      const baseShaBefore = git(repo, "rev-parse", "HEAD");
      try {
        const summary = await runSwarm({
          repoDir: repo,
          goal: "Add math and greeting helpers and export them",
          config,
          runId: "test-run-happy",
          laneFactory: makeFactory(controller),
          human: null,
        });

        expect(summary.status).toBe("succeeded");
        expect(summary.tasksTotal).toBe(3);
        expect(summary.tasksMerged).toBe(3);
        expect(summary.tasksFailed).toBe(0);
        expect(summary.mergedToBase).toBe(true);
        expect(summary.autopilotNote).toBeNull();
        expect(summary.mergedBaseSha).toBeTruthy();
        expect(summary.mergedBaseSha).not.toBe(baseShaBefore);
        expect(summary.integrationSha).toBe(summary.mergedBaseSha);
        expect(summary.requestsTotal).toBeGreaterThanOrEqual(9);
        expect(Object.keys(summary.requestsByModel).sort()).toEqual([
          "opencode/deepseek-v4.1-flash-free",
          "opencode/hy4-flash-free",
        ]);
        expect(summary.quotaEvents).toEqual([]);

        // Base branch was fast-forwarded and contains the merged work.
        expect(git(repo, "rev-parse", "main")).toBe(summary.mergedBaseSha ?? "");
        expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
        expect(git(repo, "status", "--porcelain")).toBe("");
        expect(readFileSync(join(repo, "README.md"), "utf8")).toBe(INITIAL_README);
        expect(readFileSync(join(repo, "src/math.ts"), "utf8")).toContain("export function add");
        expect(readFileSync(join(repo, "src/math.ts"), "utf8")).toContain("reviewed");
        expect(readFileSync(join(repo, "src/greet.ts"), "utf8")).toContain("Hello, ");
        const index = readFileSync(join(repo, "src/index.ts"), "utf8");
        expect(index).toContain('export * from "./math"');
        expect(index).toContain('export * from "./greet"');
        expect(index).toContain("APP_NAME");
        expect(existsSync(join(repo, "tests/index.test.ts"))).toBe(true);
        expect(existsSync(join(repo, "tests/math.test.ts"))).toBe(true);
        expect(existsSync(join(repo, "tests/greet.test.ts"))).toBe(true);

        // Worktrees and per-task branches were cleaned up; integration branch remains.
        expect(existsSync(join(repo, ".swarm/worktrees/test-run-happy"))).toBe(false);
        const worktrees = git(repo, "worktree", "list", "--porcelain");
        expect(worktrees.match(/^worktree /gm)?.length).toBe(1);
        const taskBranches = git(repo, "branch", "--list", "swarm/test-run-happy-task-*");
        expect(taskBranches).toBe("");
        expect(git(repo, "branch", "--list", "swarm/test-run-happy")).toContain("swarm/test-run-happy");

        // Files in the run dir.
        const runDir = join(repo, ".swarm", "runs", "test-run-happy");
        const report = readFileSync(join(runDir, "report.md"), "utf8");
        expect(report).toContain("# Swarm run `test-run-happy`");
        expect(report).toContain("succeeded");
        expect(report).toContain("| T1 |");
        expect(report).toContain("| T2 |");
        expect(report).toContain("| T3 |");
        expect(report).toContain("Model requests:");
        expect(report).toContain("Autopilot");
        const tasksJson = JSON.parse(readFileSync(join(runDir, "tasks.json"), "utf8")) as {
          tasks: Array<{ id: string; dependsOn: string[] }>;
        };
        expect(tasksJson.tasks.map((t) => t.id)).toEqual(["T1", "T2", "T3"]);
        expect(tasksJson.tasks[1]!.dependsOn).toEqual(["T1", "T3"]);
        const summaryJson = JSON.parse(readFileSync(join(runDir, "summary.json"), "utf8")) as {
          runId: string;
          status: string;
        };
        expect(summaryJson.runId).toBe("test-run-happy");
        expect(summaryJson.status).toBe("succeeded");

        // Persisted state.
        const store = new StateStore(join(repo, ".swarm", "state.db"));
        try {
          const run = store.getRun("test-run-happy");
          expect(run?.status).toBe("succeeded");
          expect(run?.report_path).toBe(join(runDir, "report.md"));
          const tasks = store.listTasks("test-run-happy");
          const byId = new Map(tasks.map((t) => [t.id, t]));
          expect(byId.get("T2")!.attempts).toBe(1);
          // T1: coder attempt 1 -> review reject -> coder attempt 2 -> approve.
          // T3: attempt 1 scope violation -> attempt 2 clean.
          // Whichever of T1/T3 merges second triggers an integration lint failure
          // resolved by one resolver attempt (shared retry budget).
          expect(byId.get("T1")!.attempts + byId.get("T3")!.attempts).toBe(5);
          expect(Math.max(byId.get("T1")!.attempts, byId.get("T3")!.attempts)).toBe(3);
          expect(byId.get("T1")!.review_json ?? "").toContain("approve");
          expect(byId.get("T3")!.review_json ?? "").toContain("approve");
          for (const t of tasks) {
            expect(t.status).toBe("merged");
            expect(t.merge_commit).toBeTruthy();
          }
          const turns = store.listTurns("test-run-happy");
          const quotaTurns = turns.filter((t) => t.status === "quota");
          expect(quotaTurns).toHaveLength(0);
          expect(turns.some((t) => t.role === "resolver" && t.status === "succeeded")).toBe(true);
          expect(turns.some((t) => t.role === "planner" && t.status === "succeeded")).toBe(true);
          // Reviewer used a different model family than the coder.
          const reviewerTurns = turns.filter((t) => t.role === "reviewer");
          expect(reviewerTurns.length).toBeGreaterThanOrEqual(4);
        } finally {
          store.close();
        }

        // Events: scope violation, review rejection, resolver, merge order, autopilot.
        const events = readEvents(repo, "test-run-happy");
        expect(events.filter((e) => e.type === "task.scope_violation")).toHaveLength(1);
        expect(events.find((e) => e.type === "task.scope_violation")?.taskId).toBe("T3");
        expect(events.filter((e) => e.type === "task.review_rejected")).toHaveLength(1);
        expect(events.find((e) => e.type === "task.review_rejected")?.taskId).toBe("T1");
        const resolverEvents = events.filter((e) => e.type === "merge.resolver_started");
        expect(resolverEvents.length).toBeGreaterThanOrEqual(1);
        expect(events.filter((e) => e.type === "task.merged")).toHaveLength(3);
        expect(events.filter((e) => e.type === "autopilot.merged")).toHaveLength(1);
        const mergedIdx = (id: string) => events.findIndex((e) => e.type === "task.merged" && e.taskId === id);
        const startedIdx = (id: string) => events.findIndex((e) => e.type === "task.started" && e.taskId === id);
        expect(startedIdx("T2")).toBeGreaterThan(mergedIdx("T1"));
        expect(startedIdx("T2")).toBeGreaterThan(mergedIdx("T3"));
        expect(startedIdx("T1")).toBeLessThan(mergedIdx("T1"));

        // Two lanes ran concurrently and no lane ever ran two turns at once.
        expect(controller.stats.maxActiveTurns).toBeGreaterThanOrEqual(2);
        expect(controller.stats.busyViolations).toBe(0);
        expect(controller.stats.turnsByLane.get("lane-1") ?? 0).toBeGreaterThan(0);
        expect(controller.stats.turnsByLane.get("lane-2") ?? 0).toBeGreaterThan(0);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    },
    120_000,
  );

  test(
    "parks a quota-limited lane, fails over to the other lane, and retries the turn there",
    async () => {
      const repo = createFixtureRepo();
      const workDir = mkdtempSync(join(tmpdir(), "swarm-tasks-"));
      const tasksFile = join(workDir, "tasks.json");
      writeFileSync(
        tasksFile,
        JSON.stringify({
          tasks: [
            {
              id: "T1",
              title: "Add math helpers",
              description: "Implement add and mul in src/math.ts with tests.",
              touches: ["src/math.ts", "tests/math.test.ts"],
              acceptance: ["add(2,3) === 5"],
              dependsOn: [],
            },
          ],
        }),
      );
      const controller = new MockController({ quotaLaneId: "lane-1" });
      const config = testConfig({
        maxParallelTasks: 1,
        rotation: {
          ...defaultConfig().rotation,
          lockGuard: false,
          quotaParkMs: 60_000,
          maxQuotaWaitMs: 2_000,
        },
      });
      try {
        const summary = await runSwarm({
          repoDir: repo,
          goal: "Add math helpers",
          config,
          runId: "test-run-quota",
          tasksFile,
          laneFactory: makeFactory(controller),
          human: null,
        });

        expect(summary.status).toBe("succeeded");
        expect(summary.tasksMerged).toBe(1);
        expect(summary.mergedToBase).toBe(true);
        expect(summary.quotaEvents).toHaveLength(1);
        expect(summary.quotaEvents[0]!.laneId).toBe("lane-1");
        expect(summary.quotaEvents[0]!.kind).toBe("rate-limit");
        const quotaTurns = summary.turns.filter((t) => t.status === "quota");
        expect(quotaTurns).toHaveLength(1);
        expect(quotaTurns[0]!.laneId).toBe("lane-1");
        // coder turn 1 quota-failed on lane-1, coder turn 2 succeeded on lane-2,
        // review rejected T1 once, coder turn 3 succeeded and was approved.
        const coderTurns = summary.turns.filter((t) => t.role === "coder");
        expect(coderTurns).toHaveLength(3);
        expect(coderTurns.every((t) => t.laneId === "lane-2" || t.status === "quota")).toBe(true);
        expect(coderTurns.filter((t) => t.laneId === "lane-2" && t.status === "succeeded")).toHaveLength(2);
        // Lane-1 was parked after the quota hit, so all later turns used lane-2.
        expect(controller.stats.turnsByLane.get("lane-1")).toBe(1);
        expect(controller.stats.turnsByLane.get("lane-2") ?? 0).toBeGreaterThanOrEqual(4);

        const store = new StateStore(join(repo, ".swarm", "state.db"));
        try {
          const tasks = store.listTasks("test-run-quota");
          expect(tasks[0]!.status).toBe("merged");
          expect(tasks[0]!.attempts).toBe(2);
        } finally {
          store.close();
        }
        const events = readEvents(repo, "test-run-quota");
        expect(events.some((e) => e.type === "quota.hit" && e.laneId === "lane-1")).toBe(true);
      } finally {
        rmSync(repo, { recursive: true, force: true });
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    90_000,
  );
});
