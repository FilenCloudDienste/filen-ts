import type { OutgoingHttpHeaders } from "node:http"
import { defineConfig, loadEnv, type Connect, type Plugin } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { tanstackRouter } from "@tanstack/router-plugin/vite"
import babel from "@rolldown/plugin-babel"
import { sdkArtifacts, COI_HEADERS, SDK_ARTIFACTS } from "./vite/sdk-artifacts-plugin.ts"
import { officeFonts, OFFICE_FONTS_BASE } from "./vite/office-fonts-plugin.ts"
import { officeHyphenation } from "./vite/office-hyphenation-plugin.ts"
import { encodingDetectAsset } from "./vite/encoding-detect-plugin.ts"
import { spellcheckAssets, SPELLCHECK_BASE } from "./vite/spellcheck-assets-plugin.ts"
import { pdfjsAssets } from "./vite/pdfjs-assets-plugin.ts"
import { threeAssets } from "./vite/three-assets-plugin.ts"
import { ocrAssets } from "./vite/ocr-assets-plugin.ts"
import {
	mermaidFrameAsset,
	MERMAID_FRAME_ASSET_GLOB,
	MERMAID_FRAME_ASSET_PATTERN,
	MERMAID_FRAME_HEADERS
} from "./vite/mermaid-frame-plugin.ts"
import { macroFrameAsset, MACRO_FRAME_ASSET_GLOB, MACRO_FRAME_HEADER_LINES } from "./vite/macro-frame-plugin.ts"
import { SINGLETONS } from "./vite/singletons.ts"
import { assistantModelDev } from "./vite/assistant-model.ts"
import { MUPDF_WASM_ALIAS } from "./vite/mupdf-wasm.ts"
import { filenHostFamily } from "./vite/filenHosts.ts"
import { isAllowedModelOrigin } from "./src/features/assistant/runtime/manifest.ts"

// Vite's header options only reach the responses it serves with a body: the 304 Not Modified that
// answers a revalidation goes out bare, from the preview's static handler and the dev server's module
// transform alike, and WebKit then refuses a worker script revalidated on reload for want of COEP.
// Every response carries them, as the deployment must (README § Deployment). Dev sends server.headers. The preview
// also sends the diagram frame's script its own resource policy, as the deployment does (deployHeaders).
function responseHeaders(preview: OutgoingHttpHeaders): Plugin {
	const setAll =
		(headers: OutgoingHttpHeaders): Connect.NextHandleFunction =>
		(request, response, next) => {
			const path = (request.url ?? "").split("?")[0] ?? ""

			for (const [name, value] of Object.entries(
				MERMAID_FRAME_ASSET_PATTERN.test(path) ? { ...headers, ...MERMAID_FRAME_HEADERS } : headers
			)) {
				if (value !== undefined) {
					response.setHeader(name, value)
				}
			}

			next()
		}

	return {
		name: "filen:response-headers",
		configureServer(server) {
			server.middlewares.use(setAll(server.config.server.headers))
		},
		configurePreviewServer(server) {
			server.middlewares.use(setAll(preview))
		}
	}
}

// The deployment's dist/_headers (Cloudflare static assets, README § Deployment), from the same set the
// preview server sends. Rules apply in file order and a rule's removals run before its own values, so
// the unhashed SDK artifacts can drop the immutable caching /assets/* grants: their names never change,
// so they must be revalidated on every load or a client pairs new code with an old SDK. The office fonts'
// licence files are unhashed too (the fonts themselves are content-hashed under /assets/), as are the
// spellcheck dictionaries' (the engine and dictionaries are hashed under /assets/spellcheck/). The diagram frame's script
// alone may be embedded cross-origin (vite/mermaid-frame-plugin.ts).
// FILEN_WEB_NOINDEX keeps the staging deployment out of search indexes.
function deployHeaders(headers: Record<string, string>): Plugin {
	const rule = (path: string, lines: string[]) => [path, ...lines.map(line => `  ${line}`)].join("\n")
	const revalidate = ["! Cache-Control", "Cache-Control: no-cache"]

	return {
		name: "filen:deploy-headers",
		apply: "build",
		generateBundle() {
			const every = Object.entries(headers).map(([name, value]) => `${name}: ${value}`)

			if (process.env["FILEN_WEB_NOINDEX"] === "1") {
				every.push("X-Robots-Tag: noindex")
			}

			this.emitFile({
				type: "asset",
				fileName: "_headers",
				source:
					[
						rule("/*", every),
						rule("/assets/*", ["Cache-Control: public, max-age=31536000, immutable"]),
						...SDK_ARTIFACTS.map(name => rule(`/assets/${name}`, revalidate)),
						rule("/assets/snippets/*", revalidate),
						rule(`${OFFICE_FONTS_BASE}*`, revalidate),
						rule(`${SPELLCHECK_BASE}*`, revalidate),
						rule(
							MERMAID_FRAME_ASSET_GLOB,
							Object.entries(MERMAID_FRAME_HEADERS).flatMap(([name, value]) => [`! ${name}`, `${name}: ${value}`])
						),
						rule(MACRO_FRAME_ASSET_GLOB, MACRO_FRAME_HEADER_LINES)
					].join("\n") + "\n"
			})
		}
	}
}

// ArkType decides whether it may compile its validators by evaluating `new Function` when its schema
// module loads. The CSP below never allows eval, so the answer is fixed: the probe only throws, which
// Firefox reports as a CSP violation on every load. The build states the answer instead, and fails if
// ArkType stops deciding it this way, so an upgrade cannot silently bring the probe back.
function arkTypeJitless(): Plugin {
	const probe = "jitless: envHasCsp()"

	return {
		name: "filen:arktype-jitless",
		apply: "build",
		transform(code, id) {
			if (!/[\\/]@ark[\\/]schema[\\/]out[\\/]kinds\.js$/.test(id)) {
				return null
			}

			if (!code.includes(probe)) {
				this.error(`@ark/schema no longer sets "${probe}"; revisit filen:arktype-jitless`)
			}

			return code.replace(probe, "jitless: true")
		}
	}
}

// V8 keeps a script's source for lazy compilation, one byte a character only while every character is Latin-1: a
// single one above U+00FF doubles the bundle's ~16 MB source in memory. Output is written with `charset: "ascii"`,
// which escapes what it can; String.raw templates it cannot, so the build fails on any left. Unminified builds (the
// bundle tests) keep comments, which may hold anything, and are not checked.
function latin1Output(): Plugin {
	let minified = true

	return {
		name: "filen:latin1-output",
		apply: "build",
		configResolved(config) {
			minified = config.build.minify !== false
		},
		generateBundle(_options, bundle) {
			if (!minified) {
				return
			}

			for (const chunk of Object.values(bundle)) {
				if (chunk.type !== "chunk") {
					continue
				}

				for (let i = 0; i < chunk.code.length; i++) {
					if (chunk.code.charCodeAt(i) > 0xff) {
						this.error(
							`${chunk.fileName} holds a character above U+00FF near ${JSON.stringify(chunk.code.slice(Math.max(0, i - 40), i + 10))}; write it as a \\u escape`
						)
					}
				}
			}
		}
	}
}

// Hardened CSP, preview/prod only (the dev server needs HMR inline/eval).
// connect-src: the JS glue (sdk-rs.js) contains NO literal hosts, but the wasm BINARY does —
// confirmed by running `strings` over sdk-rs_bg.wasm: egest/gateway/ingest hosts across
// filen.net and filen-1.net … filen-6.net FAILOVER domains, plus socket.filen.io (wss). connect-src
// therefore carries those .net host families beside *.filen.io; do not tighten it to *.filen.io alone,
// which would block SDK failover.
// style-src DOES need 'unsafe-inline' — verified empirically (built preview, real Chrome, devtools
// console). Two independent sources inject parsed inline styles that CSP style-src-elem blocks
// otherwise: (1) ThemeProvider's disableTransitionsTemporarily() appends a literal
// `document.createElement("style")` transition-suppression rule on every theme change, and (2) Base
// UI (@base-ui/react) injects its own runtime `<style>` elements on mount (an empty one plus a rule
// set — observed as sha256-47DEQ… [empty] and sha256-CIxDM… violations). Both are app/library-authored,
// not attacker-reachable, so 'unsafe-inline' for STYLES only does not open a script hole (script-src
// keeps its unconditional no-unsafe-inline floor). A moving set of sha256 hashes was rejected as too
// brittle (the hashes shift when either source's literal changes). Replacing (1) with a predefined
// toggled class was tried and does NOT suffice on its own — (2) still requires 'unsafe-inline'.
// The assistant's model host (features/assistant/runtime): the default, cdn.filen.io, is already inside
// https://*.filen.io below; a build pointed elsewhere with VITE_ASSISTANT_MODEL_BASE_URL gets exactly that
// origin added, and nothing else.
function assistantModelSources(mode: string): string[] {
	const configured = loadEnv(mode, process.cwd(), "VITE_ASSISTANT_MODEL_")["VITE_ASSISTANT_MODEL_BASE_URL"]

	if (configured === undefined || configured === "") {
		return []
	}

	const url = new URL(configured)

	if (!isAllowedModelOrigin(url)) {
		throw new Error(`VITE_ASSISTANT_MODEL_BASE_URL must be https: ${configured}`)
	}

	return [url.origin]
}

const contentSecurityPolicy = (connectExtra: readonly string[]) =>
	[
		"default-src 'none'",
		// challenges.cloudflare.com: the Turnstile challenge on the public link pages' abuse report. Its script is
		// /turnstile/v0/api.js; its frame lives under the challenge path alone, so no frame of ours (a sandboxed
		// preview frame navigating itself) can reach anything else on that host.
		// analytics.filen.io: the opt-in page statistics script (lib/analytics.ts), loaded only after consent on the
		// production host; its events go to the same host, inside connect-src's https://*.filen.io.
		"script-src 'self' 'wasm-unsafe-eval' https://challenges.cloudflare.com https://analytics.filen.io",
		"frame-src https://challenges.cloudflare.com/cdn-cgi/challenge-platform/",
		"worker-src 'self' blob:",
		"style-src 'self' 'unsafe-inline'",
		"font-src 'self'",
		// cdn.filen.io hosts the custom emoji pack (emoji.ts); avatar pictures (account/contacts/chat rows'
		// avatarURL) come from the API on either the egest or the down family, each with the .net failover set
		// connect-src already carries — all sanctioned first-party hosts, not attacker-reachable third parties.
		`img-src 'self' blob: data: https://cdn.filen.io ${[...filenHostFamily("egest"), ...filenHostFamily("down")].join(" ")}`,
		// <video>/<audio> element sources — 'self' for the SW's inline-preview route (same-origin, never a
		// cross-origin media host), blob: for the buffered-fallback object URL (dev / SW absent / a failed
		// stream registration). Was absent from the CSP entirely until the preview feature needed it —
		// default-src 'none' blocks every <video>/<audio> src fetch outright without this directive; a plain
		// <img> also joins the SW's inline route now but is governed by img-src above, not this one.
		"media-src 'self' blob:",
		// filen-controlled domains only — the .net / .filen-N.net families are the SDK's baked-in
		// failover hosts (present in the wasm binary); removing them silently breaks failover.
		// cdn.filen.io also serves the assistant's model files (fetched by its worker); see assistantModelSources.
		// filen.io (the apex, outside *.filen.io) takes the public link pages' abuse reports.
		[
			"connect-src 'self' https://*.filen.io wss://*.filen.io https://*.filen.net wss://*.filen.net https://*.filen-1.net https://*.filen-2.net https://*.filen-3.net https://*.filen-4.net https://*.filen-5.net https://*.filen-6.net https://filen.io",
			...connectExtra
		].join(" "),
		// public/site.webmanifest: the install manifest (its icons are img-src 'self').
		"manifest-src 'self'",
		"object-src 'none'",
		"base-uri 'self'",
		"form-action 'self'",
		"frame-ancestors 'none'"
	].join("; ")

const previewHeaderSet = (mode: string): Record<string, string> => ({
	...COI_HEADERS,
	"Content-Security-Policy": contentSecurityPolicy(assistantModelSources(mode)),
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	// The microphone records a slide show's narration; the desktop shell's permission allowlist must allow it too.
	"Permissions-Policy": "camera=(), microphone=(self), geolocation=()"
})

const DEV_HEADERS: Record<string, string> = {
	...COI_HEADERS,
	// Dev has no built sw.js, so registerSW points the worker at its SOURCE module and lets this
	// server transform it — which scopes it to /src/sw/ by default. The app needs root scope to
	// see its own download route, and a worker may only claim a scope above its own script when
	// the script's response says so.
	"Service-Worker-Allowed": "/"
}

const PREVIEW_FILE_HEADERS = Object.fromEntries(Object.entries(DEV_HEADERS).filter(([name]) => name !== "Cross-Origin-Resource-Policy"))

export default defineConfig(({ mode }) => ({
	plugins: [
		responseHeaders(previewHeaderSet(mode)),
		// HTTPS only, as the host announced before this deployment (preview runs over plain http, where it means nothing).
		deployHeaders({ ...previewHeaderSet(mode), "Strict-Transport-Security": "max-age=31536000; includeSubDomains; preload" }),
		arkTypeJitless(),
		latin1Output(),
		tanstackRouter({ target: "react", autoCodeSplitting: false }),
		// @rolldown/plugin-babel's real API (verified against the installed 0.2.3 package:
		// README + dist/index.d.mts) is a DEFAULT export taking flat `presets`/`plugins`/`include`
		// options — no named `{ babel }` export and no `babelConfig` wrapper. plugin-react v6 has
		// no Babel of its own (Oxc-based), so without this, babel-plugin-react-compiler never runs
		// and `presets: []` would fail to parse on the first type annotation — hence preset-typescript
		// here too. Must run before react() so Oxc's transform never sees pre-compiler JSX.
		// `@babel/preset-typescript@8` REMOVED `isTSX`/`allExtensions` (verified: build throws
		// "have been removed" otherwise) — v8's default is extension-based JSX detection off the
		// real filename @rolldown/plugin-babel already passes in, which is exactly what we want.
		babel({
			include: /\.tsx?$/,
			presets: ["@babel/preset-typescript"],
			plugins: [["babel-plugin-react-compiler", {}]]
		}),
		react(),
		tailwindcss(),
		sdkArtifacts(),
		officeFonts(),
		officeHyphenation(),
		spellcheckAssets(),
		encodingDetectAsset(),
		pdfjsAssets(),
		threeAssets(),
		ocrAssets(),
		mermaidFrameAsset(),
		macroFrameAsset(),
		assistantModelDev()
	],
	// Workspace packages are compiled from source, so their bare imports resolve from their own directory,
	// where pnpm links their own (dev) copies: @filen/office's react is not the app's. One copy of each
	// singleton, resolved from this package; a package name covers its subpaths (react/jsx-runtime, and
	// react/compiler-runtime that the React Compiler injects into those sources too).
	resolve: {
		alias: [{ find: "@", replacement: "/src" }, MUPDF_WASM_ALIAS],
		dedupe: SINGLETONS
	},
	// @sqlite.org/sqlite-wasm's own Vite guidance (README "Usage with vite"): it self-locates
	// sqlite3.wasm and the OPFS async proxy via `new URL(..., import.meta.url)` (verified against
	// the installed 3.53.0-build1 package) — esbuild's dev-time dep pre-bundling would rewrite/copy
	// the module in a way that breaks that relative resolution, so it must bypass optimization.
	// react/compiler-runtime is INCLUDED because nothing imports it in source — the React Compiler
	// injects that import during the Babel transform above, which runs after Vite's dependency scan.
	// Discovered mid-session it re-optimizes the graph and reloads, and every request already in
	// flight for the previous generation's content-hashed chunks 404s on the way through.
	// The service-worker SDK is excluded for the same reason as sqlite-wasm directly above: its glue
	// self-locates its wasm with `new URL("sdk-rs_bg.wasm", import.meta.url)`. Pre-bundled, the glue is
	// moved out of its own directory and that relative URL no longer points at the binary beside it.
	// The page's own SDK is deliberately NOT excluded: pre-bundled, its wasm URL lands in the deps
	// directory, where vite/sdk-artifacts-plugin.ts answers it by basename — which is what that
	// middleware is for. Only the worker's copy needs its real path, because it is the one whose
	// basename is shared with a different binary.
	// The workers and the service worker are scan entries of their own: the scan treats a `?worker` import as
	// external, so a worker's dependencies would only be found when it first runs, and re-optimizing then
	// reloads the page under it (the assistant's model download among it). Explicit entries replace the default
	// html glob, so index.html is listed too. mupdf (the PDF engine worker's) is excluded like sqlite-wasm: its glue
	// self-locates its wasm beside it.
	optimizeDeps: {
		entries: ["index.html", "src/**/*.worker.ts", "src/sw/sw.ts"],
		exclude: ["@sqlite.org/sqlite-wasm", "@filen/sdk-rs/service-worker/sdk-rs.js", "mupdf"],
		include: ["react/compiler-runtime"]
	},
	// Vite 8 already defaults both of these on (verified against the installed package's
	// own types: `minify` defaults to 'oxc', `cssMinify` to 'lightningcss') — pinned
	// explicitly so a future Vite default change can't silently soften production output.
	// No built-in HTML minifier exists in Vite 8 (checked); the ~0.5kB index.html shell
	// isn't worth a new plugin dependency for it. 'terser' would trade build speed for a
	// historically marginal size win over oxc — not worth it unless profiling says otherwise.
	// One main-thread script and one stylesheet (workers and wasm stay separate files, as they must):
	// with code splitting, the first visit to a route waited on its chunks, and boot waited on a chain
	// of lazy imports. Measured in throttled Chromium against split, the whole bundle (~1.5 MB
	// compressed) still booted faster at 50 Mbps and to the signed-in shell at 10 Mbps, made first
	// route visits ~10-50 ms instead of 100-300 ms, and cost ~4 MB more JS heap. The router's own
	// splitting is off above for the same reason.
	build: {
		minify: "oxc",
		cssMinify: "lightningcss",
		rolldownOptions: { output: { codeSplitting: false, charset: "ascii" } }
	},
	server: {
		headers: DEV_HEADERS,
		// The desktop shell's dev mode (filen-desktop scripts/dev.ts) loads the page from its own filen:// origin,
		// which the HMR client would otherwise take as this server's host.
		...(process.env["FILEN_DESKTOP_HMR_PORT"] === undefined
			? {}
			: { ws: { protocol: "ws", host: "localhost", clientPort: Number(process.env["FILEN_DESKTOP_HMR_PORT"]) } })
	},
	// The preview headers are set by responseHeaders() (plugins above), not preview.headers. The preview's static
	// handler re-sends preview.headers (server.headers unless set) on every file it serves, after that middleware, so
	// they leave out the resource policy that middleware sets per path.
	preview: { headers: PREVIEW_FILE_HEADERS },
	// Each worker is one file too, for the same reason as the page's bundle.
	// Rolldown keeps `/* @__PURE__ */` annotations in minified output unless told otherwise, and Vite only says so
	// for the page build: ~70 KB of comments across the workers.
	worker: {
		format: "es",
		plugins: () => [
			latin1Output(),
			officeFonts({ emit: false }),
			officeHyphenation({ emit: false }),
			ocrAssets({ emit: false }),
			threeAssets({ emit: false })
		],
		rolldownOptions: { output: { codeSplitting: false, charset: "ascii", comments: { annotation: false } } }
	}
}))
