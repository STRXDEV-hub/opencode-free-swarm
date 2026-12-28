const MAGIC_RE = /[*?[\]{}]/;

export function normalizePath(p: string): string {
  let out = p.replace(/\\/g, "/").trim();
  while (out.startsWith("./")) out = out.slice(2);
  out = out.replace(/\/{2,}/g, "/");
  if (out.length > 1 && out.endsWith("/")) out = out.slice(0, -1);
  if (out.startsWith("/")) out = out.slice(1);
  return out;
}

export function normalizePattern(pattern: string): string {
  let out = pattern.replace(/\\/g, "/").trim();
  while (out.startsWith("./")) out = out.slice(2);
  out = out.replace(/\/{2,}/g, "/");
  if (out.endsWith("/")) out += "**";
  return out;
}

export function isProtectedPath(path: string): boolean {
  const p = normalizePath(path);
  return p === ".swarm" || p.startsWith(".swarm/") || p === ".git" || p.startsWith(".git/");
}

export function matchesPattern(file: string, rawPattern: string): boolean {
  const f = normalizePath(file);
  const pattern = normalizePattern(rawPattern);
  if (!pattern) return false;
  if (pattern === "**" || pattern === "*") return true;
  if (!MAGIC_RE.test(pattern)) {
    return f === pattern || f.startsWith(pattern + "/");
  }
  try {
    return new Bun.Glob(pattern).match(f);
  } catch {
    return false;
  }
}

export function matchesAny(file: string, patterns: string[]): boolean {
  return patterns.some((p) => matchesPattern(file, p));
}

export function hasMagic(pattern: string): boolean {
  return MAGIC_RE.test(pattern);
}

function staticPrefix(pattern: string): string {
  const p = normalizePattern(pattern);
  const m = MAGIC_RE.exec(p);
  return m ? p.slice(0, m.index) : p;
}

/** Conservative overlap check used to serialize tasks that may touch the same files. */
export function patternsOverlap(a: string, b: string): boolean {
  const pa = normalizePattern(a);
  const pb = normalizePattern(b);
  if (!pa || !pb) return false;
  if (pa === "**" || pa === "*" || pb === "**" || pb === "*") return true;
  const ma = hasMagic(pa);
  const mb = hasMagic(pb);
  if (!ma && !mb) {
    return pa === pb || pa.startsWith(pb + "/") || pb.startsWith(pa + "/");
  }
  const sa = staticPrefix(pa);
  const sb = staticPrefix(pb);
  if (sa === "" || sb === "") return true;
  if (sa.startsWith(sb) || sb.startsWith(sa)) return true;
  // A magic pattern and a literal pattern: also check the literal's static prefix.
  if (!ma) return pa.startsWith(sb);
  if (!mb) return pb.startsWith(sa);
  return false;
}

export function touchesOverlap(a: string[], b: string[]): boolean {
  for (const x of a) {
    for (const y of b) {
      if (patternsOverlap(x, y)) return true;
    }
  }
  return false;
}

const TEST_DIR_RE = /(^|\/)(tests?|__tests__|specs?)\//i;
const TEST_FILE_RE = /\.(test|spec)\.[^/]+$/i;
const TEST_SUFFIX_RE = /(^|\/)(test_[^/]+\.py|[^/]+_test\.(go|py|rb|rs))$/i;

export function isTestFile(path: string): boolean {
  const p = normalizePath(path);
  return TEST_DIR_RE.test(p) || TEST_FILE_RE.test(p) || TEST_SUFFIX_RE.test(p);
}

export interface FileChange {
  path: string;
  status: string;
}

export interface ScopeCheckResult {
  ok: boolean;
  outOfScope: string[];
  protectedViolations: string[];
}

/**
 * Every changed file must be covered by the task's `touches` contract.
 * `.swarm/**` and `.git/**` can never be modified by a task.
 */
export function checkScope(files: FileChange[], touches: string[]): ScopeCheckResult {
  const outOfScope: string[] = [];
  const protectedViolations: string[] = [];
  for (const file of files) {
    const path = normalizePath(file.path);
    if (isProtectedPath(path)) {
      protectedViolations.push(path);
      continue;
    }
    if (!matchesAny(path, touches)) outOfScope.push(path);
  }
  return {
    ok: outOfScope.length === 0 && protectedViolations.length === 0,
    outOfScope,
    protectedViolations,
  };
}

const TEST_CASE_PATTERNS: RegExp[] = [
  /\b(?:it|test|describe|suite)(?:\.(?:only|skip|todo|each))?\s*\(/,
  /^\s*func\s+Test\w+\s*\(/,
  /^\s*(?:async\s+)?def\s+test_\w+\s*\(/,
];

const ASSERTION_PATTERNS: RegExp[] = [
  /\b(?:expect|assert|assertEq|assertEqual|assertStrictEqual|assertEquals|assert_?ne|assert_?eq)\s*\(/,
  /\b(?:toBe|toEqual|toStrictEqual|toThrow|toMatch|toContain|toHaveLength|toHaveBeenCalled\w*)\s*\(/,
  /\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(/,
  /\bpytest\.raises\s*\(/,
];

export interface TestIntegrityResult {
  ok: boolean;
  removedCases: number;
  addedCases: number;
  removedAssertions: number;
  addedAssertions: number;
  details: string[];
}

/**
 * Heuristic guard against weakening tests. The caller passes the unified diff
 * restricted to test files that already existed in the base revision. Removing
 * more test cases or assertions than were added is treated as tampering.
 */
export function checkTestIntegrity(diffText: string): TestIntegrityResult {
  let removedCases = 0;
  let addedCases = 0;
  let removedAssertions = 0;
  let addedAssertions = 0;
  const details: string[] = [];
  let currentFile = "";

  for (const rawLine of diffText.split("\n")) {
    if (rawLine.startsWith("+++ b/")) {
      currentFile = rawLine.slice(6).trim();
      continue;
    }
    if (rawLine.startsWith("+++ ") || rawLine.startsWith("--- ")) continue;
    if (!rawLine.startsWith("+") && !rawLine.startsWith("-")) continue;
    const added = rawLine.startsWith("+");
    const line = rawLine.slice(1);
    const isCase = TEST_CASE_PATTERNS.some((re) => re.test(line));
    const isAssertion = ASSERTION_PATTERNS.some((re) => re.test(line));
    if (isCase) {
      if (added) addedCases++;
      else {
        removedCases++;
        if (details.length < 8) details.push(`removed test case in ${currentFile || "test file"}: ${line.trim().slice(0, 100)}`);
      }
    }
    if (isAssertion) {
      if (added) addedAssertions++;
      else {
        removedAssertions++;
        if (details.length < 8) details.push(`removed assertion in ${currentFile || "test file"}: ${line.trim().slice(0, 100)}`);
      }
    }
  }

  const ok = removedCases <= addedCases && removedAssertions <= addedAssertions;
  if (!ok && details.length === 0) {
    details.push(
      `test integrity check failed (cases removed=${removedCases} added=${addedCases}, assertions removed=${removedAssertions} added=${addedAssertions})`,
    );
  }
  return { ok, removedCases, addedCases, removedAssertions, addedAssertions, details };
}
