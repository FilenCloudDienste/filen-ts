import { describe, expect, it } from "vitest"
import { aviLists, BLOCK_BYTES, BlockSource, bytesReadRange, probeVideo, readBytes, type VideoProbe } from "@filen/shared/videos"

const encoder = new TextEncoder()

function concat(...parts: (Uint8Array | number[])[]): Uint8Array {
	const arrays = parts.map(part => (part instanceof Uint8Array ? part : Uint8Array.from(part)))
	const out = new Uint8Array(arrays.reduce((sum, part) => sum + part.length, 0))
	let offset = 0

	for (const part of arrays) {
		out.set(part, offset)
		offset += part.length
	}

	return out
}

function text(value: string): Uint8Array {
	return encoder.encode(value)
}

function le(value: number, bytes: number): number[] {
	return Array.from({ length: bytes }, (_, i) => Math.floor(value / 256 ** i) & 0xff)
}

function be(value: number, bytes: number): number[] {
	return le(value, bytes).reverse()
}

function f64(value: number): number[] {
	const bytes = new Uint8Array(8)

	new DataView(bytes.buffer).setFloat64(0, value)

	return [...bytes]
}

async function probe(bytes: Uint8Array, maxBlockReads = 4): Promise<VideoProbe | null> {
	return probeVideo(new BlockSource(bytes.length, bytesReadRange(bytes), { maxBlockReads }), "card")
}

// x264 High@L3.1: its SPS, and the avcC holding it.
const SPS = [
	0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9, 0x40, 0x50, 0x05, 0xbb, 0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0x00,
	0xf1, 0x83, 0x19, 0x60
]
const PPS = [0x68, 0xef, 0x89, 0xcb]
const AVCC = [0x01, 0x64, 0x00, 0x1f, 0xff, 0xe1, ...be(SPS.length, 2), ...SPS, 0x01, ...be(PPS.length, 2), ...PPS]

// Main profile, 64x48, no VUI: no timing.
const UNTIMED_SPS = [0x67, 0x4d, 0x00, 0x0a, 0xf4, 0x23, 0xc8]
const UNTIMED_AVCC = [0x01, 0x4d, 0x00, 0x0a, 0xff, 0xe1, ...be(UNTIMED_SPS.length, 2), ...UNTIMED_SPS, 0x01, ...be(PPS.length, 2), ...PPS]

// ── AVI ──

function riffChunk(id: string, data: Uint8Array | number[]): Uint8Array {
	const body = data instanceof Uint8Array ? data : Uint8Array.from(data)

	return concat(text(id), le(body.length, 4), body, body.length % 2 === 1 ? [0] : [])
}

function riffList(type: string, ...children: Uint8Array[]): Uint8Array {
	return riffChunk("LIST", concat(text(type), ...children))
}

function strh(type: string, handler: string, scale: number, rate: number, length: number): Uint8Array {
	return riffChunk(
		"strh",
		concat(text(type), text(handler), new Uint8Array(12), le(scale, 4), le(rate, 4), le(0, 4), le(length, 4), new Uint8Array(20))
	)
}

function bitmapInfo(fourcc: string, width: number, height: number): number[] {
	return [...le(40, 4), ...le(width, 4), ...le(height, 4), ...le(1, 2), ...le(24, 2), ...text(fourcc), ...new Array<number>(20).fill(0)]
}

function waveFormat(tag: number, channels: number, rate: number, extra: number[] = []): number[] {
	return [...le(tag, 2), ...le(channels, 2), ...le(rate, 4), ...le(0, 4), ...le(0, 2), ...le(16, 2), ...le(extra.length, 2), ...extra]
}

function avi(video: string, withSps: boolean, flags = 0x10, junk = 0, idx1: Uint8Array | null = null): Uint8Array {
	const avih = riffChunk("avih", concat(le(40000, 4), new Uint8Array(8), le(flags, 4), new Uint8Array(40)))
	const hdrl = riffList(
		"hdrl",
		avih,
		riffList("strl", strh("vids", video, 1, 25, 250), riffChunk("strf", bitmapInfo(video, 640, 360))),
		riffList(
			"strl",
			strh("auds", "\0\0\0\0", 1, 48000, 480000),
			riffChunk("strf", waveFormat(0x55, 2, 48000)),
			riffChunk("strn", text("Commentary\0"))
		)
	)
	const picture = withSps ? [0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, ...SPS, 0, 0, 0, 1, ...PPS] : [0, 0, 0, 1, 0x65, 0x88]
	const movi = riffList(
		"movi",
		riffChunk("01wb", new Uint8Array(32)),
		riffChunk("00dc", picture),
		...(junk > 0 ? [riffChunk("JUNK", new Uint8Array(junk))] : [])
	)
	const body = concat(text("AVI "), hdrl, movi, ...(idx1 === null ? [] : [riffChunk("idx1", idx1)]))

	return concat(text("RIFF"), le(body.length, 4), body)
}

// A picture stream alone, its BITMAPINFOHEADER followed by `extra`, one chunk per entry of `chunks`.
function pictureAvi(video: string, extra: number[], chunks: number[][], rate = 25): Uint8Array {
	const strf = [...le(40 + extra.length, 4), ...bitmapInfo(video, 640, 360).slice(4), ...extra]
	const hdrl = riffList(
		"hdrl",
		riffChunk("avih", new Uint8Array(56)),
		riffList("strl", strh("vids", video, 1, rate, chunks.length), riffChunk("strf", strf))
	)
	const body = concat(text("AVI "), hdrl, riffList("movi", ...chunks.map(chunk => riffChunk("00dc", chunk))))

	return concat(text("RIFF"), le(body.length, 4), body)
}

describe("probeVideo — AVI", () => {
	it("reads the stream headers, an in-band SPS and the index flag", async () => {
		expect(await probe(avi("H264", true))).toMatchObject({
			container: "avi",
			durationSec: 10,
			index: "idx",
			video: { codec: "h264", fourcc: "H264", codecString: "avc1.64001f", w: 640, h: 360 },
			audio: [{ id: 1, codec: "mp3", codecString: "mp4a.6B", ch: 2, rate: 48000, name: "Commentary", def: true }],
			partial: false
		})
	})

	it("names MPEG-4 Part 2 and leaves an H.264 stream without an SPS unnamed by string", async () => {
		expect((await probe(avi("XVID", false, 0)))?.video).toMatchObject({ codec: "mpeg4", codecString: null })
		expect(await probe(avi("XVID", false, 0))).toMatchObject({ index: "none" })
		expect((await probe(avi("avc1", false)))?.video).toMatchObject({ codec: "h264", codecString: null })
	})

	it("reads only the head block for a card, and the idx1 after movi only when asked", async () => {
		const file = avi("H264", true, 0x10, 2 * BLOCK_BYTES, new Uint8Array(32))
		const read = bytesReadRange(file)
		const reads: number[] = []
		const source = new BlockSource(
			file.length,
			(start, end) => {
				reads.push(start)

				return read(start, end)
			},
			{ maxBlockReads: 4 }
		)

		expect(await probeVideo(source, "card")).toMatchObject({ index: "idx", video: { codecString: "avc1.64001f" } })
		expect(reads).toEqual([0])

		const lists = await aviLists((start, length) => readBytes(source, start, length), file.length)

		expect(lists.idx1).toEqual({ start: file.length - 32, end: file.length })
	})

	it("names H.264 from the parameter sets its stream format holds, before those in band", async () => {
		const lengthPrefixed = [0, 0, 0, 2, 0x65, 0x88]
		const annexB = [0, 0, 0, 1, ...SPS, 0, 0, 0, 1, ...PPS]

		expect((await probe(pictureAvi("avc1", AVCC, [lengthPrefixed])))?.video).toMatchObject({
			codec: "h264",
			codecString: "avc1.64001f"
		})
		expect((await probe(pictureAvi("H264", annexB, [[0, 0, 0, 1, 0x65, 0x88]])))?.video?.codecString).toBe("avc1.64001f")
		// Extra data without an SPS leaves the pictures' own to name it.
		expect((await probe(pictureAvi("H264", [0, 0, 0, 0], [[...annexB, 0, 0, 0, 1, 0x65, 0x88]])))?.video?.codecString).toBe(
			"avc1.64001f"
		)
		expect((await probe(pictureAvi("H264", [0, 0, 0, 0], [[0, 0, 0, 1, 0x65, 0x88]])))?.video?.codecString).toBeNull()
	})

	it("reads the frame rate of a stream padded with empty chunks from its pictures' spacing", async () => {
		// A stream copy at 600 ticks a second: a picture every 24, the ticks between them empty chunks.
		const padded = (count: number, step: (picture: number) => number): number[][] =>
			Array.from({ length: count }, (_, i) => [[1, 2, 3], ...Array.from({ length: step(i) - 1 }, () => [])]).flat()
		const fps = async (chunks: number[][], extra: number[] = []): Promise<number | undefined> =>
			(await probe(pictureAvi(extra.length === 0 ? "XVID" : "avc1", extra, chunks, 600)))?.video?.fps

		expect(await fps(padded(10, () => 24))).toBe(25)
		// One dropped picture, and one late one, are not the spacing.
		expect(await fps(padded(10, i => (i === 0 ? 40 : 24)))).toBe(25)
		// A rate that is no whole number of ticks: 24 pictures a second and the SPS saying so.
		expect(await fps(padded(12, i => (i % 6 === 5 ? 26 : 25)))).toBeCloseTo(600 / (301 / 12), 1)
		expect(
			await fps(
				padded(10, i => (i === 3 ? 26 : 25)),
				AVCC
			)
		).toBe(24)
		// Too few pictures to tell a spacing from a dropped one.
		expect(await fps(padded(2, () => 24))).toBe(600)
		expect((await probe(pictureAvi("XVID", [], [[1], [], [2], [3], [4], [5]], 25)))?.video?.fps).toBe(25)
	})

	it("keeps a header's rate that is one for pictures, where the first of them are missing some between them", async () => {
		const spaced = (steps: number[]): number[][] =>
			steps.flatMap(step => [[1, 2, 3], ...Array.from({ length: step - 1 }, (): number[] => [])])
		const fps = async (rate: number, steps: number[], extra: number[] = []): Promise<number | undefined> =>
			(await probe(pictureAvi(extra.length === 0 ? "XVID" : "avc1", extra, spaced(steps), rate)))?.video?.fps
		const thirds = new Array<number>(10).fill(3)

		expect(await fps(30, thirds)).toBe(30)
		// The SPS states 24 frames a second.
		expect(await fps(24, thirds, AVCC)).toBe(24)
		expect(await fps(72, thirds, AVCC)).toBe(24)
		// Every other tick a picture, but for rounding: as the SPS states, or throughout where it states nothing.
		const seconds = new Array<number[]>(8).fill([2, 2, 1, 3]).flat()

		expect(await fps(48, seconds, AVCC)).toBe(24)
		expect(await fps(60, seconds, UNTIMED_AVCC)).toBe(30)
		expect(await fps(60, seconds)).toBe(60)
		expect(await fps(60, seconds.slice(0, 8), UNTIMED_AVCC)).toBe(60)
		expect(await fps(60, [...seconds, 9, 9, 9, 9, 9], UNTIMED_AVCC)).toBe(60)
		expect(await fps(60, thirds, UNTIMED_AVCC)).toBe(60)
		// A picture on the very next tick: the header's rate is theirs, whatever the SPS states.
		expect(await fps(72, [...thirds, 1, 3], AVCC)).toBe(72)
	})

	it("survives truncation", async () => {
		const file = avi("H264", true)

		for (const end of [12, 20, 40, 100, file.length - 10]) {
			await expect(probe(file.slice(0, end))).resolves.not.toThrow()
		}
	})
})

// ── FLV ──

function flvTag(type: number, timestamp: number, data: number[]): number[] {
	return [type, ...be(data.length, 3), ...be(timestamp & 0xffffff, 3), timestamp >>> 24, 0, 0, 0, ...data, ...be(11 + data.length, 4)]
}

function amfString(value: string): number[] {
	return [...be(value.length, 2), ...text(value)]
}

function flv(withMetaData: boolean): Uint8Array {
	const meta = [
		0x02,
		...amfString("onMetaData"),
		0x08,
		...be(4, 4),
		...amfString("duration"),
		0x00,
		...f64(12.5),
		...amfString("width"),
		0x00,
		...f64(640),
		...amfString("height"),
		0x00,
		...f64(360),
		...amfString("keyframes"),
		0x03,
		...amfString("times"),
		0x0a,
		...be(2, 4),
		0x00,
		...f64(0),
		0x00,
		...f64(2),
		...amfString("filepositions"),
		0x0a,
		...be(2, 4),
		0x00,
		...f64(13),
		0x00,
		...f64(400),
		0,
		0,
		0x09,
		0,
		0,
		0x09
	]

	return concat(
		text("FLV"),
		[1, 0x05, ...be(9, 4), 0, 0, 0, 0],
		withMetaData ? flvTag(18, 0, meta) : [],
		flvTag(9, 0, [0x17, 0, 0, 0, 0, ...AVCC]),
		flvTag(8, 0, [0xaf, 0, 0x11, 0x90]),
		flvTag(9, 0, [0x17, 1, 0, 0, 0, 1, 2, 3]),
		flvTag(9, 9_000, [0x27, 1, 0, 0, 0, 1, 2, 3])
	)
}

describe("probeVideo — FLV", () => {
	it("reads onMetaData and the sequence headers", async () => {
		expect(await probe(flv(true))).toMatchObject({
			container: "flv",
			durationSec: 12.5,
			index: "keyframes",
			video: { codec: "h264", codecString: "avc1.64001f", w: 640, h: 360 },
			audio: [{ codec: "aac", codecString: "mp4a.40.2", ch: 2, rate: 48000 }],
			partial: false
		})
	})

	it("times a file without onMetaData by its last tag", async () => {
		expect(await probe(flv(false))).toMatchObject({ durationSec: 9, index: "none", video: { codec: "h264" } })
	})

	it("counts the last tag's time from the first coded one, past the tags that hold no picture or sound", async () => {
		const start = 3_600_000
		const joined = (...coded: number[][]): Promise<VideoProbe | null> =>
			probe(
				concat(
					text("FLV"),
					[1, 0x05, ...be(9, 4), 0, 0, 0, 0],
					flvTag(9, 0, [0x17, 0, 0, 0, 0, ...AVCC]),
					flvTag(8, 0, [0xaf, 0, 0x11, 0x90]),
					// Enhanced RTMP's sequence start and metadata, an end of sequence, a command frame and an empty tag.
					flvTag(9, 0, [0x90, ...text("avc1"), ...AVCC]),
					flvTag(9, 0, [0x94, ...text("avc1"), 1, 2]),
					flvTag(9, 0, [0x17, 2, 0, 0, 0]),
					flvTag(9, 0, [0x57, 0]),
					flvTag(9, 0, []),
					// Enhanced RTMP's sound: its sequence start.
					flvTag(8, 0, [0x90, ...text("Opus"), 1, 2]),
					flvTag(8, 0, []),
					...coded
				)
			)
		const legacy = [0x27, 1, 0, 0, 0, 1, 2, 3]
		const enhanced = [0xa1, ...text("avc1"), 0, 0, 0, 1, 2, 3]

		for (const picture of [legacy, enhanced]) {
			expect(await joined(flvTag(9, start, picture), flvTag(9, start + 20_000, picture))).toMatchObject({ durationSec: 20 })
		}

		expect(await joined(flvTag(8, start, [0xaf, 1, 9]), flvTag(9, start + 20_000, legacy))).toMatchObject({ durationSec: 20 })
		expect(await joined(flvTag(8, start, [0x91, ...text("Opus"), 9]), flvTag(9, start + 20_000, legacy))).toMatchObject({
			durationSec: 20
		})
		// One picture lasts no known time.
		expect(await joined(flvTag(9, start, legacy))).toMatchObject({ durationSec: null, video: { codec: "h264" } })
	})

	it("leaves a file without a stated duration untimed where its end is no whole tag", async () => {
		const file = flv(false)
		const cut = (tail: number[]): Promise<VideoProbe | null> => probe(concat(file, tail))
		// The first bytes of a tag, the last four of which point into the middle of another.
		const inside = [9, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0x27, 1, 9, 9]
		const whole = file.length + inside.length

		expect(await cut([...inside, ...be(whole - 40, 4)])).toMatchObject({ durationSec: null, video: { codec: "h264" } })
		// The last whole tag's start, but not its size.
		expect(await cut([...inside, ...be(whole - (file.length - 4 - 19), 4)])).toMatchObject({ durationSec: null })
		expect(await cut([...inside, 0, 0, 0, 0])).toMatchObject({ durationSec: null })
	})

	it("finds the streams a header's flags leave out, and calls an empty result incomplete", async () => {
		const flagged = (flags: number, bytes: Uint8Array): Uint8Array => {
			const out = bytes.slice()

			out[4] = flags

			return out
		}
		const only = (flags: number, type: number, data: number[]): Uint8Array =>
			concat(text("FLV"), [1, flags, ...be(9, 4), 0, 0, 0, 0], ...Array.from({ length: 40 }, (_, i) => flvTag(type, i * 40, data)))

		for (const flags of [0x00, 0x01, 0x04, 0x05]) {
			expect(await probe(flagged(flags, flv(true)))).toMatchObject({
				video: { codec: "h264", codecString: "avc1.64001f" },
				audio: [{ codec: "aac" }],
				partial: false
			})
		}

		// A stream neither announced nor there leaves the record complete; an announced one that is missing does not.
		expect(await probe(only(0x01, 9, [0x12, 1, 2]))).toMatchObject({ video: { codec: "h263" }, audio: [], partial: false })
		expect(await probe(only(0x04, 8, [0x3f, 0, 0]))).toMatchObject({ video: null, audio: [{ codec: "pcm" }], partial: false })
		expect(await probe(only(0x05, 9, [0x12, 1, 2]))).toMatchObject({ video: { codec: "h263" }, partial: true })
		expect(await probe(only(0x00, 18, [0x02, ...amfString("other")]))).toMatchObject({ video: null, audio: [], partial: true })
	})

	it("names Sorenson H.263 and VP6, which no browser decodes", async () => {
		const file = concat(text("FLV"), [1, 0x01, ...be(9, 4), 0, 0, 0, 0], flvTag(9, 0, [0x12, 1, 2]))

		expect((await probe(file))?.video).toMatchObject({ codec: "h263", codecString: null })
	})

	it("names PCM, and Flash's own ADPCM apart from WAV ADPCM", async () => {
		const sound = (flags: number): Uint8Array => concat(text("FLV"), [1, 0x04, ...be(9, 4), 0, 0, 0, 0], flvTag(8, 0, [flags, 0, 0]))

		expect((await probe(sound(0x3f)))?.audio[0]).toMatchObject({ codec: "pcm", ch: 2, rate: 44100 })
		expect((await probe(sound(0x1f)))?.audio[0]?.codec).toBe("adpcmswf")
	})

	it("survives hostile metadata", async () => {
		const file = flv(true)

		for (const end of [9, 20, 40, 60, 90]) {
			await expect(probe(file.slice(0, end))).resolves.not.toThrow()
		}

		const deep = concat(
			text("FLV"),
			[1, 0x01, ...be(9, 4), 0, 0, 0, 0],
			flvTag(18, 0, [0x02, ...amfString("onMetaData"), ...new Array<number>(64).fill(0x0a)])
		)

		await expect(probe(deep)).resolves.toMatchObject({ container: "flv" })
	})
})

// ── ASF ──

function guid(hex: string): number[] {
	return (hex.match(/../g) ?? []).map(pair => Number.parseInt(pair, 16))
}

function asfObject(id: string, data: number[]): number[] {
	return [...guid(id), ...le(24 + data.length, 8), ...data]
}

function streamProperties(type: string, number: number, specific: number[]): number[] {
	return asfObject("9107dcb7b7a9cf118ee600c00c205365", [
		...guid(type),
		...new Array<number>(16).fill(0),
		...le(0, 8),
		...le(specific.length, 4),
		...le(0, 4),
		...le(number, 2),
		...le(0, 4),
		...specific
	])
}

// x264's SPS for High at level 3.1, Annex B.
const H264_SPS = [
	0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9, 0x40, 0x50, 0x05, 0xbb, 0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03,
	0x03, 0x00, 0xf1, 0x83, 0x19, 0x60
]

function asf(
	withIndex: boolean,
	fourcc = "WMV3",
	payload: number[] = new Array<number>(50).fill(0),
	extraHeaderObjects: number[] = []
): Uint8Array {
	const fileProperties = asfObject("a1dcab8c47a9cf118ee400c00c205365", [
		...new Array<number>(40).fill(0),
		...le(1_230_000_000, 8),
		...le(0, 8),
		...le(3000, 8),
		...le(2, 4),
		...le(0, 12)
	])
	const audio = streamProperties("409e69f84d5bcf11a8fd00805f5c442b", 1, waveFormat(0x161, 2, 44100))
	const video = streamProperties("c0ef19bc4d5bcf11a8fd00805f5c442b", 2, [
		...le(1280, 4),
		...le(720, 4),
		2,
		...le(40, 2),
		...bitmapInfo(fourcc, 1280, 720)
	])
	const children = [...fileProperties, ...video, ...audio, ...extraHeaderObjects]
	const header = asfObject("3026b2758e66cf11a6d900aa0062ce6c", [...le(3, 4), 1, 2, ...children])
	const data = asfObject("3626b2758e66cf11a6d900aa0062ce6c", payload)

	return concat(header, data, withIndex ? asfObject("90080033b1e5cf1189f400a0c90349cb", new Array<number>(8).fill(0)) : [])
}

describe("probeVideo — ASF", () => {
	it("reads the file and stream properties, and finds the simple index", async () => {
		expect(await probe(asf(true))).toMatchObject({
			container: "asf",
			durationSec: 120,
			index: "simple",
			video: { codec: "wmv", fourcc: "WMV3", codecString: null, w: 1280, h: 720 },
			audio: [{ id: 1, codec: "wma", codecString: null, ch: 2, rate: 44100 }],
			partial: false
		})
		expect(await probe(asf(false))).toMatchObject({ index: "none" })
	})

	it("names H.264 by the SPS its first packets carry in band", async () => {
		const file = asf(true, "H264", [...new Array<number>(26).fill(0), ...H264_SPS, ...new Array<number>(40).fill(0)])

		expect(await probe(file)).toMatchObject({ video: { codec: "h264", fourcc: "H264", codecString: "avc1.64001f" } })
	})

	it("survives truncation", async () => {
		const file = asf(true)

		for (const end of [16, 30, 60, 120, file.length - 20]) {
			await expect(probe(file.slice(0, end))).resolves.not.toThrow()
		}
	})
})

// ── MPEG-PS ──

function pts(value: number, marker: number): number[] {
	return [
		(marker << 4) | (Math.floor(value / 2 ** 30) << 1) | 1,
		(value >> 22) & 0xff,
		(((value >> 15) & 0x7f) << 1) | 1,
		(value >> 7) & 0xff,
		((value & 0x7f) << 1) | 1
	]
}

function pack(): number[] {
	return [0, 0, 1, 0xba, 0x44, 0, 4, 0, 4, 1, 0x01, 0x89, 0xc3, 0xf8]
}

function pes(id: number, time: number, payload: number[]): number[] {
	const header = [0x80, 0x80, 5, ...pts(time, 2)]

	return [0, 0, 1, id, ...be(header.length + payload.length, 2), ...header, ...payload]
}

function sequenceHeader(extension: boolean): number[] {
	return [0, 0, 1, 0xb3, 0x2d, 0x02, 0x40, 0x24, 0xff, 0xff, 0xe0, 0x18, ...(extension ? [0, 0, 1, 0xb5, 0x14, 0x8a, 0, 1, 0, 0] : [])]
}

function mpegPs(extension: boolean, length = 0): Uint8Array {
	const head = [
		...pack(),
		...pes(0xe0, 90_000, sequenceHeader(extension)),
		...pes(0xc0, 90_000, [0xff, 0xfd, 0x90, 0x00, 0, 0]),
		...pes(0xbd, 90_000, [0x80, 1, 0, 1, 0x0b, 0x77, 0, 0, 0x14, 0x40, 0xe0, 0])
	]
	const tail = [...pack(), ...pes(0xe0, 90_000 + 90_000 * 60, [0, 0, 1, 0])]
	const out = new Uint8Array(Math.max(length, head.length + tail.length))

	out.set(head)
	out.set(tail, out.length - tail.length)

	return out
}

// Audio alone: one PES of stream `id` per payload.
function audioPs(id: number, payloads: number[][]): Uint8Array {
	return Uint8Array.from(payloads.flatMap((payload, i) => [...pack(), ...pes(id, 90_000 + i * 2160, payload)]))
}

describe("probeVideo — MPEG-PS", () => {
	it("names MPEG-2 video, MPEG audio by layer and AC-3 in private stream 1, and spans the PTS head to tail", async () => {
		const record = await probe(mpegPs(true))

		expect(record).toMatchObject({
			container: "ps",
			durationSec: 60,
			index: "none",
			video: { codec: "mpeg2", w: 720, h: 576 }
		})
		expect(record?.audio.map(({ codec, rate }) => ({ codec, rate }))).toEqual([
			{ codec: "mp2", rate: 44100 },
			{ codec: "ac3", rate: 48000 }
		])
	})

	it("names 16-bit DVD LPCM as PCM, and 20- and 24-bit LPCM as the grouped DVD form", async () => {
		const lpcm = (format: number): Uint8Array =>
			Uint8Array.from([...pack(), ...pes(0xbd, 90_000, [0xa0, 1, 0, 1, 0, format, 0x80, 0, 0, 0, 0])])

		expect((await probe(lpcm(0x01)))?.audio[0]).toMatchObject({ codec: "pcm", ch: 2, rate: 48000 })
		expect((await probe(lpcm(0x81)))?.audio[0]).toMatchObject({ codec: "lpcm", ch: 2 })
		expect((await probe(lpcm(0x41)))?.audio[0]?.codec).toBe("lpcm")
		expect((await probe(lpcm(0xc1)))?.audio[0]?.codec).toBeNull()
	})

	it("tells MPEG-1 video by its missing sequence extension, and reads a tail blocks away", async () => {
		expect((await probe(mpegPs(false, 3 * BLOCK_BYTES)))?.video?.codec).toBe("mpeg1")
		expect(await probe(mpegPs(false, 3 * BLOCK_BYTES))).toMatchObject({ durationSec: 60 })
	})

	it("reads past MPEG-2 slice start codes that share an SPS's low bits to the sequence header", async () => {
		const slices = Array.from({ length: 16 }, (_, i) => [0, 0, 1, i + 1, 0x0a, 0xff, 0xff, 0xff]).flat()
		const file = Uint8Array.from([...pack(), ...pes(0xe0, 90_000, [...slices, ...sequenceHeader(true), 0, 0, 1, 0])])

		expect((await probe(file))?.video).toMatchObject({ codec: "mpeg2", fourcc: "mp2v", w: 720, h: 576 })
	})

	it("finds the first audio frame of a stream cut inside one, however long the frame", async () => {
		// 224 kbit/s at 48 kHz: 672-byte MP2 frames. 448 kbit/s 5.1 at 48 kHz: 1792-byte AC-3 frames.
		const mp2 = [0xff, 0xfd, 0xb4, 0x00, ...new Array<number>(668).fill(0x55)]
		const ac3 = [0x0b, 0x77, 0, 0, 0x1e, 0x40, 0xe1, 0, ...new Array<number>(1784).fill(0x55)]
		const cutAt = (frame: number[], offset: number): number[][] => {
			const bytes = Array.from({ length: 6 }, () => frame)
				.flat()
				.slice(offset)

			return Array.from({ length: Math.ceil(bytes.length / 500) }, (_, i) => bytes.slice(i * 500, (i + 1) * 500))
		}

		// 172 and 292 leave the first header split across two PES packets.
		for (const offset of [0, 64, 172, 174, 400, 671]) {
			expect((await probe(audioPs(0xc0, cutAt(mp2, offset))))?.audio[0], String(offset)).toMatchObject({
				codec: "mp2",
				ch: 2,
				rate: 48000
			})
		}

		for (const offset of [0, 64, 292, 1000, 1290, 1791]) {
			const payloads = cutAt(ac3, offset).map(data => [0x80, 1, 0, 1, ...data])
			const record = await probe(audioPs(0xbd, payloads))

			expect(record?.audio[0], String(offset)).toMatchObject({ codec: "ac3", ch: 6, rate: 48000 })
			expect(record?.partial).toBe(false)
		}
	})

	it("takes an MPEG audio header no second one follows only where nothing else can be told", async () => {
		const lone = [0xff, 0xfd, 0xb4, 0x00]
		const noise = (length: number): number[] => new Array<number>(length).fill(0x55)
		const first = async (bytes: number[]): Promise<string | null | undefined> => (await probe(audioPs(0xc0, [bytes])))?.audio[0]?.codec

		// Data that is no MPEG audio, a sync word somewhere in it.
		expect(await first([...noise(3000), ...lone, ...noise(3000)])).toBeNull()
		// In the first bytes: the stream may end before its second frame, or its frames may state no length.
		expect(await first([...noise(20), ...lone, ...noise(100)])).toBe("mp2")
		expect(await first([0xff, 0xfd, 0x04, 0x00, ...noise(3000)])).toBe("mp2")
		// A false header (layer I) before the stream's real frames.
		const frame = [...lone, ...noise(668)]

		expect(await first([0xff, 0xff, 0x14, 0x00, ...noise(40), ...frame, ...frame, ...frame])).toBe("mp2")
	})

	it("still names a map-less Annex B H.264 stream", async () => {
		const file = Uint8Array.from([
			...pack(),
			...pes(0xe0, 90_000, [0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, ...SPS, 0, 0, 0, 1, ...PPS, 0, 0, 1, 0x65, 0x88])
		])

		expect((await probe(file))?.video).toMatchObject({ codec: "h264", codecString: "avc1.64001f", w: 1280, h: 720 })
	})

	it("finds a sequence header past the first 64 KiB of video payload and across the window's edge", async () => {
		const filler = (length: number): number[] => pes(0xe0, 90_000, new Array<number>(length).fill(0xff))

		for (const lead of [0, 1530]) {
			const file = Uint8Array.from([
				...pack(),
				...Array.from({ length: 32 }, () => filler(2000)).flat(),
				...(lead === 0 ? filler(2000) : []),
				...pes(0xe0, 90_000, [...new Array<number>(lead).fill(0xff), ...sequenceHeader(true), 0, 0, 1, 0])
			])

			expect((await probe(file))?.video).toMatchObject({ codec: "mpeg2", w: 720, h: 576 })
		}
	})

	it("reads a sequence header split across two PES packets", async () => {
		const header = [...sequenceHeader(true), 0, 0, 1, 0]
		const file = Uint8Array.from([...pack(), ...pes(0xe0, 90_000, header.slice(0, 6)), ...pes(0xe0, 90_000, header.slice(6))])

		expect((await probe(file))?.video).toMatchObject({ codec: "mpeg2", w: 720, h: 576 })
	})

	it("reads past a slice whose bytes parse as an SPS with an undefined level or set reserved bits", async () => {
		// Baseline, 16x16 once parsed: level 29 is not in Table A-1, and C3 sets reserved_zero_2bits.
		for (const [constraints, level] of [
			[0xc0, 0x1d],
			[0xc3, 0x1e]
		] as const) {
			const slice = [0, 0, 1, 0x27, 0x42, constraints, level, ...new Array<number>(16).fill(0xff)]
			const file = Uint8Array.from([...pack(), ...pes(0xe0, 90_000, [...slice, ...sequenceHeader(true), 0, 0, 1, 0])])

			expect((await probe(file))?.video).toMatchObject({ codec: "mpeg2", w: 720, h: 576 })
		}
	})

	it("leaves a head that ends inside a sequence header's size fields partial and unnamed, not 0-sized", async () => {
		for (const cut of [4, 5, 7]) {
			const record = await probe(Uint8Array.from([...pack(), ...pes(0xe0, 90_000, sequenceHeader(true).slice(0, cut))]))

			expect(record).toMatchObject({ partial: true, video: { codec: null } })
		}
	})

	it("survives truncation", async () => {
		const file = mpegPs(true)

		for (const end of [4, 14, 20, 40, file.length - 7]) {
			await expect(probe(file.slice(0, end))).resolves.not.toThrow()
		}
	})
})

// ── Frame rate ──

// A header extension holding one extended stream properties object: `stream`'s average time per frame, 100 ns units.
function asfFrameTime(stream: number, frameTime: number): number[] {
	const extended = asfObject("14e68a292226174cb935dae07ee9289c", [
		...new Array<number>(48).fill(0),
		...le(stream, 2),
		...le(0, 2),
		...le(frameTime, 8),
		...le(0, 2),
		...le(0, 2)
	])

	return asfObject("b503bf5f2ea9cf118ee300c00c205365", [...new Array<number>(18).fill(0), ...le(extended.length, 4), ...extended])
}

describe("probeVideo — frame rate", () => {
	it("reads an AVI picture stream's rate over its scale", async () => {
		expect((await probe(avi("XVID", false)))?.video?.fps).toBe(25)
	})

	it("reads FLV's onMetaData framerate, and states none without it", async () => {
		const file = flv(true)
		const withRate = concat(
			text("FLV"),
			[1, 0x05, ...be(9, 4), 0, 0, 0, 0],
			flvTag(18, 0, [
				0x02,
				...amfString("onMetaData"),
				0x08,
				...be(1, 4),
				...amfString("framerate"),
				0x00,
				...f64(29.97),
				0,
				0,
				0x09
			]),
			flvTag(9, 0, [0x17, 0, 0, 0, 0, ...AVCC])
		)

		expect((await probe(withRate))?.video?.fps).toBe(29.97)
		expect((await probe(file))?.video?.fps).toBeUndefined()
	})

	it("reads an ASF picture stream's average time per frame from its extended stream properties", async () => {
		expect((await probe(asf(true, "WMV3", undefined, asfFrameTime(2, 400_000))))?.video?.fps).toBe(25)
		expect((await probe(asf(true, "WMV3", undefined, asfFrameTime(1, 400_000))))?.video?.fps).toBeUndefined()
		expect((await probe(asf(true)))?.video?.fps).toBeUndefined()
	})

	it("reads an MPEG-2 sequence header's frame rate code, and an H.264 SPS's VUI timing in a program stream", async () => {
		expect((await probe(mpegPs(true)))?.video?.fps).toBeCloseTo(30000 / 1001, 6)

		const avc = new Uint8Array([...pack(), ...pes(0xe0, 90_000, [0, 0, 0, 1, ...SPS, 0, 0, 0, 1, ...PPS])])

		// x264's SPS: one tick of 1/48 s, two ticks a frame.
		expect((await probe(avc))?.video).toMatchObject({ codec: "h264", fps: 24 })
	})

	it("drops a rate outside any real picture's", async () => {
		const broken = avi("XVID", false)
		// The picture strh's data starts with its type.
		const strhAt = Buffer.from(broken).indexOf("vids")

		// Its rate over its scale of 1: 0 frames per second.
		broken.set(le(0, 4), strhAt + 24)
		expect((await probe(broken))?.video?.fps).toBeUndefined()
	})
})
