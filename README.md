# opencode-doom-loop-detector

Doom-loop detection for opencode v2, as an external plugin.

opencode v2 currently has no doom-loop detection: the `doom_loop` action is still accepted by the permission schema, but no code produces it. This plugin restores detection for anyone who installs it, with no changes to the opencode runner.

## What it catches

Four permission-backed detectors, plus separate soft-only Signal D for short-output cycles:

1. **Same-message guard** (the v1 behavior, unchanged): the same call emitted 3 times inside one assistant message asks once.
2. **Signal A** — per-signature identical-output streak (warn 3, block 6). Counting is per signature, so periodic rotations and interleaved calls never reset it. A repeat only counts when the output is byte-identical, so a read-edit-test cycle with real progress never builds a streak. Shell signatures ignore only the narrative `description` field: rewording it preserves the streak, while changing `command` creates a different signature (shell command text normalization is deliberately omitted to avoid cross-shell dialect bugs and preserve A's exact-input guarantee; command variants are handled by Signal B on the output side). File results use a fixed-size marker containing a hash of the full uri and mime (the returned name is ignored), so a changed attachment changes the file identity aside from hash collisions while a renamed file keeps the same identity.
3. **Signal B** — line-level information novelty (warn 3/5, surgical ask at 8 only when that signature's A streak is ≥3, circuit breaker at 12). Outputs shorter than 3 lines are exempt. File attachment markers count as output lines: the same attachment adds nothing new, a changed attachment counts as new information.
4. **Signal C** — per-signature failure-equivalence streak (warn 4, block 6). Volatile error tokens are normalized, and successes of other signatures do not reset it.
5. **Signal D — short-output cycle**: successful, observable outputs with 0–2 normalized lines enter a bounded 48-hash recent window. A suffix of at least three complete periods, with period 2–16 and at least two distinct outputs, produces one `d` synthetic reminder (for example A/B/A/B/A/B at call 6). Inputs may change without hiding the cycle; a single repeated receipt does not qualify. Signal D never feeds B/C, asks permission, or trips the circuit. A sustained cycle does not remind again until the pattern breaks, and user messages, compaction, file changes, failures, unobserved calls, and longer outputs clear the window.

Every stop goes through the existing `doom_loop` permission ask, so intentional polling always has an escape hatch. The plugin's evaluate hook raises the default agent's `*: allow` to `ask` for `doom_loop` only. Other actions are untouched, and host-evaluated explicit denies remain denied.

An effective, more-specific agent or current-session `doom_loop` allow rule is respected, including wildcard resource matching and the host's agent-then-session precedence; the default `*`/`*` allow is not treated as an intentional exemption. When a newer host (or user config) already sets a `doom_loop` `ask` rule, the hook steps aside so host `PermissionSaved` stays the single source of truth (revocations take effect immediately and host-saved approvals are never downgraded). On older hosts that fall through to `*`/`* -> allow`, "Allow always" is persisted per exact resource within `ctx.location.project.id`, survives restarts in the same project, and is never shared with another project. "Once" and "reject" are never saved. A, B, C, and circuit resources remain isolated, so one signal's always approval cannot exempt another. Permission metadata carries only non-sensitive structured facts (`source`, `signal`, `tool`, `count`, optional `aStreak`) — raw commands, URLs, and tokens never enter permission events; only requests carrying this plugin's `source` marker enter its approval table.

The evaluate API exposes only the final effect, not whether an allow came from an old host-saved approval or the default wildcard. Consequently, approvals saved before v0.3 cannot be imported reliably and may require one fresh confirmation after upgrading. Their historical unsuffixed A resource remains distinct from B/C/circuit. There is also no public synchronization channel by which revoking a host saved permission can revoke this plugin's own KV Always record; the plugin does not claim to synchronize such revocations. A user message resets A/C as well as B and the breaker (per-turn scope), so a periodic legitimate re-check cannot accumulate into a block over days.

Known soft-warning boundaries: A can remind on the third identical input/output call in one turn, even for intentional repeated polling or inspection; this tier never hard-blocks. Separately, legitimate edits alternating between two files can have stable short receipts even when every edit input changes, satisfying Signal D at six calls. Both reminders are synthetic and soft-only; Signal D does not advance B or the circuit breaker.

## Install

Compatibility with source builds: the official `dev` branch currently has no built-in doom-loop plugin. Special source builds may already bundle one under the plugin ID `opencode.doom.loop`, for example a build from the PR #61328 branch. Do not enable the standalone npm plugin alongside that built-in plugin. When the host deduplicates plugins by ID, the built-in plugin takes precedence and the standalone package may remain inactive. Choose either the built-in or standalone implementation; do not misread the standalone package's inactivity as a detection failure.

Either use the CLI:

```bash
opencode plugin add opencode-doom-loop-detector
```

Or add the package to your `opencode.jsonc` directly (opencode installs missing npm plugins automatically at startup):

```jsonc
{
  "plugins": ["opencode-doom-loop-detector"]
}
```

No configuration is required. The default thresholds are the ones above.

## How it works

- The detector is a zero-dependency pure module plus a thin plugin on the public `@opencode/plugin` API.
- State is kept in memory with bounded maps (LRU caps) and a bounded line store, and is rebuilt from durable session history after a restart.
- Detection costs about 0.1 ms per tool call on a real 199-call incident corpus and performs no I/O. Permission evaluation additionally reads agent rules, current-session rules, and plugin KV; an always reply writes the exact approved resources to project-scoped KV. There are no runtime dependencies beyond the opencode plugin/schema packages and Effect.
- A denial of the circuit-breaker prompt makes the stop sticky (until the user speaks); a rejection with feedback (`Permission.CorrectedError`) returns the feedback to the model instead of stopping.
- Soft warnings use native `session.synthetic` messages with `delivery: "steer"` and `resume: false`. Their text identifies the plugin as the source, and metadata records that source and the signal. Tool content, output, and errors remain unchanged. Only real user messages reset A/B/C or the circuit breaker; synthetic reminders do not. A delivery failure leaves a warn log, does not fail `execute.after`, and does not fall back to modifying the tool result.
- Permission event, agent-read, session-read, and approval-KV failures leave warn logs and fail safe: an uncertain allow becomes ask, a failed always write is not remembered, and an explicit deny is never relaxed. When a permission evaluation omits `agent`, the plugin resolves `session.agent` and then the host's default selectable primary agent (`agent.list`, skipping subagents and hidden agents); if no selectable primary agent exists or rule reads fail, it falls back safely to saved approval or `ask`.
- Interventions are logged through the host's Effect logger with lowercase messages and structured fields (`sessionID`, `tool`, `signal`, `sigHash`, plus `resource` for permission prompts): successful synthetic deliveries and permission checks/allowed results at info level; interruptions at debug level; failed synthetic deliveries, denials, typed failures, plain defects, and sticky circuit blocks at warn level. Warning text, tool input, commands, file content, URIs, and tool output are not included as fields. Typed permission failures log only the error tag; plain permission defects may include the cause. CorrectedError feedback and host reason text are not logged. The assert result itself cannot distinguish once from always, so result logs only state that the request was allowed; persistence uses permission events instead. State-restore failures keep their existing warning.

## Verification

- This package: 114 tests pass (57 detector + 55 integration + 2 load smoke tests); `bun test`, `bun run typecheck`, and `bun run build` are clean.
- Upstream PR: 78 doom-loop core tests + host permission, schema, and TUI permission tests pass; typecheck, docs build, and `oxlint` are clean.
- Upstream PR: https://github.com/anomalyco/opencode/pull/61328
- Incident analysis and call-by-call replays: https://metal-huang.github.io/opencode/doom-loop-report/
- Prior-art review of 14 harnesses: https://metal-huang.github.io/opencode/doom-loop-report/prior-art.html

## License

MIT
