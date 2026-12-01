# Changelog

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
