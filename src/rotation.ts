import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EventLog } from "./events.ts";
import { guardStatePath } from "./opencode-env.ts";
import type { LaneBackend, RotationConfig } from "./types.ts";
import { errorMessage, readJsonFile, runProcess, runShell, tailText } from "./util.ts";

export interface RotationOwnership {
  locked: boolean;
  stoppedUnit: string | null;
  release: () => Promise<void>;
}

async function systemctlUser(args: string[]): Promise<{ code: number | null; out: string }> {
  const res = await runProcess("systemctl", ["--user", ...args], { timeoutMs: 15_000 });
  return { code: res.code, out: (res.stdout + "\n" + res.stderr).trim() };
}

/**
 * Take ownership of egress rotation for the duration of a swarm run.
 * If the host's zen-guard user service is active, stop it (and restart it on
 * release) so two rotators never fight over the WARP registration.
 */
export async function lockRotationOwner(args: {
  config: RotationConfig;
  repoRoot: string;
  runId: string;
  events: EventLog;
}): Promise<RotationOwnership> {
  const { config, repoRoot, runId, events } = args;
  const lockFile = join(repoRoot, ".swarm", "rotation.lock");
  const ownership: RotationOwnership = {
    locked: false,
    stoppedUnit: null,
    release: async () => {},
  };

  if (!config.lockGuard) return ownership;

  let unitActive = false;
  if (config.guardUnit) {
    const active = await systemctlUser(["is-active", config.guardUnit]);
    unitActive = active.out.split("\n")[0]?.trim() === "active";
    if (unitActive) {
      const stop = await systemctlUser(["stop", config.guardUnit]);
      if (stop.code === 0) {
        ownership.stoppedUnit = config.guardUnit;
        ownership.locked = true;
        events.info("rotation.guard_locked", `rotation ownership: stopped ${config.guardUnit} for this swarm run`, {
          unit: config.guardUnit,
        });
      } else {
        events.warn("rotation.guard_lock_failed", `could not stop ${config.guardUnit}: ${tailText(stop.out, 300)}`, {
          unit: config.guardUnit,
        });
      }
    }
  }

  try {
    writeFileSync(
      lockFile,
      JSON.stringify(
        {
          runId,
          pid: process.pid,
          locked: ownership.locked,
          stoppedUnit: ownership.stoppedUnit,
          guardUnit: config.guardUnit,
          createdAt: Date.now(),
        },
        null,
        2,
      ) + "\n",
    );
    ownership.locked = true;
  } catch (err) {
    events.warn("rotation.lock_file_failed", `could not write rotation lock file: ${errorMessage(err)}`, {
      error: errorMessage(err),
    });
  }

  ownership.release = async () => {
    try {
      if (existsSync(lockFile)) unlinkSync(lockFile);
    } catch {
      /* ignore */
    }
    if (ownership.stoppedUnit) {
      const unit = ownership.stoppedUnit;
      ownership.stoppedUnit = null;
      const start = await systemctlUser(["start", unit]);
      if (start.code === 0) {
        events.info("rotation.guard_restored", `rotation ownership released: restarted ${unit}`, { unit });
      } else {
        events.warn("rotation.guard_restore_failed", `failed to restart ${unit}: ${tailText(start.out, 300)}`, {
          unit,
        });
      }
    }
  };

  return ownership;
}

export interface RotationHookResult {
  ok: boolean;
  exitCode: number | null;
  outputTail: string;
}

/** Run the configured rotation hook (e.g. warp/wireproxy hop for one lane). */
export async function runRotationHook(args: {
  config: RotationConfig;
  lane: LaneBackend;
  reason: string;
  repoRoot: string;
  events: EventLog;
}): Promise<RotationHookResult> {
  const { config, lane, reason, repoRoot, events } = args;
  if (!config.command) return { ok: false, exitCode: null, outputTail: "rotation.command is empty" };
  const res = await runShell(config.command, {
    cwd: repoRoot,
    timeoutMs: config.hookTimeoutMs,
    env: {
      ...process.env,
      SWARM_LANE_ID: lane.id,
      SWARM_LANE_INDEX: String(lane.index),
      SWARM_PROXY: lane.proxy ?? "",
      SWARM_REASON: reason,
    },
  });
  const ok = res.code === 0 && !res.timedOut && !res.aborted;
  const outputTail = tailText((res.stdout + "\n" + res.stderr).trim(), 2000);
  if (ok) {
    events.info("rotation.hook", `rotation hook succeeded for ${lane.id}`, {
      laneId: lane.id,
      exitCode: res.code,
      durationMs: res.durationMs,
    });
  } else {
    events.warn(
      "rotation.hook_failed",
      `rotation hook failed for ${lane.id} (exit ${res.code ?? "?"}${res.timedOut ? ", timed out" : ""})`,
      { laneId: lane.id, exitCode: res.code, outputTail, error: res.error },
    );
  }
  return { ok, exitCode: res.code, outputTail };
}

export interface GuardState {
  burnt_until?: Record<string, unknown>;
  last_hop?: number;
  last_ok_hop?: number;
  hops?: number;
  failed_hops?: number;
  backoff_until?: number;
  current?: string;
  [key: string]: unknown;
}

export function readGuardState(): GuardState | null {
  const file = guardStatePath();
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as GuardState;
  } catch {
    return null;
  }
}

export function summarizeGuardState(state: GuardState | null): string {
  if (!state) return "guard state: not available";
  const burnt = state.burnt_until && typeof state.burnt_until === "object" ? Object.keys(state.burnt_until).length : 0;
  return `guard state: hops=${state.hops ?? 0} failed=${state.failed_hops ?? 0} burnt_entries=${burnt} current=${String(state.current ?? "") || "-"}`;
}

/** Read-only helper used by doctor/status. */
export function readJsonIfExists<T>(file: string): T | null {
  return readJsonFile<T>(file);
}
