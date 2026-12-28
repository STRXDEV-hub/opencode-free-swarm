import { existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { StateStore, parseTaskSpecsFromRow, type TaskRow } from "./db.ts";
import { EventLog, type HumanSink } from "./events.ts";
import {
  branchDelete,
  changedFiles,
  commitAll,
  conflictedFiles,
  currentBranch,
  diffText,
  ensureExclude,
  git,
  headSha,
  isCleanTracked,
  listFiles as gitListFiles,
  mergeAbort,
  mergeFastForward,
  repoRoot as findRepoRoot,
  resetHardClean,
  revParse,
  stagedChangedFiles,
  stagedDiff,
  stageAll,
  worktreeAdd,
  worktreeRemove,
} from "./git.ts";
import {
  ensureDependencies,
  resolveGateCommands,
  runGateCommands,
  type DependencyInstallResult,
} from "./gates.ts";
import {
  checkScope,
  checkTestIntegrity,
  isProtectedPath,
  isTestFile,
  touchesOverlap,
  type TestIntegrityResult,
} from "./glob.ts";
import {
  createRealLanes,
  type CreateLanesArgs,
  type CreatedLanes,
} from "./lane.ts";
import { LanePool } from "./lane-pool.ts";
import {
  ModelRouter,
  applyPrivacyPolicy,
  modelFamily,
  modelRefToString,
  parseModelRef,
} from "./models.ts";
import { isPidRunning } from "./opencode-env.ts";
import { parseReviewVerdict } from "./parsing.ts";
import { loadTasksFile, planTasks } from "./planner.ts";
import {
  buildCoderPrompt,
  buildPermissions,
  buildResolverPrompt,
  buildReviewPrompt,
  formatGateFeedback,
} from "./prompts.ts";
import { generateMarkdownReport } from "./report.ts";
import { lockRotationOwner, type RotationOwnership } from "./rotation.ts";
import { executeTurn, type TurnRecord, type TurnRunnerContext } from "./turn-runner.ts";
import type {
  GateResult,
  LaneBackend,
  ModelRef,
  ModelTurnResult,
  QuotaKind,
  RunStatus,
  RunSummary,
  SwarmConfig,
  TaskSpec,
  TaskStatus,
} from "./types.ts";
import {
  AbortError,
  AsAbortError,
  commandOutput,
  ensureDir,
  errorMessage,
  randomId,
  readJsonFile,
  sleep,
  truncateText,
  writeJsonFile,
} from "./util.ts";

export type LaneFactory = (args: CreateLanesArgs) => Promise<CreatedLanes>;

export interface RunSwarmOptions {
  repoDir: string;
  goal: string;
  config: SwarmConfig;
  runId?: string;
  dryPlan?: boolean;
  tasksFile?: string | null;
  laneFactory?: LaneFactory;
  human?: HumanSink | null;
  signal?: AbortSignal;
  requireClean?: boolean;
}

interface TaskRuntime {
  spec: TaskSpec;
  status: TaskStatus;
  attempts: number;
  error?: string;
}

interface GateOutcome {
  ok: boolean;
  results: GateResult[];
  feedback: string;
  failedNames: string[];
  passedNames: string[];
}

interface TaskIO {
  update(t: TaskRuntime, status: TaskStatus, patch?: Record<string, unknown>): void;
  attempt(t: TaskRuntime): number;
  setModel(t: TaskRuntime, model: ModelRef): void;
}

interface ExecContext {
  config: SwarmConfig;
  store: StateStore;
  runId: string;
  events: EventLog;
  repoRoot: string;
  signal: AbortSignal;
  router: ModelRouter;
  runner: TurnRunnerContext;
  pool: LanePool;
  integrationBranch: string;
  integrationWorktree: string;
  runWorktreeRoot: string;
  taskWorktreesDir: string;
  warnings: string[];
  mergeQueue: { chain: Promise<void> };
}

export function generateRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `${stamp}-${randomId(2)}`;
}

function sanitizeTaskId(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, "-");
}

function acquireRunLock(swarmDir: string, runId: string): () => void {
  const lockFile = join(swarmDir, "lock");
  ensureDir(swarmDir);
  if (existsSync(lockFile)) {
    const prev = readJsonFile<{ pid?: number; runId?: string }>(lockFile);
    if (prev?.pid && prev.pid !== process.pid && isPidRunning(prev.pid)) {
      throw new Error(
        `Another swarm run appears to be active (run ${prev.runId ?? "?"}, pid ${prev.pid}). ` +
          `Wait for it to finish or run "swarm stop".`,
      );
    }
  }
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, runId, startedAt: Date.now() }, null, 2) + "\n");
  return () => {
    try {
      const cur = readJsonFile<{ runId?: string }>(lockFile);
      if (cur?.runId === runId) unlinkSync(lockFile);
    } catch {
      /* ignore */
    }
  };
}

function failureText(result: ModelTurnResult): string {
  const err = result.error;
  if (!err) return `turn ended with outcome ${result.outcome}`;
  const status = err.status !== undefined ? ` (HTTP ${err.status})` : "";
  return `${err.type ?? "error"}${status}: ${err.message}`;
}

function pickReviewerModel(router: ModelRouter, coderModelStr: string, attempt: number): ModelRef {
  const coderFamily = modelFamily(parseModelRef(coderModelStr));
  return router.pick("reviewer", { attempt, avoidFamily: coderFamily });
}

function makeFailedTurn(
  laneId: string,
  req: { model: ModelRef; agent: string; directory: string; role: string },
  startedAt: number,
  message: string,
): ModelTurnResult {
  return {
    sessionId: "",
    laneId,
    model: req.model,
    agent: req.agent,
    directory: req.directory,
    outcome: "failed",
    texts: [],
    toolCalls: [],
    requests: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    error: { type: "TransportError", message },
    quota: false,
    durationMs: Date.now() - startedAt,
  };
}

function enqueueSerial<T>(queue: { chain: Promise<void> }, fn: () => Promise<T>): Promise<T> {
  const run = queue.chain.then(fn, fn);
  queue.chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function executeTasks(ctx: ExecContext): Promise<void> {
  const { config, store, runId, events, repoRoot, signal, router, runner, pool } = ctx;
  const rows = store.listTasks(runId);
  const specs = rows.map(parseTaskSpecsFromRow);
  const runtimes = new Map<string, TaskRuntime>();
  for (const spec of specs) runtimes.set(spec.id, { spec, status: "pending", attempts: 0 });

  const wakeWaiters = new Set<() => void>();
  const wake = () => {
    for (const fn of [...wakeWaiters]) fn();
  };
  const waitChange = (ms: number): Promise<void> =>
    new Promise<void>((resolveWait) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        wakeWaiters.delete(done);
        resolveWait();
      };
      const timer = setTimeout(done, ms);
      wakeWaiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });

  const io: TaskIO = {
    update(t, status, patch = {}) {
      t.status = status;
      store.updateTask(runId, t.spec.id, { status, updated_at: Date.now(), ...patch });
      wake();
    },
    attempt(t) {
      t.attempts += 1;
      store.updateTask(runId, t.spec.id, { attempts: t.attempts, updated_at: Date.now() });
      return t.attempts;
    },
    setModel(t, model) {
      store.updateTask(runId, t.spec.id, { model: modelRefToString(model), updated_at: Date.now() });
    },
  };

  const taskWorktreePath = (taskId: string) => join(ctx.taskWorktreesDir, sanitizeTaskId(taskId));
  // Git refs cannot have both `swarm/<runId>` and `swarm/<runId>/<task>` (file/dir
  // conflict), so task branches live alongside the integration branch.
  const taskBranchName = (taskId: string) => `swarm/${runId}-task-${sanitizeTaskId(taskId)}`;

  const runGates = async (dir: string): Promise<GateOutcome> => {
    const results: GateResult[] = [];
    if (config.gates.autoInstall) {
      const install: DependencyInstallResult | null = await ensureDependencies(dir, {
        timeoutMs: config.gates.timeoutMs,
        signal,
        env: config.gates.env,
        log: (line) => events.info("gates.install", `${line}`, { directory: dir }),
      });
      if (install) {
        results.push(install.result);
        if (install.result.status === "failed") {
          return {
            ok: false,
            results,
            feedback: `Dependency installation failed: ${install.command}\n${install.result.outputTail}`,
            failedNames: ["install"],
            passedNames: [],
          };
        }
      }
    }
    const commands = resolveGateCommands(config.gates, dir);
    const gateResults = await runGateCommands(commands, dir, {
      timeoutMs: config.gates.timeoutMs,
      signal,
      env: config.gates.env,
    });
    results.push(...gateResults);
    const failed = results.filter((r) => r.status === "failed");
    return {
      ok: failed.length === 0,
      results,
      feedback: formatGateFeedback(results),
      failedNames: failed.map((r) => r.name),
      passedNames: gateResults.filter((r) => r.status === "passed").map((r) => r.name),
    };
  };

  const cleanupTaskWorktree = async (taskId: string, branch: string, worktree: string): Promise<void> => {
    try {
      await worktreeRemove(repoRoot, worktree);
    } catch (err) {
      events.warn("task.worktree_cleanup_failed", `could not remove worktree for ${taskId}: ${errorMessage(err)}`, {
        taskId,
      });
    }
    try {
      rmSync(worktree, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    try {
      await branchDelete(repoRoot, branch);
    } catch {
      /* ignore */
    }
  };

  const failTask = async (
    t: TaskRuntime,
    branch: string,
    worktree: string,
    message: string,
  ): Promise<void> => {
    t.error = message;
    events.error("task.failed", `task ${t.spec.id} failed: ${truncateText(message, 500)}`, {
      taskId: t.spec.id,
      error: message,
    });
    io.update(t, "failed", { error: message });
    await cleanupTaskWorktree(t.spec.id, branch, worktree);
  };

  const mergeStage = async (
    t: TaskRuntime,
    branch: string,
    worktree: string,
    coderModelStr: string,
  ): Promise<void> => {
    const task = t.spec;
    const maxAttempts = 1 + config.maxRetriesPerTask;
    const integrationWt = ctx.integrationWorktree;
    let problem = "";
    events.info("task.merging", `task ${task.id}: entering merge queue`, { taskId: task.id });
    io.update(t, "merging");

    while (true) {
      if (signal.aborted) throw new AbortError();
      const preSha = await revParse(repoRoot, ctx.integrationBranch);
      if (!preSha) throw new Error(`Integration branch ${ctx.integrationBranch} is missing`);
      const mergeMsg = `swarm: merge ${task.id} - ${task.title}`;
      const mergeRes = await git(integrationWt, ["merge", "--no-ff", "-m", mergeMsg, branch], { signal });
      const integrationHead = preSha;

      if (mergeRes.code === 0) {
        const gateOutcome = await runGates(integrationWt);
        if (gateOutcome.ok) {
          const mergedSha = await headSha(integrationWt);
          let files: string[] = [];
          try {
            files = (await changedFiles(repoRoot, preSha, mergedSha)).map((f) => f.path);
          } catch {
            files = [];
          }
          io.update(t, "merged", { merge_commit: mergedSha, files_json: JSON.stringify(files), error: null });
          events.info(
            "task.merged",
            `task ${task.id} merged into ${ctx.integrationBranch} at ${mergedSha.slice(0, 8)} (${files.length} file(s))`,
            { taskId: task.id, commit: mergedSha, files },
          );
          await cleanupTaskWorktree(task.id, branch, worktree);
          return;
        }
        await resetHardClean(integrationWt, preSha);
        problem = `After merging task ${task.id} into the integration branch, gates failed (${gateOutcome.failedNames.join(", ")}):\n${gateOutcome.feedback}`;
        events.warn("merge.integration_gates_failed", `task ${task.id}: integration gates failed: ${gateOutcome.failedNames.join(", ")}`, {
          taskId: task.id,
          failed: gateOutcome.failedNames,
        });
      } else {
        const conflicts = await conflictedFiles(integrationWt);
        try {
          await mergeAbort(integrationWt);
        } catch {
          /* ignore */
        }
        try {
          await resetHardClean(integrationWt, preSha);
        } catch {
          /* ignore */
        }
        problem = `Merging task ${task.id} into the integration branch conflicted in: ${conflicts.join(", ") || "(unknown files)"}.\n${truncateText(commandOutput(mergeRes), 800)}`;
        events.warn("merge.conflict", `task ${task.id}: merge conflict (${conflicts.join(", ") || "unknown"})`, {
          taskId: task.id,
          conflicts,
        });
      }

      if (t.attempts >= maxAttempts) {
        await failTask(
          t,
          branch,
          worktree,
          `Task ${task.id} could not be integrated after ${maxAttempts} attempt(s). Last problem:\n${truncateText(problem, 2500)}`,
        );
        return;
      }

      const taskBaseBefore = await revParse(worktree, "HEAD");
      if (!taskBaseBefore) throw new Error(`Task branch ${branch} has no HEAD`);
      const syncRes = await git(
        worktree,
        ["merge", "--no-ff", "-m", `swarm(${task.id}): sync integration branch`, ctx.integrationBranch],
        { signal },
      );
      const conflicts = syncRes.code === 0 ? [] : await conflictedFiles(worktree);

      const attempt = io.attempt(t);
      const model = router.pick("resolver", { attempt });
      io.setModel(t, model);
      events.info(
        "merge.resolver_started",
        `task ${task.id}: resolver attempt ${attempt}/${maxAttempts} on ${modelRefToString(model)}` +
          (conflicts.length ? ` (conflicts: ${conflicts.join(", ")})` : ""),
        { taskId: task.id, conflicts },
      );
      const prompt = buildResolverPrompt({
        task,
        workspace: worktree,
        problem,
        conflictFiles: conflicts,
        attempt,
      });
      let result: ModelTurnResult;
      const startedAt = Date.now();
      try {
        result = await executeTurn(
          runner,
          {
            role: "resolver",
            agent: "build",
            model,
            directory: worktree,
            prompt,
            title: `swarm resolver ${task.id}`,
            permissions: buildPermissions("coder"),
          },
          { taskId: task.id },
        );
      } catch (err) {
        if (AsAbortError(err) || signal.aborted) throw new AbortError();
        result = makeFailedTurn("", { model, agent: "build", directory: worktree, role: "resolver" }, startedAt, errorMessage(err));
      }

      if (result.outcome !== "succeeded") {
        await resetHardClean(worktree, taskBaseBefore);
        problem = `Resolver turn failed (${failureText(result)}). Original problem:\n${problem}`;
        events.warn("merge.resolver_failed", `task ${task.id}: resolver turn failed: ${truncateText(failureText(result), 300)}`, {
          taskId: task.id,
        });
        continue;
      }

      let commitSha = taskBaseBefore;
      try {
        const commit = await commitAll(
          worktree,
          `swarm(${task.id}): resolve integration issues (attempt ${attempt})`,
        );
        commitSha = commit.sha;
      } catch (err) {
        await resetHardClean(worktree, taskBaseBefore);
        problem = `Resolver left unresolved conflicts or its changes could not be committed (${errorMessage(err)}). Original problem:\n${problem}`;
        events.warn("merge.resolver_commit_failed", `task ${task.id}: ${truncateText(errorMessage(err), 300)}`, {
          taskId: task.id,
        });
        continue;
      }

      // Resolver may not touch protected paths or weaken existing tests.
      const vsIntegration = await changedFiles(worktree, integrationHead, commitSha);
      const protectedViolations = vsIntegration.filter((f) => isProtectedPath(f.path));
      if (protectedViolations.length > 0) {
        await resetHardClean(worktree, taskBaseBefore);
        problem = `Resolver modified protected files (${protectedViolations.map((f) => f.path).join(", ")}). Original problem:\n${problem}`;
        continue;
      }
      if (config.gates.detectTestIntegrity && !config.gates.allowTestEdits) {
        const testChanges = vsIntegration.filter(
          (f) => isTestFile(f.path) && (f.status === "M" || f.status === "D" || f.status === "T"),
        );
        const deleted = testChanges.filter((f) => f.status === "D");
        let tamper: TestIntegrityResult | null = null;
        if (deleted.length > 0) {
          tamper = {
            ok: false,
            removedCases: 0,
            addedCases: 0,
            removedAssertions: 0,
            addedAssertions: 0,
            details: deleted.map((f) => `deleted test file ${f.path}`),
          };
        } else if (testChanges.length > 0) {
          const diff = await diffText(worktree, integrationHead, commitSha, testChanges.map((f) => f.path));
          const res = checkTestIntegrity(diff);
          if (!res.ok) tamper = res;
        }
        if (tamper) {
          await resetHardClean(worktree, taskBaseBefore);
          problem = `Resolver weakened or removed existing tests: ${tamper.details.join("; ")}. Original problem:\n${problem}`;
          events.warn("merge.resolver_test_tamper", `task ${task.id}: resolver weakened tests`, { taskId: task.id });
          continue;
        }
      }

      const taskGates = await runGates(worktree);
      if (!taskGates.ok) {
        problem = `Local gates still fail after resolver changes (${taskGates.failedNames.join(", ")}):\n${taskGates.feedback}`;
        events.warn("merge.resolver_gates_failed", `task ${task.id}: gates still failing after resolver attempt ${attempt}`, {
          taskId: task.id,
          failed: taskGates.failedNames,
        });
        continue;
      }
      events.info("merge.resolver_succeeded", `task ${task.id}: resolver completed attempt ${attempt} (coder was ${coderModelStr}), retrying integration merge`, {
        taskId: task.id,
        attempt,
      });
    }
  };

  const runPipeline = async (t: TaskRuntime): Promise<void> => {
    const task = t.spec;
    const branch = taskBranchName(task.id);
    const worktree = taskWorktreePath(task.id);
    const maxAttempts = 1 + config.maxRetriesPerTask;
    const baseSha = await revParse(repoRoot, ctx.integrationBranch);
    if (!baseSha) throw new Error(`Integration branch ${ctx.integrationBranch} is missing`);
    io.update(t, "running", { branch, worktree, base_sha: baseSha, error: null, attempts: 0 });
    await worktreeAdd(repoRoot, worktree, branch, baseSha);
    io.update(t, "running");

    const feedback: string[] = [];
    let coderModelStr = "";
    try {
      while (true) {
        if (signal.aborted) throw new AbortError();
        if (t.attempts >= maxAttempts) {
          const last = feedback[feedback.length - 1] ?? "no details recorded";
          await failTask(
            t,
            branch,
            worktree,
            `Task ${task.id} exhausted its retry budget (${maxAttempts} attempt(s)). Last problem:\n${truncateText(last, 2500)}`,
          );
          return;
        }
        const attempt = io.attempt(t);
        const model = router.pick(task.role, { attempt });
        coderModelStr = modelRefToString(model);
        io.setModel(t, model);
        events.info(
          "task.attempt",
          `task ${task.id}: ${task.role} attempt ${attempt}/${maxAttempts} on ${coderModelStr}`,
          { taskId: task.id, attempt, model: coderModelStr, role: task.role },
        );
        const prompt = buildCoderPrompt({ task, repoRoot, workspace: worktree, attempt, feedback });
        const startedAt = Date.now();
        let result: ModelTurnResult;
        try {
          result = await executeTurn(
            runner,
            {
              role: task.role,
              agent: "build",
              model,
              directory: worktree,
              prompt,
              title: `swarm ${task.id} attempt ${attempt}`,
              permissions: buildPermissions("coder"),
            },
            { taskId: task.id },
          );
        } catch (err) {
          if (AsAbortError(err) || signal.aborted) throw new AbortError();
          feedback.push(`Model turn failed to run: ${errorMessage(err)}`);
          continue;
        }
        if (result.outcome !== "succeeded") {
          feedback.push(`Previous attempt's model turn did not succeed: ${failureText(result)}`);
          events.warn("task.turn_failed", `task ${task.id} attempt ${attempt}: ${truncateText(failureText(result), 300)}`, {
            taskId: task.id,
            attempt,
          });
          continue;
        }

        // Stage everything and enforce the ownership contract before committing.
        const staged = await stageAll(worktree);
        if (staged.code !== 0) {
          feedback.push(`git add -A failed: ${truncateText(commandOutput(staged), 800)}`);
          continue;
        }
        const files = await stagedChangedFiles(worktree, baseSha);
        if (files.length === 0) {
          feedback.push(
            "No file changes were produced. Implement the task by creating or editing the files allowed by the touches contract.",
          );
          events.warn("task.no_changes", `task ${task.id} attempt ${attempt}: no file changes`, { taskId: task.id });
          continue;
        }
        const scope = checkScope(files, task.touches);
        if (!scope.ok) {
          await resetHardClean(worktree, baseSha);
          const parts: string[] = [];
          if (scope.outOfScope.length > 0) {
            parts.push(
              `Out-of-scope files changed: ${scope.outOfScope.join(", ")}. Allowed patterns: ${task.touches.join(", ")}.`,
            );
          }
          if (scope.protectedViolations.length > 0) {
            parts.push(`Protected files changed: ${scope.protectedViolations.join(", ")}.`);
          }
          feedback.push(
            `${parts.join("\n")}\nThe worktree was reset to the task base. Re-implement the task touching ONLY allowed files.`,
          );
          events.warn(
            "task.scope_violation",
            `task ${task.id} attempt ${attempt}: scope violation (${[...scope.outOfScope, ...scope.protectedViolations].join(", ")})`,
            { taskId: task.id, attempt, outOfScope: scope.outOfScope, protected: scope.protectedViolations },
          );
          continue;
        }
        if (config.gates.detectTestIntegrity && !config.gates.allowTestEdits) {
          const testFiles = files.filter((f) => isTestFile(f.path));
          const deleted = testFiles.filter((f) => f.status === "D");
          const modified = testFiles.filter((f) => f.status === "M" || f.status === "T");
          let tamper: TestIntegrityResult | null = null;
          if (deleted.length > 0) {
            tamper = {
              ok: false,
              removedCases: 0,
              addedCases: 0,
              removedAssertions: 0,
              addedAssertions: 0,
              details: deleted.map((f) => `deleted test file ${f.path}`),
            };
          } else if (modified.length > 0) {
            const diff = await stagedDiff(worktree, baseSha, modified.map((f) => f.path));
            const res = checkTestIntegrity(diff);
            if (!res.ok) tamper = res;
          }
          if (tamper) {
            await resetHardClean(worktree, baseSha);
            feedback.push(
              `Test integrity check failed: existing tests were weakened or removed.\n${tamper.details.join("\n")}\nRestore the tests and make the implementation pass them. The worktree was reset to the task base.`,
            );
            events.warn("task.test_tamper", `task ${task.id} attempt ${attempt}: test integrity violation`, {
              taskId: task.id,
              attempt,
              details: tamper.details,
            });
            continue;
          }
        }

        let commitSha: string;
        try {
          const commit = await commitAll(worktree, `swarm(${task.id}): ${task.title} (attempt ${attempt})`);
          if (!commit.committed) {
            feedback.push(
              "No file changes were produced. Implement the task by creating or editing the files allowed by the touches contract.",
            );
            events.warn("task.no_changes", `task ${task.id} attempt ${attempt}: no file changes`, { taskId: task.id });
            continue;
          }
          commitSha = commit.sha;
        } catch (err) {
          feedback.push(`Could not commit the changes: ${truncateText(errorMessage(err), 1000)}`);
          continue;
        }
        io.update(t, "running", { files_json: JSON.stringify(files.map((f) => f.path)) });

        const gateOutcome = await runGates(worktree);
        if (!gateOutcome.ok) {
          feedback.push(
            `Repository gates failed (${gateOutcome.failedNames.join(", ")}):\n${gateOutcome.feedback}\nFix the failures without weakening tests.`,
          );
          events.warn(
            "task.gates_failed",
            `task ${task.id} attempt ${attempt}: gates failed (${gateOutcome.failedNames.join(", ")})`,
            { taskId: task.id, attempt, failed: gateOutcome.failedNames },
          );
          continue;
        }
        events.info(
          "task.gates_passed",
          `task ${task.id} attempt ${attempt}: local gates passed (${gateOutcome.passedNames.join(", ") || "no gates detected"})`,
          { taskId: task.id, attempt },
        );

        if (config.review.enabled) {
          const reviewerModel = pickReviewerModel(router, coderModelStr, attempt);
          const reviewerStr = modelRefToString(reviewerModel);
          const changed = await changedFiles(worktree, baseSha, commitSha);
          const fullDiff = await diffText(worktree, baseSha, commitSha);
          const truncated = fullDiff.length > config.review.maxDiffChars;
          const reviewPrompt = buildReviewPrompt({
            task,
            diff: truncated
              ? truncateText(fullDiff, config.review.maxDiffChars, "\n...[diff truncated]")
              : fullDiff,
            files: changed,
            coderModel: coderModelStr,
            truncated,
          });
          const reviewStarted = Date.now();
          let reviewRes: ModelTurnResult;
          try {
            reviewRes = await executeTurn(
              runner,
              {
                role: "reviewer",
                agent: "plan",
                model: reviewerModel,
                directory: worktree,
                prompt: reviewPrompt,
                title: `swarm review ${task.id}`,
                permissions: buildPermissions("reviewer"),
              },
              { taskId: task.id },
            );
          } catch (err) {
            if (AsAbortError(err) || signal.aborted) throw new AbortError();
            reviewRes = makeFailedTurn("", { model: reviewerModel, agent: "plan", directory: worktree, role: "reviewer" }, reviewStarted, errorMessage(err));
          }
          const reviewText = reviewRes.texts.join("\n");
          const verdict = reviewRes.outcome === "succeeded" ? parseReviewVerdict(reviewText) : null;
          if (!verdict) {
            const reason =
              reviewRes.outcome !== "succeeded"
                ? `Reviewer turn failed: ${failureText(reviewRes)}`
                : `Reviewer returned no valid verdict. Raw review:\n${truncateText(reviewText, 1500)}`;
            if (config.review.required) {
              feedback.push(`${reason}\nRetry the implementation and make sure the change is reviewable.`);
              events.warn("task.review_failed", `task ${task.id} attempt ${attempt}: ${truncateText(reason, 300)}`, {
                taskId: task.id,
                attempt,
              });
              continue;
            }
            ctx.warnings.push(`Task ${task.id}: optional review unavailable (${truncateText(reason, 200)})`);
            events.warn("task.review_skipped", `task ${task.id}: optional review unavailable, continuing`, {
              taskId: task.id,
            });
          } else if (verdict.verdict === "reject") {
            const issues = verdict.issues.length > 0 ? verdict.issues : [verdict.summary || "review rejected the change"];
            feedback.push(
              `Independent review rejected the change (reviewer ${reviewerStr}): ${verdict.summary}\n${issues
                .map((i) => `- ${i}`)
                .join("\n")}\nAddress every issue without weakening existing tests.`,
            );
            store.updateTask(runId, task.id, {
              review_json: JSON.stringify({ ...verdict, reviewer: reviewerStr, attempt }),
              updated_at: Date.now(),
            });
            events.warn(
              "task.review_rejected",
              `task ${task.id} attempt ${attempt}: review rejected by ${reviewerStr} (${issues.length} issue(s))`,
              { taskId: task.id, attempt, issues },
            );
            continue;
          } else {
            store.updateTask(runId, task.id, {
              review_json: JSON.stringify({ ...verdict, reviewer: reviewerStr, attempt }),
              updated_at: Date.now(),
            });
            events.info("task.review_approved", `task ${task.id}: review approved by ${reviewerStr}`, {
              taskId: task.id,
              reviewer: reviewerStr,
            });
          }
        }

        io.update(t, "ready_to_merge", { files_json: JSON.stringify(files.map((f) => f.path)) });
        await enqueueSerial(ctx.mergeQueue, () => mergeStage(t, branch, worktree, coderModelStr));
        return;
      }
    } catch (err) {
      if (AsAbortError(err) || signal.aborted) throw new AbortError();
      await failTask(t, branch, worktree, errorMessage(err));
    }
  };

  const overlapsActive = (candidate: TaskRuntime, active: TaskRuntime[]): boolean => {
    for (const other of active) {
      if (touchesOverlap(candidate.spec.touches, other.spec.touches)) return true;
    }
    return false;
  };

  const running = new Map<string, Promise<void>>();
  const startTask = (t: TaskRuntime): void => {
    // Mark running synchronously so the scheduler never mistakes a freshly
    // launched task (still in its first await) for an idle pipeline.
    io.update(t, "running", { error: null });
    events.info("task.started", `task ${t.spec.id} started: ${t.spec.title}`, { taskId: t.spec.id });
    const p = (async () => {
      try {
        await runPipeline(t);
      } catch (err) {
        const interrupted = AsAbortError(err) || signal.aborted;
        const message = interrupted ? "interrupted" : errorMessage(err);
        const branch = taskBranchName(t.spec.id);
        const worktree = taskWorktreePath(t.spec.id);
        if (!interrupted) {
          await failTask(t, branch, worktree, message);
        } else {
          t.error = message;
          io.update(t, "failed", { error: message });
          try {
            await worktreeRemove(repoRoot, worktree);
            rmSync(worktree, { recursive: true, force: true });
            await branchDelete(repoRoot, branch);
          } catch {
            /* ignore */
          }
        }
      } finally {
        running.delete(t.spec.id);
        wake();
      }
    })();
    running.set(t.spec.id, p);
  };

  let aborted = false;
  try {
    while (true) {
      if (signal.aborted) {
        aborted = true;
        break;
      }
      const all = [...runtimes.values()];
      // Propagate failures to dependents.
      for (const t of all) {
        if (t.status !== "pending") continue;
        const badDep = t.spec.dependsOn.find((d) => {
          const dep = runtimes.get(d);
          return dep?.status === "failed" || dep?.status === "blocked";
        });
        if (badDep) {
          t.error = `dependency ${badDep} did not complete`;
          events.warn("task.blocked", `task ${t.spec.id} blocked: dependency ${badDep} failed`, {
            taskId: t.spec.id,
            dependency: badDep,
          });
          io.update(t, "blocked", { error: t.error });
        }
      }
      const active = all.filter(
        (t) => t.status === "running" || t.status === "ready_to_merge" || t.status === "merging",
      );
      let capacity = config.maxParallelTasks - active.length;
      const ready = all.filter(
        (t) =>
          t.status === "pending" && t.spec.dependsOn.every((d) => runtimes.get(d)?.status === "merged"),
      );
      for (const t of ready) {
        if (capacity <= 0) break;
        if (overlapsActive(t, active)) continue;
        startTask(t);
        active.push(t);
        capacity -= 1;
      }
      if (all.every((t) => t.status === "merged")) break;
      const anyActive = all.some(
        (t) => t.status === "running" || t.status === "ready_to_merge" || t.status === "merging",
      );
      if (!anyActive) {
        for (const t of all) {
          if (t.status === "pending") {
            const msg = "dependencies did not complete";
            t.error = msg;
            events.warn("task.blocked", `task ${t.spec.id} blocked: ${msg}`, { taskId: t.spec.id });
            io.update(t, "blocked", { error: msg });
          }
        }
        break;
      }
      await waitChange(400);
    }
  } finally {
    if (aborted) {
      await Promise.race([Promise.allSettled([...running.values()]), sleep(15_000).catch(() => undefined)]);
      for (const t of runtimes.values()) {
        if (!["merged", "failed", "blocked"].includes(t.status)) {
          t.error = "interrupted";
          io.update(t, "failed", { error: "interrupted" });
        }
      }
    }
  }
}

export async function runSwarm(options: RunSwarmOptions): Promise<RunSummary> {
  const startedAt = Date.now();
  const repoRoot = await findRepoRoot(options.repoDir);
  const initialConfig = options.config;
  const privacy = applyPrivacyPolicy(initialConfig);
  if (privacy.errors.length > 0) {
    throw new Error(`Privacy policy rejected the configuration: ${privacy.errors.join("; ")}`);
  }
  const config = privacy.config;
  const baseBranch = config.baseBranch && config.baseBranch.trim() ? config.baseBranch.trim() : await currentBranch(repoRoot);
  const baseSha = await revParse(repoRoot, baseBranch);
  if (!baseSha) throw new Error(`Base branch "${baseBranch}" does not exist in ${repoRoot}`);
  if (options.requireClean !== false && !(await isCleanTracked(repoRoot))) {
    throw new Error(
      "Working tree has uncommitted changes to tracked files. Commit or stash them before starting a swarm run.",
    );
  }

  const runId = options.runId ?? generateRunId();
  const swarmDir = join(repoRoot, ".swarm");
  const runDir = join(swarmDir, "runs", runId);
  ensureDir(runDir);
  const events = new EventLog(join(runDir, "events.jsonl"), runId, options.human ?? undefined);
  const warnings: string[] = [...privacy.warnings];
  for (const w of privacy.warnings) events.warn("privacy.dropped_model", w);
  const quotaEvents: RunSummary["quotaEvents"] = [];
  events.onEvent((ev) => {
    if (ev.type !== "quota.hit") return;
    const laneId = typeof ev.laneId === "string" ? ev.laneId : "?";
    const kind = (typeof ev.kind === "string" ? ev.kind : "free-limit") as QuotaKind;
    const text = typeof ev.text === "string" ? ev.text : "";
    quotaEvents.push({ laneId, kind, at: Date.parse(ev.ts) || Date.now(), text });
  });

  await ensureExclude(repoRoot, [".swarm/", "node_modules/"]);
  const releaseRunLock = acquireRunLock(swarmDir, runId);
  const store = new StateStore(join(swarmDir, "state.db"));
  const now = Date.now();
  try {
    store.createRun({
      id: runId,
      goal: options.goal,
      status: "running",
      base_branch: baseBranch,
      integration_branch: `swarm/${runId}`,
      created_at: now,
      updated_at: now,
      finished_at: null,
      pid: process.pid,
      config_json: JSON.stringify(config),
      summary_json: null,
      report_path: null,
      error: null,
    });
  } catch (err) {
    store.close();
    releaseRunLock();
    throw new Error(`Could not create run ${runId}: ${errorMessage(err)}`);
  }

  const abort = new AbortController();
  const signal = options.signal ?? abort.signal;
  const onAbortSignal = () => abort.abort();
  if (options.signal) {
    if (options.signal.aborted) abort.abort();
    else options.signal.addEventListener("abort", onAbortSignal, { once: true });
  }

  const integrationBranch = `swarm/${runId}`;
  const worktreeRoot = isAbsolute(config.worktreeDir) ? config.worktreeDir : resolve(repoRoot, config.worktreeDir);
  const runWorktreeRoot = join(worktreeRoot, runId);
  const integrationWorktree = join(runWorktreeRoot, "integration");
  const router = new ModelRouter(config);
  let lanes: LaneBackend[] = [];
  let rotation: RotationOwnership | null = null;
  let integrationBranchCreated = false;
  let failure: string | null = null;
  let interrupted = false;
  let planned = false;
  let dryPlan = Boolean(options.dryPlan);
  let mergedToBase = false;
  let mergedBaseSha: string | null = null;
  let autopilotNote: string | null = null;
  let finalGates: GateResult[] = [];
  let tasks: TaskSpec[] = [];

  const laneLog = (type: string, data: Record<string, unknown> = {}) => {
    const level = data.level === "warn" ? "warn" : data.level === "error" ? "error" : "info";
    events.log(type, data, level);
  };

  const cleanupWorktrees = async (): Promise<void> => {
    if (!integrationBranchCreated) return;
    try {
      await worktreeRemove(repoRoot, integrationWorktree);
    } catch {
      /* ignore */
    }
    try {
      rmSync(runWorktreeRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    try {
      await git(repoRoot, ["worktree", "prune"]);
    } catch {
      /* ignore */
    }
  };

  try {
    await git(repoRoot, ["worktree", "prune"]);
    rotation = await lockRotationOwner({ config: config.rotation, repoRoot, runId, events });
    const factory: LaneFactory = options.laneFactory ?? createRealLanes;
    const created = await factory({ config, runId, runDir, repoRoot, onLog: laneLog });
    lanes = created.lanes;
    for (const err of created.errors) {
      const msg = `lane ${err.laneId} failed to start: ${err.error}`;
      warnings.push(msg);
      events.warn("lane.failed", msg, { laneId: err.laneId, error: err.error });
    }
    if (lanes.length === 0) {
      throw new Error(
        `No OpenCode lanes could be started${created.errors.length ? `: ${created.errors.map((e) => `${e.laneId}: ${e.error}`).join("; ")}` : ""}`,
      );
    }
    const pool = new LanePool(lanes);
    const runner: TurnRunnerContext = {
      pool,
      router,
      config,
      events,
      repoRoot,
      signal,
      recordTurn: (rec: TurnRecord) => store.insertTurn(runId, rec),
    };

    events.info("run.started", `swarm run ${runId} started: ${truncateText(options.goal, 200)}`, {
      goal: options.goal,
      baseBranch,
      baseSha,
      lanes: lanes.map((l) => l.id),
      privacy: config.privacy,
    });

    if (options.tasksFile) {
      const file = isAbsolute(options.tasksFile) ? options.tasksFile : resolve(repoRoot, options.tasksFile);
      tasks = loadTasksFile(file, config.planner.maxTasks);
      events.info("planner.loaded", `loaded ${tasks.length} task(s) from ${file}`, { tasksFile: file });
    } else {
      const plan = await planTasks({ runner, config, repoRoot, baseBranch, goal: options.goal, events });
      tasks = plan.tasks;
    }
    writeJsonFile(join(runDir, "tasks.json"), { tasks });
    store.insertTasks(runId, tasks);
    planned = true;

    if (dryPlan) {
      events.info("planner.dry_run", `dry plan produced ${tasks.length} task(s); not executing`, {
        tasks: tasks.map((t) => ({ id: t.id, title: t.title, dependsOn: t.dependsOn, touches: t.touches })),
      });
    } else {
      await worktreeAdd(repoRoot, integrationWorktree, integrationBranch, baseSha);
      integrationBranchCreated = true;
      events.info("integration.created", `integration branch ${integrationBranch} created at ${baseSha.slice(0, 8)}`, {
        integrationBranch,
        baseSha,
      });
      const execCtx: ExecContext = {
        config,
        store,
        runId,
        events,
        repoRoot,
        signal,
        router,
        runner,
        pool,
        integrationBranch,
        integrationWorktree,
        runWorktreeRoot,
        taskWorktreesDir: runWorktreeRoot,
        warnings,
        mergeQueue: { chain: Promise.resolve() },
      };
      try {
        await executeTasks(execCtx);
      } catch (err) {
        if (AsAbortError(err) || signal.aborted) interrupted = true;
        else failure = errorMessage(err);
      }
      if (signal.aborted) interrupted = true;

      const rowsAfter = store.listTasks(runId);
      const failedTasks = rowsAfter.filter((r) => r.status === "failed" || r.status === "blocked");
      const mergedTasks = rowsAfter.filter((r) => r.status === "merged");
      if (!interrupted && !failure && failedTasks.length > 0) {
        failure = `${failedTasks.length} task(s) failed or were blocked: ${failedTasks
          .map((r) => `${r.id} (${r.status})`)
          .join(", ")}`;
      }

      if (!signal.aborted && mergedTasks.length > 0) {
        // Run the full gate suite once more on the final integration head.
        const finalResults: GateResult[] = [];
        try {
          const finalOutcome = await (async () => {
            const gateOutcomeResults: GateResult[] = [];
            if (config.gates.autoInstall) {
              const install = await ensureDependencies(integrationWorktree, {
                timeoutMs: config.gates.timeoutMs,
                env: config.gates.env,
                log: (line) => events.info("gates.install", line, { directory: integrationWorktree }),
              });
              if (install) {
                gateOutcomeResults.push(install.result);
                if (install.result.status === "failed") return { results: gateOutcomeResults, ok: false as const };
              }
            }
            const cmds = resolveGateCommands(config.gates, integrationWorktree);
            const res = await runGateCommands(cmds, integrationWorktree, {
              timeoutMs: config.gates.timeoutMs,
              env: config.gates.env,
            });
            gateOutcomeResults.push(...res);
            return { results: gateOutcomeResults, ok: res.every((r) => r.status !== "failed") };
          })();
          finalResults.push(...finalOutcome.results);
          if (!finalOutcome.ok) {
            const failedNames = finalResults.filter((r) => r.status === "failed").map((r) => r.name);
            if (!failure) failure = `Final integration gates failed: ${failedNames.join(", ")}`;
            events.error("integration.gates_failed", `final integration gates failed: ${failedNames.join(", ")}`, {
              failed: failedNames,
            });
          } else {
            events.info(
              "integration.gates_passed",
              `final integration gates passed (${finalResults.filter((r) => r.status === "passed").length} gate(s))`,
              {},
            );
          }
        } catch (err) {
          if (!failure) failure = `Final integration gates could not run: ${errorMessage(err)}`;
          events.error("integration.gates_error", `final integration gates error: ${errorMessage(err)}`, {
            error: errorMessage(err),
          });
        }
        finalGates = finalResults;

        const allMerged = mergedTasks.length === rowsAfter.length && rowsAfter.length > 0;
        if (!failure && !interrupted && allMerged) {
          if (!config.autopilot) {
            autopilotNote = `Autopilot disabled: ${integrationBranch} left for manual merge.`;
          } else if ((await currentBranch(repoRoot)) !== baseBranch) {
            autopilotNote = `Autopilot skipped: repository is on "${
              await currentBranch(repoRoot)
            }", not base branch "${baseBranch}". Merge ${integrationBranch} manually.`;
            warnings.push(autopilotNote);
            events.warn("autopilot.skipped", autopilotNote, {});
          } else if (!(await isCleanTracked(repoRoot))) {
            autopilotNote = "Autopilot skipped: working tree has uncommitted changes to tracked files.";
            warnings.push(autopilotNote);
            events.warn("autopilot.skipped", autopilotNote, {});
          } else {
            const ff = await mergeFastForward(repoRoot, integrationBranch);
            if (ff.code === 0) {
              mergedToBase = true;
              mergedBaseSha = await revParse(repoRoot, "HEAD");
              events.info(
                "autopilot.merged",
                `autopilot: fast-forwarded ${baseBranch} to ${integrationBranch} (${(mergedBaseSha ?? "").slice(0, 8)})`,
                { baseBranch, integrationBranch, sha: mergedBaseSha },
              );
            } else {
              autopilotNote = `Autopilot could not fast-forward "${baseBranch}" to "${integrationBranch}": ${truncateText(
                commandOutput(ff),
                500,
              )}`;
              warnings.push(autopilotNote);
              events.warn("autopilot.failed", autopilotNote, {});
            }
          }
        }
      }
    }
  } catch (err) {
    if (AsAbortError(err) || signal.aborted) {
      interrupted = true;
    } else {
      failure = errorMessage(err);
      events.error("run.error", `run failed: ${truncateText(failure, 500)}`, { error: failure });
    }
  }

  // Ensure we did not leave a "running" row if executeTasks threw before updating.
  const finalRows = planned ? store.listTasks(runId) : [];
  const integrationSha = integrationBranchCreated
    ? await revParse(repoRoot, integrationBranch).catch(() => null)
    : null;
  const turnRows = store.listTurns(runId);
  const turns: RunSummary["turns"] = turnRows.map((row) => {
    let tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
    try {
      tokens = JSON.parse(row.tokens_json) as typeof tokens;
    } catch {
      /* keep zeros */
    }
    return {
      role: row.role,
      laneId: row.lane_id,
      model: row.model,
      requests: row.requests,
      tokens,
      status: row.status,
      durationMs: row.duration_ms,
    };
  });
  const requestsByModel: Record<string, number> = {};
  let requestsTotal = 0;
  for (const turn of turns) {
    requestsByModel[turn.model] = (requestsByModel[turn.model] ?? 0) + turn.requests;
    requestsTotal += turn.requests;
  }

  let status: RunStatus;
  if (dryPlan && planned && !failure && !interrupted) status = "planned";
  else if (interrupted) status = "interrupted";
  else if (failure) status = "failed";
  else status = "succeeded";

  const tasksMerged = finalRows.filter((r) => r.status === "merged").length;
  const tasksFailed = finalRows.filter((r) => r.status === "failed" || r.status === "blocked").length;
  const finishedAt = Date.now();
  const reportPath = join(runDir, "report.md");
  const summary: RunSummary = {
    runId,
    goal: options.goal,
    status,
    baseBranch,
    baseSha,
    integrationBranch,
    integrationSha,
    mergedToBase,
    mergedBaseSha,
    autopilotNote,
    tasksTotal: finalRows.length,
    tasksMerged,
    tasksFailed,
    turns,
    requestsByModel,
    requestsTotal,
    quotaEvents,
    finalGates,
    warnings,
    startedAt,
    finishedAt,
    durationMs: finishedAt - startedAt,
    reportPath,
    error: failure ?? (interrupted ? "interrupted" : undefined),
  };

  try {
    writeFileSync(reportPath, generateMarkdownReport(summary, finalRows));
  } catch (err) {
    events.warn("report.write_failed", `failed to write report: ${errorMessage(err)}`, { error: errorMessage(err) });
  }
  writeJsonFile(join(runDir, "summary.json"), summary);

  // Stop lanes and clean up worktrees before writing the final DB state.
  try {
    await Promise.allSettled(lanes.map((l) => l.stop()));
  } catch {
    /* ignore */
  }
  await cleanupWorktrees();
  try {
    await rotation?.release();
  } catch {
    /* ignore */
  }
  try {
    store.updateRun(runId, {
      status,
      updated_at: finishedAt,
      finished_at: finishedAt,
      summary_json: JSON.stringify(summary),
      report_path: reportPath,
      error: failure ?? null,
    });
  } catch (err) {
    events.warn("state.update_failed", `failed to persist final state: ${errorMessage(err)}`, {
      error: errorMessage(err),
    });
  }
  try {
    store.close();
  } catch {
    /* ignore */
  }
  releaseRunLock();
  options.signal?.removeEventListener("abort", onAbortSignal);

  const statusEvent =
    status === "succeeded"
      ? `run ${runId} succeeded: ${tasksMerged}/${finalRows.length} task(s) merged, ${requestsTotal} model request(s)`
      : status === "planned"
        ? `run ${runId} planned ${finalRows.length} task(s) (dry run)`
        : `run ${runId} ${status}: ${failure ?? (interrupted ? "interrupted" : "see report")}`;
  const finishLog = new EventLog(join(runDir, "events.jsonl"), runId, options.human ?? undefined);
  if (status === "succeeded" || status === "planned") finishLog.info("run.finished", statusEvent, { status });
  else finishLog.error("run.finished", statusEvent, { status, error: failure });
  return summary;
}

/** List tracked files helper re-exported for CLI/doctor convenience. */
export async function trackedFiles(repoRoot: string, limit = 200): Promise<string[]> {
  return gitListFiles(repoRoot, limit);
}

/** Read a run's stored task rows (used by CLI/status). */
export function taskRowsForRun(store: StateStore, runId: string): TaskRow[] {
  return store.listTasks(runId);
}
