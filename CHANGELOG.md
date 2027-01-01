# Changelog

## [0.4.1] - 2027-01-01

### Fixed

- **Host-only runtime loading (drop `@opencode/schema` runtime import)**: Removed the runtime `@opencode/schema/tool` import from `src/index.ts` and dropped `@opencode/schema` from `peerDependencies` and build `--external` flags. `dist/index.js` now imports only the two modules injected by OpenCode's plugin runtime (`effect` and `@opencode/plugin`), constructing structurally identical `Tool.Error` failures locally via `Schema.TaggedError("Tool.Error", ...)` from host-provided `effect` so standalone, offline, and zero-`node_modules` local plugin directories load cleanly without `Cannot find package '@opencode/schema'`.
- **Bounded tracking maps & CI/publish alignment**: Bounded pending inbox and permission request tracking maps, fixed comment drift, and upgraded CI/publish workflows to Node 24.

### Changed

- **Pre-publish AST runtime-import gate (`scripts/check-pack.mjs`)**: Verifies with the TypeScript AST parser that `dist/index.js` imports only host-provided runtime specifiers (`effect`, `@opencode/plugin`, excluding internal/GUI/runtime/JSON subpaths and dynamic non-literal `import`/`require`), recursively verifies `src/` has zero runtime `@opencode/schema` imports (preventing silent bundler inlining), and checks `peerDependencies` matches `["@opencode/plugin", "effect"]`.
- **Real-host E2E (`scripts/e2e.ts`)**: Stages a clean zero-`node_modules` plugin directory (`package.json` + `dist/index.js` only) and adds Scenario 7 verifying `doom_loop` reject-with-feedback forwards both block copy and user feedback to the model with `metadata.doom_loop = "blocked"`.
- **Docs & metadata**: Aligned `README.md`, `docs/README.zh-CN.md`, `docs/design.md`, `docs/e2e.md`, `AGENTS.md`, `llms.txt`, and `package.json` `homepage` with host-only peer dependencies and detector source facts.

## [0.4.0] - 2026-12-25

### Changed

- **Signal C 3-segment sliding window**: Signal C failure equivalence now accumulates across the current and previous two user-turn model-output segments (`turnIndex - 2 .. turnIndex`; segment 0 precedes the first user message, user message 3 evicts it) instead of resetting on every user message, preventing unmarked Auto-resume `type: "user"` continuations from laundering repeated tool failures. A changed normalized error restarts the signature's window; same-signature success clears only that signature and workspace file changes clear all Signal C windows; Signal C continues to route through the native `doom_loop` permission prompt (`<tool>:<sigHash>:c`).
- **Bounded user-message ID deduplication**: Folded history and live `session.inbox.delivered` deliveries are deduplicated by a bounded per-session ID set (`1,024` entries FIFO), so replayed deliveries do not advance or trim the Signal C window twice while still resetting A/B/D and re-arming the sticky circuit breaker.
- **Package surface & documentation structure**: Moved the Chinese README from repository root to `docs/README.zh-CN.md` so npm consistently selects the English `README.md` as `readmeFilename`.

### Added

- **Automated real-host E2E harness** (`scripts/e2e.ts`, runnable locally via `pnpm run test:e2e`): verifies 6 scenarios against a real `opencode serve` process (Signal A baseline, Signal C baseline, Signal C cross-3-segment window, Signal C eviction boundary, Signal D short-output cycle, and Signal C repeated argument-validation failures) plus `AGENTS.md` progressive reference map.
- **Package & discoverability metadata**: Added explicit `author`, `homepage`, and `bugs` fields in `package.json`, `SECURITY.md`, repository root `llms.txt`, English/Chinese README FAQ, 14-harness prior-art summary, upstream issue links (`#59339`, `#61578`), and a pre-publish tarball verifier (`scripts/check-pack.mjs`) enforced in CI and release workflows.
- **Release workflow guardrails**: `.github/workflows/publish.yml` routes prerelease tags (`-alpha.*`, `-beta.*`, `-rc.*`) to their matching npm dist-tag with `--prerelease` GitHub Releases without touching `latest`, and extracts matching `CHANGELOG.md` release notes automatically when creating GitHub Releases.

## [0.4.0-alpha.3] - 2026-12-25

### Fixed

- Updated `scripts/check-pack.mjs` to inspect the real packed `.tgz` archive entries directly via `tar -tzf`, eliminating cross-version `npm pack --json` schema mismatches in release CI.

## [0.4.0-alpha.2] - 2026-12-25 (not published to npm: pack verification failed in CI)

### Fixed

- Fixed `scripts/check-pack.mjs` to accept both single-object and array JSON outputs from `npm pack --dry-run --json` across npm versions (fixing OIDC release publish on `npm@latest`).

## [0.4.0-alpha.1] - 2026-12-25 (not published to npm: pack verification failed in CI)

### Fixed

- Moved the Chinese README from repository root (`README.zh-CN.md`) to `docs/README.zh-CN.md` so npm consistently selects the English `README.md` as `readmeFilename`, and added a pre-publish package surface check (`scripts/check-pack.mjs`) to CI and release workflows.

### Added

- Explicit `author`, `homepage`, and `bugs` metadata in `package.json`, a `SECURITY.md` policy, and English/Chinese README FAQ, 14-harness prior-art summary, and upstream issue links (`#59339`, `#61578`).

## [0.4.0-alpha.0] - 2026-12-24

### Added

- Automated real-host local E2E harness (`scripts/e2e.ts`, runnable via `pnpm run test:e2e`) covering Signal A baseline, Signal C baseline, Signal C 3-segment cross-turn sliding window, Signal C eviction boundary, Signal D short-output cycle, and Signal C repeated argument-validation failures against a local `opencode serve` process, plus repository `AGENTS.md` progressive reference map.

### Changed

- Signal C failure equivalence now accumulates across the current and previous two user-turn model-output segments instead of resetting on every user message, preventing unmarked Auto-resume `type: "user"` continuations from laundering repeated failures. A changed normalized error restarts the signature's window; same-signature success clears only that signature and workspace file changes clear all C windows.
- Folded and live user-message deliveries are deduplicated by a bounded per-session ID set, so replayed deliveries do not advance or trim the C window twice; user messages still reset A/B/D and re-arm the circuit.

## [0.3.6] - 2026-12-23

### Fixed

- Repeated identical argument-validation rejections (same signature and same normalized error) now count toward Signal C failure streaks, so a model stuck repeating an unchanged malformed tool call is surfaced via the existing warning and `doom_loop` permission flow; fixing the arguments resets the streak.

### Changed

- Development dependencies (`@opencode/plugin` and `@opencode/schema` devDependencies) pinned to exact `2.2.5` to keep fresh installs and CI typechecks green with `effect@4.0.6`; `peerDependencies` ranges remain `^2.2.5`.
- Added GitHub Actions CI workflow (`typecheck`, `test`, `build` on push/PR to `main`) and documented `@latest` in README plugin install examples.

## [0.3.5] - 2026-12-04

### Fixed

- Aligned per-turn counter resets (`A/B/C/D`, `bStreak`) and sticky circuit-breaker re-arming with prompt promotion (`session.inbox.delivered`) rather than queue admission (`session.inbox.enqueued`), so a queued user prompt (`delivery: "queue"`) submitted mid-turn neither prematurely resets the active turn's loop streaks nor triggers a reset if cancelled via `session.inbox.cancelled` (with bounded provenance tracking and `session.context` fallback across restarts).

## [0.3.4] - 2026-12-04

### Fixed

- When both `event.agent` and `session.agent` are omitted (such as a brand-new root session before an agent is explicitly pinned), `permission.evaluate` now resolves the host's first selectable primary agent (`mode !== "subagent" && !hidden` via `agent.list`), matching host `Agent.Service.resolve` semantics and preserving unified fail-safe downgrading when session or agent rule reads fail.
- `governedByHost` now matches all universal wildcard forms (`*`, `**`, `* *`) identically to host `PermissionPolicy.isUniversalPattern` instead of checking only literal `"*"`.
- Added `"prepack": "bun run build"` and a `dist/index.js` entrypoint smoke test so published tarballs cannot carry a stale bundle.

## [0.3.3] - 2026-12-04

### Changed

- Switched synthetic soft warnings from `<system-reminder>` to OpenCode's native `<system-update>` wrapper and added an explicit instruction not to repeat or quote the block in model replies (prevents smaller local models from echoing unfamiliar XML tags as their final answer).

## [0.3.2] - 2026-12-02

### Changed

- Signal B line hashing now stores fixed 16-char hashes for every line instead of truncating long lines: lines `<= 64KB` run full volatile-token normalization + `fnv64` without dropping middle text, and lines `> 64KB` skip regex normalization and compute a BigInt-free 64-bit full-line raw hash.
- When a host or user configuration already defines a `doom_loop` `ask` rule, the standalone plugin steps aside so host `PermissionSaved` remains the single source of truth.
- Permission ask metadata now carries only structured non-sensitive facts (`source`, `signal`, `tool`, `count`, and optional `aStreak`), omitting raw command/argument summaries.

### Fixed

- Resolved `session.agent` as a fallback when `event.agent` is omitted in permission evaluation, matching host agent-resolution semantics and keeping fail-safe behavior on session/agent lookup errors.
- Identified host-wrapped `Tool.Error` by structural `_tag` (`"Tool.Error"`) rather than `instanceof Tool.Error`, fixing cross-realm `Permission.CorrectedError` handling when compiled hosts do not share `@opencode/schema` with external plugins.
- Verified standalone `dist/index.js` end-to-end inside real `opencode v2.4.3` TUI (Signal A and Signal B loops, synthetic reminder delivery, Allow once, and Reject).

## [0.3.1] - 2026-12-01

### Changed

- Unified the short-output cycle reminder as Signal D, including `d` / `a+d` metadata and log labels. Detection behavior, thresholds, and window bounds are unchanged.

## [0.3.0] - 2026-12-01

### Added

- Native `session.synthetic` soft reminders with `delivery: "steer"` and `resume: false`. A, B, C, and Signal D warnings identify the plugin as their source and leave original tool content, output, and errors unchanged.
- Default `doom_loop: ask` evaluation without changing other actions or relaxing explicit denies. More-specific agent and current-session allow rules are respected.
- Project-scoped, exact-resource Always approvals in plugin KV. They survive restarts in the same project, remain isolated between projects and between A/B/C/circuit, and are never written for once or reject replies.
- Signal D provides soft-only short-output cycle detection for successful observable 0–2 line outputs. A bounded recent hash window recognizes periods 2–16 after three complete cycles; changing inputs cannot hide a cycle, while single repeated receipts and non-periodic outputs do not qualify. It never advances B/C, requests permission, or trips the circuit.
- Regression coverage for native reminder delivery, permission defaults and persistence, shell description normalization, Signal D and its negative cases, legacy history folding, attachment identity, and structured logging.

### Changed

- Signal A retains its existing warn 3 / block 6 thresholds; its soft reminder still fires on the third byte-identical output, not the second.
- Shell signatures ignore only the top-level narrative `description` field. Rewording a description preserves a streak, while changing the command creates a distinct signature.
- Permission and reminder logs use structured fields without warning bodies, tool input, or tool output. Successful synthetic deliveries log at info level; failed deliveries log a warning with a structured cause and never fall back to modifying tool results.
- The standalone package is mutually exclusive with a source build that already contains a built-in plugin with ID `opencode.doom.loop`. Built-in plugins win host ID deduplication, so choose one implementation rather than treating an inactive standalone package as a detection failure.

### Fixed

- Restart folding remains compatible with warnings that pre-0.3 versions embedded in completed tool content or appended to tool errors, including legacy A=3 and combined A+B warnings.
- File attachment handling retains full URI and MIME identity while ignoring returned names, so renamed attachments do not reset detection and changed attachments still count as new information.

### Compatibility and limitations

- Host saved allows created before v0.3 may require one fresh confirmation because the public evaluate API cannot distinguish them from the default wildcard allow.
- The public API provides no channel for synchronizing later host saved-permission revocations into the plugin's own Always KV records; the plugin does not claim to clear those records automatically.
- A legitimate alternating edit sequence with changing inputs but stable short receipts can trigger Signal D. This is a soft-only false-positive boundary, not a hard block or circuit condition.

## [0.2.0] - 2026-11-13

### Added

- Structured logs for permission checks, allowed and rejected outcomes, interruptions, and sticky circuit-breaker stops.
- Regression coverage for file results, saved-permission isolation, state-restore failures, and intervention logging.
- Real opencode v2.2.7 standalone end-to-end coverage for Signal A and circuit-breaker approval and rejection.

### Changed

- File attachment identity now uses the full URI and MIME type, ignoring the returned file name so renaming alone cannot reset repeat detection.
- Attachment changes participate in Signal B novelty: changed attachments count as new information, while unchanged or renamed attachments do not.
- New Always allow approvals are isolated between Signals A, B, C, and the circuit breaker. Legacy bare-resource approvals remain applied to Signal A.
- Permission-request interruptions are logged at debug level instead of being reported as rejections.

### Fixed

- Different file-only or mixed text-and-file results no longer collapse into an empty output and falsely trigger Signal A.
- File fingerprints remain distinct during volatile-token normalization and use bounded markers without sampling large URIs.
- Malformed non-string attachment metadata no longer throws during result accounting.
- State restoration retains fresh-state fallback for typed failures and defects, with readable warning logs.
- Permission failure logs no longer include free-form correction feedback; typed failures record only the error type.
