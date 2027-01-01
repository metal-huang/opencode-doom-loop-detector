#!/usr/bin/env node
/**
 * Pre-publish package surface verifier.
 * Prevents npm from selecting a translated README or publishing incomplete metadata/bundles.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const root = process.cwd();
const pkgPath = resolve(root, 'package.json');
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));

// 1. Root directory must have exactly one README file: README.md (English)
const rootReadmes = readdirSync(root).filter((name) => /^readme(\.|$)/i.test(name));
assert.deepEqual(
  rootReadmes,
  ['README.md'],
  `Repository root must contain only English README.md (found: ${rootReadmes.join(', ') || 'none'}). Put translations under docs/.`,
);

// 2. README.md must be English and non-empty
const readmeText = readFileSync(resolve(root, 'README.md'), 'utf8');
assert.ok(readmeText.length >= 1000, `README.md unexpectedly short (${readmeText.length} chars)`);
assert.ok(
  readmeText.startsWith('# opencode-doom-loop-detector'),
  'README.md must start with "# opencode-doom-loop-detector"',
);
assert.ok(
  /Doom-loop detection plugin for opencode v2/i.test(readmeText.slice(0, 600)),
  'README.md opening paragraph must be in English',
);

// 3. Required package metadata for npm / SEO
assert.ok(pkg.author && (typeof pkg.author === 'string' || pkg.author.name), 'package.json must define author');
assert.ok(typeof pkg.homepage === 'string' && pkg.homepage.startsWith('https://'), 'package.json must define https homepage');
assert.ok(
  pkg.bugs && (typeof pkg.bugs === 'string' || (typeof pkg.bugs.url === 'string' && pkg.bugs.url.startsWith('https://'))),
  'package.json must define bugs.url',
);

// 4. Built entrypoint must exist before packing and only import host-provided runtime packages
const distPath = resolve(root, 'dist/index.js');
assert.ok(existsSync(distPath), 'dist/index.js missing (run build first)');
const distCode = readFileSync(distPath, 'utf8');
const runtimeSpecifiers = new Set();
for (const match of distCode.matchAll(/(?:^|[;\n])\s*(?:import|export)\s+(?:[^'"\n;]*?\s+from\s+)?["']([^"']+)["']/gm)) {
  runtimeSpecifiers.add(match[1]);
}
for (const match of distCode.matchAll(/\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g)) {
  runtimeSpecifiers.add(match[1]);
}
const allowedHostPackages = (specifier) =>
  specifier === 'effect' ||
  specifier.startsWith('effect/') ||
  specifier === '@opencode/plugin' ||
  specifier.startsWith('@opencode/plugin/');
assert.ok(
  runtimeSpecifiers.size > 0,
  'Expected dist/index.js to import host-provided runtime packages ("effect", "@opencode/plugin")',
);
const disallowedSpecifiers = [...runtimeSpecifiers].filter((s) => !allowedHostPackages(s));
assert.deepEqual(
  disallowedSpecifiers,
  [],
  `dist/index.js must only import host-provided runtime packages ("effect", "@opencode/plugin"); found: ${disallowedSpecifiers.join(', ')}`,
);
const disallowedPeers = Object.keys(pkg.peerDependencies ?? {}).filter((p) => !allowedHostPackages(p));
assert.deepEqual(
  disallowedPeers,
  [],
  `package.json peerDependencies must only list host-provided runtime packages ("effect", "@opencode/plugin"); found: ${disallowedPeers.join(', ')}`,
);

// 5. Create a real tarball in a temporary directory and inspect its exact entries via tar
const packDirName = `.tmp-check-pack-${process.pid}`;
const packDir = resolve(root, packDirName);
mkdirSync(packDir, { recursive: true });
let files = [];
try {
  if (process.platform === 'win32') {
    execFileSync('cmd.exe', ['/d', '/s', '/c', `npm pack --ignore-scripts --pack-destination ${packDirName}`], {
      cwd: root,
      stdio: 'pipe',
    });
  } else {
    execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', packDirName], {
      cwd: root,
      stdio: 'pipe',
    });
  }

  const tarballs = readdirSync(packDir).filter((name) => name.endsWith('.tgz'));
  assert.equal(tarballs.length, 1, `Expected 1 tarball in ${packDir}, found ${tarballs.length}`);
  const tgzPath = resolve(packDir, tarballs[0]);

  const tarList = execFileSync('tar', ['-tzf', tgzPath], { encoding: 'utf8' });
  files = tarList
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^package\//, ''))
    .filter(Boolean);
} finally {
  rmSync(packDir, { recursive: true, force: true });
}

assert.ok(files.includes('README.md'), `Tarball must include README.md (got: ${files.join(', ')})`);
assert.ok(files.includes('dist/index.js'), 'Tarball must include dist/index.js');
assert.ok(files.includes('LICENSE'), 'Tarball must include LICENSE');
assert.ok(files.includes('package.json'), 'Tarball must include package.json');
const extraReadmes = files.filter((p) => /(^|\/)readme/i.test(p) && p !== 'README.md');
assert.deepEqual(
  extraReadmes,
  [],
  `Tarball must not contain secondary README files (found: ${extraReadmes.join(', ')})`,
);

console.log(
  `[PASS] check-pack: root readme=${rootReadmes[0]}, files=${files.length}, readmeLen=${readmeText.length}, author=${typeof pkg.author === 'string' ? pkg.author : pkg.author.name}`,
);
