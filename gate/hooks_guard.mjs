// @gate-source: fullstack-baseline-setup/templates/node/hooks_guard.mjs@v0.7.0
/**
 * External Git hooks liveness guard (zero external dependencies).
 * Verifies:
 * 1. Effective `core.hooksPath` (via `git config --show-scope --show-origin --get core.hooksPath`)
 *    matches expected path (catches unset, empty-string disabled, or shadowed worktree configs).
 * 2. Required managed hooks (e.g. pre-commit, pre-merge-commit) exist in the effective hooks dir.
 * 3. Every required hook uses strict LF (no CRLF) and declares `# gate-managed-hook: v1` on line 2.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MARKER = '# gate-managed-hook: v1';
export const DEFAULT_REQUIRED_HOOKS = ['pre-commit', 'pre-merge-commit'];

function defaultGitRunner(cwd, args) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const hasNumericStatus = typeof err.status === 'number';
    const rawStderr = typeof err.stderr === 'string' ? err.stderr : '';
    return {
      status: hasNumericStatus ? err.status : -1,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: hasNumericStatus
        ? rawStderr
        : (rawStderr.trim() ? rawStderr : String(err.message || err.code || err.signal || 'spawn failed')),
    };
  }
}

export function parseHooksPathOutput(res) {
  const stderrText = String(res.stderr ?? '').trim();
  if (res.status === 1 && !stderrText) return { state: 'unset', scope: null, origin: null, value: null };
  if (res.status !== 0) {
    return { state: 'error', scope: null, origin: null, value: null, error: stderrText || `exit ${res.status}` };
  }
  const line = res.stdout.replace(/\r?\n$/, '');
  const parts = line.split('\t');
  const scope = parts[0] ?? 'unknown';
  const origin = parts[1] ?? 'unknown';
  const value = parts.slice(2).join('\t');
  if (value === '') return { state: 'disabled_empty', scope, origin, value: '' };
  return { state: 'set', scope, origin, value };
}

export function checkHooksGuard({
  cwd = process.cwd(),
  expectedHooksPath = '.githooks',
  requiredHooks = DEFAULT_REQUIRED_HOOKS,
  marker = DEFAULT_MARKER,
  gitRunner = defaultGitRunner,
} = {}) {
  const errors = [];
  const root = resolve(cwd);

  const cfgRes = gitRunner(root, ['config', '--show-scope', '--show-origin', '--get', 'core.hooksPath']);
  const parsed = parseHooksPathOutput(cfgRes);

  if (parsed.state === 'error') {
    errors.push(`git config core.hooksPath probe failed: ${parsed.error}`);
    return { ok: false, errors, hooksPath: null };
  }
  if (parsed.state === 'unset') {
    errors.push(`core.hooksPath is unset (expected "${expectedHooksPath}"); run git config --local core.hooksPath ${expectedHooksPath}`);
    return { ok: false, errors, hooksPath: null };
  }
  if (parsed.state === 'disabled_empty') {
    errors.push(`core.hooksPath is explicitly disabled as empty string "" (scope=${parsed.scope}, origin=${parsed.origin})`);
    return { ok: false, errors, hooksPath: '' };
  }

  const actualResolved = resolve(root, parsed.value);
  const expectedResolved = resolve(root, expectedHooksPath);
  if (normalize(actualResolved).toLowerCase() !== normalize(expectedResolved).toLowerCase()) {
    errors.push(
      `core.hooksPath points to "${parsed.value}" (${parsed.scope}), expected "${expectedHooksPath}"`,
    );
  }

  if (!existsSync(actualResolved)) {
    errors.push(`hooks directory does not exist: ${actualResolved}`);
    return { ok: false, errors, hooksPath: parsed.value };
  }

  for (const hookName of requiredHooks) {
    const hookFile = join(actualResolved, hookName);
    if (!existsSync(hookFile)) {
      errors.push(`missing required hook: ${hookName} in ${parsed.value}`);
      continue;
    }
    const raw = readFileSync(hookFile);
    if (raw.includes(0x0d)) {
      errors.push(`hook "${hookName}" contains CR/CRLF bytes (must be strict LF)`);
    }
    const text = raw.toString('utf8');
    const lines = text.split('\n');
    if ((lines[1] ?? '').trim() !== marker) {
      errors.push(`hook "${hookName}" missing managed marker "${marker}" on line 2 (got "${lines[1] ?? ''}")`);
    }
  }

  return { ok: errors.length === 0, errors, hooksPath: parsed.value, scope: parsed.scope };
}

export function runSelftest() {
  const sandbox = join(process.cwd(), `.selftest-hooks-guard-${process.pid}-${Date.now()}`);
  try {
    const hooksDir = join(sandbox, '.githooks');
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(join(hooksDir, 'pre-commit'), '#!/bin/sh\n# gate-managed-hook: v1\nexit 0\n');
    writeFileSync(join(hooksDir, 'pre-merge-commit'), '#!/bin/sh\n# gate-managed-hook: v1\nexit 0\n');

    const mockSet = () => ({ status: 0, stdout: 'local\tfile:.git/config\t.githooks\n', stderr: '' });
    const mockEmpty = () => ({ status: 0, stdout: 'worktree\tfile:.git/config.worktree\t\n', stderr: '' });
    const mockUnset = () => ({ status: 1, stdout: '', stderr: '' });
    const mockWrong = () => ({ status: 0, stdout: 'local\tfile:.git/config\t.other-hooks\n', stderr: '' });

    // Positive
    const passRes = checkHooksGuard({ cwd: sandbox, gitRunner: mockSet });
    assert.equal(passRes.ok, true, `expected pass: ${passRes.errors.join('; ')}`);

    // Negative: unset core.hooksPath (exit 1 with empty/undefined stderr)
    const unsetRes = checkHooksGuard({ cwd: sandbox, gitRunner: mockUnset });
    assert.equal(unsetRes.ok, false);
    assert.match(unsetRes.errors[0], /core\.hooksPath is unset/i);
    const unsetUndefStderr = checkHooksGuard({ cwd: sandbox, gitRunner: () => ({ status: 1, stdout: '', stderr: undefined }) });
    assert.equal(unsetUndefStderr.ok, false);
    assert.match(unsetUndefStderr.errors[0], /core\.hooksPath is unset/i);

    // Negative: spawn EPERM / ENOENT / signal (non-numeric status -> -1) MUST report probe failed, NEVER unset
    const epermRes = checkHooksGuard({
      cwd: sandbox,
      gitRunner: () => ({ status: -1, stdout: '', stderr: 'spawnSync git EPERM' }),
    });
    assert.equal(epermRes.ok, false);
    assert.match(epermRes.errors[0], /probe failed: spawnSync git EPERM/i);
    assert.doesNotMatch(epermRes.errors[0], /is unset/i);

    const sigRes = checkHooksGuard({
      cwd: sandbox,
      gitRunner: () => ({ status: -1, stdout: '', stderr: 'SIGTERM' }),
    });
    assert.equal(sigRes.ok, false);
    assert.match(sigRes.errors[0], /probe failed: SIGTERM/i);

    // Negative: exit 1 WITH diagnostic stderr MUST report probe failed, NEVER unset
    const exit1ErrRes = checkHooksGuard({
      cwd: sandbox,
      gitRunner: () => ({ status: 1, stdout: '', stderr: 'fatal: bad config line 1 in file .git/config' }),
    });
    assert.equal(exit1ErrRes.ok, false);
    assert.match(exit1ErrRes.errors[0], /probe failed: fatal: bad config/i);
    assert.doesNotMatch(exit1ErrRes.errors[0], /is unset/i);

    // Negative: empty string disabled via worktree config
    const emptyRes = checkHooksGuard({ cwd: sandbox, gitRunner: mockEmpty });
    assert.equal(emptyRes.ok, false);
    assert.match(emptyRes.errors[0], /empty string/i);

    // Negative: wrong hooksPath
    assert.equal(checkHooksGuard({ cwd: sandbox, gitRunner: mockWrong }).ok, false);

    // Negative: CRLF byte in hook
    writeFileSync(join(hooksDir, 'pre-commit'), '#!/bin/sh\r\n# gate-managed-hook: v1\r\nexit 0\r\n');
    const crlfRes = checkHooksGuard({ cwd: sandbox, gitRunner: mockSet });
    assert.equal(crlfRes.ok, false);
    assert.match(crlfRes.errors[0], /CRLF/i);

    // Negative: missing line-2 marker
    writeFileSync(join(hooksDir, 'pre-commit'), '#!/bin/sh\n# custom unmanaged hook\nexit 0\n');
    const markerRes = checkHooksGuard({ cwd: sandbox, gitRunner: mockSet });
    assert.equal(markerRes.ok, false);
    assert.match(markerRes.errors[0], /managed marker/i);

    // Negative: missing required hook
    rmSync(join(hooksDir, 'pre-merge-commit'));
    writeFileSync(join(hooksDir, 'pre-commit'), '#!/bin/sh\n# gate-managed-hook: v1\nexit 0\n');
    const missingRes = checkHooksGuard({ cwd: sandbox, gitRunner: mockSet });
    assert.equal(missingRes.ok, false);
    assert.match(missingRes.errors[0], /missing required hook: pre-merge-commit/i);

    console.log('[hooks_guard] selftest PASS (11 assertions)');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

function parseCli(argv) {
  let selftest = false;
  let expectedHooksPath = '.githooks';
  let requiredHooks = [...DEFAULT_REQUIRED_HOOKS];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--selftest') {
      selftest = true;
    } else if (arg === '--expected-path') {
      expectedHooksPath = argv[++i];
      if (!expectedHooksPath) throw new Error('--expected-path requires a path');
    } else if (arg === '--require') {
      const list = argv[++i];
      if (!list) throw new Error('--require requires comma-separated hook names');
      requiredHooks = list.split(',').map((s) => s.trim()).filter(Boolean);
      if (requiredHooks.length === 0) throw new Error('--require list cannot be empty');
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { selftest, expectedHooksPath, requiredHooks };
}

function main() {
  const { selftest, expectedHooksPath, requiredHooks } = parseCli(process.argv.slice(2));
  if (selftest) {
    runSelftest();
    return;
  }
  const res = checkHooksGuard({ expectedHooksPath, requiredHooks });
  if (!res.ok) {
    for (const err of res.errors) console.error(`[FAIL] hooks_guard: ${err}`);
    process.exit(1);
  }
  console.log(`[PASS] hooks_guard: core.hooksPath=${res.hooksPath} (${res.scope}), ${requiredHooks.length} hooks verified`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (err) {
    console.error(`[FAIL] hooks_guard: ${err.message}`);
    process.exit(1);
  }
}
