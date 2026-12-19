import { describe, expect, it } from "vitest"
import {
	lockDownGlobals,
	MACRO_BLOCKED_NAVIGATOR_MEMBERS,
	MACRO_FRAME_BLOCKED_GLOBALS,
	MACRO_WORKER_BLOCKED_GLOBALS,
	realmFunctionPrototypes
} from "../../core/macros/lang/globals"

// A stand-in for a worker or frame global scope: network globals on a prototype (as WorkerGlobalScope defines them),
// eval and WebRTC as own properties, navigator with storage on its prototype.
function fakeScope(): { scope: Record<string, unknown>; proto: Record<string, unknown>; navigator: object; prototypes: object[] } {
	const proto: Record<string, unknown> = { fetch: () => "fetched", XMLHttpRequest: class {}, importScripts: () => undefined }
	const scope = Object.create(proto) as Record<string, unknown>
	const navigatorProto = { storage: { getDirectory: () => "opfs" }, userAgent: "test" }
	const navigator = Object.create(navigatorProto) as object

	scope["eval"] = () => "evaluated"
	scope["RTCPeerConnection"] = class {}
	scope["WebSocket"] = class {}
	scope["navigator"] = navigator
	scope["setTimeout"] = () => 1

	const prototypes = [0, 1, 2, 3].map(() => ({ constructor: () => "code" }))

	return { scope, proto, navigator, prototypes }
}

describe("sandbox global lockdown", () => {
	it("lists every network, storage and WebRTC global the sandbox locks down", () => {
		for (const name of [
			"fetch",
			"XMLHttpRequest",
			"WebSocket",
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
			"queueMicrotask",
			"eval"
		]) {
			expect(MACRO_WORKER_BLOCKED_GLOBALS).toContain(name)
		}

		expect(MACRO_FRAME_BLOCKED_GLOBALS).toEqual([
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
		])
		expect(MACRO_BLOCKED_NAVIGATOR_MEMBERS).toContain("storage")
		expect(Object.isFrozen(MACRO_WORKER_BLOCKED_GLOBALS)).toBe(true)
	})

	it("replaces each name, on the scope and its prototypes, with an accessor that throws and cannot be undone", () => {
		const { scope, proto, navigator, prototypes } = fakeScope()

		expect(lockDownGlobals(scope, { functionPrototypes: prototypes })).toEqual([])

		for (const name of ["fetch", "XMLHttpRequest", "importScripts", "eval", "WebSocket", "RTCPeerConnection", "indexedDB"]) {
			expect(() => scope[name]).toThrow(`${name} is not available to macros`)
			expect(() => {
				scope[name] = () => "restored"
			}).toThrow()
			expect(() => Object.defineProperty(scope, name, { value: 1 })).toThrow()
		}

		expect(() => proto["fetch"]).toThrow()
		expect(() => (navigator as Record<string, unknown>)["storage"]).toThrow()
		expect((navigator as Record<string, unknown>)["userAgent"]).toBe("test")
		expect(scope["setTimeout"]).toBeTypeOf("function")

		for (const prototype of prototypes) {
			const constructor = (prototype as { constructor: () => unknown }).constructor

			expect(() => constructor()).toThrow("Function is not available to macros")
			expect(Object.getOwnPropertyDescriptor(prototype, "constructor")?.configurable).toBe(false)
		}
	})

	it("keeps the global Function and string timers from compiling a string, without breaking instanceof", () => {
		const { scope, proto, prototypes } = fakeScope()
		const original = function Original(): void {}
		const timed: unknown[] = []

		proto["Function"] = original
		scope["setTimeout"] = (handler: unknown, delay: unknown): number => timed.push(handler, delay)

		expect(lockDownGlobals(scope, { functionPrototypes: prototypes })).toEqual([])

		const blockedFunction = scope["Function"] as (...args: unknown[]) => unknown

		expect(() => blockedFunction("return 1")).toThrow("Function is not available to macros")
		expect(() => (proto["Function"] as (...args: unknown[]) => unknown)("return 1")).toThrow("Function is not available to macros")
		expect(Object.getOwnPropertyDescriptor(proto, "Function")?.writable).toBe(false)
		expect(new (original as unknown as new () => object)() instanceof (blockedFunction as unknown as new () => object)).toBe(true)

		const setTimer = scope["setTimeout"] as (handler: unknown, delay: number) => unknown
		const handler = (): void => undefined

		expect(() => setTimer("alert(1)", 0)).toThrow("A timer handler must be a function")
		expect(setTimer(handler, 5)).toBe(2)
		expect(timed).toEqual([handler, 5])
		expect(() => {
			scope["setTimeout"] = () => "restored"
		}).toThrow()
	})

	it("reports a name it cannot block, so the engine is not loaded", () => {
		const { scope, prototypes } = fakeScope()

		Object.defineProperty(scope, "caches", { value: {}, configurable: false })
		expect(lockDownGlobals(scope, { functionPrototypes: prototypes })).toEqual(["caches"])
	})

	it("can leave WebRTC to the frame", () => {
		const { scope, prototypes } = fakeScope()

		lockDownGlobals(scope, { functionPrototypes: prototypes, webRtc: false })
		expect(scope["RTCPeerConnection"]).toBeTypeOf("function")
	})

	it("names the realm's four function prototypes without touching them", () => {
		const prototypes = realmFunctionPrototypes()

		expect(new Set(prototypes).size).toBe(4)
		expect(prototypes[0]).toBe(Function.prototype)
	})
})
