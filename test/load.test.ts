import { expect, it } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  validateBuiltBundleImports,
  validatePeerDependencies,
  validateSourceNoSchemaRuntimeImports,
  validateSourceTreeNoSchemaRuntimeImports,
} from "../scripts/check-pack.mjs"

const root = fileURLToPath(new URL("..", import.meta.url))

// Load smoke test: the opencode plugin loader requires a default export with an id and an
// effect (or setup) function. A missing default export fails the load silently at runtime.
it("the package default export has an id and an effect function", async () => {
  const m = await import("../src/index.ts")
  expect(m.default).toBeDefined()
  expect(m.default.id).toBe("opencode.doom.loop")
  expect(typeof m.default.effect).toBe("function")
})

it("the built dist entrypoint exports the same plugin contract", async () => {
  const build = Bun.spawnSync([process.execPath, "run", "build"], { cwd: root })
  expect(build.exitCode).toBe(0)
  const m = (await import(new URL("../dist/index.js", import.meta.url).href)) as {
    default?: { id?: string; effect?: unknown }
  }
  expect(m.default).toBeDefined()
  expect(m.default?.id).toBe("opencode.doom.loop")
  expect(typeof m.default?.effect).toBe("function")
})

it("check-pack AST gate rejects disallowed bundle imports, dynamic imports, internal subpaths, schema source imports, and mismatched peers", () => {
  const validBundle = 'import { define } from "@opencode/plugin/effect/plugin";\nimport { Effect } from "effect";\n'
  expect(validateBuiltBundleImports(validBundle)).toEqual(["@opencode/plugin/effect/plugin", "effect"])

  // Minified, multiline, re-export, template, second-arg, dynamic-expr, and excluded internal subpaths
  expect(() => validateBuiltBundleImports(validBundle + 'import{Tool}from"@opencode/schema/tool";')).toThrow()
  expect(() => validateBuiltBundleImports(validBundle + 'import {\n  Tool\n} from "@opencode/schema/tool";')).toThrow()
  expect(() => validateBuiltBundleImports(validBundle + 'export { Tool } from "@opencode/schema/tool";')).toThrow()
  expect(() => validateBuiltBundleImports(validBundle + 'await import("@opencode/schema/tool", { with: {} });')).toThrow()
  expect(() => validateBuiltBundleImports(validBundle + 'await import(`@opencode/schema/tool`);')).toThrow()
  expect(() => validateBuiltBundleImports(validBundle + 'const bad = "@opencode/schema/tool"; await import(bad);')).toThrow()
  expect(() => validateBuiltBundleImports(validBundle + 'import "effect/internal/foo";')).toThrow()
  expect(() => validateBuiltBundleImports(validBundle + 'import "effect/package.json";')).toThrow()
  expect(() => validateBuiltBundleImports(validBundle + 'import "@opencode/plugin/package.json";')).toThrow()
  expect(() => validateBuiltBundleImports(validBundle + 'import "@opencode/plugin/gui";')).toThrow()
  expect(() => validateBuiltBundleImports(validBundle + 'import "@opencode/plugin/gui/main";')).toThrow()
  expect(() => validateBuiltBundleImports(validBundle + 'import "@opencode/plugin/runtime";')).toThrow()
  expect(() => validateBuiltBundleImports(validBundle + 'import.meta.require("@opencode/schema/tool");')).toThrow()
  expect(() => validateBuiltBundleImports(validBundle + 'import.meta["require"]("@opencode/schema/tool");')).toThrow()

  // Source-level check (with verbatimModuleSyntax) prevents bun build from silently inlining @opencode/schema
  expect(() => validateSourceNoSchemaRuntimeImports('import type { Tool } from "@opencode/schema/tool"\nexport const x = 1\n', "src/ok.ts")).not.toThrow()
  expect(() => validateSourceNoSchemaRuntimeImports('import { Tool } from "@opencode/schema/tool"\nexport type T = Tool.Error\n', "src/bad-missing-type.ts")).toThrow()
  expect(() => validateSourceNoSchemaRuntimeImports('import { Tool } from "@opencode/schema/tool"\nexport const x = Tool.Error\n', "src/bad.ts")).toThrow()
  expect(() => validateSourceNoSchemaRuntimeImports('export const x = (import.meta as any).require("@opencode/schema/tool")\n', "src/bad-meta-require.ts")).toThrow()

  // Recursive source-tree scan catches nested subdirectories and .mts/.tsx files
  const probeRoot = mkdtempSync(join(root, ".tmp-src-scan-"))
  try {
    mkdirSync(join(probeRoot, "nested"), { recursive: true })
    writeFileSync(join(probeRoot, "nested", "bad.mts"), 'import { Tool } from "@opencode/schema/tool"\nexport const x = Tool.Error\n')
    expect(() => validateSourceTreeNoSchemaRuntimeImports(probeRoot, "probe")).toThrow()
  } finally {
    rmSync(probeRoot, { recursive: true, force: true })
  }

  // Exact peerDependencies set
  expect(() => validatePeerDependencies({ "@opencode/plugin": "^2.2.5", effect: "4.0.6" })).not.toThrow()
  expect(() => validatePeerDependencies({})).toThrow()
  expect(() => validatePeerDependencies({ effect: "4.0.6" })).toThrow()
  expect(() => validatePeerDependencies({ "@opencode/plugin": "^2.2.5", "@opencode/schema": "^2.2.5", effect: "4.0.6" })).toThrow()
})
