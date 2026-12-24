import { resolveObjectURL } from "node:buffer"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { createContext, runInContext } from "node:vm"
import { describe, expect, it, vi } from "vitest"
import { KTX2Loader } from "three/examples/jsm/loaders/KTX2Loader.js"

// Every decoder file the pinned loaders fetch from a decoder path is shipped under the versioned base, and the Basis
// transcoder runs as the app's CSP lets it: wasm, but no code from strings.

const { THREE_ASSETS_BASE, THREE_ASSET_FILES, threeAssets } = await import("../../vite/three-assets-plugin")

const JSM = join(dirname(dirname(createRequire(import.meta.url).resolve("three"))), "examples/jsm")
const TRANSCODER = `${THREE_ASSETS_BASE}basis/basis_transcoder.js`
const TRANSCODER_WASM = `${THREE_ASSETS_BASE}basis/basis_transcoder.wasm`

// The files the build emits, by URL.
function emittedAssets(): Map<string, Uint8Array> {
	const hook = threeAssets().generateBundle
	const files = new Map<string, Uint8Array>()

	if (typeof hook !== "function") throw new Error("generateBundle is not a function")

	Reflect.apply(
		hook,
		{
			emitFile: ({ fileName, source }: { fileName: string; source: string | Uint8Array }) => {
				files.set(`/${fileName}`, Buffer.from(source as string))
			}
		},
		[]
	)

	return files
}

// What the development server answers for `url`.
function devResponse(url: string): Promise<Uint8Array> {
	const hook = threeAssets().configureServer
	const handlers: ((req: unknown, res: unknown, next: () => void) => void)[] = []

	if (typeof hook !== "function") throw new Error("configureServer is not a function")

	void Reflect.apply(hook, {}, [{ middlewares: { use: (handler: (typeof handlers)[number]) => handlers.push(handler) } }])

	return new Promise((resolve, reject) => {
		const res = { setHeader: () => undefined, end: resolve }
		const run = (index: number): void => {
			const handler = handlers[index]

			if (handler === undefined) reject(new Error(`${url} is not served`))
			else
				handler({ url }, res, () => {
					run(index + 1)
				})
		}

		run(0)
	})
}

type Listener = (event: { data: unknown }) => void

// A classic worker on a blob: URL under a CSP with 'wasm-unsafe-eval' and no 'unsafe-eval'.
class CspWorker {
	private readonly page: Listener[] = []
	private readonly inside: Listener[] = []
	private readonly started: Promise<void>

	constructor(url: string) {
		const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined }
		const context = createContext(
			{
				self: {
					location: { href: url },
					addEventListener: (_type: string, listener: Listener) => this.inside.push(listener),
					postMessage: (data: unknown) => {
						for (const listener of this.page) listener({ data })
					}
				},
				importScripts: () => undefined,
				console: quiet,
				TextDecoder
			},
			{ codeGeneration: { strings: false, wasm: true } }
		)

		this.started = (resolveObjectURL(url)?.text() ?? Promise.reject(new Error("no such blob"))).then(source => {
			runInContext(source, context)
		})
	}

	addEventListener(_type: string, listener: Listener): void {
		this.page.push(listener)
	}

	postMessage(data: unknown): void {
		void this.started.then(() => {
			for (const listener of this.inside) listener({ data })
		})
	}

	terminate(): void {
		this.page.length = 0
	}
}

interface Transcoded {
	readonly mipmaps: readonly { data: Uint8Array; width: number; height: number }[]
}

// `file` through KTX2Loader on a GPU with no compressed formats (RGBA32), its decoder files answered from `assets`.
async function transcode(file: string, assets: ReadonlyMap<string, Uint8Array>): Promise<Transcoded> {
	vi.stubGlobal("Worker", CspWorker)
	// three's FileLoader reports each chunk as one.
	vi.stubGlobal("ProgressEvent", Event)
	vi.stubGlobal("fetch", (request: Request) =>
		Promise.resolve(new Response(assets.get(new URL(request.url).pathname) as Uint8Array<ArrayBuffer> | undefined))
	)

	const loader = new KTX2Loader().setTranscoderPath(`http://localhost${THREE_ASSETS_BASE}basis/`)
	const internals = loader as unknown as { workerConfig: object; _createTexture: (buffer: ArrayBuffer) => Promise<Transcoded> }

	internals.workerConfig = {}

	try {
		return await internals._createTexture(Uint8Array.from(Buffer.from(file, "base64")).buffer)
	} finally {
		loader.dispose()
	}
}

const KTX2 = {
	// 4x4 UASTC, every pixel (200, 100, 50, 255).
	uastc:
		"q0tUWCAyMLsNChoKAAAAAAEAAAAEAAAABAAAAAAAAAAAAAAAAQAAAAEAAAAAAAAAaAAAACwAAACUAAAAIAAAAAAAAAAAAAAAAAAAAAAAAADAAAAAAAAAABAAAAAAAAAA" +
		"EAAAAAAAAAAsAAAAAAAAAAIAKACmAQIAAwMAABAAAAAAAAAAAAB/AwAAAAAAAAAA/////xsAAABLVFh3cml0ZXIAS1RYLVBhcnNlIHYxLjAuMQAAAAAAAAAAAAAAAAAA" +
		"F5lM5h8AAAAAAAAAAAAAAA==",
	// 8x8 ETC1S with alpha and two mip levels: (33, 165, 82, 206) with -8, -2, +2 and +8 by column, then +8 throughout.
	etc1s:
		"q0tUWCAyMLsNChoKAAAAAAEAAAAIAAAACAAAAAAAAAAAAAAAAQAAAAIAAAABAAAAgAAAADwAAAC8AAAAIAAAAOAAAAAAAAAApAAAAAAAAACGAQAAAAAAAAQAAAAAAAAA" +
		"AAAAAAAAAACEAQAAAAAAAAIAAAAAAAAAAAAAAAAAAAA8AAAAAAAAAAIAOACjAQIAAwMAAAAAAAAAAAAAAAA/AAAAAAAAAAAA/////0AAPw8AAAAAAAAAAP////8bAAAA" +
		"S1RYd3JpdGVyAEtUWC1QYXJzZSB2MS4wLjEAAAAAAAACAAIAMQAAAAkAAAAuAAAAAAAAAAAAAAAAAAAAAgAAAAIAAAACAAAAAAAAAAAAAAABAAAAAQAAAAEAAAAWQEUA" +
		"AAAAAAACVNgAKgAEAAAAggAACkAwOACoAAAAAAAAQAABQAUAAAAAAAACYBwDJCcnJ/////8HAEFFAAAAAAAAAvxXEwAqAAAAAAAAEAABoAIAAAAAAAABCAAqAAAAAAAA" +
		"EEAAAAQGAAACAA=="
}

const ETC1S_RAMP = [-8, -2, 2, 8].flatMap(step => [33 + step, 165 + step, 82 + step, 206 + step])

describe("three assets", () => {
	it("ship the files DRACOLoader and KTX2Loader name, from three's own libs", () => {
		const draco = readFileSync(join(JSM, "loaders/DRACOLoader.js"), "utf8")
		const ktx2 = readFileSync(join(JSM, "loaders/KTX2Loader.js"), "utf8")

		for (const file of THREE_ASSET_FILES) expect(existsSync(join(JSM, "libs", file)), file).toBe(true)
		for (const name of ["draco_wasm_wrapper.js", "draco_decoder.wasm"]) expect(draco).toContain(`'${name}'`)
		for (const name of ["basis_transcoder.js", "basis_transcoder.wasm"]) expect(ktx2).toContain(`'${name}'`)
	})

	it("serve each decoder directory under the versioned base", async () => {
		const load = threeAssets({ emit: false }).load

		expect(typeof load).toBe("function")

		if (typeof load !== "function") return

		const source: unknown = await Reflect.apply(load, {}, ["\0virtual:three-assets"])

		expect(THREE_ASSETS_BASE).toMatch(/^\/assets\/three-\d+\.\d+\.\d+-[0-9a-f]{8}\/$/)
		expect(String(source)).toContain(`"draco":"${THREE_ASSETS_BASE}draco/gltf/"`)
		expect(String(source)).toContain(`"basis":"${THREE_ASSETS_BASE}basis/"`)
	})
	it("serve a Basis transcoder that builds no function from a string, the same in development", async () => {
		const assets = emittedAssets()
		const transcoder = Buffer.from(assets.get(TRANSCODER) ?? "").toString("utf8")

		expect([...assets.keys()]).toEqual(THREE_ASSET_FILES.map(file => THREE_ASSETS_BASE + file))
		expect(transcoder).toContain("var BASIS =")
		expect(transcoder).not.toMatch(/newFunc\(Function|new Function\(/)
		expect(Buffer.from(await devResponse(`${TRANSCODER}?v=1`)).toString("utf8")).toBe(transcoder)
	})

	it("transcode UASTC and ETC1S textures without code from strings", async () => {
		const assets = emittedAssets()
		const uastc = await transcode(KTX2.uastc, assets)
		const etc1s = await transcode(KTX2.etc1s, assets)

		expect(uastc.mipmaps.map(({ width, height }) => [width, height])).toEqual([[4, 4]])
		expect(Array.from(uastc.mipmaps[0]?.data ?? [])).toEqual(Array.from({ length: 16 }, () => [200, 100, 50, 255]).flat())
		expect(etc1s.mipmaps.map(({ width, height }) => [width, height])).toEqual([
			[8, 8],
			[4, 4]
		])
		expect(Array.from(etc1s.mipmaps[0]?.data ?? [])).toEqual(Array.from({ length: 16 }, () => ETC1S_RAMP).flat())
		expect(Array.from(etc1s.mipmaps[1]?.data ?? [])).toEqual(Array.from({ length: 16 }, () => ETC1S_RAMP.slice(12)).flat())
	})

	it("reject a texture when the transcoder does not start", async () => {
		const assets = emittedAssets().set(TRANSCODER_WASM, new Uint8Array([0, 0x61, 0x73, 0x6d]))

		await expect(transcode(KTX2.uastc, assets)).rejects.toThrow()
	})
})
