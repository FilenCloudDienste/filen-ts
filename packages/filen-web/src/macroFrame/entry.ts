import { lockDownGlobals } from "virtual:macro-lockdown"
import { MACRO_ENGINE_ATTRIBUTE, MACRO_ENGINE_GLOBAL, MACRO_FRAME_READY } from "@/macroFrame/frame"
import { connectPort, startRelay } from "@/macroFrame/relay"
import { removeSharedMemory } from "@/macroFrame/sharedMemory"

// The macro sandbox frame's script, a classic script of its own built by
// vite/macro-frame-plugin.ts. It runs in the sandboxed, opaque-origin frame of frame.ts and:
//
// 1. keeps the few constructors it needs, then removes the network, storage, worker and WebRTC globals, shared memory
//    and every way to compile a string from the frame's window, and freezes the intrinsics it goes on using;
// 2. loads the engine's script, which defines the worker's source as a string;
// 3. tells its parent it is ready, takes the one MessagePort the parent answers with, and starts the engine's worker
//    from the prelude and that source as one blob: script;
// 4. relays port ⇄ worker verbatim (relay.ts).
//
// Nothing here reads a macro or a document; the worker does all of it. A failure at any step leaves the frame silent,
// and the page removes it.

// The worker's prelude (prelude.ts, built on its own), set by the plugin.
declare const __MACRO_PRELUDE__: string

// Kept before the lockdown takes them off the window.
const WorkerConstructor = Worker
const BlobConstructor = Blob
const createObjectUrl = URL.createObjectURL.bind(URL)
const revokeObjectUrl = URL.revokeObjectURL.bind(URL)
const engineUrl = document.currentScript?.getAttribute(MACRO_ENGINE_ATTRIBUTE) ?? null
const parent = window.parent

const failed = [...lockDownGlobals(window, { webRtc: true }), ...removeSharedMemory(window)]

// What the relay touches from here on cannot be changed by anything that runs later in this realm.
for (const intrinsic of [
	Object,
	Object.prototype,
	Array.prototype,
	Function.prototype,
	Promise.prototype,
	EventTarget.prototype,
	MessagePort.prototype,
	MessageEvent.prototype,
	WorkerConstructor.prototype,
	BlobConstructor.prototype
]) {
	Object.freeze(intrinsic)
}

function takeEngineSource(): string | null {
	const scope = globalThis as unknown as Record<string, unknown>
	const source = scope[MACRO_ENGINE_GLOBAL]

	Reflect.deleteProperty(scope, MACRO_ENGINE_GLOBAL)

	return typeof source === "string" ? source : null
}

function start(port: MessagePort, engineSource: string): void {
	const url = createObjectUrl(new BlobConstructor([__MACRO_PRELUDE__, "\n;", engineSource], { type: "text/javascript" }))
	let worker: Worker

	try {
		worker = new WorkerConstructor(url)
	} catch {
		revokeObjectUrl(url)
		port.close()

		return
	}

	startRelay(port, worker, () => {
		revokeObjectUrl(url)
	})
}

function connect(engineSource: string): void {
	const onMessage = (event: MessageEvent): void => {
		const port = connectPort(event, parent)

		if (port === null) {
			return
		}

		window.removeEventListener("message", onMessage)
		start(port, engineSource)
	}

	window.addEventListener("message", onMessage)
	parent.postMessage(MACRO_FRAME_READY, "*")
}

if (failed.length === 0 && engineUrl !== null) {
	const script = document.createElement("script")

	script.addEventListener("load", () => {
		const engineSource = takeEngineSource()

		script.remove()

		if (engineSource !== null) {
			connect(engineSource)
		}
	})
	script.src = engineUrl
	document.head.append(script)
}
