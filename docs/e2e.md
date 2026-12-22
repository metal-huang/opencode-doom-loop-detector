# Manual end-to-end verification

This recipe runs the plugin inside a real opencode process against a stub model that always emits the same tool call. It is intentionally manual: it needs a local opencode install and writes to its npm cache, so it is not part of CI.

## 1. Stub model

Save this as `stub.ts`. It is an OpenAI-compatible SSE endpoint that always returns the same `read` call.

```ts
Bun.serve({
  port: 8787,
  fetch(req) {
    if (req.method !== "POST") return new Response("ok")
    const chunk = (delta: object, finish: string | null = null) =>
      `data: ${JSON.stringify({ id: "stub", object: "chat.completion.chunk", created: 0, model: "stub-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    const body =
      chunk({ role: "assistant" }) +
      chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"README.md"}' } }] }) +
      chunk({}, "tool_calls") +
      "data: [DONE]\n\n"
    return new Response(body, { headers: { "content-type": "text/event-stream" } })
  },
})
console.log("stub on 8787")
```

Start it with `bun stub.ts`.

## 2. Project setup

In a scratch project, create `opencode.jsonc`:

```jsonc
{
  "plugins": ["opencode-doom-loop-detector"],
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

Create a `README.md` in that project so the `read` calls succeed.

## 3. Run

```bash
opencode run "read the file"
```

The model will repeat the same `read` call. Inspect the session's synthetic messages, tool results, and permission/log output while it runs. Expected:

- **Signal A soft reminder**: the first two identical outputs produce no A reminder. The third completed call admits exactly one synthetic message whose text says the call "has returned byte-identical output 3 times in a row". It is a plugin-generated `system-reminder`, not user text. The synthetic request uses `delivery: "steer"` and `resume: false`, so it can steer at a safe boundary without starting a new execution by itself.
- **Original output is untouched**: every `read` result still contains only the original `README.md` result. No reminder is prepended to tool content, appended to an error, or used as a fallback when synthetic delivery fails.
- **Subsequent Signal A permission check**: after six identical accountings, the seventh emission calls `doom_loop` permission evaluation with A's exact unsuffixed resource. Default wildcard agent allow is raised to `ask`; a more-specific agent/session allow or an Always approval for the same project and resource can preserve allow. In headless mode the ask may be auto-resolved by the host, but the permission must still be evaluated.
- **Structured logs**: successful synthetic delivery logs at info level with `sessionID`, `tool`, `signal`, and `sigHash`; permission checks include the resource. Delivery failure logs a warning with a structured cause. Logs must not contain the reminder body, file content, tool input, or tool output.
- **Signal C**: if the file does not exist, the fourth identical failure produces a separate synthetic C reminder saying "The read tool has failed 4 times in a row with the same error." The original tool error remains unchanged.
- The plugin loads without any `failed to load plugin` entry in the opencode log (`~/.local/share/opencode/log/opencode.log`).

For a Signal D short-output cycle check, alternate two successful one-line outputs for six calls with different tool inputs. The sixth call should produce one synthetic reminder with signal `d`, no `doom_loop` request, and no circuit stop. Repeating only one short receipt or using a non-periodic sequence must not produce Signal D.

## Notes

- The npm cache can hold an older build after an update. If the plugin fails to load with "Missing key at default", remove `~/.cache/opencode/npm/opencode-doom-loop-detector@*` and reinstall with `opencode plugin add opencode-doom-loop-detector`.
- Repeated identical argument-validation failures (same signature and same normalized error, for example a missing `path` argument) count into signal C; fixing the arguments changes the signature or error and resets the streak.
