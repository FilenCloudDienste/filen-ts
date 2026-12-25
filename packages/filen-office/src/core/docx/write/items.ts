import type { StoryPart } from "../model/index"

// The first item of `part` starting at or after byte `from` (items are in document order); part.count for none.
export function firstItemAt(part: StoryPart, from: number): number {
	let low = 0
	let high = part.count

	while (low < high) {
		const middle = (low + high) >> 1

		if (part.start(middle) < from) low = middle + 1
		else high = middle
	}

	return low
}
