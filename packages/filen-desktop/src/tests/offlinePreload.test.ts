import { describe, expect, it, vi } from "vitest"
import { createListenerSet } from "../preload/listenerSet.ts"

describe("listener set in the preload", () => {
	it("the listener set subscribes once and unsubscribes with the last listener", () => {
		const subscribe = vi.fn()
		const listeners = createListenerSet<number>(subscribe)
		const a = vi.fn()
		const b = vi.fn()

		const offA = listeners.add(a)
		const offB = listeners.add(b)

		expect(subscribe.mock.calls).toEqual([[true]])

		listeners.emit(1)
		offA()
		// A second call is a no-op.
		offA()
		listeners.emit(2)

		expect(a.mock.calls).toEqual([[1]])
		expect(b.mock.calls).toEqual([[1], [2]])
		expect(subscribe.mock.calls).toEqual([[true]])

		offB()
		expect(subscribe.mock.calls).toEqual([[true], [false]])

		listeners.emit(3)
		expect(b).toHaveBeenCalledTimes(2)

		listeners.add(a)
		expect(subscribe.mock.calls).toEqual([[true], [false], [true]])
	})

	it("a listener joining a subscribed set asks for a fresh start", () => {
		const subscribe = vi.fn()
		const rejoin = vi.fn()
		const listeners = createListenerSet<number>(subscribe, rejoin)

		listeners.add(vi.fn())
		expect(rejoin).not.toHaveBeenCalled()

		const off = listeners.add(vi.fn())

		expect(rejoin).toHaveBeenCalledOnce()
		expect(subscribe.mock.calls).toEqual([[true]])
		off()
		expect(subscribe.mock.calls).toEqual([[true]])
	})

	it("the same callback added twice is two listeners", () => {
		const subscribe = vi.fn()
		const listeners = createListenerSet<number>(subscribe)
		const a = vi.fn()

		const first = listeners.add(a)
		const second = listeners.add(a)

		listeners.emit(1)
		expect(a).toHaveBeenCalledTimes(2)

		first()
		listeners.emit(2)
		expect(a).toHaveBeenCalledTimes(3)
		expect(subscribe.mock.calls).toEqual([[true]])

		second()
		expect(subscribe.mock.calls).toEqual([[true], [false]])
	})
})
