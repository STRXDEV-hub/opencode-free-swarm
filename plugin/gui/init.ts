// Swarm — OpenCode Desktop GUI plugin for opencode-free-swarm.
//
// Adds a Swarm panel (goal, lane/toggle options, Doctor / Plan / Run / Stop /
// Refresh, live run state, task list, event log, doctor + model probe results),
// a titlebar button and palette / slash commands. Everything runs through the
// external CLI (`bun <repo>/src/cli.ts ...`) with the panel's repository as cwd.
// Requires `capabilities = ["process"]` in plugin.toml.

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

type Json = Record<string, any>
type SwarmTab = "run" | "logs" | "doctor"

interface Snapshot {
  run: Json | null
  tasks: Json[]
  turns: Json[]
  lanes: Json[]
  summary: Json | null
}

interface SwarmSettings {
  lanes: number
  autopilot: boolean
  review: boolean
}

interface RepoState {
  dir: string
  lastSeenAt: number
  snapshot: Snapshot | null
  snapshotSig: string
  statusError: string | null
  events: Json[]
  eventsSig: string
  eventsError: string | null
  eventsRunId: string | null
  doctor: Json | null
  doctorError: string | null
  doctorAt: number | null
  probe: Json | null
  tab: SwarmTab
  op: string | null
  opLabel: string | null
  opError: string | null
  launching: boolean
  launchStartedAt: number
  launchError: string | null
  launchOutput: string
  sawRunning: boolean
  refreshing: boolean
  refreshPromise: Promise<void> | null
  lastRefreshAt: number
}

// ---------------------------------------------------------------------------
// Constants and tiny pure helpers
// ---------------------------------------------------------------------------

const SETTINGS_DEFAULT: SwarmSettings = { lanes: 2, autopilot: true, review: true }
const LANE_CHOICES = [1, 2, 3, 4, 6, 8]
const STATUS_TIMEOUT = 25
const LOG_TIMEOUT = 20
const DOCTOR_TIMEOUT = 60
const PROBE_TIMEOUT = 240
const PLAN_TIMEOUT = 300
const STOP_TIMEOUT = 40
const EVENT_LIMIT = 120
const LOG_SNIPPET_CHARS = 4000

const S_TITLE: UiTextProps = { size: 14, weight: "semibold", lineHeight: 18, color: "text-strong" }
const S_SECTION: UiTextProps = { size: 11, weight: "semibold", lineHeight: 14, color: "text-muted" }
const S_BODY: UiTextProps = { size: 12, lineHeight: 16, color: "text-base" }
const S_MED: UiTextProps = { size: 12, weight: "medium", lineHeight: 16, color: "text-strong" }
const S_SMALL: UiTextProps = { size: 11, lineHeight: 15, color: "text-muted" }
const S_MONO: UiTextProps = { size: 11, lineHeight: 15, mono: true, color: "text-weak" }

function clip(text: string, max: number): string {
  const s = String(text == null ? "" : text).trim()
  if (s.length <= max) return s
  return s.slice(0, max) + "…"
}

function firstLine(text: string): string {
  const line =
    String(text || "")
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0) || ""
  return clip(line, 180)
}

function lastNonEmptyLine(text: string): string {
  const lines = String(text || "").split("\n")
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (line) return line
  }
  return ""
}

function basename(path: string): string {
  const clean = String(path || "").replace(/[\\/]+$/, "")
  const parts = clean.split(/[\\/]/)
  return parts[parts.length - 1] || clean
}

function normalizeDir(dir: string): string {
  const s = String(dir || "").trim()
  if (s === "/") return s
  return s.replace(/[\\/]+$/, "")
}

function joinPath(base: string, ...parts: string[]): string {
  let out = String(base || "").replace(/[\\/]+$/, "")
  for (const part of parts) out += "/" + String(part).replace(/^[\\/]+/, "")
  return out
}

function parseJsonSafe(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function parseJsonLoose(text: string): any {
  const direct = parseJsonSafe(text)
  if (direct !== null) return direct
  const s = String(text || "")
  const start = s.indexOf("{")
  const end = s.lastIndexOf("}")
  if (start >= 0 && end > start) return parseJsonSafe(s.slice(start, end + 1))
  return null
}

function formatDuration(ms: number): string {
  if (!isFinite(ms) || ms < 0) return "-"
  if (ms < 1000) return `${Math.round(ms)}ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  const m = Math.floor(s / 60)
  const rem = Math.round(s % 60)
  return `${m}m ${rem}s`
}

function clockOf(ts: any): string {
  return typeof ts === "string" ? ts.slice(11, 19) : ""
}

function errText(err: any, fallback = "Command failed"): string {
  if (err == null) return fallback
  if (typeof err === "string") return clip(err, 1400) || fallback
  const parts: string[] = []
  if (typeof err.error === "string" && err.error.trim()) parts.push(err.error.trim())
  const out = typeof err.stderr === "string" ? err.stderr.trim() : ""
  const std = typeof err.stdout === "string" ? err.stdout.trim() : ""
  if (out) parts.push(out)
  else if (std && std.length <= 2000 && !/^[[{]/.test(std)) parts.push(std)
  let msg = parts.join("\n").trim()
  if (!msg && typeof err.message === "string" && err.message.trim()) msg = err.message.trim()
  if (!msg && err.timedOut) msg = "Command timed out"
  if (!msg) msg = err.code !== undefined ? `Exited with code ${err.code}` : fallback
  if (err.timedOut && !/timed out/i.test(msg)) msg = `Timed out waiting for the process. ${msg}`
  return clip(msg, 1400)
}

function launchFailureText(code: number | undefined, output: string): string {
  const text = clip(output || "", 1200)
  if (text) return text
  return `Swarm exited with code ${code === undefined ? "?" : code} before the run started.`
}

function normalizeSnapshot(raw: any): Snapshot {
  const run = raw && typeof raw.run === "object" && raw.run !== null ? (raw.run as Json) : null
  const tasks: Json[] = raw && Array.isArray(raw.tasks) ? raw.tasks : []
  const turns: Json[] = raw && Array.isArray(raw.turns) ? raw.turns : []
  const lanes: Json[] = raw && Array.isArray(raw.lanes) ? raw.lanes : []
  const summary: Json | null =
    raw && raw.summary && typeof raw.summary === "object"
      ? raw.summary
      : run && run.summary && typeof run.summary === "object"
        ? run.summary
        : null
  return { run, tasks, turns, lanes, summary }
}

function emptySnapshot(): Snapshot {
  return { run: null, tasks: [], turns: [], lanes: [], summary: null }
}

function createState(dir: string): RepoState {
  return {
    dir,
    lastSeenAt: Date.now(),
    snapshot: null,
    snapshotSig: "",
    statusError: null,
    events: [],
    eventsSig: "",
    eventsError: null,
    eventsRunId: null,
    doctor: null,
    doctorError: null,
    doctorAt: null,
    probe: null,
    tab: "run",
    op: null,
    opLabel: null,
    opError: null,
    launching: false,
    launchStartedAt: 0,
    launchError: null,
    launchOutput: "",
    sawRunning: false,
    refreshing: false,
    refreshPromise: null,
    lastRefreshAt: 0,
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default plugin.defineWindow((ctx) => {
  const Layout = ctx.GetService("Layout")
  const Process = ctx.GetService("Process")
  const Store = ctx.GetService("Store")
  const App = ctx.GetService("App")
  const Toast = ctx.GetService("Toast")

  // Plugin options: repoPath | cliPath | bunPath (opencode.json or package config).
  const rawOptions: Record<string, any> = {}
  try {
    const fromCtx = ctx.options as Record<string, any> | undefined
    if (fromCtx && typeof fromCtx === "object") {
      for (const key of Object.keys(fromCtx)) rawOptions[key] = fromCtx[key]
    }
    const extra = App.PluginOptions()
    if (extra && typeof extra === "object") {
      for (const key of Object.keys(extra)) {
        if (rawOptions[key] === undefined) rawOptions[key] = extra[key]
      }
    }
  } catch {
    /* options are optional */
  }
  function optionString(...keys: string[]): string | null {
    for (const key of keys) {
      const v = rawOptions[key]
      if (typeof v === "string" && v.trim()) return v.trim()
    }
    return null
  }
  const explicitCli = optionString("cliPath", "cli")
  const explicitRepo = optionString("repoPath", "repo")
  const explicitBun = optionString("bunPath", "bun")

  const settingsStore = Store.Value<SwarmSettings>("settings", { ...SETTINGS_DEFAULT })
  const changed = ctx.CreateSignal()
  const goalEditor = ctx.CreateEditor("")
  const states = new Map<string, RepoState>()
  let lastDir: string | null = null
  let disposed = false

  ctx.Disposing.Connect(() => {
    disposed = true
  })

  settingsStore.Changed.Connect(() => {
    changed.Fire()
  })

  function readSettings(): SwarmSettings {
    const raw: any = settingsStore.Get() || {}
    const lanes = Number(raw.lanes)
    return {
      lanes: LANE_CHOICES.indexOf(lanes) >= 0 ? lanes : SETTINGS_DEFAULT.lanes,
      autopilot: raw.autopilot !== false,
      review: raw.review !== false,
    }
  }

  function updateSettings(patch: Partial<SwarmSettings>): void {
    const next: SwarmSettings = Object.assign({}, readSettings(), patch)
    settingsStore.Set(next)
  }

  function getState(dir: string): RepoState {
    const key = normalizeDir(dir)
    let st = states.get(key)
    if (!st) {
      st = createState(key)
      states.set(key, st)
    }
    st.lastSeenAt = Date.now()
    return st
  }

  function routeDirectory(): string | null {
    try {
      const route = typeof App.Route === "function" ? App.Route() : null
      if (route && typeof route.directory === "string" && route.directory.trim()) {
        return normalizeDir(route.directory)
      }
    } catch {
      /* route may be unavailable on older hosts */
    }
    return null
  }

  function activeDir(): string | null {
    return routeDirectory() || lastDir
  }

  function isRunActive(st: RepoState): boolean {
    return !!(st.snapshot && st.snapshot.run && st.snapshot.run.status === "running")
  }

  // ---- CLI resolution and execution ---------------------------------------

  let bunResolution: { bun?: string; error?: string } | null = null
  let bunResolvePromise: Promise<{ bun?: string; error?: string }> | null = null
  let cliResolution: { cli?: string; bun?: string; error?: string } | null = null
  let cliResolvePromise: Promise<{ cli?: string; bun?: string; error?: string }> | null = null

  function missingCliError(detail?: string): string {
    const lines = ["Cannot locate opencode-free-swarm (src/cli.ts)."]
    if (detail) lines.push(detail)
    lines.push(
      'Set plugin option "repoPath" (or "cliPath") in opencode.json, or keep the checkout at ~/Projects/opencode-free-swarm.',
    )
    return lines.join(" ")
  }

  function missingBunError(detail?: string): string {
    const lines = ['Cannot run Bun (needed to start opencode-free-swarm).']
    if (detail) lines.push(detail)
    lines.push('Install Bun from https://bun.sh or set plugin option "bunPath" to the executable.')
    return lines.join(" ")
  }

  async function bunWorks(program: string): Promise<boolean> {
    try {
      const res = await Process.RunAsync({
        program,
        args: ["--version"],
        timeout: 8,
        env: { NO_COLOR: "1" },
      })
      return !!(res.ok && !res.error)
    } catch {
      return false
    }
  }

  async function resolveBun(force = false): Promise<{ bun?: string; error?: string }> {
    if (explicitBun) return { bun: explicitBun }
    if (!force && bunResolution) return bunResolution
    if (!force && bunResolvePromise) return bunResolvePromise
    bunResolvePromise = (async () => {
      // A menu-launched app often lacks ~/.bun/bin on PATH, so try common install paths too.
      if (await bunWorks("bun")) return { bun: "bun" }
      let home = ""
      try {
        const res = await Process.RunAsync({
          program: "sh",
          args: ["-c", 'printf "%s" "$HOME"'],
          timeout: 5,
          env: { NO_COLOR: "1" },
        })
        if (res.ok) home = (res.stdout || "").trim()
      } catch {
        /* sh may not exist (Windows) */
      }
      const candidates: string[] = []
      if (home) candidates.push(joinPath(home, ".bun", "bin", "bun"))
      candidates.push("/usr/local/bin/bun", "/usr/bin/bun", "/opt/homebrew/bin/bun")
      for (const candidate of candidates) {
        if (await bunWorks(candidate)) return { bun: candidate }
      }
      return { error: missingBunError('No "bun" executable was found on PATH or in common install folders.') }
    })()
    const result = await bunResolvePromise
    bunResolvePromise = null
    bunResolution = result
    return result
  }

  async function resolveCli(force = false): Promise<{ cli?: string; bun?: string; error?: string }> {
    const runtime = await resolveBun(force)
    if (!runtime.bun) return { error: missingBunError(runtime.error) }
    const bun = runtime.bun
    if (explicitCli) return { cli: explicitCli, bun }
    if (explicitRepo) return { cli: joinPath(explicitRepo, "src", "cli.ts"), bun }
    if (!force && cliResolution) return cliResolution
    if (!force && cliResolvePromise) return cliResolvePromise
    cliResolvePromise = (async () => {
      const script =
        'const fs=require("fs"),p=require("path"),os=require("os");' +
        'const c=[process.env.SWARM_CLI,process.env.SWARM_REPO?p.join(process.env.SWARM_REPO,"src","cli.ts"):"",' +
        'p.join(os.homedir(),"Projects","opencode-free-swarm","src","cli.ts"),p.join(os.homedir(),"opencode-free-swarm","src","cli.ts")].filter(Boolean);' +
        "const f=c.find(function(x){return fs.existsSync(x)});" +
        "if(f)process.stdout.write(f);"
      try {
        const res = await Process.RunAsync({
          program: bun,
          args: ["-e", script],
          timeout: 10,
          env: { NO_COLOR: "1" },
        })
        if (res.error) return { error: missingCliError(`Could not run "${bun}": ${res.error}`) }
        const found = (res.stdout || "").trim()
        if (res.ok && found) return { cli: found, bun }
        return { error: missingCliError(res.stderr ? clip(res.stderr, 300) : undefined) }
      } catch (err) {
        return { error: missingCliError(`Could not run "${bun}": ${errText(err)}`) }
      }
    })()
    const result = await cliResolvePromise
    cliResolvePromise = null
    cliResolution = result
    return result
  }

  async function runCli(dir: string, args: string[], timeoutSec: number, recheck = false): Promise<any> {
    const resolved = await resolveCli(recheck)
    if (!resolved.cli || !resolved.bun) {
      return {
        ok: false,
        code: undefined,
        stdout: "",
        stderr: "",
        error: resolved.error || missingCliError(),
        timedOut: false,
      }
    }
    try {
      return await Process.RunAsync({
        program: resolved.bun,
        args: [resolved.cli].concat(args),
        cwd: dir,
        timeout: timeoutSec,
        env: { NO_COLOR: "1", FORCE_COLOR: "0" },
      })
    } catch (err) {
      return { ok: false, code: undefined, stdout: "", stderr: "", error: errText(err), timedOut: false }
    }
  }

  // ---- Status, logs, doctor ------------------------------------------------

  function notifyFinished(st: RepoState, snap: Snapshot): void {
    const run = snap.run
    if (!run) return
    const status = String(run.status || "")
    const summary = snap.summary || {}
    const total =
      typeof summary.tasksTotal === "number"
        ? summary.tasksTotal
        : snap.tasks.length
    const merged =
      typeof summary.tasksMerged === "number"
        ? summary.tasksMerged
        : snap.tasks.filter((t) => t && t.status === "merged").length
    if (status === "succeeded") {
      let desc = `${merged}/${total} tasks merged`
      if (summary.mergedToBase) desc += ` · fast-forwarded ${summary.baseBranch || "base"}`
      else if (summary.autopilotNote) desc += ` · ${summary.autopilotNote}`
      Toast.Success("Swarm run finished", clip(desc, 240))
    } else if (status === "failed") {
      const reason = summary.error || run.error || "Open Logs for details."
      Toast.Error("Swarm run failed", firstLine(String(reason)))
    } else if (status === "interrupted") {
      Toast.Info("Swarm run stopped", `Run ${run.id} was interrupted.`)
    } else if (status === "planned") {
      Toast.Info("Swarm plan ready", `${total} task(s) planned.`)
    }
  }

  function applySnapshot(st: RepoState, snap: Snapshot): boolean {
    const sig = JSON.stringify(snap)
    if (sig === st.snapshotSig) return false
    const prev = st.snapshot
    const prevRun = prev ? prev.run : null
    const prevStatus = prevRun ? prevRun.status : null
    st.snapshot = snap
    st.snapshotSig = sig
    const run = snap.run
    const status = run ? run.status : null
    if (st.launching && status === "running") {
      st.launching = false
      st.sawRunning = true
      st.launchOutput = ""
    }
    if (prevStatus === "running" && status && status !== "running" && st.op !== "plan" && st.op !== "stop") {
      notifyFinished(st, snap)
    }
    return true
  }

  async function fetchLogs(st: RepoState): Promise<boolean> {
    const runId = st.snapshot && st.snapshot.run ? st.snapshot.run.id : null
    if (!runId) return false
    let dirty = false
    if (st.eventsRunId !== runId) {
      st.events = []
      st.eventsSig = ""
      st.eventsError = null
      st.eventsRunId = runId
      dirty = true
    }
    const res = await runCli(
      st.dir,
      ["logs", "--run", String(runId), "--json", "--events", String(EVENT_LIMIT)],
      LOG_TIMEOUT,
    )
    let events: Json[] = []
    let error: string | null = null
    if (res.ok) {
      for (const rawLine of String(res.stdout || "").split("\n")) {
        const line = rawLine.trim()
        if (!line) continue
        const ev = parseJsonSafe(line)
        if (ev && typeof ev === "object") events.push(ev as Json)
      }
    } else {
      const msg = `${res.stderr || ""} ${res.error || ""}`.trim()
      if (/no runs found|no events file/i.test(msg)) events = []
      else error = errText(res, "Could not read swarm logs")
    }
    const sig = JSON.stringify(events)
    if (st.eventsSig !== sig) {
      st.events = events
      st.eventsSig = sig
      dirty = true
    }
    if (st.eventsError !== error) {
      st.eventsError = error
      dirty = true
    }
    return dirty
  }

  async function doRefresh(st: RepoState, opts: { logs?: boolean; recheck?: boolean }): Promise<void> {
    try {
      const res = await runCli(st.dir, ["status", "--json"], STATUS_TIMEOUT, !!opts.recheck)
      let dirty = false
      const prev = st.snapshot
      const prevStatus = prev && prev.run ? prev.run.status : null
      let snap: Snapshot | null = null
      if (res.ok) {
        const parsed = parseJsonLoose(res.stdout)
        if (parsed && typeof parsed === "object") {
          snap = normalizeSnapshot(parsed)
        } else if (/no swarm runs|state\.db is missing/i.test(String(res.stdout || ""))) {
          // `status --json` prints a plain sentence (exit 0) when .swarm/state.db does not exist yet.
          snap = emptySnapshot()
        }
      }
      if (snap) {
        const hadError = st.statusError !== null
        st.statusError = null
        const changedSnap = applySnapshot(st, snap)
        dirty = changedSnap || hadError || dirty
      } else {
        const msg = errText(res, "Could not read swarm status")
        if (st.statusError !== msg) {
          st.statusError = msg
          dirty = true
        }
      }
      const cur = st.snapshot
      const run = cur ? cur.run : null
      const runId = run ? run.id : null
      const runStatus = run ? run.status : null
      // While a run is active, rebuild periodically so elapsed time stays fresh.
      if (runStatus === "running") dirty = true
      const needLogs =
        opts.logs === true ||
        (runId !== null && runId !== st.eventsRunId) ||
        runStatus === "running" ||
        prevStatus === "running"
      if (needLogs && runId) {
        if (await fetchLogs(st)) dirty = true
      } else if (!runId && (st.events.length > 0 || st.eventsRunId !== null || st.eventsError !== null)) {
        st.events = []
        st.eventsSig = ""
        st.eventsRunId = null
        st.eventsError = null
        dirty = true
      }
      st.lastRefreshAt = Date.now()
      if (dirty) changed.Fire()
    } catch (err) {
      const msg = errText(err, "Could not refresh swarm status")
      if (st.statusError !== msg) {
        st.statusError = msg
        changed.Fire()
      }
    }
  }

  function requestRefresh(st: RepoState, opts: { logs?: boolean; recheck?: boolean } = {}): Promise<void> {
    const run = () => doRefresh(st, opts)
    const next = (st.refreshPromise || Promise.resolve()).then(run, run)
    const tracked = next.then(
      () => undefined,
      () => undefined,
    )
    st.refreshPromise = tracked
    tracked.then(() => {
      if (st.refreshPromise === tracked) st.refreshPromise = null
    })
    return tracked
  }

  async function refreshNow(st: RepoState): Promise<void> {
    if (st.refreshing) return
    st.refreshing = true
    st.opError = null
    st.launchError = null
    st.lastSeenAt = Date.now()
    changed.Fire()
    try {
      if (!explicitCli && !explicitRepo) cliResolution = null
      if (!explicitBun) bunResolution = null
      await requestRefresh(st, { logs: true, recheck: true })
    } finally {
      st.refreshing = false
      changed.Fire()
    }
  }

  // ---- Actions -------------------------------------------------------------

  async function runOp(st: RepoState, name: string, label: string, fn: () => Promise<void>): Promise<void> {
    if (st.op) return
    st.op = name
    st.opLabel = label
    st.opError = null
    st.lastSeenAt = Date.now()
    changed.Fire()
    try {
      await fn()
    } catch (err) {
      st.opError = errText(err, `${name} failed`)
      Toast.Error(`Swarm ${name} failed`, firstLine(st.opError))
    } finally {
      st.op = null
      st.opLabel = null
      changed.Fire()
    }
  }

  function runDoctor(st: RepoState, probe: boolean): void {
    if (st.op) return
    if (probe && (st.launching || isRunActive(st))) {
      Toast.Info("Swarm", "Wait for the active run to finish before probing models.")
      return
    }
    st.tab = "doctor"
    st.doctorError = null
    if (probe) st.probe = null
    st.lastSeenAt = Date.now()
    changed.Fire()
    void runOp(
      st,
      probe ? "probe" : "doctor",
      probe ? "Probing models (starts one isolated lane and sends a tiny prompt)…" : "Running doctor checks…",
      async () => {
        const res = await runCli(
          st.dir,
          probe ? ["doctor", "--probe", "--json"] : ["doctor", "--json"],
          probe ? PROBE_TIMEOUT : DOCTOR_TIMEOUT,
        )
        const report = parseJsonLoose(res.stdout)
        if (report && typeof report === "object" && Array.isArray(report.checks)) {
          st.doctor = report
          st.doctorAt = Date.now()
          st.doctorError = null
          if (report.probe && typeof report.probe === "object") st.probe = report.probe
          const checks: Json[] = report.checks
          const fails = checks.filter((c) => c && c.status === "fail").length
          const warns = checks.filter((c) => c && c.status === "warn").length
          if (probe) {
            const p = st.probe
            if (p && p.ok) Toast.Success("Swarm model probe passed", `${Array.isArray(p.checks) ? p.checks.length : 0} model(s) replied`)
            else Toast.Error("Swarm model probe failed", firstLine(String((p && p.error) || "See the Doctor tab for details.")))
          } else if (!report.ok || fails > 0) {
            Toast.Error("Swarm doctor found problems", `${fails} check(s) failed`)
          } else if (warns > 0) {
            Toast.Info("Swarm doctor", `Checks passed with ${warns} warning(s)`)
          } else {
            Toast.Success("Swarm doctor", "All checks passed")
          }
        } else {
          const msg = errText(res, probe ? "Model probe failed" : "Doctor failed")
          st.doctorError = msg
          st.opError = msg
          Toast.Error(probe ? "Swarm model probe failed" : "Swarm doctor failed", firstLine(msg))
        }
      },
    )
  }

  function planGoal(st: RepoState): void {
    if (st.op || st.launching) return
    if (isRunActive(st)) {
      Toast.Info("Swarm", "A run is already active in this repository.")
      return
    }
    const goal = goalEditor.Text().trim()
    if (!goal) {
      st.opError = "Type a goal first."
      st.tab = "run"
      changed.Fire()
      goalEditor.Focus()
      return
    }
    st.lastSeenAt = Date.now()
    void runOp(st, "plan", "Planning (runs the planner lane; no task is executed)…", async () => {
      const settings = readSettings()
      const args = [
        "plan",
        goal,
        "--json",
        "--lanes",
        String(settings.lanes),
        settings.autopilot ? "--autopilot" : "--no-autopilot",
        settings.review ? "--review" : "--no-review",
      ]
      const res = await runCli(st.dir, args, PLAN_TIMEOUT)
      if (res.ok) {
        const summary = parseJsonLoose(res.stdout)
        const total = summary && typeof summary.tasksTotal === "number" ? summary.tasksTotal : null
        const bits = [`${total === null ? "Tasks" : `${total} task(s)`} planned`]
        if (summary && summary.runId) bits.push(String(summary.runId))
        Toast.Success("Swarm plan ready", bits.join(" · "))
      } else {
        st.opError = errText(res, "Plan failed")
        Toast.Error("Swarm plan failed", firstLine(st.opError))
      }
      await requestRefresh(st, { logs: true })
    })
  }

  function launchRun(st: RepoState): void {
    if (st.op || st.launching) return
    if (isRunActive(st)) {
      st.opError = "A run is already active in this repository."
      changed.Fire()
      return
    }
    const goal = goalEditor.Text().trim()
    if (!goal) {
      st.opError = "Type a goal first."
      changed.Fire()
      goalEditor.Focus()
      return
    }
    st.opError = null
    st.launchError = null
    st.launchOutput = ""
    st.sawRunning = false
    st.launching = true
    st.launchStartedAt = Date.now()
    st.lastSeenAt = Date.now()
    changed.Fire()
    void (async () => {
      try {
        const resolved = await resolveCli(false)
        if (!resolved.cli || !resolved.bun) {
          st.launching = false
          st.opError = resolved.error || missingCliError()
          changed.Fire()
          return
        }
        const settings = readSettings()
        const args = [
          resolved.cli,
          "run",
          goal,
          "--json",
          "--lanes",
          String(settings.lanes),
          settings.autopilot ? "--autopilot" : "--no-autopilot",
          settings.review ? "--review" : "--no-review",
        ]
        let handle: ProcessHandle
        try {
          handle = Process.Spawn({
            program: resolved.bun,
            args,
            cwd: st.dir,
            env: { NO_COLOR: "1", FORCE_COLOR: "0" },
            detached: true,
          })
        } catch (err) {
          st.launching = false
          st.opError = `Could not start swarm run: ${errText(err)}`
          changed.Fire()
          return
        }
        try {
          handle.Output.Connect((_stream, chunk) => {
            if (st.sawRunning) return
            st.launchOutput += chunk
            if (st.launchOutput.length > LOG_SNIPPET_CHARS) {
              st.launchOutput = st.launchOutput.slice(-LOG_SNIPPET_CHARS)
            }
          })
        } catch {
          /* output capture is best-effort */
        }
        // The main refresh loop may be sleeping its idle interval: poll promptly
        // until the new run shows up (or exits) so its live state appears at once.
        task.spawn(async () => {
          await task.wait(0.3)
          while (!disposed && !task.signal.aborted && st.launching) {
            await requestRefresh(st, { logs: false })
            if (!st.launching || disposed || task.signal.aborted) break
            await task.wait(0.6)
          }
        })
        task.spawn(async () => {
          let exit: ProcessExit | null = null
          try {
            exit = await handle.WaitAsync()
          } catch (err) {
            exit = { code: undefined, error: errText(err), timedOut: false, killed: false }
          }
          st.launching = false
          if (exit && !st.sawRunning) {
            if (exit.error) {
              st.launchError = `Could not start swarm run: ${exit.error}`
            } else if (exit.code !== undefined && exit.code !== 0 && exit.code !== 130) {
              st.launchError = launchFailureText(exit.code, st.launchOutput)
            }
          }
          await requestRefresh(st, { logs: true })
          if (st.launchError) Toast.Error("Swarm run failed to start", firstLine(st.launchError))
          changed.Fire()
        })
      } catch (err) {
        st.launching = false
        st.opError = errText(err, "Could not start swarm run")
        changed.Fire()
      }
    })()
  }

  function stopRun(st: RepoState): void {
    if (st.op) return
    if (st.launching) {
      Toast.Info("Swarm", "The run is still starting; try Stop again in a moment.")
      return
    }
    st.lastSeenAt = Date.now()
    void runOp(st, "stop", "Stopping run…", async () => {
      const res = await runCli(st.dir, ["stop"], STOP_TIMEOUT)
      if (res.ok) {
        const msg = lastNonEmptyLine(res.stdout) || "Stop requested."
        Toast.Info("Swarm stop", clip(msg, 200))
      } else {
        st.opError = errText(res, "Stop failed")
        Toast.Error("Swarm stop failed", firstLine(st.opError))
      }
      await requestRefresh(st, { logs: true })
    })
  }

  function openPanel(): void {
    try {
      Layout.OpenPanel("swarm")
    } catch (err) {
      Toast.Error("Swarm", errText(err, "Could not open the Swarm panel"))
    }
  }

  function withActiveState(fn: (st: RepoState) => void): void {
    const dir = activeDir()
    if (!dir) {
      Toast.Info("Swarm", "Open a project session first.")
      return
    }
    fn(getState(dir))
  }

  // ---- UI builders ---------------------------------------------------------

  function runStatusBadge(status: string | null): UiNode {
    if (!status) return ui.badge({ text: "no runs", variant: "neutral" })
    if (status === "running") return ui.badge({ text: "running", variant: "accent" })
    if (status === "succeeded") return ui.badge({ text: "succeeded", variant: "success" })
    if (status === "failed") return ui.badge({ text: "failed", variant: "danger" })
    if (status === "interrupted") return ui.badge({ text: "interrupted", variant: "warning" })
    if (status === "planned") return ui.badge({ text: "planned", variant: "subtle" })
    return ui.badge({ text: String(status), variant: "neutral" })
  }

  function taskStatusBadge(status: string): UiNode {
    if (status === "merged") return ui.badge({ text: status, variant: "success" })
    if (status === "failed" || status === "blocked") return ui.badge({ text: status, variant: "danger" })
    if (status === "running" || status === "merging" || status === "ready_to_merge") {
      return ui.badge({ text: status, variant: "accent" })
    }
    return ui.badge({ text: status || "pending", variant: "neutral" })
  }

  function checkIcon(status: string): UiNode {
    if (status === "pass") return ui.icon("circle-check", { size: 14, color: "status-success", shrink: false })
    if (status === "warn") return ui.icon("warning", { size: 14, color: "status-warning", shrink: false })
    return ui.icon("circle-x", { size: 14, color: "status-danger", shrink: false })
  }

  function errorBox(text: string, title?: string): UiNode {
    const children: UiNode[] = []
    if (title) {
      children.push(ui.text(title, { size: 12, weight: "semibold", lineHeight: 16, color: "status-danger-strong" }))
    }
    children.push(
      ui.text(text, { size: 11, lineHeight: 15, color: "text-base", wrap: true, selectable: true, w: "full" }),
    )
    return ui.frame(
      {
        w: "full",
        gap: 3,
        px: 10,
        py: 8,
        radius: 6,
        fill: "surface-1",
        border: "status-danger",
        borderWidth: 1,
      },
      children,
    )
  }

  function busyBox(label: string): UiNode {
    return ui.frame(
      {
        direction: "row",
        w: "full",
        gap: 8,
        px: 10,
        py: 8,
        align: "center",
        radius: 6,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
      },
      [
        ui.loader({ size: 14 }),
        ui.text(label, { ...S_SMALL, grow: 1, minW: 0, wrap: true, color: "text-muted" }),
      ],
    )
  }

  function countTasks(tasks: Json[]): { total: number; merged: number; failed: number; active: number } {
    let merged = 0
    let failed = 0
    let active = 0
    for (const t of tasks) {
      const s = t && t.status
      if (s === "merged") merged++
      else if (s === "failed" || s === "blocked") failed++
      else if (s === "running" || s === "merging" || s === "ready_to_merge") active++
    }
    return { total: tasks.length, merged, failed, active }
  }

  function taskRow(t: Json): UiNode {
    const id = String(t.id || "?")
    const title = String(t.title || "")
    const status = String(t.status || "pending")
    const meta: string[] = []
    if (t.attempts) meta.push(`attempt ${t.attempts}`)
    if (t.model) meta.push(String(t.model))
    if (Array.isArray(t.dependsOn) && t.dependsOn.length > 0) meta.push(`after ${t.dependsOn.join(", ")}`)
    return ui.frame(
      {
        w: "full",
        gap: 3,
        px: 8,
        py: 6,
        radius: 6,
        fill: "surface-2",
        border: "border-weak",
        borderWidth: 0.5,
      },
      [
        ui.row({ w: "full", gap: 6, align: "center", minW: 0 }, [
          ui.text(id, { ...S_MONO, color: "text-weak", shrink: false }),
          taskStatusBadge(status),
          ui.text(title, { ...S_MED, size: 12, grow: 1, minW: 0, truncate: true }),
        ]),
        meta.length > 0
          ? ui.text(meta.join(" · "), { ...S_SMALL, color: "text-weak", w: "full", truncate: true })
          : null,
        t.error
          ? ui.text(String(t.error).split("\n")[0] || "", {
              size: 11,
              lineHeight: 15,
              color: "status-danger-strong",
              wrap: true,
              w: "full",
              selectable: true,
            })
          : null,
      ],
    )
  }

  function buildHeader(st: RepoState): UiNode {
    const run = st.snapshot && st.snapshot.run ? st.snapshot.run : null
    const parts: string[] = [basename(st.dir) || st.dir]
    if (run && run.id) parts.push(String(run.id))
    if (run && run.base_branch) parts.push(`base ${run.base_branch}`)
    return ui.frame(
      {
        direction: "row",
        w: "full",
        gap: 8,
        px: 12,
        py: 10,
        align: "center",
        fill: "surface-1",
        border: "border-weak",
        borderSides: [0, 0, 1, 0],
      },
      [
        ui.icon("branch", { size: 16, color: "text-muted", shrink: false }),
        ui.col({ grow: 1, minW: 0, gap: 1 }, [
          ui.row({ w: "full", gap: 8, align: "center", minW: 0 }, [
            ui.text("Swarm", S_TITLE),
            runStatusBadge(run ? String(run.status || "") : null),
          ]),
          ui.text(parts.join(" · "), {
            size: 11,
            lineHeight: 14,
            color: "text-weak",
            truncate: true,
            w: "full",
          }),
        ]),
      ],
    )
  }

  function buildRunCard(run: Json, st: RepoState): UiNode {
    const tasks: Json[] = st.snapshot ? st.snapshot.tasks : []
    const summary: Json = (st.snapshot && st.snapshot.summary) || {}
    const counts = countTasks(tasks)
    const total = counts.total || (typeof summary.tasksTotal === "number" ? summary.tasksTotal : 0)
    const merged = counts.total ? counts.merged : typeof summary.tasksMerged === "number" ? summary.tasksMerged : 0
    const failed = counts.total ? counts.failed : typeof summary.tasksFailed === "number" ? summary.tasksFailed : 0
    const active = counts.active
    const pending = Math.max(0, total - merged - failed - active)
    const tone = failed > 0 ? "danger" : run.status === "succeeded" ? "success" : run.status === "interrupted" ? "warning" : "accent"
    const startedAt = Number(run.created_at) || 0
    const endAt = Number(run.finished_at) || (run.status === "running" ? Date.now() : Number(run.updated_at) || 0)
    const elapsed =
      run.status === "running" && typeof summary.durationMs === "number"
        ? Number(summary.durationMs)
        : startedAt && endAt
          ? Math.max(0, endAt - startedAt)
          : 0
    const children: UiNode[] = []
    children.push(
      ui.row({ w: "full", gap: 8, align: "center", minW: 0 }, [
        ui.text(`Run ${run.id || "?"}`, { ...S_MONO, grow: 1, minW: 0, truncate: true }),
        elapsed > 0 || run.status === "running"
          ? ui.text(formatDuration(elapsed), { ...S_SMALL, color: "text-muted", shrink: false })
          : null,
      ]),
    )
    children.push(
      ui.text(String(run.goal || summary.goal || ""), {
        ...S_BODY,
        wrap: true,
        maxLines: 5,
        w: "full",
        selectable: true,
      }),
    )
    if (total > 0) {
      children.push(
        ui.col({ w: "full", gap: 4 }, [
          ui.progressBar({ value: Math.min(merged, total), max: total, tone, height: 6 }),
          ui.row({ w: "full", gap: 10, wrap: true, align: "center" }, [
            ui.text(`Merged ${merged}/${total}`, { ...S_SMALL, color: "text-muted" }),
            active > 0 ? ui.text(`${active} active`, { ...S_SMALL, color: "text-interactive" }) : null,
            pending > 0 && run.status === "running"
              ? ui.text(`${pending} pending`, { ...S_SMALL, color: "text-muted" })
              : null,
            failed > 0 ? ui.text(`${failed} failed`, { ...S_SMALL, color: "status-danger-strong" }) : null,
          ]),
        ]),
      )
    } else if (run.status === "running") {
      children.push(
        ui.row({ gap: 6, align: "center" }, [
          ui.loader({ size: 12 }),
          ui.text("Planner is working on the task DAG…", { ...S_SMALL, color: "text-muted" }),
        ]),
      )
    }
    const metrics: string[] = []
    if (typeof summary.requestsTotal === "number") metrics.push(`Requests ${summary.requestsTotal}`)
    if (st.snapshot && st.snapshot.lanes.length > 0) metrics.push(`Lanes ${st.snapshot.lanes.length}`)
    if (Array.isArray(summary.quotaEvents) && summary.quotaEvents.length > 0) {
      metrics.push(`Quota events ${summary.quotaEvents.length}`)
    }
    if (Array.isArray(summary.warnings) && summary.warnings.length > 0) {
      metrics.push(`Warnings ${summary.warnings.length}`)
    }
    if (metrics.length > 0) {
      children.push(ui.text(metrics.join(" · "), { ...S_SMALL, color: "text-muted", w: "full", wrap: true }))
    }
    const lanes: Json[] = st.snapshot ? st.snapshot.lanes : []
    if (lanes.length > 0) {
      const laneBits = lanes.map((l) => {
        const bits: string[] = [String((l && l.id) || "lane")]
        if (l && l.port) bits.push(`:${l.port}`)
        if (l && l.pid) bits.push(`pid ${l.pid}`)
        if (l && l.stoppedAt) bits.push("stopped")
        return bits.join(" ")
      })
      children.push(
        ui.text(`Lanes: ${laneBits.join(" · ")}`, {
          ...S_MONO,
          size: 10,
          lineHeight: 14,
          color: "text-weak",
          w: "full",
          wrap: true,
          selectable: true,
        }),
      )
    }
    if (summary.mergedToBase) {
      const sha = summary.mergedBaseSha ? String(summary.mergedBaseSha).slice(0, 8) : ""
      children.push(
        ui.text(
          `Autopilot fast-forwarded ${summary.baseBranch || run.base_branch || "base"}${sha ? ` to ${sha}` : ""}`,
          { ...S_SMALL, color: "status-success", wrap: true, w: "full" },
        ),
      )
    } else if (summary.autopilotNote) {
      children.push(
        ui.text(`Autopilot: ${summary.autopilotNote}`, { ...S_SMALL, color: "text-muted", wrap: true, w: "full" }),
      )
    }
    const errLine = summary.error || run.error
    if (errLine) {
      children.push(
        ui.text(String(errLine), {
          size: 11,
          lineHeight: 15,
          color: "status-danger-strong",
          wrap: true,
          w: "full",
          selectable: true,
        }),
      )
    }
    if (summary.reportPath) {
      children.push(
        ui.text(String(summary.reportPath), {
          ...S_MONO,
          size: 10,
          lineHeight: 14,
          color: "text-faint",
          wrap: true,
          w: "full",
          selectable: true,
        }),
      )
    }
    return ui.frame(
      {
        w: "full",
        gap: 9,
        pad: 12,
        radius: 8,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
      },
      children,
    )
  }

  function buildRunTab(view: View, st: RepoState, settings: SwarmSettings): UiNode {
    const hasGoal = goalEditor.Text().trim().length > 0
    const opActive = !!st.op
    const run = st.snapshot && st.snapshot.run ? st.snapshot.run : null
    const active = !!(run && run.status === "running")
    const busyStart = opActive || st.launching || active
    const canStop = active && !opActive && !st.launching
    const children: UiNode[] = []

    children.push(
      ui.col({ w: "full", gap: 5 }, [
        ui.text("GOAL", S_SECTION),
        ui.field({
          editor: goalEditor,
          w: "full",
          minH: 76,
          multiline: true,
          placeholder: "Describe what the swarm should build. Be specific about files and tests.",
          onSubmit: view.Handler(() => {
            if (!busyStart && goalEditor.Text().trim()) launchRun(st)
          }),
        }),
      ]),
    )

    children.push(
      ui.row({ w: "full", gap: 10, align: "center", wrap: true }, [
        ui.select({
          w: 104,
          value: String(settings.lanes),
          options: LANE_CHOICES.map((n) => ({ value: String(n), label: `${n} lane${n === 1 ? "" : "s"}` })),
          disabled: opActive || st.launching,
          help: "Overrides lanes.count in .swarm/config.json for runs started here",
          onChange: view.Handler((ev) => {
            const n = Number(ev.value)
            if (LANE_CHOICES.indexOf(n) >= 0) updateSettings({ lanes: n })
          }),
        }),
        ui.checkbox({
          text: "Autopilot",
          checked: settings.autopilot,
          disabled: opActive || st.launching,
          help: "Merge the integration branch into the base branch when the run is green",
          onChange: view.Handler((ev) => updateSettings({ autopilot: !!ev.checked })),
        }),
        ui.checkbox({
          text: "Review",
          checked: settings.review,
          disabled: opActive || st.launching,
          help: "Run the independent reviewer pass on every task",
          onChange: view.Handler((ev) => updateSettings({ review: !!ev.checked })),
        }),
      ]),
    )

    children.push(
      ui.row({ w: "full", gap: 6, wrap: true, align: "center" }, [
        ui.button({
          text: "Doctor",
          icon: "shield",
          size: "small",
          variant: "neutral",
          disabled: opActive || st.launching,
          onPress: view.Handler(() => runDoctor(st, false)),
        }),
        ui.button({
          text: "Plan",
          icon: "checklist",
          size: "small",
          variant: "neutral",
          disabled: busyStart || !hasGoal,
          onPress: view.Handler(() => planGoal(st)),
        }),
        ui.button({
          text: "Run",
          icon: "arrow-right",
          size: "small",
          variant: "primary",
          disabled: busyStart || !hasGoal,
          onPress: view.Handler(() => launchRun(st)),
        }),
        ui.button({
          text: "Stop",
          icon: "stop",
          size: "small",
          variant: "danger",
          disabled: !canStop,
          onPress: view.Handler(() => stopRun(st)),
        }),
        ui.button({
          text: "Refresh",
          icon: "refresh",
          size: "small",
          variant: "ghost",
          loading: st.refreshing,
          disabled: opActive,
          onPress: view.Handler(() => {
            refreshNow(st)
          }),
        }),
      ]),
    )

    if (opActive || st.launching) {
      children.push(busyBox(st.op ? st.opLabel || `${st.op}…` : "Starting swarm run…"))
    }
    if (st.launchError) children.push(errorBox(st.launchError, "Run failed to start"))
    if (st.opError) children.push(errorBox(st.opError, "Last action failed"))
    if (st.statusError) children.push(errorBox(st.statusError, "Status unavailable"))

    if (run) {
      children.push(buildRunCard(run, st))
      const tasks: Json[] = st.snapshot ? st.snapshot.tasks : []
      if (tasks.length > 0) {
        children.push(ui.text(`TASKS · ${tasks.length}`, S_SECTION))
        children.push(ui.col({ w: "full", gap: 6 }, tasks.map((t) => taskRow(t))))
      }
    } else if (!st.statusError) {
      if (!st.snapshot) {
        children.push(
          ui.row({ gap: 8, align: "center" }, [
            ui.loader({ size: 14 }),
            ui.text("Loading status…", { ...S_SMALL, color: "text-muted" }),
          ]),
        )
      } else {
        children.push(
          ui.frame(
            {
              w: "full",
              gap: 6,
              pad: 12,
              radius: 8,
              fill: "surface-1",
              border: "border-weak",
              borderWidth: 1,
            },
            [
              ui.text("No swarm runs in this repository yet", {
                size: 13,
                weight: "medium",
                lineHeight: 18,
                color: "text-strong",
              }),
              ui.text(
                "Press Doctor to check the setup, Plan to see the task DAG without executing it, or Run to plan, execute, review and merge into the base branch. State lives in this repository's .swarm/ folder.",
                { ...S_SMALL, color: "text-muted", wrap: true, w: "full" },
              ),
            ],
          ),
        )
      }
    }

    return ui.col({ w: "full", grow: 1, minH: 0, scrollY: true, px: 12, py: 12, gap: 10 }, children)
  }

  function eventRow(ev: Json, index: number): UiNode {
    const clock = clockOf(ev.ts)
    const summary =
      typeof ev.summary === "string" && ev.summary.trim() ? ev.summary : String(ev.type || "event")
    const level = ev.level === "error" ? "error" : ev.level === "warn" ? "warn" : "info"
    const color = level === "error" ? "status-danger-strong" : level === "warn" ? "status-warning" : "text-base"
    const dot = level === "error" ? "status-danger" : level === "warn" ? "status-warning" : "text-faint"
    return ui.row({ key: `ev-${index}`, w: "full", gap: 6, align: "start" }, [
      ui.box({ w: 6, h: 6, radius: 3, mt: 5, fill: dot, shrink: false }),
      ui.text(clock, { ...S_MONO, size: 10, lineHeight: 15, color: "text-faint", w: 52, shrink: false }),
      ui.text(summary, { size: 11, lineHeight: 15, color, wrap: true, grow: 1, minW: 0, selectable: true }),
    ])
  }

  function buildLogsTab(view: View, st: RepoState): UiNode {
    const run = st.snapshot && st.snapshot.run ? st.snapshot.run : null
    const running = !!(run && run.status === "running")
    const bits: string[] = []
    if (st.eventsRunId) bits.push(`Run ${st.eventsRunId}`)
    bits.push(`${st.events.length} event${st.events.length === 1 ? "" : "s"}`)
    const rows: UiNode[] = st.events.map((ev, i) => eventRow(ev, i))
    return ui.col({ w: "full", grow: 1, minH: 0 }, [
      ui.row({ w: "full", px: 12, py: 8, gap: 8, align: "center", wrap: true, fill: "bg-base" }, [
        ui.text(bits.join(" · "), { ...S_SMALL, color: "text-muted", grow: 1, minW: 0, truncate: true }),
        running
          ? ui.row({ gap: 5, align: "center" }, [
              ui.loader({ size: 12 }),
              ui.text("live", { ...S_SMALL, color: "text-interactive" }),
            ])
          : null,
        ui.button({
          text: "Refresh",
          icon: "refresh",
          size: "small",
          variant: "ghost",
          loading: st.refreshing,
          disabled: !!st.op,
          onPress: view.Handler(() => {
            refreshNow(st)
          }),
        }),
      ]),
      st.eventsError ? ui.col({ w: "full", px: 12, pb: 8 }, [errorBox(st.eventsError, "Logs unavailable")]) : null,
      st.events.length === 0
        ? ui.col({ w: "full", px: 12, py: 14, gap: 4 }, [
            ui.text("No events yet", S_MED),
            ui.text("Events from the latest run appear here while it executes. Start a run or press Refresh.", {
              ...S_SMALL,
              wrap: true,
              w: "full",
            }),
          ])
        : ui.col(
            { w: "full", grow: 1, minH: 0, scrollY: true, stickBottom: true, px: 12, pb: 12, gap: 4 },
            rows,
          ),
    ])
  }

  function doctorCheckRow(c: Json): UiNode {
    const status = c && c.status ? String(c.status) : "fail"
    return ui.frame(
      {
        direction: "row",
        w: "full",
        gap: 8,
        px: 8,
        py: 6,
        radius: 6,
        align: "start",
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 0.5,
      },
      [
        checkIcon(status),
        ui.col({ gap: 1, grow: 1, minW: 0 }, [
          ui.text(String((c && c.name) || "check"), { ...S_MED, w: "full" }),
          ui.text(String((c && c.detail) || ""), {
            size: 11,
            lineHeight: 15,
            color: "text-muted",
            wrap: true,
            w: "full",
            selectable: true,
          }),
        ]),
      ],
    )
  }

  function buildDoctorTab(view: View, st: RepoState): UiNode {
    const children: UiNode[] = []
    const opBusy = !!st.op
    const runBusy = st.launching || isRunActive(st)

    children.push(
      ui.row({ w: "full", gap: 6, wrap: true, align: "center" }, [
        ui.button({
          text: "Doctor",
          icon: "shield",
          size: "small",
          variant: "neutral",
          loading: st.op === "doctor",
          disabled: opBusy || st.launching,
          onPress: view.Handler(() => runDoctor(st, false)),
        }),
        ui.button({
          text: "Probe models",
          icon: "flask",
          size: "small",
          variant: "neutral",
          loading: st.op === "probe",
          disabled: opBusy || runBusy,
          onPress: view.Handler(() => runDoctor(st, true)),
        }),
      ]),
    )

    if (st.op === "doctor" || st.op === "probe") {
      children.push(busyBox(st.opLabel || "Working…"))
    }
    if (st.doctorError) children.push(errorBox(st.doctorError, "Doctor failed"))

    const report = st.doctor
    if (report) {
      const checks: Json[] = Array.isArray(report.checks) ? report.checks : []
      const pass = checks.filter((c) => c && c.status === "pass").length
      const warn = checks.filter((c) => c && c.status === "warn").length
      const fail = checks.filter((c) => c && c.status === "fail").length
      children.push(
        ui.frame(
          {
            w: "full",
            gap: 6,
            pad: 12,
            radius: 8,
            fill: "surface-1",
            border: "border-weak",
            borderWidth: 1,
          },
          [
            ui.row({ w: "full", gap: 8, align: "center", wrap: true }, [
              ui.badge({
                text: report.ok ? "healthy" : "needs attention",
                variant: report.ok ? "success" : "danger",
              }),
              ui.text(`${pass} pass · ${warn} warn · ${fail} fail`, { ...S_SMALL, color: "text-muted" }),
            ]),
            report.configPath
              ? ui.text(String(report.configPath), {
                  ...S_MONO,
                  size: 10,
                  lineHeight: 14,
                  color: "text-faint",
                  wrap: true,
                  w: "full",
                  selectable: true,
                })
              : null,
          ],
        ),
      )
      children.push(ui.col({ w: "full", gap: 4 }, checks.map((c) => doctorCheckRow(c))))
    } else if (!st.doctorError && !st.op) {
      children.push(
        ui.text(
          "Doctor has not run yet. It checks Bun, Git, OpenCode, credentials, free-model privacy, lanes, the rotation guard and gates without changing your repository.",
          { ...S_SMALL, wrap: true, w: "full" },
        ),
      )
    }

    const probe = st.probe
    if (probe) {
      const pchecks: Json[] = Array.isArray(probe.checks) ? probe.checks : []
      const items: UiNode[] = []
      items.push(
        ui.row({ w: "full", gap: 8, align: "center" }, [
          ui.text("MODEL PROBE", { ...S_SECTION, grow: 1 }),
          ui.badge({ text: probe.ok ? "passed" : "failed", variant: probe.ok ? "success" : "danger" }),
        ]),
      )
      if (probe.error) {
        items.push(
          ui.text(String(probe.error), {
            size: 11,
            lineHeight: 15,
            color: "status-danger-strong",
            wrap: true,
            w: "full",
            selectable: true,
          }),
        )
      }
      const available =
        Array.isArray(probe.zeroRetentionAvailable) && probe.zeroRetentionAvailable.length > 0
          ? probe.zeroRetentionAvailable.join(", ")
          : "none"
      items.push(
        ui.text(`Models listed: ${probe.modelsFound === undefined ? "?" : probe.modelsFound} · zero-retention available: ${available}`, {
          ...S_SMALL,
          wrap: true,
          w: "full",
        }),
      )
      for (const c of pchecks) {
        items.push(
          ui.col(
            {
              w: "full",
              gap: 2,
              px: 8,
              py: 6,
              radius: 6,
              fill: "surface-1",
              border: "border-weak",
              borderWidth: 0.5,
            },
            [
              ui.row({ w: "full", gap: 6, align: "center" }, [
                checkIcon(c && c.ok ? "pass" : "fail"),
                ui.text(String((c && c.model) || "model"), { ...S_MONO, grow: 1, minW: 0, truncate: true }),
              ]),
              ui.text(String((c && c.detail) || ""), {
                size: 11,
                lineHeight: 15,
                color: "text-muted",
                wrap: true,
                w: "full",
                selectable: true,
              }),
            ],
          ),
        )
      }
      children.push(
        ui.frame(
          {
            w: "full",
            gap: 8,
            pad: 12,
            radius: 8,
            fill: "surface-1",
            border: "border-weak",
            borderWidth: 1,
          },
          items,
        ),
      )
    }

    return ui.col({ w: "full", grow: 1, minH: 0, scrollY: true, px: 12, py: 12, gap: 10 }, children)
  }

  function buildPanel(view: View, props: PanelProps, st: RepoState): UiNode {
    const run = st.snapshot && st.snapshot.run ? st.snapshot.run : null
    const settings = readSettings()
    const doctorFails =
      st.doctor && Array.isArray(st.doctor.checks)
        ? (st.doctor.checks as Json[]).filter((c) => c && c.status === "fail").length
        : 0
    const tabs = ui.tabs({
      w: "full",
      px: 8,
      value: st.tab,
      variant: "underline",
      size: "small",
      items: [
        { id: "run", label: "Run" },
        {
          id: "logs",
          label: "Logs",
          badge: st.events.length > 0 ? String(st.events.length) : undefined,
        },
        { id: "doctor", label: "Doctor", badge: doctorFails > 0 ? String(doctorFails) : undefined },
      ],
      onChange: view.Handler((ev) => {
        const next = ev.value
        if (next === "run" || next === "logs" || next === "doctor") {
          st.tab = next
          st.lastSeenAt = Date.now()
          changed.Fire()
          if (next === "logs") void requestRefresh(st, { logs: true })
        }
      }),
    })
    let body: UiNode
    if (st.tab === "logs") body = buildLogsTab(view, st)
    else if (st.tab === "doctor") body = buildDoctorTab(view, st)
    else body = buildRunTab(view, st, settings)
    // Keep a reference to the latest run in the header badge through buildHeader.
    void run
    return ui.col({ w: "full", h: "full", fill: "bg-base" }, [buildHeader(st), tabs, body])
  }

  // ---- Contributions -------------------------------------------------------

  ctx.AddPanel({
    id: "swarm",
    title: "Swarm",
    description: "Run and monitor opencode-free-swarm in this repository",
    icon: "branch",
    order: 40,
    render(view, props) {
      const dir = normalizeDir(props.directory || activeDir() || "")
      if (!dir) {
        return view.Memo("swarm-panel-nodir", `${changed.Version()}`, () =>
          ui.col({ w: "full", h: "full", px: 14, py: 14, gap: 8, fill: "bg-base" }, [
            ui.text("Swarm", S_TITLE),
            ui.text("Open a project session to control the swarm for that repository.", {
              ...S_SMALL,
              wrap: true,
              w: "full",
            }),
          ]),
        )
      }
      const st = getState(dir)
      lastDir = dir
      const version = [
        "swarm-panel",
        st.dir,
        props.width,
        changed.Version(),
        goalEditor.Version(),
        settingsStore.Version(),
      ].join("|")
      return view.Memo("swarm-panel", version, () => buildPanel(view, props, st))
    },
    onFocus(props) {
      if (!props.directory) return
      const st = getState(props.directory)
      void requestRefresh(st, { logs: true })
    },
  })

  ctx.AddTitlebarItem({
    id: "swarm",
    alwaysInTitlebar: true,
    show: () => {
      const base: TitlebarItemView = { label: "Swarm", icon: "branch", title: "Open Swarm panel" }
      const dir = activeDir()
      const st = dir ? states.get(normalizeDir(dir)) : undefined
      if (!st) return base
      const run = st.snapshot && st.snapshot.run ? st.snapshot.run : null
      const status = run ? String(run.status || "") : null
      if (st.launching || st.op) {
        return { label: "Swarm …", icon: "branch", title: st.opLabel || "Swarm is working…" }
      }
      if (status === "running") {
        const tasks: Json[] = st.snapshot ? st.snapshot.tasks : []
        const merged = tasks.filter((t) => t && t.status === "merged").length
        return {
          label: tasks.length > 0 ? `Swarm ${merged}/${tasks.length}` : "Swarm …",
          icon: "branch",
          title: `Swarm run ${run && run.id} is running — click to open`,
        }
      }
      if (status === "failed") {
        return { label: "Swarm !", icon: "branch", title: "Last swarm run failed — click to inspect" }
      }
      if (status === "interrupted") {
        return { label: "Swarm", icon: "branch", title: "Last swarm run was interrupted" }
      }
      if (status === "succeeded") {
        return {
          label: "Swarm",
          icon: "branch",
          title: `Last swarm run succeeded${run && run.id ? ` (${run.id})` : ""}`,
        }
      }
      return base
    },
    run: () => {
      openPanel()
      const dir = activeDir()
      if (dir) {
        const st = getState(dir)
        void requestRefresh(st, { logs: true })
      }
    },
  })

  ctx.AddCommand({
    id: "open",
    title: "Swarm: Open panel",
    description: "Open the Swarm control panel for the current repository",
    keywords: "swarm free models orchestrate worktree run plan doctor",
    slash: { name: "swarm" },
    run: (input?: string) => {
      const text = typeof input === "string" ? input.trim() : ""
      if (text) {
        goalEditor.SetText(text)
        const dir = activeDir()
        const st = dir ? getState(dir) : null
        if (st) {
          st.tab = "run"
          st.lastSeenAt = Date.now()
        }
        changed.Fire()
      }
      openPanel()
    },
  })

  ctx.AddCommand({
    id: "doctor",
    title: "Swarm: Doctor",
    description: "Check Bun, Git, OpenCode, credentials, free models, guard and gates",
    keywords: "swarm doctor health diagnostics check",
    run: () => {
      withActiveState((st) => {
        openPanel()
        runDoctor(st, false)
      })
    },
  })

  ctx.AddCommand({
    id: "plan",
    title: "Swarm: Plan goal",
    description: "Ask the planner for a task DAG without executing tasks",
    keywords: "swarm plan dry run tasks",
    run: () => {
      withActiveState((st) => {
        openPanel()
        if (!goalEditor.Text().trim()) {
          st.tab = "run"
          changed.Fire()
          goalEditor.Focus()
          Toast.Info("Swarm", "Type a goal in the Swarm panel first.")
          return
        }
        planGoal(st)
      })
    },
  })

  ctx.AddCommand({
    id: "run",
    title: "Swarm: Run goal",
    description: "Run the swarm on the goal typed in the Swarm panel",
    keywords: "swarm run start execute",
    run: () => {
      withActiveState((st) => {
        openPanel()
        if (!goalEditor.Text().trim()) {
          st.tab = "run"
          changed.Fire()
          goalEditor.Focus()
          Toast.Info("Swarm", "Type a goal in the Swarm panel first.")
          return
        }
        launchRun(st)
      })
    },
  })

  ctx.AddCommand({
    id: "stop",
    title: "Swarm: Stop run",
    description: "Stop the active swarm run and its lane servers",
    keywords: "swarm stop cancel abort",
    run: () => {
      withActiveState((st) => {
        stopRun(st)
      })
    },
  })

  ctx.AddCommand({
    id: "status",
    title: "Swarm: Status",
    description: "Show and refresh the latest swarm run status",
    keywords: "swarm status refresh state",
    run: () => {
      withActiveState((st) => {
        openPanel()
        st.tab = "run"
        changed.Fire()
        refreshNow(st)
      })
    },
  })

  ctx.AddCommand({
    id: "logs",
    title: "Swarm: Logs",
    description: "Show live run events from the Swarm panel",
    keywords: "swarm logs events output follow",
    run: () => {
      withActiveState((st) => {
        openPanel()
        st.tab = "logs"
        changed.Fire()
        refreshNow(st)
      })
    },
  })

  // ---- Lifecycle: route changes and polling --------------------------------

  if (App.RouteChanged && typeof App.RouteChanged.Connect === "function") {
    App.RouteChanged.Connect((route) => {
      const dir =
        route && typeof route.directory === "string" && route.directory.trim()
          ? normalizeDir(route.directory)
          : null
      if (dir) {
        const st = getState(dir)
        void requestRefresh(st, { logs: true })
      }
      changed.Fire()
    })
  }

  const initialDir = routeDirectory()
  if (initialDir) getState(initialDir)

  task.spawn(async () => {
    while (!disposed && !task.signal.aborted) {
      let fast = false
      try {
        const routed = routeDirectory()
        if (routed) getState(routed)
        const now = Date.now()
        for (const st of Array.from(states.values())) {
          const active = st.launching || !!st.op || isRunActive(st)
          const isRouted = routed !== null && st.dir === routed
          if (!active && !isRouted && now - st.lastSeenAt > 120000) continue
          await requestRefresh(st, { logs: false })
          if (st.launching || st.op || isRunActive(st)) fast = true
        }
      } catch (err) {
        if (!disposed) console.warn("swarm refresh loop:", err)
      }
      if (disposed || task.signal.aborted) break
      try {
        await task.wait(fast ? 1.5 : 6)
      } catch {
        break
      }
    }
  })
})
