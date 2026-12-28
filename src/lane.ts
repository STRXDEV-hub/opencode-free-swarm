import { Database } from "bun:sqlite";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  OpenCodeApiError,
  OpenCodeClient,
  extractTurnResult,
  type PermissionRequest,
  type RawMessage,
} from "./opencode-client.ts";
import { discoverSharedService, mainDbPath, resolveOpenCodeBin } from "./opencode-env.ts";
import { LaneLogWatcher, classifyStructuredError } from "./quota.ts";
import type {
  LaneBackend,
  ModelRef,
  ModelTurnResult,
  QuotaEvent,
  SwarmConfig,
  TokenUsage,
  TurnRequest,
} from "./types.ts";
import {
  AbortError,
  AsAbortError,
  ensureDir,
  errorMessage,
  sleep,
  tailText,
} from "./util.ts";

export function zeroTokens(): TokenUsage {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

export interface HttpLaneOptions {
  id: string;
  index: number;
  proxy?: string;
  pollIntervalMs: number;
  defaultTimeoutMs: number;
  onLog?: (type: string, data: Record<string, unknown>) => void;
}

export abstract class HttpLane implements LaneBackend {
  readonly id: string;
  readonly index: number;
  readonly proxy?: string;
  abstract readonly kind: string;
  protected readonly pollIntervalMs: number;
  protected readonly defaultTimeoutMs: number;
  protected readonly onLog?: (type: string, data: Record<string, unknown>) => void;
  protected client: OpenCodeClient | null = null;
  protected watcher: LaneLogWatcher | null = null;

  constructor(opts: HttpLaneOptions) {
    this.id = opts.id;
    this.index = opts.index;
    this.proxy = opts.proxy;
    this.pollIntervalMs = Math.max(150, opts.pollIntervalMs);
    this.defaultTimeoutMs = Math.max(5000, opts.defaultTimeoutMs);
    this.onLog = opts.onLog;
  }

  abstract start(): Promise<void>;
  abstract stop(): Promise<void>;

  protected setClient(url: string, password: string): void {
    this.client = new OpenCodeClient(url, password);
  }

  protected setLogWatcher(logPath: string): void {
    this.watcher = new LaneLogWatcher(logPath, this.id, true);
  }

  drainQuotaEvents(): QuotaEvent[] {
    return this.watcher ? this.watcher.drain() : [];
  }

  async listModels(directory: string): Promise<Array<{ id: string; providerID: string; name?: string }>> {
    if (!this.client) throw new Error(`Lane ${this.id} is not started`);
    return this.client.listModels(directory, { timeoutMs: 20_000 });
  }

  async probePrompt(req: Omit<TurnRequest, "signal" | "timeoutMs"> & { timeoutMs?: number }): Promise<ModelTurnResult> {
    return this.runTurn({ ...req, timeoutMs: req.timeoutMs ?? this.defaultTimeoutMs });
  }

  private baseResult(req: TurnRequest, startedAt: number, overrides: Partial<ModelTurnResult>): ModelTurnResult {
    return {
      sessionId: "",
      laneId: this.id,
      model: req.model,
      agent: req.agent,
      directory: req.directory,
      outcome: "failed",
      texts: [],
      toolCalls: [],
      requests: 0,
      tokens: zeroTokens(),
      durationMs: Date.now() - startedAt,
      quota: false,
      ...overrides,
    };
  }

  private async safeInterrupt(client: OpenCodeClient, sessionId: string): Promise<void> {
    if (!sessionId) return;
    try {
      await client.interrupt(sessionId, { timeoutMs: 5000 });
    } catch {
      /* best effort */
    }
  }

  private async interruptedResult(
    client: OpenCodeClient,
    sessionId: string,
    req: TurnRequest,
    startedAt: number,
    items: RawMessage[],
  ): Promise<ModelTurnResult> {
    let finalItems = items;
    try {
      finalItems = await client.messages(sessionId, { timeoutMs: 5000 });
    } catch {
      /* keep last snapshot */
    }
    const result = extractTurnResult(finalItems, {
      sessionId,
      laneId: this.id,
      model: req.model,
      agent: req.agent,
      directory: req.directory,
      durationMs: Date.now() - startedAt,
    });
    result.outcome = "interrupted";
    result.error = { type: "Aborted", message: "aborted" };
    result.quota = false;
    return result;
  }

  async runTurn(req: TurnRequest): Promise<ModelTurnResult> {
    const startedAt = Date.now();
    const client = this.client;
    if (!client) {
      return this.baseResult(req, startedAt, { error: { type: "LaneNotStarted", message: `Lane ${this.id} is not started` } });
    }
    const signal = req.signal;
    if (signal?.aborted) {
      return this.baseResult(req, startedAt, { outcome: "interrupted", error: { type: "Aborted", message: "aborted" } });
    }

    let sessionId = "";
    let lastItems: RawMessage[] = [];
    try {
      const session = await client.createSession(
        {
          directory: req.directory,
          agent: req.agent,
          model: req.model,
          title: req.title ?? `swarm ${req.role}`,
          permissions: req.permissions,
        },
        { signal, timeoutMs: 60_000 },
      );
      sessionId = session.id;
      req.onEvent?.("session.created", { sessionId });
      await client.prompt(sessionId, req.prompt, { signal, timeoutMs: 60_000 });

      const timeoutMs = req.timeoutMs > 0 ? req.timeoutMs : this.defaultTimeoutMs;
      const deadline = Date.now() + timeoutMs;
      const repliedPermissions = new Set<string>();

      while (true) {
        if (signal?.aborted) {
          await this.safeInterrupt(client, sessionId);
          return await this.interruptedResult(client, sessionId, req, startedAt, lastItems);
        }

        // Deny any permission request that reached "ask" state: all legitimate
        // autonomous actions are already pre-approved by the session ruleset.
        try {
          const pending = await client.permissions(sessionId, { timeoutMs: 5000, signal });
          for (const perm of pending as PermissionRequest[]) {
            if (repliedPermissions.has(perm.id)) continue;
            repliedPermissions.add(perm.id);
            try {
              await client.replyPermission(
                sessionId,
                perm.id,
                "reject",
                "Rejected: unattended swarm mode only executes pre-approved actions.",
                { timeoutMs: 5000 },
              );
            } catch {
              /* best effort */
            }
            this.onLog?.("lane.permission_rejected", {
              laneId: this.id,
              sessionId,
              action: perm.action,
              resources: perm.resources,
              summary: `lane ${this.id}: rejected permission request ${perm.action} (${perm.resources.join(", ").slice(0, 120)})`,
            });
            req.onEvent?.("permission", { action: perm.action, decision: "reject" });
          }
        } catch (err) {
          if (signal?.aborted) {
            await this.safeInterrupt(client, sessionId);
            return await this.interruptedResult(client, sessionId, req, startedAt, lastItems);
          }
          // Permission endpoint failures must not abort the turn.
        }

        try {
          lastItems = await client.messages(sessionId, { signal, timeoutMs: 30_000 });
        } catch (err) {
          if (signal?.aborted || AsAbortError(err)) {
            await this.safeInterrupt(client, sessionId);
            return await this.interruptedResult(client, sessionId, req, startedAt, lastItems);
          }
          // Client errors (bad request, auth, not found) will not fix themselves;
          // fail fast instead of burning the whole turn timeout. Network errors,
          // timeouts and 429/408 are retried until the deadline.
          if (
            err instanceof OpenCodeApiError &&
            err.status >= 400 &&
            err.status < 500 &&
            err.status !== 408 &&
            err.status !== 429
          ) {
            throw err;
          }
          // Transient polling error: retry until the deadline.
        }

        if (lastItems.some((m) => m.type === "idle")) {
          return extractTurnResult(lastItems, {
            sessionId,
            laneId: this.id,
            model: req.model,
            agent: req.agent,
            directory: req.directory,
            durationMs: Date.now() - startedAt,
          });
        }

        if (Date.now() >= deadline) {
          await this.safeInterrupt(client, sessionId);
          let finalItems = lastItems;
          try {
            finalItems = await client.messages(sessionId, { timeoutMs: 5000 });
          } catch {
            /* use snapshot */
          }
          const result = extractTurnResult(finalItems, {
            sessionId,
            laneId: this.id,
            model: req.model,
            agent: req.agent,
            directory: req.directory,
            durationMs: Date.now() - startedAt,
          });
          if (result.outcome !== "succeeded") {
            result.outcome = "failed";
            result.error = {
              type: "TimeoutError",
              message: `Turn timed out after ${Math.round(timeoutMs / 1000)}s`,
            };
            result.quota = false;
          }
          return result;
        }

        try {
          await sleep(this.pollIntervalMs, signal);
        } catch (err) {
          if (AsAbortError(err)) {
            await this.safeInterrupt(client, sessionId);
            return await this.interruptedResult(client, sessionId, req, startedAt, lastItems);
          }
          throw err;
        }
      }
    } catch (err) {
      if (signal?.aborted || AsAbortError(err)) {
        if (sessionId) await this.safeInterrupt(client, sessionId);
        if (sessionId) return await this.interruptedResult(client, sessionId, req, startedAt, lastItems);
        return this.baseResult(req, startedAt, { outcome: "interrupted", error: { type: "Aborted", message: "aborted" } });
      }
      const message = errorMessage(err);
      const error: NonNullable<ModelTurnResult["error"]> =
        err instanceof OpenCodeApiError
          ? { type: "ApiError", message, status: err.status, response: { body: err.body } }
          : { type: (err as Error)?.name || "Error", message };
      const quota = classifyStructuredError(error).quota;
      return this.baseResult(req, startedAt, {
        sessionId,
        error,
        quota,
      });
    }
  }
}

export class RemoteLane extends HttpLane {
  readonly kind: string;

  constructor(
    opts: HttpLaneOptions & { kind?: string; url: string; password: string },
  ) {
    super(opts);
    this.kind = opts.kind ?? "remote";
    this.remoteUrl = opts.url;
    this.remotePassword = opts.password;
  }

  private readonly remoteUrl: string;
  private readonly remotePassword: string;
  private started = false;

  async start(): Promise<void> {
    this.setClient(this.remoteUrl, this.remotePassword);
    const info = await this.client!.info({ timeoutMs: 10_000 });
    this.started = true;
    this.onLog?.("lane.ready", {
      laneId: this.id,
      kind: this.kind,
      url: this.remoteUrl,
      summary: `lane ${this.id} connected (${this.kind}, v${info.version ?? "?"})`,
    });
  }

  async stop(): Promise<void> {
    this.started = false;
    this.client = null;
  }
}

export interface SpawnedLaneOptions extends HttpLaneOptions {
  laneDir: string;
  repoRoot: string;
  port: number;
  bin: string;
  listenHost: string;
  /** Host the orchestrator connects to when the server listens on another address (netns mode). */
  connectHost?: string;
  execPrefix?: string[];
  extraEnv?: Record<string, string>;
  startupTimeoutMs: number;
}

function cleanLaneEnv(opts: SpawnedLaneOptions): Record<string, string> {
  const env: Record<string, string> = {};
  const stripExact = new Set([
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
    "XDG_DATA_HOME",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
  ]);
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("OPENCODE_")) continue;
    if (stripExact.has(key)) continue;
    env[key] = value;
  }
  env.XDG_DATA_HOME = join(opts.laneDir, "data");
  env.XDG_CONFIG_HOME = join(opts.laneDir, "config");
  env.XDG_STATE_HOME = join(opts.laneDir, "state");
  env.XDG_CACHE_HOME = join(opts.laneDir, "cache");
  env.OPENCODE_DISABLE_AUTOUPDATE = "1";
  env.OPENCODE_CLIENT = "swarm";
  if (opts.proxy) {
    env.HTTP_PROXY = opts.proxy;
    env.HTTPS_PROXY = opts.proxy;
    env.ALL_PROXY = opts.proxy;
    env.http_proxy = opts.proxy;
    env.https_proxy = opts.proxy;
    env.all_proxy = opts.proxy;
    env.NO_PROXY = "127.0.0.1,localhost,::1";
    env.no_proxy = "127.0.0.1,localhost,::1";
  }
  // NOTE: we intentionally never set OPENCODE_API_KEY here. Credentials are
  // copied into the lane's own opencode.db from the main account DB; setting
  // OPENCODE_API_KEY alone leaves /api/model empty in OpenCode 2.6.
  for (const [k, v] of Object.entries(opts.extraEnv ?? {})) env[k] = v;
  return env;
}

export interface CredentialCopyResult {
  copied: number;
  error?: string;
}

/** Copy the active OpenCode integration credential rows into an isolated lane DB. */
export function copyOpenCodeCredentials(laneDbPath: string): CredentialCopyResult {
  const mainDb = mainDbPath();
  if (!existsSync(mainDb)) return { copied: 0, error: `main DB not found at ${mainDb}` };
  if (!existsSync(laneDbPath)) return { copied: 0, error: `lane DB not found at ${laneDbPath}` };
  let main: Database | null = null;
  let lane: Database | null = null;
  try {
    main = new Database(mainDb, { readonly: true });
    const mainTables = main
      .query("select name from sqlite_master where type='table' and name='credential'")
      .all() as Array<{ name: string }>;
    if (mainTables.length === 0) return { copied: 0, error: "main DB has no credential table" };
    const rows = main.query("select * from credential where integration_id = 'opencode'").all() as Array<
      Record<string, unknown>
    >;
    if (rows.length === 0) return { copied: 0, error: "no opencode credential in main DB" };

    lane = new Database(laneDbPath);
    lane.exec("PRAGMA busy_timeout = 5000");
    const laneTables = lane
      .query("select name from sqlite_master where type='table' and name='credential'")
      .all() as Array<{ name: string }>;
    if (laneTables.length === 0) return { copied: 0, error: "lane DB has no credential table" };

    const cols = Object.keys(rows[0]!);
    const quoted = cols.map((c) => `"${c.replace(/"/g, '""')}"`).join(", ");
    const placeholders = cols.map(() => "?").join(", ");
    const insert = lane.prepare(`insert into credential (${quoted}) values (${placeholders})`);
    type Bind = string | number | bigint | boolean | null | Uint8Array;
    lane.exec("delete from credential where integration_id = 'opencode'");
    const tx = lane.transaction((items: Array<Record<string, unknown>>) => {
      for (const row of items) {
        const values = cols.map((c) => row[c] as Bind);
        insert.run(...values);
      }
    });
    tx(rows);
    return { copied: rows.length };
  } catch (err) {
    return { copied: 0, error: errorMessage(err) };
  } finally {
    try {
      lane?.close();
    } catch {
      /* ignore */
    }
    try {
      main?.close();
    } catch {
      /* ignore */
    }
  }
}

export class SpawnedLane extends HttpLane {
  readonly kind = "opencode";
  private readonly opts: SpawnedLaneOptions;
  private proc: ChildProcess | null = null;
  private url = "";
  private password = "";
  private exitPromise: Promise<void> | null = null;
  private logPath: string;
  private laneJsonPath: string;

  constructor(opts: SpawnedLaneOptions) {
    super(opts);
    this.opts = opts;
    this.logPath = join(opts.laneDir, "server.out");
    this.laneJsonPath = join(opts.laneDir, "lane.json");
  }

  async start(): Promise<void> {
    const opts = this.opts;
    ensureDir(opts.laneDir);
    for (const sub of ["data", "config", "state", "cache"]) ensureDir(join(opts.laneDir, sub));
    const env = cleanLaneEnv(opts);
    const mainDbExists = existsSync(mainDbPath());
    if (mainDbExists) {
      // Two-phase boot: first start creates the lane DB schema, then the main
      // account credential is copied in and the server is restarted with it.
      await this.spawnAndWait(env);
      await this.stopProcess();
      const laneDb = join(opts.laneDir, "data", "opencode", "opencode.db");
      let copy: CredentialCopyResult = { copied: 0, error: "lane DB was not created" };
      for (let i = 0; i < 30; i++) {
        copy = copyOpenCodeCredentials(laneDb);
        if (copy.copied > 0 || (copy.error && !copy.error.includes("not found"))) break;
        await sleep(100);
      }
      if (copy.copied === 0) {
        this.onLog?.("lane.credentials", {
          laneId: this.id,
          ok: false,
          detail: copy.error ?? "no credential copied",
          summary: `lane ${this.id}: credential copy failed (${copy.error ?? "unknown"}); continuing without account credential`,
        });
      }
      await this.spawnAndWait(env);
    } else {
      this.onLog?.("lane.credentials", {
        laneId: this.id,
        ok: false,
        detail: `main DB not found at ${mainDbPath()}`,
        summary: `lane ${this.id}: no main OpenCode DB; relying on environment credentials`,
      });
      await this.spawnAndWait(env);
    }
    const client = this.client!;
    const info = await client.info({ timeoutMs: 10_000 });
    this.setLogWatcher(join(opts.laneDir, "data", "opencode", "log", "opencode.log"));
    writeFileSync(
      this.laneJsonPath,
      JSON.stringify(
        {
          id: this.id,
          index: this.opts.index,
          kind: this.kind,
          url: this.url,
          pid: this.proc?.pid ?? null,
          port: opts.port,
          proxy: opts.proxy ?? null,
          version: info.version ?? null,
          laneDir: opts.laneDir,
          startedAt: Date.now(),
        },
        null,
        2,
      ) + "\n",
    );
    this.onLog?.("lane.ready", {
      laneId: this.id,
      kind: this.kind,
      url: this.url,
      proxy: opts.proxy ?? null,
      version: info.version ?? null,
      summary: `lane ${this.id} ready (pid ${this.proc?.pid}, port ${opts.port}${opts.proxy ? `, proxy ${opts.proxy}` : ""})`,
    });
  }

  private spawnAndWait(env: Record<string, string>): Promise<void> {
    const opts = this.opts;
    const prefix = opts.execPrefix ?? [];
    const cmd = prefix[0] ?? opts.bin;
    const args = [
      ...(prefix.length > 0 ? [...prefix.slice(1), opts.bin] : []),
      "serve",
      "--hostname",
      opts.listenHost,
      "--port",
      String(opts.port),
    ];
    try {
      writeFileSync(this.logPath, "");
    } catch {
      /* ignore */
    }
    this.url = "";
    this.password = "";
    return new Promise((resolve, reject) => {
      let settled = false;
      let buffer = "";
      let child: ChildProcess;
      try {
        child = spawn(cmd, args, {
          env,
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        });
      } catch (err) {
        reject(new Error(`failed to spawn ${cmd}: ${errorMessage(err)}`));
        return;
      }
      this.proc = child;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(
          new Error(
            `lane ${this.id}: server did not start within ${opts.startupTimeoutMs}ms\n${this.logTail()}`,
          ),
        );
      }, opts.startupTimeoutMs);

      const onData = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        try {
          appendFileSync(this.logPath, text);
        } catch {
          /* ignore */
        }
        buffer += text;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const mListen = /^server listening on (\S+)/.exec(line.trim());
          if (mListen?.[1]) {
            let listeningUrl = mListen[1];
            try {
              const parsed = new URL(listeningUrl);
              if (opts.connectHost) parsed.hostname = opts.connectHost;
              else if (parsed.hostname === "0.0.0.0" || parsed.hostname === "[::]" || parsed.hostname === "::") {
                parsed.hostname = "127.0.0.1";
              }
              listeningUrl = parsed.toString().replace(/\/$/, "");
            } catch {
              /* keep the advertised URL */
            }
            this.url = listeningUrl;
          }
          const mPw = /^server password (\S+)/.exec(line.trim());
          if (mPw?.[1]) this.password = mPw[1];
        }
        if (!settled && this.url && this.password) {
          settled = true;
          clearTimeout(timer);
          this.setClient(this.url, this.password);
          resolve();
        }
      };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`lane ${this.id}: spawn error: ${err.message}`));
        }
      });
      this.exitPromise = new Promise<void>((resolveExit) => {
        child.on("close", (code, sig) => {
          resolveExit();
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(
              new Error(
                `lane ${this.id}: server exited before listening (code=${code ?? "?"} signal=${sig ?? "?"})\n${this.logTail()}`,
              ),
            );
          }
        });
      });
    });
  }

  private logTail(): string {
    try {
      return tailText(readFileSync(this.logPath, "utf8"), 2000);
    } catch {
      return "(no server log)";
    }
  }

  private async stopProcess(): Promise<void> {
    const child = this.proc;
    if (!child) return;
    this.proc = null;
    this.client = null;
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    const pid = child.pid;
    const exited = this.exitPromise ?? new Promise<void>((resolveExit) => child.once("close", () => resolveExit()));
    const kill = (sig: NodeJS.Signals) => {
      if (pid === undefined) return;
      try {
        process.kill(-pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* ignore */
        }
      }
    };
    kill("SIGTERM");
    const timeout = new Promise<"timeout">((resolveTimeout) => setTimeout(() => resolveTimeout("timeout"), 4000));
    const result = await Promise.race([exited.then(() => "exited" as const), timeout]);
    if (result === "timeout") {
      kill("SIGKILL");
      await Promise.race([exited, sleep(1000).catch(() => undefined)]);
    }
  }

  async stop(): Promise<void> {
    await this.stopProcess();
    try {
      const prev = existsSync(this.laneJsonPath) ? JSON.parse(readFileSync(this.laneJsonPath, "utf8")) : {};
      writeFileSync(this.laneJsonPath, JSON.stringify({ ...prev, pid: null, stoppedAt: Date.now() }, null, 2) + "\n");
    } catch {
      /* ignore */
    }
  }
}

export function findFreePort(start: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let port = start;
    const tryPort = () => {
      const server = createServer();
      server.once("error", () => {
        port += 1;
        if (port > start + 200) {
          reject(new Error(`No free port found starting at ${start}`));
          return;
        }
        tryPort();
      });
      server.once("listening", () => {
        server.close(() => resolve(port));
      });
      server.listen(port, "127.0.0.1");
    };
    tryPort();
  });
}

export interface CreateLanesArgs {
  config: SwarmConfig;
  runId: string;
  runDir: string;
  repoRoot: string;
  onLog: (type: string, data: Record<string, unknown>) => void;
}

export interface CreatedLanes {
  lanes: LaneBackend[];
  errors: Array<{ laneId: string; error: string }>;
}

function laneBaseOptions(config: SwarmConfig, onLog: CreateLanesArgs["onLog"]) {
  return {
    pollIntervalMs: config.lanes.pollIntervalMs,
    defaultTimeoutMs: config.lanes.turnTimeoutMs,
    onLog,
  };
}

export async function createRealLanes(args: CreateLanesArgs): Promise<CreatedLanes> {
  const { config, runId, runDir, repoRoot, onLog } = args;
  const errors: Array<{ laneId: string; error: string }> = [];
  const base = laneBaseOptions(config, onLog);

  if (config.lanes.mode === "shared") {
    const discovered = discoverSharedService();
    const url = config.lanes.sharedUrl ?? discovered?.url;
    const password = config.lanes.sharedPassword ?? discovered?.password;
    if (!url || !password) {
      return { lanes: [], errors: [{ laneId: "shared", error: "No shared OpenCode service found (is OpenCode running?)" }] };
    }
    const lane = new RemoteLane({
      ...base,
      id: "shared",
      kind: "shared",
      index: 0,
      url,
      password,
    });
    try {
      await lane.start();
      return { lanes: [lane], errors };
    } catch (err) {
      return { lanes: [], errors: [{ laneId: "shared", error: errorMessage(err) }] };
    }
  }

  if (config.lanes.mode === "external") {
    const chosen = config.lanes.externals.slice(0, config.lanes.count);
    const lanes: LaneBackend[] = [];
    chosen.forEach((ext, i) => {
      lanes.push(
        new RemoteLane({
          ...base,
          id: `external-${i + 1}`,
          kind: "external",
          index: i,
          proxy: ext.proxy,
          url: ext.url,
          password: ext.password,
        }),
      );
    });
    const results = await Promise.allSettled(lanes.map((l) => l.start()));
    const started: LaneBackend[] = [];
    results.forEach((r, i) => {
      if (r.status === "fulfilled") started.push(lanes[i]!);
      else errors.push({ laneId: lanes[i]!.id, error: errorMessage(r.reason) });
    });
    return { lanes: started, errors };
  }

  // spawn mode
  const resolved = resolveOpenCodeBin(config.lanes.opencodeBin);
  if (resolved.warning) {
    onLog("lanes.binary", { level: "warn", summary: resolved.warning, warning: resolved.warning });
  }
  const count = config.lanes.count;
  const ports: number[] = [];
  let portCursor = config.lanes.portBase;
  for (let i = 0; i < count; i++) {
    const port = await findFreePort(portCursor);
    ports.push(port);
    portCursor = port + 1;
  }
  const lanes: SpawnedLane[] = [];
  for (let i = 0; i < count; i++) {
    const laneId = `lane-${i + 1}`;
    const proxy = config.lanes.proxies[i];
    lanes.push(
      new SpawnedLane({
        ...base,
        id: laneId,
        index: i,
        proxy: proxy && proxy.trim() ? proxy.trim() : undefined,
        laneDir: join(runDir, "lanes", laneId),
        repoRoot,
        port: ports[i]!,
        bin: resolved.bin,
        listenHost: config.lanes.listenHost,
        connectHost: config.lanes.connectHosts[i]?.trim() || undefined,
        execPrefix: config.lanes.laneExec[i] ?? config.lanes.laneExec[0],
        extraEnv: config.lanes.extraEnv,
        startupTimeoutMs: config.lanes.startupTimeoutMs,
      }),
    );
  }
  const results = await Promise.allSettled(lanes.map((l) => l.start()));
  const started: LaneBackend[] = [];
  results.forEach((r, i) => {
    const lane = lanes[i]!;
    if (r.status === "fulfilled") {
      started.push(lane);
    } else {
      const msg = errorMessage(r.reason);
      errors.push({ laneId: lane.id, error: msg });
      // Ensure a half-started server is not leaked.
      void lane.stop().catch(() => undefined);
    }
  });
  return { lanes: started, errors };
}

export function runIdForLanes(runId: string): string {
  return runId;
}
