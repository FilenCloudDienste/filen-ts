// Which snap chips fit in the row above the timeline. Pure.

// CSS px kept free between two chips.
const CHIP_GAP = 4

export interface SnapChipBox {
	// The snapped edge's x on the track.
	at: number
	// The chip's measured width.
	width: number
}

// For each chip, in ascending `at`, whether it shows: one that would cover the last shown one does not. The boxes
// compared are those drawn, centred on the edge and held inside the track. The first chip always shows, also while
// nothing is measured (all zero).
export function shownSnapChips(chips: readonly SnapChipBox[], trackWidth: number): boolean[] {
	let free = Number.NEGATIVE_INFINITY

	return chips.map(chip => {
		const left = Math.max(0, Math.min(chip.at - chip.width / 2, trackWidth - chip.width))

		if (left < free) {
			return false
		}

		free = left + chip.width + CHIP_GAP

		return true
	})
}
