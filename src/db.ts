import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { RunStatus, TaskRole, TaskSpec, TaskStatus, TokenUsage } from "./types.ts";
import type { TurnRecord } from "./turn-runner.ts";

export interface RunRow {
  id: string;
  goal: string;
  status: RunStatus;
  base_branch: string;
  integration_branch: string;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
  pid: number | null;
  config_json: string;
  summary_json: string | null;
  report_path: string | null;
  error: string | null;
}

export interface TaskRow {
  run_id: string;
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  role: TaskRole;
  depends_on: string;
  touches: string;
  acceptance: string;
  branch: string | null;
  worktree: string | null;
  base_sha: string | null;
  attempts: number;
  model: string | null;
  error: string | null;
  merge_commit: string | null;
  files_json: string;
  review_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface TurnRow {
  id: number;
  run_id: string;
  task_id: string | null;
  role: string;
  lane_id: string;
  model: string;
  agent: string | null;
  status: string;
  requests: number;
  tokens_json: string;
  duration_ms: number;
  error: string | null;
  started_at: number;
  created_at: number;
}

const RUN_PATCH_KEYS = new Set([
  "status",
  "updated_at",
  "finished_at",
  "summary_json",
  "report_path",
  "error",
  "pid",
  "base_branch",
  "integration_branch",
  "goal",
]);

const TASK_PATCH_KEYS = new Set([
  "status",
  "branch",
  "worktree",
  "base_sha",
  "attempts",
  "model",
  "error",
  "merge_commit",
  "files_json",
  "review_json",
  "updated_at",
  "title",
  "description",
  "touches",
  "acceptance",
  "depends_on",
]);

export class StateStore {
  private db: Database;

  constructor(public readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        goal TEXT NOT NULL,
        status TEXT NOT NULL,
        base_branch TEXT NOT NULL,
        integration_branch TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER,
        pid INTEGER,
        config_json TEXT NOT NULL,
        summary_json TEXT,
        report_path TEXT,
        error TEXT
      );
      CREATE TABLE IF NOT EXISTS tasks (
        run_id TEXT NOT NULL,
        id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        role TEXT NOT NULL,
        depends_on TEXT NOT NULL,
        touches TEXT NOT NULL,
        acceptance TEXT NOT NULL,
        branch TEXT,
        worktree TEXT,
        base_sha TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        model TEXT,
        error TEXT,
        merge_commit TEXT,
        files_json TEXT NOT NULL DEFAULT '[]',
        review_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, id)
      );
      CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        task_id TEXT,
        role TEXT NOT NULL,
        lane_id TEXT NOT NULL,
        model TEXT NOT NULL,
        agent TEXT,
        status TEXT NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0,
        tokens_json TEXT NOT NULL DEFAULT '{}',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        started_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_turns_run ON turns(run_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_run ON tasks(run_id);
    `);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }

  createRun(run: RunRow): void {
    this.db
      .query(
        `INSERT INTO runs (id, goal, status, base_branch, integration_branch, created_at, updated_at, finished_at, pid, config_json, summary_json, report_path, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.goal,
        run.status,
        run.base_branch,
        run.integration_branch,
        run.created_at,
        run.updated_at,
        run.finished_at ?? null,
        run.pid ?? null,
        run.config_json,
        run.summary_json ?? null,
        run.report_path ?? null,
        run.error ?? null,
      );
  }

  updateRun(id: string, patch: Record<string, unknown>): void {
    const keys = Object.keys(patch).filter((k) => RUN_PATCH_KEYS.has(k));
    if (keys.length === 0) return;
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    const values = keys.map((k) => (patch[k] === undefined ? null : (patch[k] as string | number | null)));
    this.db.query(`UPDATE runs SET ${sets} WHERE id = ?`).run(...values, id);
  }

  getRun(id: string): RunRow | null {
    return (this.db.query("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | null) ?? null;
  }

  latestRun(): RunRow | null {
    return (
      (this.db.query("SELECT * FROM runs ORDER BY created_at DESC, id DESC LIMIT 1").get() as RunRow | null) ?? null
    );
  }

  listRuns(limit = 10): RunRow[] {
    return this.db.query("SELECT * FROM runs ORDER BY created_at DESC, id DESC LIMIT ?").all(limit) as RunRow[];
  }

  insertTasks(runId: string, specs: TaskSpec[]): void {
    const now = Date.now();
    const stmt = this.db.query(
      `INSERT INTO tasks (run_id, id, title, description, status, role, depends_on, touches, acceptance, attempts, files_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, 0, '[]', ?, ?)`,
    );
    const tx = this.db.transaction((items: TaskSpec[]) => {
      for (const t of items) {
        stmt.run(
          runId,
          t.id,
          t.title,
          t.description,
          t.role,
          JSON.stringify(t.dependsOn),
          JSON.stringify(t.touches),
          JSON.stringify(t.acceptance),
          now,
          now,
        );
      }
    });
    tx(specs);
  }

  updateTask(runId: string, id: string, patch: Record<string, unknown>): void {
    const keys = Object.keys(patch).filter((k) => TASK_PATCH_KEYS.has(k));
    if (keys.length === 0) return;
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    const values = keys.map((k) => (patch[k] === undefined ? null : (patch[k] as string | number | null)));
    this.db.query(`UPDATE tasks SET ${sets} WHERE run_id = ? AND id = ?`).run(...values, runId, id);
  }

  getTask(runId: string, id: string): TaskRow | null {
    return (
      (this.db.query("SELECT * FROM tasks WHERE run_id = ? AND id = ?").get(runId, id) as TaskRow | null) ?? null
    );
  }

  listTasks(runId: string): TaskRow[] {
    return this.db.query("SELECT * FROM tasks WHERE run_id = ? ORDER BY rowid ASC").all(runId) as TaskRow[];
  }

  insertTurn(runId: string, rec: TurnRecord): void {
    this.db
      .query(
        `INSERT INTO turns (run_id, task_id, role, lane_id, model, agent, status, requests, tokens_json, duration_ms, error, started_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        rec.taskId ?? null,
        rec.role,
        rec.laneId,
        rec.model,
        rec.agent,
        rec.status,
        rec.requests,
        JSON.stringify(rec.tokens satisfies TokenUsage),
        rec.durationMs,
        rec.error ?? null,
        rec.startedAt,
        Date.now(),
      );
  }

  listTurns(runId: string): TurnRow[] {
    return this.db.query("SELECT * FROM turns WHERE run_id = ? ORDER BY id ASC").all(runId) as TurnRow[];
  }
}

export function parseTaskSpecsFromRow(row: TaskRow): TaskSpec {
  const parse = <T>(text: string, fallback: T): T => {
    try {
      return JSON.parse(text) as T;
    } catch {
      return fallback;
    }
  };
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    touches: parse<string[]>(row.touches, []),
    acceptance: parse<string[]>(row.acceptance, []),
    dependsOn: parse<string[]>(row.depends_on, []),
    role: row.role,
  };
}
