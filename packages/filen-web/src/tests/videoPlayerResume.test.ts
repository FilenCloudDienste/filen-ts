import { describe, expect, it } from "vitest"
import type { ItemRec } from "@filen/shared/videos"
import { planStart } from "@/features/videos/lib/player/resume.logic"

// Where a video starts whose record was written while it still had several parts. The player passes no length for a
// video in one part.

describe("planStart of a stack's only remaining part", () => {
	const file = { uuid: "cd1-u", size: 1000 }

	function start(pos: number, dur: number, part: number, durations: (number | null)[]) {
		const rec: ItemRec = { p: { t: 1000, d: "dev", pos, dur, lp: 1, u: "cd1-u", sz: 1000, part } }

		return planStart({ request: "resume", rec, file, partDurations: durations })
	}

	it("starts over when the position was in a later part", () => {
		const over = { part: 0, position: 0, resumed: false }

		expect(start(4800, 7500, 1, [3720])).toEqual(over)
		expect(start(4800, 7500, 1, [null])).toEqual(over)
		expect(start(1800, 3780, 1, [null])).toEqual(over)
	})

	it("resumes a position in the first part", () => {
		expect(start(1800, 7500, 0, [null])).toEqual({ part: 0, position: 1800, resumed: true })
	})
})
