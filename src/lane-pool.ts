import type { LaneBackend } from "./types.ts";
import { AbortError, LaneUnavailableError, sleep } from "./util.ts";

export interface ParkInfo {
  until: number;
  reason: string;
}

export interface LaneLease {
  lane: LaneBackend;
  release(): void;
}

export interface AcquireOptions {
  exclude?: Set<string>;
  signal?: AbortSignal;
  waitMs?: number;
}

export interface LaneSnapshot {
  id: string;
  kind: string;
  proxy: string | null;
  busy: boolean;
  parkedUntil: number | null;
  parkedReason: string | null;
}

/**
 * Exclusive lease pool over lane backends. A lane is either busy (running a
 * turn) or parked (hit a quota wall / cooldown). Turns acquire and release a
 * lane; nothing holds a lane while local gates run.
 */
export class LanePool {
  private readonly busy = new Set<string>();
  private readonly parked = new Map<string, ParkInfo>();

  constructor(readonly lanes: LaneBackend[]) {}

  private activePark(laneId: string): ParkInfo | null {
    const p = this.parked.get(laneId);
    if (!p) return null;
    if (p.until <= Date.now()) {
      this.parked.delete(laneId);
      return null;
    }
    return p;
  }

  isBusy(laneId: string): boolean {
    return this.busy.has(laneId);
  }

  parkedInfo(laneId: string): ParkInfo | null {
    return this.activePark(laneId);
  }

  busyCount(): number {
    return this.busy.size;
  }

  availableCount(): number {
    return this.lanes.filter((l) => !this.busy.has(l.id) && !this.activePark(l.id)).length;
  }

  hasFreeLane(exclude?: Set<string>): boolean {
    for (const lane of this.lanes) {
      if (this.busy.has(lane.id)) continue;
      if (this.activePark(lane.id)) continue;
      if (exclude?.has(lane.id)) continue;
      return true;
    }
    return false;
  }

  tryAcquire(exclude?: Set<string>): LaneLease | null {
    for (const lane of this.lanes) {
      if (this.busy.has(lane.id)) continue;
      if (this.activePark(lane.id)) continue;
      if (exclude?.has(lane.id)) continue;
      this.busy.add(lane.id);
      let released = false;
      return {
        lane,
        release: () => {
          if (released) return;
          released = true;
          this.busy.delete(lane.id);
        },
      };
    }
    return null;
  }

  async acquire(opts: AcquireOptions = {}): Promise<LaneLease> {
    const started = Date.now();
    while (true) {
      if (opts.signal?.aborted) throw new AbortError();
      const lease = this.tryAcquire(opts.exclude);
      if (lease) return lease;
      if (this.lanes.length === 0) throw new LaneUnavailableError("No lanes are available");
      if (opts.waitMs !== undefined && Date.now() - started >= opts.waitMs) {
        throw new LaneUnavailableError("Timed out waiting for a free lane");
      }
      await sleep(50, opts.signal);
    }
  }

  park(laneId: string, untilMs: number, reason: string): void {
    this.parked.set(laneId, { until: untilMs, reason });
  }

  unpark(laneId: string): void {
    this.parked.delete(laneId);
  }

  nextUnparkAt(): number | null {
    let next: number | null = null;
    for (const lane of this.lanes) {
      const p = this.activePark(lane.id);
      if (!p) continue;
      if (next === null || p.until < next) next = p.until;
    }
    return next;
  }

  snapshot(): LaneSnapshot[] {
    return this.lanes.map((l) => {
      const p = this.activePark(l.id);
      return {
        id: l.id,
        kind: l.kind,
        proxy: l.proxy ?? null,
        busy: this.busy.has(l.id),
        parkedUntil: p?.until ?? null,
        parkedReason: p?.reason ?? null,
      };
    });
  }
}
