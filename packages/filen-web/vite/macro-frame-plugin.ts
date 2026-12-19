import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { build, type Connect, type Plugin, type Rolldown } from "vite"
import { COI_HEADERS } from "./sdk-artifacts-plugin.ts"

// The macro sandbox's scripts, each a classic script of its own, so neither the
// interpreter nor the frame's code enters the page's bundle:
//
// - the frame's script (src/macroFrame/entry.ts), with the worker's prelude (src/macroFrame/prelude.ts) built first and
//   embedded in it as a string, so whatever engine the frame loads, the worker runs the prelude first;
// - the engine's script: the worker's driver (the interpreter, the bridge client and the object models) built as one
//   IIFE with no imports, wrapped as a script that only defines its source as a string on the frame's global (the
//   frame turns it into the worker's blob: script; a worker policy of blob: only admits no other way in).
//
// A build emits them at /assets/macro-frame-<hash>.js and /assets/macro-frame-engine-<hash>.js (the first 8 hex digits
// of each one's SHA-256, immutable); the dev server builds them on their first request. `virtual:macro-frame` gives the
// page both paths.
//
// The frame is sandboxed without allow-same-origin, so its origin is opaque and both script loads are cross-origin;
// under the page's require-corp embedder policy they need to allow cross-origin embedding. Only these paths get the
// header: the dev and preview servers here, the deployment through the _headers rule vite.config.ts writes from
// MACRO_FRAME_ASSET_GLOB and MACRO_FRAME_HEADER_LINES.
export const MACRO_FRAME_ASSET_GLOB = "/assets/macro-frame-*.js"
export const MACRO_FRAME_ASSET_PATTERN = /^\/assets\/macro-frame-(?:engine-)?[0-9a-f]{8}\.js$/
export const MACRO_FRAME_HEADERS = { "Cross-Origin-Resource-Policy": "cross-origin" } as const
// The _headers rule's lines: each header is removed (the /* rule set it for every path), then set.
export const MACRO_FRAME_HEADER_LINES = Object.entries(MACRO_FRAME_HEADERS).flatMap(([name, value]) => [`! ${name}`, `${name}: ${value}`])

const DEV_FRAME_URL = "/assets/macro-frame-dev.js"
const DEV_ENGINE_URL = "/assets/macro-frame-engine-dev.js"
const VIRTUAL_ID = "virtual:macro-frame"
const RESOLVED_ID = `\0${VIRTUAL_ID}`
const SOURCE_ROOT = fileURLToPath(new URL("../src", import.meta.url))
const FRAME_ENTRY = fileURLToPath(new URL("../src/macroFrame/entry.ts", import.meta.url))
const PRELUDE_ENTRY = fileURLToPath(new URL("../src/macroFrame/prelude.ts", import.meta.url))
const LOCKDOWN = fileURLToPath(new URL("../../filen-office/src/core/macros/lang/globals.ts", import.meta.url))
// The engine: the worker's driver, which binds the interpreter and the host's object model to the bridge.
const ENGINE_ENTRY = fileURLToPath(new URL("../../filen-office/src/core/macros/sandbox/worker.ts", import.meta.url))
// Must match MACRO_ENGINE_GLOBAL in src/macroFrame/frame.ts.
const ENGINE_GLOBAL = "__filenMacroEngine"

// A JSON string literal in printable ASCII: every other UTF-16 unit as a \u escape, so the source the worker is built
// from stays one byte a character in memory, and U+2028/U+2029 can never end a line.
function asciiLiteral(text: string): string {
	return JSON.stringify(text).replace(/[^\x20-\x7e]/g, unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
}

async function buildScript(entry: string, name: string, define: Record<string, string> = {}): Promise<string> {
	const result = await build({
		configFile: false,
		logLevel: "warn",
		resolve: {
			alias: [
				{ find: /^virtual:macro-lockdown$/, replacement: LOCKDOWN },
				{ find: "@", replacement: SOURCE_ROOT }
			]
		},
		define: { "process.env.NODE_ENV": JSON.stringify("production"), ...define },
		build: {
			write: false,
			minify: "oxc",
			copyPublicDir: false,
			reportCompressedSize: false,
			lib: { entry, name, formats: ["iife"], fileName: () => `${name}.js` },
			// One file: a classic script cannot load chunks, and the frame's policy admits these two scripts alone.
			rolldownOptions: { output: { codeSplitting: false, comments: { annotation: false } } }
		}
	})
	const outputs = (Array.isArray(result) ? result : [result]) as Rolldown.RolldownOutput[]
	const chunks = outputs.flatMap(output => output.output).filter(item => item.type === "chunk")

	if (chunks.length !== 1 || chunks[0] === undefined) {
		throw new Error(`macro-frame: expected one script for ${name}, got ${String(chunks.length)}`)
	}

	return chunks[0].code
}

export interface MacroFrameScripts {
	readonly frame: string
	readonly engine: string
}

// Both scripts, built from source. Exported for the tests.
export async function buildMacroFrameScripts(): Promise<MacroFrameScripts> {
	const [prelude, engine] = await Promise.all([
		buildScript(PRELUDE_ENTRY, "filenMacroPrelude"),
		buildScript(ENGINE_ENTRY, "filenMacroEngine")
	])
	const frame = await buildScript(FRAME_ENTRY, "filenMacroFrame", { __MACRO_PRELUDE__: asciiLiteral(prelude) })

	return { frame, engine: `globalThis.${ENGINE_GLOBAL}=${asciiLiteral(engine)};\n` }
}

function hashed(kind: "frame" | "frame-engine", code: string): string {
	return `/assets/macro-${kind}-${createHash("sha256").update(code).digest("hex").slice(0, 8)}.js`
}

// Sets the cross-origin resource policy on the scripts' paths; registered after the config's own header middleware,
// so it overrides that one's same-origin value, on full responses and 304s alike.
function assetHeaders(): Connect.NextHandleFunction {
	return (request, response, next) => {
		if (MACRO_FRAME_ASSET_PATTERN.test((request.url ?? "").split("?")[0] ?? "")) {
			for (const [name, value] of Object.entries(MACRO_FRAME_HEADERS)) {
				response.setHeader(name, value)
			}
		}

		next()
	}
}

export function macroFrameAsset(): Plugin {
	let isBuild = false
	let frameUrl = DEV_FRAME_URL
	let engineUrl = DEV_ENGINE_URL
	let scripts: Promise<MacroFrameScripts> | undefined
	// A failed build is not kept: the dev server's next request builds again (after the source is fixed).
	const ensureScripts = (): Promise<MacroFrameScripts> =>
		(scripts ??= buildMacroFrameScripts().catch((error: unknown) => {
			scripts = undefined

			throw error
		}))

	return {
		name: "filen:macro-frame",
		configResolved(config) {
			isBuild = config.command === "build"
		},
		async buildStart() {
			if (!isBuild) {
				return
			}

			const { frame, engine } = await ensureScripts()

			frameUrl = hashed("frame", frame)
			engineUrl = hashed("frame-engine", engine)
		},
		resolveId(id) {
			return id === VIRTUAL_ID ? RESOLVED_ID : null
		},
		load(id) {
			return id === RESOLVED_ID
				? `export const MACRO_FRAME_SCRIPT = ${JSON.stringify(frameUrl)}\nexport const MACRO_ENGINE_SCRIPT = ${JSON.stringify(engineUrl)}\n`
				: null
		},
		configureServer(server) {
			server.middlewares.use((req, res, next) => {
				const path = (req.url ?? "").split("?")[0]

				if (path !== DEV_FRAME_URL && path !== DEV_ENGINE_URL) {
					next()

					return
				}

				ensureScripts().then(
					({ frame, engine }) => {
						res.setHeader("Content-Type", "text/javascript")

						for (const [name, value] of Object.entries({ ...COI_HEADERS, ...MACRO_FRAME_HEADERS })) {
							res.setHeader(name, value)
						}

						res.end(path === DEV_FRAME_URL ? frame : engine)
					},
					(error: unknown) => {
						server.config.logger.error(`macro-frame: ${error instanceof Error ? error.message : String(error)}`)
						res.statusCode = 500
						res.end()
					}
				)
			})
		},
		configurePreviewServer(server) {
			server.middlewares.use(assetHeaders())
		},
		async generateBundle() {
			const { frame, engine } = await ensureScripts()

			this.emitFile({ type: "asset", fileName: frameUrl.slice(1), source: frame })
			this.emitFile({ type: "asset", fileName: engineUrl.slice(1), source: engine })
		}
	}
}
