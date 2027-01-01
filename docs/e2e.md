# End-to-end verification

This guide verifies the compiled plugin (`dist/index.js`) inside a real local `opencode` process against a stub OpenAI-compatible model. It requires a local `opencode` CLI on `PATH`, so it is run locally rather than in CI.

## 1. Automated real-host E2E (recommended)

Run the bundled harness in [scripts/e2e.ts](../scripts/e2e.ts):

```bash
pnpm run test:e2e
```

What `scripts/e2e.ts` does:

1. Builds `dist/index.js` and creates two **separate sibling temp directories**:
   - `workspace/` — a clean git repo containing `README.md`, `alpha.txt`, and `beta.txt`.
   - `runtime/` — holds `OPENCODE_DB` (`e2e.db`), a clean staged `plugin/` directory (containing only `package.json` and `dist/index.js` with zero `node_modules`, proving the bundle loads solely via host-provided `effect` and `@opencode/plugin`), `OPENCODE_CONFIG_DIR` (`opencode.jsonc` pointing `plugins` at that staged directory), `OPENCODE_TEST_HOME`, and `XDG_*` directories. It never touches your global opencode npm cache.
2. Starts an in-process stub SSE model on an ephemeral port and spawns a real `opencode serve` process against `workspace/`.
3. Drives 7 scenarios through the real HTTP API (`/api/session`, `/api/session/:id/prompt`, `/api/session/:id/permission`, `/api/experimental/session/:id/export`) and asserts:
   - **Signal A baseline**: 3rd identical `read` emits 1 synthetic A reminder; 7th emission raises a pending `doom_loop` permission ask with unsuffixed `read:<sigHash>`; original tool outputs are untouched.
   - **Signal C baseline**: 4th identical failing `read` emits 1 synthetic C reminder; 7th emission raises a pending `doom_loop` permission ask with `read:<sigHash>:c`; original tool errors are untouched.
   - **Signal C cross-3-segment window**: 3 failures in turn 1 + unmarked `type: "user"` prompt (simulating Auto-resume) + 2 failures in turn 2 (4th triggers synthetic C reminder) + 2nd `type: "user"` prompt + 2 emissions in turn 3 raises `read:<sigHash>:c`.
   - **Signal C eviction boundary**: 3 failures in turn 1 followed by 3 subsequent user messages evicts turn 1; 3 fresh failures in turn 4 produce 0 reminders and 0 permission asks.
   - **Signal D short-output cycle**: 6 alternating 1-line `glob` outputs across 6 distinct patterns emit 1 synthetic D reminder with 0 Signal A reminders and 0 permission asks.
   - **Signal C argument-validation failures**: 7 identical invalid `read({})` calls (missing required `path`) emit 1 synthetic C reminder on the 4th failure and raise `read:<sigHash>:c` on the 7th emission.
   - **Signal A reject-with-feedback**: rejecting the 7th emission's `doom_loop` prompt with feedback verifies the plugin's locally constructed `Tool.Error` (`_tag: "Tool.Error"`, `metadata.doom_loop: "blocked"`) is caught cleanly by the real host without `@opencode/schema` at runtime and forwards both block copy and user feedback to the model.
4. Verifies `opencode.log` contains no `failed to load plugin` entries, stops `opencode serve`, and deletes the temp directory (set `KEEP_E2E_TMP=1` to inspect it on failure).

> **Important isolation rule**: Never place `OPENCODE_DB`, `OPENCODE_CONFIG_DIR`, or probe logs inside the E2E workspace directory. OpenCode snapshots workspace files on each step; WAL writes inside the workspace trigger `session.step.ended.files` on every step, calling `filesChanged()` and silently clearing Signal C.

## 2. Manual recipe (`opencode run`)

If you prefer to observe interactive or CLI output manually against a standalone stub:

### Stub model

Save this as `stub.ts`. It is an OpenAI-compatible SSE endpoint that always returns the same `read` call:

```ts
Bun.serve({
  port: 8787,
  fetch(req) {
    if (req.method !== "POST") return new Response("ok")
    const chunk = (delta: object, finish: string | null = null) =>
      `data: ${JSON.stringify({ id: "stub", object: "chat.completion.chunk", created: 0, model: "stub-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    const body =
      chunk({ role: "assistant" }) +
      chunk({ tool_calls: [{ index: 0, id: `call_${crypto.randomUUID()}`, type: "function", function: { name: "read", arguments: '{"path":"README.md"}' } }] }) +
      chunk({}, "tool_calls") +
      "data: [DONE]\n\n"
    return new Response(body, { headers: { "content-type": "text/event-stream" } })
  },
})
console.log("stub on 8787")
```

Start it with `bun stub.ts`.

### Project setup

In a scratch project, create `opencode.jsonc`:

```jsonc
{
  "plugins": ["opencode-doom-loop-detector@latest"],
  "provider": {
    "stub": {
      "npm": "@ai-sdk/openai-compatible",
      "options": { "baseURL": "http://127.0.0.1:8787/v1" },
      "models": { "stub-model": {} }
    }
  },
  "model": "stub/stub-model"
}
```

Create a `README.md` in that project so the `read` calls succeed, then run:

```bash
opencode run "read the file"
```

Expected behavior:

- **Signal A soft reminder**: the first two identical outputs produce no A reminder. The third completed call admits one synthetic reminder wrapped in `<system-update>` (`delivery: "steer"`, `resume: false`) stating the call "has returned byte-identical output 3 times in a row".
- **Original output is untouched**: every `read` result contains only the original `README.md` content.
- **Subsequent Signal A permission check**: after six identical accountings, the seventh emission evaluates `doom_loop` permission with A's exact unsuffixed resource. (In headless `opencode run`, the ask may be auto-resolved by the host; use `scripts/e2e.ts` with `opencode serve` to inspect pending permission prompts directly.)
- **Signal C**: if the file does not exist, the fourth identical failure produces a synthetic C reminder ("The read tool has failed 4 times in a row with the same error."), and repeated failures persist across up to 3 model-output segments when intervening user messages arrive without workspace file changes.
- **Signal D**: alternate two successful one-line outputs for six calls with different tool inputs; the sixth call produces one synthetic reminder with signal `d`, no `doom_loop` request, and no circuit stop.
- **Structured logs**: successful synthetic delivery logs `sessionID`, `tool`, `signal`, and `sigHash` without logging reminder text, file content, tool input, or tool output; the opencode log (`~/.local/share/opencode/log/opencode.log`) must not contain `failed to load plugin`.

## Notes

- The npm cache can hold an older build after an update. If a cached npm install fails to load with "Missing key at default", remove `~/.cache/opencode/npm/opencode-doom-loop-detector@*` and reinstall with `opencode plugin add opencode-doom-loop-detector@latest`.
- Repeated identical argument-validation failures (same signature and same normalized error, for example a missing `path` argument) count into signal C; fixing the arguments changes the signature or error and resets the streak.
