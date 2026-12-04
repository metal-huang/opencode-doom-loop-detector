import { expect, it } from "bun:test"
import { fileURLToPath } from "node:url"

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
