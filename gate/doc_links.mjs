// @gate-source: fullstack-baseline-setup/templates/node/doc_links.mjs@v0.7.0
/**
 * Zero-dependency Markdown link, backtick local path & local-path leak guard.
 * Enforces:
 * 1. Every relative Markdown link `[text](rel/path#anchor)` resolves to an existing file/dir.
 * 2. Backtick-quoted explicit relative paths (`./foo/bar.md`, `../a/b.mjs`) exist on disk.
 * 3. Bans stale planning links (`docs/backlog/`) and leaked local absolute paths (Windows drive or POSIX home).
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.venv', '__pycache__']);
const MD_LINK_RE = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const BACKTICK_REL_PATH_RE = /`(\.\.?\/[A-Za-z0-9._/-]+)`/g;
const FORBIDDEN_BACKLOG_RE = /(?:^|[\s(`"'])(?:\.?\.?\/)*docs\/backlog\//i;
const WIN_ABS_PATH_RE = /(?<![A-Za-z0-9_])[A-Za-z]:\\(?:[A-Za-z0-9_.-]+(?:\\|\/|$))/;
const POSIX_HOME_PATH_RE = /(?<![A-Za-z0-9_.-])\/(?:Users|home)\/[A-Za-z0-9._-]+\//;

function stripFencedCodeBlocks(lines) {
  const out = [];
  let inFence = false;
  let fenceChar = '';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trimStart();
    if (!inFence && (trimmed.startsWith('```') || trimmed.startsWith('~~~'))) {
      inFence = true;
      fenceChar = trimmed.slice(0, 3);
      out.push({ lineNo: i + 1, text: line, inFence: true });
      continue;
    }
    if (inFence) {
      out.push({ lineNo: i + 1, text: line, inFence: true });
      if (trimmed.startsWith(fenceChar)) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    out.push({ lineNo: i + 1, text: line, inFence: false });
  }
  return out;
}

function isExternalHref(href) {
  return (
    href.startsWith('#') ||
    /^(?:https?|mailto|tel|data|file|conversation):/i.test(href)
  );
}

export function checkMarkdownFile(filePath, repoRoot) {
  const errors = [];
  const raw = readFileSync(filePath, 'utf8');
  const relFile = relative(repoRoot, filePath).replace(/\\/g, '/');
  const fileDir = dirname(filePath);
  const annotated = stripFencedCodeBlocks(raw.split(/\r?\n/));

  for (const { lineNo, text, inFence } of annotated) {
    if (WIN_ABS_PATH_RE.test(text) || POSIX_HOME_PATH_RE.test(text)) {
      errors.push(`${relFile}:${lineNo}: leaked local absolute machine path`);
    }
    if (FORBIDDEN_BACKLOG_RE.test(text)) {
      errors.push(`${relFile}:${lineNo}: forbidden reference to docs/backlog/`);
    }
    if (inFence) continue;

    // Remove inline code spans before scanning Markdown links
    const withoutInlineCode = text.replace(/`[^`]*`/g, '');
    MD_LINK_RE.lastIndex = 0;
    let m;
    while ((m = MD_LINK_RE.exec(withoutInlineCode)) !== null) {
      const rawHref = m[1].trim();
      if (!rawHref || isExternalHref(rawHref)) continue;
      const cleanHref = decodeURIComponent(rawHref.split('#')[0].split('?')[0]);
      if (!cleanHref) continue;
      const resolvedTarget = cleanHref.startsWith('/')
        ? join(repoRoot, cleanHref.slice(1))
        : resolve(fileDir, cleanHref);
      if (!existsSync(resolvedTarget)) {
        errors.push(`${relFile}:${lineNo}: broken relative link "${rawHref}"`);
      }
    }

    BACKTICK_REL_PATH_RE.lastIndex = 0;
    while ((m = BACKTICK_REL_PATH_RE.exec(text)) !== null) {
      const relRef = m[1];
      if (relRef.includes('*') || relRef.includes('<') || relRef.includes('...')) continue;
      const targetFromFile = resolve(fileDir, relRef);
      const targetFromRoot = resolve(repoRoot, relRef);
      if (!existsSync(targetFromFile) && !existsSync(targetFromRoot)) {
        errors.push(`${relFile}:${lineNo}: broken backtick relative path "${relRef}"`);
      }
    }
  }

  return errors;
}

function collectMarkdown(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectMarkdown(full, out);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) out.push(full);
  }
  return out;
}

export function scanMarkdownDocs(repoRoot) {
  const root = resolve(repoRoot);
  const files = collectMarkdown(root);
  const errors = [];
  if (files.length === 0) {
    return { ok: false, filesScanned: 0, errors: ['zero markdown files scanned (fail-closed)'] };
  }
  for (const file of files) {
    errors.push(...checkMarkdownFile(file, root));
  }
  return { ok: errors.length === 0, filesScanned: files.length, errors };
}

export function runSelftest() {
  const sandbox = join(process.cwd(), `.selftest-doc-links-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(join(sandbox, 'docs'), { recursive: true });
    writeFileSync(join(sandbox, 'docs', 'guide.md'), '# Guide\nSee [readme](../README.md) and `./notes.md`.\n');
    writeFileSync(join(sandbox, 'docs', 'notes.md'), '# Notes\nAll good.\n');
    writeFileSync(join(sandbox, 'README.md'), '# Root\nLink to [guide](docs/guide.md#guide).\n');

    // Positive
    const passRes = scanMarkdownDocs(sandbox);
    assert.equal(passRes.ok, true, `expected pass: ${passRes.errors.join('; ')}`);

    // Negative 1: broken relative link
    writeFileSync(join(sandbox, 'docs', 'bad1.md'), 'See [missing](./does-not-exist.md)\n');
    const r1 = checkMarkdownFile(join(sandbox, 'docs', 'bad1.md'), sandbox);
    assert.equal(r1.length, 1);
    assert.match(r1[0], /broken relative link/i);

    // Negative 2: broken backtick relative path
    writeFileSync(join(sandbox, 'docs', 'bad2.md'), 'Open `./ghost.mjs` now.\n');
    const r2 = checkMarkdownFile(join(sandbox, 'docs', 'bad2.md'), sandbox);
    assert.equal(r2.length, 1);
    assert.match(r2[0], /broken backtick/i);

    // Negative 3: forbidden docs/backlog/
    writeFileSync(join(sandbox, 'docs', 'bad3.md'), 'Tracked in docs/backlog/item.md\n');
    const r3 = checkMarkdownFile(join(sandbox, 'docs', 'bad3.md'), sandbox);
    assert.equal(r3.length, 1);
    assert.match(r3[0], /docs\/backlog\//i);

    // Negative 4: leaked Windows & POSIX local paths (built dynamically to keep template clean)
    const fakeWin = 'C:' + '\\Users\\' + 'alice\\repo';
    const fakePosix = '/' + 'home/bob/work';
    writeFileSync(join(sandbox, 'docs', 'bad4.md'), `Path A: ${fakeWin}\nPath B: ${fakePosix}\n`);
    const r4 = checkMarkdownFile(join(sandbox, 'docs', 'bad4.md'), sandbox);
    assert.equal(r4.length, 2);

    console.log('[doc_links] selftest PASS (5 assertions)');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

function parseCli(argv) {
  let selftest = false;
  let root = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--selftest') selftest = true;
    else if (arg === '--root') {
      root = argv[++i];
      if (!root) throw new Error('--root requires a path');
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { selftest, root };
}

function main() {
  const { selftest, root } = parseCli(process.argv.slice(2));
  if (selftest) {
    runSelftest();
    return;
  }
  const res = scanMarkdownDocs(root);
  if (!res.ok) {
    for (const err of res.errors) console.error(`[FAIL] doc_links: ${err}`);
    process.exit(1);
  }
  console.log(`[PASS] doc_links: verified ${res.filesScanned} markdown files`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (err) {
    console.error(`[FAIL] doc_links: ${err.message}`);
    process.exit(1);
  }
}
