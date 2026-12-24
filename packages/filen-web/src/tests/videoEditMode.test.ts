// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import type { DriveItem } from "@/features/drive/lib/item"
import { knownUnpreviewable, useVideoEditMode } from "@/features/preview/videoEdit/useVideoEditMode"
import { fakeVideoEditClient } from "@/tests/support/fakeVideoEditClient"

const { logError } = vi.hoisted(() => ({ logError: vi.fn() }))

vi.mock("@/lib/log", async () => {
	const actual = await vi.importActual<typeof import("@/lib/log")>("@/lib/log")

	return { ...actual, log: { ...actual.log, error: logError } }
})

// Entering the video editor: a previewable source opens it, one without a picture this browser shows is refused and
// remembered, a failed read ends the client, an entry overtaken by another (or by leaving) ends its own client, and
// leaving ends the open one.

function item(uuid: string): DriveItem {
	return { type: "file", data: { uuid } } as unknown as DriveItem
}

describe("useVideoEditMode", () => {
	it("opens a previewable source and ends its client on exit", async () => {
		const fake = fakeVideoEditClient()
		const { result } = renderHook(() => useVideoEditMode(() => fake.client))
		let outcome = ""

		await act(async () => {
			outcome = await result.current.enter(item("a"), "slot-a")
		})

		expect(outcome).toBe("ready")
		expect(result.current.state?.info).toBe(fake.info)
		expect(result.current.state?.frozenUuid).toBe("slot-a")
		expect(result.current.entering).toBe(false)

		act(() => {
			result.current.exit()
		})

		expect(result.current.state).toBeNull()
		expect(fake.client.dispose).toHaveBeenCalledTimes(1)
	})

	it("refuses a source with no picture to show and remembers it", async () => {
		const fake = fakeVideoEditClient({ info: { previewable: false } })
		const { result } = renderHook(() => useVideoEditMode(() => fake.client))
		let outcome = ""

		await act(async () => {
			outcome = await result.current.enter(item("b"), "slot-b")
		})

		expect(outcome).toBe("unavailable")
		expect(result.current.state).toBeNull()
		expect(fake.client.dispose).toHaveBeenCalledTimes(1)
		expect(knownUnpreviewable("b")).toBe(true)
		expect(knownUnpreviewable("a")).toBe(false)
	})

	it("ends the client of a failed read", async () => {
		const fake = fakeVideoEditClient()

		fake.client.loadSource.mockRejectedValueOnce(new Error("gone"))

		const { result } = renderHook(() => useVideoEditMode(() => fake.client))
		let outcome = ""

		await act(async () => {
			outcome = await result.current.enter(item("c"), "slot-c")
		})

		expect(outcome).toBe("failed")
		expect(fake.client.dispose).toHaveBeenCalledTimes(1)
	})

	it("ends an entry left before its source was read", async () => {
		const fake = fakeVideoEditClient()
		let release: () => void = () => undefined

		fake.client.loadSource.mockReturnValueOnce(
			new Promise(resolve => {
				release = () => {
					resolve(fake.info)
				}
			})
		)

		const { result } = renderHook(() => useVideoEditMode(() => fake.client))
		let pending: Promise<string> = Promise.resolve("")

		act(() => {
			pending = result.current.enter(item("d"), "slot-d")
		})

		expect(result.current.entering).toBe(true)

		act(() => {
			result.current.exit()
		})

		let outcome = ""

		await act(async () => {
			release()
			outcome = await pending
		})

		expect(outcome).toBe("superseded")
		expect(result.current.state).toBeNull()
		expect(fake.client.dispose).toHaveBeenCalledTimes(1)
	})

	it("ends the open client when the overlay goes", async () => {
		const fake = fakeVideoEditClient()
		const create = vi.fn(() => fake.client)
		const { result, unmount } = renderHook(() => useVideoEditMode(create))

		await act(async () => {
			await result.current.enter(item("e"), "slot-e")
		})

		unmount()

		expect(fake.client.dispose).toHaveBeenCalledTimes(1)
		expect(create).toHaveBeenCalledWith(item("e"))
	})

	// A client whose source read settles only when the test says so.
	function held() {
		const fake = fakeVideoEditClient()
		const read = Promise.withResolvers<typeof fake.info>()

		fake.client.loadSource.mockReturnValueOnce(read.promise)

		return { ...fake, read }
	}

	it("cancels a pending entry at once, without an error for the read it cut off", async () => {
		const fake = held()
		const { result } = renderHook(() => useVideoEditMode(() => fake.client))
		let pending: Promise<string> = Promise.resolve("")

		logError.mockClear()
		act(() => {
			pending = result.current.enter(item("f"), "slot-f")
		})
		act(() => {
			result.current.cancelEntry()
		})

		expect(result.current.entering).toBe(false)
		expect(fake.client.dispose).toHaveBeenCalledTimes(1)

		let outcome = ""

		await act(async () => {
			fake.read.reject(new Error("disposed"))
			outcome = await pending
		})

		expect(outcome).toBe("superseded")
		expect(fake.client.dispose).toHaveBeenCalledTimes(1)
		expect(logError).not.toHaveBeenCalled()
	})

	it("leaves an open editor alone when no entry is pending", async () => {
		const fake = fakeVideoEditClient()
		const { result } = renderHook(() => useVideoEditMode(() => fake.client))

		await act(async () => {
			await result.current.enter(item("g"), "slot-g")
		})
		act(() => {
			result.current.cancelEntry()
		})

		expect(result.current.state?.uuid).toBe("g")
		expect(fake.client.dispose).not.toHaveBeenCalled()
	})

	it("ends an overtaken entry's client before the next one opens, and only once", async () => {
		const first = held()
		const second = held()
		const clients = [first.client, second.client]
		const { result } = renderHook(() =>
			useVideoEditMode(() => {
				const client = clients.shift()

				if (client === undefined) {
					throw new Error("no client left")
				}

				if (client === second.client) {
					expect(first.client.dispose).toHaveBeenCalledTimes(1)
				}

				return client
			})
		)
		let overtaken: Promise<string> = Promise.resolve("")
		let current: Promise<string> = Promise.resolve("")

		act(() => {
			overtaken = result.current.enter(item("h"), "slot-h")
		})
		act(() => {
			current = result.current.enter(item("i"), "slot-i")
		})

		await act(async () => {
			first.read.resolve(first.info)
			await expect(overtaken).resolves.toBe("superseded")
		})

		expect(result.current.entering).toBe(true)

		await act(async () => {
			second.read.resolve(second.info)
			await expect(current).resolves.toBe("ready")
		})

		expect(result.current.state?.uuid).toBe("i")
		expect(first.client.dispose).toHaveBeenCalledTimes(1)
		expect(second.client.dispose).not.toHaveBeenCalled()
	})

	it("ends a pending entry's client when the overlay goes", async () => {
		const fake = held()
		const { result, unmount } = renderHook(() => useVideoEditMode(() => fake.client))
		let pending: Promise<string> = Promise.resolve("")

		act(() => {
			pending = result.current.enter(item("j"), "slot-j")
		})
		unmount()

		expect(fake.client.dispose).toHaveBeenCalledTimes(1)

		fake.read.resolve(fake.info)

		await expect(pending).resolves.toBe("superseded")
		expect(fake.client.dispose).toHaveBeenCalledTimes(1)
	})
})
