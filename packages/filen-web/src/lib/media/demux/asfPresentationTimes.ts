import type { AvcParameters } from "@/lib/media/demux/avcTimeline"

// The object times of H.264 pictures in ASF that are presentation times: those of a read in the order they are shown go
// up, at whatever rate. One that does not fit between those around it is damaged, and its picture placed by its order count.

// How far whole milliseconds put the step between two times off the stream's rate.
const ROUNDING = 0.0015
// How far times go back at least where they start over.
const RESTART_SECONDS = 1
// Pictures that have to be shown after a time off the stream's rate, or one starting over, to tell whether it is damaged.
const FOLLOWING = 4
// The latest pictures of the reads before that a clock keeps.
const HISTORY = 16
// How many pictures back the one shown before is looked for.
const MAX_BACK = 256
// What a picture at the stream's rate from the one before counts for on top of its 1.
const STEADY = 0.5

// A picture as its slice header tells it, `time` that of its object, `object` in its read. `between`: one of a kind that
// refers to a picture shown after it, which is decoded first.
export interface PictureOrder {
	object: number
	time: number
	poc: number
	idr: boolean
	between: boolean
}

interface Shown {
	time: number
	// Counted in frames, over groups.
	place: number
	// Null for a picture of an earlier read.
	object: number | null
}

function steps(from: Shown, to: Shown, frame: number): number {
	return Math.abs(to.time - from.time - (to.place - from.place) * frame)
}

// The pictures in the order they are shown: a group's by their order counts, which start over at an IDR picture, or
// behind a lost one at a picture of another kind than those shown before one decoded ahead of them. Where that one is
// lost too, at a picture shown before the last but one of that kind, which none after it is.
function shownOrder(earlier: readonly PictureOrder[], orders: readonly PictureOrder[], perFrame: number): Shown[] {
	const shown: Shown[] = []
	let group: Shown[] = []
	let before = Infinity
	// The order counts of the group's last two pictures that are not `between`.
	let ahead = -Infinity
	let behind = -Infinity
	let next = 0
	let latest = -Infinity

	const close = (): void => {
		group.sort((a, b) => a.place - b.place)

		const base = next - (group[0]?.place ?? 0)

		for (const picture of group) {
			// No two share a place, as damaged order counts may.
			latest = Math.max(picture.place + base, latest + ROUNDING)
			picture.place = latest
			shown.push(picture)
		}

		next = group.length === 0 ? next : latest + 1

		group = []
	}

	for (const [i, { object, time, poc, idr, between }] of [...earlier, ...orders].entries()) {
		if (idr || (between ? poc < behind : poc < before)) {
			close()
			ahead = -Infinity
			behind = -Infinity
		}

		if (!between) {
			// The second field of a picture stands for none of its own.
			behind = poc === ahead + 1 ? behind : ahead
			ahead = poc
		}

		group.push({ time, place: poc / perFrame, object: i < earlier.length ? null : object })
		before = poc
	}

	close()

	return shown
}

// Whether times start over at `at`: the next ones are all far before those since `from`.
function startsOver(shown: readonly Shown[], from: number, at: number): boolean {
	const before = shown.slice(Math.max(from, at - HISTORY), at)
	const after = shown.slice(at, at + FOLLOWING)

	return (
		before.length >= FOLLOWING &&
		after.length === FOLLOWING &&
		Math.max(...after.map(({ time }) => time)) < Math.min(...before.map(({ time }) => time)) - RESTART_SECONDS
	)
}

// Which of `shown` to keep so that the times go up: the most, those at the stream's rate before others.
function rising(shown: readonly Shown[], frame: number): Set<Shown> {
	const scores = new Float64Array(shown.length)
	const previous = new Int32Array(shown.length).fill(-1)
	let best = 0

	for (const [i, picture] of shown.entries()) {
		for (let j = i - 1; j >= Math.max(0, i - MAX_BACK); j--) {
			const before = shown[j]

			if (before === undefined || before.time >= picture.time) {
				continue
			}

			const score = (scores[j] ?? 0) + (steps(before, picture, frame) <= ROUNDING ? STEADY : 0)

			if (score > (scores[i] ?? 0)) {
				scores[i] = score
				previous[i] = j
			}
		}

		scores[i] = (scores[i] ?? 0) + 1

		if ((scores[i] ?? 0) > (scores[best] ?? 0)) {
			best = i
		}
	}

	const kept = new Set<Shown>()

	for (let i = best; i !== -1; i = previous[i] ?? -1) {
		const picture = shown[i]

		if (picture !== undefined) {
			kept.add(picture)
		}
	}

	return kept
}

// `shown` with the damaged times replaced, none of which start over. `end`: as in presentationTimes.
function repaired(shown: readonly Shown[], frame: number, end: number | null | undefined): Shown[] {
	const goesUp = shown.every((picture, i) => picture.time > (shown[i - 1]?.time ?? -Infinity))
	const kept = goesUp ? new Set(shown) : rising(shown, frame)
	const [third, second, last] = [shown.at(-3), shown.at(-2), shown.at(-1)]

	// Nothing follows the stream's last picture that would show whether a jump ahead is one of the stream, only its length.
	if (end !== undefined && second !== undefined && last !== undefined) {
		const step = Math.max(frame, third === undefined ? 0 : second.time - third.time)

		if (last.time - second.time > RESTART_SECONDS + step && !(end !== null && last.time <= end + frame)) {
			kept.delete(last)
		}
	}

	if (kept.size === shown.length) {
		return [...shown]
	}

	const out: Shown[] = []
	let before: Shown | undefined
	let after = 0

	for (const [i, picture] of shown.entries()) {
		if (kept.has(picture)) {
			before = picture
			out.push(picture)

			continue
		}

		for (after = Math.max(after, i); after < shown.length && !kept.has(shown[after] ?? picture); after++);

		const next = shown[after]
		let { time } = picture

		if (before !== undefined && next !== undefined) {
			time = before.time + ((next.time - before.time) * (picture.place - before.place)) / (next.place - before.place)
		} else if (before !== undefined) {
			time = before.time + (picture.place - before.place) * frame
		} else if (next !== undefined) {
			time = next.time - (next.place - picture.place) * frame
		}

		out.push({ ...picture, time })
	}

	return out
}

// The times of a read's objects, `orders` their pictures and `earlier` the latest ones before them. `end`: how long the
// file says it plays, null when it does not, where none follow; else undefined. `open`: too few follow one off the stream's rate to tell whether it is damaged.
export function presentationTimes(
	times: readonly number[],
	orders: readonly PictureOrder[],
	earlier: readonly PictureOrder[],
	parameters: AvcParameters,
	frame: number,
	end?: number | null
): { times: number[]; open: boolean } {
	if (parameters.sps.poc.frameMbsOnly && orders.some(({ poc }) => poc % 2 !== 0)) {
		parameters.pocPerFrame = 1
	}

	const shown = shownOrder(earlier, orders, parameters.pocPerFrame ?? 2)
	const given = [...times]
	let from = 0

	for (let at = 1; at <= shown.length; at++) {
		const back = (shown[at - 1]?.time ?? 0) - (shown[at]?.time ?? 0)

		if (at < shown.length && (back <= RESTART_SECONDS || !startsOver(shown, from, at))) {
			continue
		}

		for (const picture of repaired(shown.slice(from, at), frame, at === shown.length ? end : undefined)) {
			if (picture.object !== null) {
				given[picture.object] = picture.time
			}
		}

		from = at
	}

	const open = shown.slice(-FOLLOWING).some((picture, i, last) => {
		const before = last[i - 1] ?? shown.at(-FOLLOWING - 1)

		return before !== undefined && steps(before, picture, frame) > frame / 2
	})

	return { times: given, open }
}

// The latest pictures up to the last of `orders`, `times` those given to their objects.
export function latestPictures(
	earlier: readonly PictureOrder[],
	orders: readonly PictureOrder[],
	times: readonly number[]
): PictureOrder[] {
	return [...earlier, ...orders.slice(-HISTORY).map(order => ({ ...order, time: times[order.object] ?? order.time }))].slice(-HISTORY)
}
