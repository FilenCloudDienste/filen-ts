import {
	avcConfigCodecString,
	mp4aCodecString,
	parseAudioSpecificConfig,
	parseAvcSps,
	simpleAudioCodecString,
	type AvcSps
} from "./codecString"
import { BLOCK_BYTES, type BlockSource } from "./blockSource"
import { ascii, readBytes, seconds, uint16le, uint32le } from "./probeBytes"
import { annexBNal } from "./probeElementary"
import { boundedFps, type ByteRange, type MediaCodec, type ParsedContainer, type ProbeAudio, type ProbeVideo } from "./probeTypes"

// AVI (RIFF "AVI "): the stream headers of the hdrl list, H.264's SPS from the stream format or the first picture, and
// the pictures' spacing where empty chunks pad them. Windows codec identifiers (BITMAPINFOHEADER compression,
// WAVEFORMATEX format tags) are named here once; ASF reuses them.

const HEAD_BYTES = BLOCK_BYTES
const MAX_STREAMS = 32
// The first picture chunk's prefix searched for an SPS: an encoder writes it at the start of a keyframe.
const SPS_SEARCH_BYTES = 65_536
const AVIF_HASINDEX = 0x10
// Chunk headers walked to find a list or the first picture chunk.
const MAX_SCANNED_CHUNKS = 64
// The BITMAPINFOHEADER before a picture format's extra data.
const BITMAP_INFO_BYTES = 40
// Picture spacings read, and the fewest that tell the usual one from a dropped picture's.
const MAX_PICTURE_GAPS = 256
const MIN_PICTURE_GAPS = 3
// Blocks of the movi list read for that many.
const MAX_GAP_BLOCKS = 4
// How far the SPS's frame duration may be from the measured spacing and still be the exact figure for it.
const FRAME_SECONDS_TOLERANCE = 0.05
// The highest header rate taken for a picture rate. A stream copy's time base is above it (600 or 1000) as newer
// ffmpeg releases write it, and twice the picture rate as older ones do.
const MAX_PICTURE_RATE = 240
// Spacings read, and the share of them usual, for a stream to count two ticks a picture throughout.
const MIN_DOUBLED_GAPS = 16
const MIN_DOUBLED_SHARE = 0.9

export { uint16le, uint32le }

const VIDEO_FOURCCS: Readonly<Record<string, MediaCodec>> = {
	H264: "h264",
	X264: "h264",
	AVC1: "h264",
	DAVC: "h264",
	HEVC: "hevc",
	H265: "hevc",
	HVC1: "hevc",
	XVID: "mpeg4",
	DIVX: "mpeg4",
	DX50: "mpeg4",
	FMP4: "mpeg4",
	MP4V: "mpeg4",
	"3IV2": "mpeg4",
	MP4S: "mpeg4",
	M4S2: "mpeg4",
	MJPG: "mjpeg",
	MPG1: "mpeg1",
	MPG2: "mpeg2",
	WMV1: "wmv",
	WMV2: "wmv",
	WMV3: "wmv",
	WVC1: "vc1",
	WMVA: "vc1",
	H263: "h263",
	U263: "h263",
	VP60: "vp6",
	VP61: "vp6",
	VP62: "vp6",
	VP6F: "vp6",
	VP80: "vp8",
	VP90: "vp9",
	AV01: "av1"
}

// A BITMAPINFOHEADER compression FourCC's codec, case-insensitively; null for one this does not name.
export function videoFourccCodec(fourcc: string): MediaCodec | null {
	return VIDEO_FOURCCS[fourcc.toUpperCase()] ?? null
}

// WAVE_FORMAT_* tags (mmreg.h). WAVE_FORMAT_MPEG (0x0050) is layer I or II; layer II is what it holds in practice,
// and the MP2 decoder reads either.
const FORMAT_TAGS: Readonly<Record<number, MediaCodec>> = {
	0x0050: "mp2",
	0x0160: "wma",
	0x0001: "pcm",
	0x0003: "pcm",
	0x0002: "adpcm",
	0x0011: "adpcm",
	0x0055: "mp3",
	0x00ff: "aac",
	0x1600: "aac",
	0x1610: "aac",
	0x706d: "aac",
	0x2000: "ac3",
	0x2001: "dts",
	0x0161: "wma",
	0x0162: "wmapro",
	0x0163: "wmalossless",
	0xa109: "speex"
}

const WAVE_FORMAT_EXTENSIBLE = 0xfffe

// The format tag of a WAVEFORMATEX(TENSIBLE) at `at`, `length` bytes: an extensible one's is its sub-format GUID's
// first two bytes.
export function waveFormatTag(bytes: Uint8Array, at: number, length: number): number {
	const tag = uint16le(bytes, at)
	const extra = length >= 18 ? Math.min(uint16le(bytes, at + 16), length - 18) : 0

	return tag === WAVE_FORMAT_EXTENSIBLE && extra >= 22 ? uint16le(bytes, at + 24) : tag
}

// The codec's own configuration in a WAVEFORMATEX(TENSIBLE) at `at`, `length` bytes: its extra bytes, clamped to what
// is there, past WAVE_FORMAT_EXTENSIBLE's own 22 (valid bits, channel mask, sub-format), as FFmpeg's WAV header reader
// takes it.
export function waveFormatExtra(bytes: Uint8Array, at: number, length: number): Uint8Array {
	const extra = length >= 18 ? Math.min(uint16le(bytes, at + 16), length - 18) : 0
	const skip = uint16le(bytes, at) === WAVE_FORMAT_EXTENSIBLE && extra >= 22 ? 22 : 0

	return bytes.subarray(at + 18 + skip, at + 18 + extra)
}

// A WAVEFORMATEX(TENSIBLE) at `at`, `length` bytes: codec, channels, rate and, for AAC, the AudioSpecificConfig its
// extra bytes hold.
export function waveFormatAudio(bytes: Uint8Array, at: number, length: number): Pick<ProbeAudio, "codec" | "codecString" | "ch" | "rate"> {
	const tag = waveFormatTag(bytes, at, length)
	const ch = uint16le(bytes, at + 2)
	const rate = uint32le(bytes, at + 4)
	const extra = waveFormatExtra(bytes, at, length)
	const codec = FORMAT_TAGS[tag] ?? null
	let codecString: string | null = null

	if (codec === "aac") {
		const config = extra.length >= 2 ? extra : null

		codecString = mp4aCodecString({
			objectTypeIndication: 0x40,
			audioSpecificConfig: config !== null && parseAudioSpecificConfig(config) !== null ? config : null
		})
	} else if (codec === "mp3" || codec === "ac3") {
		codecString = simpleAudioCodecString(codec)
	} else if (codec === "dts") {
		codecString = "dtsc"
	}

	return { codec, codecString, ch: ch > 0 ? ch : null, rate: rate > 0 ? rate : null }
}

// The picture a BITMAPINFOHEADER at `at` describes, before any SPS is read.
export function bitmapVideo(bytes: Uint8Array, at: number): ProbeVideo {
	const fourcc = ascii(bytes, at + 16, at + 20).replace(/\0/g, "")
	const codec = videoFourccCodec(fourcc)

	return {
		codec,
		fourcc,
		// VP8 needs no configuration to be named; everything else needs its stream's parameters.
		codecString: codec === "vp8" ? "vp8" : null,
		w: Math.abs(uint32le(bytes, at + 4) | 0),
		h: Math.abs(uint32le(bytes, at + 8) | 0),
		par: 1,
		rotation: 0,
		bitDepth: null,
		transfer: "sdr"
	}
}

interface Chunk {
	id: string
	// Its data, `end` exclusive; for a LIST, after the list type.
	start: number
	end: number
	list: string | null
}

// The chunks between `start` and `end`, stopping at the first that does not fit within `bytes`' reach.
function chunks(bytes: Uint8Array, start: number, end: number): Chunk[] {
	const found: Chunk[] = []

	for (let at = start; at + 8 <= end && found.length < 256;) {
		const id = ascii(bytes, at, at + 4)
		const size = uint32le(bytes, at + 4)
		const list = id === "LIST" || id === "RIFF" ? ascii(bytes, at + 8, at + 12) : null
		const dataStart = at + 8 + (list === null ? 0 : 4)

		found.push({ id, start: dataStart, end: at + 8 + size, list })
		// Chunks are padded to an even size.
		at += 8 + size + (size & 1)
	}

	return found
}

// One strl list: the stream header's timing, the format the strf chunk describes (and its raw bytes, for a demuxer),
// the name, and the OpenDML super index when there is one.
export interface AviStream {
	kind: "vids" | "auds" | string
	handler: string
	// Ticks per second are rate / scale.
	scale: number
	rate: number
	start: number
	length: number
	// Bytes per tick of a fixed-size stream (PCM, CBR audio); 0 when each chunk is one tick (video, VBR audio).
	sampleSize: number
	video: ProbeVideo | null
	audio: Pick<ProbeAudio, "codec" | "codecString" | "ch" | "rate"> | null
	strf: Uint8Array | null
	name: string | null
	superIndex: Uint8Array | null
}

function readStream(bytes: Uint8Array, list: Chunk): AviStream | null {
	let stream: AviStream | null = null

	for (const chunk of chunks(bytes, list.start, Math.min(list.end, bytes.length))) {
		if (chunk.id === "strh" && chunk.end - chunk.start >= 36) {
			stream = {
				kind: ascii(bytes, chunk.start, chunk.start + 4),
				handler: ascii(bytes, chunk.start + 4, chunk.start + 8),
				scale: uint32le(bytes, chunk.start + 20),
				rate: uint32le(bytes, chunk.start + 24),
				start: uint32le(bytes, chunk.start + 28),
				length: uint32le(bytes, chunk.start + 32),
				sampleSize: chunk.end - chunk.start >= 48 ? uint32le(bytes, chunk.start + 44) : 0,
				video: null,
				audio: null,
				strf: null,
				name: null,
				superIndex: null
			}
		} else if (stream !== null && chunk.id === "strf") {
			stream.strf = bytes.subarray(chunk.start, Math.min(chunk.end, bytes.length))

			if (stream.kind === "vids" && chunk.end - chunk.start >= 20) {
				stream.video = bitmapVideo(bytes, chunk.start)
			} else if (stream.kind === "auds" && chunk.end - chunk.start >= 16) {
				stream.audio = waveFormatAudio(bytes, chunk.start, Math.min(chunk.end, bytes.length) - chunk.start)
			}
		} else if (stream !== null && chunk.id === "strn") {
			const name = ascii(bytes, chunk.start, Math.min(chunk.end, bytes.length)).replace(/\0.*$/s, "")

			stream.name = name === "" ? null : name
		} else if (stream !== null && chunk.id === "indx") {
			stream.superIndex = bytes.subarray(chunk.start, Math.min(chunk.end, bytes.length))
		}
	}

	return stream
}

// Reads `length` bytes at `start`; null past the file's end.
export type ReadAt = (start: number, length: number) => Promise<Uint8Array | null>

// The first `max` bytes of the first chunk of stream `index` whose id ends in `kinds` (dc/db for pictures): chunk
// headers walked from the movi list's start (into "rec " lists), then the chunk's head.
async function aviFirstChunk(read: ReadAt, movi: ByteRange, index: number, max: number): Promise<Uint8Array | null> {
	const tag = `${String(index).padStart(2, "0")}d`

	for (let at = movi.start, count = 0; at + 8 <= movi.end && count < MAX_SCANNED_CHUNKS; count++) {
		const header = await read(at, 8)

		if (header === null) {
			return null
		}

		const id = ascii(header, 0, 4)
		const size = uint32le(header, 4)

		if (id === "LIST") {
			at += 12

			continue
		}

		if (id.startsWith(tag) && size > 0) {
			return read(at + 8, Math.max(0, Math.min(size, max, movi.end - at - 8)))
		}

		at += 8 + size + (size & 1)
	}

	return null
}

// The first H.264 SPS in Annex B `data`; null without one, or where it does not parse.
function annexBSps(data: Uint8Array): AvcSps | null {
	const nal = annexBNal(data, header => (header & 0x1f) === 7)

	return nal === null ? null : parseAvcSps(nal)
}

// The codec string of the first H.264 SPS in Annex B `data` (a container's head); null without one.
export function spsCodecString(data: Uint8Array): string | null {
	const sps = annexBSps(data)

	return sps === null ? null : avcConfigCodecString("avc1", sps)
}

// An H.264 stream's first SPS (and PPS, where Annex B carries it), and how its samples are packed.
export interface AviAvcParameters {
	sps: AvcSps
	ppsNal: Uint8Array | null
	// The avcC in the stream format: length-prefixed samples.
	avcC: Uint8Array | null
	// Annex B parameter sets the stream format holds, which the pictures may not repeat.
	parameterSets: Uint8Array | null
}

function annexBParameters(data: Uint8Array | null): Pick<AviAvcParameters, "sps" | "ppsNal"> | null {
	const sps = data === null ? null : annexBSps(data)

	return sps === null || data === null ? null : { sps, ppsNal: annexBNal(data, header => (header & 0x1f) === 8) }
}

// The parameter sets of H.264 stream `index`: in an avcC after the BITMAPINFOHEADER, Annex B there, or in the first
// picture; null without any.
export async function aviAvcParameters(
	read: ReadAt,
	movi: ByteRange | null,
	stream: AviStream,
	index: number
): Promise<AviAvcParameters | null> {
	const strf = stream.strf ?? new Uint8Array()
	// The BITMAPINFOHEADER's size counts the extra data after it.
	const size = uint32le(strf, 0)
	const extra = strf.subarray(BITMAP_INFO_BYTES, size > BITMAP_INFO_BYTES ? Math.min(size, strf.length) : strf.length)

	if (extra[0] === 1) {
		const sps = parseAvcSps(extra.subarray(8, 8 + ((extra[6] ?? 0) << 8) + (extra[7] ?? 0)))

		if (sps !== null) {
			return { sps, ppsNal: null, avcC: extra, parameterSets: null }
		}
	}

	const format = annexBParameters(extra)

	if (format !== null) {
		return { ...format, avcC: null, parameterSets: extra }
	}

	const picture = movi === null ? null : annexBParameters(await aviFirstChunk(read, movi, index, SPS_SEARCH_BYTES))

	return picture === null ? null : { ...picture, avcC: null, parameterSets: null }
}

// The ticks between the non-empty chunks of picture stream `index` from the movi list's start, read a block at a time
// until enough are known or `read` has no more.
async function pictureGaps(read: ReadAt, movi: ByteRange, index: number): Promise<number[]> {
	const tag = `${String(index).padStart(2, "0")}d`
	const gaps: number[] = []
	let tick = 0
	let last: number | null = null

	for (let at = movi.start, blocks = 0; blocks < MAX_GAP_BLOCKS && gaps.length < MIN_PICTURE_GAPS && at + 8 <= movi.end; blocks++) {
		const blockEnd = (Math.floor(at / BLOCK_BYTES) + 1) * BLOCK_BYTES
		const start = at
		const bytes = await read(start, Math.min(Math.max(8, blockEnd - start), movi.end - start))

		if (bytes === null) {
			break
		}

		while (at + 8 <= start + bytes.length && gaps.length < MAX_PICTURE_GAPS) {
			const id = ascii(bytes, at - start, at - start + 4)
			const size = uint32le(bytes, at - start + 4)

			if (id === "LIST") {
				at += 12

				continue
			}

			if (id.startsWith(tag)) {
				if (size > 0) {
					if (last !== null) {
						gaps.push(tick - last)
					}

					last = tick
				}

				tick++
			}

			at += 8 + size + (size & 1)
		}
	}

	return gaps
}

// How many ticks one picture of stream `index` lasts. A stream copy may count time finer than its pictures come, with
// empty chunks for the ticks between: the usual spacing then, or the frame duration `sps` states where that is the same
// but for rounding to whole ticks. A header rate that is one for pictures stands unless `sps` states the spacing too, or
// states none and pictures take two ticks throughout: empty chunks are dropped pictures otherwise, and the first ones
// say nothing of the rest. 1 where every tick has a picture, or too few are read to tell.
export async function aviPictureTicks(
	read: ReadAt,
	movi: ByteRange,
	stream: AviStream,
	index: number,
	sps: AvcSps | null
): Promise<number> {
	const gaps = await pictureGaps(read, movi, index)

	if (gaps.length < MIN_PICTURE_GAPS) {
		return 1
	}

	const middle = [...gaps].sort((a, b) => a - b)[gaps.length >> 1] ?? 1

	if (middle === 1) {
		return 1
	}

	// A dropped picture's gap is left out; spacings that alternate around a fraction are averaged.
	const usual = gaps.filter(gap => Math.abs(gap - middle) <= middle / 2)
	const measured = usual.reduce((sum, gap) => sum + gap, 0) / usual.length
	const near = (ticks: number): boolean => Math.abs(ticks - measured) <= measured * FRAME_SECONDS_TOLERANCE
	const stated = sps === null || sps.frameSeconds === null || stream.scale === 0 ? 0 : (sps.frameSeconds * stream.rate) / stream.scale

	if (stream.rate > stream.scale * MAX_PICTURE_RATE) {
		return near(stated) ? stated : measured
	}

	// Pictures on consecutive ticks, where that is no rounding of the usual spacing, come at the header's rate.
	if (gaps.includes(1) && !usual.includes(1)) {
		return 1
	}

	if (near(stated)) {
		return stated
	}

	const doubled = near(2) && gaps.length >= MIN_DOUBLED_GAPS && usual.length >= gaps.length * MIN_DOUBLED_SHARE

	return doubled && sps !== null && sps.frameSeconds === null ? 2 : 1
}

export interface AviLists {
	hdrl: ByteRange | null
	movi: ByteRange | null
	// The idx1 chunk's data, when one follows the movi list.
	idx1: ByteRange | null
}

// The hdrl and movi lists among the top-level chunks, by their headers alone, and the idx1 chunk after movi unless
// `idx1` is false (the header after movi usually sits in a block the caller would not otherwise read).
export async function aviLists(read: ReadAt, size: number, { idx1 = true }: { idx1?: boolean } = {}): Promise<AviLists> {
	const riff = await read(4, 4)
	const riffEnd = Math.min(size, 8 + (riff === null ? 0 : uint32le(riff, 0)))
	const found: AviLists = { hdrl: null, movi: null, idx1: null }

	for (let at = 12, count = 0; at + 12 <= riffEnd && at < HEAD_BYTES && count < MAX_SCANNED_CHUNKS; count++) {
		const header = await read(at, 12)

		if (header === null) {
			break
		}

		const size = uint32le(header, 4)
		const list = ascii(header, 0, 4) === "LIST" ? ascii(header, 8, 12) : null
		const range = { start: at + 12, end: at + 8 + size }

		if (list === "hdrl") {
			found.hdrl ??= range
		} else if (list === "movi") {
			found.movi ??= range
		}

		if (found.hdrl !== null && found.movi !== null) {
			break
		}

		at += 8 + size + (size & 1)
	}

	const movi = idx1 ? found.movi : null
	const after = movi === null ? null : movi.end + ((movi.end - movi.start) & 1)
	const next = after === null || after + 8 > size ? null : await read(after, 8)

	if (after !== null && next !== null && ascii(next, 0, 4) === "idx1") {
		found.idx1 = { start: after + 8, end: Math.min(size, after + 8 + uint32le(next, 4)) }
	}

	return found
}

export interface AviHeader {
	// avih's dwFlags.
	flags: number
	streams: AviStream[]
}

// The streams an hdrl list's data (`bytes`) declares, in order.
export function parseAviHeader(bytes: Uint8Array): AviHeader {
	const header = chunks(bytes, 0, bytes.length)
	const avih = header.find(chunk => chunk.id === "avih")
	const streams: AviStream[] = []

	for (const list of header) {
		if (list.list === "strl" && streams.length < MAX_STREAMS) {
			const stream = readStream(bytes, list)

			if (stream !== null) {
				streams.push(stream)
			}
		}
	}

	return { flags: avih === undefined ? 0 : uint32le(bytes, avih.start + 12), streams }
}

// The duration is the picture stream's length over its rate (audio's when there is no picture). The index is
// "idx" when the header says an idx1 follows the movi list or a stream has an OpenDML super index.
export async function walkAvi(source: BlockSource, result: ParsedContainer): Promise<void> {
	const read: ReadAt = (start, length) => readBytes(source, start, length)
	// Bytes of a block already downloaded, never a new one.
	const resident: ReadAt = async (start, length) => {
		const block = await source.residentBlock(start)
		const offset = start % BLOCK_BYTES

		return block === null ? null : block.subarray(offset, offset + length)
	}
	const { hdrl, movi } = await aviLists(read, source.size, { idx1: false })

	result.index = "none"

	if (hdrl === null) {
		result.partial = true

		return
	}

	const hdrlEnd = Math.min(hdrl.end, source.size, hdrl.start + HEAD_BYTES)
	const { flags, streams } = parseAviHeader(await readBytes(source, hdrl.start, Math.max(0, hdrlEnd - hdrl.start)))

	result.tracksFound = hdrl.end <= hdrlEnd
	result.partial = !result.tracksFound
	result.index = (flags & AVIF_HASINDEX) !== 0 || streams.some(stream => stream.superIndex !== null) ? "idx" : "none"

	let firstAudio = true
	let timing: AviStream | null = null

	for (const [index, stream] of streams.entries()) {
		if (stream.video !== null) {
			const avc = stream.video.codec === "h264" ? await aviAvcParameters(read, movi, stream, index) : null
			const ticks = movi === null ? 1 : await aviPictureTicks(resident, movi, stream, index, avc?.sps ?? null)
			const fps = stream.scale > 0 ? boundedFps(stream.rate / (stream.scale * ticks)) : null

			result.tracks.push({
				kind: "video",
				enabled: true,
				video: {
					...stream.video,
					...(avc === null ? {} : { codecString: avcConfigCodecString("avc1", avc.sps) }),
					...(fps === null ? {} : { fps })
				}
			})
			timing ??= stream
		} else if (stream.audio !== null) {
			result.tracks.push({
				kind: "audio",
				enabled: true,
				audio: { id: index, ...stream.audio, lang: null, name: stream.name, def: firstAudio, forced: false, commentary: false },
				config: stream.strf
			})
			firstAudio = false
		}
	}

	timing ??= streams.find(stream => stream.audio !== null) ?? null

	const span = timing === null || timing.rate === 0 ? null : (timing.length * timing.scale) / timing.rate

	result.durationSec = span === null || span <= 0 || !Number.isFinite(span) ? null : seconds(span)
}
