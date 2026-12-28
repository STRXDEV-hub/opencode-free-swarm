import type { ReviewVerdict, TaskSpec, TaskRole } from "./types.ts";

/** Extract the first JSON object/array from model output, accepting fenced blocks and prose. */
export function extractJsonValue(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // 1. Fenced code blocks.
  const fenceRe = /```(?:json|jsonc)?\s*\n([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(text)) !== null) {
    const candidate = m[1]?.trim();
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      /* try next block */
    }
  }

  // 2. Whole output.
  try {
    return JSON.parse(trimmed);
  } catch {
    /* continue */
  }

  // 3. Balanced braces/brackets inside prose.
  for (let start = 0; start < text.length; start++) {
    const ch = text[start];
    if (ch !== "{" && ch !== "[") continue;
    const end = findBalancedEnd(text, start);
    if (end < 0) continue;
    const candidate = text.slice(start, end + 1);
    try {
      return JSON.parse(candidate);
    } catch {
      /* try next start */
    }
  }
  return null;
}

function findBalancedEnd(text: string, start: number): number {
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export interface ValidateTasksOptions {
  maxTasks: number;
}

export interface ValidateTasksResult {
  ok: boolean;
  tasks: TaskSpec[];
  errors: string[];
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;

function asStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    const s = item.trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/** Validate planner output: shape, ids, touches, dependency references, acyclicity, size. */
export function validateTasks(payload: unknown, opts: ValidateTasksOptions): ValidateTasksResult {
  const errors: string[] = [];
  const tasks: TaskSpec[] = [];
  let rawTasks: unknown;
  if (Array.isArray(payload)) rawTasks = payload;
  else if (payload && typeof payload === "object" && Array.isArray((payload as { tasks?: unknown }).tasks)) {
    rawTasks = (payload as { tasks: unknown[] }).tasks;
  } else {
    return { ok: false, tasks: [], errors: ['Expected an object with a "tasks" array'] };
  }
  const list = rawTasks as unknown[];
  if (list.length === 0) errors.push("Task list is empty");
  if (list.length > opts.maxTasks) errors.push(`Too many tasks: ${list.length} > planner.maxTasks=${opts.maxTasks}`);

  const seen = new Set<string>();
  list.forEach((raw, idx) => {
    const where = `tasks[${idx}]`;
    if (!raw || typeof raw !== "object") {
      errors.push(`${where} must be an object`);
      return;
    }
    const obj = raw as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    if (!id || !ID_RE.test(id)) {
      errors.push(`${where}.id is missing or invalid (use e.g. "T1")`);
      return;
    }
    if (seen.has(id)) {
      errors.push(`${where}.id "${id}" is duplicated`);
      return;
    }
    seen.add(id);

    const title = typeof obj.title === "string" ? obj.title.trim() : "";
    if (!title) errors.push(`${where}.title is required`);

    let description = typeof obj.description === "string" ? obj.description.trim() : "";
    if (!description) {
      errors.push(`${where}.description is required`);
      description = "";
    }

    const touches = asStringArray(obj.touches);
    if (!touches || touches.length === 0) {
      errors.push(`${where}.touches must be a non-empty array of file/glob patterns`);
    }

    let acceptance: string[] = [];
    if (obj.acceptance !== undefined) {
      const parsed = asStringArray(obj.acceptance);
      if (!parsed) errors.push(`${where}.acceptance must be an array of strings`);
      else acceptance = parsed;
    }
    if (acceptance.length === 0) acceptance = ["Task requirements are implemented and all repository gates pass"];

    let dependsOn: string[] = [];
    if (obj.dependsOn !== undefined) {
      const parsed = asStringArray(obj.dependsOn);
      if (!parsed) errors.push(`${where}.dependsOn must be an array of task ids`);
      else dependsOn = parsed;
    }

    let role: TaskRole = "coder";
    if (obj.role !== undefined) {
      if (obj.role === "coder" || obj.role === "tester") role = obj.role;
      else errors.push(`${where}.role must be "coder" or "tester"`);
    }

    if (id && title && description && touches && touches.length > 0) {
      tasks.push({ id, title, description, touches, acceptance, dependsOn, role });
    }
  });

  if (errors.length === 0) {
    // Dependency references + cycles.
    for (const task of tasks) {
      for (const dep of task.dependsOn) {
        if (dep === task.id) errors.push(`Task ${task.id} depends on itself`);
        else if (!seen.has(dep)) errors.push(`Task ${task.id} depends on unknown task "${dep}"`);
      }
    }
    if (errors.length === 0) {
      try {
        topoSort(tasks);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }

  return { ok: errors.length === 0, tasks: errors.length === 0 ? tasks : [], errors };
}

/** Kahn topological sort preserving input order among ready tasks. Throws on cycles/unknown deps. */
export function topoSort(tasks: TaskSpec[]): TaskSpec[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const task of tasks) {
    indegree.set(task.id, 0);
    dependents.set(task.id, []);
  }
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (!byId.has(dep)) throw new Error(`Task ${task.id} depends on unknown task "${dep}"`);
      if (dep === task.id) throw new Error(`Task ${task.id} depends on itself`);
      indegree.set(task.id, (indegree.get(task.id) ?? 0) + 1);
      dependents.get(dep)!.push(task.id);
    }
  }
  const order: string[] = [];
  const queue = tasks.filter((t) => (indegree.get(t.id) ?? 0) === 0).map((t) => t.id);
  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    for (const next of dependents.get(id) ?? []) {
      const deg = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }
  if (order.length !== tasks.length) {
    const remaining = tasks.filter((t) => !order.includes(t.id)).map((t) => t.id);
    throw new Error(`Dependency cycle detected involving: ${remaining.join(", ")}`);
  }
  return order.map((id) => byId.get(id)!);
}

/** Parse reviewer output into a verdict. Returns null if no trustworthy verdict is present. */
export function parseReviewVerdict(text: string): ReviewVerdict | null {
  const parsed = extractJsonValue(text);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    const rawVerdict = typeof obj.verdict === "string" ? obj.verdict.toLowerCase().trim() : "";
    if (rawVerdict === "approve" || rawVerdict === "approved") {
      return { verdict: "approve", issues: normalizeIssues(obj.issues), summary: normalizeSummary(obj.summary) };
    }
    if (rawVerdict === "reject" || rawVerdict === "rejected" || rawVerdict === "changes_requested") {
      const issues = normalizeIssues(obj.issues);
      if (issues.length === 0 && typeof obj.summary === "string" && obj.summary.trim()) {
        issues.push(obj.summary.trim());
      }
      return { verdict: "reject", issues, summary: normalizeSummary(obj.summary) };
    }
  }
  const kv = /\bverdict\b\s*[:=]\s*"?(approve|approved|reject|rejected)"?/i.exec(text);
  if (kv) {
    const v = kv[1]!.toLowerCase();
    if (v.startsWith("approve")) return { verdict: "approve", issues: [], summary: "parsed from text" };
    return { verdict: "reject", issues: [text.trim().slice(0, 800) || "review rejected"], summary: "parsed from text" };
  }
  const upper = text.toUpperCase();
  if (/\bAPPROVE[D]?\b/.test(upper) && !/\bREJECT(?:ED)?\b/.test(upper)) {
    return { verdict: "approve", issues: [], summary: "parsed from text" };
  }
  if (/\bREJECT(?:ED)?\b/.test(upper) && !/\bAPPROVE[D]?\b/.test(upper)) {
    return { verdict: "reject", issues: [text.trim().slice(0, 800) || "review rejected"], summary: "parsed from text" };
  }
  return null;
}

function normalizeIssues(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => (typeof v === "string" ? v.trim() : JSON.stringify(v)))
    .filter((v) => v.length > 0);
}

function normalizeSummary(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
