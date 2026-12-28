import type { ModelRef, ModelTurnResult, StructuredError, TokenUsage } from "./types.ts";
import { classifyStructuredError } from "./quota.ts";

export class OpenCodeApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: string,
    public readonly path: string,
  ) {
    super(message);
    this.name = "OpenCodeApiError";
  }
}

export interface PermissionRequest {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  message?: string;
}

export interface SessionInfo {
  id: string;
  title?: string;
  projectID?: string;
  agent?: string;
  model?: ModelRef;
  time?: { created?: number; updated?: number; busy?: number; idle?: number };
  [key: string]: unknown;
}

export interface RawContent {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  state?: {
    status?: string;
    input?: Record<string, unknown>;
    output?: unknown;
    content?: Array<{ type?: string; text?: string }>;
    error?: unknown;
  };
  [key: string]: unknown;
}

export interface RawMessage {
  id?: string;
  type: string;
  time?: { created?: number };
  outcome?: string;
  error?: StructuredError;
  content?: RawContent[];
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: { read?: number; write?: number };
  };
  text?: string;
  [key: string]: unknown;
}

export interface RequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class OpenCodeClient {
  readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly password: string,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private authHeader(): string {
    return "Basic " + Buffer.from(`opencode:${this.password}`, "utf8").toString("base64");
  }

  private async request<T>(
    method: string,
    path: string,
    opts: RequestOptions & { body?: unknown } = {},
  ): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);
    const onAbort = () => ctrl.abort();
    if (opts.signal) {
      if (opts.signal.aborted) {
        clearTimeout(timer);
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const res = await fetch(this.baseUrl + path, {
        method,
        headers: {
          Authorization: this.authHeader(),
          ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        let message = `${method} ${path} failed with HTTP ${res.status}`;
        try {
          const parsed = JSON.parse(text) as { message?: string; _tag?: string };
          if (parsed.message) message += `: ${parsed.message}`;
        } catch {
          /* keep raw body in error */
        }
        throw new OpenCodeApiError(message, res.status, text.slice(0, 2000), path);
      }
      if (!text) return undefined as T;
      return JSON.parse(text) as T;
    } catch (err) {
      if (opts.signal?.aborted) {
        const abortErr = new Error("aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      if (timedOut) {
        const e = new Error(`${method} ${path} timed out after ${timeoutMs}ms`);
        e.name = "TimeoutError";
        throw e;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  async info(opts: RequestOptions = {}): Promise<{ version?: string; pid?: number; url?: string }> {
    return this.request("GET", "/api/info", opts);
  }

  async listModels(directory: string, opts: RequestOptions = {}): Promise<Array<{ id: string; providerID: string; name?: string }>> {
    const res = await this.request<{ data?: Array<{ id: string; providerID: string; name?: string }> }>(
      "GET",
      `/api/model?directory=${encodeURIComponent(directory)}`,
      { timeoutMs: 20_000, ...opts },
    );
    return res?.data ?? [];
  }

  async createSession(
    input: {
      directory: string;
      agent?: string;
      model?: ModelRef;
      title?: string;
      permissions?: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>;
    },
    opts: RequestOptions = {},
  ): Promise<SessionInfo> {
    const body: Record<string, unknown> = {
      location: { directory: input.directory },
      title: input.title ?? "swarm session",
    };
    if (input.agent) body.agent = input.agent;
    if (input.model) body.model = input.model;
    if (input.permissions && input.permissions.length > 0) body.permissions = input.permissions;
    const res = await this.request<{ data: SessionInfo }>("POST", "/api/session", { body, timeoutMs: 60_000, ...opts });
    if (!res?.data?.id) throw new Error("session.create returned no session id");
    return res.data;
  }

  async prompt(sessionId: string, text: string, opts: RequestOptions = {}): Promise<void> {
    await this.request("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      body: { text },
      timeoutMs: 60_000,
      ...opts,
    });
  }

  async messages(sessionId: string, opts: RequestOptions = {}): Promise<RawMessage[]> {
    // OpenCode 2.6 rejects limit > 200 with HTTP 400 ("Expected a value less
    // than or equal to 200"); 200 is the maximum accepted page size.
    const res = await this.request<{ data?: RawMessage[] }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}/message?order=asc&limit=200`,
      { timeoutMs: 30_000, ...opts },
    );
    return res?.data ?? [];
  }

  async permissions(sessionId: string, opts: RequestOptions = {}): Promise<PermissionRequest[]> {
    const res = await this.request<{ data?: PermissionRequest[] }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}/permission`,
      { timeoutMs: 10_000, ...opts },
    );
    return res?.data ?? [];
  }

  async replyPermission(
    sessionId: string,
    requestId: string,
    decision: "once" | "always" | "reject",
    message?: string,
    opts: RequestOptions = {},
  ): Promise<void> {
    await this.request(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
      { body: { decision, message: message ?? null }, timeoutMs: 15_000, ...opts },
    );
  }

  async interrupt(sessionId: string, opts: RequestOptions = {}): Promise<void> {
    await this.request("POST", `/api/session/${encodeURIComponent(sessionId)}/interrupt`, {
      timeoutMs: 10_000,
      ...opts,
    });
  }
}

/** Pure parser for a completed turn's session messages. */
export function extractTurnResult(
  items: RawMessage[],
  base: {
    sessionId: string;
    laneId: string;
    model: ModelRef;
    agent: string;
    directory: string;
    durationMs: number;
  },
): ModelTurnResult {
  const texts: string[] = [];
  const toolCalls: ModelTurnResult["toolCalls"] = [];
  const tokens: TokenUsage = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  const assistantErrors: StructuredError[] = [];
  let requests = 0;

  for (const item of items) {
    if (item.type !== "assistant") continue;
    requests++;
    const t = item.tokens;
    if (t) {
      tokens.input += t.input ?? 0;
      tokens.output += t.output ?? 0;
      tokens.reasoning += t.reasoning ?? 0;
      tokens.cacheRead += t.cache?.read ?? 0;
      tokens.cacheWrite += t.cache?.write ?? 0;
    }
    if (item.error) assistantErrors.push(item.error);
    for (const content of item.content ?? []) {
      if (content.type === "text" && typeof content.text === "string" && content.text.length > 0) {
        texts.push(content.text);
      } else if (content.type === "tool") {
        const state = content.state ?? {};
        let output = "";
        if (Array.isArray(state.content)) {
          output = state.content
            .map((c) => (typeof c.text === "string" ? c.text : ""))
            .filter(Boolean)
            .join("\n");
        } else if (typeof state.output === "string") {
          output = state.output;
        }
        let input = "";
        try {
          input = state.input !== undefined ? JSON.stringify(state.input) : "";
        } catch {
          input = "";
        }
        toolCalls.push({
          name: content.name ?? "tool",
          status: state.status ?? (content.executed ? "completed" : "unknown"),
          input: input.slice(0, 600),
          output: output.slice(0, 600),
        });
      }
    }
  }

  let idle: RawMessage | undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]?.type === "idle") {
      idle = items[i];
      break;
    }
  }

  let outcome: ModelTurnResult["outcome"] = "failed";
  let error: StructuredError | undefined;
  if (idle) {
    if (idle.outcome === "succeeded") outcome = "succeeded";
    else if (idle.outcome === "interrupted") outcome = "interrupted";
    else outcome = "failed";
    error = idle.error;
  } else {
    error = { type: "NoIdle", message: "Session ended without an idle message" };
  }
  if (outcome !== "succeeded" && !error && assistantErrors.length > 0) {
    error = assistantErrors[assistantErrors.length - 1];
  }
  if (outcome === "succeeded") error = idle?.error ?? undefined;

  const quota = classifyStructuredError(error).quota;
  const result: ModelTurnResult = {
    sessionId: base.sessionId,
    laneId: base.laneId,
    model: base.model,
    agent: base.agent,
    directory: base.directory,
    outcome,
    texts,
    toolCalls,
    requests,
    tokens,
    durationMs: base.durationMs,
    quota,
  };
  if (error) result.error = error;
  return result;
}
