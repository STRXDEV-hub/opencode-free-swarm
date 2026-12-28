import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { ensureDir } from "./util.ts";
import { dirname } from "node:path";

export type EventLevel = "info" | "warn" | "error";

export interface SwarmEvent {
  ts: string;
  runId: string;
  type: string;
  level: EventLevel;
  [key: string]: unknown;
}

export type HumanSink = (line: string) => void;

export class EventLog {
  private listeners: Array<(ev: SwarmEvent) => void> = [];

  constructor(
    public readonly file: string,
    public readonly runId: string,
    private readonly human?: HumanSink,
  ) {
    ensureDir(dirname(file));
  }

  onEvent(fn: (ev: SwarmEvent) => void): void {
    this.listeners.push(fn);
  }

  log(type: string, data: Record<string, unknown> = {}, level: EventLevel = "info"): SwarmEvent {
    const ev: SwarmEvent = {
      ts: new Date().toISOString(),
      runId: this.runId,
      type,
      level,
      ...data,
    };
    try {
      appendFileSync(this.file, JSON.stringify(ev) + "\n");
    } catch {
      /* event log write failure should never crash a run */
    }
    if (this.human) {
      const line = formatEventHuman(ev);
      if (line) this.human(line);
    }
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        /* ignore listener errors */
      }
    }
    return ev;
  }

  /** Log an event with an explicit human summary line. */
  info(type: string, summary: string, data: Record<string, unknown> = {}): SwarmEvent {
    return this.log(type, { summary, ...data }, "info");
  }

  warn(type: string, summary: string, data: Record<string, unknown> = {}): SwarmEvent {
    return this.log(type, { summary, ...data }, "warn");
  }

  error(type: string, summary: string, data: Record<string, unknown> = {}): SwarmEvent {
    return this.log(type, { summary, ...data }, "error");
  }
}

export function formatEventHuman(ev: SwarmEvent): string {
  const clock = typeof ev.ts === "string" ? ev.ts.slice(11, 19) : "";
  const summary = typeof ev.summary === "string" ? ev.summary : ev.type;
  const prefix = ev.level === "error" ? "ERROR " : ev.level === "warn" ? "WARN  " : "";
  return `[${clock}] ${prefix}${summary}`;
}

export function readEvents(file: string): SwarmEvent[] {
  if (!existsSync(file)) return [];
  const out: SwarmEvent[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as SwarmEvent);
    } catch {
      /* skip partial/corrupt line */
    }
  }
  return out;
}
