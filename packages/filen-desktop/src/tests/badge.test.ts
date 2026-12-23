import { describe, expect, it, vi } from "vitest"
import { badgeDotBitmap, createBadge } from "../main/badge.ts"

describe("badgeDotBitmap", () => {
	it("is an opaque dot with clear corners", () => {
		const size = 16
		const bitmap = badgeDotBitmap(size)
		const alpha = (x: number, y: number) => bitmap[(y * size + x) * 4 + 3]

		expect(bitmap.length).toBe(size * size * 4)
		expect(alpha(8, 8)).toBe(255)
		expect(alpha(0, 0)).toBe(0)
	})
})

describe("createBadge", () => {
	it("shows a changed count once, and again whenever it is applied", () => {
		const show = vi.fn()
		const badge = createBadge(show, () => undefined)

		badge.set(3)
		badge.set(3)
		expect(show.mock.calls).toEqual([[3]])

		badge.apply()
		expect(show.mock.calls).toEqual([[3], [3]])
	})

	it("is gone after a sign-out, and the next session's count shows even when it is the same", () => {
		const show = vi.fn()
		const badge = createBadge(show, () => undefined)

		badge.set(3)
		badge.clear()
		badge.clear()
		badge.apply()
		badge.set(3)

		expect(show.mock.calls).toEqual([[3], [0], [0], [3]])
	})

	it("never throws out of a clear", () => {
		const warn = vi.fn()
		const badge = createBadge(count => {
			if (count === 0) {
				throw new Error("no window")
			}
		}, warn)

		badge.set(3)
		expect(() => {
			badge.clear()
		}).not.toThrow()
		expect(warn).toHaveBeenCalledOnce()
	})
})
