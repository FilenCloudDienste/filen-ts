import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { BufferSource, CustomSource, EncodedPacketSink, Input, type EncodedPacket, type InputTrack } from "mediabunny"
import { AVI } from "@/lib/media/demux/aviDemuxer"
import { avcNalUnits } from "@/lib/media/demux/avcTimeline"
import { parseAvcSps } from "@filen/shared/videos"

// h264-bframes-mp3.avi: ffmpeg's AVI writer (idx1), 2 s of 64x36 H.264 at 25 fps with B-frames (decode order I P B B
// B ...) and a key picture every 12, and 16 kbit/s MP3 at 22.05 kHz. The writer leaves one empty picture chunk in the
// first GOP, so frame 12's slot is empty and the last picture shows at frame 50, as ffmpeg itself times them.
const FIXTURE = readFileSync(join(__dirname, "fixtures", "demux", "h264-bframes-mp3.avi"))
const FRAME = 0.04

const encoder = new TextEncoder()

function defined<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) {
		throw new Error("missing")
	}

	return value
}

async function sinkOf(track: Promise<InputTrack | null>): Promise<EncodedPacketSink> {
	return new EncodedPacketSink(defined(await track))
}

async function all(sink: EncodedPacketSink): Promise<EncodedPacket[]> {
	const packets: EncodedPacket[] = []

	for await (const packet of sink.packets()) {
		packets.push(packet)
	}

	return packets
}

function inputOf(bytes: Uint8Array, reads: [number, number][] = []): Input {
	return new Input({
		formats: [AVI],
		source: new CustomSource({
			getSize: () => bytes.length,
			read: (start, end) => {
				reads.push([start, end])

				return bytes.slice(start, end)
			},
			maxCacheSize: 0,
			prefetchProfile: "none"
		})
	})
}

describe("AVI demuxer over a real file", () => {
	it("names H.264 from its parameter sets and MP3 from its format", async () => {
		const input = new Input({ formats: [AVI], source: new BufferSource(FIXTURE) })
		const video = defined(await input.getPrimaryVideoTrack())
		const audio = defined(await input.getPrimaryAudioTrack())

		expect(await input.getFormat()).toBe(AVI)
		expect(await video.getCodec()).toBe("avc")
		expect(await video.getDecoderConfig()).toMatchObject({ codedWidth: 64, codedHeight: 36 })
		expect((await video.getDecoderConfig())?.codec).toMatch(/^avc1\./)
		expect(await audio.getCodec()).toBe("mp3")
		// Numbered among the audio tracks, as the probe's audio list is, not by the stream's place in the file.
		expect([video.number, audio.number]).toEqual([1, 1])
		expect(await audio.getSampleRate()).toBe(22050)
		expect(await input.getDurationFromMetadata()).toBeCloseTo(2, 1)
	})

	it("gives B-frames their presentation times from picture order counts", async () => {
		const input = new Input({ formats: [AVI], source: new BufferSource(FIXTURE) })
		const video = await all(await sinkOf(input.getPrimaryVideoTrack()))
		const times = video.map(packet => Math.round(packet.timestamp / FRAME))

		expect(video).toHaveLength(50)
		expect(video[0]?.type).toBe("key")
		// Decode order I P B B B: the P picture shows fourth.
		expect(times.slice(0, 5)).toEqual([0, 4, 1, 2, 3])
		expect([...times].sort((a, b) => a - b)).toEqual(Array.from({ length: 51 }, (_, i) => i).filter(frame => frame !== 12))
		expect(video.filter(packet => packet.type === "key").map(packet => Math.round(packet.timestamp / FRAME))).toEqual([
			0, 13, 25, 37, 49
		])
	})

	it("re-frames MP3 one frame per packet, in time order", async () => {
		const input = new Input({ formats: [AVI], source: new BufferSource(FIXTURE) })
		const audio = await all(await sinkOf(input.getPrimaryAudioTrack()))

		expect(audio.length).toBeGreaterThan(30)

		for (const [i, packet] of audio.entries()) {
			expect(packet.data[0]).toBe(0xff)

			if (i > 0) {
				expect(packet.timestamp).toBeCloseTo((audio[i - 1]?.timestamp ?? 0) + (audio[i - 1]?.duration ?? 0), 6)
			}
		}
	})

	it("seeks through idx1 to the key picture at or before a time", async () => {
		const input = inputOf(FIXTURE)
		const sink = await sinkOf(input.getPrimaryVideoTrack())
		const key = await sink.getKeyPacket(1.1)

		expect(key?.timestamp).toBeCloseTo(1, 6)
		expect(key?.type).toBe("key")
		expect(Math.round(defined(await sink.getPacket(1.3)).timestamp / FRAME)).toBe(Math.round(1.28 / FRAME))
	})
})

// ── The real file's streams, laid out as other writers do ──

function u32(bytes: Uint8Array, at: number): number {
	return new DataView(bytes.buffer, bytes.byteOffset).getUint32(at, true)
}

function indexOf(bytes: Uint8Array, id: string): number {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).indexOf(id)
}

// The fixture without its index, its sound and its one empty chunk, its picture stream counted in `pad` ticks a picture
// with empty chunks for the ticks between (a stream copy at a finer time base), `extra` after its BITMAPINFOHEADER, each
// picture's bytes as `picture` rewrites them, and picture `i` lasting `spacing(i)` ticks.
function relaid(
	pad: number,
	extra: number[] = [],
	picture: (data: number[]) => number[] = data => data,
	spacing: (i: number) => number = () => pad
): Uint8Array {
	const strhAt = indexOf(FIXTURE, "strh") + 8
	const strfAt = indexOf(FIXTURE, "strf") + 8
	const strh = [...FIXTURE.subarray(strhAt, strhAt + 56)]
	const movi = indexOf(FIXTURE, "movi") + 4
	const moviEnd = movi - 4 + u32(FIXTURE, movi - 8)
	const chunks: number[][] = []
	let pictures = 0

	strh.splice(24, 4, ...le(u32(FIXTURE, strhAt + 24) * pad, 4))
	strh.splice(32, 4, ...le(u32(FIXTURE, strhAt + 32) * pad, 4))

	for (let at = movi; at + 8 <= moviEnd;) {
		const size = u32(FIXTURE, at + 4)

		if (size > 0 && Buffer.from(FIXTURE.subarray(at, at + 4)).toString() === "00dc") {
			const data = [...FIXTURE.subarray(at + 8, at + 8 + size)]

			chunks.push(chunk("00dc", picture(data)), ...Array.from({ length: spacing(pictures++) - 1 }, () => chunk("00dc", [])))
		}

		at += 8 + size + (size & 1)
	}

	const strf = [...le(40 + extra.length, 4), ...FIXTURE.subarray(strfAt + 4, strfAt + 40), ...extra]
	const riff = [
		...encoder.encode("AVI "),
		...list("hdrl", chunk("avih", le(0, 56)), list("strl", chunk("strh", strh), chunk("strf", strf))),
		...list("movi", ...chunks)
	]

	return Uint8Array.from([...encoder.encode("RIFF"), ...le(riff.length, 4), ...riff])
}

// The NAL units of an Annex B picture.
function nalsOf(data: number[]): number[][] {
	return [...avcNalUnits(Uint8Array.from(data), null)].map(nal => [...nal])
}

const nalType = (nal: number[]): number => (nal[0] ?? 0) & 0x1f

function parameterSets(): { sps: number[]; pps: number[] } {
	const movi = indexOf(FIXTURE, "movi")
	const first = movi + indexOf(FIXTURE.subarray(movi), "00dc")
	const nals = nalsOf([...FIXTURE.subarray(first + 8, first + 8 + u32(FIXTURE, first + 4))])

	return { sps: defined(nals.find(nal => nalType(nal) === 7)), pps: defined(nals.find(nal => nalType(nal) === 8)) }
}

// Fields as a slice header or parameter set codes them (null marks an Exp-Golomb value), the stop bit after them.
function coded(header: number, ...fields: [value: number, bits: number | null][]): number[] {
	const bits = fields.map(([value, width]) => {
		const code = (width === null ? value + 1 : value).toString(2)

		return width === null ? "0".repeat(code.length - 1) + code : code.padStart(width, "0")
	})
	const text = `${bits.join("")}1`

	return [
		header,
		...Array.from({ length: Math.ceil(text.length / 8) }, (_, i) => parseInt(text.slice(i * 8, i * 8 + 8).padEnd(8, "0"), 2))
	]
}

const annexB = (...nals: number[][]): number[] => nals.flatMap(nal => [0, 0, 0, 1, ...nal])

async function picturesOf(bytes: Uint8Array): Promise<EncodedPacket[]> {
	return all(await sinkOf(new Input({ formats: [AVI], source: new BufferSource(bytes) }).getPrimaryVideoTrack()))
}

describe("AVI demuxer over a stream copy", () => {
	it("times pictures by their spacing where empty chunks pad a finer time base", async () => {
		const plain = await picturesOf(relaid(1))
		const padded = await picturesOf(relaid(24))

		expect(padded).toHaveLength(50)

		for (const [i, packet] of padded.entries()) {
			expect(packet.timestamp).toBeCloseTo(defined(plain[i]).timestamp, 6)
			expect(packet.duration).toBeCloseTo(FRAME, 6)
		}
	})

	it("keeps the header's rate, and no group's pace, where only the first pictures are missing some between them", async () => {
		const plain = (await picturesOf(relaid(1))).map(packet => packet.timestamp)
		// Pictures dropped before each of the first thirty, more than half of them all; none after.
		const spacing = (i: number): number => (i < 30 ? 3 : 1)
		const thinned = await picturesOf(relaid(1, [], undefined, spacing))
		const byOutput = [...thinned.keys()].sort((a, b) => defined(plain[a]) - defined(plain[b]))
		let tick = 0
		let latest = -1

		expect(thinned).toHaveLength(50)

		// The nth chunk's slot is that of the nth picture shown.
		for (const [n, i] of byOutput.entries()) {
			const packet = defined(thinned[i])

			expect(packet.duration).toBeCloseTo(FRAME, 6)
			expect(packet.timestamp, String(n)).toBeGreaterThan(latest)

			if (packet.type === "key") {
				expect(packet.timestamp, String(n)).toBeCloseTo(tick * FRAME, 6)
			}

			// A picture ahead of its B pictures comes before the chunks that say how far: no more than those late.
			expect(Math.abs(packet.timestamp - tick * FRAME), String(n)).toBeLessThan(6.5 * FRAME)
			latest = packet.timestamp
			tick += spacing(n)
		}
	})

	it("shows pictures in their order where later ones come faster than the first", async () => {
		const plain = (await picturesOf(relaid(1))).map(packet => packet.timestamp)

		for (const fast of [6, 12]) {
			const sped = await picturesOf(relaid(24, [], undefined, i => (i < 30 ? 24 : fast)))
			const byOutput = [...sped.keys()].sort((a, b) => defined(plain[a]) - defined(plain[b]))
			let backwards = 0

			for (const [n, i] of byOutput.entries()) {
				if (n > 0 && defined(sped[i]).timestamp <= defined(sped[defined(byOutput[n - 1])]).timestamp) {
					backwards++
				}
			}

			// Once in each key picture's group, whose first pictures come before a decode time that shows the pace.
			expect(backwards, String(fast)).toBeLessThanOrEqual(2)
		}
	})

	it("times pictures by a header's rate of twice theirs, with an SPS that states none", async () => {
		const { poc } = defined(parseAvcSps(Uint8Array.from(parameterSets().sps)))
		// Main, 64x48, without a VUI.
		const untimed = [
			0x67,
			77,
			0,
			10,
			...coded(
				0,
				[0, null],
				[poc.log2MaxFrameNum - 4, null],
				[0, null],
				[poc.log2MaxPocLsb - 4, null],
				[4, null],
				[0, 1],
				[3, null],
				[2, null],
				[1, 1],
				[1, 1],
				[0, 1],
				[0, 1]
			).slice(1)
		]
		const picture = (data: number[]): number[] => annexB(...nalsOf(data).map(nal => (nalType(nal) === 7 ? untimed : nal)))
		const plain = await picturesOf(relaid(1))
		// Rounded times leave gaps of one tick and of three.
		const doubled = await picturesOf(relaid(2, [], picture, i => [2, 2, 1, 3][i % 4] ?? 2))

		expect(doubled).toHaveLength(50)

		for (const [i, packet] of doubled.entries()) {
			expect(packet.duration).toBeCloseTo(FRAME, 6)
			expect(Math.abs(packet.timestamp - defined(plain[i]).timestamp), String(i)).toBeLessThan(0.75 * FRAME)
		}
	})

	it("times pictures that come in output order by their own ticks, however uneven", async () => {
		const SPACING = [20, 20, 300, 300, 24, 1]
		const { sps } = parameterSets()
		const { poc } = defined(parseAvcSps(Uint8Array.from(sps)))
		// Baseline, 64x48, picture order count type 2: output order is decode order, whatever pictures are left out.
		const inOrderSps = [
			0x67,
			66,
			0,
			10,
			...coded(0, [0, null], [0, null], [2, null], [1, null], [0, 1], [3, null], [2, null], [1, 1], [1, 1], [0, 1], [0, 1]).slice(1)
		]
		let since = 0
		const isKey = (data: number[]): boolean => nalsOf(data).some(nal => nalType(nal) === 5)
		const files = [
			// Order counts one frame apart, in either unit, under an SPS that allows reordering.
			...[1, 2].map(unit => (data: number[]): number[] => {
				since = isKey(data) ? 0 : since + 1

				return since === 0
					? data
					: annexB(coded(0x41, [0, null], [0, null], [0, null], [since, poc.log2MaxFrameNum], [since * unit, poc.log2MaxPocLsb]))
			}),
			// Frame numbers two apart.
			(data: number[]): number[] => {
				since = isKey(data) ? 0 : since + 1

				return since === 0
					? annexB(inOrderSps, coded(0x65, [0, null], [7, null], [0, null], [0, 4], [0, null]))
					: annexB(coded(0x41, [0, null], [0, null], [0, null], [(since * 2) % 16, 4]))
			}
		]

		for (const [i, picture] of files.entries()) {
			since = 0

			const times = (await picturesOf(relaid(24, [], picture, n => SPACING[n % SPACING.length] ?? 1))).map(packet => packet.timestamp)
			let tick = 0

			expect(times, String(i)).toHaveLength(50)

			for (const [n, time] of times.entries()) {
				expect(time, `${String(i)} ${String(n)}`).toBeCloseTo(tick / 600, 6)
				tick += SPACING[n % SPACING.length] ?? 1
			}
		}
	})

	it("counts order counts one a frame, once a picture shows they do, as Apple's encoders write them", async () => {
		// Each group's order counts in decode order: a key picture, then P pictures with three B pictures before them.
		const RANKS = [0, 4, 2, 1, 3, 8, 6, 5, 7, 11, 10, 9]
		const { poc } = defined(parseAvcSps(Uint8Array.from(parameterSets().sps)))
		let i = 0
		const picture = (data: number[]): number[] => {
			const rank = RANKS[i++ % RANKS.length] ?? 0

			return rank === 0
				? data
				: annexB(coded(0x41, [0, null], [0, null], [0, null], [1, poc.log2MaxFrameNum], [rank, poc.log2MaxPocLsb]))
		}
		const pictures = await picturesOf(relaid(24, [], picture))

		// The first group's opening pictures come before one that tells.
		for (const [n, packet] of [...pictures.entries()].slice(12)) {
			const group = Math.floor(n / 12) * 12

			expect(Math.round(packet.timestamp / FRAME), String(n)).toBe(group + (RANKS[n - group] ?? 0))
		}
	})

	it("reads H.264 whose parameter sets only the stream format holds, as an avcC or Annex B", async () => {
		const { sps, pps } = parameterSets()
		const annexB = [0, 0, 0, 1, ...sps, 0, 0, 0, 1, ...pps]
		const avcC = [1, ...sps.slice(1, 4), 0xff, 0xe1, ...le(sps.length, 2).reverse(), ...sps, 1, ...le(pps.length, 2).reverse(), ...pps]
		const bare = (data: number[]): number[][] => nalsOf(data).filter(nal => nalType(nal) !== 7 && nalType(nal) !== 8)
		const plain = await picturesOf(relaid(1))
		const files = [
			relaid(24, avcC, data => bare(data).flatMap(nal => [...le(nal.length, 4).reverse(), ...nal])),
			relaid(24, annexB, data => bare(data).flatMap(nal => [0, 0, 0, 1, ...nal])),
			// Extra data that holds no parameter sets: the pictures carry them.
			relaid(24, [0, 0, 0, 0])
		]

		for (const [i, file] of files.entries()) {
			const video = defined(await new Input({ formats: [AVI], source: new BufferSource(file) }).getPrimaryVideoTrack())
			const config = defined(await video.getDecoderConfig())

			expect(await video.getCodec(), String(i)).toBe("avc")
			expect(config.description === undefined, String(i)).toBe(i !== 0)
			expect(
				(await picturesOf(file)).map(packet => Math.round(packet.timestamp / FRAME)),
				String(i)
			).toEqual(plain.map(packet => Math.round(packet.timestamp / FRAME)))
		}
	})
})

// ── A synthetic OpenDML file ──

function le(value: number, bytes: number): number[] {
	return Array.from({ length: bytes }, (_, i) => Math.floor(value / 256 ** i) & 0xff)
}

function chunk(id: string, data: number[]): number[] {
	return [...encoder.encode(id), ...le(data.length, 4), ...data, ...(data.length % 2 === 1 ? [0] : [])]
}

function list(type: string, ...children: number[][]): number[] {
	return chunk("LIST", [...encoder.encode(type), ...children.flat()])
}

const FRAMES = 50
const KEY_EVERY = 10
// PCM, 8 kHz mono 16-bit: two chunks of 160 samples per picture.
const AUDIO_CHUNK = 320

// A super index of one stream: its standard indexes' positions, sizes and durations.
function superIndex(stream: string, entries: [number, number, number][]): number[] {
	return chunk("indx", [
		...le(4, 2),
		0,
		0,
		...le(entries.length, 4),
		...encoder.encode(stream),
		...le(0, 12),
		...entries.flatMap(([offset, size, duration]) => [...le(offset, 8), ...le(size, 4), ...le(duration, 4)])
	])
}

function standardIndex(id: string, stream: string, base: number, entries: [number, number, boolean][]): number[] {
	return chunk(id, [
		...le(2, 2),
		0,
		1,
		...le(entries.length, 4),
		...encoder.encode(stream),
		...le(base, 8),
		...le(0, 4),
		...entries.flatMap(([offset, size, key]) => [...le(offset, 4), ...le(size + (key ? 0 : 0x80000000), 4)])
	])
}

function openDml(): Uint8Array {
	// Built twice: the first pass finds where everything lands, the second writes the indexes with those positions.
	let layout: { video: number[]; audio: number[]; ix: number[] } = { video: [], audio: [], ix: [0, 0, 0] }
	let bytes: number[] = []

	for (let pass = 0; pass < 2; pass++) {
		const strh = (type: string, scale: number, rate: number, length: number, sampleSize: number) =>
			chunk("strh", [
				...encoder.encode(type),
				...le(0, 4),
				...le(0, 12),
				...le(scale, 4),
				...le(rate, 4),
				...le(0, 4),
				...le(length, 4),
				...le(0, 8),
				...le(sampleSize, 4),
				...le(0, 8)
			])
		const videoIndex = superIndex("00dc", [
			[layout.ix[0] ?? 0, 32 + 8 * 25, 25],
			[layout.ix[1] ?? 0, 32 + 8 * 25, 25]
		])
		const audioIndex = superIndex("01wb", [[layout.ix[2] ?? 0, 32 + 8 * FRAMES * 2, FRAMES * 2 * 160]])
		const hdrl = list(
			"hdrl",
			chunk("avih", [...le(40000, 4), ...le(0, 8), ...le(0, 4), ...le(0, 40)]),
			list(
				"strl",
				strh("vids", 1, 25, FRAMES, 0),
				chunk("strf", [
					...le(40, 4),
					...le(64, 4),
					...le(36, 4),
					...le(1, 2),
					...le(24, 2),
					...encoder.encode("XVID"),
					...le(0, 20)
				]),
				videoIndex
			),
			list(
				"strl",
				strh("auds", 1, 8000, FRAMES * 320, 2),
				chunk("strf", [...le(1, 2), ...le(1, 2), ...le(8000, 4), ...le(16000, 4), ...le(2, 2), ...le(16, 2)]),
				audioIndex
			)
		)
		const head = [...encoder.encode("AVI "), ...hdrl]
		// RIFF id and size, then the head ("AVI " included), then the movi list's id, size and type.
		const moviStart = 8 + head.length + 12
		const body: number[] = []
		const video: number[] = []
		const audio: number[] = []

		for (let frame = 0; frame < FRAMES; frame++) {
			video.push(moviStart + body.length)
			body.push(...chunk("00dc", [frame, ...new Array<number>(15).fill(frame)]))

			for (let half = 0; half < 2; half++) {
				audio.push(moviStart + body.length)
				body.push(...chunk("01wb", new Array<number>(AUDIO_CHUNK).fill(frame)))
			}
		}

		const movi = list("movi", ...[body])
		const ixStart = 8 + head.length + movi.length
		const ix0 = standardIndex(
			"ix00",
			"00dc",
			0,
			video.slice(0, 25).map((at, i) => [at + 8, 16, i % KEY_EVERY === 0])
		)
		const ix1 = standardIndex(
			"ix00",
			"00dc",
			0,
			video.slice(25).map((at, i) => [at + 8, 16, (i + 25) % KEY_EVERY === 0])
		)
		const ix2 = standardIndex(
			"ix01",
			"01wb",
			0,
			audio.map(at => [at + 8, AUDIO_CHUNK, true])
		)

		layout = { video, audio, ix: [ixStart, ixStart + ix0.length, ixStart + ix0.length + ix1.length] }

		const riff = [...head, ...movi, ...ix0, ...ix1, ...ix2]

		bytes = [...encoder.encode("RIFF"), ...le(riff.length, 4), ...riff]
	}

	return Uint8Array.from(bytes)
}

describe("AVI demuxer over an OpenDML index", () => {
	it("seeks through the standard index covering a time, and times audio by its byte count", async () => {
		const bytes = openDml()
		const input = inputOf(bytes)
		const video = await sinkOf(input.getPrimaryVideoTrack())
		const audio = await sinkOf(input.getPrimaryAudioTrack())
		const picture = defined(await video.getPacket(1.5))

		expect(picture.timestamp).toBeCloseTo(1.48, 6)
		expect(picture.data[0]).toBe(37)

		const sound = defined(await audio.getPacket(1.5))

		expect(sound.timestamp).toBeCloseTo(1.5, 6)
		expect(sound.data[0]).toBe(37)
		expect((await video.getNextPacket(picture))?.timestamp).toBeCloseTo(1.52, 6)
	})

	it("seeks with no more than three reads once open: the standard index, the run of chunks there, the picture", async () => {
		const reads: [number, number][] = []
		const input = inputOf(openDml(), reads)
		const video = await sinkOf(input.getPrimaryVideoTrack())

		await video.getFirstPacket()

		const opened = reads.length

		expect((await video.getKeyPacket(1.5))?.timestamp).toBeCloseTo(1.48, 6)
		expect(reads.length - opened).toBeLessThanOrEqual(3)
	})

	it("survives truncation", async () => {
		const bytes = openDml()

		for (const end of [12, 40, 200, 600, bytes.length - 100]) {
			const input = new Input({ formats: [AVI], source: new BufferSource(bytes.slice(0, end)) })
			const tracks = await input.getTracks().catch(() => [])

			for (const track of tracks) {
				await all(new EncodedPacketSink(track)).catch(() => [])
			}
		}
	})
})

describe("AVI demuxer over a large MP3 chunk", () => {
	it("keeps every frame of a chunk holding more frames than a unit has parts", async () => {
		const FRAME_COUNT = 4200
		// MPEG-1 layer III, 32 kbit/s at 44.1 kHz: 104-byte frames of 1152 samples.
		const frame = [0xff, 0xfb, 0x10, 0x00, ...new Array<number>(100).fill(0)]
		const strh = chunk("strh", [
			...encoder.encode("auds"),
			...le(0, 4),
			...le(0, 12),
			...le(1152, 4),
			...le(44100, 4),
			...le(0, 4),
			...le(FRAME_COUNT, 4),
			...le(0, 8),
			...le(0, 4),
			...le(0, 8)
		])
		const strf = chunk("strf", [...le(0x55, 2), ...le(2, 2), ...le(44100, 4), ...le(4000, 4), ...le(1, 2), ...le(0, 2)])
		const hdrl = list("hdrl", chunk("avih", [...le(0, 4), ...le(0, 8), ...le(0, 4), ...le(0, 40)]), list("strl", strh, strf))
		const movi = list("movi", chunk("00wb", Array.from({ length: FRAME_COUNT }, () => frame).flat()))
		const riff = [...encoder.encode("AVI "), ...hdrl, ...movi]
		const input = new Input({
			formats: [AVI],
			source: new BufferSource(Uint8Array.from([...encoder.encode("RIFF"), ...le(riff.length, 4), ...riff]))
		})
		const packets = await all(await sinkOf(input.getPrimaryAudioTrack()))
		const seconds = packets.reduce((sum, packet) => sum + packet.duration, 0)

		expect(packets.length).toBeGreaterThan(4000)
		expect(seconds).toBeCloseTo((FRAME_COUNT * 1152) / 44100, 3)
		expect(packets.reduce((sum, packet) => sum + packet.data.length, 0)).toBe(FRAME_COUNT * frame.length)
	})
})

describe("AVI demuxer over a long all-intra idx1", () => {
	it("seeks through a key index it thinned past its cap, reading only around the target after the index", async () => {
		// Two hours and sixteen minutes of 25 fps pictures, every one a key picture, as 200-byte chunks under idx1: far
		// more than reading forward to a time in the middle would take.
		const COUNT = 25 * 8200
		const PICTURE = 200
		const strh = chunk("strh", [
			...encoder.encode("vids"),
			...le(0, 4),
			...le(0, 12),
			...le(1, 4),
			...le(25, 4),
			...le(0, 4),
			...le(COUNT, 4),
			...le(0, 8),
			...le(0, 4),
			...le(0, 8)
		])
		const strf = chunk("strf", [
			...le(40, 4),
			...le(64, 4),
			...le(36, 4),
			...le(1, 2),
			...le(24, 2),
			...encoder.encode("XVID"),
			...le(0, 20)
		])
		const head = [...encoder.encode("AVI "), ...list("hdrl", chunk("avih", le(0, 56)), list("strl", strh, strf))]
		const moviHeader = 12
		const moviBody = COUNT * (8 + PICTURE)
		const total = head.length + moviHeader + moviBody + 8 + COUNT * 16
		const bytes = new Uint8Array(8 + total)
		const view = new DataView(bytes.buffer)
		bytes.set([...encoder.encode("RIFF"), ...le(total, 4), ...head], 0)

		let at = 8 + head.length

		bytes.set([...encoder.encode("LIST"), ...le(4 + moviBody, 4), ...encoder.encode("movi")], at)

		at += moviHeader

		for (let frame = 0; frame < COUNT; frame++) {
			bytes.set(encoder.encode("00dc"), at)
			view.setUint32(at + 4, PICTURE, true)
			view.setUint16(at + 8, frame & 0xffff, true)
			at += 8 + PICTURE
		}

		bytes.set([...encoder.encode("idx1"), ...le(COUNT * 16, 4)], at)
		at += 8

		for (let frame = 0; frame < COUNT; frame++, at += 16) {
			bytes.set(encoder.encode("00dc"), at)
			view.setUint32(at + 4, 0x10, true)
			view.setUint32(at + 8, 4 + frame * (8 + PICTURE), true)
			view.setUint32(at + 12, PICTURE, true)
		}

		const reads: [number, number][] = []
		const sink = await sinkOf(inputOf(bytes, reads).getPrimaryVideoTrack())
		const key = defined(await sink.getKeyPacket(5000.5))

		const moviStart = 8 + head.length + moviHeader
		const chunkAt = (frame: number): number => moviStart + frame * (8 + PICTURE)

		expect(key.timestamp).toBeCloseTo(5000.48, 6)
		// Past 8192 positions the index keeps one every two seconds: reading starts at the even second, not at the
		// picture an index of every key picture would name.
		expect(reads.some(([start]) => start === chunkAt(125_000))).toBe(true)
		expect(reads.some(([start]) => start === chunkAt(125_012))).toBe(false)
		expect(new DataView(key.data.buffer, key.data.byteOffset).getUint16(0, true)).toBe(Math.round(key.timestamp * 25) & 0xffff)

		const idx1Start = 8 + head.length + moviHeader + moviBody
		const outsideIndex = reads.filter(([start]) => start < idx1Start).reduce((sum, [start, end]) => sum + end - start, 0)

		expect(outsideIndex).toBeLessThan(1024 * 1024)
	})
})

// ── Files written by hand: sound cut anywhere, and several segments ──

interface FileChunk {
	id: string
	data: Uint8Array
}

const audioStrl = (tag: number, scale: number, rate: number, sampleSize: number, ...index: number[][]): number[] =>
	list(
		"strl",
		chunk("strh", [
			...encoder.encode("auds"),
			...le(0, 16),
			...le(scale, 4),
			...le(rate, 4),
			...le(0, 4),
			...le(0xffff, 4),
			...le(0, 8),
			...le(sampleSize, 4),
			...le(0, 8)
		]),
		chunk("strf", [...le(tag, 2), ...le(6, 2), ...le(48000, 4), ...le(rate, 4), ...le(1, 2), ...le(0, 2)]),
		...index
	)

const videoStrl = (length: number, ...index: number[][]): number[] =>
	list(
		"strl",
		chunk("strh", [
			...encoder.encode("vids"),
			...le(0, 16),
			...le(1, 4),
			...le(25, 4),
			...le(0, 4),
			...le(length, 4),
			...le(0, 8),
			...le(0, 4),
			...le(0, 8)
		]),
		chunk("strf", [...le(40, 4), ...le(64, 4), ...le(36, 4), ...le(1, 2), ...le(24, 2), ...encoder.encode("XVID"), ...le(0, 20)]),
		...index
	)

function join8(...parts: (Uint8Array | number[])[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
	let at = 0

	for (const part of parts) {
		out.set(part, at)
		at += part.length
	}

	return out
}

// One RIFF segment, and where its chunks' headers are in it; `after` follows its movi list.
function segment(type: "AVI " | "AVIX", head: number[], chunks: FileChunk[], after: number[] = []): { bytes: Uint8Array; at: number[] } {
	const parts: Uint8Array[] = []
	const at: number[] = []
	const moviStart = 12 + head.length + 12
	let length = 0

	for (const { id, data } of chunks) {
		at.push(moviStart + length)
		parts.push(join8(encoder.encode(id), le(data.length, 4), data, data.length % 2 === 1 ? [0] : []))
		length += parts.at(-1)?.length ?? 0
	}

	const body = 4 + head.length + 12 + length + after.length

	return {
		bytes: join8(
			encoder.encode("RIFF"),
			le(body, 4),
			encoder.encode(type),
			head,
			encoder.encode("LIST"),
			le(4 + length, 4),
			encoder.encode("movi"),
			...parts,
			after
		),
		at
	}
}

const headerList = (...strls: number[][]): number[] => list("hdrl", chunk("avih", le(0, 56)), ...strls)

function cut(stream: Uint8Array, size: number, id: string): FileChunk[] {
	return Array.from({ length: Math.ceil(stream.length / size) }, (_, i) => ({ id, data: stream.subarray(i * size, (i + 1) * size) }))
}

// 448 kbit/s AC-3 at 48 kHz: 1792-byte frames of 32 ms, each with a sync word and a plausible header inside.
function ac3Frames(count: number): Uint8Array[] {
	return Array.from({ length: count }, (_, i) => {
		const frame = new Uint8Array(1792).fill(1 + (i % 250))

		frame.set([0x0b, 0x77, 0, 0, 0x1e, 0x40])
		frame.set([0x0b, 0x77, 0, 0, 0x10, 0x40], 700)

		return frame
	})
}

// DTS cores at 48 kHz: 1006-byte frames of 512 samples, each with an extension substream of `extension` bytes.
function dtsUnits(count: number, extension: number): Uint8Array[] {
	return Array.from({ length: count }, (_, i) => {
		const unit = new Uint8Array(1006 + extension).fill(1 + (i % 100))
		// Sync; normal frame, no CRC, 16 blocks; the frame's size; two channels, 48 kHz.
		const header = ["1", "11111", "0", "0001111", "00001111101101", "000010", "1101"].join("").padEnd(96, "0")

		unit.set([0x7f, 0xfe, 0x80, 0x01])
		unit.set(
			Array.from({ length: 12 }, (_, byte) => parseInt(header.slice(byte * 8, byte * 8 + 8), 2)),
			4
		)

		return unit
	})
}

async function soundOf(bytes: Uint8Array): Promise<EncodedPacket[]> {
	return all(await sinkOf(new Input({ formats: [AVI], source: new BufferSource(bytes) }).getPrimaryAudioTrack()))
}

// Every unit once, in order, back to back in time.
function expectUnits(packets: EncodedPacket[], units: Uint8Array[], seconds: number, label: string): void {
	expect(packets, label).toHaveLength(units.length)

	for (const [i, packet] of packets.entries()) {
		expect(Buffer.compare(packet.data, defined(units[i])), `${label}, unit ${String(i)}`).toBe(0)
		expect(packet.timestamp, `${label}, unit ${String(i)}`).toBeCloseTo(i * seconds, 3)
	}
}

describe("AVI demuxer over AC-3 and DTS", () => {
	const ac3File = (units: Uint8Array[], size: number): Uint8Array =>
		segment("AVI ", headerList(audioStrl(0x2000, 1, 56000, 1)), cut(join8(...units), size, "00wb")).bytes

	it("gives AC-3 a frame a packet, to the last one, wherever the chunks are cut", async () => {
		const frames = ac3Frames(400)

		// A picture's worth, half a second, less than a frame, one frame, several.
		for (const size of [2240, 28000, 1000, 1792, 1792 * 3]) {
			expectUnits(await soundOf(ac3File(frames, size)), frames, 0.032, String(size))
		}
	})

	it("keeps a DTS core and its extension substream in one packet, to the last one, wherever the chunks are cut", async () => {
		for (const extension of [0, 700]) {
			const units = dtsUnits(500, extension)
			const rate = ((1006 + extension) * 48000) / 512

			for (const size of [2240, 1006 + extension, 28000]) {
				const strl = audioStrl(0x2001, 1000, Math.round(rate * 1000), 1)
				const { bytes } = segment("AVI ", headerList(strl), cut(join8(...units), size, "00wb"))

				expectUnits(await soundOf(bytes), units, 512 / 48000, `${String(extension)} ${String(size)}`)
			}
		}
	})

	it("starts at a real frame after a seek into the middle of one", async () => {
		const frames = ac3Frames(4000)
		const chunks = cut(join8(...frames), 2240, "00wb")
		const idx1 = chunk(
			"idx1",
			chunks.flatMap((entry, i) => [...encoder.encode("00wb"), ...le(0x10, 4), ...le(4 + i * 2248, 4), ...le(entry.data.length, 4)])
		)
		const { bytes } = segment("AVI ", headerList(audioStrl(0x2000, 1, 56000, 1)), chunks)
		const input = new Input({ formats: [AVI], source: new BufferSource(join8(bytes, idx1)) })
		const sink = await sinkOf(input.getPrimaryAudioTrack())
		let packet = await sink.getPacket(100)

		for (let i = 0; i < 40; i++) {
			const { data, timestamp } = defined(packet)
			const index = Math.round(timestamp / 0.032)

			// The first is timed by its chunk, less than a frame early.
			expect([data.length, data[0], data[1], data[4]], String(i)).toEqual([1792, 0x0b, 0x77, 0x1e])
			expect([index % 250, (index + 1) % 250], String(i)).toContain(defined(data[10]) - 1)
			packet = await sink.getNextPacket(defined(packet))
		}
	})

	it("passes chunks whole where they hold no header known here", async () => {
		// Byte-swapped AC-3.
		const chunks = ac3Frames(100).map(frame => frame.map((_, i) => frame[i ^ 1] ?? 0))
		const { bytes } = segment(
			"AVI ",
			headerList(audioStrl(0x2000, 1536, 48000, 0)),
			chunks.map(data => ({ id: "00wb", data }))
		)

		expectUnits(await soundOf(bytes), chunks, 0.032, "swapped")
	})

	it("gives a packet a chunk where each holds one frame and a few bytes more", async () => {
		// E-AC-3 at 48 kHz: a 1024-byte independent frame and its 512-byte dependent one.
		const eac3 = Array.from({ length: 300 }, (_, i) => {
			const unit = new Uint8Array(1536).fill(1 + (i % 100))

			unit.set([0x0b, 0x77, 0x01, 0xff, 0x3f, 0x80])
			unit.set([0x0b, 0x77, 0x40, 0xff, 0x3f, 0x80], 1024)

			return unit
		})

		for (const frames of [ac3Frames(300), eac3]) {
			for (const padding of [1, 2, 8, 14, 15, 16, 40]) {
				const chunks = frames.map(frame => join8(frame, new Uint8Array(padding)))
				const { bytes } = segment(
					"AVI ",
					headerList(audioStrl(0x2000, 1536, 48000, 0)),
					chunks.map(data => ({ id: "00wb", data }))
				)

				// More than a header's length after the first frame says nothing about it: the chunks pass whole.
				expectUnits(await soundOf(bytes), padding < 16 ? frames : chunks, 0.032, `padding ${String(padding)}`)
			}
		}
	})

	it("holds no chunk back past the one that shows it starts no frame, however many come", async () => {
		// Every chunk opens with a header stating 1792 bytes that other data follows, one chunk or three later.
		for (const size of [1000, 590]) {
			const chunks = Array.from({ length: 5000 }, (_, i) => {
				const data = new Uint8Array(size).fill(1 + (i % 250))

				data.set([0x0b, 0x77, 0, 0, 0x1e, 0x40])

				return data
			})
			const { bytes } = segment(
				"AVI ",
				headerList(audioStrl(0x2000, 1536, 48000, 0)),
				chunks.map(data => ({ id: "00wb", data }))
			)

			expectUnits(await soundOf(bytes), chunks, 0.032, String(size))
		}
	})
})

describe("AVI demuxer over several segments", () => {
	const PER_SEGMENT = 40
	const SEGMENTS = 3
	const FRAME_COUNT = PER_SEGMENT * SEGMENTS
	// 40 ms of sound a picture: never a whole number of its 32 ms frames, so segments end inside one.
	const sound = ac3Frames((FRAME_COUNT * 40) / 32)
	const SOUND_CHUNK = 2240

	// A picture (keys every 10) of 9000 bytes and its sound, a segment at a time, an index list after each movi list.
	function file(superIndexes: boolean): { bytes: Uint8Array; ends: number[] } {
		const stream = join8(...sound)
		const chunks = Array.from({ length: FRAME_COUNT }, (_, i): FileChunk[] => [
			{ id: "00dc", data: new Uint8Array(9000).fill(i) },
			{ id: "01wb", data: stream.subarray(i * SOUND_CHUNK, (i + 1) * SOUND_CHUNK) }
		])
		let index: [number[], number[]] = [[], []]
		let bytes: Uint8Array = new Uint8Array()
		let ends: number[] = []

		// The second pass has the positions the first one found.
		for (let pass = 0; pass < 2; pass++) {
			const head = headerList(
				videoStrl(FRAME_COUNT, ...(superIndexes ? [superIndexOf(index[0], 1)] : [])),
				audioStrl(0x2000, 1, 56000, 1, ...(superIndexes ? [superIndexOf(index[1], SOUND_CHUNK)] : []))
			)

			bytes = new Uint8Array()
			ends = []
			index = [[], []]

			for (let i = 0; i < SEGMENTS; i++) {
				const own = chunks.slice(i * PER_SEGMENT, (i + 1) * PER_SEGMENT).flat()
				const start = bytes.length
				const { at } = segment(i === 0 ? "AVI " : "AVIX", i === 0 ? head : [], own)
				const entries = (stream: number): [number, number, boolean][] =>
					at.flatMap((position, n) =>
						n % 2 === stream
							? [[start + position + 8, own[n]?.data.length ?? 0, stream === 1 || ((n >> 1) + i * PER_SEGMENT) % 10 === 0]]
							: []
					)
				const ix = [standardIndex("ix00", "00dc", 0, entries(0)), standardIndex("ix01", "01wb", 0, entries(1))]
				const { bytes: part } = segment(i === 0 ? "AVI " : "AVIX", i === 0 ? head : [], own, ix.flat())

				bytes = join8(bytes, part)
				ends.push(bytes.length)
				index[0].push(bytes.length - (ix[0]?.length ?? 0) - (ix[1]?.length ?? 0))
				index[1].push(bytes.length - (ix[1]?.length ?? 0))
			}
		}

		return { bytes, ends }
	}

	const superIndexOf = (positions: number[], ticks: number): number[] =>
		superIndex(
			"00dc",
			Array.from({ length: SEGMENTS }, (_, i) => [positions[i] ?? 0, 32 + 8 * PER_SEGMENT, PER_SEGMENT * ticks])
		)

	it("reads on through every segment, sound cut by a segment's end included", async () => {
		const { bytes } = file(true)
		const pictures = await picturesOf(bytes)

		expect(pictures.map(packet => packet.data[0])).toEqual(Array.from({ length: FRAME_COUNT }, (_, i) => i))
		expect(pictures.map(packet => Math.round(packet.timestamp * 25))).toEqual(Array.from({ length: FRAME_COUNT }, (_, i) => i))
		expectUnits(await soundOf(bytes), sound, 0.032, "segments")
	})

	it("seeks into a later segment, by its index or by reading on, and plays to the end from there", async () => {
		for (const indexed of [true, false]) {
			const input = inputOf(file(indexed).bytes)
			const sink = await sinkOf(input.getPrimaryVideoTrack())
			let packet = await sink.getKeyPacket(4.2)

			expect(packet?.data[0], String(indexed)).toBe(105)
			expect(packet?.timestamp).toBeCloseTo(4.2, 6)

			for (let i = 106; i < FRAME_COUNT; i++) {
				packet = await sink.getNextPacket(defined(packet))
				expect(packet?.data[0]).toBe(i)
			}

			expect(await sink.getNextPacket(defined(packet))).toBeNull()

			const heard = defined(await (await sinkOf(input.getPrimaryAudioTrack())).getPacket(4.5))

			expect(Buffer.compare(heard.data, defined(sound[Math.round(heard.timestamp / 0.032)]))).toBe(0)
		}
	})

	it("looks for a segment only once the ones before it are used up", async () => {
		const { bytes, ends } = file(true)
		const reads: [number, number][] = []
		const video = await sinkOf(inputOf(bytes, reads).getPrimaryVideoTrack())

		await video.getFirstPacket()
		expect(reads.every(([, end]) => end <= defined(ends[0]))).toBe(true)
	})

	// A seek aborts the reads under way and goes on with the same reader.
	it("looks for a segment again after a read of its headers failed", async () => {
		const { bytes, ends } = file(false)

		// The segment's own header, and that of its movi list.
		for (const read of [12, 24]) {
			let failing = true
			const input = new Input({
				formats: [AVI],
				source: new CustomSource({
					getSize: () => bytes.length,
					read: (start, end) => {
						if (failing && end === defined(ends[0]) + read) {
							failing = false

							throw new Error("aborted")
						}

						return bytes.slice(start, end)
					},
					maxCacheSize: 0,
					prefetchProfile: "none"
				})
			})
			const sink = await sinkOf(input.getPrimaryVideoTrack())

			await sink.getFirstPacket()
			await expect(sink.getKeyPacket(4.2)).rejects.toThrow("aborted")
			expect(failing).toBe(false)

			expect((await sink.getKeyPacket(4.2))?.data[0]).toBe(105)
			expect((await all(sink)).map(packet => packet.data[0])).toEqual(Array.from({ length: FRAME_COUNT }, (_, i) => i))
		}
	})

	it("plays the part there is of a last segment cut short", async () => {
		const { bytes, ends } = file(true)
		const pictures = await picturesOf(bytes.slice(0, defined(ends[1]) + 100_000))

		expect(pictures.length).toBeGreaterThan(PER_SEGMENT * 2 + 5)
		expect(pictures.length).toBeLessThan(FRAME_COUNT)
	})
})

describe("AVI demuxer over an idx1 with wrong positions", () => {
	// A minute of 25 fps pictures, one in fifty marked a key picture, each with its sound after it: far more bytes than are
	// read forward rather than jumped over. idx1 names each chunk `shift(entry)` bytes off.
	const COUNT = 60 * 25
	const KEY_FRAMES = 50

	function shifted(shift: (entry: number) => number): Uint8Array {
		const chunks = Array.from({ length: COUNT * 2 }, (_, i) => ({
			id: i % 2 === 0 ? "00dc" : "01wb",
			data: new Uint8Array(i % 2 === 0 ? 8192 : 64).fill(1 + ((i >> 1) % 250))
		}))
		let offset = 4
		const idx1 = chunk(
			"idx1",
			chunks.flatMap(({ id, data }, i) => {
				const at = offset + shift(i)

				offset += 8 + data.length

				return [...encoder.encode(id), ...le(i % (2 * KEY_FRAMES) === 0 ? 0x10 : 0, 4), ...le(at, 4), ...le(data.length, 4)]
			})
		)

		return segment("AVI ", headerList(videoStrl(COUNT), audioStrl(1, 1, 25, 0)), chunks, idx1).bytes
	}

	it.each([
		["every one", () => 4],
		["one key picture's", (entry: number) => (entry === 2 * 30 * 25 ? 1000 : 0)],
		["a stretch of them", (entry: number) => (entry >= 2 * 20 * 25 && entry < 2 * 40 * 25 ? 1000 : 0)]
	])("finds the picture and its sound with %s wrong, in any order of seeks", async (_, shift) => {
		const bytes = shifted(shift)

		for (const seconds of [
			[30.5, 40.5, 50.5],
			[50.5, 30.5, 44.5, 58.5],
			[34.5, 30.5, 30.5, 58.5, 10.5]
		]) {
			const input = inputOf(bytes)
			const video = await sinkOf(input.getPrimaryVideoTrack())
			const audio = await sinkOf(input.getPrimaryAudioTrack())

			for (const second of seconds) {
				const label = `${String(second)} of ${seconds.join(", ")}`
				const key = defined(await video.getKeyPacket(second))

				expect(key.timestamp, label).toBeCloseTo(second - 0.02, 6)
				expect((await audio.getPacket(key.timestamp))?.timestamp, label).toBeCloseTo(key.timestamp, 6)

				// The packets read on from there leave none out.
				let packet = key

				for (let i = 1; i <= 100 && Math.round(key.timestamp * 25) + i < COUNT; i++) {
					packet = defined(await video.getNextPacket(packet))
					expect(packet.timestamp, label).toBeCloseTo(key.timestamp + i / 25, 6)
				}
			}
		}
	})
})
