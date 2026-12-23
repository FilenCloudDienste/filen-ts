import {
	annexBNal,
	avcPictureOrderCount,
	avcPpsPocPresent,
	avcSliceHeader,
	freshPocState,
	parseAvcSps,
	type AvcPocState,
	type AvcSps
} from "@filen/shared/videos"

// Presentation times of H.264 pictures that a container stores in decode order without them (AVI), or with decode
// times only (ASF as ffmpeg writes it), or with a PTS on only some (a program stream packing several pictures in one
// PES): a picture's time is its anchor's plus its order-count distance from it, in frames (two counts each). The anchor
// is the last picture whose time is known to be its presentation (`exact`), else the last key picture.

// The NAL units of an H.264 sample, Annex B or length-prefixed (`lengthSize`).
export function* avcNalUnits(data: Uint8Array, lengthSize: number | null): Generator<Uint8Array> {
	if (lengthSize !== null) {
		for (let at = 0; at + lengthSize <= data.length;) {
			let length = 0

			for (let i = 0; i < lengthSize; i++) {
				length = length * 256 + (data[at + i] ?? 0)
			}

			yield data.subarray(at + lengthSize, Math.min(data.length, at + lengthSize + length))
			at += lengthSize + length
		}

		return
	}

	for (let at = 0; at + 3 < data.length;) {
		const nal = annexBNal(data.subarray(at), () => true)

		if (nal === null) {
			return
		}

		yield nal

		at = nal.byteOffset - data.byteOffset + nal.length
	}
}

export interface AvcParameters {
	sps: AvcSps
	pocPresent: boolean
	// Order counts a frame takes: two (absent), or one as Apple's encoders count, which an odd one gives away.
	pocPerFrame?: 1
}

// The parameter sets in a sample, when it carries an SPS.
export function avcParameters(data: Uint8Array, lengthSize: number | null): AvcParameters | null {
	let sps: AvcSps | null = null
	let pocPresent = false

	for (const nal of avcNalUnits(data, lengthSize)) {
		const type = (nal[0] ?? 0) & 0x1f

		if (type === 7) {
			sps ??= parseAvcSps(nal)
		} else if (type === 8) {
			pocPresent = avcPpsPocPresent(nal) ?? pocPresent
		}
	}

	return sps === null ? null : { sps, pocPresent }
}

interface PictureGroup {
	count: number
	first: number
	last: number
}

export interface AvcTimelineState {
	poc: AvcPocState
	anchor: { time: number; poc: number } | null
	// The latest presentation time given so far: an IDR without a time of its own shows after it.
	latest: number | null
	// The pictures since the last IDR: how many, and their lowest and highest order counts.
	group: PictureGroup | null
	// Seconds a frame since the last IDR takes where decode times show pictures coming faster than the stream's rate; null
	// at that rate.
	pace: number | null
}

export function freshTimeline(): AvcTimelineState {
	return { poc: freshPocState(), anchor: null, latest: null, group: null, pace: null }
}

export function cloneTimeline(state: AvcTimelineState): AvcTimelineState {
	return { poc: { ...state.poc }, anchor: state.anchor, latest: state.latest, group: state.group, pace: state.pace }
}

// The order count after a group's highest; null while a picture shown before that one is still to come.
function nextShown({ count, first, last }: PictureGroup, perFrame: number): number | null {
	return (last - first) / perFrame + 1 === count ? last + perFrame : null
}

// One picture in decode order: whether decoding can start at it (an IDR), its presentation time, and whether it carries
// an SPS before its first slice. `time` is the container's time for it (null for none); `exact` says that time is its
// presentation time. `tick` instead of it says that the times are decode times in units of so many seconds, the nth of a
// group the nth picture shown (`pocPerFrame` is then told from the pictures). In-band parameter sets update `parameters`,
// and so does that.
export function avcPicture(
	data: Uint8Array,
	lengthSize: number | null,
	parameters: AvcParameters,
	state: AvcTimelineState,
	time: number | null,
	exact: boolean | { tick: number },
	frame: number
): { key: boolean; pts: number | null; parameterSets: boolean } {
	let parameterSets = false

	for (const nal of avcNalUnits(data, lengthSize)) {
		const type = (nal[0] ?? 0) & 0x1f

		if (type === 7) {
			parameters.sps = parseAvcSps(nal) ?? parameters.sps
			parameterSets = true
		} else if (type === 8) {
			parameters.pocPresent = avcPpsPocPresent(nal) ?? parameters.pocPresent
		} else if (type === 1 || type === 5) {
			const key = type === 5
			const slice = avcSliceHeader(nal, parameters.sps, parameters.pocPresent)

			if (slice === null) {
				return { key, pts: time, parameterSets }
			}

			const { sps } = parameters
			const decode = typeof exact === "boolean" ? null : exact
			const poc = avcPictureOrderCount(slice, sps, state.poc)

			if (decode !== null && sps.poc.frameMbsOnly && slice.pocLsb % 2 === 1) {
				parameters.pocPerFrame = 1
			}

			const perFrame = parameters.pocPerFrame ?? 2
			const shown = decode === null ? exact === true : sps.poc.pocType === 2 || sps.reorderFrames === 0
			const group = slice.idr ? null : state.group
			const next = group === null ? null : nextShown(group, perFrame)

			if (slice.idr) {
				state.pace = null
			}

			if (time !== null && (shown || key || state.anchor === null)) {
				state.anchor = { time, poc }
			} else if (decode !== null && time !== null && state.anchor !== null && next !== null) {
				// This time is that of the picture shown next. One tick off is rounding, or the empty slot an encoder's delay
				// leaves.
				const frames = (next - state.anchor.poc) / perFrame
				const early = state.anchor.time + frames * (state.pace ?? frame) - time

				if (frames > 0 && Math.abs(early) > 1.5 * decode.tick) {
					const pace = (time - state.anchor.time) / frames

					// The pictures ahead of this anchor go no further apart than those behind it, or they end up past the next ones.
					state.pace = pace < frame ? Math.max(pace, decode.tick) : null
				}

				if (poc === next || Math.abs(early) > 1.5 * decode.tick) {
					state.anchor = { time, poc: next }
				}
			} else if (slice.idr && state.latest !== null) {
				// The order count starts over at an IDR: without a time of its own it shows after every picture before it.
				state.anchor = { time: state.latest + frame, poc }
			}

			state.group =
				group === null
					? { count: 1, first: poc, last: poc }
					: { count: group.count + 1, first: Math.min(group.first, poc), last: Math.max(group.last, poc) }

			const pts = state.anchor === null ? time : state.anchor.time + ((poc - state.anchor.poc) / perFrame) * (state.pace ?? frame)

			if (pts !== null) {
				state.latest = Math.max(state.latest ?? pts, pts)
			}

			return { key, pts, parameterSets }
		}
	}

	return { key: false, pts: time, parameterSets }
}

// A key picture with the stream's parameter sets in front, for a stream that keeps them out of band (in its format
// header) while its pictures are Annex B: a remux finds them in the picture, as it does in a transport stream.
export function withParameterSets(parameterSets: Uint8Array, picture: Uint8Array): Uint8Array {
	const out = new Uint8Array(parameterSets.length + picture.length)

	out.set(parameterSets)
	out.set(picture, parameterSets.length)

	return out
}
