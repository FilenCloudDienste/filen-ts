import { describe, expect, it } from "vitest"
import { shownSnapChips } from "@/features/preview/videoEdit/lib/snapChips.logic"

describe("shownSnapChips", () => {
	it("shows every chip that has room", () => {
		expect(
			shownSnapChips(
				[
					{ at: 200, width: 180 },
					{ at: 500, width: 180 },
					{ at: 800, width: 180 }
				],
				1000
			)
		).toEqual([true, true, true])
	})

	it("hides a chip over the last shown one, and compares the next with that one", () => {
		expect(
			shownSnapChips(
				[
					{ at: 200, width: 180 },
					{ at: 290, width: 180 },
					{ at: 390, width: 180 }
				],
				1000
			)
		).toEqual([true, false, true])
	})

	it("compares each chip's own width", () => {
		const apart = (width: number) =>
			shownSnapChips(
				[
					{ at: 300, width },
					{ at: 500, width }
				],
				1000
			)

		expect(apart(180)).toEqual([true, true])
		expect(apart(217)).toEqual([true, false])
	})

	it("compares the boxes held inside the track, not the marks", () => {
		// The marks are 182 px apart, the boxes 0-180 and 92-272.
		expect(
			shownSnapChips(
				[
					{ at: 0, width: 180 },
					{ at: 182, width: 180 }
				],
				1000
			)
		).toEqual([true, false])
		// At the right end: 728-908 and 820-1000.
		expect(
			shownSnapChips(
				[
					{ at: 818, width: 180 },
					{ at: 1000, width: 180 }
				],
				1000
			)
		).toEqual([true, false])
	})

	it("keeps the first chip when the track or the chips measure nothing", () => {
		expect(shownSnapChips([{ at: 0, width: 0 }], 0)).toEqual([true])
		expect(
			shownSnapChips(
				[
					{ at: 0, width: 0 },
					{ at: 0, width: 0 }
				],
				0
			)
		).toEqual([true, false])
		// A chip wider than the track starts at its left end.
		expect(
			shownSnapChips(
				[
					{ at: 100, width: 300 },
					{ at: 200, width: 300 }
				],
				200
			)
		).toEqual([true, false])
		expect(shownSnapChips([], 1000)).toEqual([])
	})
})
