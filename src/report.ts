import type { TaskRow } from "./db.ts";
import type { RunSummary } from "./types.ts";
import { formatDuration } from "./util.ts";

function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 8) : "-";
}

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\n+/g, " ")
    .trim();
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

interface AggregatedTurn {
  model: string;
  role: string;
  turns: number;
  requests: number;
  input: number;
  output: number;
  reasoning: number;
  errors: number;
  durationMs: number;
}

export function generateMarkdownReport(summary: RunSummary, tasks: TaskRow[]): string {
  const lines: string[] = [];
  lines.push(`# Swarm run \`${summary.runId}\``);
  lines.push("");
  const statusLine =
    summary.status === "succeeded"
      ? "**Status:** succeeded"
      : summary.status === "planned"
        ? "**Status:** planned (dry run)"
        : summary.status === "interrupted"
          ? "**Status:** interrupted"
          : "**Status:** failed";
  lines.push(statusLine);
  lines.push("");
  lines.push(`**Goal:** ${esc(summary.goal)}`);
  lines.push("");
  lines.push(`**Duration:** ${formatDuration(summary.durationMs)}`);
  lines.push(`**Base branch:** \`${esc(summary.baseBranch)}\` (start \`${shortSha(summary.baseSha)}\`)`);
  if (summary.status !== "planned") {
    lines.push(
      `**Integration branch:** \`${esc(summary.integrationBranch)}\` (${summary.integrationSha ? `head \`${shortSha(summary.integrationSha)}\`` : "not created"})`,
    );
  }
  if (summary.mergedToBase) {
    lines.push(`**Autopilot:** merged into \`${esc(summary.baseBranch)}\` at \`${shortSha(summary.mergedBaseSha)}\``);
  } else if (summary.autopilotNote) {
    lines.push(`**Autopilot:** ${esc(summary.autopilotNote)}`);
  }
  if (summary.error) {
    lines.push("");
    lines.push(`**Failure reason:** ${esc(truncate(summary.error, 1200))}`);
  }
  lines.push("");
  lines.push(
    `**Tasks:** ${summary.tasksMerged}/${summary.tasksTotal} merged` +
      (summary.tasksFailed ? `, ${summary.tasksFailed} failed/blocked` : ""),
  );
  lines.push(`**Model requests:** ${summary.requestsTotal}`);
  lines.push("");

  lines.push("## Tasks");
  lines.push("");
  lines.push("| Task | Title | Status | Attempts | Model | Merge commit | Files |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const t of tasks) {
    let files: string[] = [];
    try {
      files = JSON.parse(t.files_json) as string[];
    } catch {
      files = [];
    }
    const fileList = files.length === 0 ? [] : files;
    lines.push(
      `| ${esc(t.id)} | ${esc(truncate(t.title, 70))} | ${esc(t.status)} | ${t.attempts} | ${esc(t.model ?? "-")} | ${esc(shortSha(t.merge_commit))} | ${fileList.length ? fileList.map(esc).join("<br>") : "-"} |`,
    );
  }
  lines.push("");

  const detailed = tasks.filter((t) => t.error || t.status === "failed" || t.status === "blocked");
  if (detailed.length > 0) {
    lines.push("### Task errors");
    lines.push("");
    for (const t of detailed) {
      lines.push(`- **${esc(t.id)}** (${esc(t.status)}): ${esc(truncate(t.error ?? "no details", 1500))}`);
    }
    lines.push("");
  }

  lines.push("## Models and requests");
  lines.push("");
  const aggregated = new Map<string, AggregatedTurn>();
  for (const turn of summary.turns) {
    const key = `${turn.model}\u0000${turn.role}`;
    let agg = aggregated.get(key);
    if (!agg) {
      agg = {
        model: turn.model,
        role: turn.role,
        turns: 0,
        requests: 0,
        input: 0,
        output: 0,
        reasoning: 0,
        errors: 0,
        durationMs: 0,
      };
      aggregated.set(key, agg);
    }
    agg.turns += 1;
    agg.requests += turn.requests;
    agg.input += turn.tokens.input;
    agg.output += turn.tokens.output;
    agg.reasoning += turn.tokens.reasoning;
    agg.errors += turn.status === "succeeded" ? 0 : 1;
    agg.durationMs += turn.durationMs;
  }
  if (aggregated.size === 0) {
    lines.push("_No model turns were executed._");
  } else {
    lines.push("| Model | Role | Turns | Requests | Input tokens | Output tokens | Failed turns | Duration |");
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const agg of aggregated.values()) {
      lines.push(
        `| ${esc(agg.model)} | ${esc(agg.role)} | ${agg.turns} | ${agg.requests} | ${agg.input} | ${agg.output} | ${agg.errors} | ${formatDuration(agg.durationMs)} |`,
      );
    }
    lines.push("");
    lines.push("_Requests are counted as assistant messages observed on each session (one per model generation step, including tool-call steps)._");
  }
  lines.push("");

  if (summary.quotaEvents.length > 0) {
    lines.push("## Quota events");
    lines.push("");
    lines.push("| Time | Lane | Kind | Detail |");
    lines.push("|---|---|---|---|");
    for (const ev of summary.quotaEvents) {
      const time = new Date(ev.at).toISOString().slice(11, 19);
      lines.push(`| ${time} | ${esc(ev.laneId)} | ${esc(ev.kind)} | ${esc(truncate(ev.text, 200))} |`);
    }
    lines.push("");
  }

  if (summary.finalGates.length > 0) {
    lines.push("## Final integration gates");
    lines.push("");
    lines.push("| Gate | Status | Exit | Duration | Command |");
    lines.push("|---|---|---|---|---|");
    for (const g of summary.finalGates) {
      lines.push(
        `| ${esc(g.name)} | ${esc(g.status)} | ${g.exitCode ?? "-"} | ${formatDuration(g.durationMs)} | \`${esc(truncate(g.command, 80))}\` |`,
      );
    }
    lines.push("");
    const failed = summary.finalGates.filter((g) => g.status === "failed");
    for (const g of failed) {
      lines.push(`### Failed gate: ${esc(g.name)}`);
      lines.push("```");
      lines.push(truncate(g.outputTail, 2500));
      lines.push("```");
      lines.push("");
    }
  }

  if (summary.warnings.length > 0) {
    lines.push("## Warnings");
    lines.push("");
    for (const w of summary.warnings) lines.push(`- ${esc(w)}`);
    lines.push("");
  }

  lines.push("## Reproduce");
  lines.push("");
  lines.push("```sh");
  lines.push(`swarm status --run ${summary.runId}`);
  lines.push(`swarm logs --run ${summary.runId}`);
  lines.push("```");
  lines.push("");
  return lines.join("\n");
}
