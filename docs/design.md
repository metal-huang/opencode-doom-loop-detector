# Design

## Problem

opencode v2 accepts `doom_loop` as a permission action, but no code produces it. A repeated tool-call loop runs until the user notices. The v1 detector also missed periodic rotations, because it required three consecutive identical calls inside one assistant message.

## Host compatibility

The official `dev` branch currently has no built-in doom-loop plugin. A special source build, such as one from the PR #61328 branch, may already include a built-in implementation with the same plugin ID `opencode.doom.loop`. The standalone npm package and that built-in implementation are mutually exclusive. Host plugin-ID deduplication prefers the built-in plugin, leaving the standalone package inactive; choose one implementation and do not interpret the standalone package's inactivity as a detector malfunction.

## Detection principle

Count **per signature** (tool + canonical input), not by adjacency. For `shell` only, the top-level narrative `description` field is omitted before canonicalization, so rewording it cannot reset a streak; `command` and all other input fields still participate, and other tools retain their `description` fields. Each signature stores only its last output hash and its current streak. A repeat counts only when the output is byte-identical, so a read-edit-test cycle with real progress never builds a streak. File results are normalized to a bounded content hash of their uri and mime (the returned name is ignored), computed over the full string with a BigInt-free pass, so same-length middle-only differences remain distinct and the raw URI never enters the line store. Attachment markers are ordinary output lines for B: the same attachment contributes no novelty and a changed attachment does, with the text thresholds unchanged. No time window, no consecutive requirement: rotations of any period are caught, because each signature's streak is independent of what other signatures do in between.

Four permission-backed detectors, plus one soft-only detector:

- **Same-message guard** (v1's working dimension, unchanged): the same call emitted 3 times inside one assistant message asks once.
- **Signal A**: per-signature identical-output streak, warn 3 / block 6.
- **Signal B**: line-level information novelty, warn 3/5, surgical ask at 8 only when that signature's A streak is ≥3, circuit breaker at 12. Outputs shorter than 3 lines are exempt.
- **Signal C**: per-signature failure-equivalence streak (normalized error hash), warn 4 / block 6. Successes of other signatures do not reset it.
- **Short-output cycle**: successful observable outputs shorter than B's three-line minimum enter a separate recent-output hash window. Inputs and descriptions do not participate in this identity, so changing them cannot hide a stable output cycle. The detector searches for the smallest suffix period of at least 2 containing at least two distinct hashes and repeated for at least three complete periods. A/B/A/B/A/B warns at call 6; a single repeated short output does not qualify. The 48-hash bound permits periods through 16.

The cycle detector returns `copy.warnCycle`, mapped to synthetic metadata signal `cycle`. It never advances B/C, changes A's per-signature accounting, calls permission assert, or trips the circuit. A sustained matching suffix warns once; a non-matching suffix re-arms it while retaining bounded recent hashes, allowing a later complete cycle to warn again. Failures, unobserved calls, longer output, real user messages, compaction, and file changes clear the window. Fold replays the same successful/failed/unobserved entry points, preserving both partial-cycle progress and the already-alerted flag without emitting warnings during restore.

Concrete soft-warning false-positive boundaries: A's third identical input/output in one turn can be intentional repeated polling or inspection, so warn 3 is synthetic only and does not hard-block. Separately, productive edits alternating between two files, with changing edit inputs but stable 0–2 line receipts, can warn at call 6. The cycle reminder likewise does not advance B or the circuit and must not become a hard stop.

## Intervention

Every stop goes through the existing `doom_loop` permission ask, so intentional polling has an escape hatch. A user message resets A/C as well as B and the breaker (per-turn scope), so a periodic legitimate re-check cannot accumulate into a block over days. A denial of the circuit-breaker prompt makes the stop sticky; a rejection with feedback (`Permission.CorrectedError`) returns the feedback to the model instead of stopping.

The `permission.evaluate` hook handles only `doom_loop`. The host evaluates explicit denies first, and the hook leaves deny and non-`doom_loop` effects untouched. An allow is raised to ask unless every resource is covered by either an effective agent/current-session allow more specific than the default `*`/`*` rule or an exact resource approval in plugin KV. Agent and session rules are read separately and merged in the host's agent-then-session order, with wildcard matching and last-matching-rule precedence. Requests without an agent ID cannot resolve an agent exception but can still use an explicit session exception or KV.

Plugin asserts carry only `{ source: "opencode-doom-loop-detector" }` as identifying metadata. The event subscriber records requestID → resources only for `permission.asked` events with that marker. A corresponding `permission.replied` always writes each exact resource under an `approval:${ctx.location.project.id}:${resource}` key; once and reject write nothing, and unrelated requests are ignored. This persists new Allow always choices across restarts in the same project, keeps projects isolated, and never lets A's historical unsuffixed resource exempt B, C, or circuit. The circuit-breaker KV key remains session-scoped and is not made project-global. Agent/session/KV/event failures log warnings and fail safe to ask or no saved approval.

API limitations: evaluate receives the final allow effect but not its provenance. An allow produced by a pre-v0.3 host-saved approval is indistinguishable from the default wildcard allow, so old approvals cannot be imported safely and may require one fresh confirmation. New plugin-KV approvals do not have this ambiguity. Separately, the public API exposes no event or read path that synchronizes later host saved-permission revocations into this plugin's Always records. The implementation deliberately does not pretend to observe or clear those revocations.

Soft warnings are separate from tool results. The after hook calls `session.synthetic` with `delivery: "steer"`, `resume: false`, plugin/source metadata, and the triggering signal. The reminder text explicitly identifies the detector rather than impersonating a user. It never rewrites content, output, or error text. Successful delivery produces a structured info log containing only `sessionID`, `tool`, `signal`, and `sigHash`; failure produces a warn log with the same fields, is swallowed by `execute.after`, and has no tool-result fallback. Synthetic inbox events do not reset A/B/C or re-arm the breaker; only real user events do.

## Cost and bounds

Detection costs about 0.1 ms per tool call on a real 199-call incident corpus and performs no I/O. Permission evaluation additionally reads agent rules, current-session rules, and plugin KV, and always replies write project-scoped KV. No runtime dependencies exist beyond the opencode plugin/schema packages and Effect. Detector memory is bounded: LRU caps on the signature, unobserved and failure maps (4096 each), a 10k line store with FIFO eviction and a 1KB per-line cap, a 48-hash cycle window per session, and a 64-session LRU cache. Pending permission request IDs are retained only until a reply or session deletion; durable approvals live in KV. After a restart, state is rebuilt from durable session history (fold). The fold still strips pre-0.3 warnings embedded in completed tool content or appended to failure messages, including the legacy A=3 warning, so upgrading does not corrupt reconstructed streaks. Host image handling is a declared uncertainty: opencode may rewrite image file parts after `execute.after` (`normalizeImages`) or during `media_blob` hydration, so the live hook and a later fold can hash slightly different file parts and lose or add one A tick. This is inferred from host behavior, not reproduced in this package.

## Links

- Upstream issue: https://github.com/anomalyco/opencode/issues/59339
- Upstream PR: https://github.com/anomalyco/opencode/pull/61328
- Interactive report: https://metal-huang.github.io/opencode/doom-loop-report/
- Prior-art review of 14 harnesses: https://metal-huang.github.io/opencode/doom-loop-report/prior-art.html
