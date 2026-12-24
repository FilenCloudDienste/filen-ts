import { describe, expect, it } from "vitest"
import {
	fitBox,
	normalizeStrokes,
	PDF_SIGNATURE_MAX_POINTS,
	PDF_SIGNATURE_UNITS,
	signatureAspect,
	smoothStroke,
	strokesInBox
} from "../../core/pdfedit/visualSignature"

describe("visual signature strokes", () => {
	it("smooths a stroke and keeps its end points", () => {
		const smoothed = smoothStroke([0, 0, 10, 10, 20, 0])

		expect(smoothed.slice(0, 2)).toEqual([0, 0])
		expect(smoothed.slice(-2)).toEqual([20, 0])
		expect(smoothed.length).toBeGreaterThan(6)
		expect(Math.max(...smoothed.filter((_, index) => index % 2 === 1))).toBeLessThan(10)
		expect(smoothStroke([1, 2, 3, 4])).toEqual([1, 2, 3, 4])
	})

	it("normalises to integer units cropped to the ink", () => {
		const normalized = normalizeStrokes([
			[100, 100, 300, 150],
			[200, 200]
		])

		expect(normalized).not.toBeNull()
		expect(normalized?.width).toBe(PDF_SIGNATURE_UNITS)
		expect(normalized?.height).toBeLessThan(PDF_SIGNATURE_UNITS)
		expect(normalized?.strokes.flat().every(value => Number.isInteger(value) && value >= 0)).toBe(true)
		expect(normalized?.strokes.length).toBe(2)
		expect(normalizeStrokes([[], [Number.NaN, 1]])).toBeNull()
	})

	it("thins very long strokes and merges repeated points", () => {
		// Counts where every step-th point does and does not end on the last one.
		for (const count of [PDF_SIGNATURE_MAX_POINTS + 1, 3999, 4000, 4001, 5999, 6000]) {
			// From edge to edge, already in the normalised units, so no two points merge.
			const point = (index: number) => [(index % 2) * PDF_SIGNATURE_UNITS, index % 1000]
			const long = Array.from({ length: count }, (_, index) => point(index)).flat()
			const thinned = normalizeStrokes([long], 0)?.strokes[0] ?? []

			expect(thinned.length / 2).toBeLessThanOrEqual(PDF_SIGNATURE_MAX_POINTS)
			expect(thinned.length / 2).toBeGreaterThan(PDF_SIGNATURE_MAX_POINTS / 2)
			expect(thinned.slice(0, 2)).toEqual(point(0))
			expect(thinned.slice(-2)).toEqual(point(count - 1))
		}

		expect(normalizeStrokes([[0, 0, 0, 0, 0, 0, 10, 10]])?.strokes[0]?.length).toBe(4)
	})

	it("fits into a box keeping the aspect, centred", () => {
		expect(fitBox(2, [0, 0, 100, 100])).toEqual([0, 25, 100, 75])
		expect(fitBox(0.5, [0, 0, 100, 100])).toEqual([25, 0, 75, 100])

		const strokes = { kind: "strokes" as const, width: 200, height: 100, strokes: [[0, 0, 200, 100]] }

		expect(signatureAspect(strokes)).toBe(2)
		expect(strokesInBox(strokes, [10, 10, 110, 110])).toEqual([[10, 35, 110, 85]])
	})
})
