import { describe, expect, it, vi } from "vitest"
import type { DesktopOpenEvent } from "@filen/shared/desktop"
import { createListenerSet } from "../preload/listenerSet.ts"
import { createOpenInAppListeners } from "../preload/openInApp.ts"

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
		const listeners = createListenerSet<number>(subscribe, { request: rejoin, is: event => event === 0 })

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

	it("every listener sees its snapshot before any change", () => {
		const subscribe = vi.fn()
		const request = vi.fn()
		// 0 is a snapshot, anything else a change.
		const listeners = createListenerSet<number>(subscribe, { request, is: event => event === 0 })
		const first = vi.fn()
		const second = vi.fn()

		listeners.add(first)
		// A change left over from before the subscribe reached main.
		listeners.emit(1)
		listeners.emit(0)
		listeners.emit(2)

		listeners.add(second)
		expect(request).toHaveBeenCalledOnce()
		// A change main sent before it handled the request.
		listeners.emit(3)
		listeners.emit(0)
		listeners.emit(4)

		expect(first.mock.calls).toEqual([[0], [2], [3], [0], [4]])
		expect(second.mock.calls).toEqual([[0], [4]])
	})

	it("onEvents subscribes once and unsubscribes with the last listener; the attention snapshot comes first", () => {
		const subscribe = vi.fn()
		const listeners = createOpenInAppListeners(subscribe)
		const first = vi.fn()
		const second = vi.fn()
		const saved: DesktopOpenEvent = { t: "saved", name: "a.txt" }
		const attention: DesktopOpenEvent = { t: "attention", entries: [] }

		const offFirst = listeners.add(first)

		expect(subscribe.mock.calls).toEqual([[true]])
		// Sent before main answered the subscribe.
		listeners.emit(saved)
		listeners.emit(attention)
		listeners.emit(saved)

		const offSecond = listeners.add(second)

		// A later listener asks main for its own list.
		expect(subscribe.mock.calls).toEqual([[true], [true]])
		listeners.emit(saved)
		listeners.emit(attention)

		expect(first.mock.calls).toEqual([[attention], [saved], [saved], [attention]])
		expect(second.mock.calls).toEqual([[attention]])

		offFirst()
		expect(subscribe.mock.calls).toEqual([[true], [true]])
		offSecond()
		expect(subscribe.mock.calls).toEqual([[true], [true], [false]])
	})
})
