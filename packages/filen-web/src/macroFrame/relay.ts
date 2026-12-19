import { MACRO_FRAME_CONNECT } from "@/macroFrame/frame"

// The frame's part of the channel: it takes one MessagePort from its parent, then
// passes messages between that port and the engine's worker verbatim, in both directions, and does nothing else. It
// never reads, keeps or answers a message itself; the page validates everything the worker says.

// The parts of a Worker the relay uses.
export interface RelayWorker {
	postMessage(message: unknown): void
	terminate(): void
	addEventListener(type: "message" | "messageerror" | "error", listener: (event: Event) => void): void
}

// The port the page sent, when `event` is the page's one CONNECT: from the parent window, with exactly one port and
// nothing else in its data. Anything else is not the handshake.
export function connectPort(event: MessageEvent, parent: unknown): MessagePort | null {
	const data: unknown = event.data

	if (
		event.source === null ||
		event.source !== parent ||
		event.ports.length !== 1 ||
		typeof data !== "object" ||
		data === null ||
		Object.keys(data).length !== 1 ||
		(data as { connect?: unknown }).connect !== MACRO_FRAME_CONNECT.connect
	) {
		return null
	}

	return event.ports[0] ?? null
}

// Relays port ⇄ worker until either side fails: a worker error (the prelude refusing to start, an uncaught engine
// error) or a message that cannot be cloned ends both, so the page's watchdog sees silence and removes the frame.
// Returns the stop function; `started` runs once, at the first message or error from the worker (the frame drops the
// worker's blob URL there).
export function startRelay(port: MessagePort, worker: RelayWorker, started: () => void = () => undefined): () => void {
	let live = true
	let first = true
	const markStarted = (): void => {
		if (first) {
			first = false
			started()
		}
	}
	const stop = (): void => {
		if (!live) {
			return
		}

		live = false
		markStarted()
		worker.terminate()
		port.close()
	}

	// A message that cannot be passed on (a clone failure on the re-post) ends both sides like any other failure.
	const forward = (send: () => void): void => {
		if (!live) {
			return
		}

		try {
			send()
		} catch {
			stop()
		}
	}

	port.addEventListener("message", event => {
		forward(() => {
			worker.postMessage(event.data)
		})
	})
	port.addEventListener("messageerror", stop)
	worker.addEventListener("message", event => {
		markStarted()
		forward(() => {
			port.postMessage((event as MessageEvent).data)
		})
	})
	worker.addEventListener("messageerror", stop)
	worker.addEventListener("error", stop)
	port.start()

	return stop
}
