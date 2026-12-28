import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { FileChange } from "./glob.ts";
import { commandOutput, runProcess, type ProcessResult, truncateText } from "./util.ts";

export const SWARM_GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "opencode-free-swarm",
  GIT_AUTHOR_EMAIL: "swarm@local",
  GIT_COMMITTER_NAME: "opencode-free-swarm",
  GIT_COMMITTER_EMAIL: "swarm@local",
  GIT_TERMINAL_PROMPT: "0",
  GIT_EDITOR: "true",
};

export class GitError extends Error {
  constructor(
    message: string,
    public readonly result?: ProcessResult,
  ) {
    super(message);
    this.name = "GitError";
  }
}

export interface GitOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
  maxOutputBytes?: number;
}

export function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<ProcessResult> {
  return runProcess("git", args, {
    cwd,
    env: { ...process.env, ...SWARM_GIT_ENV, ...opts.env },
    timeoutMs: opts.timeoutMs ?? 120_000,
    signal: opts.signal,
    maxOutputBytes: opts.maxOutputBytes,
  });
}

async function gitOk(cwd: string, args: string[], opts: GitOptions = {}): Promise<string> {
  const res = await git(cwd, args, opts);
  if (res.code !== 0) {
    throw new GitError(`git ${args.join(" ")} failed: ${truncateText(commandOutput(res) || res.error || `exit ${res.code}`, 2400)}`, res);
  }
  return res.stdout.trim();
}

export async function repoRoot(dir: string): Promise<string> {
  return resolve(await gitOk(dir, ["rev-parse", "--show-toplevel"]));
}

export async function currentBranch(dir: string): Promise<string> {
  return gitOk(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

export async function headSha(dir: string): Promise<string> {
  return gitOk(dir, ["rev-parse", "HEAD"]);
}

export async function revParse(dir: string, ref: string): Promise<string | null> {
  const res = await git(dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (res.code !== 0) return null;
  const out = res.stdout.trim();
  return out || null;
}

export async function refExists(dir: string, ref: string): Promise<boolean> {
  const res = await git(dir, ["show-ref", "--verify", "--quiet", ref]);
  return res.code === 0;
}

export async function branchExists(dir: string, name: string): Promise<boolean> {
  return refExists(dir, `refs/heads/${name}`);
}

export async function isCleanTracked(dir: string): Promise<boolean> {
  const res = await git(dir, ["status", "--porcelain", "--untracked-files=no"]);
  if (res.code !== 0) throw new GitError(`git status failed: ${commandOutput(res)}`, res);
  return res.stdout.trim() === "";
}

export async function gitCommonDir(dir: string): Promise<string> {
  const out = await gitOk(dir, ["rev-parse", "--git-common-dir"]);
  return resolve(dir, out);
}

export async function ensureExclude(repoDir: string, patterns: string[]): Promise<string[]> {
  const common = await gitCommonDir(repoDir);
  const file = join(common, "info", "exclude");
  mkdirSync(dirname(file), { recursive: true });
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = existing.split("\n").map((l) => l.trim());
  const added: string[] = [];
  for (const pattern of patterns) {
    if (!lines.includes(pattern)) added.push(pattern);
  }
  if (added.length > 0) {
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    writeFileSync(file, existing + prefix + added.join("\n") + "\n");
  }
  return added;
}

export async function listFiles(dir: string, limit = 200): Promise<string[]> {
  const res = await git(dir, ["ls-files"]);
  if (res.code !== 0) return [];
  return res.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, limit);
}

export async function worktreeAdd(
  repoDir: string,
  worktreePath: string,
  branch: string,
  startPoint: string,
): Promise<void> {
  mkdirSync(dirname(worktreePath), { recursive: true });
  const res = await git(repoDir, ["worktree", "add", "-b", branch, worktreePath, startPoint]);
  if (res.code !== 0) {
    throw new GitError(`git worktree add failed: ${truncateText(commandOutput(res) || res.error || "", 2000)}`, res);
  }
}

export async function worktreeRemove(repoDir: string, worktreePath: string): Promise<void> {
  if (existsSync(worktreePath)) {
    await git(repoDir, ["worktree", "remove", "--force", worktreePath]);
  }
  await git(repoDir, ["worktree", "prune"]);
}

export async function branchDelete(repoDir: string, branch: string): Promise<void> {
  await git(repoDir, ["branch", "-D", branch]);
}

export async function stageAll(dir: string): Promise<ProcessResult> {
  return git(dir, ["add", "-A"]);
}

export async function hasStagedChanges(dir: string): Promise<boolean> {
  const res = await git(dir, ["diff", "--cached", "--quiet"]);
  return res.code === 1;
}

export async function hasMergeHead(dir: string): Promise<boolean> {
  return (await revParse(dir, "MERGE_HEAD")) !== null;
}

export interface CommitResult {
  committed: boolean;
  sha: string;
}

/**
 * Stage all changes and commit. In a merge conflict resolution state a merge
 * commit is always created (even if the resolved tree equals HEAD).
 */
export async function commitAll(dir: string, message: string): Promise<CommitResult> {
  const mergeHead = await hasMergeHead(dir);
  const staged = await stageAll(dir);
  if (staged.code !== 0) throw new GitError(`git add -A failed: ${commandOutput(staged)}`, staged);
  if (!mergeHead && !(await hasStagedChanges(dir))) {
    return { committed: false, sha: await headSha(dir) };
  }
  const res = await git(dir, ["commit", "--no-verify", "-m", message]);
  if (res.code !== 0) {
    throw new GitError(`git commit failed: ${truncateText(commandOutput(res) || res.error || "", 2000)}`, res);
  }
  return { committed: true, sha: await headSha(dir) };
}

export async function resetHardClean(dir: string, sha: string): Promise<void> {
  await gitOk(dir, ["reset", "--hard", sha]);
  await git(dir, ["clean", "-fd"]);
}

export interface NameStatus {
  status: string;
  path: string;
}

function parseNameStatus(stdout: string): NameStatus[] {
  const out: NameStatus[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const status = line.slice(0, tab).trim();
    const path = line.slice(tab + 1).trim();
    if (!path) continue;
    out.push({ status: status.charAt(0) || "M", path });
  }
  return out;
}

export async function changedFiles(dir: string, fromRef: string, toRef: string, opts: GitOptions = {}): Promise<FileChange[]> {
  const res = await git(dir, ["diff", "--name-status", "--no-renames", fromRef, toRef], opts);
  if (res.code !== 0) throw new GitError(`git diff --name-status failed: ${commandOutput(res)}`, res);
  return parseNameStatus(res.stdout);
}

/** Files in the staged index compared to `baseRef`. Call stageAll() first. */
export async function stagedChangedFiles(dir: string, baseRef: string, opts: GitOptions = {}): Promise<FileChange[]> {
  const res = await git(dir, ["diff", "--cached", "--name-status", "--no-renames", baseRef], opts);
  if (res.code !== 0) throw new GitError(`git diff --cached --name-status failed: ${commandOutput(res)}`, res);
  return parseNameStatus(res.stdout);
}

export async function stagedDiff(dir: string, baseRef: string, paths: string[], opts: GitOptions = {}): Promise<string> {
  const args = ["diff", "--cached", "--no-color", "--no-ext-diff", baseRef];
  if (paths.length > 0) args.push("--", ...paths);
  const res = await git(dir, args, { maxOutputBytes: 8 * 1024 * 1024, ...opts });
  if (res.code !== 0) throw new GitError(`git diff --cached failed: ${commandOutput(res)}`, res);
  return res.stdout;
}

export async function diffText(
  dir: string,
  fromRef: string,
  toRef: string,
  paths: string[] = [],
  opts: GitOptions = {},
): Promise<string> {
  const args = ["diff", "--no-color", "--no-ext-diff", fromRef, toRef];
  if (paths.length > 0) args.push("--", ...paths);
  const res = await git(dir, args, { maxOutputBytes: 8 * 1024 * 1024, ...opts });
  if (res.code !== 0) throw new GitError(`git diff failed: ${commandOutput(res)}`, res);
  return res.stdout;
}

export async function mergeRef(dir: string, ref: string, message: string, opts: GitOptions = {}): Promise<ProcessResult> {
  return git(dir, ["merge", "--no-ff", "-m", message, ref], opts);
}

export async function mergeAbort(dir: string): Promise<void> {
  await git(dir, ["merge", "--abort"]);
}

export async function conflictedFiles(dir: string): Promise<string[]> {
  const res = await git(dir, ["diff", "--name-only", "--diff-filter=U"]);
  if (res.code !== 0) return [];
  return res.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

export async function isAncestor(dir: string, ancestor: string, descendant: string): Promise<boolean> {
  const res = await git(dir, ["merge-base", "--is-ancestor", ancestor, descendant]);
  return res.code === 0;
}

export async function mergeFastForward(dir: string, ref: string): Promise<ProcessResult> {
  return git(dir, ["merge", "--ff-only", ref]);
}
