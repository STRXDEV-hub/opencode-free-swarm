import type { GateResult, PermissionRule, TaskSpec } from "./types.ts";
import { truncateText } from "./util.ts";

export interface RepoInfo {
  root: string;
  baseBranch: string;
  files: string[];
  manifestSummary: string;
}

export function marker(role: string, taskId?: string, attempt?: number): string {
  const parts = [`[ROLE:${role}]`];
  if (taskId) parts.push(`[TASK:${taskId}]`);
  if (attempt !== undefined) parts.push(`[ATTEMPT:${attempt}]`);
  return parts.join(" ");
}

export function buildPlannerPrompt(args: {
  goal: string;
  repo: RepoInfo;
  maxTasks: number;
}): string {
  const fileList = args.repo.files.length
    ? args.repo.files.map((f) => `- ${f}`).join("\n")
    : "(repository has no tracked files yet)";
  return `${marker("planner")}
You are the planning agent of an unattended multi-agent coding swarm. Break the user's goal into a small dependency graph of independent coding tasks that different workers can execute in parallel in separate git worktrees.

Goal:
${args.goal}

Repository: ${args.repo.root} (branch ${args.repo.baseBranch})
Tracked files:
${fileList}

Manifest summary:
${args.repo.manifestSummary || "(none)"}

Rules for the task graph:
- Produce between 1 and ${args.maxTasks} tasks. Prefer 3-7 small, concrete tasks unless the goal is tiny.
- Each task is done by one coding agent in a fresh git worktree. It must be self-contained and verifiable by running the repository's tests, linter and typechecker.
- "touches" is a mandatory list of repo-relative file paths or glob patterns (use "**" for recursion, e.g. "src/foo.ts", "tests/foo.test.ts", "src/utils/**"). Only list files the task is allowed to create or modify. Do NOT include "**" unless the task truly must touch the whole repo.
- Keep tasks that run in parallel on disjoint "touches". Shared files (package.json, lockfiles, central index/export files) must belong to at most one task at a time; if two tasks need the same shared file, make the second depend on the first.
- "dependsOn" lists ids of tasks that must be merged before this task starts. The graph must be acyclic. Use dependencies only when truly required (for example a consumer of an API another task creates). Independent features should stay parallel.
- "acceptance" is a list of concrete, testable acceptance criteria.
- Do not add tasks for planning, committing, pushing, or reviewing; the orchestrator handles those. Tests for a feature belong to the same task as the feature (include the test files in "touches").
- Do not invent files that conflict with the file list; new files are allowed.
- "role" is optional: "tester" for test-only tasks, otherwise omit it (or "coder").

Return ONLY a JSON object with this exact shape (no prose, no markdown):
{
  "tasks": [
    {
      "id": "T1",
      "title": "Short imperative title",
      "description": "What to implement, constraints, and files involved. Be specific.",
      "touches": ["src/example.ts", "tests/example.test.ts"],
      "acceptance": ["Concrete observable behavior 1", "Concrete observable behavior 2"],
      "dependsOn": []
    }
  ]
}`;
}

export function buildPlannerRepairPrompt(args: {
  goal: string;
  previousOutput: string;
  errors: string[];
  maxTasks: number;
}): string {
  return `${marker("planner")}
Your previous task graph was invalid.

Validation errors:
${args.errors.map((e) => `- ${e}`).join("\n")}

Previous output (truncated):
${truncateText(args.previousOutput, 4000)}

Goal (for reference):
${args.goal}

Return ONLY the corrected JSON object with a "tasks" array (1-${args.maxTasks} tasks) and the same schema. No prose, no markdown.`;
}

export function buildCoderPrompt(args: {
  task: TaskSpec;
  repoRoot: string;
  workspace: string;
  attempt: number;
  feedback: string[];
}): string {
  const feedbackBlock = args.feedback.length
    ? `\nPrevious attempt feedback (fix every problem below; do not repeat them):\n${args.feedback
        .slice(-3)
        .map((f, i) => `--- feedback ${i + 1} ---\n${truncateText(f, 5000)}`)
        .join("\n")}\n`
    : "";
  return `${marker("coder", args.task.id, args.attempt)}
You are a coding worker in an unattended swarm. Work ONLY inside your git worktree: ${args.workspace}
All paths below are relative to that worktree root. Do not touch any other directory, do not run git push, and do not ask the user questions.

Task ${args.task.id}: ${args.task.title}

Description:
${args.task.description}

Allowed files (touches contract):
${args.task.touches.map((t) => `- ${t}`).join("\n")}

Acceptance criteria:
${args.task.acceptance.map((a) => `- ${a}`).join("\n")}
${feedbackBlock}
Instructions:
- Implement the task completely, including tests if the touches include test files.
- You may ONLY create or modify files matching the "Allowed files" patterns. Changes to any other file (including README, configs, lockfiles) make the attempt fail.
- Never delete or weaken existing tests to make them pass. If a test fails, fix the implementation or restore the test without reducing assertions.
- You may run shell commands, install dependencies and use the network if needed. Prefer the project's existing package manager.
- Run the relevant checks yourself (tests, lint, typecheck) and iterate until they pass.
- Do not run git commit, git push, or git reset; the orchestrator commits your working tree changes.
- When finished, stop with a short summary of what you changed and which checks you ran.
`;
}

export function buildReviewPrompt(args: {
  task: TaskSpec;
  diff: string;
  files: Array<{ path: string; status: string }>;
  coderModel: string;
  truncated: boolean;
}): string {
  const fileList = args.files.map((f) => `- ${f.status} ${f.path}`).join("\n");
  return `${marker("reviewer", args.task.id)}
You are an independent code reviewer. Another model (${args.coderModel}) implemented the task below. Review the diff critically and decide whether it should be merged. You cannot edit files; base your review on the provided information.

Task ${args.task.id}: ${args.task.title}

Description:
${args.task.description}

Acceptance criteria:
${args.task.acceptance.map((a) => `- ${a}`).join("\n")}

Allowed files:
${args.task.touches.map((t) => `- ${t}`).join("\n")}

Changed files:
${fileList}

Diff${args.truncated ? " (truncated for length; be conservative and reject if critical code is missing)" : ""}:
${args.diff}

Review checklist:
- Does the change fully satisfy the description and acceptance criteria?
- Are there bugs, unhandled edge cases, type errors, or broken imports?
- Are existing tests weakened or removed? Are new behaviors covered by tests?
- Any security problems (secrets committed, command injection, destructive commands, unexpected network calls)?
- Any changes outside the allowed files?

Return ONLY JSON:
{"verdict":"approve"|"reject","issues":["concrete problem 1","..."],"summary":"one sentence"}
Approve when the change is acceptable (minor style nits are not grounds for rejection). Reject only for concrete, actionable problems that the worker must fix.`;
}

export function buildResolverPrompt(args: {
  task: TaskSpec;
  workspace: string;
  problem: string;
  conflictFiles: string[];
  attempt: number;
}): string {
  const conflicts = args.conflictFiles.length
    ? `\nUnmerged/conflicted files (resolve every conflict marker):\n${args.conflictFiles.map((f) => `- ${f}`).join("\n")}\n`
    : "";
  return `${marker("resolver", args.task.id, args.attempt)}
You are the merge/integration fixer in an unattended swarm. Work ONLY inside this git worktree: ${args.workspace}
All paths are relative to the worktree root. Do not run git merge, git rebase, git commit, git reset or git push; edit files and the orchestrator will record the merge.
${conflicts}
Task ${args.task.id}: ${args.task.title}

Allowed files for this task:
${args.task.touches.map((t) => `- ${t}`).join("\n")}

Acceptance criteria:
${args.task.acceptance.map((a) => `- ${a}`).join("\n")}

Problem to fix:
${truncateText(args.problem, 7000)}

Instructions:
- Resolve the merge conflicts and/or fix the failing repository checks while preserving both the task's intent and the integration branch's changes.
- If you must touch a file outside this task's touches contract solely to resolve a semantic integration issue, keep it minimal and explain why in your final message.
- Remove all conflict markers (<<<<<<<, =======, >>>>>>>).
- Never delete or weaken tests to make checks pass.
- Run the relevant tests/lint/typecheck yourself.
- Do not create commits. When done, stop with a short summary of your resolution.`;
}

export function formatGateFeedback(results: GateResult[]): string {
  const failed = results.filter((r) => r.status === "failed");
  return failed
    .map((r) => {
      const head = `Gate "${r.name}" failed (exit ${r.exitCode ?? "?"}): ${r.command}`;
      return `${head}\n${truncateText(r.outputTail, 3500)}`;
    })
    .join("\n\n");
}

/** Permission rules appended to the agent's own rules via session creation. Last matching rule wins. */
export function buildPermissions(role: string): PermissionRule[] {
  if (role === "planner" || role === "reviewer") {
    // Read-only, offline, no subagents.
    return [
      { action: "shell", resource: "*", effect: "deny" },
      { action: "edit", resource: "*", effect: "deny" },
      { action: "webfetch", resource: "*", effect: "deny" },
      { action: "websearch", resource: "*", effect: "deny" },
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "external_directory", resource: "*", effect: "deny" },
      { action: "read", resource: "*.env", effect: "deny" },
      { action: "read", resource: "*.env.*", effect: "deny" },
    ];
  }
  // Coding / resolver workers: autonomous inside the worktree, but with hard denies.
  return [
    { action: "shell", resource: "sudo *", effect: "deny" },
    { action: "shell", resource: "git push *", effect: "deny" },
    { action: "shell", resource: "git push", effect: "deny" },
    { action: "shell", resource: "rm -rf /*", effect: "deny" },
    { action: "shell", resource: "rm -fr /*", effect: "deny" },
    { action: "shell", resource: "mkfs*", effect: "deny" },
    { action: "shell", resource: "dd if=* of=/dev/*", effect: "deny" },
    { action: "shell", resource: "shutdown *", effect: "deny" },
    { action: "shell", resource: "reboot *", effect: "deny" },
    { action: "edit", resource: ".swarm/*", effect: "deny" },
    { action: "edit", resource: ".git/*", effect: "deny" },
    { action: "read", resource: "*.env", effect: "deny" },
    { action: "read", resource: "*.env.*", effect: "deny" },
    { action: "read", resource: "*.env.example", effect: "allow" },
    { action: "read", resource: "~/.ssh/*", effect: "deny" },
    { action: "read", resource: "~/.aws/*", effect: "deny" },
    { action: "read", resource: "~/.config/opencode/*", effect: "deny" },
    { action: "read", resource: "~/.local/share/opencode/*", effect: "deny" },
  ];
}
