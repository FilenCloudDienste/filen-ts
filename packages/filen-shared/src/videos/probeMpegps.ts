import { avcConfigCodecString, hevcConfigCodecString, isAvcLevel, parseAvcSps, parseHevcSps } from "./codecString"
import { BLOCK_BYTES, type BlockSource } from "./blockSource"
import {
	AUDIO_HEADERS,
	elementaryAudioTrack,
	elementaryVideoTrack,
	mpegAudioHeader,
	pesStart,
	pesTimestamp,
	ptsSpan,
	ptsSpanSeconds,
	type AudioFormat,
	type ElementaryAudio,
	type StreamPicture
} from "./probeElementary"
import { readBytes, uint16 } from "./probeBytes"
import type { MediaCodec, ParsedContainer } from "./probeTypes"

// MPEG program streams (ISO/IEC 11172-1 and 13818-1: .mpg, .mpeg, .vob): the program stream map's stream types where
// there is one, else each stream's first payload, read from the head; the timing stream's PTS span from the head and
// the tail. PES and elementary headers are probeElementary's.

const HEAD_BYTES = BLOCK_BYTES
const TAIL_BYTES = BLOCK_BYTES
const MAX_STREAMS = 32
const VIDEO_PREFIX_BYTES = 65_536
// Holds the longest audio frame (ADTS: 8191 bytes) and the next one's header.
const AUDIO_WINDOW_BYTES = 16_384
// A stream's first bytes, where a frame header no second one confirms may still name it.
const AUDIO_PREFIX_BYTES = 256

export const MPEG_PS_PACK = 0xba
const PACK = MPEG_PS_PACK
const MAP = 0xbc
export const MPEG_PS_PRIVATE_1 = 0xbd
const PRIVATE_1 = MPEG_PS_PRIVATE_1

// One elementary stream as the head's payloads named it. `key` is its stream id, and for private stream 1 its
// sub-stream id too (0xbd << 8 | sub).
export interface MpegPsStream {
	key: number
	kind: "video" | "audio"
	codec: MediaCodec | null
	codecString: string | null
	fourcc: string
	need: "avc" | "hevc" | "mpeg-video" | ElementaryAudio | null
	ch: number | null
	rate: number | null
	picture: StreamPicture | null
	buffer: Uint8Array | null
	length: number
	// Where the next header search begins in `buffer`.
	searched: number
	// Audio: the first header in the stream's first bytes, unconfirmed, and whether `buffer` still starts there.
	unconfirmed: AudioFormat | null
	atStart: boolean
	// Video: a header waiting for its end in `buffer` (-1 for none), and whether an MPEG-1/2-only start code came first.
	pending: number
	mpegOnly: boolean
}

type Stream = MpegPsStream

interface Walk {
	streams: Map<number, Stream>
	// Program stream map stream types by stream id.
	types: Map<number, number>
	// Each stream's first PTS.
	firstPts: Map<number, number>
}

// The length of the pack header at `at`: MPEG-2 (14 bytes plus stuffing) or MPEG-1 (12).
function packLength(bytes: Uint8Array, at: number): number {
	const marker = bytes[at + 4] ?? 0

	return (marker & 0xc0) === 0x40 ? 14 + ((bytes[at + 13] ?? 0) & 0x07) : 12
}

// An MPEG-1 PES header after its six bytes: stuffing, the STD buffer, then a PTS (and DTS) or the 0x0F marker.
function mpeg1Pes(bytes: Uint8Array, at: number, end: number): { pts: number | null; data: number } | null {
	let position = at + 6

	while (position < end && bytes[position] === 0xff && position < at + 6 + 16) {
		position++
	}

	if (((bytes[position] ?? 0) & 0xc0) === 0x40) {
		position += 2
	}

	const marker = (bytes[position] ?? 0) >> 4

	if (marker === 0x02) {
		return { pts: pesTimestamp(bytes, position), data: position + 5 }
	}

	if (marker === 0x03) {
		return { pts: pesTimestamp(bytes, position), data: position + 10 }
	}

	return bytes[position] === 0x0f ? { pts: null, data: position + 1 } : null
}

// A PES packet's stream key (private stream 1 by its sub-stream id too), PTS and where its data starts.
export function mpegPsStreamKey(bytes: Uint8Array, id: number, data: number): number {
	return id === PRIVATE_1 ? (PRIVATE_1 << 8) | (bytes[data] ?? 0) : id
}

// A PES packet's PTS and where its data starts, MPEG-2 or MPEG-1 syntax.
export function mpegPsPes(bytes: Uint8Array, at: number, end: number): { pts: number | null; data: number } | null {
	if (((bytes[at + 6] ?? 0) & 0xc0) === 0x80) {
		const pes = pesStart(bytes.subarray(at, end))

		return pes === null ? null : { pts: pes.pts, data: at + pes.data }
	}

	return mpeg1Pes(bytes, at, end)
}

function readMap(walk: Walk, bytes: Uint8Array, at: number, end: number): void {
	const infoEnd = at + 10 + (uint16(bytes, at + 8) & 0x3ff)
	const mapEnd = Math.min(end - 4, infoEnd + 2 + uint16(bytes, infoEnd))

	for (let entry = infoEnd + 2; entry + 4 <= mapEnd; entry += 4 + uint16(bytes, entry + 2)) {
		walk.types.set(bytes[entry + 1] ?? 0, bytes[entry] ?? 0)
	}
}

function newStream(key: number, kind: Stream["kind"], codec: MediaCodec | null, need: Stream["need"], fourcc = ""): Stream {
	return {
		key,
		kind,
		codec,
		codecString: null,
		fourcc,
		need,
		ch: null,
		rate: null,
		picture: null,
		buffer: null,
		length: 0,
		searched: 0,
		unconfirmed: null,
		atStart: true,
		pending: -1,
		mpegOnly: false
	}
}

// What a stream id (and, in private stream 1, its sub-stream id) carries; null for navigation, subpictures and
// anything this does not read.
function classify(walk: Walk, id: number, sub: number): Stream | null {
	const type = walk.types.get(id)

	if (id >= 0xe0 && id <= 0xef) {
		switch (type) {
			case 0x1b:
				return newStream(id, "video", "h264", "avc", "avc1")
			case 0x24:
				return newStream(id, "video", "hevc", "hevc", "hvc1")
			case 0x10:
				return newStream(id, "video", "mpeg4", null, "mp4v")
			default:
				return newStream(id, "video", null, "mpeg-video")
		}
	}

	if (id >= 0xc0 && id <= 0xdf) {
		return type === 0x0f ? newStream(id, "audio", "aac", "adts") : newStream(id, "audio", null, "mpeg-audio")
	}

	if (id !== PRIVATE_1) {
		return null
	}

	const key = (PRIVATE_1 << 8) | sub

	if (sub >= 0x80 && sub <= 0x87) {
		return { ...newStream(key, "audio", "ac3", "dolby"), codecString: "ac-3" }
	}

	if (sub >= 0x88 && sub <= 0x8f) {
		return { ...newStream(key, "audio", "dts", "dts"), codecString: "dtsc" }
	}

	return sub >= 0xa0 && sub <= 0xa7 ? newStream(key, "audio", "pcm", null) : null
}

// H.264 profile_idc values (Annex A and the SVC/MVC annexes); anything else in a map-less stream is not an SPS.
const AVC_PROFILES = new Set([44, 66, 77, 83, 86, 88, 100, 110, 118, 122, 128, 134, 135, 138, 139, 244])
// A sequence header with both quantiser matrices, and the start code that follows it.
const SEQUENCE_HEADER_SPAN = 12 + 128 + 4

// The first 00 00 01 at or after `from` with its code byte within `data`; -1 without one.
function startCodeAt(data: Uint8Array, from: number): number {
	for (let at = from; at + 3 < data.length; at++) {
		if (data[at] === 0 && data[at + 1] === 0 && data[at + 2] === 1) {
			return at
		}
	}

	return -1
}

// Where the NAL unit ends: the next 00 00 00 or 00 00 01 at or after `from` (emulation prevention keeps both out of a
// NAL unit); -1 when `data` holds none.
function nalEndAt(data: Uint8Array, from: number): number {
	for (let at = from; at + 2 < data.length; at++) {
		if (data[at] === 0 && data[at + 1] === 0 && (data[at + 2] ?? 2) <= 1) {
			return at
		}
	}

	return -1
}

function isSpsCandidate(stream: Stream, code: number): boolean {
	switch (stream.need) {
		case "avc":
			return (code & 0x1f) === 7
		case "hevc":
			return ((code >> 1) & 0x3f) === 33
		case "mpeg-video":
			// MPEG-1/2 slice start codes share the low bits; an SPS has a clear forbidden bit and a non-zero nal_ref_idc,
			// and never follows a picture start code or a 0xB0+ code in the same stream.
			return (code & 0x1f) === 7 && (code & 0x80) === 0 && (code & 0x60) !== 0 && !stream.mpegOnly
		default:
			return false
	}
}

function resolveVideo(stream: Stream): void {
	stream.need = null
	stream.pending = -1
}

// frame_rate_code (ISO/IEC 13818-2 Table 6-4, the same for MPEG-1): frames per second as a ratio, by code 1-8.
const SEQUENCE_FRAME_RATES: readonly (readonly [number, number])[] = [
	[24000, 1001],
	[24, 1],
	[25, 1],
	[30000, 1001],
	[30, 1],
	[50, 1],
	[60000, 1001],
	[60, 1]
]

// A frame's duration by its sequence header's frame rate code; null for a forbidden or reserved code.
function sequenceFrameSeconds(code: number): number | null {
	const rate = SEQUENCE_FRAME_RATES[code - 1]

	return rate === undefined ? null : rate[1] / rate[0]
}

// The sequence header at `stream.pending`: MPEG-2 when the next start code is a sequence extension (B5). Waits for that
// start code unless `final` or a full header's span is already buffered. False while waiting.
function finishSequenceHeader(stream: Stream, data: Uint8Array, final: boolean): boolean {
	const at = stream.pending

	// Start code, 12-bit width and height, aspect and rate: without all 8 bytes the size would read as 0. Only a final
	// head gets here short; skip the header and leave the stream undecided so the record stays partial.
	if (at + 8 > data.length) {
		if (!final) {
			stream.searched = Math.max(stream.searched, data.length - 3)

			return false
		}

		stream.pending = -1
		stream.searched = data.length

		return true
	}

	const next = startCodeAt(data, Math.max(stream.searched, at + 4))

	if (next < 0 && !final && data.length - at < SEQUENCE_HEADER_SPAN) {
		stream.searched = Math.max(stream.searched, data.length - 3)

		return false
	}

	const mpeg2 = next >= 0 && data[next + 3] === 0xb5

	stream.codec = mpeg2 ? "mpeg2" : "mpeg1"
	stream.fourcc = mpeg2 ? "mp2v" : "mp1v"
	stream.picture = {
		width: (uint16(data, at + 4) >> 4) & 0xfff,
		height: uint16(data, at + 5) & 0xfff,
		bitDepth: 8,
		par: 1,
		transfer: null,
		frameSeconds: sequenceFrameSeconds((data[at + 7] ?? 0) & 0x0f)
	}
	resolveVideo(stream)

	return true
}

// The SPS candidate at `stream.pending`, once its NAL unit ends (or `final`). A map-typed stream takes it as found; a
// map-less one only when it parses as a plausible SPS, and otherwise scans on past it. False while waiting.
function finishSps(stream: Stream, data: Uint8Array, final: boolean): boolean {
	const at = stream.pending
	const found = nalEndAt(data, Math.max(stream.searched, at + 4))

	if (found < 0 && !final) {
		stream.searched = Math.max(stream.searched, data.length - 2)

		return false
	}

	const end = found < 0 ? data.length : found
	const nal = data.subarray(at + 3, end)

	if (stream.need === "hevc") {
		const sps = parseHevcSps(nal)

		stream.picture = sps
		stream.codecString = sps === null ? null : hevcConfigCodecString("hvc1", sps)
		resolveVideo(stream)

		return true
	}

	const sps = parseAvcSps(nal)

	if (
		stream.need === "mpeg-video" &&
		(sps === null ||
			!AVC_PROFILES.has(sps.profile) ||
			(sps.compatibility & 0x03) !== 0 ||
			!isAvcLevel(sps.level) ||
			sps.width === 0 ||
			sps.height === 0)
	) {
		stream.pending = -1
		stream.searched = found < 0 ? Math.max(at + 3, data.length - 3) : found

		return true
	}

	stream.codec = "h264"
	stream.fourcc = "avc1"
	stream.picture = sps
	stream.codecString = sps === null ? null : avcConfigCodecString("avc1", sps)
	resolveVideo(stream)

	return true
}

// MPEG-1/2 video by its sequence header (00 00 01 B3), MPEG-2 when a sequence extension (B5) follows; H.264 or HEVC
// where an SPS appears instead, for a stream no map types. Resumes where the last call stopped; `final` decides a
// header whose end is not buffered.
function inspectVideo(stream: Stream, final: boolean): void {
	const { buffer } = stream

	if (buffer === null) {
		return
	}

	const data = buffer.subarray(0, stream.length)

	while (stream.need !== null) {
		if (stream.pending >= 0) {
			const done = data[stream.pending + 3] === 0xb3 ? finishSequenceHeader(stream, data, final) : finishSps(stream, data, final)

			if (!done) {
				return
			}

			continue
		}

		const at = startCodeAt(data, stream.searched)

		if (at < 0) {
			stream.searched = Math.max(stream.searched, data.length - 3)

			return
		}

		const code = data[at + 3] ?? 0

		stream.searched = at + 3

		if (stream.need === "mpeg-video" && code === 0xb3) {
			stream.pending = at
		} else if (stream.need === "mpeg-video" && (code === 0 || code >= 0xb0)) {
			stream.mpegOnly = true
		} else if (isSpsCandidate(stream, code)) {
			stream.pending = at
		}
	}
}

// The frame at `at` of a kind whose header is too short to trust alone: its length, null where the header does not
// state it, and the bits every frame of the stream repeats. Null for the kinds a sync word names well enough.
function audioFrame(need: ElementaryAudio, data: Uint8Array, at: number): { bytes: number | null; shape: number } | null {
	if (need === "mpeg-audio") {
		const header = mpegAudioHeader(data, at)

		return header === null ? null : { bytes: header.frameBytes, shape: header.shape }
	}

	if (need === "adts") {
		const b3 = data[at + 3] ?? 0

		return {
			bytes: ((b3 & 0x03) << 11) | ((data[at + 4] ?? 0) << 3) | ((data[at + 5] ?? 0) >> 5),
			// Version and protection, then profile, sample rate and channels.
			shape: ((data[at + 1] ?? 0) << 16) | (((data[at + 2] ?? 0) & 0xfd) << 8) | (b3 & 0xc0)
		}
	}

	return null
}

function nameAudio(stream: Stream, format: AudioFormat): void {
	stream.ch = format.ch
	stream.rate = format.rate
	stream.codec = format.codec === undefined ? stream.codec : format.codec
	stream.codecString = format.codecString === undefined ? stream.codecString : format.codecString
	stream.need = null
}

// An audio stream by its first frame header. MPEG audio and ADTS sync words turn up inside frames too (a stream cut
// anywhere starts in one), so theirs counts once the next frame's header follows it; without such a pair, `final` takes
// the first one in the stream's first bytes. Resumes where the last call stopped, waiting at a header whose next one
// is not buffered yet.
function inspectAudio(stream: Stream, need: ElementaryAudio, data: Uint8Array, final: boolean): void {
	const header = AUDIO_HEADERS[need]
	let at = stream.searched

	for (; at + header.bytes <= data.length; at++) {
		const format = header.read(data, at)

		if (format === null) {
			continue
		}

		const frame = audioFrame(need, data, at)

		if (frame === null) {
			nameAudio(stream, format)

			return
		}

		if (stream.atStart && at + header.bytes <= AUDIO_PREFIX_BYTES) {
			stream.unconfirmed ??= format
		}

		if (frame.bytes === null || frame.bytes === 0) {
			continue
		}

		const next = at + frame.bytes

		if (next + header.bytes > data.length) {
			if (final) {
				continue
			}

			break
		}

		if (header.read(data, next) !== null && audioFrame(need, data, next)?.shape === frame.shape) {
			nameAudio(stream, format)

			return
		}
	}

	stream.searched = at

	if (final && stream.unconfirmed !== null) {
		nameAudio(stream, stream.unconfirmed)
	}
}

function inspect(stream: Stream, complete: boolean): void {
	const { buffer, length, need } = stream

	if (buffer === null || need === null) {
		return
	}

	if (stream.kind === "video") {
		inspectVideo(stream, complete)
	} else if (need !== "avc" && need !== "hevc" && need !== "mpeg-video") {
		inspectAudio(stream, need, buffer.subarray(0, length), complete)
	}

	if (stream.need === null || complete) {
		stream.buffer = null
	}
}

// Appends a video PES payload to the stream's window and inspects it. A full window drops what was scanned, keeping a
// pending header and the bytes a split start code needs; a window a pending header fills is decided as it stands.
function feedVideo(stream: Stream, buffer: Uint8Array, payload: Uint8Array): void {
	let rest = payload

	while (rest.length > 0 && stream.need !== null) {
		if (stream.length === buffer.length) {
			const keep = stream.pending >= 0 ? stream.pending : stream.searched

			if (keep === 0) {
				inspectVideo(stream, true)

				continue
			}

			buffer.copyWithin(0, keep, stream.length)
			stream.length -= keep
			stream.searched -= keep

			if (stream.pending >= 0) {
				stream.pending -= keep
			}
		}

		const take = Math.min(rest.length, buffer.length - stream.length)

		buffer.set(rest.subarray(0, take), stream.length)
		stream.length += take
		rest = rest.subarray(take)
		inspectVideo(stream, false)
	}

	if (stream.need === null) {
		stream.buffer = null
	}
}

// Appends an audio PES payload to the stream's window and inspects it. A full window drops what was scanned: what is
// left is a header waiting for the next one or the start of a split one, always less than the window.
function feedAudio(stream: Stream, buffer: Uint8Array, payload: Uint8Array): void {
	let rest = payload

	while (rest.length > 0 && stream.need !== null) {
		if (stream.length === buffer.length) {
			buffer.copyWithin(0, stream.searched, stream.length)
			stream.length -= stream.searched
			stream.searched = 0
			stream.atStart = false
		}

		const take = Math.min(rest.length, buffer.length - stream.length)

		buffer.set(rest.subarray(0, take), stream.length)
		stream.length += take
		rest = rest.subarray(take)
		inspect(stream, false)
	}
}

function feed(walk: Walk, bytes: Uint8Array, at: number, end: number): void {
	const id = bytes[at + 3] ?? 0
	const pes = mpegPsPes(bytes, at, end)

	if (pes === null || pes.data > end) {
		return
	}

	const sub = id === PRIVATE_1 ? (bytes[pes.data] ?? 0) : 0
	const key = mpegPsStreamKey(bytes, id, pes.data)
	let stream = walk.streams.get(key)

	if (stream === undefined) {
		const found = walk.streams.size < MAX_STREAMS ? classify(walk, id, sub) : null

		if (found === null) {
			return
		}

		stream = found
		walk.streams.set(key, stream)
	}

	if (pes.pts !== null && !walk.firstPts.has(key)) {
		walk.firstPts.set(key, pes.pts)
	}

	// LPCM's header: sub-stream id, frame count, first access unit (2), emphasis, then quantisation, rate and channels.
	// Only 16-bit samples are plain big-endian PCM; 20- and 24-bit ones are packed in sample groups.
	if (stream.codec === "pcm" && stream.rate === null) {
		const format = bytes[pes.data + 5] ?? 0

		stream.rate = ((format >> 4) & 0x03) === 1 ? 96000 : 48000
		stream.ch = (format & 0x07) + 1

		// 20 and 24 bits are packed in sample groups; the fourth quantisation is reserved, and nothing reads it.
		const quantisation = format >> 6

		if (quantisation !== 0) {
			stream.codec = quantisation === 3 ? null : "lpcm"
		}
	}

	if (stream.need === null) {
		return
	}

	// Private stream 1 audio: the sub-stream id, frame count and first access unit come before the frames.
	const data = bytes.subarray(pes.data + (id === PRIVATE_1 ? 4 : 0), end)

	const buffer = (stream.buffer ??= new Uint8Array(stream.kind === "video" ? VIDEO_PREFIX_BYTES : AUDIO_WINDOW_BYTES))

	if (stream.kind === "video") {
		feedVideo(stream, buffer, data)
	} else {
		feedAudio(stream, buffer, data)
	}
}

// Each pack and PES packet within `bytes` from `start`, in order, until `visit` returns false; resyncs on the next
// pack start where a packet does not line up.
export function forEachMpegPsUnit(bytes: Uint8Array, start: number, visit: (id: number, at: number, end: number) => boolean | void): void {
	for (let at = start; at + 6 <= bytes.length;) {
		if (bytes[at] !== 0 || bytes[at + 1] !== 0 || bytes[at + 2] !== 1 || (bytes[at + 3] ?? 0) < PACK) {
			const next = bytes.indexOf(1, at + 1)

			at = next === -1 ? bytes.length : Math.max(at + 1, next - 2)

			continue
		}

		const id = bytes[at + 3] ?? 0
		const end = id === PACK ? at + packLength(bytes, at) : at + 6 + uint16(bytes, at + 4)

		if (end > bytes.length) {
			return
		}

		if (visit(id, at, end) === false) {
			return
		}

		at = end
	}
}

function headWalk(head: Uint8Array): Walk {
	const walk: Walk = { streams: new Map(), types: new Map(), firstPts: new Map() }

	forEachMpegPsUnit(head, 0, (id, at, end) => {
		if (id === MAP) {
			readMap(walk, head, at, end)
		} else if (id !== PACK && id !== 0xbb && id !== 0xbe && id !== 0xbf) {
			feed(walk, head, at, end)
		}
	})

	for (const stream of walk.streams.values()) {
		inspect(stream, true)
	}

	return walk
}

// The streams the head of a program stream holds, in the order their first payloads came.
export function readMpegPsStreams(head: Uint8Array): MpegPsStream[] {
	return [...headWalk(head).streams.values()]
}

// The duration is the timing stream's PTS span, head to tail, across one 33-bit wrap. There is no index: a player
// finds a time by interpolating over the file's size.
export async function walkMpegPs(source: BlockSource, result: ParsedContainer): Promise<void> {
	const head = await readBytes(source, 0, Math.min(source.size, HEAD_BYTES))
	const walk = headWalk(head)

	result.index = "none"

	let firstAudio = true

	for (const stream of walk.streams.values()) {
		if (stream.kind === "video") {
			result.tracks.push(elementaryVideoTrack(stream))

			continue
		}

		result.tracks.push(elementaryAudioTrack(stream.key, stream, null, firstAudio))
		firstAudio = false
	}

	result.tracksFound = walk.streams.size > 0
	result.partial = [...walk.streams.values()].some(stream => stream.need !== null)
	// The picture times the file; without one, the first stream that has a PTS.
	const streams = [...walk.streams.values()]
	const timing = [...streams.filter(stream => stream.kind === "video"), ...streams].find(stream => walk.firstPts.has(stream.key))
	const first = timing === undefined ? undefined : walk.firstPts.get(timing.key)

	if (timing === undefined || first === undefined) {
		return
	}

	const tailStart = Math.max(0, source.size - TAIL_BYTES)
	const tail = tailStart === 0 ? head : await readBytes(source, tailStart, source.size - tailStart)
	let span = -1

	forEachMpegPsUnit(tail, 0, (id, at, end) => {
		const pes = id === PACK || id === MAP ? null : mpegPsPes(tail, at, end)

		if (pes === null || mpegPsStreamKey(tail, id, pes.data) !== timing.key) {
			return
		}

		if (pes.pts !== null) {
			span = Math.max(span, ptsSpan(first, pes.pts))
		}
	})

	const duration = ptsSpanSeconds(span)

	if (duration === null) {
		result.partial = true
	} else {
		result.durationSec = duration
	}
}
