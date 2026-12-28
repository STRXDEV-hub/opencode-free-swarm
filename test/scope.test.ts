import { describe, expect, test } from "bun:test";
import {
  checkScope,
  checkTestIntegrity,
  isProtectedPath,
  isTestFile,
  matchesPattern,
  patternsOverlap,
  normalizePath,
} from "../src/glob.ts";

describe("glob matching", () => {
  test("normalizes paths and patterns", () => {
    expect(normalizePath("./src/a.ts")).toBe("src/a.ts");
    expect(normalizePath("src\\a.ts")).toBe("src/a.ts");
    expect(normalizePath("src//a.ts/")).toBe("src/a.ts");
  });

  test("literal paths match files and nested files under directories", () => {
    expect(matchesPattern("src/math.ts", "src/math.ts")).toBe(true);
    expect(matchesPattern("src/lib/math.ts", "src/lib")).toBe(true);
    expect(matchesPattern("src/libx/math.ts", "src/lib")).toBe(false);
    expect(matchesPattern("src/other.ts", "src/math.ts")).toBe(false);
  });

  test("globs work with Bun.Glob semantics", () => {
    expect(matchesPattern("src/a.ts", "src/*.ts")).toBe(true);
    expect(matchesPattern("src/nested/a.ts", "src/**/*.ts")).toBe(true);
    expect(matchesPattern("tests/a.test.ts", "tests/**")).toBe(true);
    expect(matchesPattern("src/a.js", "src/**/*.ts")).toBe(false);
    expect(matchesPattern("anything/at/all", "**")).toBe(true);
    expect(matchesPattern("README.md", "docs/")).toBe(false);
    expect(matchesPattern("docs/guide.md", "docs/")).toBe(true);
  });

  test("overlap detection is conservative for shared directories", () => {
    expect(patternsOverlap("src/a.ts", "src/a.ts")).toBe(true);
    expect(patternsOverlap("src/a.ts", "tests/a.test.ts")).toBe(false);
    expect(patternsOverlap("src/**", "src/a.ts")).toBe(true);
    expect(patternsOverlap("src/a/**", "src/a/b/c.ts")).toBe(true);
    expect(patternsOverlap("src/a/**", "src/b/**")).toBe(false);
    expect(patternsOverlap("**", "anything/here.ts")).toBe(true);
    expect(patternsOverlap("src/lib", "src/lib/foo.ts")).toBe(true);
  });

  test("detects test files", () => {
    expect(isTestFile("tests/a.test.ts")).toBe(true);
    expect(isTestFile("src/a.spec.ts")).toBe(true);
    expect(isTestFile("test/foo.py")).toBe(true);
    expect(isTestFile("pkg/foo_test.go")).toBe(true);
    expect(isTestFile("src/testing.ts")).toBe(false);
    expect(isProtectedPath(".swarm/state.db")).toBe(true);
    expect(isProtectedPath(".git/config")).toBe(true);
    expect(isProtectedPath("src/index.ts")).toBe(false);
  });
});

describe("checkScope", () => {
  test("accepts changes inside the touches contract", () => {
    const res = checkScope(
      [
        { path: "src/math.ts", status: "A" },
        { path: "tests/math.test.ts", status: "A" },
      ],
      ["src/math.ts", "tests/math.test.ts"],
    );
    expect(res.ok).toBe(true);
    expect(res.outOfScope).toEqual([]);
    expect(res.protectedViolations).toEqual([]);
  });

  test("rejects out-of-scope and protected files", () => {
    const res = checkScope(
      [
        { path: "src/math.ts", status: "M" },
        { path: "README.md", status: "M" },
        { path: ".swarm/config.json", status: "M" },
      ],
      ["src/**"],
    );
    expect(res.ok).toBe(false);
    expect(res.outOfScope).toEqual(["README.md"]);
    expect(res.protectedViolations).toEqual([".swarm/config.json"]);
  });
});

describe("checkTestIntegrity", () => {
  test("allows adding tests and assertions", () => {
    const diff = [
      "--- a/tests/foo.test.ts",
      "+++ b/tests/foo.test.ts",
      "@@ -1,2 +1,6 @@",
      " import { test, expect } from 'bun:test';",
      "+test('new behavior', () => {",
      "+  expect(1).toBe(1);",
      "+});",
      "+// extra coverage",
    ].join("\n");
    const res = checkTestIntegrity(diff);
    expect(res.ok).toBe(true);
    expect(res.addedCases).toBe(1);
    expect(res.addedAssertions).toBe(1);
  });

  test("flags removing assertions without replacements", () => {
    const diff = [
      "--- a/tests/foo.test.ts",
      "+++ b/tests/foo.test.ts",
      "@@ -1,4 +1,2 @@",
      " test('works', () => {",
      "-  expect(add(1, 2)).toBe(3);",
      "-  expect(add(2, 2)).toBe(4);",
      " });",
    ].join("\n");
    const res = checkTestIntegrity(diff);
    expect(res.ok).toBe(false);
    expect(res.removedAssertions).toBe(2);
    expect(res.addedAssertions).toBe(0);
    expect(res.details.length).toBeGreaterThan(0);
  });

  test("flags removing whole test cases", () => {
    const diff = [
      "--- a/tests/foo.test.ts",
      "+++ b/tests/foo.test.ts",
      "@@ -1,3 +1,3 @@",
      "-test('old case', () => {",
      "-  expect(1).toBe(1);",
      "-});",
      "+// removed",
    ].join("\n");
    const res = checkTestIntegrity(diff);
    expect(res.ok).toBe(false);
    expect(res.removedCases).toBe(1);
  });

  test("allows replacing an assertion with an equal number of assertions", () => {
    const diff = [
      "--- a/tests/foo.test.ts",
      "+++ b/tests/foo.test.ts",
      "@@ -1,3 +1,3 @@",
      " test('works', () => {",
      "-  expect(foo()).toBe(1);",
      "+  expect(foo()).toBe(2);",
      " });",
    ].join("\n");
    expect(checkTestIntegrity(diff).ok).toBe(true);
  });
});
