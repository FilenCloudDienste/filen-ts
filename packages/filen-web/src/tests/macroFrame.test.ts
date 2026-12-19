// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import {
	MACRO_FRAME_ALLOW,
	MACRO_FRAME_ATTRIBUTES,
	MACRO_FRAME_SANDBOX,
	createMacroFrame,
	macroFrameDocument,
	macroFramePolicy
} from "@/macroFrame/frame"
import { connectPort, startRelay, type RelayWorker } from "@/macroFrame/relay"
import { MACRO_SHARED_MEMORY_GLOBALS, removeSharedMemory } from "@/macroFrame/sharedMemory"

// The macro sandbox frame as the page builds it: sandbox tokens, delegated
// permissions, policy and document; the frame's handshake and relay; the shared-memory removal.

const FRAME = "https://app.example/assets/macro-frame-0123abcd.js"
const ENGINE = "https://app.example/assets/macro-frame-engine-89abcdef.js"

describe("the macro frame element", () => {
	it("is sandboxed with scripts only: no same-origin, popups, top navigation, forms or modals", () => {
		const element = createMacroFrame(FRAME, ENGINE)
		const tokens = (element.getAttribute("sandbox") ?? "").split(/\s+/)

		expect(element.tagName).toBe("IFRAME")
		expect(tokens).toEqual(["allow-scripts"])
		expect(MACRO_FRAME_SANDBOX).toBe("allow-scripts")

		for (const refused of [
			"allow-same-origin",
			"allow-popups",
			"allow-popups-to-escape-sandbox",
			"allow-top-navigation",
			"allow-top-navigation-by-user-activation",
			"allow-top-navigation-to-custom-protocols",
			"allow-forms",
			"allow-modals"
		]) {
			expect(element.getAttribute("sandbox")).not.toContain(refused)
		}
	})

	it("delegates no permission, stays out of focus and the accessibility tree, and is not yet in the document", () => {
		const element = createMacroFrame(FRAME, ENGINE)

		expect(element.getAttribute("allow")).toBe("")
		expect(MACRO_FRAME_ALLOW).toBe("")
		expect(element.getAttribute("aria-hidden")).toBe("true")
		expect(element.tabIndex).toBe(-1)
		expect(element.style.visibility).toBe("hidden")
		expect(element.style.pointerEvents).toBe("none")
		expect(element.isConnected).toBe(false)
		expect(element.srcdoc).toBe(macroFrameDocument(FRAME, ENGINE))
		expect(Object.keys(MACRO_FRAME_ATTRIBUTES).sort()).toEqual(["allow", "aria-hidden", "sandbox", "style", "tabindex"])
	})
})

describe("the macro frame's document", () => {
	it("is its policy and the frame's script naming the engine's, and nothing else", () => {
		expect(macroFramePolicy(FRAME, ENGINE)).toBe(`default-src 'none'; script-src ${FRAME} ${ENGINE}; worker-src blob:`)
		expect(macroFrameDocument(FRAME, ENGINE)).toBe(
			'<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; ' +
				`script-src ${FRAME} ${ENGINE}; worker-src blob:">` +
				`<script src="${FRAME}" data-engine="${ENGINE}"></script></head><body></body></html>`
		)
	})

	it("admits no eval, wasm or network source", () => {
		const policy = macroFramePolicy(FRAME, ENGINE)

		expect(policy).not.toMatch(/unsafe-eval|wasm-unsafe-eval|unsafe-inline|connect-src|\*/)
	})

	it("takes the desktop shell's filen://app assets", () => {
		const frame = "filen://app/assets/macro-frame-0123abcd.js"
		const engine = "filen://app/assets/macro-frame-engine-89abcdef.js"

		expect(macroFramePolicy(frame, engine)).toBe(`default-src 'none'; script-src ${frame} ${engine}; worker-src blob:`)
		expect(createMacroFrame(frame, engine).srcdoc).toBe(macroFrameDocument(frame, engine))
	})

	it("refuses an asset URL that could change the policy or the markup", () => {
		for (const bad of [
			"/assets/macro-frame-0123abcd.js",
			"data:text/javascript,1",
			"blob:https://app.example/x",
			"https://app.example/a.js; connect-src *",
			"https://app.example/a.js connect-src",
			"https://app.example/a.js?x=1",
			"https://app.example/a.js#x",
			'https://app.example/a.js"><script>',
			"https://user:pass@app.example/a.js",
			"https://app.example/a'.js",
			"https://app.example/a,b.js",
			"https://APP.example/a.js",
			"javascript:alert(1)",
			"file:///assets/a.js",
			"ftp://app.example/a.js",
			"FILEN://app/assets/a.js",
			"filen:///assets/a.js",
			"filen://app/assets/a.js?x=1",
			"filen://user@app/assets/a.js",
			"filen://app/assets/a b.js"
		]) {
			expect(() => macroFrameDocument(bad, ENGINE)).toThrow()
			expect(() => macroFrameDocument(FRAME, bad)).toThrow()
		}
	})
})

function message(data: unknown, source: unknown, ports: MessagePort[] = []): MessageEvent {
	return { data, source, ports } as unknown as MessageEvent
}

describe("connectPort", () => {
	const parent = {}
	const { port1 } = new MessageChannel()

	it("takes the one port of the parent's CONNECT", () => {
		expect(connectPort(message({ connect: true }, parent, [port1]), parent)).toBe(port1)
	})

	it("ignores everything else", () => {
		const { port2 } = new MessageChannel()

		expect(connectPort(message({ connect: true }, {}, [port1]), parent)).toBeNull()
		expect(connectPort(message({ connect: true }, null, [port1]), null)).toBeNull()
		expect(connectPort(message({ connect: true }, parent), parent)).toBeNull()
		expect(connectPort(message({ connect: true }, parent, [port1, port2]), parent)).toBeNull()
		expect(connectPort(message({ connect: "true" }, parent, [port1]), parent)).toBeNull()
		expect(connectPort(message({ connect: true, extra: 1 }, parent, [port1]), parent)).toBeNull()
		expect(connectPort(message(null, parent, [port1]), parent)).toBeNull()
		expect(connectPort(message("connect", parent, [port1]), parent)).toBeNull()
	})
})

class FakeWorker implements RelayWorker {
	readonly posted: unknown[] = []
	terminated = 0
	private readonly listeners = new Map<string, ((event: Event) => void)[]>()

	postMessage(data: unknown): void {
		this.posted.push(data)
	}

	terminate(): void {
		this.terminated++
	}

	addEventListener(type: string, listener: (event: Event) => void): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
	}

	emit(type: string, event: Event): void {
		for (const listener of this.listeners.get(type) ?? []) {
			listener(event)
		}
	}
}

class FakePort {
	readonly posted: unknown[] = []
	closed = 0
	started = 0
	private readonly listeners = new Map<string, ((event: MessageEvent) => void)[]>()

	postMessage(data: unknown): void {
		this.posted.push(data)
	}

	close(): void {
		this.closed++
	}

	start(): void {
		this.started++
	}

	addEventListener(type: string, listener: (event: MessageEvent) => void): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
	}

	emit(type: string, data: unknown): void {
		for (const listener of this.listeners.get(type) ?? []) {
			listener({ data } as MessageEvent)
		}
	}
}

describe("startRelay", () => {
	it("passes messages verbatim both ways and marks the worker started once", () => {
		const port = new FakePort()
		const worker = new FakeWorker()
		const started = vi.fn()
		const cells = { rows: new Uint32Array([1]) }

		startRelay(port as unknown as MessagePort, worker, started)

		expect(port.started).toBe(1)

		port.emit("message", cells)
		expect(worker.posted).toEqual([cells])
		expect(worker.posted[0]).toBe(cells)
		expect(started).not.toHaveBeenCalled()

		const reply = { type: "heartbeat", run: 1 }

		worker.emit("message", { data: reply } as MessageEvent)
		worker.emit("message", { data: reply } as MessageEvent)
		expect(port.posted).toEqual([reply, reply])
		expect(started).toHaveBeenCalledTimes(1)
	})

	it("ends both sides on a worker error, and relays nothing after", () => {
		const port = new FakePort()
		const worker = new FakeWorker()
		const started = vi.fn()

		startRelay(port as unknown as MessagePort, worker, started)
		worker.emit("error", new Event("error"))
		worker.emit("error", new Event("error"))

		expect(worker.terminated).toBe(1)
		expect(port.closed).toBe(1)
		expect(started).toHaveBeenCalledTimes(1)

		port.emit("message", "late")
		worker.emit("message", { data: "late" } as MessageEvent)
		expect(worker.posted).toEqual([])
		expect(port.posted).toEqual([])
	})

	it("ends both sides on a message either side cannot read, and through the returned stop", () => {
		for (const end of ["port", "worker", "stop"] as const) {
			const port = new FakePort()
			const worker = new FakeWorker()
			const stop = startRelay(port as unknown as MessagePort, worker)

			if (end === "port") {
				port.emit("messageerror", null)
			} else if (end === "worker") {
				worker.emit("messageerror", new Event("messageerror"))
			} else {
				stop()
			}

			expect(worker.terminated).toBe(1)
			expect(port.closed).toBe(1)
		}
	})
})

describe("startRelay on a message it cannot pass on", () => {
	it("ends both sides when re-posting either way throws", () => {
		for (const side of ["port", "worker"] as const) {
			const port = new FakePort()
			const worker = new FakeWorker()
			const refuse = (): void => {
				throw new DOMException("could not be cloned", "DataCloneError")
			}

			if (side === "port") {
				port.postMessage = refuse
			} else {
				worker.postMessage = refuse
			}

			startRelay(port as unknown as MessagePort, worker)

			expect(() => {
				if (side === "port") {
					worker.emit("message", { data: "x" } as MessageEvent)
				} else {
					port.emit("message", "x")
				}
			}).not.toThrow()
			expect(worker.terminated).toBe(1)
			expect(port.closed).toBe(1)
		}
	})
})

describe("removeSharedMemory", () => {
	it("leaves SharedArrayBuffer and Atomics undefined for good", () => {
		const scope: Record<string, unknown> = { SharedArrayBuffer: () => undefined, Atomics: {} }

		expect(removeSharedMemory(scope)).toEqual([])
		expect(MACRO_SHARED_MEMORY_GLOBALS).toEqual(["SharedArrayBuffer", "Atomics"])

		for (const name of MACRO_SHARED_MEMORY_GLOBALS) {
			expect(scope[name]).toBeUndefined()
			expect(() => {
				scope[name] = 1
			}).toThrow()
			expect(() => Object.defineProperty(scope, name, { value: 1 })).toThrow()
		}
	})

	it("reports a name it cannot replace", () => {
		const scope = {}

		Object.defineProperty(scope, "Atomics", { value: {}, configurable: false })

		expect(removeSharedMemory(scope)).toEqual(["Atomics"])
	})
})
