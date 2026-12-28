import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyQuotaText, classifyStructuredError, LaneLogWatcher } from "../src/quota.ts";

describe("classifyQuotaText", () => {
  test("detects free-limit messages from OpenCode-Unlimited patterns", () => {
    expect(classifyQuotaText("Free usage limit reached, try tomorrow")).toBe("free-limit");
    expect(classifyQuotaText("You are out of usage for this model")).toBe("free-limit");
    expect(classifyQuotaText("Insufficient credits")).toBe("free-limit");
    expect(classifyQuotaText("Payment Required")).toBe("free-limit");
    expect(classifyQuotaText("quota exceeded for provider")).toBe("free-limit");
  });

  test("detects rate-limit messages", () => {
    expect(classifyQuotaText("Rate limit exceeded, retry later")).toBe("rate-limit");
    expect(classifyQuotaText("rate_limit error")).toBe("rate-limit");
    expect(classifyQuotaText("Too Many Requests")).toBe("rate-limit");
    expect(classifyQuotaText("provider returned HTTP 429")).toBe("rate-limit");
  });

  test("ignores ordinary errors", () => {
    expect(classifyQuotaText("context length exceeded")).toBeNull();
    expect(classifyQuotaText("model not found")).toBeNull();
    expect(classifyQuotaText("")).toBeNull();
  });
});

describe("classifyStructuredError", () => {
  test("treats HTTP 429 as a rate limit even with a generic body", () => {
    const res = classifyStructuredError({ type: "APIError", message: "provider error", status: 429 });
    expect(res.quota).toBe(true);
    expect(res.kind).toBe("rate-limit");
  });

  test("treats 402/403 with usage text as free-limit", () => {
    const res = classifyStructuredError({ type: "APIError", message: "free usage limit reached", status: 402 });
    expect(res.quota).toBe(true);
    expect(res.kind).toBe("free-limit");
  });

  test("classifies nested response body text", () => {
    const res = classifyStructuredError({
      type: "APIError",
      message: "request failed",
      status: 400,
      response: { body: '{"error":"Rate limit exceeded"}' },
    });
    expect(res.quota).toBe(true);
    expect(res.kind).toBe("rate-limit");
  });

  test("does not classify server errors", () => {
    const res = classifyStructuredError({ type: "APIError", message: "Internal server error", status: 500 });
    expect(res.quota).toBe(false);
    expect(res.kind).toBeNull();
  });

  test("passes through retryAfterMs", () => {
    const res = classifyStructuredError({ type: "RateLimit", message: "429", status: 429, retryAfterMs: 1234 });
    expect(res.retryAfterMs).toBe(1234);
  });
});

describe("LaneLogWatcher", () => {
  test("only emits new quota lines and ignores info noise", () => {
    const dir = mkdtempSync(join(tmpdir(), "swarm-log-"));
    try {
      const log = join(dir, "opencode.log");
      writeFileSync(log, "old line free usage limit\n");
      const watcher = new LaneLogWatcher(log, "lane-1", true); // start at end
      writeFileSync(
        log,
        [
          "2026-01-01 level=INFO msg=started",
          "2026-01-01 level=INFO msg=request completed",
          "2026-01-01 level=WARN msg=provider error free usage limit reached",
          "2026-01-01 level=INFO msg=free limit policy loaded",
          "2026-01-01 level=ERROR msg=HTTP 429 too many requests",
        ].join("\n") + "\n",
        { flag: "w" },
      );
      // startAtEnd captured the initial file size (old line); rewrite shrinks/regrows
      // so the watcher treats it as a rotated log and reads from the start.
      const events = watcher.scan();
      expect(events.map((e) => e.kind)).toEqual(["free-limit", "rate-limit"]);
      expect(events[0]!.laneId).toBe("lane-1");

      appendFileSync(log, "2026-01-01 level=WARN msg=insufficient credits\n");
      const more = watcher.scan();
      expect(more).toHaveLength(1);
      expect(more[0]!.kind).toBe("free-limit");
      expect(watcher.drain()).toHaveLength(0);
      expect(watcher.scan()).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles incremental appends without duplicates", () => {
    const dir = mkdtempSync(join(tmpdir(), "swarm-log-"));
    try {
      const log = join(dir, "opencode.log");
      writeFileSync(log, "");
      const watcher = new LaneLogWatcher(log, "lane-2", true);
      appendFileSync(log, "level=ERROR msg=rate limit exceeded\n");
      expect(watcher.drain()).toHaveLength(1);
      appendFileSync(log, "level=INFO msg=all good\n");
      expect(watcher.drain()).toHaveLength(0);
      expect(watcher.drain()).toHaveLength(0); // drain clears even if scan finds nothing
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
