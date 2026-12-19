// Lockdown of the sandbox's JS globals, defense in
// depth under the opaque origin and the frame's `default-src 'none'` policy.
//
// The engine's worker runs lockDownGlobals(self) before the engine evaluates its first line, and the frame script
// runs it on its window with the WebRTC names as well. Every listed name becomes a non-writable, non-configurable
// accessor that throws, on the global object and on each object of its prototype chain that defines it, so neither
// a plain reference nor a lookup through the prototype reaches the original. The ways the language turns a string
// into code are replaced as well: eval, the global Function, the constructors of ordinary, async, generator and async
// generator functions (reached through any function's `constructor`), and a string handler of setTimeout. The CSP
// without 'unsafe-eval' stays the primary bound; this keeps those names from compiling a string even if the
// policy were ever loosened.
//
// This module has no imports, so a bundler can place it ahead of everything else, and it touches only the scope it is
// given: a test passes a stand-in.

// Network, storage, workers and scheduling the worker must never reach.
export const MACRO_WORKER_BLOCKED_GLOBALS: readonly string[] = Object.freeze([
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
	"queueMicrotask",
	"eval"
])

// WebRTC, which connect-src does not govern: removed in the frame, and in the worker as well.
export const MACRO_FRAME_BLOCKED_GLOBALS: readonly string[] = Object.freeze([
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

// Members of navigator removed with the globals (navigator.storage reaches OPFS).
export const MACRO_BLOCKED_NAVIGATOR_MEMBERS: readonly string[] = Object.freeze(["storage", "serviceWorker", "sendBeacon"])

// The prototypes whose `constructor` turns a string into code: Function, AsyncFunction, GeneratorFunction and
// AsyncGeneratorFunction of the realm.
export function realmFunctionPrototypes(): readonly object[] {
	return [
		Object.getPrototypeOf(function () {}) as object,
		Object.getPrototypeOf(async function () {}) as object,
		Object.getPrototypeOf(function* () {}) as object,
		Object.getPrototypeOf(async function* () {}) as object
	]
}

function blocked(name: string): () => never {
	return () => {
		throw new Error(`${name} is not available to macros`)
	}
}

// The global Function's stand-in: it throws when called or constructed, and keeps the original prototype so
// `x instanceof Function` and `Function.prototype` still work for bundled code.
function blockedFunction(original: unknown): unknown {
	const stub = blocked("Function")

	if (typeof original === "function") {
		Object.defineProperty(stub, "prototype", { value: (original as { prototype: unknown }).prototype, writable: false })
	}

	return stub
}

// setTimeout that refuses a string handler (which would be compiled as code) and otherwise calls the original.
function functionOnlyTimer(original: (...args: unknown[]) => unknown, scope: object): (...args: unknown[]) => unknown {
	return (handler: unknown, ...rest: unknown[]): unknown => {
		if (typeof handler !== "function") {
			throw new Error("A timer handler must be a function")
		}

		return original.call(scope, handler, ...rest)
	}
}

// Replaces name with value on scope and on every prototype of scope that defines it, as a property that can neither
// be written nor reconfigured. A name scope does not have is left alone; false when one could not be redefined.
function replaceEverywhere(scope: object, name: string, make: (original: unknown) => unknown): boolean {
	let target: unknown = scope
	let ok = true

	while (target !== null && typeof target === "object") {
		const descriptor = Object.getOwnPropertyDescriptor(target, name)

		if (descriptor !== undefined) {
			try {
				const original: unknown = descriptor.get === undefined ? descriptor.value : descriptor.get.call(scope)

				Object.defineProperty(target, name, { value: make(original), writable: false, enumerable: false, configurable: false })
			} catch {
				ok = false
			}
		}

		target = Object.getPrototypeOf(target)
	}

	return ok
}

// Replaces name on target with a throwing accessor that can neither be written nor reconfigured. A property that
// cannot be redefined (already non-configurable) is reported, so the caller can refuse to start.
function block(target: object, name: string): boolean {
	const stub = blocked(name)

	try {
		Object.defineProperty(target, name, { get: stub, set: stub, enumerable: false, configurable: false })

		return true
	} catch {
		return false
	}
}

// Blocks name on scope and on every prototype of scope that defines it.
function blockEverywhere(scope: object, name: string): boolean {
	let ok = block(scope, name)
	let proto: unknown = Object.getPrototypeOf(scope)

	while (proto !== null && typeof proto === "object") {
		if (Object.prototype.hasOwnProperty.call(proto, name)) {
			ok = block(proto, name) && ok
		}

		proto = Object.getPrototypeOf(proto)
	}

	return ok
}

export interface MacroLockdownOptions {
	// Also block the WebRTC names (the frame's window; the worker blocks them too).
	readonly webRtc?: boolean
	// The function prototypes whose constructor to replace; the realm's by default.
	readonly functionPrototypes?: readonly object[]
}

// Locks scope down. Returns the names that could not be blocked (the caller refuses to load the engine when any
// remain); an empty list means every name is gone.
export function lockDownGlobals(scope: object, options: MacroLockdownOptions = {}): string[] {
	const failed: string[] = []
	const names =
		options.webRtc === false ? MACRO_WORKER_BLOCKED_GLOBALS : [...MACRO_WORKER_BLOCKED_GLOBALS, ...MACRO_FRAME_BLOCKED_GLOBALS]

	for (const name of names) {
		if (!blockEverywhere(scope, name)) {
			failed.push(name)
		}
	}

	const navigator: unknown = Object.getOwnPropertyDescriptor(scope, "navigator")?.value ?? readNavigator(scope)

	if (navigator !== null && typeof navigator === "object") {
		for (const name of MACRO_BLOCKED_NAVIGATOR_MEMBERS) {
			if (!blockEverywhere(navigator, name)) {
				failed.push(`navigator.${name}`)
			}
		}
	}

	if (!replaceEverywhere(scope, "Function", blockedFunction)) {
		failed.push("Function")
	}

	const timer = (original: unknown): unknown =>
		typeof original === "function" ? functionOnlyTimer(original as (...args: unknown[]) => unknown, scope) : blocked("setTimeout")

	if (!replaceEverywhere(scope, "setTimeout", timer)) {
		failed.push("setTimeout")
	}

	for (const proto of options.functionPrototypes ?? realmFunctionPrototypes()) {
		try {
			Object.defineProperty(proto, "constructor", {
				value: blocked("Function"),
				writable: false,
				enumerable: false,
				configurable: false
			})
		} catch {
			failed.push("constructor")
		}
	}

	return failed
}

// navigator through an accessor on the prototype chain (WorkerGlobalScope.prototype.navigator).
function readNavigator(scope: object): unknown {
	let proto: unknown = scope

	while (proto !== null && typeof proto === "object") {
		const descriptor = Object.getOwnPropertyDescriptor(proto, "navigator")

		if (descriptor !== undefined) {
			return descriptor.get === undefined ? descriptor.value : descriptor.get.call(scope)
		}

		proto = Object.getPrototypeOf(proto)
	}

	return undefined
}
