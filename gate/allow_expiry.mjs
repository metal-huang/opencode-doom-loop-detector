// @gate-source: fullstack-baseline-setup/templates/node/allow_expiry.mjs@v0.7.0
/**
 * Unified `@correct-allow` exemption validator (zero external dependencies).
 * Format:
 *   @correct-allow(<rule-id>): <reason> | expires: YYYY-MM-DD | approved: <human>
 *
 * Enforces:
 * - Strict syntax & non-empty rule/reason (rejects placeholder reasons)
 * - Real Gregorian calendar date (rejects Feb 29 on non-leap years, Feb 30, etc.)
 * - Not expired (expires >= today UTC) and horizon <= 366 days
 * - Anti-self-approval (rejects AI/agent/bot/placeholder approver names)
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_DAYS = 366;

const ALLOW_LINE_RE = /@correct-allow\b/i;
const STRICT_DIRECTIVE_RE =
  /@correct-allow\(\s*([A-Za-z0-9._:/-]+)\s*\)\s*:\s*([^|\r\n]+?)\s*\|\s*expires\s*:\s*(\d{4}-\d{2}-\d{2})\s*\|\s*approved\s*:\s*([A-Za-z0-9._@-]+)/;

const FORBIDDEN_APPROVERS = new Set([
  'ai',
  'agent',
  'assistant',
  'auto',
  'bot',
  'chatgpt',
  'claude',
  'codex',
  'copilot',
  'cursor',
  'deepseek',
  'gemini',
  'gpt',
  'kimi',
  'llm',
  'me',
  'model',
  'na',
  'n/a',
  'none',
  'self',
  'system',
  'tbd',
  'todo',
  'unknown',
]);

const PLACEHOLDER_REASONS = new Set(['todo', 'tbd', 'temp', 'temporary', 'fixme', 'later', 'none', 'n/a', 'test']);

const DEFAULT_EXTS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.jsx',
  '.tsx',
  '.vue',
  '.py',
  '.rs',
  '.toml',
  '.jsonc',
  '.sh',
]);

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.venv', '__pycache__']);

export function parseIsoDateStrict(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt;
}

export function isForbiddenApprover(approver) {
  const norm = approver.trim().toLowerCase();
  if (!norm || norm.length < 2) return true;
  if (FORBIDDEN_APPROVERS.has(norm)) return true;
  for (const prefix of ['ai-', 'ai_', 'agent-', 'agent_', 'bot-', 'bot_', 'llm-']) {
    if (norm.startsWith(prefix)) return true;
  }
  for (const suffix of ['-bot', '_bot', '-agent', '_agent', '-ai', '_ai']) {
    if (norm.endsWith(suffix)) return true;
  }
  return false;
}

export function validateAllowText(text, { filePath = '<memory>', today = null, maxDays = MAX_DAYS } = {}) {
  const todayDate = today ? parseIsoDateStrict(today) : parseIsoDateStrict(new Date().toISOString().slice(0, 10));
  if (!todayDate) throw new Error(`Invalid --today date: ${today}`);

  const errors = [];
  const entries = [];
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!ALLOW_LINE_RE.test(line)) continue;
    const lineNo = i + 1;

    const match = STRICT_DIRECTIVE_RE.exec(line);
    if (!match) {
      errors.push(
        `${filePath}:${lineNo}: malformed @correct-allow directive (expected "@correct-allow(<rule>): <reason> | expires: YYYY-MM-DD | approved: <human>")`,
      );
      continue;
    }

    const [, rule, rawReason, dateStr, approver] = match;
    const reason = rawReason.trim();
    if (reason.length < 4 || PLACEHOLDER_REASONS.has(reason.toLowerCase())) {
      errors.push(`${filePath}:${lineNo}: reason "${reason}" is missing or placeholder`);
      continue;
    }

    const expiryDate = parseIsoDateStrict(dateStr);
    if (!expiryDate) {
      errors.push(`${filePath}:${lineNo}: invalid Gregorian calendar date "${dateStr}"`);
      continue;
    }

    const diffDays = Math.round((expiryDate.getTime() - todayDate.getTime()) / 86_400_000);
    if (diffDays < 0) {
      errors.push(`${filePath}:${lineNo}: exemption for "${rule}" expired on ${dateStr}`);
      continue;
    }
    if (diffDays > maxDays) {
      errors.push(`${filePath}:${lineNo}: expiry "${dateStr}" exceeds max ${maxDays} days (${diffDays}d)`);
      continue;
    }

    if (isForbiddenApprover(approver)) {
      errors.push(`${filePath}:${lineNo}: forbidden self/bot/placeholder approver "${approver}"`);
      continue;
    }

    entries.push({ filePath, lineNo, rule, reason, expires: dateStr, approver, remainingDays: diffDays });
  }

  return { ok: errors.length === 0, errors, entries };
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile() && DEFAULT_EXTS.has(extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

export function scanPaths(paths, options = {}) {
  const root = resolve(options.root ?? process.cwd());
  const allErrors = [];
  const allEntries = [];
  let filesScanned = 0;

  for (const target of paths) {
    const abs = resolve(root, target);
    const st = statSync(abs);
    const files = st.isDirectory() ? walkFiles(abs) : [abs];
    for (const file of files) {
      filesScanned += 1;
      const content = readFileSync(file, 'utf8');
      const rel = relative(root, file).replace(/\\/g, '/');
      const res = validateAllowText(content, { ...options, filePath: rel });
      allErrors.push(...res.errors);
      allEntries.push(...res.entries);
    }
  }

  if (filesScanned === 0) {
    allErrors.push('zero files scanned (fail-closed)');
  }
  return { ok: allErrors.length === 0, filesScanned, entries: allEntries, errors: allErrors };
}

export function runSelftest() {
  const today = '2026-06-15';

  // Positive: valid directive on leap day in leap year (2028) rejected by >366d, valid within 366d passes
  const good = validateAllowText(
    '// @correct-allow(complexity): legacy parser split tracked in issue #42 | expires: 2026-12-31 | approved: alice.chen\n',
    { today },
  );
  assert.equal(good.ok, true, `expected valid directive to pass: ${good.errors.join('; ')}`);
  assert.equal(good.entries.length, 1);

  // Positive: leap year exact day within 366d
  const leapOk = validateAllowText(
    '# @correct-allow(lint.rule): migration window | expires: 2028-02-29 | approved: bob-wu\n',
    { today: '2027-06-01' },
  );
  assert.equal(leapOk.ok, true);

  // Negative: non-leap year Feb 29
  const badLeap = validateAllowText(
    '// @correct-allow(rule-a): valid reason text | expires: 2027-02-29 | approved: alice\n',
    { today },
  );
  assert.equal(badLeap.ok, false);
  assert.match(badLeap.errors[0], /invalid Gregorian/i);

  // Negative: Feb 30
  const feb30 = validateAllowText(
    '// @correct-allow(rule-a): valid reason text | expires: 2026-02-30 | approved: alice\n',
    { today: '2026-01-01' },
  );
  assert.equal(feb30.ok, false);

  // Negative: expired
  const expired = validateAllowText(
    '// @correct-allow(rule-a): valid reason text | expires: 2026-06-14 | approved: alice\n',
    { today },
  );
  assert.equal(expired.ok, false);
  assert.match(expired.errors[0], /expired/i);

  // Negative: > 366 days
  const tooFar = validateAllowText(
    '// @correct-allow(rule-a): valid reason text | expires: 2027-06-17 | approved: alice\n',
    { today },
  );
  assert.equal(tooFar.ok, false);
  assert.match(tooFar.errors[0], /exceeds max/i);

  // Negative: anti-self-approval
  for (const badApprover of ['ai', 'agent', 'claude', 'gpt', 'gemini', 'self', 'tbd', 'dev-bot']) {
    const res = validateAllowText(
      `// @correct-allow(rule-a): valid reason text | expires: 2026-07-01 | approved: ${badApprover}\n`,
      { today },
    );
    assert.equal(res.ok, false, `expected approver ${badApprover} to be rejected`);
  }

  // Negative: malformed directive
  const malformed = validateAllowText('// @correct-allow(rule-a): no expiry here\n', { today });
  assert.equal(malformed.ok, false);

  // Negative: placeholder reason
  const placeholder = validateAllowText(
    '// @correct-allow(rule-a): TODO | expires: 2026-07-01 | approved: alice\n',
    { today },
  );
  assert.equal(placeholder.ok, false);

  console.log('[allow_expiry] selftest PASS (9 assertions)');
}

function parseCli(argv) {
  let selftest = false;
  let today = null;
  const targets = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--selftest') {
      selftest = true;
    } else if (arg === '--today') {
      today = argv[++i];
      if (!today) throw new Error('--today requires YYYY-MM-DD');
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      targets.push(arg);
    }
  }
  return { selftest, today, targets };
}

function main() {
  const { selftest, today, targets } = parseCli(process.argv.slice(2));
  if (selftest) {
    runSelftest();
    return;
  }
  const scanTargets = targets.length > 0 ? targets : ['.'];
  const result = scanPaths(scanTargets, { today });
  if (!result.ok) {
    for (const err of result.errors) console.error(`[FAIL] ${err}`);
    process.exit(1);
  }
  console.log(
    `[PASS] allow_expiry: scanned ${result.filesScanned} files, ${result.entries.length} active exemptions valid`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (err) {
    console.error(`[FAIL] allow_expiry: ${err.message}`);
    process.exit(1);
  }
}
