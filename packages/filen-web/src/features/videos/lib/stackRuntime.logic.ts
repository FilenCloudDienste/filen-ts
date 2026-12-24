import { progressMatchesFile, type ProgressRegister } from "@filen/shared/videos"

// The whole length of a video in several parts: the sum of its parts once every one is probed, else the total its
// progress was recorded over, else null (one part's own length says nothing of it).
export function stackRuntimeSec({
	durations,
	progress,
	file
}: {
	// One per part; null where not probed.
	durations: readonly (number | null)[]
	progress: ProgressRegister | undefined
	// The first part's file, which the progress was recorded against.
	file: { uuid: string; size: number }
}): number | null {
	let sum = 0
	let complete = true

	for (const duration of durations) {
		if (duration === null || !(duration > 0)) {
			complete = false

			break
		}

		sum += duration
	}

	if (complete && sum > 0) {
		return sum
	}

	// Progress in the last part may have been recorded over that part alone (stackProgress); before it, a duration is
	// always the total.
	return progress?.part !== undefined &&
		progress.part < durations.length - 1 &&
		progress.dur > 0 &&
		progressMatchesFile({ progress, file })
		? progress.dur
		: null
}
