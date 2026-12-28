import { Database } from "bun:sqlite";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveGateCommands } from "./gates.ts";
import { repoRoot as findRepoRoot, git, gitCommonDir, isCleanTracked, revParse } from "./git.ts";
import { findFreePort, SpawnedLane } from "./lane.ts";
import { FREE_MODELS, modelRefToString, parseModelRef } from "./models.ts";
import {
  discoverSharedService,
  guardStatePath,
  isPidRunning,
  mainDbPath,
  resolveOpenCodeBin,
} from "./opencode-env.ts";
import { buildPermissions } from "./prompts.ts";
import { readGuardState, summarizeGuardState } from "./rotation.ts";
import type { SwarmConfig } from "./types.ts";
import { commandOutput, ensureDir, errorMessage, randomId, readJsonFile, runProcess, sleep } from "./util.ts";

export type CheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface ProbeModelResult {
  model: string;
  ok: boolean;
  detail: string;
}

export interface ProbeResult {
  ok: boolean;
  laneUrl: string | null;
  modelsFound: number;
  zeroRetentionAvailable: string[];
  checks: ProbeModelResult[];
  error?: string;
}

export interface DoctorReport {
  ok: boolean;
  repoRoot: string;
  configPath: string | null;
  checks: DoctorCheck[];
  probe: ProbeResult | null;
}

async function checkCredentialDb(): Promise<{ ok: boolean; detail: string }> {
  const dbPath = mainDbPath();
  if (!existsSync(dbPath)) return { ok: false, detail: `main OpenCode DB not found at ${dbPath}` };
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    const hasTable = db
      .query("select name from sqlite_master where type='table' and name='credential'")
      .get() as { name?: string } | null;
    if (!hasTable) return { ok: false, detail: "credential table missing (OpenCode not logged in?)" };
    const row = db
      .query("select count(*) as c from credential where integration_id = 'opencode' and active = 1")
      .get() as { c?: number } | null;
    const count = row?.c ?? 0;
    if (count === 0) return { ok: false, detail: "no active OpenCode credential row; run `opencode auth login` or sign in" };
    return { ok: true, detail: `${count} active opencode credential row(s) in ${dbPath} (copied into isolated lane DBs at runtime)` };
  } catch (err) {
    return { ok: false, detail: `could not read ${dbPath}: ${errorMessage(err)}` };
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

async function checkGuard(unit: string): Promise<{ active: boolean; detail: string }> {
  const res = await runProcess("systemctl", ["--user", "is-active", unit], { timeoutMs: 8000 });
  const out = (res.stdout || res.stderr).trim();
  const active = out === "active" || out === "activating";
  const state = summarizeGuardState(readGuardState());
  return { active, detail: `${unit}: ${out || "unknown"}; ${state}` };
}

async function checkEgressTools(): Promise<string> {
  const parts: string[] = [];
  const warp = await runProcess("warp-cli", ["--accept-tos", "status"], { timeoutMs: 6000 });
  if (warp.error) parts.push("warp-cli: not available");
  else parts.push(`warp-cli: ${commandOutput(warp).split("\n")[0] || "unknown"}`);
  const tools = ["wgcf", "wireproxy", "wg", "ip"].map((t) => `${t}=${Bun.which(t) ? "yes" : "no"}`);
  parts.push(tools.join(" "));
  return parts.join("; ");
}

async function probeLane(repoRoot: string, config: SwarmConfig): Promise<ProbeResult> {
  const resolved = resolveOpenCodeBin(config.lanes.opencodeBin);
  const laneRoot = join(repoRoot, ".swarm", "doctor", `${Date.now()}-${randomId(2)}`);
  const laneDir = join(laneRoot, "lane-1");
  ensureDir(laneDir);
  const port = await findFreePort(config.lanes.portBase + 20);
  const lane = new SpawnedLane({
    id: "doctor-probe",
    index: 0,
    pollIntervalMs: Math.max(300, config.lanes.pollIntervalMs),
    defaultTimeoutMs: 90_000,
    laneDir,
    repoRoot,
    port,
    bin: resolved.bin,
    listenHost: config.lanes.listenHost,
    connectHost: config.lanes.connectHosts[0]?.trim() || undefined,
    execPrefix: config.lanes.laneExec[0],
    extraEnv: config.lanes.extraEnv,
    startupTimeoutMs: config.lanes.startupTimeoutMs,
  });
  let modelsFound = 0;
  const zeroRetentionAvailable: string[] = [];
  const checks: ProbeModelResult[] = [];
  try {
    await lane.start();
    let models: Array<{ id: string; providerID: string; name?: string }> = [];
    for (let i = 0; i < 15; i++) {
      models = await lane.listModels(repoRoot).catch(() => []);
      if (models.length > 0) break;
      await sleep(1000);
    }
    modelsFound = models.length;
    const available = new Set(models.map((m) => `${m.providerID}/${m.id}`));
    for (const meta of FREE_MODELS) {
      if (meta.retention !== "none") continue;
      const ref = `${meta.providerID}/${meta.id}`;
      if (available.has(ref)) zeroRetentionAvailable.push(ref);
    }

    const wanted: string[] = [];
    for (const role of ["planner", "coder", "tester", "reviewer", "resolver"] as const) {
      for (const m of config.models[role] ?? []) {
        if (!wanted.includes(m)) wanted.push(m);
      }
    }
    for (const raw of wanted.slice(0, 4)) {
      if (!available.has(raw)) {
        checks.push({ model: raw, ok: false, detail: "not listed by /api/model on the isolated lane" });
        continue;
      }
      if (!zeroRetentionAvailable.includes(raw) && config.privacy === "zero-retention") {
        checks.push({ model: raw, ok: false, detail: "not a documented zero-retention model" });
        continue;
      }
      let ref;
      try {
        ref = parseModelRef(raw);
      } catch (err) {
        checks.push({ model: raw, ok: false, detail: errorMessage(err) });
        continue;
      }
      const result = await lane.probePrompt({
        role: "probe",
        agent: "plan",
        model: ref,
        directory: repoRoot,
        prompt: "Reply with exactly one word: pong",
        title: "swarm doctor probe",
        permissions: buildPermissions("reviewer"),
        timeoutMs: 90_000,
      });
      if (result.outcome === "succeeded") {
        checks.push({
          model: raw,
          ok: true,
          detail: `replied in ${result.durationMs}ms: ${JSON.stringify(result.texts.join(" ").trim().slice(0, 80))}`,
        });
      } else {
        checks.push({
          model: raw,
          ok: false,
          detail: result.error
            ? `${result.error.type ?? "error"}: ${result.error.message.slice(0, 300)}`
            : `outcome=${result.outcome}`,
        });
      }
    }
    const ok =
      modelsFound > 0 &&
      zeroRetentionAvailable.length > 0 &&
      checks.every((c) => c.ok);
    return {
      ok,
      laneUrl: null,
      modelsFound,
      zeroRetentionAvailable,
      checks,
    };
  } catch (err) {
    return {
      ok: false,
      laneUrl: null,
      modelsFound,
      zeroRetentionAvailable,
      checks,
      error: errorMessage(err),
    };
  } finally {
    await lane.stop().catch(() => undefined);
    try {
      rmSync(laneRoot, { recursive: true, force: true });
      const parent = join(repoRoot, ".swarm", "doctor");
      if (existsSync(parent) && readdirSync(parent).length === 0) rmSync(parent, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

export async function runDoctor(opts: {
  repoDir: string;
  config: SwarmConfig;
  probe?: boolean;
  configPath?: string | null;
}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const config = opts.config;

  checks.push({
    name: "bun",
    status: Number(Bun.version.split(".")[0]) >= 1 ? "pass" : "warn",
    detail: `bun ${Bun.version}`,
  });

  const gitVersion = await runProcess("git", ["--version"], { timeoutMs: 5000 });
  checks.push({
    name: "git",
    status: gitVersion.code === 0 ? "pass" : "fail",
    detail: gitVersion.code === 0 ? commandOutput(gitVersion) : gitVersion.error ?? "git not found",
  });

  let repoRoot: string;
  try {
    repoRoot = await findRepoRoot(opts.repoDir);
    checks.push({ name: "repository", status: "pass", detail: repoRoot });
  } catch (err) {
    checks.push({ name: "repository", status: "fail", detail: `not a git repository: ${errorMessage(err)}` });
    const probe = opts.probe ? await probeLane(resolve(opts.repoDir), config) : null;
    return { ok: false, repoRoot: resolve(opts.repoDir), configPath: opts.configPath ?? null, checks, probe };
  }

  const head = await revParse(repoRoot, "HEAD");
  checks.push({
    name: "commits",
    status: head ? "pass" : "fail",
    detail: head ? `HEAD ${head.slice(0, 12)}` : "repository has no commits yet; make an initial commit first",
  });
  const clean = await isCleanTracked(repoRoot).catch(() => false);
  checks.push({
    name: "worktree",
    status: clean ? "pass" : "warn",
    detail: clean ? "no uncommitted changes to tracked files" : "tracked files have uncommitted changes; swarm run requires a clean tree",
  });

  try {
    const common = await gitCommonDir(repoRoot);
    const exclude = join(common, "info", "exclude");
    const text = existsSync(exclude) ? await Bun.file(exclude).text() : "";
    const ignored = text.split("\n").map((l) => l.trim()).includes(".swarm/");
    checks.push({
      name: "exclude",
      status: ignored ? "pass" : "warn",
      detail: ignored ? ".swarm/ is listed in .git/info/exclude" : ".swarm/ is not excluded yet (swarm init/run adds it)",
    });
  } catch (err) {
    checks.push({ name: "exclude", status: "warn", detail: errorMessage(err) });
  }

  const resolvedBin = resolveOpenCodeBin(config.lanes.opencodeBin);
  let binOk = Boolean(Bun.which(resolvedBin.bin) || existsSync(resolvedBin.bin));
  let binDetail = `${resolvedBin.bin}`;
  if (resolvedBin.warning) binDetail += ` (${resolvedBin.warning})`;
  if (binOk) {
    const ver = await runProcess(resolvedBin.bin, ["--version"], { timeoutMs: 10_000 });
    if (ver.code === 0) {
      const versionText = commandOutput(ver).replace(/^opencode\s*/i, "").replace(/^v/i, "");
      binDetail += ` v${versionText}`;
    } else {
      binOk = false;
      binDetail += ` (--version failed: ${ver.error ?? commandOutput(ver).slice(0, 120)})`;
    }
  } else {
    binDetail += " (not found)";
  }
  checks.push({ name: "opencode", status: binOk ? "pass" : "fail", detail: binDetail });

  const cred = await checkCredentialDb();
  checks.push({ name: "credentials", status: cred.ok ? "pass" : "fail", detail: cred.detail });

  const shared = discoverSharedService();
  if (shared) {
    checks.push({
      name: "shared-service",
      status: "pass",
      detail: `${shared.url} (pid ${shared.pid ?? "?"}) via ${shared.source}; use --shared for single-lane shared mode`,
    });
  } else {
    checks.push({
      name: "shared-service",
      status: "warn",
      detail: "no local OpenCode service discovered (failover/status UI needs one; spawn lanes do not)",
    });
  }

  const guard = await checkGuard(config.rotation.guardUnit);
  checks.push({
    name: "rotation-guard",
    status: "pass",
    detail:
      guard.detail +
      (guard.active
        ? `; swarm runs with rotation.lockGuard=true stop it while running and restart it afterwards`
        : "; not active"),
  });
  if (existsSync(join(repoRoot, ".swarm", "rotation.lock"))) {
    const lock = readJsonFile<{ pid?: number; runId?: string }>(join(repoRoot, ".swarm", "rotation.lock"));
    checks.push({
      name: "rotation-lock",
      status: lock?.pid && isPidRunning(lock.pid) ? "warn" : "warn",
      detail: lock?.pid && isPidRunning(lock.pid) ? `held by active run ${lock.runId ?? "?"} (pid ${lock.pid})` : "stale .swarm/rotation.lock present",
    });
  }

  const egressDetail = await checkEgressTools();
  const proxyCount = config.lanes.proxies.filter((p) => p.trim()).length;
  checks.push({
    name: "egress",
    status: proxyCount > 0 ? "pass" : "warn",
    detail:
      `${egressDetail}; configured proxies=${proxyCount} for ${config.lanes.mode === "spawn" ? config.lanes.count : 1} lane(s)` +
      (proxyCount === 0 ? "; without proxies all lanes share the host egress bucket" : ""),
  });

  const gatePreview = resolveGateCommands(config.gates, repoRoot).map((g) => g.name);
  checks.push({
    name: "gates",
    status: "pass",
    detail: config.gates.commands.length > 0
      ? `explicit commands: ${config.gates.commands.map((c) => c.name).join(", ")}`
      : gatePreview.length > 0
        ? `auto-detected: ${gatePreview.join(", ")}`
        : "no gates detected (typecheck/lint/test scripts); set gates.commands explicitly to enforce checks",
  });

  const privateModels = FREE_MODELS.filter((m) => m.retention === "none").map((m) => `${m.providerID}/${m.id}`);
  checks.push({
    name: "models",
    status: "pass",
    detail: `privacy=${config.privacy}; zero-retention free models: ${privateModels.join(", ")} (lanes={${
      config.lanes.mode === "spawn" ? `${config.lanes.count} spawned` : config.lanes.mode
    }})`,
  });

  const probe = opts.probe ? await probeLane(repoRoot, config) : null;
  const ok = checks.every((c) => c.status !== "fail") && (!probe || probe.ok);
  return { ok, repoRoot, configPath: opts.configPath ?? null, checks, probe };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  for (const c of report.checks) {
    const tag = c.status === "pass" ? "PASS" : c.status === "warn" ? "WARN" : "FAIL";
    lines.push(`[${tag}] ${c.name}: ${c.detail}`);
  }
  if (report.probe) {
    lines.push("");
    lines.push("Lane probe:");
    if (report.probe.error) lines.push(`  [FAIL] lane failed: ${report.probe.error}`);
    lines.push(`  models listed: ${report.probe.modelsFound}`);
    lines.push(`  zero-retention available: ${report.probe.zeroRetentionAvailable.join(", ") || "(none)"}`);
    for (const c of report.probe.checks) {
      lines.push(`  [${c.ok ? "PASS" : "FAIL"}] ${c.model}: ${c.detail}`);
    }
  }
  lines.push("");
  lines.push(report.ok ? "Doctor result: OK" : "Doctor result: PROBLEMS FOUND");
  return lines.join("\n");
}

/** Look up whether a model string is one of the documented zero-retention models. */
export function isZeroRetentionModel(raw: string): boolean {
  try {
    const ref = parseModelRef(raw);
    const meta = FREE_MODELS.find((m) => m.providerID === ref.providerID && m.id === ref.id);
    return meta?.retention === "none";
  } catch {
    return false;
  }
}

export { modelRefToString };
