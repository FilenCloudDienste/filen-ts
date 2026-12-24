import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Plugin } from "vite"

// The assets the dev server builds on their first request: requests that arrive together share one build, a failed
// build is not kept (the next request builds again), and a production build still stops on the first failure.

const { builds, step } = vi.hoisted(() => {
	const builds = { count: 0, failures: 0 }

	return {
		builds,
		// One run of a builder; fails while `failures` lasts.
		step: async (): Promise<void> => {
			builds.count++
			await Promise.resolve()

			if (builds.failures > 0) {
				builds.failures--

				throw new Error("build failed")
			}
		}
	}
})

const BUILT = "/built-by-the-mock/"

vi.mock("@filen/spellcheck/build-wasm", () => ({ WASM_PATH: `${BUILT}spellcheck.wasm`, buildWasm: step }))
vi.mock("@filen/encoding-detect/build-wasm", () => ({ WASM_PATH: `${BUILT}encoding.wasm`, buildWasm: step }))
vi.mock("vite", () => ({
	build: async () => {
		await step()

		return { output: [{ type: "chunk", code: "0;" }] }
	}
}))
vi.mock("node:child_process", () => ({
	spawn: () => ({
		on(event: string, listener: (code: number) => void) {
			if (event === "exit") {
				step().then(
					() => {
						listener(0)
					},
					() => {
						listener(1)
					}
				)
			}
		}
	})
}))
vi.mock("node:fs", async importOriginal => {
	const fs = await importOriginal<typeof import("node:fs")>()

	return {
		...fs,
		readFileSync: (...args: Parameters<typeof fs.readFileSync>) =>
			/^\/built-by-the-mock\/|[\\/]\.dictionaries[\\/]/.test(String(args[0])) ? Buffer.from("built") : fs.readFileSync(...args)
	}
})

const { spellcheckAssets } = await import("../../vite/spellcheck-assets-plugin")
const { encodingDetectAsset } = await import("../../vite/encoding-detect-plugin")
const { mermaidFrameAsset } = await import("../../vite/mermaid-frame-plugin")
const { macroFrameAsset } = await import("../../vite/macro-frame-plugin")
const { assistantModelDev } = await import("../../vite/assistant-model")

// `perBuild`: builder runs one successful build takes; `failed`: runs the build that fails at its first run takes.
const CASES = [
	{ name: "the spellchecker's engine", create: spellcheckAssets, url: "/spellcheck/filen_spellcheck.wasm", perBuild: 1, failed: 1 },
	{ name: "the dictionaries", create: spellcheckAssets, url: "/spellcheck/en_US/en_US.dic.bin?v=1", perBuild: 1, failed: 1 },
	{
		name: "the encoding detector",
		create: encodingDetectAsset,
		url: "/encoding-detect/filen_encoding_detect.wasm",
		perBuild: 1,
		failed: 1
	},
	{ name: "the diagram frame", create: mermaidFrameAsset, url: "/assets/mermaid-frame-dev.js", perBuild: 1, failed: 1 },
	// The prelude and the engine together, then the frame.
	{ name: "the macro frame", create: macroFrameAsset, url: "/assets/macro-frame-dev.js", perBuild: 3, failed: 2 }
]

function run(plugin: Plugin, name: "configResolved" | "configureServer" | "buildStart", ...args: unknown[]): unknown {
	const hook: unknown = plugin[name]

	if (typeof hook !== "function") throw new Error(`${plugin.name} has no ${name} hook`)

	return Reflect.apply(hook, {}, args)
}

type Middleware = (request: { url: string }, response: object, next: () => void) => void

// The status the plugin's dev middleware answers a request with.
function devServer(plugin: Plugin): (url: string) => Promise<number> {
	let middleware: Middleware | undefined

	if (plugin.configResolved !== undefined) run(plugin, "configResolved", { command: "serve" })

	run(plugin, "configureServer", {
		config: { logger: { error: () => undefined } },
		middlewares: {
			use: (handler: Middleware) => {
				middleware = handler
			}
		}
	})

	return url =>
		new Promise((resolve, reject) => {
			const response = {
				statusCode: 200,
				setHeader: () => undefined,
				end: () => {
					resolve(response.statusCode)
				}
			}

			middleware?.({ url }, response, () => {
				reject(new Error(`${url} was passed on`))
			})
		})
}

beforeEach(() => {
	builds.count = 0
	builds.failures = 0
})

describe("assets built on the dev server's first request", () => {
	it.each(CASES)("$name: builds again after a failed build, then keeps the result", async ({ create, url, perBuild, failed }) => {
		const request = devServer(create())

		builds.failures = 1

		expect(await Promise.all([request(url), request(url)])).toEqual([500, 500])
		expect(builds.count).toBe(failed)

		expect(await Promise.all([request(url), request(url)])).toEqual([200, 200])
		expect(await request(url)).toBe(200)
		expect(builds.count).toBe(failed + perBuild)
	})

	it("the local assistant model's manifest: read again after the file could not be read", async () => {
		const dir = mkdtempSync(join(tmpdir(), "filen-web-model-"))
		const model = join(dir, "model.gguf")

		try {
			vi.stubEnv("FILEN_ASSISTANT_DEV_GGUF", model)

			const request = devServer(assistantModelDev())

			expect(await request("/__assistant-model/manifest.json")).toBe(500)

			writeFileSync(model, "gguf")

			expect(await request("/__assistant-model/manifest.json")).toBe(200)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it.each(CASES)("$name: a production build stops on a failure", async ({ create }) => {
		const plugin = create()

		run(plugin, "configResolved", { command: "build" })
		builds.failures = 1

		await expect(run(plugin, "buildStart")).rejects.toThrow(/build failed|build-dictionaries exited with 1/)
	})
})
