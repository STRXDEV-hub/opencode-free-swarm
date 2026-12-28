import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonFile } from "./util.ts";

export function homeDir(): string {
  return process.env.HOME && process.env.HOME.length > 0 ? process.env.HOME : homedir();
}

export function mainDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME;
  return xdg ? join(xdg, "opencode") : join(homeDir(), ".local", "share", "opencode");
}

export function mainDbPath(): string {
  return join(mainDataDir(), "opencode.db");
}

export function runeBinaryCandidates(): string[] {
  const base = join(homeDir(), ".local", "share", "rune-opencode.stable", "cli");
  const out: string[] = [];
  try {
    if (!existsSync(base)) return out;
    const dirs = readdirSync(base).sort().reverse();
    for (const d of dirs) {
      const p = join(base, d, "opencode-cli");
      if (existsSync(p)) out.push(p);
    }
  } catch {
    /* ignore */
  }
  return out;
}

export interface ResolvedBinary {
  bin: string;
  warning?: string;
}

function looksLikeWrapper(path: string): boolean {
  try {
    const st = statSync(path);
    if (!st.isFile()) return false;
    const fd = readFileSync(path);
    const head = fd.subarray(0, Math.min(fd.length, 4096)).toString("utf8");
    if (head.startsWith("\x7fELF")) return false;
    return /zen-lane|zen-guard|opencode-unlimited|OUC_REAL_BIN|real-opencode/.test(head);
  } catch {
    return false;
  }
}

/**
 * Resolve the real `opencode` binary. The user's `~/.local/bin/opencode` may be
 * a shell wrapper (zen-lane.sh) that hangs when invoked outside an interactive
 * session, so we prefer `/usr/bin/opencode` or the rune-managed real binary.
 */
export function resolveOpenCodeBin(configured?: string | null): ResolvedBinary {
  if (configured) {
    if (existsSync(configured) && looksLikeWrapper(configured)) {
      return { bin: configured, warning: `${configured} looks like a wrapper script, not the real opencode binary` };
    }
    return { bin: configured };
  }
  if (process.env.SWARM_OPENCODE_BIN) return { bin: process.env.SWARM_OPENCODE_BIN };
  if (existsSync("/usr/bin/opencode") && !looksLikeWrapper("/usr/bin/opencode")) {
    return { bin: "/usr/bin/opencode" };
  }
  for (const candidate of runeBinaryCandidates()) {
    if (!looksLikeWrapper(candidate)) return { bin: candidate };
  }
  const which = Bun.which("opencode");
  if (which) {
    if (looksLikeWrapper(which)) {
      for (const candidate of runeBinaryCandidates()) {
        if (!looksLikeWrapper(candidate)) {
          return { bin: candidate, warning: `${which} is a wrapper; using ${candidate}` };
        }
      }
      return { bin: which, warning: `${which} is a wrapper script and may not work as a lane server` };
    }
    return { bin: which };
  }
  return { bin: "opencode", warning: "opencode binary not found" };
}

export interface SharedServiceInfo {
  url: string;
  password: string;
  pid?: number;
  source: string;
}

export function discoverSharedService(): SharedServiceInfo | null {
  const candidates: string[] = [];
  const xdgState = process.env.XDG_STATE_HOME;
  if (xdgState) candidates.push(join(xdgState, "opencode", "service.json"));
  candidates.push(join(homeDir(), ".local", "state", "opencode", "service.json"));
  // config/opencode/service.json only carries password + remote info, not a local url.
  for (const file of candidates) {
    const data = readJsonFile<Record<string, unknown>>(file);
    if (!data) continue;
    const url = typeof data.url === "string" ? data.url : "";
    const password = typeof data.password === "string" ? data.password : "";
    if (url && password) {
      return {
        url,
        password,
        pid: typeof data.pid === "number" ? data.pid : undefined,
        source: file,
      };
    }
  }
  return null;
}

export function mainCredentialExists(): boolean {
  return existsSync(mainDbPath());
}

export function guardStatePath(): string {
  return join(homeDir(), ".local", "share", "opencode-unlimited", "guard", "state.json");
}

export function guardLogPath(): string {
  return join(homeDir(), ".local", "share", "opencode-unlimited", "guard", "guard.log");
}

export function isPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
