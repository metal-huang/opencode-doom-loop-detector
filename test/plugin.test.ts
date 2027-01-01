import { describe, expect, it } from "bun:test"
import { Cause, Effect, Exit, Logger, Option, Queue, References, Scope, Stream } from "effect"
import { makePlugin } from "../src/index.js"
import { DoomLoopDetector } from "../src/detector.js"
import { Tool } from "@opencode/schema/tool"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { SessionEvent } from "@opencode/schema/session-event"
import type { Permission } from "@opencode/schema/permission"
import type { Event } from "@opencode/schema/event"

type BeforeHook = (input: { tool: string; input: unknown; sessionID: string; messageID: string; id: string; agent?: string }) => Effect.Effect<void, Tool.Error>
type AfterHook = (input: { tool: string; input: unknown; sessionID: string; status: string; result?: { content: unknown; output?: unknown; metadata?: Record<string, unknown> }; error?: Tool.Error }) => Effect.Effect<void>
type Outcome = () => Effect.Effect<void, Tool.Error>
type TestEvent =
  | SessionEvent.Info
  | Event.Payload<typeof Permission.Event.Asked>
  | Event.Payload<typeof Permission.Event.Replied>

interface EvaluateEvent {
  readonly sessionID: string
  readonly agent?: string
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly metadata?: Record<string, unknown>
  effect: Permission.Effect
  message?: string
}

type EvaluateHook = (input: EvaluateEvent) => Effect.Effect<void>

interface AssertCall {
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly save?: ReadonlyArray<string>
  readonly metadata?: Record<string, unknown>
  readonly agent?: string
}

interface SyntheticCall {
  readonly sessionID: string
  readonly text: string
  readonly description?: string
  readonly metadata?: Record<string, unknown>
  readonly delivery?: string
  readonly resume?: boolean
}

interface CapturedLog {
  readonly level: string
  readonly message: ReadonlyArray<unknown>
}

interface Harness {
  readonly before: BeforeHook
  readonly after: AfterHook
  readonly evaluate: EvaluateHook
  readonly asserted: AssertCall[]
  readonly synthetics: SyntheticCall[]
  readonly agentReads: ReadonlyArray<string>
  readonly agentLists: () => number
  readonly interrupts: () => number
  readonly setOutcome: (outcome: Outcome) => void
  readonly publish: (event: TestEvent) => Effect.Effect<void, Error>
  readonly close: () => Promise<void>
  readonly logs: ReadonlyArray<CapturedLog>
}

const sessionID = "ses_doom_loop"
const projectID = "prj_doom_loop"

// Local Effect logger: captures structured log arguments without touching the global console and
// without changing the hook's Exit.
function makeLogCapture() {
  const logs: CapturedLog[] = []
  const logger = Logger.make(({ logLevel, message }) => {
    logs.push({ level: logLevel, message: Array.isArray(message) ? message : [message] })
  })
  const observe = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.provide(
      Effect.provideService(Effect.withLogger(effect, logger), References.MinimumLogLevel, "Debug"),
      Logger.layer([]),
    )
  return { logs, observe }
}

function makeHistoryCall(id: string, tool: string, input: unknown, out: string, warning?: string): SessionMessage.Info {
  return {
    type: "assistant",
    content: [
      {
        type: "tool",
        id,
        name: tool,
        state: {
          status: "completed",
          input,
          content: [
            ...(warning === undefined ? [] : [{ type: "text", text: warning }]),
            { type: "text", text: out },
          ],
        },
      },
    ],
  } as unknown as SessionMessage.Info
}

function makeHistoryError(id: string, tool: string, input: unknown, message: string): SessionMessage.Info {
  return {
    type: "assistant",
    content: [
      {
        type: "tool",
        id,
        name: tool,
        state: { status: "error", input, error: { type: "tool", message } },
      },
    ],
  } as unknown as SessionMessage.Info
}

async function run(options?: {
  history?: SessionMessage.Info[]
  cap?: number
  inboxCap?: number
  requestCap?: number
  storage?: Map<string, unknown>
  projectID?: string
  eventStream?: Stream.Stream<TestEvent>
  permissions?: Permission.Ruleset
  agents?: ReadonlyArray<{
    id: string
    mode: "subagent" | "primary" | "all"
    hidden: boolean
    permissions: Permission.Ruleset
  }>
  sessionAgent?: string
  sessionPermissions?: Permission.Ruleset
  failContext?: boolean
  failStorage?: boolean
  failSynthetic?: boolean
  failAgent?: boolean
  failAgentList?: boolean
  failSession?: boolean
  failApprovalWrites?: boolean
}): Promise<Harness> {
  let beforeHook: BeforeHook | undefined
  let afterHook: AfterHook | undefined
  let evaluateHook: EvaluateHook | undefined
  const asserted: AssertCall[] = []
  const synthetics: SyntheticCall[] = []
  const agentReads: string[] = []
  let agentLists = 0
  let interrupts = 0
  let outcome: Outcome = () => Effect.void
  const queue = Effect.runSync(Queue.unbounded<TestEvent>())
  const storage = options?.storage ?? new Map<string, unknown>()
  const scope = Effect.runSync(Scope.make())
  const capture = makeLogCapture()

  const ctx = {
    location: { project: { id: options?.projectID ?? projectID } },
    agent: {
      get: (input: { agentID: string }) => {
        agentReads.push(input.agentID)
        return options?.failAgent
          ? Effect.fail(new Error("agent read failed"))
          : Effect.succeed({
              data: {
                permissions: options?.permissions ?? [{ action: "*", resource: "*", effect: "allow" }],
              },
            })
      },
      list: () => {
        agentLists++
        return options?.failAgentList || options?.failAgent
          ? Effect.fail(new Error("agent list read failed"))
          : Effect.succeed({
              data: options?.agents ?? [
                {
                  id: "build",
                  mode: "primary" as const,
                  hidden: false,
                  permissions: options?.permissions ?? [{ action: "*", resource: "*", effect: "allow" }],
                },
              ],
            })
      },
    },
    tool: {
      hook: (name: string, callback: unknown) => {
        if (name === "execute.before") beforeHook = callback as BeforeHook
        if (name === "execute.after") afterHook = callback as AfterHook
        return Effect.void
      },
    },
    permission: {
      hook: (name: string, callback: unknown) => {
        if (name === "evaluate") evaluateHook = callback as EvaluateHook
        return Effect.void
      },
      assert: (input: AssertCall) => {
        asserted.push(input)
        return outcome()
      },
    },
    session: {
      get: () =>
        options?.failSession
          ? Effect.fail(new Error("session permission read failed"))
          : Effect.succeed({ agent: options?.sessionAgent, permissions: options?.sessionPermissions }),
      context: () =>
        options?.failContext
          ? Effect.fail(new Error("history read failed"))
          : Effect.succeed(options?.history ?? []),
      interrupt: () => {
        interrupts++
        return Effect.void
      },
      synthetic: (input: SyntheticCall) => {
        synthetics.push(input)
        return options?.failSynthetic ? Effect.fail(new Error("synthetic delivery failed")) : Effect.succeed({})
      },
    },
    storage: {
      get: (key: string) =>
        options?.failStorage ? Effect.fail(new Error("storage read failed")) : Effect.succeed(storage.get(key)),
      set: (key: string, value: unknown) =>
        options?.failApprovalWrites && key.startsWith("approval:")
          ? Effect.fail(new Error("approval write failed"))
          : Effect.sync(() => void storage.set(key, value)),
      remove: (key: string) =>
        Effect.sync(() => {
          void storage.delete(key)
        }),
    },
    event: {
      subscribe: () => options?.eventStream ?? Stream.fromQueue(queue),
    },
  }

  await Effect.runPromise(
    capture.observe(
      Effect.provideService(
        makePlugin({
          maxTrackedSessions: options?.cap,
          maxTrackedInbox: options?.inboxCap,
          maxTrackedRequests: options?.requestCap,
        }).effect(ctx as never),
        Scope.Scope,
        scope,
      ),
    ),
  )

  return {
    before: (input) => capture.observe(beforeHook!(input)),
    after: (input) => capture.observe(afterHook!(input)),
    evaluate: (input) => capture.observe(evaluateHook!(input)),
    asserted,
    synthetics,
    agentReads,
    agentLists: () => agentLists,
    interrupts: () => interrupts,
    setOutcome: (next) => {
      outcome = next
    },
    publish: (event) => Effect.as(Queue.offer(queue, event), undefined),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
    logs: capture.logs,
  }
}

const text = (value: string) => ({ content: [{ type: "text", text: value }] })
const beforeEvent = (tool: string, input: unknown, id: string, ses = sessionID) => ({ tool, input, sessionID: ses, messageID: id, id })
const completedEvent = (tool: string, input: unknown, id: string, result: { content: unknown }, ses = sessionID) => ({
  tool,
  input,
  sessionID: ses,
  status: "completed",
  result,
})
const errorEvent = (tool: string, input: unknown, id: string, error: Tool.Error, ses = sessionID) => ({
  tool,
  input,
  sessionID: ses,
  status: "error",
  error,
})

const evaluation = (resource: string, overrides?: Partial<EvaluateEvent>): EvaluateEvent => ({
  sessionID,
  agent: "build",
  action: "doom_loop",
  resources: [resource],
  effect: "allow",
  ...overrides,
})

const permissionAsked = (
  requestID: string,
  resources: ReadonlyArray<string>,
  metadata?: Record<string, unknown>,
  ses = sessionID,
) =>
  ({
    id: `evt_${requestID}`,
    created: 0,
    type: "permission.asked",
    data: { id: requestID, sessionID: ses, action: "doom_loop", resources, metadata },
  }) as unknown as TestEvent

const permissionReplied = (requestID: string, reply: Permission.Reply, ses = sessionID) =>
  ({
    id: `evt_reply_${requestID}`,
    created: 1,
    type: "permission.replied",
    data: { requestID, sessionID: ses, reply },
  }) as unknown as TestEvent

const settleEvents = () => new Promise((resolve) => setTimeout(resolve, 100))

async function recordReply(
  h: Harness,
  requestID: string,
  resources: ReadonlyArray<string>,
  reply: Permission.Reply,
  metadata: Record<string, unknown> | undefined = { source: "opencode-doom-loop-detector" },
) {
  await Effect.runPromise(h.publish(permissionAsked(requestID, resources, metadata)))
  await Effect.runPromise(h.publish(permissionReplied(requestID, reply)))
  await settleEvents()
}

async function emit(h: Harness, tool: string, input: unknown, id: string, result: { content: unknown }, ses = sessionID) {
  await Effect.runPromise(Effect.exit(h.before(beforeEvent(tool, input, id, ses))))
  await Effect.runPromise(h.after(completedEvent(tool, input, id, result, ses)))
}

describe("doom loop plugin (standalone)", () => {
  it("asks once at the 3rd identical emission within one message", async () => {
    const h = await run()
    const input = { command: "git status" }
    for (let i = 1; i <= 2; i++) {
      await Effect.runPromise(h.before(beforeEvent("shell", input, "g_1")))
      expect(h.asserted).toHaveLength(0)
    }
    await Effect.runPromise(h.before(beforeEvent("shell", input, "g_1")))
    expect(h.asserted).toHaveLength(1)
    expect(h.asserted[0]?.resources[0]).toContain(":repeat")
    expect(h.asserted[0]).toMatchObject({
      action: "doom_loop",
      metadata: { source: "opencode-doom-loop-detector" },
      save: h.asserted[0]?.resources,
    })
  })

  it("challenges the 7th identical output emission of one signature", async () => {
    const h = await run()
    const input = { pattern: "TODO" }
    const out = "src/a.ts:1:TODO\nsrc/b.ts:2:TODO\nsrc/c.ts:3:TODO"
    for (let i = 1; i <= 6; i++) {
      await emit(h, "grep", input, `a_${i}`, text(out))
    }
    expect(h.asserted).toHaveLength(0)
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("grep", input, "a_7"))))
    expect(h.asserted).toHaveLength(1)
  })

  describe("soft warning delivery", () => {
    it("sends A's third identical-output warning through synthetic without changing tool content", async () => {
      const h = await run()
      const first = { command: "git status", description: "Check the working tree" }
      const second = { command: "git status", description: "Inspect repository state" }
      const out = "working tree clean"
      await emit(h, "shell", first, "soft_a_1", text(out))
      await emit(h, "shell", second, "soft_a_2", text(out))
      expect(h.synthetics).toHaveLength(0)

      const event = completedEvent("shell", first, "soft_a_3", text(out))
      await Effect.runPromise(h.before(beforeEvent("shell", first, "soft_a_3")))
      await Effect.runPromise(h.after(event))

      expect(event.result).toEqual(text(out))
      expect(h.synthetics).toHaveLength(1)
      const synthetic = h.synthetics[0]!
      expect(synthetic).toMatchObject({
        sessionID,
        description: "Doom-loop detector warning: signal a",
        metadata: { source: "opencode-doom-loop-detector", signal: "a" },
        delivery: "steer",
        resume: false,
      })
      expect(synthetic.text).toContain("<system-update>")
      expect(synthetic.text).toContain("</system-update>")
      expect(synthetic.text).toContain("automated warning from the opencode-doom-loop-detector plugin, not a user message")
      expect(synthetic.text).toContain("Do not repeat or quote this block in your reply.")
      expect(synthetic.text).not.toContain("<system-reminder>")
      expect(synthetic.text).toContain("byte-identical output 3 times")

      await emit(h, "shell", { ...second, command: "git diff" }, "soft_a_4", text(out))
      expect(h.synthetics).toHaveLength(1)

      const sig = DoomLoopDetector.signature("shell", first)
      const delivered = h.logs.find((log) => log.message[0] === "doom loop synthetic warning delivered")
      expect(delivered?.level).toBe("Info")
      expect(delivered?.message[1]).toEqual({ sessionID, tool: "shell", signal: "a", sigHash: sig })
      expect(JSON.stringify(h.logs)).not.toContain(out)
      expect(JSON.stringify(h.logs)).not.toContain("byte-identical")
      expect(JSON.stringify(h.logs)).not.toContain("Inspect repository state")
    })

    it("labels B synthetic warnings independently of A's threshold", async () => {
      const h = await run()
      await emit(h, "shell", { command: "seed" }, "soft_b_seed", text("l1\nl2\nl3\nbuild 0.01s"))
      const input = { command: "probe" }
      for (let i = 1; i <= 3; i++) {
        await emit(h, "shell", input, `soft_b_${i}`, text(`l1\nl2\nl3\nbuild 0.0${i + 1}s`))
      }
      expect(h.synthetics).toHaveLength(1)
      expect(h.synthetics[0]).toMatchObject({
        description: "Doom-loop detector warning: signal b",
        metadata: { source: "opencode-doom-loop-detector", signal: "b" },
        delivery: "steer",
        resume: false,
      })
      expect(h.synthetics[0]?.text).toContain("produced no new information")
    })

    it("sends C's fourth equivalent-failure warning through synthetic without changing the error", async () => {
      const h = await run()
      const input = { filePath: "a.ts", oldString: "missing" }
      const message = "String not found in document"
      let event: ReturnType<typeof errorEvent> | undefined
      for (let i = 1; i <= 4; i++) {
        event = errorEvent("edit", input, `soft_c_${i}`, new Tool.Error({ message }))
        await Effect.runPromise(h.after(event))
      }
      expect(event?.error.message).toBe(message)
      expect(h.synthetics).toHaveLength(1)
      expect(h.synthetics[0]).toMatchObject({
        description: "Doom-loop detector warning: signal c",
        metadata: { source: "opencode-doom-loop-detector", signal: "c" },
        delivery: "steer",
        resume: false,
      })
      expect(h.synthetics[0]?.text).toContain("failed 4 times in a row with the same error")
      expect(h.synthetics[0]?.text).not.toContain(message)
      const delivered = h.logs.find((log) => log.message[0] === "doom loop synthetic warning delivered")
      expect(delivered?.level).toBe("Info")
      expect(delivered?.message[1]).toMatchObject({ sessionID, tool: "edit", signal: "c" })
      expect(JSON.stringify(h.logs)).not.toContain(message)
    })

    it("warns on synthetic delivery failure without failing the hook or modifying the result", async () => {
      const h = await run({ failSynthetic: true })
      const input = { pattern: "delivery-secret", description: "private input" }
      const out = "private tool output"
      await emit(h, "grep", input, "soft_fail_1", text(out))
      await emit(h, "grep", input, "soft_fail_2", text(out))
      const event = completedEvent("grep", input, "soft_fail_3", text(out))
      await Effect.runPromise(h.before(beforeEvent("grep", input, "soft_fail_3")))
      const exit = await Effect.runPromise(Effect.exit(h.after(event)))

      expect(Exit.isSuccess(exit)).toBe(true)
      expect(event.result).toEqual(text(out))
      expect(h.synthetics).toHaveLength(1)
      const failed = h.logs.find((log) => log.message[0] === "doom loop synthetic warning delivery failed")
      expect(failed?.level).toBe("Warn")
      expect(failed?.message[1]).toMatchObject({
        sessionID,
        tool: "grep",
        signal: "a",
        sigHash: DoomLoopDetector.signature("grep", input),
      })
      expect((failed?.message[1] as Record<string, unknown>).cause).toContain("synthetic delivery failed")
      expect(h.logs.some((log) => log.message[0] === "doom loop synthetic warning delivered")).toBe(false)
      expect(JSON.stringify(h.logs)).not.toContain("byte-identical")
      expect(JSON.stringify(h.logs)).not.toContain("delivery-secret")
      expect(JSON.stringify(h.logs)).not.toContain(out)
    })

    it("emits exactly one synthetic Signal D warning at six alternating short outputs and stays soft-only through 16", async () => {
      const h = await run()
      for (let i = 1; i <= 16; i++) {
        const input = { command: `cycle-command-${i}`, description: `changing description ${i}` }
        const output = i % 2 === 1 ? "cycle-alpha" : "cycle-beta\nsecond line"
        const result = text(output)
        const event = completedEvent("shell", input, `cycle_${i}`, result)
        const before = await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, `cycle_${i}`))))
        expect(Exit.isSuccess(before)).toBe(true)
        await Effect.runPromise(h.after(event))
        expect(event.result).toEqual(result)
        expect(h.synthetics).toHaveLength(i >= 6 ? 1 : 0)
      }
      expect(h.asserted).toHaveLength(0)
      expect(h.synthetics[0]).toMatchObject({
        description: "Doom-loop detector warning: signal d",
        metadata: { source: "opencode-doom-loop-detector", signal: "d" },
        delivery: "steer",
        resume: false,
      })
      expect(h.synthetics[0]?.text).toContain("stable alternating/cycle pattern")
      const delivered = h.logs.find((log) => log.message[0] === "doom loop synthetic warning delivered")
      expect(delivered?.level).toBe("Info")
      expect(delivered?.message[1]).toMatchObject({ sessionID, tool: "shell", signal: "d" })
      expect(JSON.stringify(h.logs)).not.toContain("cycle-alpha")
      expect(JSON.stringify(h.logs)).not.toContain("cycle-command")
    })

    it("clears cycle progress on real user delivery, compaction, and file-change events", async () => {
      const events = [
        [
          "user",
          [
            {
              type: "session.inbox.enqueued",
              data: {
                inboxID: "msg_inb_cycle_user",
                sessionID,
                item: { type: "user", payload: { text: "continue" }, delivery: "queue" },
              },
            } as unknown as TestEvent,
            {
              type: "session.inbox.delivered",
              data: { inboxID: "msg_inb_cycle_user", sessionID },
            } as unknown as TestEvent,
          ],
        ],
        ["compaction", [{ type: "session.compaction.ended", data: { sessionID } } as unknown as TestEvent]],
        ["files", [{ type: "session.step.ended", data: { sessionID, files: ["a.ts"] } } as unknown as TestEvent]],
      ] as const
      for (const [name, resetEvents] of events) {
        const h = await run()
        for (let i = 1; i <= 5; i++) {
          await emit(
            h,
            "shell",
            { command: `${name}-seed-${i}` },
            `${name}_cycle_seed_${i}`,
            text(i % 2 === 1 ? "a" : "b"),
          )
        }
        for (const resetEvent of resetEvents) {
          await Effect.runPromise(h.publish(resetEvent))
        }
        await settleEvents()
        for (let i = 1; i <= 6; i++) {
          await emit(
            h,
            "shell",
            { command: `${name}-after-${i}` },
            `${name}_cycle_after_${i}`,
            text(i % 2 === 1 ? "b" : "a"),
          )
          expect(h.synthetics, name).toHaveLength(i === 6 ? 1 : 0)
        }
        expect(h.synthetics[0]?.metadata, name).toMatchObject({ signal: "d" })
      }
    })
  })

  describe("permission defaults and saved approvals", () => {
    it("raises default wildcard allow to ask only for doom_loop", async () => {
      const h = await run()
      const doom = evaluation("shell:abc")
      await Effect.runPromise(h.evaluate(doom))
      expect(doom.effect).toBe("ask")

      const other = evaluation("src/a.ts", { action: "read" })
      await Effect.runPromise(h.evaluate(other))
      expect(other.effect).toBe("allow")
    })

    it("preserves effective agent-specific doom_loop allows with wildcard resources", async () => {
      const h = await run({
        permissions: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "doom_loop", resource: "shell:*", effect: "allow" },
        ],
      })
      const allowed = evaluation("shell:abc")
      await Effect.runPromise(h.evaluate(allowed))
      expect(allowed.effect).toBe("allow")

      const notCovered = evaluation("grep:def")
      await Effect.runPromise(h.evaluate(notCovered))
      expect(notCovered.effect).toBe("ask")

      const overridden = await run({
        permissions: [
          { action: "doom_loop", resource: "shell:*", effect: "allow" },
          { action: "*", resource: "*", effect: "allow" },
        ],
      })
      const event = evaluation("shell:abc")
      await Effect.runPromise(overridden.evaluate(event))
      expect(event.effect).toBe("ask")
    })

    it("respects explicit session doom_loop allows after agent rules", async () => {
      const h = await run({
        sessionPermissions: [{ action: "doom_loop", resource: "shell:*", effect: "allow" }],
      })
      const allowed = evaluation("shell:session_allow")
      await Effect.runPromise(h.evaluate(allowed))
      expect(allowed.effect).toBe("allow")

      const notCovered = evaluation("grep:session_allow")
      await Effect.runPromise(h.evaluate(notCovered))
      expect(notCovered.effect).toBe("ask")
    })

    it("steps aside when the host already configures doom_loop ask rules so host PermissionSaved is authoritative", async () => {
      const storage = new Map<string, unknown>()
      // Newer host default (or user config) already sets doom_loop/* -> ask after */* -> allow.
      const h = await run({
        storage,
        permissions: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "doom_loop", resource: "*", effect: "ask" },
        ],
      })
      // When host PermissionSaved turns that ask into allow, the plugin does not downgrade it
      // even when plugin KV has no shadow approval record.
      const hostSavedAllow = evaluation("shell:host_saved", { effect: "allow" })
      await Effect.runPromise(h.evaluate(hostSavedAllow))
      expect(hostSavedAllow.effect).toBe("allow")

      // After revoking host PermissionSaved, host passes effect: "ask"; stale plugin KV does not
      // override it back to allow.
      storage.set(`approval:${projectID}:shell:host_saved`, true)
      const revokedAsk = evaluation("shell:host_saved", { effect: "ask" })
      await Effect.runPromise(h.evaluate(revokedAsk))
      expect(revokedAsk.effect).toBe("ask")

      // Session-level doom_loop ask rule also hands authority back to host PermissionSaved.
      const sessionAskHost = await run({
        sessionPermissions: [{ action: "doom_loop", resource: "*", effect: "ask" }],
      })
      const sessionHostAllow = evaluation("shell:session_host_saved", { effect: "allow" })
      await Effect.runPromise(sessionAskHost.evaluate(sessionHostAllow))
      expect(sessionHostAllow.effect).toBe("allow")
    })

    it("falls back to session.agent when event.agent is omitted so host-saved allows stay allowed", async () => {
      const h = await run({
        sessionAgent: "build",
        permissions: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "doom_loop", resource: "*", effect: "ask" },
        ],
      })
      const hostSavedAllow = evaluation("shell:omitted_agent_allow", { agent: undefined, effect: "allow" })
      await Effect.runPromise(h.evaluate(hostSavedAllow))
      expect(hostSavedAllow.effect).toBe("allow")
      expect(h.agentReads).toEqual(["build"])
    })

    it("keeps revoked host ask as ask when falling back to session.agent even with stale plugin KV", async () => {
      const storage = new Map<string, unknown>([[`approval:${projectID}:shell:omitted_agent_revoked`, true]])
      const h = await run({
        storage,
        sessionAgent: "build",
        permissions: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "doom_loop", resource: "*", effect: "ask" },
        ],
      })
      const revokedAsk = evaluation("shell:omitted_agent_revoked", { agent: undefined, effect: "ask" })
      await Effect.runPromise(h.evaluate(revokedAsk))
      expect(revokedAsk.effect).toBe("ask")
    })

    it("downgrades old-host wildcard allow to ask when both event.agent and session.agent are absent and no plugin KV exists", async () => {
      const h = await run({
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      })
      const wildcardAllow = evaluation("shell:no_agent_old_host", { agent: undefined, effect: "allow" })
      await Effect.runPromise(h.evaluate(wildcardAllow))
      expect(wildcardAllow.effect).toBe("ask")
      expect(h.agentReads).toEqual([])
      expect(h.agentLists()).toBe(1)
    })

    it("resolves the first selectable primary agent via agent.list when both event.agent and session.agent are omitted", async () => {
      const h = await run({
        agents: [
          {
            id: "explore",
            mode: "subagent",
            hidden: false,
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          },
          {
            id: "compaction",
            mode: "primary",
            hidden: true,
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          },
          {
            id: "build",
            mode: "primary",
            hidden: false,
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "doom_loop", resource: "*", effect: "ask" },
            ],
          },
        ],
      })
      const hostSavedAllow = evaluation("shell:new_session_host_saved", { agent: undefined, effect: "allow" })
      await Effect.runPromise(h.evaluate(hostSavedAllow))
      expect(hostSavedAllow.effect).toBe("allow")
      expect(h.agentReads).toEqual([])
      expect(h.agentLists()).toBe(1)

      const noSelectablePrimary = await run({
        agents: [
          {
            id: "explore",
            mode: "subagent",
            hidden: false,
            permissions: [{ action: "doom_loop", resource: "*", effect: "ask" }],
          },
        ],
      })
      const fallbackAsk = evaluation("shell:no_primary_agent", { agent: undefined, effect: "allow" })
      await Effect.runPromise(noSelectablePrimary.evaluate(fallbackAsk))
      expect(fallbackAsk.effect).toBe("ask")
    })

    it("treats universal wildcard variants (** and * *) as old-host fallthroughs rather than explicit allows", async () => {
      for (const rule of [
        { action: "**", resource: "*", effect: "allow" as const },
        { action: "*", resource: "**", effect: "allow" as const },
        { action: "* *", resource: "* *", effect: "allow" as const },
      ]) {
        const h = await run({ permissions: [rule] })
        const event = evaluation("shell:universal_variant", { effect: "allow" })
        await Effect.runPromise(h.evaluate(event))
        expect(event.effect).toBe("ask")
      }
    })

    it("fails safe to ask when session or agent rule reads fail even if the other scope has a doom_loop ask rule", async () => {
      const sessionFail = await run({
        failSession: true,
        permissions: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "doom_loop", resource: "*", effect: "ask" },
        ],
      })
      const sessionFailEvent = evaluation("shell:session_fail_new_host", { effect: "allow" })
      await Effect.runPromise(sessionFail.evaluate(sessionFailEvent))
      expect(sessionFailEvent.effect).toBe("ask")

      const agentGetFail = await run({
        failAgent: true,
        sessionPermissions: [{ action: "doom_loop", resource: "*", effect: "ask" }],
      })
      const agentGetFailEvent = evaluation("shell:agent_get_fail_session_ask", { effect: "allow" })
      await Effect.runPromise(agentGetFail.evaluate(agentGetFailEvent))
      expect(agentGetFailEvent.effect).toBe("ask")

      const agentListFail = await run({
        failAgentList: true,
        sessionPermissions: [{ action: "doom_loop", resource: "*", effect: "ask" }],
      })
      const agentListFailEvent = evaluation("shell:agent_list_fail", { agent: undefined, effect: "allow" })
      await Effect.runPromise(agentListFail.evaluate(agentListFailEvent))
      expect(agentListFailEvent.effect).toBe("ask")
      const warning = agentListFail.logs.find(
        (log) => log.message[0] === "doom loop agent permission read failed; treating resources as unapproved",
      )
      expect(warning?.level).toBe("Warn")
    })

    it("never relaxes an explicit deny", async () => {
      const h = await run()
      const denied = evaluation("shell:abc", { effect: "deny" })
      await Effect.runPromise(h.evaluate(denied))
      expect(denied.effect).toBe("deny")
    })

    it("does not persist once or reject replies", async () => {
      const storage = new Map<string, unknown>()
      const h = await run({ storage })
      const resources = ["shell:once", "shell:reject"]
      for (let i = 0; i < resources.length; i++) {
        await recordReply(h, `not_saved_${i}`, [resources[i]!], i === 0 ? "once" : "reject")
      }
      expect([...storage.keys()].filter((key) => key.startsWith("approval:"))).toEqual([])
      for (const resource of resources) {
        const event = evaluation(resource)
        await Effect.runPromise(h.evaluate(event))
        expect(event.effect).toBe("ask")
      }
    })

    it("keeps an always approval across a plugin restart", async () => {
      const storage = new Map<string, unknown>()
      const resource = "shell:persisted"
      const first = await run({ storage })
      await recordReply(first, "persisted_request", [resource], "always")
      expect(storage.get(`approval:${projectID}:${resource}`)).toBe(true)

      const restarted = await run({ storage })
      const event = evaluation(resource)
      await Effect.runPromise(restarted.evaluate(event))
      expect(event.effect).toBe("allow")
    })

    it("does not share always approvals between projects", async () => {
      const storage = new Map<string, unknown>()
      const resource = "shell:project_scoped"
      const first = await run({ storage, projectID: "prj_first" })
      await recordReply(first, "project_scoped_request", [resource], "always")
      expect(storage.get(`approval:prj_first:${resource}`)).toBe(true)

      const other = await run({ storage, projectID: "prj_other" })
      const otherEvent = evaluation(resource)
      await Effect.runPromise(other.evaluate(otherEvent))
      expect(otherEvent.effect).toBe("ask")
      expect(storage.has(`approval:prj_other:${resource}`)).toBe(false)

      const sameProject = await run({ storage, projectID: "prj_first" })
      const sameProjectEvent = evaluation(resource)
      await Effect.runPromise(sameProject.evaluate(sameProjectEvent))
      expect(sameProjectEvent.effect).toBe("allow")
    })

    it("isolates always approvals for A, B, C, and circuit resources", async () => {
      const sig = "0123456789abcdef"
      const resources = [`shell:${sig}`, `shell:${sig}:b`, `shell:${sig}:c`, `shell:${sig}:circuit`]
      for (let approvedIndex = 0; approvedIndex < resources.length; approvedIndex++) {
        const h = await run()
        await recordReply(h, `signal_always_${approvedIndex}`, [resources[approvedIndex]!], "always")
        for (let resourceIndex = 0; resourceIndex < resources.length; resourceIndex++) {
          const event = evaluation(resources[resourceIndex]!)
          await Effect.runPromise(h.evaluate(event))
          expect(event.effect).toBe(resourceIndex === approvedIndex ? "allow" : "ask")
        }
      }
    })

    it("does not record always replies for requests from other sources", async () => {
      const storage = new Map<string, unknown>()
      const h = await run({ storage })
      const resources = ["shell:other", "shell:unmarked"]
      await recordReply(h, "other_source", [resources[0]!], "always", { source: "another-plugin" })
      await recordReply(h, "unmarked_source", [resources[1]!], "always", {})
      expect([...storage.keys()].filter((key) => key.startsWith("approval:"))).toEqual([])
      for (const resource of resources) {
        const event = evaluation(resource)
        await Effect.runPromise(h.evaluate(event))
        expect(event.effect).toBe("ask")
      }
    })

    it("fails safe with a warning when an approval KV read fails", async () => {
      const h = await run({ failStorage: true })
      const event = evaluation("shell:read_failure")
      await Effect.runPromise(h.evaluate(event))
      expect(event.effect).toBe("ask")
      const warning = h.logs.find((log) => log.message[0] === "doom loop approval read failed; treating resource as unapproved")
      expect(warning?.level).toBe("Warn")
    })

    it("fails safe with a warning when an always approval cannot be written", async () => {
      const h = await run({ failApprovalWrites: true })
      const resource = "shell:write_failure"
      await recordReply(h, "write_failure_request", [resource], "always")
      const warning = h.logs.find((log) => log.message[0] === "doom loop event handling failed")
      expect(warning?.level).toBe("Warn")

      const event = evaluation(resource)
      await Effect.runPromise(h.evaluate(event))
      expect(event.effect).toBe("ask")
    })

    it("fails safe with a warning when the permission event stream fails", async () => {
      const h = await run({ eventStream: Stream.fail(new Error("permission event stream failed")) })
      await settleEvents()
      const warning = h.logs.find((log) => log.message[0] === "doom loop event stream failed; event handling stopped")
      expect(warning?.level).toBe("Warn")

      await Effect.runPromise(h.publish(permissionAsked("after_stream_failure", ["shell:untracked"])))
      await Effect.runPromise(h.publish(permissionReplied("after_stream_failure", "always")))
      const event = evaluation("shell:untracked")
      await Effect.runPromise(h.evaluate(event))
      expect(event.effect).toBe("ask")
    })

    it("fails safe with a warning when agent permissions cannot be read", async () => {
      const h = await run({ failAgent: true })
      const event = evaluation("shell:agent_failure")
      await Effect.runPromise(h.evaluate(event))
      expect(event.effect).toBe("ask")
      const warning = h.logs.find(
        (log) => log.message[0] === "doom loop agent permission read failed; treating resources as unapproved",
      )
      expect(warning?.level).toBe("Warn")
    })

    it("fails safe with a warning when session permissions cannot be read", async () => {
      const h = await run({ failSession: true })
      const event = evaluation("shell:session_failure")
      await Effect.runPromise(h.evaluate(event))
      expect(event.effect).toBe("ask")
      const warning = h.logs.find(
        (log) => log.message[0] === "doom loop session permission read failed; treating resources as unapproved",
      )
      expect(warning?.level).toBe("Warn")
    })
  })

  it("resets B and lets the run continue when the circuit ask is allowed", async () => {
    const h = await run()
    const input = { command: "probe" }
    const out = (i: number) => `probe ${i}\nstatic line one\nstatic line two`
    for (let i = 1; i <= 13; i++) {
      await emit(h, "shell", input, `al_${i}`, text(out(i)))
    }
    const exit = await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "al_14"))))
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(h.asserted).toHaveLength(1)
    // The breaker owns its saved resource: allowing B must not exempt the same signature's circuit.
    const sig = DoomLoopDetector.signature("shell", input)
    expect(h.asserted[0]?.resources).toEqual([`shell:${sig}:circuit`])
    expect(h.asserted[0]?.metadata).toEqual({
      source: "opencode-doom-loop-detector",
      signal: "circuit",
      tool: "shell",
      count: 12,
    })
    const check = h.logs.find((log) => log.message[0] === "doom loop permission check")
    expect(check?.level).toBe("Info")
    expect(check?.message[1]).toMatchObject({ sessionID, tool: "shell", signal: "circuit" })
    const allowed = h.logs.find((log) => log.message[0] === "doom loop permission allowed")
    expect(allowed?.level).toBe("Info")
    expect(allowed?.message[1]).toMatchObject({ sessionID, tool: "shell", signal: "circuit", resource: `shell:${sig}:circuit` })
    expect(h.interrupts()).toBe(0)
  })

  it("makes a denied circuit sticky and does not re-ask on retry", async () => {
    const h = await run()
    const input = { command: "probe" }
    const out = (i: number) => `probe ${i}\nstatic line one\nstatic line two`
    for (let i = 1; i <= 13; i++) {
      await emit(h, "shell", input, `dn_${i}`, text(out(i)))
    }
    h.setOutcome(() => Effect.fail(new Tool.Error({ message: "Permission denied: circuit-secret-value" })))
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "dn_14"))))
    expect(h.asserted).toHaveLength(1)
    const denied = h.logs.find((log) => log.message[0] === "doom loop permission not granted")
    expect(denied?.level).toBe("Warn")
    expect(denied?.message[1]).toMatchObject({ signal: "circuit", error: "Tool.Error" })
    expect((denied?.message[1] as Record<string, unknown>).cause).toBeUndefined()
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "dn_15"))))
    expect(h.asserted).toHaveLength(1)
    const sig = DoomLoopDetector.signature("shell", input)
    const sticky = h.logs.find((log) => log.message[0] === "sticky doom loop circuit blocked the call")
    expect(sticky?.level).toBe("Warn")
    expect(sticky?.message[1]).toMatchObject({
      sessionID,
      tool: "shell",
      signal: "circuit",
      sigHash: sig,
      resource: `shell:${sig}:circuit`,
    })
    // Typed failure text stays out of logs even on the circuit path.
    expect(JSON.stringify(h.logs)).not.toContain("circuit-secret-value")
    expect(h.interrupts()).toBe(2)
  })

  it("returns a host-wrapped CorrectedError as feedback without a sticky stop", async () => {
    const h = await run()
    const input = { command: "probe" }
    const out = (i: number) => `probe ${i}\nstatic line one\nstatic line two`
    for (let i = 1; i <= 13; i++) {
      await emit(h, "shell", input, `ce_${i}`, text(out(i)))
    }
    const feedback = "Use staging instead (corrected-secret-value)"
    h.setOutcome(() =>
      Effect.fail(
        new Tool.Error({
          message: feedback,
          error: { _tag: "Permission.CorrectedError", feedback } as never,
        }),
      ),
    )
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "ce_14"))))
    const denied = h.logs.find((log) => log.message[0] === "doom loop permission not granted")
    expect(denied?.level).toBe("Warn")
    expect(denied?.message[1]).toMatchObject({ signal: "circuit", error: "Permission.CorrectedError" })
    expect((denied?.message[1] as Record<string, unknown>).cause).toBeUndefined()
    expect(h.logs.some((log) => log.message[0] === "sticky doom loop circuit blocked the call")).toBe(false)
    expect(JSON.stringify(h.logs)).not.toContain("corrected-secret-value")
    expect(h.interrupts()).toBe(0)
  })

  it("handles cross-realm host Tool.Error wrapping Permission.CorrectedError without instanceof", async () => {
    const h = await run()
    const input = { command: "probe" }
    const out = (i: number) => `probe ${i}\nstatic line one\nstatic line two`
    for (let i = 1; i <= 13; i++) {
      await emit(h, "shell", input, `xr_${i}`, text(out(i)))
    }
    const feedback = "Use staging instead (cross-realm-secret)"
    // Compiled opencode hosts do not share @opencode/schema across the plugin runtime boundary, so
    // a host-wrapped Tool.Error has _tag === "Tool.Error" but fails `instanceof Tool.Error`.
    const foreignToolError = {
      _tag: "Tool.Error",
      message: feedback,
      error: { _tag: "Permission.CorrectedError", feedback },
    }
    expect(foreignToolError instanceof Tool.Error).toBe(false)
    h.setOutcome(() => Effect.fail(foreignToolError as never))
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "xr_14"))))
    const denied = h.logs.find((log) => log.message[0] === "doom loop permission not granted")
    expect(denied?.level).toBe("Warn")
    expect(denied?.message[1]).toMatchObject({ signal: "circuit", error: "Permission.CorrectedError" })
    expect(JSON.stringify(h.logs)).not.toContain("cross-realm-secret")
    expect(h.interrupts()).toBe(0)
    // Circuit is NOT sticky after a cross-realm CorrectedError: a subsequent call still asks rather than short-circuiting.
    h.setOutcome(() => Effect.void)
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "xr_15"))))
    expect(h.asserted).toHaveLength(2)
    expect(h.logs.some((log) => log.message[0] === "sticky doom loop circuit blocked the call")).toBe(false)
  })

  it("resets A but retains C across a delivered user message", async () => {
    const deferred = Promise.withResolvers<void>()
    const userEvents = [
      {
        type: "session.inbox.enqueued",
        data: {
          inboxID: "msg_inb_user_reset",
          sessionID,
          item: { type: "user", payload: { text: "stop that" }, delivery: "queue" },
        },
      },
      {
        type: "session.inbox.delivered",
        data: { inboxID: "msg_inb_user_reset", sessionID },
      },
    ]
    const h = await run({
      // The event stream emits enqueue + delivery when the test resolves it after six calls.
      eventStream: Stream.fromEffect(Effect.promise(() => deferred.promise)).pipe(
        Stream.flatMap(() => Stream.fromIterable(userEvents)),
        Stream.concat(Stream.never),
      ) as never,
    })
    const input = { command: "git status" }
    const out = "on branch main\nnothing to commit\nworking tree clean"
    for (let i = 1; i <= 6; i++) {
      await emit(h, "shell", input, `u_${i}`, text(out))
    }
    const failureInput = { filePath: "a.ts", oldString: "missing" }
    for (let i = 1; i <= 6; i++) {
      await Effect.runPromise(
        h.after(errorEvent("edit", failureInput, `u_error_${i}`, new Tool.Error({ message: "String not found" }))),
      )
    }
    deferred.resolve()
    await new Promise((resolve) => setTimeout(resolve, 200))
    const exit = await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "u_7"))))
    expect(Exit.isSuccess(exit)).toBe(true)
    // Signal C survives the user-turn boundary: the sixth failure was already accounted before
    // delivery, so the next identical emission is challenged through the existing doom_loop ask.
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("edit", failureInput, "u_error_7"))))
    expect(h.asserted).toHaveLength(1)
    expect(h.asserted[0]?.resources[0]).toContain(":c")
  })

  it("does not reset A or C when a synthetic inbox message is enqueued and delivered", async () => {
    const deferred = Promise.withResolvers<void>()
    const syntheticEvents = [
      {
        type: "session.inbox.enqueued",
        data: {
          inboxID: "msg_inb_syn_1",
          sessionID,
          item: { type: "synthetic", payload: { text: "detector warning" }, delivery: "steer" },
        },
      },
      {
        type: "session.inbox.delivered",
        data: { inboxID: "msg_inb_syn_1", sessionID },
      },
    ]
    const h = await run({
      eventStream: Stream.fromEffect(Effect.promise(() => deferred.promise)).pipe(
        Stream.flatMap(() => Stream.fromIterable(syntheticEvents)),
        Stream.concat(Stream.never),
      ) as never,
    })
    const input = { command: "git status" }
    const out = "on branch main\nnothing to commit\nworking tree clean"
    for (let i = 1; i <= 6; i++) await emit(h, "shell", input, `synthetic_${i}`, text(out))
    const failureInput = { filePath: "a.ts", oldString: "missing" }
    for (let i = 1; i <= 6; i++) {
      await Effect.runPromise(
        h.after(errorEvent("edit", failureInput, `synthetic_error_${i}`, new Tool.Error({ message: "String not found" }))),
      )
    }

    deferred.resolve()
    await new Promise((resolve) => setTimeout(resolve, 200))
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "synthetic_7"))))
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("edit", failureInput, "synthetic_error_7"))))
    expect(h.asserted).toHaveLength(2)
    expect(h.asserted[0]?.resources).toEqual([`shell:${DoomLoopDetector.signature("shell", input)}`])
    expect(h.asserted[1]?.resources).toEqual([`edit:${DoomLoopDetector.signature("edit", failureInput)}:c`])
  })

  it("does not re-arm a sticky circuit when a synthetic inbox message is enqueued and delivered", async () => {
    const deferred = Promise.withResolvers<void>()
    const syntheticEvents = [
      {
        type: "session.inbox.enqueued",
        data: {
          inboxID: "msg_inb_syn_2",
          sessionID,
          item: { type: "synthetic", payload: { text: "detector warning" }, delivery: "steer" },
        },
      },
      {
        type: "session.inbox.delivered",
        data: { inboxID: "msg_inb_syn_2", sessionID },
      },
    ]
    const storage = new Map<string, unknown>([[`circuit:${sessionID}`, true]])
    const h = await run({
      storage,
      eventStream: Stream.fromEffect(Effect.promise(() => deferred.promise)).pipe(
        Stream.flatMap(() => Stream.fromIterable(syntheticEvents)),
        Stream.concat(Stream.never),
      ) as never,
    })
    const input = { command: "git status" }
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "sticky_synthetic_1"))))
    expect(h.interrupts()).toBe(1)

    deferred.resolve()
    await new Promise((resolve) => setTimeout(resolve, 200))
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "sticky_synthetic_2"))))
    expect(h.interrupts()).toBe(2)
    expect(storage.get(`circuit:${sessionID}`)).toBe(true)
    expect(h.asserted).toHaveLength(0)
  })

  it("keeps active-turn streaks intact while a queued user prompt is parked or cancelled, resetting only on delivery", async () => {
    const storage = new Map<string, unknown>([[`circuit:${sessionID}`, true]])
    const hCircuit = await run({ storage })
    const probe = { command: "probe" }
    // Enqueueing a queued user prompt mid-turn must NOT prematurely re-arm a sticky circuit.
    await Effect.runPromise(
      hCircuit.publish({
        type: "session.inbox.enqueued",
        data: {
          inboxID: "msg_inb_queued_circuit",
          sessionID,
          item: { type: "user", payload: { text: "hold on" }, delivery: "queue" },
        },
      } as unknown as TestEvent),
    )
    await settleEvents()
    expect(storage.get(`circuit:${sessionID}`)).toBe(true)
    await Effect.runPromise(Effect.exit(hCircuit.before(beforeEvent("shell", probe, "qc_1"))))
    expect(hCircuit.interrupts()).toBe(1)
    // Promoting the queued user prompt (`delivered`) re-arms the circuit.
    await Effect.runPromise(
      hCircuit.publish({
        type: "session.inbox.delivered",
        data: { inboxID: "msg_inb_queued_circuit", sessionID },
      } as unknown as TestEvent),
    )
    await settleEvents()
    expect(storage.has(`circuit:${sessionID}`)).toBe(false)
    expect(Exit.isSuccess(await Effect.runPromise(Effect.exit(hCircuit.before(beforeEvent("shell", probe, "qc_2")))))).toBe(true)

    // Mid-turn Signal A streak: cancelled or parked queued prompts do not wipe Turn 1's streak.
    const h = await run()
    const input = { command: "git status" }
    const out = "on branch main\nnothing to commit\nworking tree clean"
    for (let i = 1; i <= 5; i++) await emit(h, "shell", input, `q_turn1_${i}`, text(out))
    await Effect.runPromise(
      h.publish({
        type: "session.inbox.enqueued",
        data: {
          inboxID: "msg_inb_cancelled",
          sessionID,
          item: { type: "user", payload: { text: "cancel me" }, delivery: "queue" },
        },
      } as unknown as TestEvent),
    )
    await Effect.runPromise(
      h.publish({
        type: "session.inbox.cancelled",
        data: { inboxID: "msg_inb_cancelled", sessionID },
      } as unknown as TestEvent),
    )
    await Effect.runPromise(
      h.publish({
        type: "session.inbox.enqueued",
        data: {
          inboxID: "msg_inb_parked",
          sessionID,
          item: { type: "user", payload: { text: "next turn" }, delivery: "queue" },
        },
      } as unknown as TestEvent),
    )
    await settleEvents()
    await emit(h, "shell", input, "q_turn1_6", text(out))
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "q_turn1_7"))))
    expect(h.asserted).toHaveLength(1)
    expect(h.asserted[0]?.metadata).toMatchObject({ signal: "a", count: 6 })
    // Turn 2 promotes msg_inb_parked: A resets cleanly.
    await Effect.runPromise(
      h.publish({
        type: "session.inbox.delivered",
        data: { inboxID: "msg_inb_parked", sessionID },
      } as unknown as TestEvent),
    )
    await settleEvents()
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "q_turn2_1"))))
    expect(h.asserted).toHaveLength(1)
  })

  it("resolves pre-restart or evicted inbox deliveries from session.context and fails safe on context read errors", async () => {
    const storage = new Map<string, unknown>([[`circuit:${sessionID}`, true]])
    const h = await run({
      storage,
      history: [
        { id: "msg_inb_pre_user", type: "user", text: "resume" } as unknown as SessionMessage.Info,
        { id: "msg_inb_pre_syn", type: "synthetic", text: "reminder" } as unknown as SessionMessage.Info,
      ],
    })
    await Effect.runPromise(
      h.publish({
        type: "session.inbox.delivered",
        data: { inboxID: "msg_inb_pre_syn", sessionID },
      } as unknown as TestEvent),
    )
    await settleEvents()
    expect(storage.get(`circuit:${sessionID}`)).toBe(true)

    await Effect.runPromise(
      h.publish({
        type: "session.inbox.delivered",
        data: { inboxID: "msg_inb_pre_user", sessionID },
      } as unknown as TestEvent),
    )
    await settleEvents()
    expect(storage.has(`circuit:${sessionID}`)).toBe(false)

    // Eviction past inboxCap=1 falls back to session.context accurately.
    const hEvict = await run({
      inboxCap: 1,
      history: [{ id: "msg_inb_evicted", type: "user", text: "evicted" } as unknown as SessionMessage.Info],
    })
    const input = { command: "git status" }
    const out = "on branch main\nnothing to commit\nworking tree clean"
    for (let i = 1; i <= 6; i++) await emit(hEvict, "shell", input, `evc_${i}`, text(out))
    await Effect.runPromise(
      hEvict.publish({
        type: "session.inbox.enqueued",
        data: {
          inboxID: "msg_inb_evicted",
          sessionID,
          item: { type: "user", payload: { text: "evicted" }, delivery: "queue" },
        },
      } as unknown as TestEvent),
    )
    await Effect.runPromise(
      hEvict.publish({
        type: "session.inbox.enqueued",
        data: {
          inboxID: "msg_inb_newer",
          sessionID,
          item: { type: "synthetic", payload: { text: "newer" }, delivery: "steer" },
        },
      } as unknown as TestEvent),
    )
    await Effect.runPromise(
      hEvict.publish({
        type: "session.inbox.delivered",
        data: { inboxID: "msg_inb_evicted", sessionID },
      } as unknown as TestEvent),
    )
    await settleEvents()
    // The history fold has already accounted the same user ID, so live delivery must not advance
    // the turn again. A's rebuilt streak remains at six and the next emission is Signal A.
    await Effect.runPromise(Effect.exit(hEvict.before(beforeEvent("shell", input, "evc_7"))))
    expect(hEvict.asserted).toHaveLength(1)
    expect(hEvict.asserted[0]?.resources[0]).toBe(`shell:${DoomLoopDetector.signature("shell", input)}`)

    // Failing session.context on an unknown inboxID logs WARN and skips reset.
    const failStorage = new Map<string, unknown>([[`circuit:${sessionID}`, true]])
    const hFail = await run({ storage: failStorage, failContext: true })
    await Effect.runPromise(
      hFail.publish({
        type: "session.inbox.delivered",
        data: { inboxID: "msg_inb_unknown", sessionID },
      } as unknown as TestEvent),
    )
    await settleEvents()
    expect(failStorage.get(`circuit:${sessionID}`)).toBe(true)
    expect(
      hFail.logs.some(
        (log) =>
          log.level === "Warn" &&
          log.message[0] === "doom loop inbox delivery context read failed; skipping user reset",
      ),
    ).toBe(true)
  })

  it("folds durable history into A on first touch and challenges the 7th identical emission", async () => {
    const input = { pattern: "TODO", path: "src" }
    const out = "src/a.ts:1:TODO\nsrc/b.ts:2:TODO\nsrc/c.ts:3:TODO"
    const history = Array.from({ length: 6 }, (_, i) => makeHistoryCall(`a_${i}`, "grep", input, out))
    const h = await run({ history })
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("grep", input, "a_7"))))
    expect(h.asserted).toHaveLength(1)
  })

  it("still folds legacy combined A+B warnings without counting them as tool output", async () => {
    const input = { pattern: "TODO", path: "src" }
    const out = "src/a.ts:1:TODO\nsrc/b.ts:2:TODO\nsrc/c.ts:3:TODO"
    const combined = `${DoomLoopDetector.copy.warnA("grep", 3)}\n\n${DoomLoopDetector.copy.warnB3}`
    const history = Array.from({ length: 6 }, (_, i) =>
      makeHistoryCall(`fold_combined_${i}`, "grep", input, out, i === 2 ? combined : undefined),
    )
    const h = await run({ history })
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("grep", input, "fold_combined_7"))))
    expect(h.asserted).toHaveLength(1)
  })

  it("folds five short-cycle outputs so the sixth live call warns", async () => {
    const history = Array.from({ length: 5 }, (_, i) =>
      makeHistoryCall(
        `fold_cycle_partial_${i}`,
        "shell",
        { command: `fold-cycle-${i}` },
        i % 2 === 0 ? "alpha" : "beta",
      ),
    )
    const h = await run({ history })
    const input = { command: "fold-cycle-live" }
    const result = text("beta")
    const event = completedEvent("shell", input, "fold_cycle_partial_6", result)
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "fold_cycle_partial_6"))))
    await Effect.runPromise(h.after(event))
    expect(event.result).toEqual(result)
    expect(h.synthetics).toHaveLength(1)
    expect(h.synthetics[0]?.metadata).toMatchObject({ signal: "d" })
  })

  it("folds an already alerted short cycle without producing an unexpected repeat", async () => {
    const history = Array.from({ length: 6 }, (_, i) =>
      makeHistoryCall(
        `fold_cycle_complete_${i}`,
        "shell",
        { command: `fold-complete-${i}` },
        i % 2 === 0 ? "alpha" : "beta",
      ),
    )
    const h = await run({ history })
    const input = { command: "fold-complete-live" }
    await Effect.runPromise(
      Effect.exit(h.before(beforeEvent("shell", input, "fold_cycle_complete_7"))),
    )
    await Effect.runPromise(h.after(completedEvent("shell", input, "fold_cycle_complete_7", text("alpha"))))
    expect(h.synthetics).toHaveLength(0)
    expect(h.asserted).toHaveLength(0)
  })

  it("still folds legacy A=3 warnings persisted in tool content", async () => {
    const input = { pattern: "TODO", path: "src" }
    const out = "src/a.ts:1:TODO\nsrc/b.ts:2:TODO\nsrc/c.ts:3:TODO"
    const history = Array.from({ length: 6 }, (_, i) =>
      makeHistoryCall(`fold_legacy_${i}`, "grep", input, out, i === 2 ? DoomLoopDetector.copy.warnA("grep", 3) : undefined),
    )
    const h = await run({ history })
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("grep", input, "fold_legacy_7"))))
    expect(h.asserted).toHaveLength(1)
    const sig = DoomLoopDetector.signature("grep", input)
    expect(h.asserted[0]?.resources).toEqual([`grep:${sig}`])
  })

  it("still folds legacy C warnings appended to persisted tool errors", async () => {
    const input = { filePath: "a.ts", oldString: "missing" }
    const message = "String not found in document"
    const history = Array.from({ length: 6 }, (_, i) =>
      makeHistoryError(
        `fold_error_${i}`,
        "edit",
        input,
        `${message}${i === 3 ? DoomLoopDetector.injectedFailureSuffix("edit") : ""}`,
      ),
    )
    const h = await run({ history })
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("edit", input, "fold_error_7"))))
    expect(h.asserted).toHaveLength(1)
    const sig = DoomLoopDetector.signature("edit", input)
    expect(h.asserted[0]?.resources).toEqual([`edit:${sig}:c`])
  })

  it("folds the same three-segment C window across user history and challenges the next retry", async () => {
    const input = { filePath: "a.ts", oldString: "missing" }
    const user = (id: string) => ({ id, type: "user", text: "continue" }) as unknown as SessionMessage.Info
    const batch = (segment: number) =>
      Array.from({ length: 3 }, (_, i) => makeHistoryError(`fold_window_${segment}_${i}`, "edit", input, "String not found"))
    // Segment 0 precedes user 1; segments 1 and 2 sit between users 1..2 and 2..3. The latest
    // compaction view preserves those three segments exactly as the live window does.
    const history = [...batch(0), user("fold_window_user_1"), ...batch(1), user("fold_window_user_2"), ...batch(2)]
    const h = await run({ history })
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("edit", input, "fold_window_live_1"))))
    expect(h.asserted).toHaveLength(1)
    const sig = DoomLoopDetector.signature("edit", input)
    expect(h.asserted[0]?.resources).toEqual([`edit:${sig}:c`])
  })

  it("folds user-history eviction without resurrecting segment 0", async () => {
    const input = { filePath: "a.ts", oldString: "missing" }
    const user = (id: string) => ({ id, type: "user", text: "continue" }) as unknown as SessionMessage.Info
    const history = [
      ...Array.from({ length: 3 }, (_, i) => makeHistoryError(`fold_evict_${i}`, "edit", input, "String not found")),
      user("fold_evict_user_1"),
      user("fold_evict_user_2"),
      user("fold_evict_user_3"),
    ]
    const h = await run({ history })
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("edit", input, "fold_evict_live_1"))))
    expect(h.asserted).toHaveLength(0)
  })

  it("advances from folded history when a new live user message arrives", async () => {
    const input = { filePath: "a.ts", oldString: "missing" }
    const user = (id: string) => ({ id, type: "user", text: "continue" }) as unknown as SessionMessage.Info
    const history = [
      ...Array.from({ length: 3 }, (_, i) => makeHistoryError(`fold_then_live_${i}`, "edit", input, "String not found")),
      user("fold_then_live_user_1"),
    ]
    const h = await run({ history })
    const events = [
      {
        type: "session.inbox.enqueued",
        data: {
          inboxID: "fold_then_live_user_2",
          sessionID,
          item: { type: "user", payload: { text: "continue" }, delivery: "queue" },
        },
      },
      {
        type: "session.inbox.delivered",
        data: { inboxID: "fold_then_live_user_2", sessionID },
      },
    ]
    for (const event of events) await Effect.runPromise(h.publish(event as unknown as TestEvent))
    await settleEvents()
    await Effect.runPromise(h.before(beforeEvent("edit", input, "fold_then_live_call_1")))
    await Effect.runPromise(h.after(errorEvent("edit", input, "fold_then_live_call_1", new Tool.Error({ message: "String not found" }))))
    const user3 = [
      {
        type: "session.inbox.enqueued",
        data: {
          inboxID: "fold_then_live_user_3",
          sessionID,
          item: { type: "user", payload: { text: "continue" }, delivery: "queue" },
        },
      },
      {
        type: "session.inbox.delivered",
        data: { inboxID: "fold_then_live_user_3", sessionID },
      },
    ]
    for (const event of user3) await Effect.runPromise(h.publish(event as unknown as TestEvent))
    await settleEvents()
    // Fold had segment 0 (3 failures) + user 1. Live user 2 preserved that segment and added one
    // failure; live user 3 evicts segment 0, leaving only the new failure and no C assert.
    await Effect.runPromise(Effect.exit(h.before(beforeEvent("edit", input, "fold_then_live_call_2"))))
    expect(h.asserted).toHaveLength(0)
  })

  it("evicts the least recently touched session past the cap and re-folds it from history", async () => {
    const sesA = "ses_lru_a"
    const sesB = "ses_lru_b"
    const sesC = "ses_lru_c"
    const input = { pattern: "TODO", path: "src" }
    const out = "src/a.ts:1:TODO\nsrc/b.ts:2:TODO\nsrc/c.ts:3:TODO"
    const h = await run({ history: [makeHistoryCall("lru_a1", "grep", input, out), makeHistoryCall("lru_a2", "grep", input, out)], cap: 2 })
    await emit(h, "grep", input, "lru_a3", text(out), sesA)
    await emit(h, "grep", { pattern: "b" }, "lru_b1", text("b one"), sesB)
    await emit(h, "grep", { pattern: "c" }, "lru_c1", text("c one"), sesC)
    await emit(h, "grep", { pattern: "b" }, "lru_b2", text("b one"), sesB)
    const before = await Effect.runPromise(Effect.exit(h.before(beforeEvent("grep", input, "lru_a4", sesA))))
    expect(Exit.isSuccess(before)).toBe(true)
    expect(h.asserted).toHaveLength(0)
  })

  it("degrades to a fresh state without throwing when the history read fails", async () => {
    const h = await run({ failContext: true })
    const exit = await Effect.runPromise(Effect.exit(h.before(beforeEvent("grep", { pattern: "TODO" }, "hf_1"))))
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(h.asserted).toHaveLength(0)
  })

  it("degrades to a fresh state without throwing when the KV circuit read fails", async () => {
    const input = { pattern: "TODO", path: "src" }
    const out = "src/a.ts:1:TODO\nsrc/b.ts:2:TODO\nsrc/c.ts:3:TODO"
    const history = Array.from({ length: 6 }, (_, i) => makeHistoryCall(`kf_${i}`, "grep", input, out))
    // The history is readable, but losing the fold must also discard its A streak, so the 7th
    // emission passes instead of asking. A failed read must not fail the tool call.
    const h = await run({ history, failStorage: true })
    const exit = await Effect.runPromise(Effect.exit(h.before(beforeEvent("grep", input, "kf_7"))))
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(h.asserted).toHaveLength(0)
  })

  it("degrades to a fresh state without throwing when the fold hits a defect", async () => {
    // null content makes DoomLoopFold.fold throw a TypeError while iterating the message.
    const broken = [{ type: "assistant", content: null }] as unknown as SessionMessage.Info[]
    const h = await run({ history: broken })
    const exit = await Effect.runPromise(Effect.exit(h.before(beforeEvent("grep", { pattern: "TODO" }, "df_1"))))
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(h.asserted).toHaveLength(0)
  })

  describe("intervention logging", () => {
    const fieldsOf = (h: Harness, message: string) =>
      h.logs.filter((log) => log.message[0] === message).map((log) => log.message[1] as Record<string, unknown>)
    const levelOf = (h: Harness, message: string) =>
      h.logs.find((log) => log.message[0] === message)?.level
    const guardAsk = async (h: Harness, tool: string, input: unknown, messageID: string) => {
      for (let i = 0; i < 2; i++) {
        await Effect.runPromise(Effect.exit(h.before(beforeEvent(tool, input, messageID))))
      }
      return Effect.runPromise(Effect.exit(h.before(beforeEvent(tool, input, messageID))))
    }

    it("logs structured trigger fields and never the tool input", async () => {
      const h = await run()
      const input = { command: "deploy --token super-secret-value" }
      const sig = DoomLoopDetector.signature("shell", input)
      const exit = await guardAsk(h, "shell", input, "log_trigger")
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(fieldsOf(h, "doom loop permission check")).toEqual([
        {
          sessionID,
          tool: "shell",
          signal: "guard",
          sigHash: sig,
          resource: `shell:${sig}:repeat`,
        },
      ])
      expect(levelOf(h, "doom loop permission check")).toBe("Info")
      // Pass calls are not logged; no command text is either.
      expect(h.logs).toHaveLength(2)
      expect(JSON.stringify(h.logs)).not.toContain("super-secret-value")
      expect(JSON.stringify(h.logs)).not.toContain("deploy --token")
    })

    it("logs an allowed permission result without claiming once or always", async () => {
      const h = await run()
      const input = { pattern: "TODO" }
      const exit = await guardAsk(h, "grep", input, "log_allowed")
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(levelOf(h, "doom loop permission allowed")).toBe("Info")
      expect(fieldsOf(h, "doom loop permission allowed")).toEqual([
        {
          sessionID,
          tool: "grep",
          signal: "guard",
          sigHash: DoomLoopDetector.signature("grep", input),
          resource: `grep:${DoomLoopDetector.signature("grep", input)}:repeat`,
        },
      ])
    })

    it("logs a typed rejection as WARN without its free text and preserves the hook failure", async () => {
      const h = await run()
      h.setOutcome(() => Effect.fail(new Tool.Error({ message: "Permission denied: typed-secret-value" })))
      const input = { command: "git status" }
      const exit = await guardAsk(h, "shell", input, "log_denied")
      expect(Exit.isFailure(exit)).toBe(true)
      const error = Option.getOrUndefined(Exit.findErrorOption(exit))
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(Tool.Error)
      expect((error as { _tag?: unknown })?._tag).toBe("Tool.Error")
      expect((error as { metadata?: unknown })?.metadata).toEqual({ doom_loop: "blocked" })
      const caught = await Effect.runPromise(
        Effect.fail(error as Tool.Error).pipe(
          Effect.catchTag("Tool.Error", (e) => Effect.succeed({ message: e.message, metadata: e.metadata })),
        ),
      )
      expect(caught.metadata).toEqual({ doom_loop: "blocked" })
      expect(caught.message).toContain("Permission denied: typed-secret-value")
      expect(levelOf(h, "doom loop permission not granted")).toBe("Warn")
      const fields = fieldsOf(h, "doom loop permission not granted")[0]
      expect(fields?.error).toBe("Tool.Error")
      expect(fields?.cause).toBeUndefined()
      expect(JSON.stringify(h.logs)).not.toContain("typed-secret-value")
    })

    it("logs an interruption at debug level and preserves the interrupted Exit", async () => {
      const h = await run()
      h.setOutcome(() => Effect.interrupt)
      const input = { command: "git status" }
      const exit = await guardAsk(h, "shell", input, "log_interrupt")
      expect(Exit.isSuccess(exit)).toBe(false)
      const cause = Exit.isFailure(exit) ? exit.cause : undefined
      expect(cause !== undefined && Cause.hasInterrupts(cause)).toBe(true)
      expect(levelOf(h, "doom loop permission interrupted")).toBe("Debug")
      const fields = fieldsOf(h, "doom loop permission interrupted")[0]
      expect(fields).toMatchObject({ sessionID, tool: "shell", signal: "guard" })
      expect(fields?.cause).toBeUndefined()
      expect(levelOf(h, "doom loop permission not granted")).toBeUndefined()
    })

    it("logs a plain rejection defect as WARN without converting it to a typed error", async () => {
      const h = await run()
      h.setOutcome(() => Effect.die(new Error("permission transport exploded")))
      const input = { command: "git status" }
      const exit = await guardAsk(h, "shell", input, "log_defect")
      // The defect is observed, not swallowed or replaced by a Tool.Error.
      expect(Exit.isFailure(exit)).toBe(true)
      expect(Option.isNone(Exit.findErrorOption(exit))).toBe(true)
      expect(levelOf(h, "doom loop permission not granted")).toBe("Warn")
      expect(String(fieldsOf(h, "doom loop permission not granted")[0]?.cause)).toContain(
        "permission transport exploded",
      )
    })

    it("logs a circuit defect as WARN and keeps the existing sticky behavior", async () => {
      const h = await run()
      const input = { command: "probe" }
      const out = (i: number) => `probe ${i}\nstatic line one\nstatic line two`
      for (let i = 1; i <= 13; i++) await emit(h, "shell", input, `cdf_${i}`, text(out(i)))
      h.setOutcome(() => Effect.die(new Error("circuit transport exploded")))
      await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "cdf_14"))))
      expect(h.interrupts()).toBe(1)
      const warned = fieldsOf(h, "doom loop permission not granted")[0]
      expect(levelOf(h, "doom loop permission not granted")).toBe("Warn")
      expect(warned?.error).toBeUndefined()
      expect(String(warned?.cause)).toContain("circuit transport exploded")
      // The defect still follows the existing sticky path; the next call does not re-ask.
      await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "cdf_15"))))
      expect(h.asserted).toHaveLength(1)
      expect(levelOf(h, "sticky doom loop circuit blocked the call")).toBe("Warn")
    })

    it("logs a circuit interruption at debug level without changing the existing stop", async () => {
      const h = await run()
      const input = { command: "probe" }
      const out = (i: number) => `probe ${i}\nstatic line one\nstatic line two`
      for (let i = 1; i <= 13; i++) await emit(h, "shell", input, `cint_${i}`, text(out(i)))
      h.setOutcome(() => Effect.interrupt)
      const exit = await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "cint_14"))))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(levelOf(h, "doom loop permission interrupted")).toBe("Debug")
      expect(levelOf(h, "doom loop permission not granted")).toBeUndefined()
      // Existing circuit handling still treats an interrupted ask as a stop and interrupts.
      expect(h.interrupts()).toBe(1)
    })
  })

  describe("state cleanup and leak bounds", () => {
    const sourceMeta = { source: "opencode-doom-loop-detector" }

    it("bounds pending permission requests at maxTrackedRequests and evicts the oldest unanswered entries", async () => {
      const storage = new Map<string, unknown>()
      const h = await run({ storage, requestCap: 2 })
      await Effect.runPromise(h.publish(permissionAsked("req_oldest", ["shell:oldest"], sourceMeta)))
      await Effect.runPromise(h.publish(permissionAsked("req_mid", ["shell:mid"], sourceMeta)))
      await Effect.runPromise(h.publish(permissionAsked("req_newest", ["shell:newest"], sourceMeta)))
      await settleEvents()

      // The oldest unanswered request was evicted past requestCap=2, so a late always reply ignores it.
      await Effect.runPromise(h.publish(permissionReplied("req_oldest", "always")))
      // Requests within the cap still persist approvals normally.
      await Effect.runPromise(h.publish(permissionReplied("req_mid", "always")))
      await Effect.runPromise(h.publish(permissionReplied("req_newest", "always")))
      await settleEvents()

      expect(storage.has(`approval:${projectID}:shell:oldest`)).toBe(false)
      expect(storage.get(`approval:${projectID}:shell:mid`)).toBe(true)
      expect(storage.get(`approval:${projectID}:shell:newest`)).toBe(true)
    })

    it("cleans up abandoned pending permission requests on execution end without affecting other sessions", async () => {
      const endEvents = [
        "session.execution.interrupted",
        "session.execution.failed",
        "session.execution.succeeded",
      ] as const
      for (const endType of endEvents) {
        const storage = new Map<string, unknown>()
        const h = await run({ storage })
        const sesA = `ses_end_a_${endType}`
        const sesB = `ses_end_b_${endType}`
        await Effect.runPromise(h.publish(permissionAsked("req_a", ["shell:abandoned"], sourceMeta, sesA)))
        await Effect.runPromise(h.publish(permissionAsked("req_b", ["shell:active"], sourceMeta, sesB)))
        await Effect.runPromise(
          h.publish({
            type: endType,
            data: { sessionID: sesA },
          } as unknown as TestEvent),
        )
        await settleEvents()

        await Effect.runPromise(h.publish(permissionReplied("req_a", "always", sesA)))
        await Effect.runPromise(h.publish(permissionReplied("req_b", "always", sesB)))
        await settleEvents()

        expect(storage.has(`approval:${projectID}:shell:abandoned`), endType).toBe(false)
        expect(storage.get(`approval:${projectID}:shell:active`), endType).toBe(true)
      }
    })

    it("cleans up session cache, pending inbox, pending requests, and KV circuit on session.deleted", async () => {
      const sesA = "ses_del_a"
      const sesB = "ses_del_b"
      const storage = new Map<string, unknown>([
        [`circuit:${sesA}`, true],
        [`circuit:${sesB}`, true],
      ])
      const h = await run({ storage })
      const input = { command: "git status" }
      const out = "on branch main\nnothing to commit\nworking tree clean"
      for (let i = 1; i <= 6; i++) {
        await emit(h, "shell", input, `del_a_${i}`, text(out), sesA)
      }
      await Effect.runPromise(h.publish(permissionAsked("req_del_a", ["shell:del_a"], sourceMeta, sesA)))
      await Effect.runPromise(h.publish(permissionAsked("req_del_b", ["shell:del_b"], sourceMeta, sesB)))
      await Effect.runPromise(
        h.publish({
          type: "session.inbox.enqueued",
          data: {
            inboxID: "inb_del_a",
            sessionID: sesA,
            item: { type: "user", payload: { text: "hi" }, delivery: "queue" },
          },
        } as unknown as TestEvent),
      )
      await Effect.runPromise(
        h.publish({
          type: "session.deleted",
          data: { sessionID: sesA },
        } as unknown as TestEvent),
      )
      await settleEvents()

      // Deleted session's KV circuit is removed while other session's circuit stays intact.
      expect(storage.has(`circuit:${sesA}`)).toBe(false)
      expect(storage.get(`circuit:${sesB}`)).toBe(true)

      // Deleted session's pending request is removed while other session's request still works.
      await Effect.runPromise(h.publish(permissionReplied("req_del_a", "always", sesA)))
      await Effect.runPromise(h.publish(permissionReplied("req_del_b", "always", sesB)))
      await settleEvents()
      expect(storage.has(`approval:${projectID}:shell:del_a`)).toBe(false)
      expect(storage.get(`approval:${projectID}:shell:del_b`)).toBe(true)

      // Deleted session's in-memory detector cache was dropped, so a new touch re-folds fresh state.
      const exit = await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "del_a_7", sesA))))
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(h.asserted).toHaveLength(0)
    })

    it("clears in-memory tracking maps and stops event handling when the plugin scope closes", async () => {
      const storage = new Map<string, unknown>()
      const h = await run({ storage })
      const input = { command: "git status" }
      const out = "on branch main\nnothing to commit\nworking tree clean"
      for (let i = 1; i <= 6; i++) {
        await emit(h, "shell", input, `disp_${i}`, text(out))
      }
      await Effect.runPromise(h.publish(permissionAsked("req_disp", ["shell:disp"], sourceMeta)))
      await settleEvents()

      await h.close()

      // Event stream stopped and requests cleared on disposal: late replies write nothing.
      await Effect.runPromise(h.publish(permissionReplied("req_disp", "always")))
      await settleEvents()
      expect(storage.has(`approval:${projectID}:shell:disp`)).toBe(false)

      // Sessions cache was cleared on disposal, so a call after close re-folds from empty history.
      const exit = await Effect.runPromise(Effect.exit(h.before(beforeEvent("shell", input, "disp_7"))))
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(h.asserted).toHaveLength(0)
    })
  })
})
