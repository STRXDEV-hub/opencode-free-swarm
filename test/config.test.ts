import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigError,
  defaultConfig,
  loadConfig,
  mergeDeep,
  parsePrivacy,
  validateConfig,
  writeDefaultConfig,
} from "../src/config.ts";
import {
  ModelRouter,
  applyPrivacyPolicy,
  isAllowedForPrivacy,
  parseModelRef,
  modelRefToString,
  FREE_MODELS,
} from "../src/models.ts";
import type { SwarmConfig } from "../src/types.ts";

describe("config merge and validation", () => {
  test("mergeDeep merges nested objects and replaces arrays", () => {
    const merged = mergeDeep(defaultConfig(), {
      lanes: { count: 4, proxies: ["http://127.0.0.1:1"] },
      models: { coder: ["opencode/hy4-flash-free"] },
    });
    expect(merged.lanes.count).toBe(4);
    expect(merged.lanes.portBase).toBe(43100);
    expect(merged.lanes.proxies).toEqual(["http://127.0.0.1:1"]);
    expect(merged.models.coder).toEqual(["opencode/hy4-flash-free"]);
    expect(merged.models.planner).toEqual(["opencode/deepseek-v4.1-flash-free"]);
  });

  test("validates lane modes and bounds", () => {
    const bad = defaultConfig();
    bad.lanes.count = 0;
    expect(() => validateConfig(bad)).toThrow(ConfigError);

    const sharedMany = defaultConfig();
    sharedMany.lanes.mode = "shared";
    sharedMany.lanes.count = 2;
    expect(() => validateConfig(sharedMany)).toThrow(/shared/);

    const externalEmpty = defaultConfig();
    externalEmpty.lanes.mode = "external";
    expect(() => validateConfig(externalEmpty)).toThrow(/externals/);

    expect(() => validateConfig(defaultConfig())).not.toThrow();
  });

  test("loads config from .swarm/config.json and merges defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "swarm-cfg-"));
    try {
      mkdirSync(join(dir, ".swarm"), { recursive: true });
      writeFileSync(
        join(dir, ".swarm", "config.json"),
        JSON.stringify({ privacy: "open", maxParallelTasks: 3, gates: { timeoutMs: 12000 } }),
      );
      const cfg = loadConfig(dir);
      expect(cfg.privacy).toBe("open");
      expect(cfg.maxParallelTasks).toBe(3);
      expect(cfg.gates.timeoutMs).toBe(12000);
      expect(cfg.gates.autoDetect).toBe(true);
      expect(cfg.review.required).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects malformed config files", () => {
    const dir = mkdtempSync(join(tmpdir(), "swarm-cfg-"));
    try {
      writeFileSync(join(dir, "bad.json"), "{not json");
      expect(() => loadConfig(dir, join(dir, "bad.json"))).toThrow(ConfigError);
      writeFileSync(join(dir, "badver.json"), JSON.stringify({ version: 2 }));
      expect(() => loadConfig(dir, join(dir, "badver.json"))).toThrow(/version/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parsePrivacy validates values", () => {
    expect(parsePrivacy("zero-retention")).toBe("zero-retention");
    expect(parsePrivacy("open")).toBe("open");
    expect(() => parsePrivacy("secret")).toThrow(ConfigError);
  });

  test("writeDefaultConfig creates .swarm and refuses to overwrite without force", () => {
    const dir = mkdtempSync(join(tmpdir(), "swarm-cfg-"));
    try {
      const file = writeDefaultConfig(dir, defaultConfig());
      expect(existsSync(file)).toBe(true);
      expect(loadConfig(dir).lanes.count).toBe(2);
      expect(() => writeDefaultConfig(dir, defaultConfig())).toThrow(/already exists/);
      const forced = defaultConfig();
      forced.lanes.count = 3;
      writeDefaultConfig(dir, forced, true);
      expect(loadConfig(dir).lanes.count).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("privacy policy and model routing", () => {
  test("parses and formats model refs including variants", () => {
    const ref = parseModelRef("opencode/deepseek-v4.1-flash-free");
    expect(ref).toEqual({ providerID: "opencode", id: "deepseek-v4.1-flash-free" });
    expect(modelRefToString(ref)).toBe("opencode/deepseek-v4.1-flash-free");
    expect(parseModelRef("opencode/foo#high")).toEqual({ providerID: "opencode", id: "foo", variant: "high" });
    expect(() => parseModelRef("no-slash")).toThrow();
  });

  test("only zero-retention free models pass zero-retention privacy", () => {
    const zero = parseModelRef("opencode/deepseek-v4.1-flash-free");
    const hy = parseModelRef("opencode/hy4-flash-free");
    const train = parseModelRef("opencode/big-pickle");
    expect(isAllowedForPrivacy(zero, "zero-retention")).toBe(true);
    expect(isAllowedForPrivacy(hy, "zero-retention")).toBe(true);
    expect(isAllowedForPrivacy(train, "zero-retention")).toBe(false);
    expect(isAllowedForPrivacy(train, "open")).toBe(true);
    expect(isAllowedForPrivacy(zero, "open")).toBe(true);
    // unknown models are never allowed for private code
    expect(isAllowedForPrivacy(parseModelRef("vendor/unknown-model"), "zero-retention")).toBe(false);
    expect(FREE_MODELS.filter((m) => m.retention === "none")).toHaveLength(2);
  });

  test("applyPrivacyPolicy drops disallowed models and errors when a role becomes empty", () => {
    const cfg = defaultConfig();
    cfg.models.coder = ["opencode/big-pickle", "opencode/deepseek-v4.1-flash-free"];
    const res = applyPrivacyPolicy(cfg);
    expect(res.errors).toEqual([]);
    expect(res.config.models.coder).toEqual(["opencode/deepseek-v4.1-flash-free"]);
    expect(res.warnings.join(" ")).toContain("big-pickle");

    const bad = defaultConfig();
    bad.models.planner = ["opencode/big-pickle"];
    const res2 = applyPrivacyPolicy(bad);
    expect(res2.errors.length).toBeGreaterThan(0);
    expect(res2.config.models.planner).toEqual([]);
  });

  test("ModelRouter rotates by attempt and avoids reviewer family when possible", () => {
    const cfg = defaultConfig();
    const router = new ModelRouter(cfg);
    expect(modelRefToString(router.pick("coder", { attempt: 1 }))).toBe("opencode/deepseek-v4.1-flash-free");
    expect(modelRefToString(router.pick("coder", { attempt: 2 }))).toBe("opencode/hy4-flash-free");
    expect(modelRefToString(router.pick("coder", { attempt: 3 }))).toBe("opencode/deepseek-v4.1-flash-free");
    const rev = router.pick("reviewer", { attempt: 1, avoidFamily: "deepseek" });
    expect(modelRefToString(rev)).toBe("opencode/hy4-flash-free");
    const rev2 = router.pick("reviewer", { attempt: 1, avoidFamily: "hy" });
    expect(modelRefToString(rev2)).toBe("opencode/deepseek-v4.1-flash-free");
  });

  test("ModelRouter refuses disallowed models in zero-retention mode", () => {
    const cfg = defaultConfig() as SwarmConfig;
    cfg.models.reviewer = ["opencode/big-pickle"];
    const router = new ModelRouter(cfg);
    expect(() => router.pick("reviewer")).toThrow(/No allowed models/);
  });
});
