import { vi, describe, it, expect } from "vitest"

vi.mock("@filen/sdk-rs", () => ({ setNetworkOnline: vi.fn() }))

import { startSdkNetworkFeed } from "@/lib/sdkNetwork"

function source(initial: boolean | null) {
	let connected = initial
	const listeners = new Set<() => void>()

	return {
		getInterfaceConnected: () => connected,
		subscribeInterface: (listener: () => void) => {
			listeners.add(listener)

			return () => {
				listeners.delete(listener)
			}
		},
		emit(next: boolean | null) {
			connected = next

			for (const listener of listeners) {
				listener()
			}
		},
		listeners
	}
}

describe("startSdkNetworkFeed", () => {
	it("sends nothing while online or unknown (the SDK starts online)", () => {
		const set = vi.fn()
		const src = source(null)

		startSdkNetworkFeed(src, set)
		src.emit(true)
		src.emit(null)

		expect(set).not.toHaveBeenCalled()
	})

	it("sends an initial offline state", () => {
		const set = vi.fn()

		startSdkNetworkFeed(source(false), set)

		expect(set).toHaveBeenCalledExactlyOnceWith(false)
	})

	it("sends transitions only", () => {
		const set = vi.fn()
		const src = source(true)

		startSdkNetworkFeed(src, set)
		src.emit(false)
		src.emit(false)
		src.emit(null)
		src.emit(true)

		expect(set.mock.calls).toEqual([[false], [true]])
	})

	it("unsubscribes", () => {
		const src = source(true)
		const stop = startSdkNetworkFeed(src, vi.fn())

		expect(src.listeners.size).toBe(1)

		stop()

		expect(src.listeners.size).toBe(0)
	})
})
