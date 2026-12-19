import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"

// The macro sandbox's two scripts as vite/macro-frame-plugin.ts builds them:
// the frame's script carries the worker's prelude, the engine's script only defines its source as a string, both are
// printable ASCII with no way to compile a string, and the deployment's _headers lets both, and only them, be embedded
// cross-origin.

async function plugin(): Promise<typeof import("../../vite/macro-frame-plugin.ts")> {
	return import("../../vite/macro-frame-plugin.ts")
}

describe("the macro frame scripts", { timeout: 60_000 }, () => {
	it("embed the prelude's lockdown in the frame and wrap the engine as a string", async () => {
		const { frame, engine } = await (await plugin()).buildMacroFrameScripts()

		// The frame's own lockdown and the prelude's (in the embedded string) both name the blocked globals.
		expect(frame).toContain("is not available to macros")
		expect(frame).toContain("SharedArrayBuffer")
		expect(frame.match(/is not available to macros/g)?.length ?? 0).toBeGreaterThanOrEqual(2)

		expect(engine).toMatch(/^globalThis\.__filenMacroEngine="(?:[^"\\]|\\.)*";\n$/)

		const source: unknown = JSON.parse(engine.slice(engine.indexOf("=") + 1, -2))

		expect(typeof source).toBe("string")
		// The engine is the worker's driver: it answers the page's protocol.
		expect(source).toContain("heartbeat")
		expect(source).toContain("loaded")

		for (const code of [frame, engine]) {
			expect(code).not.toMatch(/[^\t\n\r\x20-\x7e]/)
			expect(code).not.toMatch(/\bnew Function\b|\beval\(|\bimport\(/)
		}
	})

	it("build an engine that loads and runs a project over the worker's messages", async () => {
		const { engine } = await (await plugin()).buildMacroFrameScripts()
		const source = JSON.parse(engine.slice(engine.indexOf("=") + 1, -2)) as string
		const posted: { type: string; procedures?: { index: number; name: string }[]; result?: { output: string } }[] = []
		let listener: ((event: { data: unknown }) => void) | undefined
		const scope = {
			postMessage: (message: (typeof posted)[number]) => {
				posted.push(message)
			},
			addEventListener: (_type: string, fn: (event: { data: unknown }) => void) => {
				listener = fn
			},
			setTimeout
		}

		// Messages arrive as the worker's own objects, as a structured clone makes them.
		const deliver = (data: unknown): void => {
			listener?.({ data: runInNewContext(`(${JSON.stringify(data)})`, scope) })
		}

		runInNewContext(source, scope)
		deliver({
			type: "load",
			host: "excel",
			language: "vba",
			modules: [{ name: "Module1", kind: "standard", source: "Sub Main()\nDebug.Print 1 + 1\nEnd Sub", attributes: [] }]
		})

		const procedure = posted[0]?.procedures?.[0]

		expect(posted[0]?.type).toBe("loaded")
		expect(procedure?.name).toBe("Main")
		deliver({ type: "run", run: 1, procedure: procedure?.index, init: { host: "sheet" } })
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(posted.at(-1)?.type).toBe("done")
		expect(posted.at(-1)?.result?.output).toBe(" 2 \n")
	})

	it("emit a _headers rule that lets the two scripts alone be embedded cross-origin", async () => {
		const { MACRO_FRAME_ASSET_GLOB, MACRO_FRAME_ASSET_PATTERN, MACRO_FRAME_HEADER_LINES } = await plugin()

		expect(MACRO_FRAME_ASSET_GLOB).toBe("/assets/macro-frame-*.js")
		expect(MACRO_FRAME_HEADER_LINES).toEqual(["! Cross-Origin-Resource-Policy", "Cross-Origin-Resource-Policy: cross-origin"])
		expect(MACRO_FRAME_ASSET_PATTERN.test("/assets/macro-frame-0123abcd.js")).toBe(true)
		expect(MACRO_FRAME_ASSET_PATTERN.test("/assets/macro-frame-engine-0123abcd.js")).toBe(true)
		expect(MACRO_FRAME_ASSET_PATTERN.test("/assets/macro-frame-0123abcd.js.map")).toBe(false)
		expect(MACRO_FRAME_ASSET_PATTERN.test("/assets/index-0123abcd.js")).toBe(false)
		expect(MACRO_FRAME_ASSET_PATTERN.test("/assets/macro-frame-probe.js")).toBe(false)
	})
})
