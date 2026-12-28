import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function nowMs(): number {
  return Date.now();
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class AbortError extends Error {
  constructor(message = "aborted") {
    super(message);
    this.name = "AbortError";
  }
}

export class QuotaExhaustedError extends Error {
  constructor(
    message: string,
    public readonly laneStates: Array<{ laneId: string; parkedUntil: number; reason: string }> = [],
  ) {
    super(message);
    this.name = "QuotaExhaustedError";
  }
}

export class LaneUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LaneUnavailableError";
  }
}

export interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  error?: string;
}

export interface RunProcessOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
}

const DEFAULT_MAX_OUTPUT = 2 * 1024 * 1024;

/** Spawn a process in its own process group, capturing bounded stdout/stderr and enforcing timeout/abort. */
export function runProcess(command: string, args: string[], opts: RunProcessOptions = {}): Promise<ProcessResult> {
  const started = Date.now();
  const maxBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  const timeoutMs = opts.timeoutMs ?? 0;
  return new Promise((resolve) => {
    if (opts.signal?.aborted) {
      resolve({
        code: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: true,
        durationMs: 0,
        error: "aborted before start",
      });
      return;
    }
    let child;
    try {
      child = spawn(command, args, {
        cwd: opts.cwd,
        env: opts.env as NodeJS.ProcessEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (err) {
      resolve({
        code: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: false,
        durationMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const append = (chunk: Buffer, which: "out" | "err") => {
      const text = chunk.toString("utf8");
      if (which === "out") {
        stdout += text;
        if (stdout.length > maxBytes) stdout = stdout.slice(stdout.length - maxBytes);
      } else {
        stderr += text;
        if (stderr.length > maxBytes) stderr = stderr.slice(stderr.length - maxBytes);
      }
    };

    const killGroup = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* already gone */
        }
      }
    };

    const terminate = (reason: "timeout" | "abort") => {
      if (settled) return;
      if (reason === "timeout") timedOut = true;
      else aborted = true;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => killGroup("SIGKILL"), 2000);
    };

    const onAbort = () => terminate("abort");
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => terminate("timeout"), timeoutMs);
    }

    child.stdout?.on("data", (c: Buffer) => append(c, "out"));
    child.stderr?.on("data", (c: Buffer) => append(c, "err"));

    const finish = (code: number | null, sig: NodeJS.Signals | null, error?: string) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({
        code,
        signal: sig,
        stdout,
        stderr,
        timedOut,
        aborted,
        durationMs: Date.now() - started,
        error,
      });
    };

    child.on("error", (err) => finish(null, null, err.message));
    child.on("close", (code, sig) => finish(code, sig));
  });
}

export function runShell(command: string, opts: RunProcessOptions = {}): Promise<ProcessResult> {
  return runProcess("bash", ["-c", command], opts);
}

export function tailText(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(text.length - max);
}

export function truncateText(text: string, max: number, note = "\n...[truncated]"): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + note;
}

export function commandOutput(res: { stdout: string; stderr: string }): string {
  const out = res.stdout.trim();
  const err = res.stderr.trim();
  if (out && err) return `${out}\n${err}`;
  return out || err;
}

export function randomId(bytes = 3): string {
  return randomBytes(bytes).toString("hex");
}

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

export function readJsonFile<T>(file: string): T | null {
  try {
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as T;
  } catch {
    return null;
  }
}

export function writeFileAtomic(file: string, content: string): void {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${randomId(2)}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

export function writeJsonFile(file: string, value: unknown): void {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + "\n");
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const min = Math.floor(ms / 60_000);
  const sec = Math.round((ms % 60_000) / 1000);
  return `${min}m${sec.toString().padStart(2, "0")}s`;
}

export function formatClock(ts: number | string): string {
  const d = typeof ts === "number" ? new Date(ts) : new Date(ts);
  if (Number.isNaN(d.getTime())) return "--:--:--";
  return d.toISOString().slice(11, 19);
}

export function AsAbortError(err: unknown): boolean {
  return (
    err instanceof AbortError ||
    (err instanceof Error && (err.name === "AbortError" || err.message === "aborted"))
  );
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function uniqueStrings<T>(items: T[]): T[] {
  return [...new Set(items)];
}
