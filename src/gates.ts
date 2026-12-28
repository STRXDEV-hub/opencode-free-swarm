import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { GateCommand, GateResult, GatesConfig } from "./types.ts";
import { commandOutput, formatDuration, runShell, tailText } from "./util.ts";

export type PackageManager = "bun" | "pnpm" | "yarn" | "npm";

interface PackageJson {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  workspaces?: unknown;
}

export function readPackageJson(cwd: string): PackageJson | null {
  const file = join(cwd, "package.json");
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as PackageJson) : null;
  } catch {
    return null;
  }
}

export function detectPackageManager(cwd: string): PackageManager {
  if (existsSync(join(cwd, "bun.lock")) || existsSync(join(cwd, "bun.lockb"))) return "bun";
  if (existsSync(join(cwd, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(cwd, "yarn.lock"))) return "yarn";
  return "npm";
}

function runPrefix(manager: PackageManager, script: string): string {
  switch (manager) {
    case "bun":
      return `bun run ${script}`;
    case "pnpm":
      return `pnpm run ${script}`;
    case "yarn":
      return `yarn run ${script}`;
    default:
      return `npm run ${script}`;
  }
}

/** Detect repository gates: package.json scripts first, plus a few common ecosystems. */
export function detectGateCommands(cwd: string): GateCommand[] {
  const commands: GateCommand[] = [];
  const pkg = readPackageJson(cwd);
  if (pkg?.scripts) {
    const manager = detectPackageManager(cwd);
    const pick = (candidates: string[]): string | null => {
      for (const name of candidates) {
        if (typeof pkg.scripts?.[name] === "string") return name;
      }
      return null;
    };
    const typecheck = pick(["typecheck", "type-check", "types"]);
    if (typecheck) {
      const script = pkg.scripts[typecheck] ?? "";
      if (!/no-op|noop|echo .*skip/i.test(script)) {
        commands.push({ name: "typecheck", command: runPrefix(manager, typecheck) });
      }
    }
    const lint = pick(["lint"]);
    if (lint) commands.push({ name: "lint", command: runPrefix(manager, lint) });
    const test = pick(["test", "test:unit"]);
    if (test) {
      const script = pkg.scripts[test] ?? "";
      if (!/no test specified/i.test(script)) {
        commands.push({ name: "test", command: runPrefix(manager, test) });
      }
    }
  }

  if (existsSync(join(cwd, "go.mod"))) {
    commands.push({ name: "go-test", command: "go test ./..." });
  }
  if (existsSync(join(cwd, "Cargo.toml"))) {
    commands.push({ name: "cargo-test", command: "cargo test --quiet" });
  }
  const pyproject = join(cwd, "pyproject.toml");
  const hasPytestConfig =
    existsSync(join(cwd, "pytest.ini")) ||
    (existsSync(pyproject) && /\[tool\.pytest/i.test(readFileSync(pyproject, "utf8")));
  if (hasPytestConfig) {
    commands.push({ name: "pytest", command: "python3 -m pytest -q" });
  }
  return commands;
}

export function resolveGateCommands(gates: GatesConfig, cwd: string): GateCommand[] {
  if (gates.commands.length > 0) {
    return gates.commands.map((c, i) => ({ ...c, name: c.name || `gate-${i + 1}` }));
  }
  if (!gates.autoDetect) return [];
  return detectGateCommands(cwd);
}

export interface DependencyInstallResult {
  result: GateResult;
  command: string;
}

/**
 * Ensure node_modules for JS/TS projects with dependencies before running
 * gates in a fresh worktree. Returns null when no installation is needed.
 */
export async function ensureDependencies(
  cwd: string,
  opts: {
    timeoutMs: number;
    signal?: AbortSignal;
    env?: Record<string, string>;
    log?: (line: string) => void;
  },
): Promise<DependencyInstallResult | null> {
  const pkg = readPackageJson(cwd);
  if (!pkg) return null;
  if (existsSync(join(cwd, "node_modules"))) return null;
  const hasDeps =
    Object.keys(pkg.dependencies ?? {}).length > 0 ||
    Object.keys(pkg.devDependencies ?? {}).length > 0 ||
    Object.keys(pkg.optionalDependencies ?? {}).length > 0 ||
    pkg.workspaces !== undefined;
  if (!hasDeps) return null;

  const manager = detectPackageManager(cwd);
  let command: string;
  if (manager === "bun") {
    command =
      existsSync(join(cwd, "bun.lock")) || existsSync(join(cwd, "bun.lockb"))
        ? "bun install --frozen-lockfile"
        : "bun install";
  } else if (manager === "pnpm") {
    command = existsSync(join(cwd, "pnpm-lock.yaml")) ? "pnpm install --frozen-lockfile" : "pnpm install";
  } else if (manager === "yarn") {
    command = existsSync(join(cwd, "yarn.lock")) ? "yarn install --frozen-lockfile" : "yarn install";
  } else {
    command = existsSync(join(cwd, "package-lock.json")) ? "npm ci" : "npm install";
  }

  opts.log?.(`installing dependencies (${manager}): ${command}`);
  const started = Date.now();
  const res = await runShell(command, {
    cwd,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    env: { ...process.env, ...opts.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
  });
  const ok = res.code === 0 && !res.timedOut && !res.aborted;
  let output = commandOutput(res);
  if (res.timedOut) output = `${output}\n[install timed out after ${formatDuration(opts.timeoutMs)}]`.trim();
  if (res.error) output = `${output}\n${res.error}`.trim();
  return {
    command,
    result: {
      name: "install",
      command,
      status: ok ? "passed" : "failed",
      exitCode: res.code,
      durationMs: Date.now() - started,
      outputTail: tailText(output, 6000),
    },
  };
}

export async function runGateCommands(
  commands: GateCommand[],
  cwd: string,
  opts: {
    timeoutMs: number;
    signal?: AbortSignal;
    env?: Record<string, string>;
  },
): Promise<GateResult[]> {
  const results: GateResult[] = [];
  for (const cmd of commands) {
    if (opts.signal?.aborted) break;
    const started = Date.now();
    const timeoutMs = cmd.timeoutMs ?? opts.timeoutMs;
    const res = await runShell(cmd.command, {
      cwd,
      timeoutMs,
      signal: opts.signal,
      env: { ...process.env, ...opts.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
    });
    const ok = res.code === 0 && !res.timedOut && !res.aborted;
    let output = commandOutput(res);
    if (res.timedOut) output = `${output}\n[timed out after ${formatDuration(timeoutMs)}]`.trim();
    if (res.error) output = `${output}\n${res.error}`.trim();
    results.push({
      name: cmd.name,
      command: cmd.command,
      status: ok ? "passed" : "failed",
      exitCode: res.code,
      durationMs: Date.now() - started,
      outputTail: tailText(output, 6000),
    });
  }
  return results;
}

export function gatesPassed(results: GateResult[]): boolean {
  return results.every((r) => r.status === "passed" || r.status === "skipped");
}
