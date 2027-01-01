# AGENTS.md

Repository guide for AI coding agents working on `opencode-doom-loop-detector`.

## Progressive Reference Map

Read only what the current task requires:

- **User-facing overview & install**: [README.md](README.md) · [docs/README.zh-CN.md](docs/README.zh-CN.md)
- **Security policy**: [SECURITY.md](SECURITY.md)
- **Full architecture, thresholds, permission & fold semantics**: [docs/design.md](docs/design.md)
- **Real-host end-to-end verification (automated + manual recipe)**: [docs/e2e.md](docs/e2e.md)
- **Release history**: [CHANGELOG.md](CHANGELOG.md)
- **Gate manifest & local hooks**: [gate/manifest.json](gate/manifest.json)

## Layout

- `src/detector.ts` — Pure state machine (Signals A/B/C/D, same-message guard, 3-segment Signal C sliding window, normalization, LRU bounds)
- `src/fold.ts` — Restart recovery from `SessionMessage.Info[]` (replay history into detector state)
- `src/index.ts` — OpenCode v2 Effect plugin wiring (`execute.before`, `execute.after`, `permission.evaluate`, `session.*` events)
- `test/detector.test.ts`, `test/plugin.test.ts` — Unit & in-process mock-host integration tests
- `scripts/e2e.ts` — Automated real-host E2E harness against local `opencode serve` (local-only, excluded from npm tarball and CI)
- `scripts/check-pack.mjs` — Pre-publish package surface check (ensures root has only English `README.md`, required metadata fields exist, and tarball contents match expectations)
- `gate/` — Zero-dependency repo gates run by `.githooks/pre-commit` (`hooks_guard.mjs`, `doc_links.mjs`, `allow_expiry.mjs`)

## Development & Verification Commands

- **Package manager**: Use `pnpm` for installing/updating dependencies (`pnpm-lock.yaml` is the lockfile); do not generate `package-lock.json`.
- **Standard local checks** (required before commit):
  ```bash
  pnpm run typecheck
  pnpm test
  pnpm run build
  pnpm run check:pack
  node gate/doc_links.mjs
  node gate/hooks_guard.mjs
  node gate/allow_expiry.mjs src test
  ```
- **Real-host E2E** (requires a local `opencode` CLI on `PATH`, runs against `dist/index.js`):
  ```bash
  pnpm run test:e2e
  ```
  Set `KEEP_E2E_TMP=1` to preserve the temp workspace and runtime directories on failure for inspection.

## Hard Invariants & Known Pitfalls

1. **Isolate `OPENCODE_DB` and logs outside the E2E workspace**: OpenCode snapshots the project workspace on every step. Putting `e2e.db`, `e2e.db-wal`, or probe logs inside the workspace directory triggers `session.step.ended.files` on every step, calling `filesChanged()` and silently wiping Signal C. Always keep `workspace/` and `runtime/` in separate sibling directories (as `scripts/e2e.ts` does).
2. **Never pollute the user's npm cache during local E2E**: Stage a clean directory containing only `package.json` and the freshly built `dist/index.js` (with zero `node_modules`) and point `<OPENCODE_CONFIG_DIR>/opencode.jsonc` `"plugins"` at that staged directory (as `scripts/e2e.ts` does), proving the bundle resolves exclusively against host-provided `effect` and `@opencode/plugin` without overwriting the global opencode npm cache.
3. **Markdown gate (`gate/doc_links.mjs`)**: Never write machine-specific absolute paths (Windows drive paths or `/Users/...`, `/home/...`) in any `.md` file, even inside code fences, and ensure every relative Markdown link resolves to an existing file.
4. **Release / npm package surface**: `package.json` `files` intentionally ships only `dist`, `src`, `README.md`, and `LICENSE`. Keep only the English `README.md` at repository root (translated READMEs live under `docs/`) so npm never selects a non-English `readmeFilename`. Publishing prereleases (`-alpha.`, `-beta.`, `-rc.`) must never overwrite the npm `latest` dist-tag.
