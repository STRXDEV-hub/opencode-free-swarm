import type { QuotaEvent, QuotaKind, StructuredError } from "./types.ts";
import { existsSync, openSync, readSync, closeSync, statSync } from "node:fs";

const FREE_LIMIT_PATTERNS: RegExp[] = [
  /free usage limit/i,
  /free limit/i,
  /usage limit reached/i,
  /out of usage/i,
  /insufficient credits/i,
  /payment required/i,
  /quota exceeded/i,
];

const RATE_LIMIT_PATTERNS: RegExp[] = [
  /rate[ _-]?limit/i,
  /too many requests/i,
  /\b429\b/,
];

export function classifyQuotaText(text: string): QuotaKind | null {
  if (!text) return null;
  if (FREE_LIMIT_PATTERNS.some((re) => re.test(text))) return "free-limit";
  if (RATE_LIMIT_PATTERNS.some((re) => re.test(text))) return "rate-limit";
  return null;
}

export interface QuotaClassification {
  quota: boolean;
  kind: QuotaKind | null;
  text: string;
  retryAfterMs?: number;
}

export function classifyStructuredError(err?: StructuredError | null): QuotaClassification {
  if (!err) return { quota: false, kind: null, text: "" };
  const text = [err.type, err.message, err.response?.body].filter(Boolean).join(" | ");
  let kind = classifyQuotaText(text);
  if (!kind) {
    if (err.status === 429) kind = "rate-limit";
    else if ((err.status === 402 || err.status === 403) && /free|usage|credit|limit/i.test(text)) kind = "free-limit";
  }
  return {
    quota: kind !== null,
    kind,
    text: text || `HTTP ${err.status ?? "error"}`,
    retryAfterMs: typeof err.retryAfterMs === "number" ? err.retryAfterMs : undefined,
  };
}

/**
 * Incremental log watcher for a single lane's `opencode.log`. It only reacts to
 * lines that match known quota patterns, so normal provider errors do not park
 * lanes.
 */
export class LaneLogWatcher {
  private offset = 0;
  private remainder = "";

  constructor(
    private readonly logPath: string,
    private readonly laneId: string,
    startAtEnd = true,
  ) {
    if (startAtEnd && existsSync(logPath)) {
      try {
        this.offset = statSync(logPath).size;
      } catch {
        this.offset = 0;
      }
    }
  }

  scan(): QuotaEvent[] {
    if (!existsSync(this.logPath)) return [];
    let size = 0;
    try {
      size = statSync(this.logPath).size;
    } catch {
      return [];
    }
    if (size < this.offset) {
      // log rotated/truncated
      this.offset = 0;
      this.remainder = "";
    }
    if (size === this.offset) return [];
    const length = size - this.offset;
    const buf = Buffer.alloc(length);
    let fd: number | null = null;
    try {
      fd = openSync(this.logPath, "r");
      readSync(fd, buf, 0, length, this.offset);
      this.offset = size;
    } catch {
      return [];
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
    const chunk = this.remainder + buf.toString("utf8");
    const lines = chunk.split("\n");
    this.remainder = lines.pop() ?? "";
    if (this.remainder.length > 64 * 1024) this.remainder = this.remainder.slice(-64 * 1024);

    const found: QuotaEvent[] = [];
    // Only inspect lines that look like error/warn log records or contain a quota phrase.
    for (const line of lines) {
      if (!line.trim()) continue;
      const kind = classifyQuotaText(line);
      if (!kind) continue;
      // Avoid false positives from ordinary info lines unless they mention an error/usage event.
      if (
        /\blevel=(?:INFO|DEBUG|TRACE)\b/i.test(line) &&
        !/free usage limit|usage limit reached|rate[ _-]?limit|quota exceeded|too many requests|\b429\b/i.test(line)
      ) {
        continue;
      }
      const ev: QuotaEvent = {
        laneId: this.laneId,
        at: Date.now(),
        kind,
        text: line.slice(0, 500),
      };
      found.push(ev);
    }
    return found;
  }

  /** Return quota events observed since the previous scan/drain call. */
  drain(): QuotaEvent[] {
    return this.scan();
  }
}
