import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Privacy, SwarmConfig } from "./types.ts";

export const CONFIG_RELATIVE_PATH = ".swarm/config.json";

export function defaultConfig(): SwarmConfig {
  return {
    version: 1,
    privacy: "zero-retention",
    autopilot: true,
    maxParallelTasks: 2,
    maxRetriesPerTask: 2,
    baseBranch: null,
    lanes: {
      mode: "spawn",
      count: 2,
      proxies: [],
      opencodeBin: null,
      portBase: 43100,
      listenHost: "127.0.0.1",
      connectHosts: [],
      startupTimeoutMs: 30000,
      turnTimeoutMs: 600000,
      pollIntervalMs: 1000,
      extraEnv: {},
      laneExec: [],
      sharedUrl: null,
      sharedPassword: null,
      externals: [],
    },
    models: {
      planner: ["opencode/deepseek-v4.1-flash-free"],
      coder: ["opencode/deepseek-v4.1-flash-free", "opencode/hy4-flash-free"],
      tester: ["opencode/hy4-flash-free", "opencode/deepseek-v4.1-flash-free"],
      reviewer: ["opencode/hy4-flash-free", "opencode/deepseek-v4.1-flash-free"],
      resolver: ["opencode/deepseek-v4.1-flash-free", "opencode/hy4-flash-free"],
    },
    gates: {
      commands: [],
      autoDetect: true,
      autoInstall: true,
      timeoutMs: 300000,
      allowTestEdits: false,
      detectTestIntegrity: true,
      env: {},
    },
    review: {
      enabled: true,
      required: true,
      maxDiffChars: 30000,
    },
    planner: {
      maxTasks: 12,
      repairAttempts: 1,
      includeFiles: 150,
    },
    rotation: {
      lockGuard: true,
      guardUnit: "opencode-unlimited-guard.service",
      command: "",
      hookTimeoutMs: 120000,
      cooldownMs: 5000,
      quotaParkMs: 900000,
      maxQuotaWaitMs: 60000,
      maxRotationsPerTurn: 4,
    },
    worktreeDir: ".swarm/worktrees",
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deep merge objects; arrays and scalars from the override replace the base. */
export function mergeDeep<T>(base: T, override: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return (override === undefined ? base : (override as T)) as T;
  }
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    const current = out[key];
    if (isPlainObject(current) && isPlainObject(value)) {
      out[key] = mergeDeep(current, value);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function validateConfig(config: SwarmConfig): void {
  if (config.privacy !== "zero-retention" && config.privacy !== "open") {
    throw new ConfigError(`privacy must be "zero-retention" or "open", got ${JSON.stringify(config.privacy)}`);
  }
  if (!["spawn", "shared", "external"].includes(config.lanes.mode)) {
    throw new ConfigError(`lanes.mode must be "spawn", "shared" or "external", got ${JSON.stringify(config.lanes.mode)}`);
  }
  if (!Number.isInteger(config.lanes.count) || config.lanes.count < 1 || config.lanes.count > 16) {
    throw new ConfigError(`lanes.count must be an integer between 1 and 16, got ${config.lanes.count}`);
  }
  if (!Number.isInteger(config.maxParallelTasks) || config.maxParallelTasks < 1) {
    throw new ConfigError(`maxParallelTasks must be a positive integer, got ${config.maxParallelTasks}`);
  }
  if (!Number.isInteger(config.maxRetriesPerTask) || config.maxRetriesPerTask < 0 || config.maxRetriesPerTask > 10) {
    throw new ConfigError(`maxRetriesPerTask must be between 0 and 10, got ${config.maxRetriesPerTask}`);
  }
  if (!Number.isInteger(config.planner.maxTasks) || config.planner.maxTasks < 1 || config.planner.maxTasks > 50) {
    throw new ConfigError(`planner.maxTasks must be between 1 and 50, got ${config.planner.maxTasks}`);
  }
  if (config.gates.timeoutMs < 1000) throw new ConfigError("gates.timeoutMs must be at least 1000");
  if (typeof config.lanes.listenHost !== "string" || config.lanes.listenHost.trim() === "") {
    throw new ConfigError("lanes.listenHost must be a non-empty hostname/IP (default 127.0.0.1)");
  }
  if (!Array.isArray(config.lanes.connectHosts)) {
    throw new ConfigError("lanes.connectHosts must be an array of hostnames/IPs");
  }
  if (config.lanes.mode === "external" && config.lanes.externals.length === 0) {
    throw new ConfigError("lanes.mode=external requires lanes.externals to contain at least one {url,password}");
  }
  if (config.lanes.mode === "shared" && config.lanes.count > 1) {
    throw new ConfigError("lanes.mode=shared supports only lanes.count=1 (the shared service is a single egress)");
  }
}

export function loadConfig(repoRoot: string, explicitPath?: string | null): SwarmConfig {
  const file = explicitPath ?? join(repoRoot, CONFIG_RELATIVE_PATH);
  if (!existsSync(file)) {
    return defaultConfig();
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new ConfigError(`Failed to parse config ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isPlainObject(raw)) throw new ConfigError(`Config ${file} must contain a JSON object`);
  const merged = mergeDeep(defaultConfig(), raw);
  if (merged.version !== 1) throw new ConfigError(`Unsupported config version ${String(merged.version)}`);
  validateConfig(merged);
  return merged;
}

export function writeDefaultConfig(repoRoot: string, config: SwarmConfig, force = false): string {
  const file = join(repoRoot, CONFIG_RELATIVE_PATH);
  if (existsSync(file) && !force) {
    throw new ConfigError(`${file} already exists (use --force to overwrite)`);
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
  return file;
}

export function parsePrivacy(value: string): Privacy {
  if (value === "zero-retention" || value === "open") return value;
  throw new ConfigError(`Invalid privacy "${value}" (expected "zero-retention" or "open")`);
}
