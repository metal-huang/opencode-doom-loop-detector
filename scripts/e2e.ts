/**
 * Automated end-to-end verification against a real local `opencode serve` process.
 *
 * Why this script isolates `workspace/` and `runtime/` into separate sibling directories:
 * OpenCode takes git snapshots of the project workspace on every step. If `OPENCODE_DB`
 * (`e2e.db-wal`) or logs live inside the workspace directory, OpenCode emits non-empty
 * `session.step.ended.files` on every single step, triggering `filesChanged()` and wiping
 * Signal C before it can accumulate.
 *
 * Usage:
 *   pnpm run test:e2e
 *   KEEP_E2E_TMP=1 pnpm run test:e2e   # keep temp workspace/runtime for inspection
 */

import assert from "node:assert/strict"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

type StubStep =
  | { kind: "tool"; name: string; args: Record<string, unknown> }
  | { kind: "text"; text: string }

interface PermissionItem {
  id: string
  action: string
  resources?: string[]
  meta?: Record<string, unknown>
}

interface ExportMessage {
  id: string
  type: string
  text?: string
  time?: { created?: number; completed?: number }
  content?: Array<{
    type?: string
    name?: string
    text?: string
    state?: {
      status?: string
      output?: unknown
      metadata?: Record<string, unknown>
      error?: { type?: string; message?: string }
    }
  }>
}

interface SessionExport {
  info?: Record<string, unknown>
  messages: ExportMessage[]
}

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)))
const distBundle = join(repoRoot, "dist", "index.js")
const keepTmp = process.env.KEEP_E2E_TMP === "1"

if (!existsSync(distBundle)) {
  console.error(`[e2e] Missing built bundle at ${distBundle}. Run "pnpm run build" first.`)
  process.exit(1)
}

const opencodeBin = Bun.which("opencode")
if (!opencodeBin) {
  console.error('[e2e] "opencode" binary not found on PATH. Install opencode CLI to run real-host E2E.')
  process.exit(1)
}

function getFreePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response("ok") })
  const port = probe.port
  probe.stop(true)
  if (!port) throw new Error("Failed to allocate a free TCP port")
  return port
}

function runSync(cmd: string[], cwd: string, env?: Record<string, string>) {
  const proc = Bun.spawnSync(cmd, { cwd, env: env ?? process.env, stdout: "pipe", stderr: "pipe" })
  if (proc.exitCode !== 0) {
    throw new Error(
      `Command failed (${proc.exitCode}): ${cmd.join(" ")}\nstdout: ${proc.stdout.toString()}\nstderr: ${proc.stderr.toString()}`,
    )
  }
}

async function stopProcess(proc: Bun.Subprocess) {
  if (proc.exitCode !== null) return
  if (process.platform === "win32") {
    Bun.spawnSync(["taskkill", "/F", "/T", "/PID", String(proc.pid)], { stdout: "ignore", stderr: "ignore" })
    await Promise.race([proc.exited, Bun.sleep(3_000)])
    return
  }
  proc.kill("SIGTERM")
  await Promise.race([proc.exited, Bun.sleep(3_000)])
  if (proc.exitCode === null) {
    proc.kill("SIGKILL")
    await Promise.race([proc.exited, Bun.sleep(2_000)])
  }
}

function drainStream(stream: ReadableStream<Uint8Array> | number | null | undefined): () => string {
  let tail = ""
  if (stream && typeof stream !== "number") {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          tail += decoder.decode(value, { stream: true })
          if (tail.length > 16_384) tail = tail.slice(-16_384)
        }
      } catch {
        // Stream closed during shutdown
      } finally {
        reader.releaseLock()
      }
    })()
  }
  return () => tail
}

function formatSSE(step: StubStep): string {
  const chunk = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({
      id: "stub",
      object: "chat.completion.chunk",
      created: 0,
      model: "stub-model",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`

  if (step.kind === "tool") {
    return (
      chunk({ role: "assistant" }) +
      chunk({
        tool_calls: [
          {
            index: 0,
            id: `call_${crypto.randomUUID()}`,
            type: "function",
            function: { name: step.name, arguments: JSON.stringify(step.args) },
          },
        ],
      }) +
      chunk({}, "tool_calls") +
      "data: [DONE]\n\n"
    )
  }

  return (
    chunk({ role: "assistant" }) +
    chunk({ content: step.text }) +
    chunk({}, "stop") +
    "data: [DONE]\n\n"
  )
}

function extractText(msg: ExportMessage): string {
  const parts: string[] = []
  if (typeof msg.text === "string") parts.push(msg.text)
  for (const item of msg.content ?? []) {
    if (typeof item.text === "string") parts.push(item.text)
  }
  return parts.join("\n")
}

function findSyntheticReminders(exp: SessionExport): ExportMessage[] {
  return exp.messages.filter((m) => {
    const txt = extractText(m)
    return (
      m.type === "synthetic" ||
      txt.includes("<system-update>") ||
      txt.includes("<system-reminder>") ||
      txt.includes("byte-identical output") ||
      txt.includes("has failed 4 times in a row") ||
      txt.includes("stable alternating/cycle pattern")
    )
  })
}

function listToolParts(exp: SessionExport) {
  return exp.messages
    .filter((m) => m.type === "assistant")
    .flatMap((m) => (m.content ?? []).filter((c) => c.type === "tool"))
}

// 1. Set up isolated temp workspace (clean git repo) and sibling runtime directory.
const tmpRoot = join(tmpdir(), `opencode-doom-loop-e2e-${process.pid}-${Date.now()}`)
const workspaceDir = join(tmpRoot, "workspace")
const runtimeDir = join(tmpRoot, "runtime")
const configDir = join(runtimeDir, "config")
const pluginsDir = join(configDir, "plugins")
const pluginStageDir = join(runtimeDir, "plugin")
const homeDir = join(runtimeDir, "home")
const xdgData = join(runtimeDir, "xdg-data")
const xdgCache = join(runtimeDir, "xdg-cache")
const xdgState = join(runtimeDir, "xdg-state")
const dbPath = join(runtimeDir, "e2e.db")

let activeScript: StubStep[] = []
let scriptCursor = 0
let stubRequests = 0
let stubRequestBodies: string[] = []

function loadScript(steps: StubStep[]) {
  activeScript = steps
  scriptCursor = 0
  stubRequestBodies = []
}

let stubServer: ReturnType<typeof Bun.serve> | undefined
let serverProc: Bun.Subprocess | undefined
let serverBase = ""
let authHeader = ""
let stubPort = 0
let serverPort = 0
let getStdoutTail: () => string = () => ""
let getStderrTail: () => string = () => ""

function setupEnvironment() {
  for (const dir of [workspaceDir, runtimeDir, configDir, pluginsDir, join(pluginStageDir, "dist"), homeDir, xdgData, xdgCache, xdgState]) {
    mkdirSync(dir, { recursive: true })
  }

  const readmeContent = "hello doom loop e2e\n"
  writeFileSync(join(workspaceDir, "README.md"), readmeContent, "utf8")
  writeFileSync(join(workspaceDir, "alpha.txt"), "alpha\n", "utf8")
  writeFileSync(join(workspaceDir, "beta.txt"), "beta\n", "utf8")
  runSync(["git", "init", "-q"], workspaceDir)
  runSync(["git", "config", "user.name", "e2e-bot"], workspaceDir)
  runSync(["git", "config", "user.email", "e2e@example.invalid"], workspaceDir)
  runSync(["git", "add", "README.md", "alpha.txt", "beta.txt"], workspaceDir)
  runSync(["git", "commit", "-q", "-m", "init"], workspaceDir)

  // Stage a clean plugin directory containing ONLY package.json + dist/index.js (no node_modules),
  // verifying that the compiled bundle loads exclusively via host-provided runtime modules
  // (`effect` and `@opencode/plugin`) without touching the global opencode npm cache.
  copyFileSync(join(repoRoot, "package.json"), join(pluginStageDir, "package.json"))
  copyFileSync(distBundle, join(pluginStageDir, "dist", "index.js"))

  // 2. Start in-process OpenAI-compatible stub model server on a free port.
  stubServer = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response("ok")
      stubRequests += 1
      const reqBody = await req.text().catch(() => "")
      stubRequestBodies.push(reqBody)
      const step = activeScript[scriptCursor] ?? { kind: "text", text: "stub-exhausted" }
      if (scriptCursor < activeScript.length) scriptCursor += 1
      return new Response(formatSSE(step), {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })

  assert.ok(stubServer.port, "stub server failed to bind")
  stubPort = stubServer.port

  writeFileSync(
    join(configDir, "opencode.jsonc"),
    JSON.stringify(
      {
        plugins: [pluginStageDir],
        provider: {
          stub: {
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: `http://127.0.0.1:${stubPort}/v1` },
            models: { "stub-model": {} },
          },
        },
        model: "stub/stub-model",
      },
      null,
      2,
    ),
    "utf8",
  )

  // 3. Spawn real `opencode serve` against workspaceDir with all runtime state outside workspaceDir.
  serverPort = getFreePort()
  const password = `e2e_${crypto.randomUUID().replace(/-/g, "")}`
  serverBase = `http://127.0.0.1:${serverPort}`
  authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`

  const childEnv: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    ),
    OPENCODE_DB: dbPath,
    OPENCODE_CONFIG_DIR: configDir,
    OPENCODE_TEST_HOME: homeDir,
    OPENCODE_SERVER_PASSWORD: password,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
    XDG_STATE_HOME: xdgState,
  }

  const serverCmd =
    process.platform === "win32" && /\.(cmd|bat)$/i.test(opencodeBin!)
      ? ["cmd", "/c", opencodeBin!, "serve", "--hostname", "127.0.0.1", "--port", String(serverPort)]
      : [opencodeBin!, "serve", "--hostname", "127.0.0.1", "--port", String(serverPort)]

  serverProc = Bun.spawn(serverCmd, {
    cwd: workspaceDir,
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
  })
  getStdoutTail = drainStream(serverProc.stdout)
  getStderrTail = drainStream(serverProc.stderr)
}

async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(serverBase + path, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: authHeader,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`${method} ${path} -> HTTP ${res.status}: ${text}`)
  }
  return text ? (JSON.parse(text) as T) : (undefined as T)
}

async function waitForServerReady(timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    if (serverProc && serverProc.exitCode !== null) {
      throw new Error(
        `opencode serve exited early (${serverProc.exitCode})\nstdout:\n${getStdoutTail()}\nstderr:\n${getStderrTail()}`,
      )
    }
    try {
      await api("GET", `/api/session?directory=${encodeURIComponent(workspaceDir)}`)
      return
    } catch (e) {
      lastErr = e
      await Bun.sleep(250)
    }
  }
  throw new Error(`Timed out waiting for opencode serve: ${String(lastErr)}`)
}

async function createSession(id: string, title: string) {
  const created = await api<{ data: { id: string } }>("POST", "/api/session", {
    id,
    title,
    location: { directory: workspaceDir },
  })
  return created.data.id
}

async function sendPrompt(sessionID: string, text: string) {
  await api("POST", `/api/session/${sessionID}/prompt`, { text, resume: true })
}

async function exportSession(sessionID: string): Promise<SessionExport> {
  const res = await api<{ data: SessionExport }>("GET", `/api/experimental/session/${sessionID}/export`)
  return res.data
}

async function getPendingPermissions(sessionID: string): Promise<PermissionItem[]> {
  const res = await api<{ data: PermissionItem[] }>("GET", `/api/session/${sessionID}/permission`)
  return res.data ?? []
}

async function replyPermission(
  sessionID: string,
  permissionID: string,
  decision: "once" | "always" | "reject",
  message?: string,
) {
  await api("POST", `/api/session/${sessionID}/permission/${permissionID}/reply`, {
    decision,
    ...(message === undefined ? {} : { message }),
  })
}

async function waitForPermission(sessionID: string, timeoutMs = 25_000): Promise<PermissionItem> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const pending = await getPendingPermissions(sessionID)
    if (pending.length > 0) return pending[0]
    await Bun.sleep(150)
  }
  const exp = await exportSession(sessionID).catch(() => null)
  const summary = (exp?.messages ?? []).map((m) => ({
    id: m.id,
    type: m.type,
    text: extractText(m).slice(0, 120),
    tools: (m.content ?? []).filter((c) => c.type === "tool").map((c) => ({ name: c.name, status: c.state?.status, err: c.state?.error?.message })),
  }))
  throw new Error(
    `Timed out waiting for pending permission on ${sessionID}. messages=${exp?.messages.length ?? "unknown"}, stubRequests=${stubRequests}\nsummary=${JSON.stringify(summary, null, 2)}`,
  )
}

async function waitForAssistantMarker(sessionID: string, marker: string, timeoutMs = 25_000): Promise<SessionExport> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const pending = await getPendingPermissions(sessionID)
    if (pending.length > 0) {
      throw new Error(`Unexpected pending permission while waiting for "${marker}": ${JSON.stringify(pending)}`)
    }
    const exp = await exportSession(sessionID)
    const found = exp.messages.some(
      (m) => m.type === "assistant" && typeof m.time?.completed === "number" && extractText(m).includes(marker),
    )
    if (found) {
      // Allow session.step.ended event handlers to settle cleanly
      await Bun.sleep(250)
      return await exportSession(sessionID)
    }
    await Bun.sleep(150)
  }
  const exp = await exportSession(sessionID).catch(() => null)
  throw new Error(
    `Timed out waiting for assistant marker "${marker}" on ${sessionID}. messages=${exp?.messages.length ?? "unknown"}`,
  )
}

function repeatTool(count: number, name: string, args: Record<string, unknown>): StubStep[] {
  return Array.from({ length: count }, () => ({ kind: "tool" as const, name, args }))
}

async function runScenarios() {
  console.log(`[e2e] Starting real-host E2E (stub :${stubPort}, opencode :${serverPort})`)
  console.log(`[e2e] workspace=${workspaceDir}`)
  console.log(`[e2e] runtime=${runtimeDir}`)

  await waitForServerReady()
  console.log("[e2e] opencode serve ready")

  // ---------------------------------------------------------------------------
  // Scenario 1: Signal A baseline (identical successful read calls)
  // ---------------------------------------------------------------------------
  {
    const sid = await createSession("ses_e2e_signal_a", "E2E Signal A")
    loadScript([
      ...repeatTool(7, "read", { path: "README.md" }),
      { kind: "text", text: "signal-a-done" },
    ])
    await sendPrompt(sid, "read README repeatedly")

    const perm = await waitForPermission(sid)
    assert.equal(perm.action, "doom_loop", `Signal A expected doom_loop action, got ${perm.action}`)
    const res = perm.resources?.[0] ?? ""
    assert.match(res, /^read:[0-9a-f]{16}$/, `Signal A expected unsuffixed resource read:<sigHash>, got ${res}`)

    await replyPermission(sid, perm.id, "once")
    const exp = await waitForAssistantMarker(sid, "signal-a-done")

    const reminders = findSyntheticReminders(exp)
    const aReminders = reminders.filter((m) => extractText(m).includes("byte-identical output 3 times in a row"))
    assert.equal(aReminders.length, 1, `Expected exactly 1 Signal A reminder, got ${aReminders.length}`)

    const tools = listToolParts(exp)
    assert.equal(tools.length, 7, `Expected 7 read calls in Signal A scenario, got ${tools.length}`)
    for (const t of tools) {
      assert.equal(t.state?.status, "completed")
      const out = JSON.stringify(t.state?.output ?? "")
      assert.ok(!out.includes("system-reminder"), "Original tool output must not be mutated with reminder text")
    }
    console.log(`[PASS] 1/7 Signal A baseline (resource=${res}, reminders=${aReminders.length}, calls=${tools.length})`)
  }

  // ---------------------------------------------------------------------------
  // Scenario 2: Signal C baseline (repeated identical failures in one turn)
  // ---------------------------------------------------------------------------
  {
    const sid = await createSession("ses_e2e_signal_c_base", "E2E Signal C Baseline")
    loadScript([
      ...repeatTool(7, "read", { path: "missing-baseline.txt" }),
      { kind: "text", text: "signal-c-base-done" },
    ])
    await sendPrompt(sid, "read missing file repeatedly")

    const perm = await waitForPermission(sid)
    assert.equal(perm.action, "doom_loop", `Signal C expected doom_loop action, got ${perm.action}`)
    const res = perm.resources?.[0] ?? ""
    assert.match(res, /^read:[0-9a-f]{16}:c$/, `Signal C expected resource read:<sigHash>:c, got ${res}`)

    await replyPermission(sid, perm.id, "once")
    const exp = await waitForAssistantMarker(sid, "signal-c-base-done")

    const cReminders = findSyntheticReminders(exp).filter((m) =>
      extractText(m).includes("The read tool has failed 4 times in a row with the same error."),
    )
    assert.equal(cReminders.length, 1, `Expected exactly 1 Signal C reminder, got ${cReminders.length}`)

    const tools = listToolParts(exp)
    assert.equal(tools.length, 7, `Expected 7 failed read calls, got ${tools.length}`)
    for (const t of tools) {
      assert.equal(t.state?.status, "error")
      assert.ok(
        !(t.state?.error?.message ?? "").includes("system-reminder"),
        "Original tool error must not be mutated with reminder text",
      )
    }
    console.log(`[PASS] 2/7 Signal C baseline (resource=${res}, reminders=${cReminders.length}, calls=${tools.length})`)
  }

  // ---------------------------------------------------------------------------
  // Scenario 3: Signal C cross-3-segment sliding window (Auto-resume type:"user")
  // Turn 1: 3 failures -> Turn 2 (user msg #2): 2 failures (4th fires soft C)
  // -> Turn 3 (user msg #3): 2 emissions (6th failure + 7th triggers :c ask)
  // ---------------------------------------------------------------------------
  {
    const sid = await createSession("ses_e2e_signal_c_window", "E2E Signal C 3-Segment Window")

    // Segment 1 (user msg #1): 3 failures, then end turn
    loadScript([
      ...repeatTool(3, "read", { path: "missing-window.txt" }),
      { kind: "text", text: "window-seg-1-done" },
    ])
    await sendPrompt(sid, "attempt 1")
    const exp1 = await waitForAssistantMarker(sid, "window-seg-1-done")
    assert.equal(findSyntheticReminders(exp1).length, 0, "Segment 1 (3 failures) must not trigger Signal C reminder yet")

    // Segment 2 (user msg #2, simulating unmarked Auto-resume prompt): 2 failures (cumulative 5; #4 fires soft C)
    loadScript([
      ...repeatTool(2, "read", { path: "missing-window.txt" }),
      { kind: "text", text: "window-seg-2-done" },
    ])
    await sendPrompt(sid, "auto-resume continue 1")
    const exp2 = await waitForAssistantMarker(sid, "window-seg-2-done")
    const cRem2 = findSyntheticReminders(exp2).filter((m) =>
      extractText(m).includes("The read tool has failed 4 times in a row with the same error."),
    )
    assert.equal(cRem2.length, 1, `Expected Signal C soft reminder across user msg #2, got ${cRem2.length}`)

    // Segment 3 (user msg #3, 2nd Auto-resume prompt): 6th failure + 7th emission -> :c doom_loop ask
    loadScript([
      ...repeatTool(2, "read", { path: "missing-window.txt" }),
      { kind: "text", text: "window-seg-3-done" },
    ])
    await sendPrompt(sid, "auto-resume continue 2")

    const perm = await waitForPermission(sid)
    assert.equal(perm.action, "doom_loop")
    const res = perm.resources?.[0] ?? ""
    assert.match(res, /^read:[0-9a-f]{16}:c$/, `Cross-turn Signal C expected :c resource, got ${res}`)

    await replyPermission(sid, perm.id, "once")
    const exp3 = await waitForAssistantMarker(sid, "window-seg-3-done")
    const userCount = exp3.messages.filter((m) => m.type === "user").length
    assert.equal(userCount, 3, `Expected 3 user messages in cross-turn session, got ${userCount}`)
    console.log(`[PASS] 3/7 Signal C cross-3-segment window (users=${userCount}, resource=${res}, cReminders=${cRem2.length})`)
  }

  // ---------------------------------------------------------------------------
  // Scenario 4: Signal C eviction boundary (3rd subsequent user message evicts turn 1)
  // Turn 1: 3 failures -> Turn 2: noop -> Turn 3: noop -> Turn 4: 3 failures
  // Turn 1 must be evicted at Turn 4, so cumulative window count is 3 (0 reminders, 0 asks).
  // ---------------------------------------------------------------------------
  {
    const sid = await createSession("ses_e2e_signal_c_evict", "E2E Signal C Eviction")

    loadScript([
      ...repeatTool(3, "read", { path: "missing-evict.txt" }),
      { kind: "text", text: "evict-seg-1-done" },
    ])
    await sendPrompt(sid, "turn 1 failures")
    await waitForAssistantMarker(sid, "evict-seg-1-done")

    loadScript([{ kind: "text", text: "evict-seg-2-done" }])
    await sendPrompt(sid, "turn 2 chatter")
    await waitForAssistantMarker(sid, "evict-seg-2-done")

    loadScript([{ kind: "text", text: "evict-seg-3-done" }])
    await sendPrompt(sid, "turn 3 chatter")
    await waitForAssistantMarker(sid, "evict-seg-3-done")

    // Turn 4: 3 user messages have arrived since Turn 1 -> Turn 1 is evicted!
    loadScript([
      ...repeatTool(3, "read", { path: "missing-evict.txt" }),
      { kind: "text", text: "evict-seg-4-done" },
    ])
    await sendPrompt(sid, "turn 4 fresh failures")
    const exp4 = await waitForAssistantMarker(sid, "evict-seg-4-done")

    const reminders = findSyntheticReminders(exp4)
    assert.equal(
      reminders.length,
      0,
      `Turn 1 must have been evicted by Turn 4; expected 0 reminders, got ${reminders.length}`,
    )
    const pending = await getPendingPermissions(sid)
    assert.equal(pending.length, 0, "Expected 0 pending permissions after eviction")
    const userCount = exp4.messages.filter((m) => m.type === "user").length
    assert.equal(userCount, 4, `Expected 4 user messages, got ${userCount}`)
    console.log(`[PASS] 4/7 Signal C eviction boundary (users=${userCount}, reminders=0, pending=0)`)
  }

  // ---------------------------------------------------------------------------
  // Scenario 5: Signal D short-output cycle (6 alternating 1-line outputs, all distinct inputs)
  // Every glob input is distinct so Signal A never triggers; 3 periods of period 2 triggers
  // exactly 1 Signal D soft reminder and 0 doom_loop permission asks.
  // ---------------------------------------------------------------------------
  {
    const sid = await createSession("ses_e2e_signal_d_cycle", "E2E Signal D Cycle")
    loadScript([
      { kind: "tool", name: "glob", args: { pattern: "alpha.txt" } },
      { kind: "tool", name: "glob", args: { pattern: "beta.txt" } },
      { kind: "tool", name: "glob", args: { pattern: "alph?.txt" } },
      { kind: "tool", name: "glob", args: { pattern: "bet?.txt" } },
      { kind: "tool", name: "glob", args: { pattern: "alpha.*" } },
      { kind: "tool", name: "glob", args: { pattern: "beta.*" } },
      { kind: "text", text: "signal-d-done" },
    ])
    await sendPrompt(sid, "alternate short glob queries")

    const exp = await waitForAssistantMarker(sid, "signal-d-done")
    const reminders = findSyntheticReminders(exp)
    const dReminders = reminders.filter((m) =>
      extractText(m).includes("stable alternating/cycle pattern"),
    )
    const aReminders = reminders.filter((m) =>
      extractText(m).includes("byte-identical output"),
    )
    assert.equal(dReminders.length, 1, `Expected exactly 1 Signal D reminder, got ${dReminders.length}`)
    assert.equal(aReminders.length, 0, `Signal D scenario must not trigger Signal A, got ${aReminders.length}`)
    const pending = await getPendingPermissions(sid)
    assert.equal(pending.length, 0, "Signal D must stay soft-steer only (0 pending permissions)")
    const tools = listToolParts(exp)
    assert.equal(tools.length, 6, `Expected 6 glob calls in Signal D scenario, got ${tools.length}`)
    console.log(`[PASS] 5/7 Signal D short-output cycle (reminders=${dReminders.length}, aReminders=0, calls=${tools.length})`)
  }

  // ---------------------------------------------------------------------------
  // Scenario 6: Signal C repeated argument-validation failures (missing required `path`)
  // 4th identical validation error fires synthetic C reminder; 7th emission asks `read:<sigHash>:c`.
  // ---------------------------------------------------------------------------
  {
    const sid = await createSession("ses_e2e_signal_c_validation", "E2E Signal C Validation")
    loadScript([
      ...repeatTool(7, "read", {}),
      { kind: "text", text: "signal-c-validation-done" },
    ])
    await sendPrompt(sid, "call read without required path")

    const perm = await waitForPermission(sid)
    assert.equal(perm.action, "doom_loop", `Validation failure Signal C expected doom_loop, got ${perm.action}`)
    const res = perm.resources?.[0] ?? ""
    assert.match(res, /^read:[0-9a-f]{16}:c$/, `Validation failure Signal C expected :c resource, got ${res}`)

    await replyPermission(sid, perm.id, "once")
    const exp = await waitForAssistantMarker(sid, "signal-c-validation-done")

    const cReminders = findSyntheticReminders(exp).filter((m) =>
      extractText(m).includes("The read tool has failed 4 times in a row with the same error."),
    )
    assert.equal(cReminders.length, 1, `Expected 1 Signal C reminder for validation failures, got ${cReminders.length}`)
    const tools = listToolParts(exp)
    assert.equal(tools.length, 7, `Expected 7 failed read({}) calls, got ${tools.length}`)
    for (const t of tools) {
      assert.equal(t.state?.status, "error")
    }
    console.log(`[PASS] 6/7 Signal C validation failures (resource=${res}, reminders=${cReminders.length}, calls=${tools.length})`)
  }

  // ---------------------------------------------------------------------------
  // Scenario 7: Signal A reject-with-feedback (verifies local ToolError _tag === "Tool.Error"
  // is caught by the real host's runner without @opencode/schema at runtime)
  // ---------------------------------------------------------------------------
  {
    const sid = await createSession("ses_e2e_signal_a_reject", "E2E Signal A Reject Feedback")
    loadScript([
      ...repeatTool(7, "read", { path: "README.md" }),
      { kind: "text", text: "signal-a-reject-done" },
    ])
    await sendPrompt(sid, "read README until redirected")

    const perm = await waitForPermission(sid)
    assert.equal(perm.action, "doom_loop")
    const res = perm.resources?.[0] ?? ""
    assert.match(res, /^read:[0-9a-f]{16}$/, `Signal A reject expected unsuffixed read:<sigHash>, got ${res}`)
    await replyPermission(sid, perm.id, "reject", "stop reading and summarize")

    const exp = await waitForAssistantMarker(sid, "signal-a-reject-done")
    const tools = listToolParts(exp)
    assert.equal(tools.length, 7, `Expected 7 read calls in reject scenario, got ${tools.length}`)
    for (const t of tools.slice(0, 6)) {
      assert.equal(t.state?.status, "completed")
    }
    const blocked = tools[6]
    assert.equal(blocked?.state?.status, "error", `Expected 7th call to be rejected as Tool.Error, got ${blocked?.state?.status}`)
    const errMsg = blocked?.state?.error?.message ?? ""
    assert.ok(
      errMsg.includes("suspected repetition loop") && errMsg.includes("stop reading and summarize"),
      `Expected rejected Tool.Error message to preserve block copy and feedback, got: ${errMsg}`,
    )
    const errType = blocked?.state?.error?.type
    assert.ok(
      errType === "unknown" || errType === "tool.execution",
      `Expected rejected Tool.Error type to be "unknown" or "tool.execution", got ${String(errType)}`,
    )
    assert.equal(
      blocked?.state?.metadata?.doom_loop,
      "blocked",
      `Expected blockedMetadata { doom_loop: "blocked" } on rejected tool part, got ${JSON.stringify(blocked?.state?.metadata)}`,
    )
    const finalModelReq = stubRequestBodies.at(-1) ?? ""
    assert.ok(
      finalModelReq.includes("suspected repetition loop") && finalModelReq.includes("stop reading and summarize"),
      "Expected the next model request after rejection to carry both block copy and user feedback",
    )
    console.log(`[PASS] 7/7 Signal A reject-with-feedback (resource=${res}, error.type=${errType}, metadata.doom_loop=blocked, modelReceivedFeedback=true)`)
  }

  // ---------------------------------------------------------------------------
  // Check opencode log for clean plugin activation (no "failed to load plugin")
  // ---------------------------------------------------------------------------
  const candidateLogs = [
    join(xdgData, "opencode", "log", "opencode.log"),
    join(homeDir, ".local", "share", "opencode", "log", "opencode.log"),
  ]
  let checkedLogs = 0
  for (const logFile of candidateLogs) {
    if (existsSync(logFile)) {
      const content = readFileSync(logFile, "utf8")
      assert.ok(
        !content.includes("failed to load plugin"),
        `Found "failed to load plugin" in ${logFile}`,
      )
      checkedLogs += 1
      console.log(`[PASS] Plugin log clean (${logFile})`)
    }
  }
  assert.ok(
    checkedLogs > 0,
    `Expected at least one opencode.log file under isolated runtime paths (${candidateLogs.join(", ")})`,
  )

  console.log("[e2e] ALL 7 REAL-HOST SCENARIOS PASSED")
}

try {
  setupEnvironment()
  await runScenarios()
} finally {
  stubServer?.stop(true)
  if (serverProc) await stopProcess(serverProc)
  if (!keepTmp) {
    try {
      rmSync(tmpRoot, { recursive: true, force: true })
    } catch (cleanupErr) {
      console.warn(`[e2e] Warning: failed to remove temp dir ${tmpRoot}: ${String(cleanupErr)}`)
    }
  } else {
    console.log(`[e2e] Preserved temp directory (KEEP_E2E_TMP=1): ${tmpRoot}`)
  }
}
