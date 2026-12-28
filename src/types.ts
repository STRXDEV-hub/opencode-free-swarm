export type Privacy = "zero-retention" | "open";

export type RoleName = "planner" | "coder" | "tester" | "reviewer" | "resolver";
export type TaskRole = "coder" | "tester";

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface GateCommand {
  name: string;
  command: string;
  timeoutMs?: number;
}

export interface GatesConfig {
  /** Explicit gate commands. When empty, gates are auto-detected from the repository. */
  commands: GateCommand[];
  autoDetect: boolean;
  autoInstall: boolean;
  timeoutMs: number;
  allowTestEdits: boolean;
  detectTestIntegrity: boolean;
  env: Record<string, string>;
}

export interface LanesConfig {
  mode: "spawn" | "shared" | "external";
  count: number;
  /** One optional proxy URL per lane, e.g. http://127.0.0.1:25344 */
  proxies: string[];
  /** Path to the real `opencode` binary. null = auto-detect. */
  opencodeBin: string | null;
  portBase: number;
  /** Hostname passed to `opencode serve --hostname` (e.g. 0.0.0.0 inside a netns). */
  listenHost: string;
  /** Optional per-lane host override for the URL the orchestrator connects to (e.g. netns veth IPs). */
  connectHosts: string[];
  startupTimeoutMs: number;
  turnTimeoutMs: number;
  pollIntervalMs: number;
  extraEnv: Record<string, string>;
  /** Optional per-lane exec prefix, e.g. [["ip","netns","exec","swarm-lane-1"], ...] for netns mode. */
  laneExec: string[][];
  /** For mode=shared: explicit service url/password. null = discover local service. */
  sharedUrl: string | null;
  sharedPassword: string | null;
  /** For mode=external: already running OpenCode servers. */
  externals: Array<{ url: string; password: string; proxy?: string }>;
}

export interface RotationConfig {
  /** Stop the host rotation guard unit while a swarm run owns rotation. */
  lockGuard: boolean;
  guardUnit: string;
  /** Optional hook executed after a quota event. Receives SWARM_LANE_ID, SWARM_LANE_INDEX, SWARM_PROXY, SWARM_REASON. */
  command: string;
  hookTimeoutMs: number;
  /** Cooldown after a successful rotation hook. */
  cooldownMs: number;
  /** Park duration for a lane that hit the free usage wall. */
  quotaParkMs: number;
  /** Maximum time a turn waits for parked lanes before failing with quota exhaustion. */
  maxQuotaWaitMs: number;
  /** Maximum rotation hook invocations per turn. */
  maxRotationsPerTurn: number;
}

export interface ReviewConfig {
  enabled: boolean;
  required: boolean;
  maxDiffChars: number;
}

export interface PlannerConfig {
  maxTasks: number;
  repairAttempts: number;
  includeFiles: number;
}

export interface SwarmConfig {
  version: 1;
  privacy: Privacy;
  autopilot: boolean;
  maxParallelTasks: number;
  maxRetriesPerTask: number;
  baseBranch: string | null;
  lanes: LanesConfig;
  models: Record<RoleName, string[]>;
  gates: GatesConfig;
  review: ReviewConfig;
  planner: PlannerConfig;
  rotation: RotationConfig;
  worktreeDir: string;
}

export interface TaskSpec {
  id: string;
  title: string;
  description: string;
  touches: string[];
  acceptance: string[];
  dependsOn: string[];
  role: TaskRole;
}

export type TaskStatus =
  | "pending"
  | "running"
  | "ready_to_merge"
  | "merging"
  | "merged"
  | "failed"
  | "blocked";

export type RunStatus = "running" | "planned" | "succeeded" | "failed" | "interrupted";

export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

export interface StructuredError {
  type?: string;
  message: string;
  status?: number;
  response?: { body?: string };
  retryAfterMs?: number;
  [key: string]: unknown;
}

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ToolCallInfo {
  name: string;
  status: string;
  input?: string;
  output?: string;
}

export interface ModelTurnResult {
  sessionId: string;
  laneId: string;
  model: ModelRef;
  agent: string;
  directory: string;
  outcome: "succeeded" | "failed" | "interrupted";
  texts: string[];
  toolCalls: ToolCallInfo[];
  /** Number of assistant messages = number of model requests/paths observed. */
  requests: number;
  tokens: TokenUsage;
  error?: StructuredError;
  quota?: boolean;
  durationMs: number;
}

export interface TurnRequest {
  role: RoleName | string;
  agent: "plan" | "build";
  model: ModelRef;
  directory: string;
  prompt: string;
  title?: string;
  timeoutMs: number;
  permissions?: PermissionRule[];
  signal?: AbortSignal;
  onEvent?: (type: string, data?: Record<string, unknown>) => void;
}

export type QuotaKind = "free-limit" | "rate-limit";

export interface QuotaEvent {
  laneId: string;
  at: number;
  kind: QuotaKind;
  text: string;
}

export interface LaneBackend {
  readonly id: string;
  readonly kind: string;
  readonly index: number;
  readonly proxy?: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  runTurn(req: TurnRequest): Promise<ModelTurnResult>;
  /** Return and clear quota events observed since the last call (log watcher, etc.). */
  drainQuotaEvents(): QuotaEvent[];
}

export interface GateResult {
  name: string;
  command: string;
  status: "passed" | "failed" | "skipped";
  exitCode: number | null;
  durationMs: number;
  outputTail: string;
}

export interface ReviewVerdict {
  verdict: "approve" | "reject";
  issues: string[];
  summary: string;
}

export interface RunSummary {
  runId: string;
  goal: string;
  status: RunStatus;
  baseBranch: string;
  baseSha: string;
  integrationBranch: string;
  integrationSha: string | null;
  mergedToBase: boolean;
  mergedBaseSha: string | null;
  autopilotNote: string | null;
  tasksTotal: number;
  tasksMerged: number;
  tasksFailed: number;
  turns: Array<{
    role: string;
    laneId: string;
    model: string;
    requests: number;
    tokens: TokenUsage;
    status: string;
    durationMs: number;
  }>;
  requestsByModel: Record<string, number>;
  requestsTotal: number;
  quotaEvents: Array<{ laneId: string; kind: string; at: number; text: string }>;
  finalGates: GateResult[];
  warnings: string[];
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  reportPath: string | null;
  error?: string;
}
