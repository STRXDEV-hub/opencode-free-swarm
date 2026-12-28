import { describe, expect, test } from "bun:test";
import {
  extractJsonValue,
  parseReviewVerdict,
  topoSort,
  validateTasks,
} from "../src/parsing.ts";
import type { TaskSpec } from "../src/types.ts";

const validTasks = [
  {
    id: "T1",
    title: "Add math",
    description: "Implement add.",
    touches: ["src/math.ts", "tests/math.test.ts"],
    acceptance: ["add works"],
    dependsOn: [],
  },
  {
    id: "T2",
    title: "Export math",
    description: "Re-export math.",
    touches: ["src/index.ts"],
    dependsOn: ["T1"],
  },
  {
    id: "T3",
    title: "Add greet",
    description: "Implement greet.",
    touches: ["src/greet.ts"],
    acceptance: ["greet works"],
    dependsOn: [],
    role: "tester",
  },
];

describe("extractJsonValue", () => {
  test("parses plain JSON", () => {
    expect(extractJsonValue('{"a":1}')).toEqual({ a: 1 });
  });

  test("parses fenced JSON blocks with prose around them", () => {
    const text = 'Sure! Here is the plan:\n```json\n{"tasks":[{"id":"T1"}]}\n```\nThanks.';
    expect(extractJsonValue(text)).toEqual({ tasks: [{ id: "T1" }] });
  });

  test("finds balanced JSON embedded in prose", () => {
    const text = 'My answer is {"verdict":"approve","issues":[]} because it is fine.';
    expect(extractJsonValue(text)).toEqual({ verdict: "approve", issues: [] });
  });

  test("returns null when there is no JSON", () => {
    expect(extractJsonValue("no json here")).toBeNull();
    expect(extractJsonValue("")).toBeNull();
  });

  test("ignores braces inside strings", () => {
    const text = 'prefix {"note":"a } brace inside string","ok":true} suffix';
    expect(extractJsonValue(text)).toEqual({ note: "a } brace inside string", ok: true });
  });
});

describe("validateTasks", () => {
  test("accepts a valid DAG and fills defaults", () => {
    const res = validateTasks({ tasks: validTasks }, { maxTasks: 10 });
    expect(res.ok).toBe(true);
    expect(res.tasks).toHaveLength(3);
    expect(res.tasks[1]!.acceptance.length).toBeGreaterThan(0);
    expect(res.tasks[2]!.role).toBe("tester");
    expect(res.tasks[0]!.dependsOn).toEqual([]);
  });

  test("accepts a bare array", () => {
    const res = validateTasks(validTasks, { maxTasks: 10 });
    expect(res.ok).toBe(true);
  });

  test("rejects empty task lists", () => {
    const res = validateTasks({ tasks: [] }, { maxTasks: 10 });
    expect(res.ok).toBe(false);
    expect(res.errors.join(" ")).toContain("empty");
  });

  test("rejects duplicate ids and missing touches", () => {
    const res = validateTasks(
      {
        tasks: [
          validTasks[0],
          { ...validTasks[0], title: "dup" },
          { id: "T9", title: "no touches", description: "x", touches: [] },
        ],
      },
      { maxTasks: 10 },
    );
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes("duplicated"))).toBe(true);
    expect(res.errors.some((e) => e.includes("touches"))).toBe(true);
  });

  test("rejects unknown dependencies and cycles", () => {
    const unknown = validateTasks(
      { tasks: [{ ...validTasks[0], dependsOn: ["T404"] }] },
      { maxTasks: 10 },
    );
    expect(unknown.ok).toBe(false);
    expect(unknown.errors.join(" ")).toContain("unknown task");

    const cycle = validateTasks(
      {
        tasks: [
          { ...validTasks[0], id: "T1", dependsOn: ["T2"] },
          { ...validTasks[0], id: "T2", dependsOn: ["T1"] },
        ],
      },
      { maxTasks: 10 },
    );
    expect(cycle.ok).toBe(false);
    expect(cycle.errors.join(" ").toLowerCase()).toContain("cycle");
  });

  test("enforces the maxTasks limit", () => {
    const res = validateTasks({ tasks: validTasks }, { maxTasks: 2 });
    expect(res.ok).toBe(false);
    expect(res.errors.join(" ")).toContain("Too many tasks");
  });

  test("rejects invalid ids and roles", () => {
    const res = validateTasks(
      {
        tasks: [
          { ...validTasks[0], id: "bad id!" },
          { ...validTasks[0], id: "T2", role: "reviewer" },
        ],
      },
      { maxTasks: 10 },
    );
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes(".id"))).toBe(true);
    expect(res.errors.some((e) => e.includes("role"))).toBe(true);
  });
});

describe("topoSort", () => {
  test("orders dependencies before dependents", () => {
    const tasks = validateTasks({ tasks: validTasks }, { maxTasks: 10 }).tasks;
    const ordered = topoSort(tasks).map((t) => t.id);
    expect(ordered.indexOf("T1")).toBeLessThan(ordered.indexOf("T2"));
    expect(ordered).toHaveLength(3);
  });

  test("throws on cycles", () => {
    const a: TaskSpec = {
      id: "A",
      title: "a",
      description: "a",
      touches: ["a"],
      acceptance: [],
      dependsOn: ["B"],
      role: "coder",
    };
    const b: TaskSpec = { ...a, id: "B", dependsOn: ["A"] };
    expect(() => topoSort([a, b])).toThrow(/cycle/i);
  });
});

describe("parseReviewVerdict", () => {
  test("parses approve JSON", () => {
    const v = parseReviewVerdict('```json\n{"verdict":"approve","issues":[],"summary":"ok"}\n```');
    expect(v).toEqual({ verdict: "approve", issues: [], summary: "ok" });
  });

  test("parses reject JSON with issues", () => {
    const v = parseReviewVerdict('{"verdict":"reject","issues":["missing test","bad edge case"],"summary":"no"}');
    expect(v?.verdict).toBe("reject");
    expect(v?.issues).toEqual(["missing test", "bad edge case"]);
  });

  test("normalizes string issues and synonyms", () => {
    const v = parseReviewVerdict('{"verdict":"changes_requested","issues":"fix typo","summary":"needs work"}');
    expect(v?.verdict).toBe("reject");
    expect(v?.issues).toEqual(["fix typo"]);
  });

  test("falls back to key-value and keyword parsing", () => {
    expect(parseReviewVerdict("verdict: approve")?.verdict).toBe("approve");
    expect(parseReviewVerdict("Verdict: reject\nBroken import")?.verdict).toBe("reject");
    expect(parseReviewVerdict("I APPROVE this change")?.verdict).toBe("approve");
  });

  test("returns null when no verdict can be determined", () => {
    expect(parseReviewVerdict("looks interesting")).toBeNull();
    expect(parseReviewVerdict("")).toBeNull();
  });
});
