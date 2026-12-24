import { describe, expect, it } from "vitest"
import { placeChangeCard } from "@/features/preview/components/docxReviewCard.logic"

const VIEW = { left: 0, top: 1000, width: 900, height: 700 }
const SIZE = { width: 256, height: 90 }

describe("placeChangeCard", () => {
	it("stands below its line where the view has room", () => {
		expect(placeChangeCard({ x: 100, top: 1200, height: 20 }, SIZE, VIEW)).toEqual({ left: 100, top: 1226 })
	})

	it("stands above a line near the view's bottom", () => {
		// The caret's bottom 40px above the view's, where the editor scrolls it to.
		expect(placeChangeCard({ x: 100, top: 1640, height: 20 }, SIZE, VIEW).top).toBe(1640 - 6 - 90)
	})

	it("takes the side that is in view once the view scrolled to a line outside it", () => {
		expect(placeChangeCard({ x: 100, top: 2500, height: 20 }, SIZE, VIEW).top).toBe(2500 - 6 - 90)
		expect(placeChangeCard({ x: 100, top: 300, height: 20 }, SIZE, VIEW).top).toBe(326)
	})

	it("stays below where neither side has room", () => {
		expect(placeChangeCard({ x: 100, top: 1040, height: 20 }, SIZE, { ...VIEW, height: 120 }).top).toBe(1066)
	})

	it("keeps inside the view's sides, its left one first", () => {
		expect(placeChangeCard({ x: 850, top: 1200, height: 20 }, SIZE, VIEW).left).toBe(900 - 256 - 8)
		expect(placeChangeCard({ x: 250, top: 1200, height: 20 }, SIZE, { ...VIEW, left: 300 }).left).toBe(308)
		expect(placeChangeCard({ x: 100, top: 1200, height: 20 }, SIZE, { ...VIEW, width: 200 }).left).toBe(8)
	})

	it("has a place in a view not laid out", () => {
		expect(placeChangeCard({ x: 100, top: 50, height: 20 }, { width: 0, height: 0 }, { left: 0, top: 0, width: 0, height: 0 })).toEqual(
			{
				left: 8,
				top: 44
			}
		)
	})
})
