import { readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { Page } from "@playwright/test"
import { test, expect } from "./fixtures"
import { MACRO_ENGINE_GLOBAL, MACRO_FRAME_ATTRIBUTES, macroFrameDocument } from "../src/macroFrame/frame"

// The macro sandbox, in every engine, under the served build's
// real headers (COOP, COEP require-corp, the page's CSP): the sandboxed srcdoc frame starts a blob: worker; the frame's
// policy stops fetch and WebSocket in that worker on its own; neither the frame nor the worker has SharedArrayBuffer;
// WebRTC and the network globals are unreachable in both. The frame is built exactly as the page's host builds it
// (src/macroFrame/frame.ts).
//
// Two frames. The first runs the built frame script and its embedded prelude, with a test-only engine served in place
// of the real one. The engine's script runs in the frame after the frame's lockdown, so it reports the frame's scope
// as well, inside the worker source it defines; the worker reports its own after the prelude. That proves the whole
// chain: handshake, port, relay both ways, prelude before engine. The second runs a probe frame script under the same
// policy that starts its worker WITHOUT the prelude, so what stops the network there is the policy alone, not the
// lockdown. A probe's request target is routed to answer with permissive CORS and resource policy, so a request the
// policy did not stop would succeed, and would be counted.
//
// Cross-origin isolation: `allow=""` withholds it only in Chromium, the one engine with that permission. Firefox and
// WebKit make the opaque frame and its worker cross-origin isolated with the page, so they would have
// SharedArrayBuffer: the frame script and the prelude remove it (src/macroFrame/sharedMemory.ts), which the first
// test checks in every engine. The second test, without them, pins Chromium's isolation alone.
//
// Electron (the desktop shell, whose page is filen://app on a privileged custom scheme) is not one of the Playwright
// projects: the same chain there (the frame's policy naming filen://app sources, `allow=""` and crossOriginIsolated,
// the blob: worker under COEP, the _headers resource policy the shell serves) is covered by the desktop e2e's macro
// sandbox chain (filen-desktop/scripts/ci/e2e/chains/macroFrame.ts), which runs a real macro in the packaged app.

const ASSETS = fileURLToPath(new URL("../dist/assets", import.meta.url))
const PROBE_TARGET = "/__macro-probe-target"
const PROBE_SOCKET = "/__macro-probe-socket"
const PROBE_FRAME = "/assets/macro-frame-probe.js"
const PROBE_ENGINE = "/assets/macro-frame-engine-probe.js"
const WEBRTC = [
	"RTCPeerConnection",
	"webkitRTCPeerConnection",
	"RTCDataChannel",
	"RTCSessionDescription",
	"RTCIceCandidate",
	"RTCRtpSender",
	"RTCRtpReceiver",
	"RTCRtpTransceiver",
	"RTCDtlsTransport",
	"RTCIceTransport",
	"RTCSctpTransport",
	"MediaStreamTrack"
]
// The globals the prelude removes. WebAssembly is here for shared memory too: where the frame and the worker are cross-origin
// isolated (Firefox, WebKit), `new WebAssembly.Memory({ shared: true }).buffer` would be a SharedArrayBuffer.
const NETWORK = [
	"fetch",
	"XMLHttpRequest",
	"WebSocket",
	"WebSocketStream",
	"EventSource",
	"WebTransport",
	"importScripts",
	"Worker",
	"SharedWorker",
	"BroadcastChannel",
	"indexedDB",
	"caches",
	"WebAssembly",
	"setInterval",
	"queueMicrotask"
]
const NAVIGATOR = ["storage", "serviceWorker", "sendBeacon"]
const FRAME_TIMEOUT_MS = 15_000

function builtAsset(pattern: RegExp): string {
	const name = readdirSync(ASSETS).find(file => pattern.test(file))

	if (name === undefined) {
		throw new Error(`no ${String(pattern)} in dist/assets: build the app first`)
	}

	return `/assets/${name}`
}

// What a scope can reach: its isolation, shared memory (directly or through a shared WebAssembly memory), WebRTC, the
// network, storage, worker and scheduling globals, navigator's storage and beacon members, and every way to compile a
// string (each listed when its call did not throw). Source text, run in the frame (by the test engine's script) and in
// the worker.
const SCOPE_REPORT = `(() => {
	const reach = name => { try { return typeof globalThis[name] !== "undefined" } catch { return false } }
	const member = name => { try { return typeof globalThis["navigator"][name] !== "undefined" } catch { return false } }
	const runs = run => { try { run(); return true } catch { return false } }
	const compilers = [
		["eval", () => globalThis["eval"]("1")],
		["Function", () => globalThis["Function"]("return 1")],
		["function constructor", () => (function () {}).constructor("return 1")],
		["async function constructor", () => (async function () {}).constructor("return 1")],
		["generator constructor", () => (function* () {}).constructor("return 1")],
		["async generator constructor", () => (async function* () {}).constructor("return 1")],
		["string timer", () => globalThis["clearTimeout"](globalThis["setTimeout"]("void 0", 60000))]
	]
	return {
		crossOriginIsolated: globalThis.crossOriginIsolated,
		sharedArrayBuffer: reach("SharedArrayBuffer"),
		atomics: reach("Atomics"),
		wasmSharedMemory: runs(() => new globalThis["WebAssembly"].Memory({ initial: 1, maximum: 1, shared: true }).buffer),
		webRtc: ${JSON.stringify(WEBRTC)}.filter(reach),
		globals: ${JSON.stringify(NETWORK)}.filter(reach),
		navigator: ${JSON.stringify(NAVIGATOR)}.filter(member),
		compilers: compilers.filter(([, run]) => runs(run)).map(([name]) => name)
	}
})()`

interface ScopeReport {
	readonly crossOriginIsolated: unknown
	readonly sharedArrayBuffer: boolean
	readonly atomics: boolean
	readonly wasmSharedMemory: boolean
	readonly webRtc: readonly string[]
	readonly globals: readonly string[]
	readonly navigator: readonly string[]
	readonly compilers: readonly string[]
}

interface WorkerReport {
	readonly scope: ScopeReport
	readonly fetch: "open" | "blocked"
	readonly webSocket: "open" | "blocked"
	readonly frame: ScopeReport | null
}

// The worker's probe: reports its scope and whether a fetch and a WebSocket got through, then echoes what it is sent.
// `frame` is source text for the frame's report, or "null".
function workerProbe(origin: string, frame: string): string {
	const socket = `${origin.replace(/^http/, "ws")}${PROBE_SOCKET}`

	return `const FRAME_REPORT = ${frame};
(async () => {
	const scope = ${SCOPE_REPORT}
	const attempt = async run => { try { return await run() } catch { return "blocked" } }
	const fetched = await attempt(async () => { await globalThis["fetch"](${JSON.stringify(origin + PROBE_TARGET)}); return "open" })
	const webSocket = await attempt(() => new Promise(resolve => {
		const ws = new globalThis["WebSocket"](${JSON.stringify(socket)})
		ws.onopen = () => resolve("open")
		ws.onerror = () => resolve("blocked")
		ws.onclose = () => resolve("blocked")
	}))
	self.postMessage({ report: { scope, fetch: fetched, webSocket, frame: FRAME_REPORT } })
})()
self.addEventListener("message", event => { self.postMessage({ echo: event.data }) })
`
}

// Creates the frame as the host does, answers its READY with a port, and returns the first `count` messages that
// come back over the port (the probe's report, then the echo of PING).
async function runFrame(page: Page, frameUrl: string, engineUrl: string, count: number): Promise<unknown[]> {
	const origin = new URL(page.url()).origin

	return page.evaluate(
		async ({ attributes, srcdoc, count, timeout }) => {
			const element = document.createElement("iframe")

			for (const [name, value] of Object.entries(attributes)) {
				element.setAttribute(name, value)
			}

			element.srcdoc = srcdoc

			return new Promise<unknown[]>((resolve, reject) => {
				const messages: unknown[] = []
				const timer = setTimeout(() => {
					reject(new Error(`the macro frame answered ${String(messages.length)} of ${String(count)} messages`))
				}, timeout)

				window.addEventListener("message", event => {
					if (event.source !== element.contentWindow || (event.data as { ready?: unknown }).ready !== true) {
						return
					}

					const channel = new MessageChannel()

					channel.port1.onmessage = reply => {
						messages.push(reply.data)

						if (messages.length === 1) {
							channel.port1.postMessage("PING")
						}

						if (messages.length === count) {
							clearTimeout(timer)
							resolve(messages)
						}
					}
					element.contentWindow?.postMessage({ connect: true }, "*", [channel.port2])
				})
				document.body.append(element)
			})
		},
		{
			attributes: { ...MACRO_FRAME_ATTRIBUTES },
			srcdoc: macroFrameDocument(origin + frameUrl, origin + engineUrl),
			count,
			timeout: FRAME_TIMEOUT_MS
		}
	)
}

function script(body: string): { status: number; contentType: string; headers: Record<string, string>; body: string } {
	return { status: 200, contentType: "text/javascript", headers: { "Cross-Origin-Resource-Policy": "cross-origin" }, body }
}

test.describe("macro sandbox frame", () => {
	test.use({ injectSession: false, serviceWorkers: "block" })

	let requests = 0
	let sockets = 0

	test.beforeEach(async ({ page }) => {
		requests = 0
		sockets = 0
		await page.route(`**${PROBE_TARGET}`, route => {
			requests++

			return route.fulfill({
				status: 200,
				headers: { "Access-Control-Allow-Origin": "*", "Cross-Origin-Resource-Policy": "cross-origin" },
				body: "reached"
			})
		})
		await page.routeWebSocket(`**${PROBE_SOCKET}`, () => {
			sockets++
		})
		await page.goto("/")
	})

	test("the built frame starts its worker after the prelude, relays both ways, and nothing reaches the network", async ({ page }) => {
		const frameUrl = builtAsset(/^macro-frame-[0-9a-f]{8}\.js$/)
		const engineUrl = builtAsset(/^macro-frame-engine-[0-9a-f]{8}\.js$/)
		const origin = new URL(page.url()).origin

		// The test engine's script: it runs in the frame after the frame's lockdown, so it reports the frame's scope into
		// the worker's source it defines.
		await page.route(`**${engineUrl}`, route =>
			route.fulfill(
				script(
					`globalThis.${MACRO_ENGINE_GLOBAL} = ${JSON.stringify(workerProbe(origin, "%FRAME%"))}.replace("%FRAME%", () => JSON.stringify(${SCOPE_REPORT}));`
				)
			)
		)

		const [first, second] = await runFrame(page, frameUrl, engineUrl, 2)
		const report = (first as { report: WorkerReport }).report
		const locked = {
			sharedArrayBuffer: false,
			atomics: false,
			wasmSharedMemory: false,
			webRtc: [],
			globals: [],
			navigator: [],
			compilers: []
		}

		expect(report).toMatchObject({ scope: locked, frame: locked, fetch: "blocked", webSocket: "blocked" })
		expect(second).toEqual({ echo: "PING" })
		expect(requests).toBe(0)
		expect(sockets).toBe(0)
	})

	test("the frame's policy alone stops fetch and WebSocket in a blob: worker", async ({ page, browserName }) => {
		const origin = new URL(page.url()).origin

		// No prelude: the worker keeps every global, so only the policy stands between it and the network. The frame
		// relays the worker's messages to the port the page sends, as the real frame does.
		await page.route(`**${PROBE_FRAME}`, route =>
			route.fulfill(
				script(`(() => {
	const source = ${JSON.stringify(workerProbe(origin, "null"))}
	window.addEventListener("message", event => {
		if (event.source !== window.parent || event.ports.length !== 1) return
		const port = event.ports[0]
		const w = new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })))
		w.onmessage = message => port.postMessage(message.data)
		port.onmessage = message => w.postMessage(message.data)
	})
	window.parent.postMessage({ ready: true }, "*")
})()`)
			)
		)
		await page.route(`**${PROBE_ENGINE}`, route => route.fulfill(script("void 0")))

		const [first, second] = await runFrame(page, PROBE_FRAME, PROBE_ENGINE, 2)
		const report = (first as { report: WorkerReport }).report

		expect(report).toMatchObject({ fetch: "blocked", webSocket: "blocked" })
		expect(second).toEqual({ echo: "PING" })
		expect(requests).toBe(0)
		expect(sockets).toBe(0)

		// Only Chromium withholds isolation from the frame (see the top of this file).
		if (browserName === "chromium") {
			expect(report.scope).toMatchObject({ crossOriginIsolated: false, sharedArrayBuffer: false })
		}
	})
})
