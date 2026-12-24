import { InputFormat, type AudioCodec, type Input, type VideoCodec } from "mediabunny"
import {
	BitReader,
	BlockSource,
	MPEG_PS_PACK,
	MPEG_PS_PRIVATE_1,
	forEachMpegPsUnit,
	mpegPsPes,
	mpegPsStreamKey,
	readMpegPsStreams,
	unescapeRbsp,
	walkContainer,
	type MpegPsStream
} from "@filen/shared/videos"
import {
	avcParameters,
	avcPicture,
	cloneTimeline,
	freshTimeline,
	type AvcParameters,
	type AvcTimelineState
} from "@/lib/media/demux/avcTimeline"
import { audioFrame, confirmedShape, FRAME_KINDS, type FrameKind } from "@/lib/media/demux/audioFrames"
import { MAX_PARTS, PacketDemuxer, readAt, type ContainerReader, type DemuxPacket, type DemuxTrack } from "@/lib/media/demux/packetDemuxer"

// MPEG program streams (.mpg, .mpeg, .vob): packs of PES packets, the same elementary streams as a transport stream
// carries, with PTS but no index. A picture runs from one PTS-bearing PES of its stream to the next; audio PES carry
// several frames, cut apart by their headers. Seeks interpolate over the file and resync on the next pack.

// Bytes of packs read at once.
const WINDOW_BYTES = 256 * 1024
// Bytes read past a window to finish the frames that started in it.
const FINISH_BYTES = 1024 * 1024
// How far a resync looks for the next pack.
const RESYNC_BYTES = 1024 * 1024
const HEAD_BYTES = 1024 * 1024
// A frame's duration where the SPS states none.
const DEFAULT_FRAME_SECONDS = 1 / 25
const PTS_HZ = 90_000
// The largest picture assembled; past it the stream is not one this plays.
const MAX_FRAME_BYTES = 16 * 1024 * 1024
// Private stream 1 headers: sub-stream id, frame count and first access unit; LPCM adds three bytes more.
const PRIVATE_HEADER_BYTES = 4
const LPCM_HEADER_BYTES = 7
// Every NAL unit type, a bit each.
const ANY_OPENER = ~0
// A delimiter and an SPS, which nothing precedes in a picture: only a stream that opens pictures with one is known well
// enough to take its other openers from what was seen.
const LEADING_OPENERS = (1 << 9) | (1 << 7)

interface Track {
	number: number
	stream: MpegPsStream
	demux: DemuxTrack
	frames: FrameKind | null
	// The shape of the MPEG audio or ADTS frames read so far; null before the first.
	shape: number | null
	lpcm: boolean
	// H.264: cut into access units and timed by picture order count.
	avc: AvcParameters | null
	// The NAL unit types that opened the H.264 pictures found behind another one so far, a bit each.
	openers: number
}

function videoCodec(stream: MpegPsStream): VideoCodec | null {
	return stream.codecString === null ? null : stream.codec === "h264" ? "avc" : stream.codec === "hevc" ? "hevc" : null
}

function track(stream: MpegPsStream, number: number, isDefault: boolean): Track {
	if (stream.kind === "video") {
		const codec = videoCodec(stream)
		const width = stream.picture?.width ?? 0
		const height = stream.picture?.height ?? 0
		const par = stream.picture?.par ?? 1

		return {
			number,
			stream,
			frames: null,
			shape: null,
			lpcm: false,
			avc: null,
			openers: 0,
			demux: {
				type: "video",
				number,
				name: null,
				language: "und",
				isDefault: true,
				internalCodecId: stream.fourcc,
				codec,
				width,
				height,
				squarePixelWidth: par > 1 ? Math.round(width * par) : width,
				squarePixelHeight: par < 1 ? Math.round(height / par) : height,
				decoderConfig:
					codec === null || stream.codecString === null
						? null
						: { codec: stream.codecString, codedWidth: width, codedHeight: height }
			}
		}
	}

	const lpcm = stream.codec === "pcm"
	const frames = stream.codec === null ? null : (FRAME_KINDS[stream.codec] ?? null)
	// MP1/MP2 frames are cut apart like MP3's, but no decoder here names them.
	const codec: AudioCodec | null = lpcm
		? "pcm-s16be"
		: stream.codec === "mp3" || stream.codec === "ac3" || stream.codec === "eac3" || stream.codec === "dts" || stream.codec === "aac"
			? stream.codec
			: null
	const channels = stream.ch ?? 2
	const sampleRate = stream.rate ?? 48000

	return {
		number,
		stream,
		frames: frames ?? (stream.need === "mpeg-audio" ? "mpeg-audio" : null),
		shape: null,
		lpcm,
		avc: null,
		openers: 0,
		demux: {
			type: "audio",
			number,
			name: null,
			language: "und",
			isDefault,
			internalCodecId: stream.key,
			codec,
			channels,
			sampleRate,
			decoderConfig:
				codec === null
					? null
					: {
							codec: codec === "mp3" || codec === "pcm-s16be" ? codec : (stream.codecString ?? codec),
							numberOfChannels: channels,
							sampleRate
						}
		}
	}
}

// H.264 or HEVC: whether the access unit opens with a picture decoding can start at (an IDR or I slice, an IRAP).
function startsDecoding(codec: VideoCodec | null, data: Uint8Array): boolean {
	for (let at = 0; at + 4 < data.length; at++) {
		if (data[at] !== 0 || data[at + 1] !== 0 || data[at + 2] !== 1) {
			continue
		}

		const header = data[at + 3] ?? 0

		if (codec === "hevc") {
			const type = (header >> 1) & 0x3f

			if (type < 32) {
				return type >= 16 && type <= 23
			}

			continue
		}

		const type = header & 0x1f

		if (type === 5) {
			return true
		}

		if (type === 1) {
			const bits = new BitReader(unescapeRbsp(data.subarray(at + 4, at + 16)))

			bits.ue()

			const slice = bits.ue() ?? -1

			return slice === 2 || slice === 4 || slice === 7 || slice === 9
		}
	}

	return false
}

interface PendingVideo {
	// The access units' bytes so far: a view of `store`, which grows by doubling.
	bytes: Uint8Array
	store: Uint8Array
	// PES PTS by where its data starts in `bytes`.
	anchors: { at: number; pts: number }[]
	// The pack holding the PES whose data starts at each offset.
	units: { at: number; unit: number }[]
	// Access unit starts found so far, and how far `bytes` has been searched for them.
	starts: number[]
	scan: AuScan
	// Where the data read past the window starts; null while inside it.
	closingAt: number | null
	carried: CarriedVideo
}

// What a read leaves the one going on where it ended, for an H.264 stream.
interface CarriedVideo {
	// A picture opening that read may have no PTS of its own.
	timeline: AvcTimelineState
	// The stream's bytes past the read that its last picture holds: no access unit starts in them.
	taken: number
}

interface AuScan {
	at: number
	// Whether an access unit has started: what comes before the first is the rest of one that started before this read.
	open: boolean
	// The NAL unit types that open the first one, a bit each: that rest may hold parameter sets, an SEI or a first slice.
	openers: number
	picture: boolean
}

// The PTS a PES gave the first access unit or audio frame starting in it: the latest anchor at or before `start`, taken.
function takeAnchor(anchors: { at: number; pts: number }[], start: number): number | null {
	let found: number | null = null

	while (anchors.length > 0 && (anchors[0]?.at ?? Infinity) <= start) {
		found = anchors.shift()?.pts ?? found
	}

	return found
}

function unitAt(units: { at: number; unit: number }[], start: number): number {
	let found = units[0]?.unit ?? 0

	for (const entry of units) {
		if (entry.at > start) {
			break
		}

		found = entry.unit
	}

	return found
}

// The units left once the first `cut` of the pending bytes go: the one holding the cut, and those after it.
function unitsFrom(units: { at: number; unit: number }[], cut: number): { at: number; unit: number }[] {
	return [
		{ at: 0, unit: unitAt(units, cut) },
		...units.filter(entry => entry.at > cut).map(entry => ({ at: entry.at - cut, unit: entry.unit }))
	]
}

// Access unit starts in Annex B `bytes` from `scan.at` on: an access unit delimiter, an SEI or parameter set after a
// picture, or a picture whose first slice starts at macroblock 0 after a picture; before the first start, any of these
// `scan.openers` has. `scan` keeps where the search stopped and what is open, across calls as `bytes` grows; what opens a
// picture behind another is noted in `entry`.
function auStarts(bytes: Uint8Array, scan: AuScan, entry: Track): number[] {
	const starts: number[] = []
	let at = scan.at

	for (; at + 4 < bytes.length; at++) {
		if (bytes[at] !== 0 || bytes[at + 1] !== 0 || bytes[at + 2] !== 1) {
			continue
		}

		const type = (bytes[at + 3] ?? 0) & 0x1f
		const slice = type === 1 || type === 5
		// first_mb_in_slice is ue(v): 0 is the single bit 1.
		const firstSlice = slice && ((bytes[at + 4] ?? 0) & 0x80) !== 0
		// The start code's leading zero byte (00 00 00 01) belongs to this unit.
		const start = at > 0 && bytes[at - 1] === 0 ? at - 1 : at

		const opens = scan.picture || (!scan.open && ((scan.openers >> type) & 1) === 1)

		if (type === 9 || (opens && (type === 6 || type === 7 || type === 8 || firstSlice))) {
			if (scan.picture) {
				entry.openers |= 1 << type
			}

			starts.push(start)
			scan.open = true
			scan.picture = false
		}

		scan.picture ||= scan.open && slice
		at += 3
	}

	scan.at = at

	return starts
}

interface PendingAudio {
	bytes: Uint8Array
	// PES PTS by where its data starts in `bytes`, kept until a frame starting there is whole (the next PES may end it).
	anchors: { at: number; pts: number }[]
	// The pack holding the PES whose data starts at each offset.
	units: { at: number; unit: number }[]
	// The last frame's end; null before the first frame.
	pts: number | null
	// The stream's next bytes that belong to a frame the last read gave.
	skip: number
	// Where the data read past the window starts; null while inside it.
	closingAt: number | null
}

// What a read leaves the one going on where it ended, for a sound stream: when its last frame ends, as the next one may
// have no PTS of its own, and how many of the stream's bytes past the read it holds.
interface CarriedAudio {
	pts: number
	taken: number
}

// Nothing where a frame is unfinished: the next read then looks for one again.
function leave(key: number, pending: PendingAudio, carried: Map<number, CarriedAudio>): void {
	const left = pending.closingAt ?? pending.bytes.length

	if (pending.pts === null || left > 0) {
		carried.delete(key)
	} else {
		carried.set(key, { pts: pending.pts, taken: pending.skip - left })
	}
}

interface Open {
	unit: number
	part: number
	pts: number
	chunks: Uint8Array[]
	length: number
}

class MpegPsReader implements ContainerReader {
	public readonly tracks: DemuxTrack[]
	public readonly duration: number | null
	public readonly dataStart = 0
	private readonly input: Input
	private readonly size: number
	private readonly streams: Map<number, Track>
	// The bytes the last window read: a window reads FINISH_BYTES past itself to finish its pictures, which the next
	// windows (and a read again with more finishing bytes) then take from here rather than reading them once more.
	private lastRead: { start: number; bytes: Uint8Array } | null = null
	// Where the last read ended, and what it leaves the one that goes on there.
	private ended: { at: number; carried: Map<number, CarriedVideo>; carriedAudio: Map<number, CarriedAudio> } | null = null

	public constructor(input: Input, size: number, duration: number | null, streams: Map<number, Track>) {
		this.input = input
		this.size = size
		this.duration = duration
		this.streams = streams
		this.tracks = [...streams.values()].map(entry => entry.demux)
	}

	public async readPackets(pos: number): Promise<{ packets: DemuxPacket[]; next: number } | null> {
		if (pos + 4 > this.size) {
			return null
		}

		// A picture the bytes read past the window do not finish (a large intra picture) is read again with twice as
		// many, up to the largest picture assembled.
		for (let finish = FINISH_BYTES; ; finish *= 2) {
			const read = await this.readWindow(pos, finish)

			if (!read.cut || finish >= MAX_FRAME_BYTES) {
				this.ended = read.result === null ? null : { at: read.result.next, carried: read.carried, carriedAudio: read.carriedAudio }

				return read.result
			}
		}
	}

	private async readWindow(
		pos: number,
		finish: number
	): Promise<{
		result: { packets: DemuxPacket[]; next: number } | null
		cut: boolean
		carried: Map<number, CarriedVideo>
		carriedAudio: Map<number, CarriedAudio>
	}> {
		const windowEnd = Math.min(this.size, pos + WINDOW_BYTES)
		const bytes = (await this.readSpan(pos, Math.min(this.size - pos, WINDOW_BYTES + finish))) ?? new Uint8Array()
		const readEnd = pos + bytes.length
		const packets: DemuxPacket[] = []
		const open = new Map<number, Open>()
		const audio = new Map<number, PendingAudio>()
		const video = new Map<number, PendingVideo>()
		const carried = new Map(
			this.ended?.at === pos
				? [...this.ended.carried].map(([key, state]) => [key, { ...state, timeline: cloneTimeline(state.timeline) }] as const)
				: []
		)
		const carriedAudio = new Map(this.ended?.at === pos ? this.ended.carriedAudio : [])
		const parts = new Map<number, number>()
		let unit = pos
		// The first pack past the window: where the next read starts.
		const reach: { next: number | null } = { next: null }
		// The streams a PES came for past the window: a picture still open in another one ends with what was read.
		const continued = new Set<number>()

		const partOf = (at: number): number | null => {
			const part = parts.get(at) ?? 0

			if (part >= MAX_PARTS) {
				return null
			}

			parts.set(at, part + 1)

			return part
		}

		forEachMpegPsUnit(bytes, 0, (id, at, end) => {
			const absolute = pos + at

			if (id === MPEG_PS_PACK) {
				unit = absolute

				if (absolute >= windowEnd) {
					reach.next ??= absolute

					// Past the window only what started in it is finished; once nothing is, the read ends.
					return open.size > 0 || audio.size > 0 || video.size > 0
				}

				return true
			}

			const pes = mpegPsPes(bytes, at, end)
			const key = pes === null || pes.data > end ? null : mpegPsStreamKey(bytes, id, pes.data)
			const entry = key === null ? undefined : this.streams.get(key)

			if (pes === null || key === null || entry === undefined) {
				return true
			}

			// By its pack: the next read starts at the first one past the window.
			const inWindow = unit < windowEnd

			if (!inWindow) {
				continued.add(key)
			}

			if (entry.avc !== null) {
				this.accessUnits(
					entry,
					entry.avc,
					key,
					pes.pts,
					bytes.subarray(pes.data, end),
					inWindow,
					unit,
					video,
					carried,
					packets,
					partOf,
					false
				)
			} else if (entry.demux.type === "video") {
				this.picture(entry, key, pes.pts, bytes.subarray(pes.data, end), inWindow, unit, open, packets, partOf)
			} else {
				this.sound(
					entry,
					key,
					pes.pts,
					bytes.subarray(pes.data, end),
					inWindow,
					unit,
					absolute,
					audio,
					carriedAudio,
					packets,
					partOf
				)
			}

			return true
		})

		// Pictures still open at the end of what was read finish there: cut short, unless the file ends there too, or their
		// stream sent nothing more past the window (it ended before the file does: more bytes would add nothing to them).
		const cut = readEnd < this.size && [...video.keys(), ...open.keys()].some(key => continued.has(key))

		for (const key of video.keys()) {
			const entry = this.streams.get(key)

			if (entry?.avc != null) {
				this.accessUnits(entry, entry.avc, key, null, new Uint8Array(), false, unit, video, carried, packets, partOf, true)
			}

			video.delete(key)
		}

		// Sound still pending has no more coming: its last frame needs no successor.
		for (const [key, pending] of audio) {
			const entry = this.streams.get(key)

			if (entry !== undefined) {
				this.frames(entry, pending, packets, partOf, true)
				leave(key, pending, carriedAudio)
			}
		}

		for (const [key, frame] of open) {
			const entry = this.streams.get(key)

			if (entry !== undefined && frame.length > 0) {
				packets.push(this.closed(entry, frame))
			}
		}

		packets.sort((a, b) => a.unit - b.unit || a.part - b.part)
		this.durations(packets)

		const end = reach.next ?? readEnd

		return { result: end <= pos ? null : { packets, next: end }, cut, carried, carriedAudio }
	}

	private closed(entry: Track, frame: Open): DemuxPacket {
		// A copy, so the packet does not pin the window it was read from.
		const data = concat(frame.chunks, frame.length)

		return {
			track: entry.number,
			pts: frame.pts / PTS_HZ,
			duration: 0,
			key: startsDecoding(entry.demux.type === "video" ? entry.demux.codec : null, data),
			unit: frame.unit,
			part: frame.part,
			pos: frame.unit,
			size: data.length,
			payload: data
		}
	}

	// H.264 cut into access units (at an access unit delimiter, parameter sets after a picture, or a picture's first
	// slice), wherever the PES boundaries fall: a muxer may pack several pictures in one PES and give a PTS to the first
	// only. A PES's PTS goes to the first access unit starting in it; the others are timed by picture order count.
	// Past the window (`inWindow` false) no access unit starts any more; `flush` ends the last one at the data's end.
	private accessUnits(
		entry: Track,
		parameters: AvcParameters,
		key: number,
		pts: number | null,
		data: Uint8Array,
		inWindow: boolean,
		unit: number,
		video: Map<number, PendingVideo>,
		carried: Map<number, CarriedVideo>,
		out: DemuxPacket[],
		partOf: (unit: number) => number | null,
		flush: boolean
	): void {
		let pending = video.get(key)

		if (pending === undefined) {
			const before = carried.get(key)

			if (!inWindow || (pts === null && before === undefined)) {
				return
			}

			const state = before ?? { timeline: freshTimeline(), taken: 0 }

			// Its bytes usually open with the rest of the picture before: of known length where the last read ended here.
			pending = {
				bytes: new Uint8Array(),
				store: new Uint8Array(),
				anchors: [],
				units: [],
				scan: {
					at: state.taken,
					open: false,
					openers: before === undefined && unit > 0 && (entry.openers & LEADING_OPENERS) !== 0 ? entry.openers : ANY_OPENER,
					picture: false
				},
				starts: [],
				closingAt: null,
				carried: state
			}
			carried.set(key, state)
			video.set(key, pending)
		}

		if (data.length > 0) {
			const at = pending.bytes.length

			if (!inWindow) {
				pending.closingAt ??= at
			}

			if (pts !== null) {
				pending.anchors.push({ at, pts: pts / PTS_HZ })
			}

			pending.units.push({ at, unit })
			append(pending, data)
			for (const start of auStarts(pending.bytes, pending.scan, entry)) {
				if (start > (pending.starts.at(-1) ?? -1)) {
					pending.starts.push(start)
				}
			}
		}

		const frame = parameters.sps.frameSeconds ?? DEFAULT_FRAME_SECONDS
		const bounds = flush ? [...pending.starts, pending.bytes.length] : pending.starts
		const closingAt = pending.closingAt
		let emitted = 0

		for (let i = 0; i + 1 < bounds.length; i++) {
			const start = bounds[i] ?? 0

			// One that starts past the window is the next read's.
			if (closingAt !== null && start >= closingAt) {
				break
			}

			const data = pending.bytes.slice(start, bounds[i + 1])
			const picture = avcPicture(data, null, parameters, pending.carried.timeline, takeAnchor(pending.anchors, start), true, frame)
			const holder = unitAt(pending.units, start)
			const part = picture.pts === null ? null : partOf(holder)

			if (part !== null && picture.pts !== null) {
				out.push({
					track: entry.number,
					pts: picture.pts,
					duration: frame,
					key: picture.key || startsDecoding("avc", data),
					unit: holder,
					part,
					pos: holder,
					size: data.length,
					payload: data
				})
			}

			emitted = i + 1
		}

		// Before the first start nothing is cut: its start code may lie across two PES.
		const keep = pending.starts[emitted] ?? 0
		// Up to where no further access unit starts.
		const searched = pending.starts.length === 0 ? pending.scan.at : (pending.starts[emitted] ?? pending.bytes.length)

		if (flush || (closingAt !== null && searched >= closingAt)) {
			pending.carried.taken = Math.max(0, searched - (closingAt ?? pending.bytes.length))
			video.delete(key)

			return
		}

		pending.store.copyWithin(0, keep, pending.bytes.length)
		pending.bytes = pending.store.subarray(0, pending.bytes.length - keep)
		pending.scan.at = Math.max(0, pending.scan.at - keep)
		pending.starts = pending.starts.slice(emitted).map(start => start - keep)
		pending.anchors = pending.anchors.map(anchor => ({ at: anchor.at - keep, pts: anchor.pts }))
		pending.units = unitsFrom(pending.units, keep)
		pending.closingAt = closingAt === null ? null : closingAt - keep
	}

	// A PES of a picture stream: one with a PTS closes the picture open before it and opens the next (inside the window).
	private picture(
		entry: Track,
		key: number,
		pts: number | null,
		data: Uint8Array,
		inWindow: boolean,
		unit: number,
		open: Map<number, Open>,
		out: DemuxPacket[],
		partOf: (unit: number) => number | null
	): void {
		if (pts !== null) {
			const current = open.get(key)

			if (current !== undefined) {
				open.delete(key)
				out.push(this.closed(entry, current))
			}

			const part = inWindow ? partOf(unit) : null

			if (part !== null) {
				open.set(key, { unit, part, pts, chunks: [], length: 0 })
			}
		}

		const frame = open.get(key)

		if (frame !== undefined && frame.length + data.length <= MAX_FRAME_BYTES) {
			frame.chunks.push(data)
			frame.length += data.length
		}
	}

	// A PES of a sound stream: LPCM is a packet as it is; framed audio is cut into its frames, the PES's PTS going to
	// the first frame that starts in it.
	private sound(
		entry: Track,
		key: number,
		pts: number | null,
		payload: Uint8Array,
		inWindow: boolean,
		unit: number,
		pos: number,
		audio: Map<number, PendingAudio>,
		carried: Map<number, CarriedAudio>,
		out: DemuxPacket[],
		partOf: (unit: number) => number | null
	): void {
		const skip = key >> 8 === MPEG_PS_PRIVATE_1 ? (entry.lpcm ? LPCM_HEADER_BYTES : PRIVATE_HEADER_BYTES) : 0
		const data = payload.subarray(Math.min(payload.length, skip))

		if (entry.lpcm || entry.frames === null) {
			const part = inWindow && pts !== null ? partOf(unit) : null
			// 20/24-bit DVD LPCM keeps its 3-byte header (quantisation, rate, channels), which FFmpeg's decoder reads.
			const grouped = entry.stream.codec === "lpcm"
			const bits = grouped ? 16 + (((data[1] ?? 0) >> 6) & 0x03) * 4 : 16
			const rate = entry.demux.type === "audio" ? (entry.demux.sampleRate * entry.demux.channels * bits) / 8 : 1

			if (part !== null && pts !== null) {
				out.push({
					track: entry.number,
					pts: pts / PTS_HZ,
					duration: (grouped ? Math.max(0, data.length - 3) : data.length) / rate,
					key: true,
					unit,
					part,
					pos,
					size: data.length,
					payload: data.slice()
				})
			}

			return
		}

		let pending = audio.get(key)

		if (pending === undefined) {
			const before = carried.get(key)

			if (!inWindow || (pts === null && before === undefined)) {
				return
			}

			pending = {
				bytes: new Uint8Array(),
				anchors: [],
				units: [],
				pts: before?.pts ?? null,
				skip: before?.taken ?? 0,
				closingAt: null
			}
			audio.set(key, pending)
		}

		const at = pending.bytes.length
		const skipped = inWindow ? Math.min(pending.skip, data.length) : 0

		pending.skip -= skipped

		// No frame starts in it.
		if (skipped === data.length) {
			return
		}

		if (!inWindow) {
			pending.closingAt ??= at
		}

		if (pts !== null) {
			pending.anchors.push({ at, pts })
		}

		pending.units.push({ at, unit })
		pending.bytes = concat([pending.bytes, data.subarray(skipped)], at + data.length - skipped)
		this.frames(entry, pending, out, partOf, false)

		// Done once every frame that started inside the window is out, however many PES that takes.
		if (pending.closingAt !== null && pending.closingAt <= 0) {
			leave(key, pending, carried)
			audio.delete(key)
		}
	}

	// The whole frames in the pending bytes that start inside the window; the rest is kept. `atEnd` says no more come.
	private frames(entry: Track, pending: PendingAudio, out: DemuxPacket[], partOf: (unit: number) => number | null, atEnd: boolean): void {
		const kind = entry.frames

		if (kind === null) {
			return
		}

		const before = pending.closingAt ?? Infinity
		let offset = 0

		while (offset < before && offset + 12 <= pending.bytes.length) {
			// The bytes before the first frame are the rest of another, where a header may be none.
			if (pending.pts === null && (kind === "mpeg-audio" || kind === "adts")) {
				const shape = confirmedShape(kind, pending.bytes, offset, entry.shape, atEnd)

				if (shape === "more") {
					break
				}

				if (shape === null) {
					offset++

					continue
				}

				entry.shape = shape
			}

			const frame = audioFrame(kind, pending.bytes, offset, atEnd)

			if (frame === "more") {
				break
			}

			if (frame === null) {
				offset++

				continue
			}

			if (offset + frame.bytes > pending.bytes.length) {
				break
			}

			pending.pts = takeAnchor(pending.anchors, offset) ?? pending.pts

			const unit = unitAt(pending.units, offset)
			const part = pending.pts === null ? null : partOf(unit)

			if (part !== null && pending.pts !== null) {
				out.push({
					track: entry.number,
					pts: pending.pts / PTS_HZ,
					duration: frame.samples / frame.rate,
					key: true,
					unit,
					part,
					pos: unit,
					size: frame.bytes,
					payload: pending.bytes.slice(offset, offset + frame.bytes)
				})
			}

			if (pending.pts !== null) {
				pending.pts += (frame.samples / frame.rate) * PTS_HZ
			}

			offset += frame.bytes
		}

		const consumed = offset

		pending.anchors = pending.anchors.map(anchor => ({ at: anchor.at - consumed, pts: anchor.pts }))
		pending.units = unitsFrom(pending.units, consumed)
		pending.closingAt = pending.closingAt === null ? null : pending.closingAt - consumed
		pending.bytes = pending.bytes.slice(consumed)
	}

	// A picture lasts until the next one shows: each one's duration from the presentation times of its stream.
	private durations(packets: DemuxPacket[]): void {
		const byTrack = new Map<number, DemuxPacket[]>()

		for (const packet of packets) {
			if (packet.duration === 0) {
				const list = byTrack.get(packet.track)

				if (list === undefined) {
					byTrack.set(packet.track, [packet])
				} else {
					list.push(packet)
				}
			}
		}

		for (const sorted of byTrack.values()) {
			sorted.sort((a, b) => a.pts - b.pts)

			for (const [i, packet] of sorted.entries()) {
				const following = sorted[i + 1]

				packet.duration =
					following === undefined
						? sorted[i - 1] === undefined
							? 0
							: packet.pts - (sorted[i - 1]?.pts ?? 0)
						: following.pts - packet.pts
			}
		}
	}

	// `length` bytes at `start`: as much of them as the last read holds is taken from it, the rest read.
	private async readSpan(start: number, length: number): Promise<Uint8Array | null> {
		const last = this.lastRead
		const held = last === null ? 0 : Math.max(0, last.start + last.bytes.length - start)

		if (last === null || start < last.start || held === 0) {
			const bytes = await readAt(this.input, start, length)

			this.lastRead = bytes === null ? null : { start, bytes }

			return bytes
		}

		const from = start - last.start

		if (held >= length) {
			return last.bytes.subarray(from, from + length)
		}

		const rest = await readAt(this.input, start + held, length - held)

		if (rest === null) {
			return null
		}

		const bytes = new Uint8Array(held + rest.length)

		bytes.set(last.bytes.subarray(from), 0)
		bytes.set(rest, held)
		this.lastRead = { start, bytes }

		return bytes
	}

	public async resync(pos: number): Promise<number | null> {
		for (let start = pos; start < Math.min(this.size, pos + RESYNC_BYTES); start += WINDOW_BYTES) {
			const bytes = await readAt(this.input, start, Math.min(WINDOW_BYTES + 3, this.size - start))

			if (bytes === null) {
				return null
			}

			for (let at = 0; at + 4 <= bytes.length; at++) {
				if (bytes[at] === 0 && bytes[at + 1] === 0 && bytes[at + 2] === 1 && bytes[at + 3] === MPEG_PS_PACK) {
					return start + at
				}
			}
		}

		return null
	}
}

// `data` added to the pending bytes in place while their store has room, else in a store twice the size: assembling a
// picture of n bytes from its PES copies O(n) bytes, not O(n²).
function append(pending: { bytes: Uint8Array; store: Uint8Array }, data: Uint8Array): void {
	const length = pending.bytes.length + data.length

	if (length > pending.store.length) {
		const store = new Uint8Array(Math.max(length, pending.store.length * 2, 64 * 1024))

		store.set(pending.bytes)
		pending.store = store
	}

	pending.store.set(data, pending.bytes.length)
	pending.bytes = pending.store.subarray(0, length)
}

function concat(chunks: Uint8Array[], length: number): Uint8Array {
	const out = new Uint8Array(length)
	let at = 0

	for (const chunk of chunks) {
		out.set(chunk, at)
		at += chunk.length
	}

	return out
}

async function openMpegPs(input: Input): Promise<ContainerReader> {
	const size = input._reader.fileSize ?? 0
	const head = (await readAt(input, 0, Math.min(size, HEAD_BYTES))) ?? new Uint8Array()
	const streams = new Map<number, Track>()
	let number = 1
	let firstAudio = true

	// The parameter sets for H.264 timing: the head's first SPS and PPS (a program stream carries one picture stream).
	const parameters = avcParameters(head, null)

	for (const stream of readMpegPsStreams(head)) {
		const entry = track(stream, number++, stream.kind === "audio" && firstAudio)

		entry.avc = entry.demux.type === "video" && entry.demux.codec === "avc" ? parameters : null
		streams.set(stream.key, entry)
		firstAudio &&= stream.kind !== "audio"
	}

	// The duration as the probe reads it: the timing stream's PTS span, from the head and the tail.
	const parsed = await walkContainer(
		new BlockSource(size, async (start, end) => (await readAt(input, start, end - start)) ?? new Uint8Array()),
		"card"
	)

	return new MpegPsReader(input, size, parsed?.durationSec ?? null, streams)
}

class MpegPsInputFormat extends InputFormat {
	public readonly name = "MPEG-PS"
	public readonly mimeType = "video/mpeg"
	public readonly supportsTimestampedMediaData = true

	public override async _getMatchPosition(input: Input): Promise<number | null> {
		const head = await readAt(input, 0, 4)

		return head?.[0] === 0 && head[1] === 0 && head[2] === 1 && head[3] === MPEG_PS_PACK ? 0 : null
	}

	public override _createDemuxer(input: Input): PacketDemuxer {
		return new PacketDemuxer(input, "video/mpeg", openMpegPs)
	}
}

export const MPEG_PS = new MpegPsInputFormat()
