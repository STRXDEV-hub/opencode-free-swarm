#!/usr/bin/env bun
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  CONFIG_RELATIVE_PATH,
  ConfigError,
  defaultConfig,
  loadConfig,
  parsePrivacy,
  validateConfig,
  writeDefaultConfig,
} from "./config.ts";
import { StateStore, parseTaskSpecsFromRow, type RunRow, type TaskRow, type TurnRow } from "./db.ts";
import { formatDoctorReport, runDoctor } from "./doctor.ts";
import { formatEventHuman, readEvents, type SwarmEvent } from "./events.ts";
import { ensureExclude, repoRoot as findRepoRoot } from "./git.ts";
import { applyPrivacyPolicy } from "./models.ts";
import { isPidRunning } from "./opencode-env.ts";
import { runSwarm } from "./orchestrator.ts";
import type { RunSummary, SwarmConfig } from "./types.ts";
import { errorMessage, formatDuration, readJsonFile, sleep } from "./util.ts";

const VERSION: string = (() => {
  try {
    const parsed = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as {
      version?: string;
    };
    return parsed.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

const BOOL_FLAGS = new Set([
  "dry-plan",
  "json",
  "shared",
  "force",
  "probe",
  "follow",
  "watch",
  "help",
  "version",
  "autopilot",
  "review",
  "quiet",
]);

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      let key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      if (!key) throw new UsageError(`Invalid flag "${arg}"`);
      if (eq >= 0) {
        flags.set(key, arg.slice(eq + 1));
        continue;
      }
      if (key.startsWith("no-")) {
        key = key.slice(3);
        flags.set(key, false);
        continue;
      }
      if (BOOL_FLAGS.has(key)) {
        flags.set(key, true);
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new UsageError(`Flag --${key} requires a value`);
      }
      flags.set(key, next);
      i++;
      continue;
    }
    if (arg === "-h") {
      flags.set("help", true);
      continue;
    }
    if (arg === "-v") {
      flags.set("version", true);
      continue;
    }
    if (arg === "-f") {
      flags.set("follow", true);
      continue;
    }
    if (arg === "-j") {
      flags.set("json", true);
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) throw new UsageError(`Unknown flag "${arg}"`);
    positionals.push(arg);
  }
  return { positionals, flags };
}

function flag(parsed: ParsedArgs, key: string): string | undefined {
  const v = parsed.flags.get(key);
  return typeof v === "string" ? v : undefined;
}

function bool(parsed: ParsedArgs, key: string): boolean {
  return parsed.flags.get(key) === true;
}

function has(parsed: ParsedArgs, key: string): boolean {
  return parsed.flags.has(key);
}

function parseIntFlag(parsed: ParsedArgs, key: string): number | undefined {
  const raw = flag(parsed, key);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new UsageError(`--${key} must be an integer, got "${raw}"`);
  return n;
}

async function requireRepoRoot(dir: string): Promise<string> {
  try {
    return await findRepoRoot(dir);
  } catch {
    throw new UsageError(`Not inside a git repository: ${dir}. Run "git init" and make an initial commit first.`);
  }
}

function configOverrides(parsed: ParsedArgs, config: SwarmConfig): void {
  const lanes = parseIntFlag(parsed, "lanes");
  if (lanes !== undefined) {
    if (lanes < 1 || lanes > 16) throw new UsageError("--lanes must be between 1 and 16");
    config.lanes.count = lanes;
  }
  const maxParallel = parseIntFlag(parsed, "max-parallel");
  if (maxParallel !== undefined) {
    if (maxParallel < 1) throw new UsageError("--max-parallel must be >= 1");
    config.maxParallelTasks = maxParallel;
  }
  const privacy = flag(parsed, "privacy");
  if (privacy !== undefined) config.privacy = parsePrivacy(privacy);
  if (has(parsed, "autopilot")) config.autopilot = bool(parsed, "autopilot");
  const base = flag(parsed, "base-branch");
  if (base !== undefined) config.baseBranch = base;
  const maxRetries = parseIntFlag(parsed, "max-retries");
  if (maxRetries !== undefined) config.maxRetriesPerTask = maxRetries;
  if (bool(parsed, "shared")) {
    config.lanes.mode = "shared";
    config.lanes.count = 1;
  }
  if (has(parsed, "review")) config.review.enabled = bool(parsed, "review");
  const rotationCommand = flag(parsed, "rotation-command");
  if (rotationCommand !== undefined) config.rotation.command = rotationCommand;
  validateConfig(config);
}

function loadConfigForRun(root: string, parsed: ParsedArgs): { config: SwarmConfig; configPath: string | null } {
  const explicit = flag(parsed, "config");
  const configPath = explicit ? resolve(explicit) : null;
  const config = loadConfig(root, configPath ?? undefined);
  configOverrides(parsed, config);
  return { config, configPath };
}

const HELP = `swarm ${VERSION} - deterministic OpenCode free-model swarm orchestrator

Usage:
  swarm <command> [options]

Commands:
  init                 Create .swarm/config.json in the current git repository
  doctor               Check git, OpenCode, credentials, models, egress and rotation
  plan "<goal>"        Ask the planner for a task DAG without executing it
  run "<goal>"         Plan, execute tasks in worktrees, gate, review and merge
  status               Show the latest run (or --run <id>) from .swarm/state.db
  stop                 Stop the active swarm run and its lane servers
  logs                 Print run events (or follow them with -f)
  help [command]       Show this help

Common options:
  --config <file>        Path to config JSON (default: .swarm/config.json)
  --lanes <n>            Number of isolated OpenCode lane servers (default 2)
  --max-parallel <n>     Maximum tasks executing in parallel
  --privacy <mode>       "zero-retention" (default) or "open"
  --base-branch <name>   Base branch (default: current branch)
  --max-retries <n>      Retries per task shared by coder/review/merge (default 2)
  --rotation-command <c> Shell hook run after a quota event (per lane env vars)
  --json                 Print machine-readable JSON (where supported)
  --dry-plan             (run) Plan only; do not execute tasks
  --tasks <file>         (run) Use an existing tasks JSON instead of the planner
  --goal-file <file>     (run/plan) Read the goal text from a file
  --run-id <id>          (run/plan) Use an explicit run id (default: timestamp + random)
  --autopilot/--no-autopilot  Enable/disable merging the integration branch into base
  --review/--no-review   Enable/skip the independent reviewer pass for this run
  --shared               Use the running shared OpenCode service (1 lane)
  --dir <path>           (init) Repository directory (default: current directory)
  --quiet                Suppress human progress lines during run/plan

Status/logs/stop options:
  --run <id>             Target a specific run id (default: latest / active)
  --watch                (status) Refresh every 2 seconds until the run finishes
  --follow, -f           (logs) Follow new events
  --events <n>           (logs) Print the last n events (default 100)
  --force                (stop) Kill immediately without waiting for cleanup

Examples:
  swarm init
  swarm doctor --probe
  swarm plan "Add a slugify helper with tests"
  swarm run "Add a slugify helper with tests" --lanes 2 --max-parallel 2
  swarm run --tasks .swarm/tasks.json --no-autopilot
`;

function printRunSummary(summary: RunSummary, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log("");
  console.log(`Run:      ${summary.runId}`);
  console.log(`Status:   ${summary.status}`);
  console.log(`Goal:     ${summary.goal}`);
  console.log(`Tasks:    ${summary.tasksMerged}/${summary.tasksTotal} merged${summary.tasksFailed ? `, ${summary.tasksFailed} failed/blocked` : ""}`);
  console.log(`Requests: ${summary.requestsTotal} (${Object.entries(summary.requestsByModel).map(([m, n]) => `${m}=${n}`).join(", ") || "none"})`);
  console.log(`Duration: ${formatDuration(summary.durationMs)}`);
  if (summary.status !== "planned") {
    console.log(`Integration: ${summary.integrationBranch}${summary.integrationSha ? ` @ ${summary.integrationSha.slice(0, 8)}` : ""}`);
  }
  if (summary.mergedToBase) {
    console.log(`Autopilot: fast-forwarded ${summary.baseBranch} to ${summary.mergedBaseSha?.slice(0, 8) ?? "?"}`);
  } else if (summary.autopilotNote) {
    console.log(`Autopilot: ${summary.autopilotNote}`);
  }
  if (summary.quotaEvents.length > 0) {
    console.log(`Quota events: ${summary.quotaEvents.length}`);
  }
  if (summary.warnings.length > 0) {
    console.log(`Warnings: ${summary.warnings.length} (see report)`);
  }
  if (summary.error) console.log(`Error:    ${summary.error}`);
  if (summary.reportPath) console.log(`Report:   ${summary.reportPath}`);
}

async function cmdInit(parsed: ParsedArgs): Promise<number> {
  const dir = flag(parsed, "dir") ?? process.cwd();
  const root = await requireRepoRoot(dir);
  const config = defaultConfig();
  try {
    configOverrides(parsed, config);
  } catch (err) {
    if (err instanceof ConfigError || err instanceof UsageError) {
      console.error(`swarm init: ${err.message}`);
      return 2;
    }
    throw err;
  }
  await ensureExclude(root, [".swarm/", "node_modules/"]);
  try {
    const file = writeDefaultConfig(root, config, bool(parsed, "force"));
    console.log(`Created ${file}`);
    console.log(`Next: edit the config if needed, then run swarm doctor and swarm run "<goal>".`);
    return 0;
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`swarm init: ${err.message}`);
      return 1;
    }
    throw err;
  }
}

async function cmdDoctor(parsed: ParsedArgs): Promise<number> {
  let root: string | null = null;
  try {
    root = await findRepoRoot(process.cwd());
  } catch {
    root = null;
  }
  let config: SwarmConfig;
  let configPath: string | null = null;
  try {
    if (root) {
      const loaded = loadConfigForRun(root, parsed);
      config = loaded.config;
      configPath = loaded.configPath ?? join(root, CONFIG_RELATIVE_PATH);
    } else {
      config = defaultConfig();
      configOverrides(parsed, config);
    }
  } catch (err) {
    if (err instanceof ConfigError || err instanceof UsageError) {
      console.error(`swarm doctor: ${err.message}`);
      return 2;
    }
    throw err;
  }
  const report = await runDoctor({
    repoDir: root ?? process.cwd(),
    config,
    probe: bool(parsed, "probe"),
    configPath,
  });
  if (bool(parsed, "json")) console.log(JSON.stringify(report, null, 2));
  else console.log(formatDoctorReport(report));
  return report.ok ? 0 : 1;
}

async function cmdRun(parsed: ParsedArgs, dryPlan: boolean): Promise<number> {
  const root = await requireRepoRoot(process.cwd());
  let config: SwarmConfig;
  try {
    config = loadConfigForRun(root, parsed).config;
  } catch (err) {
    if (err instanceof ConfigError || err instanceof UsageError) {
      console.error(`swarm: ${err.message}`);
      return 2;
    }
    throw err;
  }
  let goal = parsed.positionals.join(" ").trim();
  const goalFile = flag(parsed, "goal-file");
  if (goalFile) {
    const file = resolve(goalFile);
    if (!existsSync(file)) {
      console.error(`swarm: goal file not found: ${file}`);
      return 1;
    }
    goal = readFileSync(file, "utf8").trim();
  }
  const tasksFile = flag(parsed, "tasks");
  if (!goal && !tasksFile) {
    console.error(`swarm: missing goal. Try: swarm ${dryPlan ? "plan" : "run"} "Add a feature with tests"`);
    return 2;
  }
  if (dryPlan && tasksFile && !goal) goal = `Execute tasks from ${tasksFile}`;
  if (!goal && tasksFile) goal = `Execute tasks from ${tasksFile}`;

  const privacyCheck = applyPrivacyPolicy(config);
  if (privacyCheck.errors.length > 0) {
    console.error(`swarm: ${privacyCheck.errors.join("; ")}`);
    return 2;
  }

  const abort = new AbortController();
  let signalCount = 0;
  const onSignal = () => {
    signalCount += 1;
    if (signalCount >= 2) {
      console.error("\nswarm: forcing exit");
      process.exit(130);
    }
    console.error("\nswarm: interrupt requested, finishing cleanup (press Ctrl-C again to force quit)...");
    abort.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const json = bool(parsed, "json");
  const quiet = bool(parsed, "quiet") || json;
  try {
    const summary = await runSwarm({
      repoDir: root,
      goal,
      config,
      runId: flag(parsed, "run-id"),
      dryPlan,
      tasksFile: tasksFile ?? null,
      human: quiet ? null : (line) => console.log(line),
      signal: abort.signal,
    });
    printRunSummary(summary, json);
    if (summary.status === "succeeded" || summary.status === "planned") return 0;
    if (summary.status === "interrupted") return 130;
    return 1;
  } catch (err) {
    console.error(`swarm: ${errorMessage(err)}`);
    return 1;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

interface LaneFile {
  id?: string;
  index?: number;
  kind?: string;
  url?: string;
  pid?: number | null;
  port?: number;
  proxy?: string | null;
  version?: string | null;
  startedAt?: number;
  stoppedAt?: number;
}

function readLaneFiles(runDir: string): LaneFile[] {
  const dir = join(runDir, "lanes");
  if (!existsSync(dir)) return [];
  const files: LaneFile[] = [];
  for (const name of readdirSync(dir).sort()) {
    const info = readJsonFile<LaneFile>(join(dir, name, "lane.json"));
    if (info) files.push(info);
  }
  return files;
}

function openStore(root: string): StateStore | null {
  const dbPath = join(root, ".swarm", "state.db");
  if (!existsSync(dbPath)) return null;
  return new StateStore(dbPath);
}

function formatTaskRow(row: TaskRow): string {
  const id = row.id.padEnd(5);
  const status = row.status.padEnd(15);
  const attempts = String(row.attempts).padEnd(4);
  const model = (row.model ?? "-").padEnd(36);
  return `  ${id} ${status} ${attempts} ${model} ${row.title}`;
}

function readSummary(run: RunRow): RunSummary | null {
  if (!run.summary_json) return null;
  try {
    return JSON.parse(run.summary_json) as RunSummary;
  } catch {
    return null;
  }
}

function renderStatus(root: string, store: StateStore, run: RunRow, turns: TurnRow[], tasks: TaskRow[]): string {
  const lines: string[] = [];
  const runDir = join(root, ".swarm", "runs", run.id);
  const summary = readSummary(run);
  lines.push(`Run: ${run.id}  [${run.status}]  pid=${run.pid ?? "-"}`);
  lines.push(`Goal: ${run.goal}`);
  lines.push(
    `Base: ${run.base_branch}  Integration: ${run.integration_branch}` +
      (summary?.integrationSha ? ` @ ${summary.integrationSha.slice(0, 8)}` : "") +
      (summary?.mergedToBase ? "  (merged to base)" : ""),
  );
  const merged = tasks.filter((t) => t.status === "merged").length;
  const failed = tasks.filter((t) => t.status === "failed" || t.status === "blocked").length;
  const active = tasks.filter((t) => ["running", "ready_to_merge", "merging"].includes(t.status)).length;
  lines.push(
    `Tasks: ${merged}/${tasks.length} merged, ${active} active${failed ? `, ${failed} failed/blocked` : ""}` +
      (summary ? `  |  Requests: ${summary.requestsTotal}` : ""),
  );
  if (run.error) lines.push(`Error: ${run.error}`);
  if (summary?.autopilotNote) lines.push(`Autopilot: ${summary.autopilotNote}`);

  lines.push("");
  lines.push("Tasks:");
  if (tasks.length === 0) lines.push("  (no tasks planned yet)");
  for (const t of tasks) {
    lines.push(formatTaskRow(t));
    if (t.error) lines.push(`        error: ${t.error.split("\n")[0]!.slice(0, 200)}`);
  }

  const lanes = readLaneFiles(runDir);
  lines.push("");
  if (lanes.length === 0) {
    lines.push("Lanes: (none)");
  } else {
    lines.push("Lanes:");
    for (const l of lanes) {
      const alive = l.pid ? isPidRunning(l.pid) : false;
      lines.push(
        `  ${l.id ?? "?"} kind=${l.kind ?? "?"} pid=${l.pid ?? "-"} (${alive ? "alive" : "stopped"}) port=${l.port ?? "-"} proxy=${l.proxy ?? "-"} version=${l.version ?? "-"}`,
      );
    }
  }

  const events = readEvents(join(runDir, "events.jsonl"));
  if (events.length > 0) {
    lines.push("");
    lines.push("Recent events:");
    for (const ev of events.slice(-8)) lines.push(`  ${formatEventHuman(ev)}`);
  }
  return lines.join("\n");
}

async function cmdStatus(parsed: ParsedArgs): Promise<number> {
  const root = await requireRepoRoot(process.cwd());
  const store = openStore(root);
  if (!store) {
    console.log("No swarm runs found in this repository (.swarm/state.db is missing).");
    return 0;
  }
  const explicitRun = flag(parsed, "run");
  const watch = bool(parsed, "watch");
  const json = bool(parsed, "json");
  try {
    const load = () => {
      const run = explicitRun ? store.getRun(explicitRun) : store.latestRun();
      if (!run) return null;
      return { run, tasks: store.listTasks(run.id), turns: store.listTurns(run.id) };
    };
    const first = load();
    if (!first) {
      if (json) console.log(JSON.stringify({ run: null }));
      else console.log(explicitRun ? `Run ${explicitRun} not found.` : "No swarm runs recorded yet.");
      return explicitRun ? 1 : 0;
    }
    if (watch && !json) {
      while (true) {
        const cur = load();
        if (!cur) break;
        process.stdout.write("\x1b[2J\x1b[H");
        process.stdout.write(renderStatus(root, store, cur.run, cur.turns, cur.tasks) + "\n");
        if (cur.run.status !== "running") break;
        await sleep(2000);
      }
      return 0;
    }
    const { run, tasks, turns } = first;
    if (json) {
      console.log(
        JSON.stringify(
          {
            run: { ...run, summary: readSummary(run) },
            tasks: tasks.map((row) => ({
              ...parseTaskSpecsFromRow(row),
              status: row.status,
              attempts: row.attempts,
              model: row.model,
              branch: row.branch,
              worktree: row.worktree,
              baseSha: row.base_sha,
              mergeCommit: row.merge_commit,
              files: safeParseArray(row.files_json),
              review: row.review_json ? safeParseJson(row.review_json) : null,
              error: row.error,
            })),
            turns,
            lanes: readLaneFiles(join(root, ".swarm", "runs", run.id)),
            summary: readSummary(run),
          },
          null,
          2,
        ),
      );
    } else {
      console.log(renderStatus(root, store, run, turns, tasks));
    }
    return 0;
  } finally {
    store.close();
  }
}

function safeParseArray(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch {
    return [];
  }
}

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function resolveRunDir(root: string, explicitRun: string | undefined): { runId: string; runDir: string; eventsFile: string; run: RunRow | null } | null {
  const dbPath = join(root, ".swarm", "state.db");
  const runsRoot = join(root, ".swarm", "runs");
  if (existsSync(dbPath)) {
    const store = new StateStore(dbPath);
    try {
      const run = explicitRun ? store.getRun(explicitRun) : store.latestRun();
      if (run) {
        const runDir = join(runsRoot, run.id);
        return { runId: run.id, runDir, eventsFile: join(runDir, "events.jsonl"), run };
      }
    } finally {
      store.close();
    }
  }
  if (explicitRun && existsSync(join(runsRoot, explicitRun))) {
    const runDir = join(runsRoot, explicitRun);
    return { runId: explicitRun, runDir, eventsFile: join(runDir, "events.jsonl"), run: null };
  }
  if (!explicitRun && existsSync(runsRoot)) {
    const dirs = readdirSync(runsRoot).sort();
    const last = dirs[dirs.length - 1];
    if (last) {
      const runDir = join(runsRoot, last);
      return { runId: last, runDir, eventsFile: join(runDir, "events.jsonl"), run: null };
    }
  }
  return null;
}

function formatLogLine(ev: SwarmEvent, json: boolean): string {
  return json ? JSON.stringify(ev) : formatEventHuman(ev);
}

async function cmdLogs(parsed: ParsedArgs): Promise<number> {
  const root = await requireRepoRoot(process.cwd());
  const target = resolveRunDir(root, flag(parsed, "run"));
  if (!target) {
    console.error("swarm logs: no runs found");
    return 1;
  }
  if (!existsSync(target.eventsFile)) {
    console.error(`swarm logs: no events file for run ${target.runId}`);
    return 1;
  }
  const json = bool(parsed, "json");
  const follow = bool(parsed, "follow");
  const countRaw = parseIntFlag(parsed, "events") ?? 100;
  const events = readEvents(target.eventsFile);
  for (const ev of events.slice(-Math.max(1, countRaw))) console.log(formatLogLine(ev, json));
  if (!follow) return 0;

  let offset = statSync(target.eventsFile).size;
  let remainder = "";
  let idlePolls = 0;
  while (true) {
    await sleep(300);
    let size = 0;
    try {
      size = statSync(target.eventsFile).size;
    } catch {
      break;
    }
    if (size > offset) {
      idlePolls = 0;
      const len = size - offset;
      const buf = Buffer.alloc(len);
      const fd = openSync(target.eventsFile, "r");
      try {
        readSync(fd, buf, 0, len, offset);
      } finally {
        closeSync(fd);
      }
      offset = size;
      const chunk = remainder + buf.toString("utf8");
      const lines = chunk.split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          console.log(formatLogLine(JSON.parse(line) as SwarmEvent, json));
        } catch {
          console.log(line);
        }
      }
    } else {
      idlePolls++;
      if (idlePolls >= 5) {
        let status: string | null = target.run?.status ?? null;
        const dbPath = join(root, ".swarm", "state.db");
        if (existsSync(dbPath)) {
          const store = new StateStore(dbPath);
          try {
            status = store.getRun(target.runId)?.status ?? status;
          } finally {
            store.close();
          }
        }
        if (status !== null && status !== "running") break;
        if (status === null && idlePolls >= 15) break;
      }
    }
  }
  return 0;
}

async function cmdStop(parsed: ParsedArgs): Promise<number> {
  const root = await requireRepoRoot(process.cwd());
  const store = openStore(root);
  if (!store) {
    console.log("No swarm runs found in this repository.");
    return 0;
  }
  const explicitRun = flag(parsed, "run");
  const force = bool(parsed, "force");
  let run: RunRow | null = null;
  try {
    if (explicitRun) {
      run = store.getRun(explicitRun);
      if (!run) {
        console.error(`swarm stop: run ${explicitRun} not found`);
        return 1;
      }
    } else {
      run = store.listRuns(20).find((r) => r.status === "running") ?? store.latestRun();
    }
    if (!run) {
      console.log("No swarm runs recorded yet.");
      return 0;
    }
    const runId = run.id;
    const runDir = join(root, ".swarm", "runs", runId);
    const lanePids = readLaneFiles(runDir)
      .map((l) => l.pid)
      .filter((p): p is number => typeof p === "number" && p > 0);
    const pid = run.pid ?? null;

    if (run.status !== "running" && (!pid || !isPidRunning(pid))) {
      // Still clean up any leftover lane servers.
      let killedAnyLane = false;
      for (const lanePid of lanePids) {
        if (isPidRunning(lanePid)) {
          try {
            process.kill(lanePid, "SIGTERM");
            killedAnyLane = true;
          } catch {
            /* ignore */
          }
          await sleep(200);
          if (isPidRunning(lanePid)) {
            try {
              process.kill(lanePid, "SIGKILL");
            } catch {
              /* ignore */
            }
          }
        }
      }
      console.log(`Run ${runId} is already ${run.status}.${killedAnyLane ? " Cleaned up leftover lane servers." : ""}`);
      return 0;
    }

    if (pid && pid !== process.pid && isPidRunning(pid)) {
      console.log(`Stopping run ${runId} (pid ${pid})...`);
      try {
        process.kill(pid, "SIGTERM");
      } catch (err) {
        console.error(`swarm stop: could not signal pid ${pid}: ${errorMessage(err)}`);
      }
      const waitMs = force ? 300 : 15_000;
      const started = Date.now();
      while (isPidRunning(pid) && Date.now() - started < waitMs) await sleep(250);
      if (isPidRunning(pid)) {
        console.log(`Process ${pid} did not exit in time; sending SIGKILL and cleaning up lanes.`);
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* ignore */
        }
        for (const lanePid of lanePids) {
          if (isPidRunning(lanePid)) {
            try {
              process.kill(lanePid, "SIGTERM");
            } catch {
              /* ignore */
            }
          }
        }
        await sleep(300);
        for (const lanePid of lanePids) {
          if (isPidRunning(lanePid)) {
            try {
              process.kill(lanePid, "SIGKILL");
            } catch {
              /* ignore */
            }
          }
        }
      }
    } else {
      console.log(`Run ${runId} has no live process (pid ${pid ?? "-"}); cleaning up state.`);
    }

    const fresh = store.getRun(runId);
    if (fresh && fresh.status === "running") {
      const finishedAt = Date.now();
      store.updateRun(runId, { status: "interrupted", finished_at: finishedAt, updated_at: finishedAt, error: "stopped by user" });
    }
    const lockFile = join(root, ".swarm", "lock");
    const lock = readJsonFile<{ pid?: number; runId?: string }>(lockFile);
    if (lock && (lock.runId === runId || (lock.pid !== undefined && !isPidRunning(lock.pid)))) {
      try {
        unlinkSync(lockFile);
      } catch {
        /* ignore */
      }
    }
    const rotLock = join(root, ".swarm", "rotation.lock");
    const rot = readJsonFile<{ pid?: number; runId?: string }>(rotLock);
    if (rot && (rot.runId === runId || (rot.pid !== undefined && !isPidRunning(rot.pid)))) {
      try {
        unlinkSync(rotLock);
      } catch {
        /* ignore */
      }
    }
    console.log(fresh && fresh.status === "running" ? `Run ${runId} stopped.` : `Run ${runId} stopped (status: ${store.getRun(runId)?.status ?? "unknown"}).`);
    return 0;
  } finally {
    store.close();
  }
}

async function main(argv: string[]): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`swarm: ${err.message}`);
      return 2;
    }
    throw err;
  }
  const command = parsed.positionals[0];
  const rest: ParsedArgs = { positionals: parsed.positionals.slice(1), flags: parsed.flags };
  if (bool(parsed, "version")) {
    console.log(VERSION);
    return 0;
  }
  if (bool(parsed, "help") || command === undefined || command === "help") {
    console.log(HELP);
    return 0;
  }
  try {
    switch (command) {
      case "init":
        return await cmdInit(rest);
      case "doctor":
        return await cmdDoctor(rest);
      case "plan":
        return await cmdRun(rest, true);
      case "run":
        return await cmdRun(rest, false);
      case "status":
        return await cmdStatus(rest);
      case "stop":
        return await cmdStop(rest);
      case "logs":
        return await cmdLogs(rest);
      default:
        console.error(`swarm: unknown command "${command}"\n`);
        console.error(HELP);
        return 2;
    }
  } catch (err) {
    if (err instanceof UsageError || err instanceof ConfigError) {
      console.error(`swarm: ${err.message}`);
      return 2;
    }
    console.error(`swarm: ${errorMessage(err)}`);
    return 1;
  }
}

const exitCode = await main(process.argv.slice(2));
process.exitCode = exitCode;
