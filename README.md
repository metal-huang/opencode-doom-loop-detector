# opencode-doom-loop-detector

English · [中文说明](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/README.zh-CN.md)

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

Signal A and Signal C count **per signature** (`tool` + canonical input) rather than by adjacency, so interleaved calls and periodic rotations cannot reset their streaks. Signal A counts a repeat only when output is byte-identical (so productive read-edit-test loops with changing outputs do not advance Signal A); Signal B tracks session-wide multi-line novelty (any novel multi-line output resets `bStreak`); Signal C tracks normalized equivalent errors across three user-turn segments; and Signal D detects short-output cycles with ≥ 2 distinct outputs.

| Detector | Pattern caught | Default thresholds |
| :--- | :--- | :--- |
| **Same-message guard** | Identical-signature tool call emitted 3 times inside one assistant message (not required to be consecutive; v1 single-message scope) | Permission ask before the 3rd emission |
| **Signal A** | Same tool + canonical input returning byte-identical output (ignores shell narrative `description`; hashes file URI+MIME) | Soft steer at 3, permission ask after 6 (before the 7th emission) |
| **Signal B** | Multi-line outputs (≥ 3 non-blank/non-separator lines, with numbers/durations/timestamps/hex IDs normalized before comparison) adding low line-level novelty (`novel < 2` and `novel / lines < 0.5`) | Soft steer at 3 & 5, surgical ask after 8 (before the 9th emission, when A ≥ 3), circuit breaker ask after 12 (before the 13th emission) |
| **Signal C** | Same tool + canonical input failing with equivalent normalized errors (including repeated identical argument-validation rejections), accumulated over the current and previous two user-turn segments (segment 0 precedes the first user message; user 3 evicts it) | Soft steer at 4, permission ask after 6 (before the 7th emission) |
| **Signal D** | Short outputs (0–2 lines) repeating in a multi-step cycle (period 2–16, ≥ 3 periods, ≥ 2 distinct outputs), even with varying inputs | Soft steer only (never hard-blocks) |
| **Unobserved layer** | `question` calls and running background `shell` calls (`metadata.status === "running"`), which bypass A/B/C/D | One-time permission ask after 6 accountings (before the 7th emission) |

> **Exemption**: Outer Code Mode `execute` calls are skipped so only inner tool calls are accounted.

## Engineering Details & Progressive Reference

Full specifications live in `docs/design.md` and are linked directly by topic:

- **Detection & canonicalization**: why shell `command` text is intentionally not AST-normalized across shell dialects, how file attachments are hashed without leaking URIs, and known soft-warning false-positive boundaries (intentional polling at A=3, alternating two-file edits at D=6). → [Detection principle](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#detection-principle)
- **Permissions & escape hatch**: every hard stop routes through the native `doom_loop` permission ask; agent/session explicit rules and newer host `doom_loop: ask` rules take precedence; older hosts persist "Allow always" per project and exact resource in plugin KV (isolated across A/B/C/circuit); rejecting with feedback (`CorrectedError`) redirects the model without a sticky stop; real user messages reset per-turn counters while retaining B's seen-line memory across turns (tightened to the newest 1,000 hashes on run end, capped at 10k with oldest-half FIFO eviction, cleared on compaction); Signal C failures use a three-segment sliding window across user turns and clear on same-signature success or workspace file changes. → [Intervention & permissions](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#intervention)
- **Cost, memory bounds & restart recovery**: in-process hash counting with zero I/O during detection (sub-millisecond on short tool outputs, scaling linearly with output size), bounded memory (4,096-entry LRU maps for signatures/unobserved/failures, a 10k oldest-half FIFO store of 16-char line hashes tightened to 1,000 on run end, 64-session LRU), history-fold state rebuild after restart, and no runtime dependencies beyond `peerDependencies` (`@opencode/plugin@^2.2.5`, `@opencode/schema@^2.2.5`, `effect@4.0.6`). → [Cost and bounds](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#cost-and-bounds)
- **Structured logging & redaction**: lowercase Effect logger events with structured metadata (`sessionID`, `tool`, `signal`, `sigHash`, `resource`); raw commands, URIs, tokens, tool output, and user feedback are never logged. → [Logging](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#logging)

## Prior-Art Summary (14 Agent Harnesses)

Before designing this detector, we audited loop handling across 14 agent harnesses at the source level:

- **Adjacent-only counters** (`opencode v1`, `Cline`, `Roo Code`, `crewAI`, `AutoGPT`, `takt`): any intervening tool call resets the streak (even when `takt` includes `resultHash` in its 4-tuple), so periodic rotations (`status → diff --stat → diff file`) never trigger.
- **Cross-step streak without output gating or remind-only / short-window guards** (`kimi-code`, `OpenClaw`, `deepseek-harness`): `kimi-code` tracks cross-step streaks (3/5/8/12) without checking output identity; `OpenClaw`'s 30-call window with a 20-call block threshold cannot catch a period-4 rotation (at most 8 occurrences of any single signature per 30-call window, well below the 20-call block tier); and `deepseek-harness`'s remind-only prompts fail when a model acknowledges the loop and keeps calling tools.
- **K-period + LLM detectors** (`gemini-cli`): detect rotations, but hard-reset on user messages and add LLM cost, latency, and nondeterminism.
- **No general inline tool-loop gate** (`Claude Code`, `Codex` outside goal mode, `pi`, `AgentSight`): leave arbitrary tool-call loops unhandled inline at the harness layer (`AgentSight` provides out-of-process observability without an inline gate).
- **This plugin**: tracks Signal A and Signal C streaks **per signature** without time windows, gates Signal A on **byte-identical output**, tracks multi-line novelty (Signal B), normalized error streaks across 3 user-turn segments (Signal C), and soft short-output cycles (Signal D), runs locally with zero LLM calls, and pauses through native `doom_loop` permission asks.

Full source-level matrix and call-by-call PR replays: [Prior-art review of 14 agent harnesses](https://metal-huang.github.io/opencode/doom-loop-report/prior-art.html).

## FAQ

### Does this replace opencode's built-in `doom_loop`?

No. Upstream `dev` currently has no built-in producer for `doom_loop`, so this standalone package supplies detection through the existing `doom_loop` permission action. If you run a custom source build that already bundles `opencode.doom.loop` (such as PR #61328), host plugin-ID deduplication keeps the built-in plugin active instead. See [Host compatibility](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#host-compatibility).

### Why gate Signal A on byte-identical output instead of only tool input?

Productive loops often repeat the same command (such as running tests after edits) while producing changing output. Requiring byte-identical output ensures real progress never accumulates a streak.

### Why not normalize shell commands with a shell AST parser?

Guessing syntax equivalence across `bash`, PowerShell, and `cmd.exe` risks merging distinct commands and weakens Signal A's exact-input proof contract. Command rewrites are caught on the output side by Signal B instead. See [Detection principle](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#detection-principle).

### What happens after clicking "Allow always"?

On newer hosts with default `doom_loop: ask`, approval persists in host `PermissionSaved`. On older hosts, this plugin persists the exact `(project, resource)` approval in plugin KV, isolated across Signal A, B, C, and the circuit breaker so allowing one polling command does not disable unrelated loop guards. See [Intervention & permissions](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md#intervention).

### Can legitimate read–edit–test loops trigger hard blocks?

No for normal changing output. Two known soft-warning-only boundaries are documented: intentional identical polling at `A=3`, and alternating two-file edits with identical 0–2 line receipts at `D=6` (Signal D never hard-blocks or trips the circuit).

## Reports & Links

- **Incident analysis & call-by-call replays**: https://metal-huang.github.io/opencode/doom-loop-report/
- **Prior-art review of 14 agent harnesses**: https://metal-huang.github.io/opencode/doom-loop-report/prior-art.html
- **Upstream tracking issue**: https://github.com/anomalyco/opencode/issues/59339
- **Upstream quantified v2 incident**: https://github.com/anomalyco/opencode/issues/61578
- **Upstream PR**: https://github.com/anomalyco/opencode/pull/61328
- **Full design spec**: [docs/design.md](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/design.md) · **E2E notes**: [docs/e2e.md](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/docs/e2e.md) · **Security policy**: [SECURITY.md](https://github.com/metal-huang/opencode-doom-loop-detector/blob/main/SECURITY.md)

## Development

```bash
pnpm install
pnpm test
pnpm run typecheck
pnpm run build
```

## License

MIT
