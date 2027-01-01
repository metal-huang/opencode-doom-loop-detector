#!/usr/bin/env node
/**
 * Pre-publish package surface verifier.
 * Prevents npm from selecting a translated README or publishing incomplete metadata/bundles.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const REQUIRED_HOST_PEER_DEPS = ['@opencode/plugin', 'effect'];

export function isAllowedHostRuntimeSpecifier(specifier) {
  if (specifier === 'effect') return true;
  if (specifier.startsWith('effect/')) {
    const sub = specifier.slice('effect/'.length);
    return (
      sub.length > 0 &&
      sub !== 'package.json' &&
      !sub.endsWith('.json') &&
      sub !== 'internal' &&
      !sub.startsWith('internal/') &&
      !sub.includes('/internal/')
    );
  }
  if (specifier === '@opencode/plugin') return true;
  if (specifier.startsWith('@opencode/plugin/')) {
    const sub = specifier.slice('@opencode/plugin/'.length);
    return (
      sub.length > 0 &&
      sub !== 'package.json' &&
      !sub.endsWith('.json') &&
      sub !== 'internal' &&
      !sub.startsWith('internal/') &&
      !sub.includes('/internal/') &&
      !sub.startsWith('source.') &&
      !sub.startsWith('runtime') &&
      sub !== 'gui' &&
      !sub.startsWith('gui/')
    );
  }
  return false;
}

function collectRuntimeSpecifiersFromJsAst(code, fileName) {
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const specifiers = new Set();
  const dynamicViolations = [];

  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.add(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.add(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const isDynamicImport = expr.kind === ts.SyntaxKind.ImportKeyword;
      const isDirectRequire = ts.isIdentifier(expr) && expr.text === 'require';
      const isMemberRequire =
        (ts.isPropertyAccessExpression(expr) && expr.name.text === 'require') ||
        (ts.isElementAccessExpression(expr) &&
          (ts.isStringLiteral(expr.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(expr.argumentExpression)) &&
          expr.argumentExpression.text === 'require');
      if (isDynamicImport || isDirectRequire || isMemberRequire) {
        const arg = node.arguments[0];
        if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
          specifiers.add(arg.text);
        } else {
          dynamicViolations.push(node.getText(sf));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { specifiers, dynamicViolations };
}

export function validateBuiltBundleImports(code, fileName = 'dist/index.js') {
  const { specifiers, dynamicViolations } = collectRuntimeSpecifiersFromJsAst(code, fileName);
  assert.deepEqual(
    dynamicViolations,
    [],
    `${fileName} must not use dynamic non-literal import()/require() expressions: ${dynamicViolations.join('; ')}`,
  );
  assert.ok(
    specifiers.size > 0,
    `Expected ${fileName} to import host-provided runtime packages ("effect", "@opencode/plugin")`,
  );
  const disallowed = [...specifiers].filter((s) => !isAllowedHostRuntimeSpecifier(s));
  assert.deepEqual(
    disallowed,
    [],
    `${fileName} must only import host-provided runtime packages ("effect", "@opencode/plugin"); found: ${disallowed.join(', ')}`,
  );
  return [...specifiers];
}

export function validatePeerDependencies(peerDependencies) {
  const keys = Object.keys(peerDependencies ?? {}).sort();
  assert.deepEqual(
    keys,
    REQUIRED_HOST_PEER_DEPS,
    `package.json peerDependencies must be exactly ${REQUIRED_HOST_PEER_DEPS.join(', ')} (found: ${keys.join(', ') || 'none'})`,
  );
}

export function validateSourceNoSchemaRuntimeImports(sourceCode, fileName) {
  const emitted = ts.transpileModule(sourceCode, {
    fileName,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ESNext,
      verbatimModuleSyntax: true,
    },
  }).outputText;
  const { specifiers, dynamicViolations } = collectRuntimeSpecifiersFromJsAst(emitted, fileName);
  assert.deepEqual(
    dynamicViolations,
    [],
    `${fileName} must not use dynamic non-literal import()/require(): ${dynamicViolations.join('; ')}`,
  );
  const schemaImports = [...specifiers].filter((s) => s === '@opencode/schema' || s.startsWith('@opencode/schema/'));
  assert.deepEqual(
    schemaImports,
    [],
    `${fileName} must not import @opencode/schema at runtime (use import type only): ${schemaImports.join(', ')}`,
  );
}

const SOURCE_EXT_RE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/i;

export function listSourceFilesRecursive(dir, relPrefix = '') {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listSourceFilesRecursive(full, rel));
    } else if (entry.isFile() && SOURCE_EXT_RE.test(entry.name)) {
      results.push({ full, rel });
    }
  }
  return results;
}

export function validateSourceTreeNoSchemaRuntimeImports(srcDir, labelPrefix = 'src') {
  const files = listSourceFilesRecursive(srcDir);
  assert.ok(files.length > 0, `Expected at least one source file under ${srcDir}`);
  for (const { full, rel } of files) {
    validateSourceNoSchemaRuntimeImports(readFileSync(full, 'utf8'), `${labelPrefix}/${rel}`);
  }
  return files.map((f) => f.rel);
}

function main() {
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

// 4. Built entrypoint & source must only use host-provided runtime packages ("effect", "@opencode/plugin")
const distPath = resolve(root, 'dist/index.js');
assert.ok(existsSync(distPath), 'dist/index.js missing (run build first)');
validateBuiltBundleImports(readFileSync(distPath, 'utf8'), 'dist/index.js');
validatePeerDependencies(pkg.peerDependencies);
validateSourceTreeNoSchemaRuntimeImports(resolve(root, 'src'), 'src');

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
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) main();
