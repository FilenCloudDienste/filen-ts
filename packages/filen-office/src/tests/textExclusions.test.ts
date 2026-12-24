import { describe, expect, it } from "vitest"
import { ClearSide, Exclusions, Wrap } from "../core/text/index"

function obstacles(...rects: readonly (readonly [number, number, number, number])[]): Exclusions {
	const exclusions = new Exclusions()

	for (const [left, top, right, bottom] of rects) exclusions.add(left, top, right, bottom, Wrap.BOTH)

	return exclusions
}

describe("where a clearing line break continues", () => {
	it("is below an obstacle that starts before the one above it ends, in either order", () => {
		const left = [0, 0, 40, 100] as const
		const right = [160, 50, 200, 200] as const

		expect(obstacles(left, right).clearance(20, ClearSide.ALL, 0, 200)).toBe(200)
		expect(obstacles(right, left).clearance(20, ClearSide.ALL, 0, 200)).toBe(200)
	})

	it("is below every band of a tightly wrapped object", () => {
		const bands = Array.from({ length: 48 }, (_, band) => [40 - (band % 5), 96 + band * 4, 140 + (band % 7), 100 + band * 4] as const)

		expect(obstacles(...bands).clearance(110, ClearSide.ALL, 0, 200)).toBe(288)
	})

	it("keeps to the obstacles on the cleared side", () => {
		const exclusions = obstacles([0, 0, 40, 100], [160, 50, 200, 200], [0, 90, 40, 120])

		expect(exclusions.clearance(20, ClearSide.LEFT, 0, 200)).toBe(120)
		expect(exclusions.clearance(60, ClearSide.RIGHT, 0, 200)).toBe(200)
	})

	it("ignores obstacles beside the column", () => {
		const column = [220, 0, 260, 100] as const

		// One in the first column alone, one that would be reached by clearing the float in the second.
		expect(obstacles([0, 10, 100, 300]).clearance(20, ClearSide.ALL, 200, 400)).toBe(20)
		expect(obstacles(column, [0, 50, 100, 300]).clearance(20, ClearSide.ALL, 200, 400)).toBe(100)
		expect(obstacles(column, [100, 50, 200, 300], [400, 50, 500, 300]).clearance(20, ClearSide.ALL, 200, 400)).toBe(100)
		// A top-and-bottom object spans every column.
		expect(obstacles(column, [-1e7, 50, 1e7, 300]).clearance(20, ClearSide.ALL, 200, 400)).toBe(300)
	})

	it("is not moved by obstacles below it", () => {
		expect(obstacles([0, 0, 40, 100], [160, 150, 200, 200]).clearance(20, ClearSide.ALL, 0, 200)).toBe(100)
		expect(obstacles([0, 0, 40, 100]).clearance(100, ClearSide.ALL, 0, 200)).toBe(100)
	})
})
