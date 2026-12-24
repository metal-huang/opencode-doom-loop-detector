# opencode-doom-loop-detector

English · [中文说明](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/README.zh-CN.md)

Doom-loop detection plugin for opencode v2. It catches agents stuck repeating tool calls — consecutively, in periodic rotations, or across repeated errors — and pauses execution through opencode's native `doom_loop` permission prompt.

opencode v2 currently accepts `doom_loop` in its permission schema, but no built-in code produces it. Installing this plugin restores detection with zero changes to the opencode runner.

## Install

Use the CLI:

```bash
opencode plugin add opencode-doom-loop-detector@latest
```

Or add it directly to `opencode.jsonc` (opencode installs missing npm plugins automatically on startup):

```jsonc
{
  "plugins": ["opencode-doom-loop-detector@latest"]
}
```

No configuration is required.

<details>
<summary>Note for custom source builds (e.g. PR #61328)</summary>

The official `dev` branch has no built-in doom-loop plugin. If you run a custom source build that already bundles `opencode.doom.loop` (such as the PR #61328 branch), do not enable this standalone package alongside it — host plugin-ID deduplication gives precedence to the built-in plugin and leaves the standalone package inactive. See [Host compatibility](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#host-compatibility).

</details>

## What It Catches

Counting is **per signature** (tool + canonical input) rather than by adjacency, so interleaved calls and periodic rotations cannot reset a streak; repeats only count when output is byte-identical, so productive read-edit-test loops never accumulate.

| Detector | Pattern caught | Default thresholds |
| :--- | :--- | :--- |
| **Same-message guard** | Identical tool call emitted 3 times inside one assistant message (v1 behavior) | Permission ask at 3 |
| **Signal A** | Same tool + input returning byte-identical output (ignores shell narrative `description`; hashes file URI+MIME) | Soft steer at 3, permission ask at 6 |
| **Signal B** | Multi-line outputs (≥ 3 lines) adding no new line-level information | Soft steer at 3 & 5, surgical ask at 8 (when A ≥ 3), circuit breaker at 12 |
| **Signal C** | Same tool + input failing with equivalent errors, accumulated over the current and previous two user-turn segments (segment 0 precedes the first user message; user 3 evicts it) | Soft steer at 4, permission ask at 6 |
| **Signal D** | Short outputs (0–2 lines) repeating in a multi-step cycle (period 2–16, ≥ 3 periods, ≥ 2 distinct outputs), even with varying inputs | Soft steer only (never hard-blocks) |

## Engineering Details & Progressive Reference

Full specifications live in `docs/design.md` and are linked directly by topic:

- **Detection & canonicalization**: why shell `command` text is intentionally not AST-normalized across shell dialects, how file attachments are hashed without leaking URIs, and known soft-warning false-positive boundaries (intentional polling at A=3, alternating two-file edits at D=6). → [Detection principle](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#detection-principle)
- **Permissions & escape hatch**: every hard stop routes through the native `doom_loop` permission ask; agent/session explicit rules and newer host `doom_loop: ask` rules take precedence; older hosts persist "Allow always" per project and exact resource in plugin KV (isolated across A/B/C/circuit); rejecting with feedback (`CorrectedError`) redirects the model without a sticky stop; real user messages reset per-turn counters while retaining B's seen-line memory until compaction; Signal C failures use a three-segment sliding window across user turns and clear on same-signature success or workspace file changes. → [Intervention & permissions](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#intervention)
- **Cost, memory bounds & restart recovery**: ~0.1 ms per tool call on a 199-call real incident corpus, zero I/O during detection, bounded LRU maps (4096 signatures, 10k 16-char line hashes, 64 sessions), history-fold state rebuild after restart, and no runtime dependencies beyond `@opencode/plugin`, `@opencode/schema`, and Effect. → [Cost and bounds](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#cost-and-bounds)
- **Structured logging & redaction**: lowercase Effect logger events with structured metadata (`sessionID`, `tool`, `signal`, `sigHash`, `resource`); raw commands, URIs, tokens, tool output, and user feedback are never logged. → [Logging](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#logging)

## Reports & Links

- **Incident analysis & call-by-call replays**: https://metal-huang.github.io/opencode/doom-loop-report/
- **Prior-art review of 14 agent harnesses**: https://metal-huang.github.io/opencode/doom-loop-report/prior-art.html
- **Upstream PR**: https://github.com/anomalyco/opencode/pull/61328
- **Full design spec**: [docs/design.md](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md) · **E2E notes**: [docs/e2e.md](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/e2e.md)

## Development

```bash
pnpm install
pnpm test
pnpm run typecheck
pnpm run build
```

## License

MIT
