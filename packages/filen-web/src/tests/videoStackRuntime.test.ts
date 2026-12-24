import { describe, expect, it } from "vitest"
import type { ItemRec } from "@filen/shared/videos"
import { stackRuntimeSec } from "@/features/videos/lib/stackRuntime.logic"

const file = { uuid: "cd1", size: 100 }

function recorded(patch: Partial<NonNullable<ItemRec["p"]>>): ItemRec["p"] {
	return { t: 1, d: "dev", pos: 1800, dur: 7500, lp: 1, u: "cd1", sz: 100, part: 0, ...patch }
}

describe("stackRuntimeSec", () => {
	it("sums the parts once every one is probed", () => {
		expect(stackRuntimeSec({ durations: [3720, 3780], progress: recorded({ dur: 9000 }), file })).toBe(7500)
	})

	it("takes the recorded total while a part's length is unknown", () => {
		expect(stackRuntimeSec({ durations: [3720, null], progress: recorded({}), file })).toBe(7500)
		expect(stackRuntimeSec({ durations: [3720, 0], progress: recorded({ u: "old" }), file })).toBe(7500)
	})

	it("knows nothing rather than one part's length", () => {
		expect(stackRuntimeSec({ durations: [3720, null], progress: undefined, file })).toBeNull()
		// Reported per part: no length before the last part, that part's own in it.
		expect(stackRuntimeSec({ durations: [3720, null], progress: recorded({ dur: 0 }), file })).toBeNull()
		expect(stackRuntimeSec({ durations: [3720, null], progress: recorded({ part: 1, dur: 3780 }), file })).toBeNull()
		// Of a video that was not a stack, and of another file.
		expect(
			stackRuntimeSec({ durations: [3720, null], progress: { t: 1, d: "dev", pos: 1, dur: 3720, lp: 1, u: "cd1", sz: 100 }, file })
		).toBeNull()
		expect(stackRuntimeSec({ durations: [3720, null], progress: recorded({ u: "old", sz: 5 }), file })).toBeNull()
	})
})
