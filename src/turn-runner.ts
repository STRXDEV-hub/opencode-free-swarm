import type { EventLog } from "./events.ts";
import type { LanePool } from "./lane-pool.ts";
import { ModelRouter, modelRefToString } from "./models.ts";
import { classifyStructuredError } from "./quota.ts";
import { runRotationHook } from "./rotation.ts";
import type {
  ModelRef,
  ModelTurnResult,
  SwarmConfig,
  TokenUsage,
  TurnRequest,
} from "./types.ts";
import {
  AbortError,
  AsAbortError,
  LaneUnavailableError,
  QuotaExhaustedError,
  errorMessage,
  formatDuration,
  sleep,
} from "./util.ts";

export interface TurnRecord {
  taskId?: string;
  role: string;
  laneId: string;
  model: string;
  agent: string;
  status: string;
  requests: number;
  tokens: TokenUsage;
  durationMs: number;
  error?: string;
  startedAt: number;
}

export interface TurnRunnerContext {
  pool: LanePool;
  router: ModelRouter;
  config: SwarmConfig;
  events: EventLog;
  repoRoot: string;
  signal: AbortSignal;
  recordTurn: (rec: TurnRecord) => void;
}

export type TurnInput = Omit<TurnRequest, "timeoutMs"> & { timeoutMs?: number };

function zeroUsage(): TokenUsage {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

function failedTurnResult(
  laneId: string,
  req: TurnInput,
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
    tokens: zeroUsage(),
    error: { type: "TransportError", message },
    quota: false,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Execute one model turn on a lane from the pool, with quota handling:
 *  - quota/rate-limit errors park the lane and rotate to another lane;
 *  - an optional rotation hook can restore the lane's egress;
 *  - if every lane is parked beyond rotation.maxQuotaWaitMs, throws QuotaExhaustedError;
 *  - if all lanes are busy, waits for a free lane.
 */
export async function executeTurn(
  ctx: TurnRunnerContext,
  input: TurnInput,
  meta: { taskId?: string } = {},
): Promise<ModelTurnResult> {
  const tried = new Set<string>();
  let rotations = 0;

  while (true) {
    if (ctx.signal.aborted) throw new AbortError();

    // A lane whose park expired becomes eligible again.
    for (const id of [...tried]) {
      if (ctx.pool.parkedInfo(id) === null) tried.delete(id);
    }

    const lease = ctx.pool.tryAcquire(tried);
    if (!lease) {
      const lanes = ctx.pool.lanes;
      if (lanes.length === 0) throw new LaneUnavailableError("No lanes are available");
      const anyBusy = ctx.pool.busyCount() > 0;
      const anyFreeUntried = lanes.some(
        (l) => !ctx.pool.isBusy(l.id) && !ctx.pool.parkedInfo(l.id) && !tried.has(l.id),
      );
      if (!anyBusy && !anyFreeUntried) {
        const now = Date.now();
        const next = ctx.pool.nextUnparkAt();
        const waitMs = next !== null ? Math.max(0, next - now) : 0;
        if (waitMs > ctx.config.rotation.maxQuotaWaitMs) {
          const states = lanes.map((l) => {
            const p = ctx.pool.parkedInfo(l.id);
            return { laneId: l.id, parkedUntil: p?.until ?? now, reason: p?.reason ?? "unavailable" };
          });
          throw new QuotaExhaustedError(
            `All lanes are parked at the free-usage wall (next availability in ${Math.ceil(
              waitMs / 1000,
            )}s, max wait ${Math.ceil(ctx.config.rotation.maxQuotaWaitMs / 1000)}s).`,
            states,
          );
        }
      }
      await sleep(150, ctx.signal);
      continue;
    }

    const lane = lease.lane;
    const startedAt = Date.now();
    const req: TurnRequest = {
      ...input,
      timeoutMs: input.timeoutMs ?? ctx.config.lanes.turnTimeoutMs,
      signal: ctx.signal,
    };
    const modelStr = modelRefToString(req.model);

    try {
      let result: ModelTurnResult;
      try {
        result = await lane.runTurn(req);
      } catch (err) {
        if (AsAbortError(err) || ctx.signal.aborted) throw new AbortError();
        result = failedTurnResult(lane.id, req, startedAt, errorMessage(err));
      }

      const logEvents = lane.drainQuotaEvents();
      const quotaFailure = result.quota || (result.outcome !== "succeeded" && logEvents.length > 0);

      if (quotaFailure) {
        const classification = result.quota ? classifyStructuredError(result.error) : null;
        const kind = classification?.kind ?? logEvents[0]?.kind ?? "free-limit";
        const quotaText = result.error?.message ?? logEvents[0]?.text ?? "quota limit";
        const finalResult: ModelTurnResult = { ...result, quota: true };

        ctx.recordTurn({
          taskId: meta.taskId,
          role: req.role,
          laneId: lane.id,
          model: modelStr,
          agent: req.agent,
          status: "quota",
          requests: finalResult.requests,
          tokens: finalResult.tokens,
          durationMs: finalResult.durationMs,
          error: quotaText.slice(0, 1000),
          startedAt,
        });
        ctx.events.warn(
          "quota.hit",
          `lane ${lane.id}: ${kind} on ${modelStr}${meta.taskId ? ` (${meta.taskId})` : ""}`,
          {
            laneId: lane.id,
            model: modelStr,
            role: req.role,
            taskId: meta.taskId,
            kind,
            text: quotaText.slice(0, 500),
            logEvents: logEvents.map((e) => ({ kind: e.kind, text: e.text })),
          },
        );

        // Park first so no other turn grabs the lane while a rotation hook runs.
        ctx.pool.park(lane.id, Date.now() + ctx.config.rotation.quotaParkMs, `quota: ${quotaText.slice(0, 160)}`);
        tried.add(lane.id);
        lease.release();

        if (ctx.config.rotation.command && rotations < ctx.config.rotation.maxRotationsPerTurn) {
          rotations++;
          const hook = await runRotationHook({
            config: ctx.config.rotation,
            lane,
            reason: `${kind}: ${quotaText.slice(0, 300)}`,
            repoRoot: ctx.repoRoot,
            events: ctx.events,
          });
          if (hook.ok) {
            ctx.pool.park(lane.id, Date.now() + ctx.config.rotation.cooldownMs, "quota: rotated");
            tried.delete(lane.id);
          }
        }
        continue;
      }

      if (logEvents.length > 0) {
        for (const qe of logEvents) {
          ctx.events.warn("quota.event", `lane ${lane.id}: ${qe.kind} observed in OpenCode log`, {
            laneId: lane.id,
            kind: qe.kind,
            text: qe.text,
          });
        }
        ctx.pool.park(lane.id, Date.now() + ctx.config.rotation.cooldownMs, "log quota warning");
      }

      ctx.recordTurn({
        taskId: meta.taskId,
        role: req.role,
        laneId: lane.id,
        model: modelStr,
        agent: req.agent,
        status: result.outcome,
        requests: result.requests,
        tokens: result.tokens,
        durationMs: result.durationMs,
        error: result.error?.message?.slice(0, 1000),
        startedAt,
      });
      ctx.events.info(
        "turn.complete",
        `turn ${req.role}${meta.taskId ? ` ${meta.taskId}` : ""} on ${lane.id}: ${result.outcome} (${result.requests} req, ${formatDuration(result.durationMs)})`,
        {
          taskId: meta.taskId,
          role: req.role,
          laneId: lane.id,
          model: modelStr,
          agent: req.agent,
          outcome: result.outcome,
          requests: result.requests,
          tokens: result.tokens,
          durationMs: result.durationMs,
          error: result.error?.message,
        },
      );
      return result;
    } finally {
      lease.release();
    }
  }
}
