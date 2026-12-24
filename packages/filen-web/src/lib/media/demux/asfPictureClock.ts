import { avcBidirectional, avcPictureOrderCount, avcSliceHeader, type AvcPocState } from "@filen/shared/videos"
import {
	avcNalUnits,
	avcPicture,
	cloneTimeline,
	freshTimeline,
	type AvcParameters,
	type AvcTimelineState
} from "@/lib/media/demux/avcTimeline"
import type { PictureOrder } from "@/lib/media/demux/asfPresentationTimes"

// Presentation times of H.264 pictures in ASF. An object's time is a whole number of milliseconds: its picture's decode
// time (ffmpeg's writer) or its presentation time, which only pictures shown before one already decoded tell apart. The
// nth decode time is that of the nth picture shown, so a clock counts the pictures: from their group's key picture, or
// from any other once enough of those after it are known to say which came before it.

const TICK = 0.001
// How far whole milliseconds put a time, or the step between two, off the stream's rate.
const ROUNDING = 1.5 * TICK
// Frames a decoder holds at most, so pictures that can still be missing before a shown one.
const MAX_HELD_PICTURES = 16
// Pictures that may be decoded ahead of one shown before them, where the stream does not say.
const USUAL_REORDER = 4
// Fewer steps than this say nothing of the pictures' rate.
const MIN_STEPS = 4
// How far object times go back at least where they start over, or are ahead where they are damaged.
const RESTART_SECONDS = 1
// Objects after a jump ahead of the times that have to be read to tell whether it is one of the stream.
const JUMP_PICTURES = 4
// Objects read past one to find where the times go on from it.
const MAX_AHEAD = 256

export interface PictureStream {
	parameters: AvcParameters
	// Seconds a picture lasts.
	frame: number
	// The object times are presentation times.
	presentation: boolean
	// The picture is shown as decoded: its object's time is both.
	inOrder: boolean
	// The times of the read's objects, as `decodeTimes` or `presentationTimes` gives them, the picture's own at `index`;
	// Infinity after the last of the stream.
	times: readonly number[]
	index: number
}

export interface PictureClock {
	timeline: AvcTimelineState
	last: number | null
	// The time `count` pictures of the stream's rate are counted from: of pictures shown as decoded, the last one's.
	from: number
	count: number
	// Pictures since every one shown before the latest shown was there.
	incomplete: number
	// The latest pictures timed by presentation times, those as `presentationTimes` gives them.
	latest: readonly PictureOrder[]
}

export function freshClock(): PictureClock {
	return { timeline: freshTimeline(), last: null, from: -Infinity, count: 0, incomplete: 0, latest: [] }
}

export function cloneClock(clock: PictureClock): PictureClock {
	return { ...clock, timeline: cloneTimeline(clock.timeline) }
}

export function pictureOrder(
	data: Uint8Array,
	{ sps, pocPresent }: AvcParameters,
	state: AvcPocState,
	{ object, time }: Pick<PictureOrder, "object" | "time">
): PictureOrder | null {
	for (const nal of avcNalUnits(data, null)) {
		const slice = avcSliceHeader(nal, sps, pocPresent)

		if (slice !== null) {
			return { object, time, poc: avcPictureOrderCount(slice, sps, state), idr: slice.idr, between: avcBidirectional(nal) }
		}
	}

	return null
}

// What pictures shown before the one decoded ahead of them say of the object times, one vote each: above 0 for
// presentation times, below 0 for decode times. Null without any: all are shown as decoded. Order counts that go back at
// a picture of another kind start over behind a lost key picture.
export function presentationVotes(orders: readonly PictureOrder[]): number | null {
	return orders.reduce<number | null>((votes, { time, poc, between }, i) => {
		const before = orders[i - 1]

		return before === undefined || !between || poc >= before.poc ? votes : (votes ?? 0) + Math.sign(before.time - time)
	}, null)
}

// The first of the next times after `index` that `goesOn`; -1 for none.
function indexAhead(times: readonly number[], index: number, goesOn: (time: number, index: number) => boolean): number {
	const end = Math.min(times.length, index + 1 + MAX_AHEAD)

	for (let i = index + 1; i < end; i++) {
		if (goesOn(times[i] ?? 0, i)) {
			return i
		}
	}

	return -1
}

// The decode times of a read's objects, `last` the time before them. One far ahead of those around it is damaged: the
// picture takes its share of the stretch up to the time the stream goes on at, or shows after the one before where the
// stream ends with it (`end`: how long the file says it plays, null when it does not, where the read ends it; else
// undefined), past that length. Times that stay ahead are the stream's own. `open`: too few follow a jump
// ahead to tell.
export function decodeTimes(
	times: readonly number[],
	last: number | null,
	frame: number,
	end?: number | null
): { times: number[]; open: boolean } {
	const own: number[] = []
	let open = false
	let from = last ?? -Infinity
	let step = frame

	for (const [i, time] of times.entries()) {
		const ahead = time - from
		let next = -1

		// Where the pictures between put it, or else right behind the picture: times that start over are further back.
		if (ahead > RESTART_SECONDS) {
			const back = from
			const goesOn = (later: number): boolean => later > back && time - later > RESTART_SECONDS

			next = indexAhead(times, i, (later, j) => goesOn(later) && later - back <= (j - i + 1) * frame + RESTART_SECONDS)

			if (next === -1 && goesOn(times[i + 1] ?? time)) {
				next = i + 1
			}
		}

		let given = time

		if (next !== -1) {
			const later = times[next] ?? time

			given = from === -Infinity ? later - (next - i) * frame : from + (later - from) / (next - i + 1)
		} else if (ahead > RESTART_SECONDS + step && ahead !== Infinity) {
			open ||= i >= times.length - JUMP_PICTURES
			given = end !== undefined && i === times.length - 1 && !(end !== null && time <= end + frame) ? from + step : time
		}

		own.push(given)
		step = Math.max(frame, given - from)
		from = given
	}

	return { times: own, open }
}

// The order counts of the pictures missing between `low` and the latest of `group`, which is `complete` or goes on.
// `open`: one of them may still come, for no more pictures than the stream reorders are decoded ahead of one shown before
// them.
function missingPictures(
	group: readonly PictureOrder[],
	low: number,
	{ sps, pocPerFrame }: AvcParameters,
	complete: boolean
): { missing: number[]; open: boolean } {
	const counts = new Set(group.map(order => order.poc))
	const latest = Math.max(...counts)
	const missing: number[] = []

	for (let poc = low; poc < latest && missing.length <= MAX_HELD_PICTURES; poc += pocPerFrame ?? 2) {
		if (counts.has(poc)) {
			continue
		}

		if (!complete && group.filter(order => order.poc > poc).length <= (sps.reorderFrames ?? USUAL_REORDER)) {
			return { missing, open: true }
		}

		missing.push(poc)
	}

	return { missing, open: false }
}

// Whether a picture shown before the latest of `orders`, which follow `clock`, may still come.
export function awaitsEarlier(clock: PictureClock, orders: readonly PictureOrder[], parameters: AvcParameters): boolean {
	const key = orders.findLastIndex(order => order.idr)
	const group = orders.slice(Math.max(0, key))
	const { group: before } = clock.timeline
	const first = Math.min(...group.map(order => order.poc))
	const next = key !== -1 || before === null ? first : before.last + (parameters.pocPerFrame ?? 2)

	return missingPictures(group, Math.min(first, next), parameters, false).open
}

// The clock before the first of `orders`, whose decode times start in the middle of a group; `start` is the order count's
// state there. The pictures of the group decoded before are those shown before all of these, and the ones missing between
// these: the first's time is that of the picture as many places after the earliest. `settled`: those after `orders`
// cannot change that; `ended` says that there are none.
export function joinedClock(
	orders: readonly PictureOrder[],
	parameters: AvcParameters,
	start: AvcPocState,
	ended: boolean
): { clock: PictureClock; settled: boolean } {
	const { sps } = parameters
	const perFrame = parameters.pocPerFrame ?? 2
	const clock = freshClock()
	const [first] = orders

	if (first === undefined || first.idr) {
		return { clock, settled: first !== undefined }
	}

	const next = orders.findIndex(order => order.idr)
	const group = next === -1 ? orders : orders.slice(0, next)
	const complete = ended || next !== -1
	const low = Math.min(...group.map(order => order.poc))
	const latest = group.reduce((most, order) => (order.poc > most.poc ? order : most), first)
	const { missing: held, open } = missingPictures(group, low, parameters, complete)
	// The picture a latest one between others refers to, and those between the two, are still to be placed.
	const settled = complete || (!open && !latest.between && group.length > (sps.reorderFrames ?? USUAL_REORDER))

	if (latest.between) {
		held.push(latest.poc + perFrame)
	}

	// More than a decoder holds are lost pictures.
	const before = held.length > MAX_HELD_PICTURES ? [] : held

	clock.timeline.poc = { ...start }
	clock.timeline.anchor = { time: first.time, poc: low + before.length * perFrame }
	clock.timeline.group = { count: 1 + before.length, first: low - perFrame, last: before.at(-1) ?? low - perFrame }

	return { clock, settled }
}

// Whether pictures are shown in the order they are decoded.
export function showsInOrder({ sps }: AvcParameters): boolean {
	return sps.poc.pocType === 2 || sps.reorderFrames === 0
}

// One object's picture in decode order. `time` is the object's, `key` its key flag.
export function clockPicture(
	stream: PictureStream,
	clock: PictureClock,
	data: Uint8Array,
	time: number,
	key: boolean
): { key: boolean; pts: number; parameterSets: boolean } {
	const { parameters, frame, presentation, inOrder } = stream
	const { timeline } = clock

	if (inOrder) {
		return clockInOrder(stream, clock, data, time, key)
	}

	let given: number | null = time

	if (!presentation) {
		const steady = clock.from + clock.count * frame

		// Rounding alone is taken back; a time that does not go up measures nothing.
		if (!key && Math.abs(time - steady) <= ROUNDING) {
			given = steady
		} else if (!key && clock.last !== null && time <= clock.last) {
			given = null
		} else {
			clock.from = time
			clock.count = 0
		}
	}

	clock.last = time
	clock.count++

	const picture = avcPicture(data, null, parameters, timeline, given, presentation ? false : { tick: TICK }, frame)
	let pts = picture.pts ?? time

	if (presentation) {
		pts = Math.abs(pts - time) <= ROUNDING ? pts : time
	} else {
		const { group } = timeline
		const places = group === null ? 0 : (group.last - group.first) / (parameters.pocPerFrame ?? 2) + 1

		clock.incomplete = places === group?.count ? 0 : clock.incomplete + 1

		// Order counts that skip or start over without a key picture never complete the group again: decode times then
		// correct nothing, and the count starts anew once it is off by more than reordering explains.
		if (clock.incomplete > MAX_HELD_PICTURES && Math.abs(pts - time) > 1 + MAX_HELD_PICTURES * frame) {
			timeline.anchor = null
			timeline.group = null
			clock.incomplete = 0
			pts = time
		}
	}

	return { key: picture.key, pts, parameterSets: picture.parameterSets }
}

// A picture shown as decoded: at its order count's distance from the one before, unless its object's time says otherwise.
// Lost pictures and a rate of its own leave no trace in the clock. One whose time does not pass the picture before comes
// before the next time that does, those between sharing the stretch; a tick after the one before while that time is not
// read yet.
function clockInOrder(
	{ parameters, frame, times, index }: PictureStream,
	clock: PictureClock,
	data: Uint8Array,
	time: number,
	key: boolean
): { key: boolean; pts: number; parameterSets: boolean } {
	const { timeline, last, from } = clock
	const next = time > from ? index : indexAhead(times, index, later => later > from)
	const rises = next === index || (next === -1 && last !== null && time > last && from - time > RESTART_SECONDS)

	Object.assign(timeline, { group: null, pace: null })

	const picture = avcPicture(data, null, parameters, timeline, key && rises ? time : null, { tick: TICK }, frame)
	const { group } = timeline
	let pts = picture.pts ?? time

	if (rises) {
		pts = Math.abs(pts - time) > ROUNDING ? time : pts
	} else {
		const step = next === -1 ? TICK : ((times[next] ?? 0) - from) / (next - index + 1)

		pts = Math.min(pts > from ? pts : from + frame, from + step)
	}

	timeline.latest = pts

	if (group !== null) {
		timeline.anchor = { time: pts, poc: group.last }
	}

	clock.last = time
	clock.from = pts
	clock.count = 1
	clock.incomplete = 0

	return { key: picture.key, pts, parameterSets: picture.parameterSets }
}

// How long a picture lasts by the times of a stream's first objects: `frame` unless no two are that far apart.
export function pictureSpacing(times: readonly number[], frame: number): number {
	const sorted = [...times].sort((a, b) => a - b)
	const steps = sorted.map((time, i) => time - (sorted[i - 1] ?? time)).filter(step => step > 0)
	const middle = [...steps].sort((a, b) => a - b)[steps.length >> 1] ?? 0

	if (steps.length < MIN_STEPS || steps.some(step => Math.abs(step - frame) <= ROUNDING)) {
		return frame
	}

	const usual = steps.filter(step => Math.abs(step - middle) <= ROUNDING)

	return usual.reduce((sum, step) => sum + step, 0) / usual.length
}
