import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SocketEvent } from "@filen/sdk-rs"

// The real sdk client imports a Vite `?worker` (unresolvable under node vitest) — mock it to the two
// socket ops the bridge calls.
const { subscribeToSocket, unsubscribeFromSocket, reconnectSocket } = vi.hoisted(() => ({
	subscribeToSocket: vi.fn<(cb: (event: SocketEvent) => void) => Promise<void>>(() => Promise.resolve()),
	unsubscribeFromSocket: vi.fn<() => void>(),
	reconnectSocket: vi.fn<() => Promise<void>>(() => Promise.resolve())
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { subscribeToSocket, unsubscribeFromSocket, reconnectSocket } }))

const { logError, logWarn, logInfo, logDebug } = vi.hoisted(() => ({
	logError: vi.fn(),
	logWarn: vi.fn(),
	logInfo: vi.fn<(scope: string, msg: string, data: Record<string, unknown>) => void>(),
	logDebug: vi.fn<(scope: string, msg: string, data: Record<string, unknown>) => void>()
}))

vi.mock("@/lib/log", () => ({ log: { error: logError, warn: logWarn, info: logInfo, debug: logDebug } }))

import { registerSocketHandler, decryptedOrSkip, socketBridge, wakeSocket } from "@/lib/sdk/socket"
import { currentSocketEpoch, socketLiveSince, subscribeSocketLive } from "@/lib/sdk/socketSession"

// Grab the plain dispatch fn the bridge handed to subscribeToSocket (Comlink.proxy is a no-op marker in
// node, so the value passed IS the dispatch closure — invoking it drives the fan-out).
function dispatchFn(): (event: SocketEvent) => void {
	const call = subscribeToSocket.mock.calls.at(-1)

	if (call === undefined) {
		throw new Error("subscribeToSocket was never called")
	}

	return call[0]
}

function noteEvent(uuid: string): SocketEvent {
	return {
		type: "note",
		inner: { type: "new", note: uuid as never },
		noteMessageId: 0n
	}
}

// Node has no document; the transition and wake lines read only its visibility.
beforeEach(() => {
	vi.stubGlobal("document", { visibilityState: "hidden" })
})

afterEach(async () => {
	await socketBridge.stop()
	vi.clearAllMocks()
})

describe("socket bridge — registry dispatch", () => {
	it("routes an event to the handler registered for its type", async () => {
		const handler = vi.fn()
		const unregister = registerSocketHandler("note", handler)

		await socketBridge.start()
		dispatchFn()(noteEvent("n1"))

		expect(handler).toHaveBeenCalledTimes(1)
		expect(handler).toHaveBeenCalledWith(noteEvent("n1"))

		unregister()
	})

	it("ignores an event whose type has no registered handler (no throw)", async () => {
		const handler = vi.fn()
		const unregister = registerSocketHandler("note", handler)

		await socketBridge.start()

		const driveEvent: SocketEvent = { type: "drive", inner: { type: "trashEmpty" }, driveMessageId: 0n }

		expect(() => {
			dispatchFn()(driveEvent)
		}).not.toThrow()
		expect(handler).not.toHaveBeenCalled()

		unregister()
	})

	it("does not dispatch to a handler after it unregisters", async () => {
		const handler = vi.fn()
		const unregister = registerSocketHandler("note", handler)

		await socketBridge.start()
		unregister()
		dispatchFn()(noteEvent("n1"))

		expect(handler).not.toHaveBeenCalled()
	})

	it("isolates a throwing handler — the fan-out continues and the throw is logged", async () => {
		const throwing = vi.fn(() => {
			throw new Error("boom")
		})
		const ok = vi.fn()
		const u1 = registerSocketHandler("note", throwing)
		const u2 = registerSocketHandler("note", ok)

		await socketBridge.start()
		dispatchFn()(noteEvent("n1"))

		expect(ok).toHaveBeenCalledTimes(1)
		expect(logError).toHaveBeenCalled()

		u1()
		u2()
	})
})

describe("socket bridge — Decrypted guard", () => {
	it("returns the Decrypted arm's value", () => {
		expect(decryptedOrSkip({ Decrypted: "hello" }, "ctx")).toBe("hello")
		expect(logWarn).not.toHaveBeenCalled()
	})

	it("skips (returns undefined) and logs on the Encrypted arm", () => {
		expect(decryptedOrSkip({ Encrypted: "cipher" }, "note titleEdited")).toBeUndefined()
		expect(logWarn).toHaveBeenCalledTimes(1)
	})
})

describe("socket bridge — lifecycle", () => {
	it("subscribes exactly once across repeated start() calls", async () => {
		await socketBridge.start()
		await socketBridge.start()

		expect(subscribeToSocket).toHaveBeenCalledTimes(1)
	})

	it("unsubscribes on stop() and re-subscribes on a later start()", async () => {
		await socketBridge.start()
		await socketBridge.stop()

		expect(unsubscribeFromSocket).toHaveBeenCalledTimes(1)

		await socketBridge.start()

		expect(subscribeToSocket).toHaveBeenCalledTimes(2)
	})

	it("stop() before any start() is a no-op", async () => {
		await socketBridge.stop()

		expect(unsubscribeFromSocket).not.toHaveBeenCalled()
	})
})

describe("socket bridge — restart", () => {
	// A subscribe whose outcome the test decides.
	function deferSubscribe(): { resolve: () => void; reject: (e: unknown) => void } {
		let settle: { resolve: () => void; reject: (e: unknown) => void } | null = null

		subscribeToSocket.mockImplementationOnce(
			() =>
				new Promise<void>((resolve, reject) => {
					settle = { resolve, reject }
				})
		)

		return {
			resolve: () => settle?.resolve(),
			reject: e => settle?.reject(e)
		}
	}

	it("does nothing before start() or after stop()", async () => {
		await socketBridge.restart()

		await socketBridge.start()
		await socketBridge.stop()
		await socketBridge.restart()

		expect(subscribeToSocket).toHaveBeenCalledTimes(1)
		expect(socketBridge.isStarted()).toBe(false)
	})

	it("tells the handlers of a drop before it subscribes, so the authSuccess that follows ends one", async () => {
		const seen: string[] = []
		const unregister = [
			registerSocketHandler("reconnecting", () => seen.push("reconnecting")),
			registerSocketHandler("authSuccess", () => seen.push("authSuccess"))
		]

		await socketBridge.start()
		dispatchFn()({ type: "authSuccess" })
		subscribeToSocket.mockImplementationOnce(() => {
			seen.push("subscribe")

			return Promise.resolve()
		})

		await socketBridge.restart()

		expect(currentSocketEpoch()).toBeNull()

		dispatchFn()({ type: "authSuccess" })

		expect(seen).toEqual(["authSuccess", "reconnecting", "subscribe", "authSuccess"])
		expect(currentSocketEpoch()).not.toBeNull()

		for (const off of unregister) {
			off()
		}
	})

	it("ignores a late event from the subscription it replaced", async () => {
		await socketBridge.start()

		const replaced = dispatchFn()

		await socketBridge.restart()
		dispatchFn()({ type: "authSuccess" })

		const epoch = currentSocketEpoch()

		replaced({ type: "unsubscribed" })

		expect(socketLiveSince(epoch)).toBe(true)
	})

	it("rolls back when the new subscription fails, so a later start() subscribes again", async () => {
		await socketBridge.start()
		subscribeToSocket.mockImplementationOnce(() => Promise.reject(new Error("refused")))

		await socketBridge.restart()

		expect(socketBridge.isStarted()).toBe(false)

		await socketBridge.start()

		expect(subscribeToSocket).toHaveBeenCalledTimes(3)
		expect(socketBridge.isStarted()).toBe(true)
	})

	it("a replaced subscription that fails late does not undo the newer one", async () => {
		const first = deferSubscribe()
		const started = socketBridge.start()

		await socketBridge.restart()
		first.reject(new Error("refused"))
		await started

		expect(socketBridge.isStarted()).toBe(true)

		dispatchFn()({ type: "authSuccess" })

		expect(currentSocketEpoch()).not.toBeNull()
	})

	it("subscribes again after the first subscription failed: the shell still wants the socket", async () => {
		subscribeToSocket.mockImplementationOnce(() => Promise.reject(new Error("refused")))
		await socketBridge.start()

		expect(socketBridge.isStarted()).toBe(false)

		await socketBridge.restart()

		expect(subscribeToSocket).toHaveBeenCalledTimes(2)
		expect(socketBridge.isStarted()).toBe(true)
	})
})

describe("socket bridge — socket session", () => {
	it("opens an epoch on authSuccess before its handlers run, and closes it on a drop or stop", async () => {
		let epochSeenByHandler: number | null = null
		const unregister = registerSocketHandler("authSuccess", () => {
			epochSeenByHandler = currentSocketEpoch()
		})

		await socketBridge.start()

		expect(currentSocketEpoch()).toBeNull()

		dispatchFn()({ type: "authSuccess" })

		const epoch = currentSocketEpoch()

		expect(epoch).not.toBeNull()
		expect(epochSeenByHandler).toBe(epoch)
		expect(socketLiveSince(epoch)).toBe(true)

		dispatchFn()({ type: "reconnecting" })

		expect(socketLiveSince(epoch)).toBe(false)

		dispatchFn()({ type: "authSuccess" })

		// A new session: a read begun under the old one missed what the drop lost.
		expect(socketLiveSince(epoch)).toBe(false)
		expect(socketLiveSince(currentSocketEpoch())).toBe(true)

		await socketBridge.stop()

		expect(currentSocketEpoch()).toBeNull()

		unregister()
	})

	it("notifies live listeners on the first authSuccess and on a drop, not on a re-auth", async () => {
		const listener = vi.fn<(live: boolean) => void>()
		const unsubscribe = subscribeSocketLive(listener)

		await socketBridge.start()

		dispatchFn()({ type: "authSuccess" })
		expect(listener.mock.calls).toEqual([[true]])

		dispatchFn()({ type: "authSuccess" })
		expect(listener.mock.calls).toEqual([[true]])

		dispatchFn()({ type: "reconnecting" })
		expect(listener.mock.calls).toEqual([[true], [false]])

		unsubscribe()
	})
})

describe("socket bridge — transition log", () => {
	it("logs one line per transition with its timing and the tab's visibility", async () => {
		await socketBridge.start()

		dispatchFn()({ type: "authSuccess" })
		dispatchFn()({ type: "reconnecting" })
		dispatchFn()({ type: "authSuccess" })
		dispatchFn()(noteEvent("n1"))

		expect(logInfo.mock.calls.map(([, msg, data]) => [msg, Object.keys(data).sort()])).toEqual([
			["authSuccess", ["firstConnect", "visibility"]],
			["reconnecting", ["liveFor", "visibility"]],
			["authSuccess", ["downFor", "visibility"]]
		])
		expect(logInfo.mock.calls.every(([, , data]) => data["visibility"] === "hidden")).toBe(true)
	})

	it("starts the next sign-in with a first connect", async () => {
		await socketBridge.start()
		dispatchFn()({ type: "authSuccess" })
		await socketBridge.stop()
		logInfo.mockClear()

		await socketBridge.start()
		dispatchFn()({ type: "authSuccess" })

		expect(logInfo).toHaveBeenCalledWith("socket", "authSuccess", { firstConnect: true, visibility: "hidden" })
	})

	it("logs each wake with its reason, and asks the SDK only while signed in and down", async () => {
		wakeSocket("interface")
		expect(reconnectSocket).not.toHaveBeenCalled()

		await socketBridge.start()
		wakeSocket("active")
		expect(reconnectSocket).toHaveBeenCalledTimes(1)

		dispatchFn()({ type: "authSuccess" })
		wakeSocket("reachable")
		expect(reconnectSocket).toHaveBeenCalledTimes(1)

		expect(logDebug.mock.calls).toEqual([
			["socket", "wake", { reason: "interface", asked: false, visibility: "hidden" }],
			["socket", "wake", { reason: "active", asked: true, visibility: "hidden" }],
			["socket", "wake", { reason: "reachable", asked: false, visibility: "hidden" }]
		])
	})
})
