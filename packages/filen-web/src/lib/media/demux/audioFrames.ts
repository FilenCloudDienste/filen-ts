import type { MediaCodec } from "@filen/shared/videos"
import { frameAt } from "@/workers/remux/audioDuration.logic"
import { MAX_UNIT_BYTES, parseRawFrame, rawUnitLength } from "@/workers/remux/rawAudio.logic"

// Sound a container carries as a byte stream (PES payloads, AVI chunks cut anywhere), cut into the units a decoder
// takes, by the parsers the bare streams and their durations already use.

export type FrameKind = "mpeg-audio" | "dolby" | "dts" | "adts"

export const FRAME_KINDS: Partial<Record<MediaCodec, FrameKind>> = {
	mp1: "mpeg-audio",
	mp2: "mpeg-audio",
	mp3: "mpeg-audio",
	ac3: "dolby",
	eac3: "dolby",
	dts: "dts",
	aac: "adts"
}

export interface AudioFrame {
	bytes: number
	samples: number
	rate: number
}

// What parseRawFrame reads of a header.
export const RAW_HEADER_BYTES = 16
const ADTS_HEADER_BYTES = 7
// The frames that must follow one of a shape the stream has not shown yet; one of the known shape needs a single one.
const NEW_SHAPE_FOLLOWERS = 3

// The audio unit at `at`: an MPEG audio or ADTS frame, or an AC-3/E-AC-3 or DTS access unit with its dependent frames
// and extension substreams. Null where none starts; "more" where one may, but `bytes` ends before it can tell. `atEnd`
// says no more bytes come: the last unit then needs no successor.
export function audioFrame(kind: FrameKind, bytes: Uint8Array, at: number, atEnd: boolean): AudioFrame | "more" | null {
	if (kind === "mpeg-audio" || kind === "adts") {
		const frame = frameAt(kind === "adts" ? "adts" : "mp3", bytes, at)

		return frame === null ? null : { bytes: frame.bytes, samples: frame.samples, rate: frame.rate }
	}

	if (at + RAW_HEADER_BYTES > bytes.length) {
		return atEnd ? null : "more"
	}

	const first = parseRawFrame(bytes, at)

	if (first === null || !first.unitStart || (kind === "dts") !== (first.codec === "dts")) {
		return null
	}

	// A unit's end is confirmed by the next unit's start.
	const length = rawUnitLength(bytes, at, first.codec, atEnd)

	if (length !== null) {
		return { bytes: length, samples: first.samples, rate: first.sampleRate }
	}

	const next = at + first.bytes

	// Dolby frames are back to back: with none after it, this is no frame but a sync word inside other data.
	if (atEnd || (kind === "dolby" && next + RAW_HEADER_BYTES <= bytes.length && parseRawFrame(bytes, next) === null)) {
		return null
	}

	return bytes.length - at < MAX_UNIT_BYTES ? "more" : null
}

// Whether the MPEG audio or ADTS header at `at` is a frame's rather than two bytes any data can hold: frames of its
// shape follow it. Its shape when it is, null when it is not, "more" where `bytes` ends before that shows. `known` is
// the stream's shape, null before its first frame.
export function confirmedShape(
	kind: "mpeg-audio" | "adts",
	bytes: Uint8Array,
	at: number,
	known: number | null,
	atEnd: boolean
): number | "more" | null {
	const stream = kind === "adts" ? "adts" : "mp3"
	const first = frameAt(stream, bytes, at)

	if (first === null) {
		return null
	}

	let next = at + first.bytes

	for (let followers = 0; followers < (first.shape === known ? 1 : NEW_SHAPE_FOLLOWERS); followers++) {
		if (next + ADTS_HEADER_BYTES > bytes.length) {
			return !atEnd ? "more" : followers > 0 || next <= bytes.length ? first.shape : null
		}

		const frame = frameAt(stream, bytes, next)

		if (frame?.shape !== first.shape) {
			return null
		}

		next += frame.bytes
	}

	return first.shape
}
