import { existsSync, readFileSync } from "node:fs";
import type { EventLog } from "./events.ts";
import { listFiles } from "./git.ts";
import { extractJsonValue, validateTasks } from "./parsing.ts";
import { buildPermissions, buildPlannerPrompt, buildPlannerRepairPrompt, type RepoInfo } from "./prompts.ts";
import { executeTurn, type TurnRunnerContext } from "./turn-runner.ts";
import type { ModelTurnResult, SwarmConfig, TaskSpec } from "./types.ts";
import { readJsonFile, truncateText } from "./util.ts";

export class PlannerError extends Error {
  constructor(
    message: string,
    public readonly details: string[] = [],
  ) {
    super(message);
    this.name = "PlannerError";
  }
}

export async function collectRepoInfo(
  repoRoot: string,
  baseBranch: string,
  includeFiles: number,
): Promise<RepoInfo> {
  const files = await listFiles(repoRoot, includeFiles);
  const manifestParts: string[] = [];
  const pkg = readJsonFile<{
    name?: string;
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  }>(`${repoRoot}/package.json`);
  if (pkg) {
    manifestParts.push(
      `package.json: name=${pkg.name ?? "?"}; scripts=[${Object.keys(pkg.scripts ?? {}).join(", ")}]; deps=${Object.keys(
        pkg.dependencies ?? {},
      ).length}; devDeps=${Object.keys(pkg.devDependencies ?? {}).length}`,
    );
  }
  for (const marker of ["pyproject.toml", "requirements.txt", "go.mod", "Cargo.toml", "Makefile", "tsconfig.json"]) {
    if (existsSync(`${repoRoot}/${marker}`)) manifestParts.push(`present: ${marker}`);
  }
  return {
    root: repoRoot,
    baseBranch,
    files,
    manifestSummary: truncateText(manifestParts.join("\n"), 1500),
  };
}

export interface PlanDeps {
  runner: TurnRunnerContext;
  config: SwarmConfig;
  repoRoot: string;
  baseBranch: string;
  goal: string;
  events: EventLog;
}

export interface PlanResult {
  tasks: TaskSpec[];
  rawOutputs: string[];
}

function turnFailure(result: ModelTurnResult): string {
  return result.error?.message ?? `planner turn ended with outcome ${result.outcome}`;
}

/** Run the planner agent (read-only) and validate/repair the returned task DAG. */
export async function planTasks(deps: PlanDeps): Promise<PlanResult> {
  const { runner, config, repoRoot, baseBranch, goal, events } = deps;
  const repo = await collectRepoInfo(repoRoot, baseBranch, config.planner.includeFiles);
  let prompt = buildPlannerPrompt({ goal, repo, maxTasks: config.planner.maxTasks });
  const rawOutputs: string[] = [];
  let lastErrors: string[] = [];
  let lastText = "";
  const maxTurns = 2 + config.planner.repairAttempts; // 1 plan + failures/repairs
  let repairsLeft = config.planner.repairAttempts;
  let planTurns = 0;

  for (let turn = 1; turn <= maxTurns; turn++) {
    const model = runner.router.pick("planner", { attempt: turn });
    const result = await executeTurn(runner, {
      role: "planner",
      agent: "plan",
      model,
      directory: repoRoot,
      prompt,
      title: "swarm planner",
      permissions: buildPermissions("planner"),
    });
    rawOutputs.push(result.texts.join("\n"));
    if (result.outcome !== "succeeded") {
      lastErrors = [turnFailure(result)];
      events.warn("planner.turn_failed", `planner turn failed: ${turnFailure(result)}`, {
        error: turnFailure(result),
        attempt: turn,
      });
      if (turn >= maxTurns) break;
      continue;
    }
    const text = result.texts.join("\n").trim();
    lastText = text;
    planTurns++;
    const payload = extractJsonValue(text);
    const validation = validateTasks(payload, { maxTasks: config.planner.maxTasks });
    if (validation.ok) {
      events.info("planner.plan", `planner produced ${validation.tasks.length} task(s)`, {
        tasks: validation.tasks.map((t) => ({ id: t.id, title: t.title, touches: t.touches, dependsOn: t.dependsOn })),
      });
      return { tasks: validation.tasks, rawOutputs };
    }
    lastErrors = validation.errors;
    events.warn("planner.invalid", `planner output invalid: ${validation.errors.slice(0, 3).join("; ")}`, {
      errors: validation.errors,
      raw: truncateText(text, 1000),
    });
    if (repairsLeft <= 0) break;
    repairsLeft--;
    prompt = buildPlannerRepairPrompt({
      goal,
      previousOutput: text,
      errors: validation.errors,
      maxTasks: config.planner.maxTasks,
    });
  }

  throw new PlannerError(
    `Planner failed to produce a valid task graph after ${planTurns} valid-format turn(s): ${lastErrors.slice(0, 4).join("; ")}${lastText ? ` | last output: ${truncateText(lastText, 400)}` : ""}`,
    lastErrors,
  );
}

export function loadTasksFile(file: string, maxTasks: number): TaskSpec[] {
  if (!existsSync(file)) throw new PlannerError(`Tasks file not found: ${file}`);
  const text = readFileSync(file, "utf8");
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (err) {
    throw new PlannerError(
      `Tasks file ${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const validation = validateTasks(payload, { maxTasks });
  if (!validation.ok) {
    throw new PlannerError(`Tasks file ${file} is invalid: ${validation.errors.join("; ")}`, validation.errors);
  }
  return validation.tasks;
}
