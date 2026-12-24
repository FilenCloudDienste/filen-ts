import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { BufferSource, CustomSource, EncodedPacketSink, Input, type EncodedPacket, type InputTrack } from "mediabunny"
import { ASF } from "@/lib/media/demux/asfDemuxer"
import { MPEG_PS } from "@/lib/media/demux/mpegPsDemuxer"

// Both written by ffmpeg from 2 s of 64x36 H.264 at 25 fps with B-frames (decode order I P B B ...) and a key picture
// every 12: h264-mp3.asf with 16 kbit/s MP3 at 22.05 kHz, its objects timed by decode time only; h264-ac3.vob with
// AC-3 at 48 kHz in private stream 1, several pictures to a PES and a PTS on the first only.
const ASF_FILE = readFileSync(join(__dirname, "fixtures", "demux", "h264-mp3.asf"))
const PS_FILE = readFileSync(join(__dirname, "fixtures", "demux", "h264-ac3.vob"))
const FRAME = 0.04

function defined<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) {
		throw new Error("missing")
	}

	return value
}

async function all(track: Promise<InputTrack | null>): Promise<EncodedPacket[]> {
	const packets: EncodedPacket[] = []

	for await (const packet of new EncodedPacketSink(defined(await track)).packets()) {
		packets.push(packet)
	}

	return packets
}

function frames(packets: EncodedPacket[]): number[] {
	return packets.map(packet => Math.round(packet.timestamp / FRAME))
}

describe("ASF demuxer", () => {
	const input = (): Input => new Input({ formats: [ASF], source: new BufferSource(ASF_FILE) })

	it("names H.264 from its first key picture and MP3 from its format", async () => {
		const file = input()
		const video = defined(await file.getPrimaryVideoTrack())
		const audio = defined(await file.getPrimaryAudioTrack())

		expect(await file.getFormat()).toBe(ASF)
		expect(await video.getCodec()).toBe("avc")
		expect(await video.getDecoderConfig()).toMatchObject({ codedWidth: 64, codedHeight: 36 })
		expect(await audio.getCodec()).toBe("mp3")
		expect(await file.getDurationFromMetadata()).toBeGreaterThan(1.9)
	})

	it("reassembles every picture, timed by picture order count, and every MP3 frame", async () => {
		const video = await all(input().getPrimaryVideoTrack())
		const audio = await all(input().getPrimaryAudioTrack())
		const times = frames(video)

		expect(video).toHaveLength(50)
		expect(times.slice(0, 4)).toEqual([0, 3, 1, 2])
		expect(new Set(times).size).toBe(50)
		expect(video[0]?.type).toBe("key")
		expect(audio.length).toBeGreaterThan(30)
		expect(audio.every(packet => packet.data[0] === 0xff)).toBe(true)
	})

	it("finds the key picture at or before a time", async () => {
		const sink = new EncodedPacketSink(defined(await input().getPrimaryVideoTrack()))
		const key = defined(await sink.getKeyPacket(1.1))

		expect(key.type).toBe("key")
		expect(key.timestamp).toBeLessThanOrEqual(1.1)
		expect(key.timestamp).toBeGreaterThan(0.4)
	})

	it("survives truncation", async () => {
		for (const end of [16, 40, 400, 3000, ASF_FILE.length - 100]) {
			const file = new Input({ formats: [ASF], source: new BufferSource(ASF_FILE.subarray(0, end)) })

			for (const track of await file.getTracks().catch(() => [])) {
				await all(Promise.resolve(track)).catch(() => [])
			}
		}
	})
})

describe("MPEG program stream demuxer", () => {
	const input = (): Input => new Input({ formats: [MPEG_PS], source: new BufferSource(PS_FILE) })

	it("names H.264 and AC-3", async () => {
		const file = input()
		const video = defined(await file.getPrimaryVideoTrack())
		const audio = defined(await file.getPrimaryAudioTrack())

		expect(await file.getFormat()).toBe(MPEG_PS)
		expect(await video.getCodec()).toBe("avc")
		expect(await video.getDecoderConfig()).toMatchObject({ codedWidth: 64, codedHeight: 36 })
		expect(await audio.getCodec()).toBe("ac3")
		expect(await audio.getSampleRate()).toBe(48000)
		expect(await file.getDurationFromMetadata()).toBeGreaterThan(1.5)
	})

	it("cuts the pictures apart however they were packed, timed from the PTS and picture order counts", async () => {
		const video = await all(input().getPrimaryVideoTrack())
		const times = frames(video)

		expect(video).toHaveLength(50)
		expect(new Set(times).size).toBe(50)
		expect(Math.max(...times) - Math.min(...times)).toBe(49)
		expect(video[0]?.type).toBe("key")
		expect(video.every(packet => packet.data[0] === 0 && packet.data[1] === 0)).toBe(true)
	})

	it("cuts AC-3 into its frames, 32 ms apart", async () => {
		const audio = await all(input().getPrimaryAudioTrack())

		expect(audio.length).toBeGreaterThan(55)

		for (const [i, packet] of audio.entries()) {
			expect([packet.data[0], packet.data[1]]).toEqual([0x0b, 0x77])

			if (i > 0) {
				expect(packet.timestamp - (audio[i - 1]?.timestamp ?? 0)).toBeCloseTo(0.032, 6)
			}
		}
	})

	it("survives truncation", async () => {
		for (const end of [4, 14, 100, 2048, PS_FILE.length - 100]) {
			const file = new Input({ formats: [MPEG_PS], source: new BufferSource(PS_FILE.subarray(0, end)) })

			for (const track of await file.getTracks().catch(() => [])) {
				await all(Promise.resolve(track)).catch(() => [])
			}
		}
	})
})

// ── E-AC-3 with dependent substreams, in packs built by hand ──

function ptsField(value: number): number[] {
	return [
		0x21 | (Math.floor(value / 2 ** 30) << 1),
		(value >> 22) & 0xff,
		(((value >> 15) & 0x7f) << 1) | 1,
		(value >> 7) & 0xff,
		((value & 0x7f) << 1) | 1
	]
}

// An MPEG-2 pack header, then a private stream 1 PES of AC-3 sub-stream 0x80 holding `data`, with a PTS.
function privatePack(pts: number, data: number[]): number[] {
	const header = [0x80, 0x80, 5, ...ptsField(pts)]
	const payload = [0x80, 1, 0, 1, ...data]
	const length = header.length + payload.length

	return [0, 0, 1, 0xba, 0x44, 0, 4, 0, 4, 1, 0x01, 0x89, 0xc3, 0xf8, 0, 0, 1, 0xbd, length >> 8, length & 0xff, ...header, ...payload]
}

// A 64-byte E-AC-3 frame at 48 kHz, six blocks of 256 samples, 5.1 (bsid 16): an independent one, or a dependent one
// (stream type 1) carrying the channels past 5.1.
function eac3Frame(dependent: boolean): number[] {
	const frame = new Array<number>(64).fill(0)

	frame.splice(0, 6, 0x0b, 0x77, dependent ? 0x40 : 0x00, 31, (3 << 4) | (7 << 1) | 1, 16 << 3)

	return frame
}

describe("MPEG program stream demuxer over E-AC-3 with dependent substreams", () => {
	it("keeps each independent frame with its dependent one in one packet, 32 ms apart", async () => {
		const unit = [...eac3Frame(false), ...eac3Frame(true)]
		const bytes = Uint8Array.from(Array.from({ length: 10 }, (_, i) => privatePack(90_000 + i * 2 * 2880, [...unit, ...unit])).flat())
		const audio = await all(new Input({ formats: [MPEG_PS], source: new BufferSource(bytes) }).getPrimaryAudioTrack())

		expect(audio.length).toBeGreaterThanOrEqual(18)

		for (const [i, packet] of audio.entries()) {
			expect(packet.data.length).toBe(128)
			expect(packet.data[2]).toBe(0x00)
			expect(packet.data[66]).toBe(0x40)

			if (i > 0) {
				expect(packet.timestamp - (audio[i - 1]?.timestamp ?? 0)).toBeCloseTo(0.032, 6)
			}
		}
	})
})

describe("MPEG program stream demuxer over sound cut inside a frame", () => {
	it("names the MP3 stream by its first whole frame, past the cut one", async () => {
		// MPEG-1 layer III, 320 kbit/s at 48 kHz: 960-byte frames of 24 ms, the first one's first 100 bytes missing.
		const frame = [0xff, 0xfb, 0xe4, 0x00, ...new Array<number>(956).fill(0x55)]
		const sound = Array.from({ length: 20 }, () => frame)
			.flat()
			.slice(100)
		const packs: number[] = []

		for (let at = 0; at < sound.length; at += 960) {
			const data = sound.slice(at, at + 960)
			const header = [0x80, 0x80, 5, ...ptsField(90_000 + (at / 960) * 2160)]
			const length = header.length + data.length

			packs.push(0, 0, 1, 0xba, 0x44, 0, 4, 0, 4, 1, 0x01, 0x89, 0xc3, 0xf8, 0, 0, 1, 0xc0, length >> 8, length & 0xff)
			packs.push(...header, ...data)
		}

		const file = new Input({ formats: [MPEG_PS], source: new BufferSource(Uint8Array.from(packs)) })
		const track = defined(await file.getPrimaryAudioTrack())

		expect(await track.getCodec()).toBe("mp3")
		expect(await track.getSampleRate()).toBe(48000)
		expect((await all(Promise.resolve(track))).length).toBeGreaterThanOrEqual(18)
	})
})

// x264 High@L3.1's SPS and PPS, Annex B.
const SPS_NAL = [
	0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9, 0x40, 0x50, 0x05, 0xbb, 0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0x00,
	0xf1, 0x83, 0x19, 0x60
]
const PPS_NAL = [0x68, 0xef, 0x89, 0xcb]

// A video PES of stream E0, with a PTS or without.
function videoPack(pts: number | null, data: number[]): number[] {
	const header = pts === null ? [0x80, 0x00, 0] : [0x80, 0x80, 5, ...ptsField(pts)]
	const length = header.length + data.length

	return [0, 0, 1, 0xba, 0x44, 0, 4, 0, 4, 1, 0x01, 0x89, 0xc3, 0xf8, 0, 0, 1, 0xe0, length >> 8, length & 0xff, ...header, ...data]
}

describe("MPEG program stream demuxer over a large picture", () => {
	it("assembles a picture spread over thousands of PES in linear time", async () => {
		const PES_COUNT = 4000
		const filler = new Array<number>(2000).fill(0x55)
		const idr = [0, 0, 0, 1, ...SPS_NAL, 0, 0, 0, 1, ...PPS_NAL, 0, 0, 0, 1, 0x65, 0x88, ...filler]
		const packs = [videoPack(90_000, idr)]

		for (let i = 1; i < PES_COUNT; i++) {
			packs.push(videoPack(null, filler))
		}

		packs.push(videoPack(90_000 + 3600, [0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, 0x65, 0x88, 0x84]))
		packs.push(videoPack(90_000 + 7200, [0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, 0x65, 0x88, 0x84]))

		const bytes = Uint8Array.from(packs.flat())
		const started = performance.now()
		const file = new Input({ formats: [MPEG_PS], source: new BufferSource(bytes) })
		const first = await new EncodedPacketSink(defined(await file.getPrimaryVideoTrack())).getFirstPacket()

		expect(first?.data.length).toBeGreaterThan(PES_COUNT * filler.length)
		expect(performance.now() - started).toBeLessThan(3000)
	})
})

describe("MPEG program stream demuxer over a stream that ends before the file does", () => {
	it("finishes the last picture where its stream stopped, rather than reading ever more of the file for it", async () => {
		const aud = [0, 0, 0, 1, 0x09, 0xf0]
		const head = [
			videoPack(90_000, [0, 0, 0, 1, ...SPS_NAL, 0, 0, 0, 1, ...PPS_NAL, 0, 0, 0, 1, 0x65, 0x88, 0x84]),
			videoPack(90_000 + 3600, [...aud, 0, 0, 0, 1, 0x65, 0x88, 0x84]),
			videoPack(90_000 + 7200, [...aud, 0, 0, 0, 1, 0x65, 0x88, 0x84])
		].flat()
		// Then only padding packs, for 20 MiB: the video has ended, the file goes on.
		const padding = Uint8Array.from([
			...[0, 0, 1, 0xba, 0x44, 0, 4, 0, 4, 1, 0x01, 0x89, 0xc3, 0xf8, 0, 0, 1, 0xbe, 0x07, 0xd0],
			...new Array<number>(2000).fill(0xff)
		])
		const bytes = new Uint8Array(head.length + padding.length * Math.ceil((20 * 1024 * 1024) / padding.length))

		bytes.set(head)

		for (let at = head.length; at + padding.length <= bytes.length; at += padding.length) {
			bytes.set(padding, at)
		}

		let read = 0
		const file = new Input({
			formats: [MPEG_PS],
			source: new CustomSource({
				getSize: () => bytes.length,
				read: (start, end) => {
					read += end - start

					return bytes.subarray(start, end)
				}
			})
		})
		const pictures = await all(file.getPrimaryVideoTrack())

		expect(pictures).toHaveLength(3)
		// The file once over, as the search for a fourth picture reads on to its end, and the probe's head: not reads
		// doubled again and again for the last picture, up to the largest one assembled.
		expect(read).toBeLessThan(bytes.length + 2 * 1024 * 1024)
	})
})

describe("MPEG program stream demuxer over pictures a PTS only every megabyte and a half", () => {
	it("reads the bytes past a window, which finish its pictures, once for the windows after it", async () => {
		// MPEG-2: a sequence header and its extension, then a picture start, on the first PES of each picture.
		const sequence = [0, 0, 1, 0xb3, 0x04, 0x00, 0x24, 0x13, 0xff, 0xff, 0xe0, 0x18, 0, 0, 1, 0xb5, 0x14, 0x8a, 0, 0x01, 0, 0]
		const picture = [0, 0, 1, 0x00, 0x00, 0x0f, 0xff, 0xf8]
		const filler = new Array<number>(2000).fill(0x55)
		const PICTURES = 6
		const PES_PER_PICTURE = 750
		const pack = Uint8Array.from(videoPack(null, filler))
		const parts: Uint8Array[] = []

		for (let index = 0; index < PICTURES; index++) {
			parts.push(Uint8Array.from(videoPack(90_000 + index * 3600, [...sequence, ...picture, ...filler])))

			for (let i = 1; i < PES_PER_PICTURE; i++) {
				parts.push(pack)
			}
		}

		const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
		let at = 0

		for (const part of parts) {
			bytes.set(part, at)
			at += part.length
		}

		let read = 0
		const file = new Input({
			formats: [MPEG_PS],
			source: new CustomSource({
				getSize: () => bytes.length,
				read: (start, end) => {
					read += end - start

					return bytes.subarray(start, end)
				},
				// Small, so a window read again reaches the source rather than mediabunny's cache.
				maxCacheSize: 256 * 1024
			})
		})
		const pictures = await all(file.getPrimaryVideoTrack())

		expect(pictures.length).toBeGreaterThanOrEqual(PICTURES - 1)
		// Each window's finishing megabyte is taken by the next windows from what was read: about 1.4 times the file,
		// where reading it again for every window took 2.6.
		expect(read).toBeLessThan(bytes.length * 1.6)
	})
})

// ── Elementary streams cut into PES anywhere, over several read windows ──

interface Unit {
	data: Uint8Array
	pts: number
}

interface PesPacket {
	id: number
	pts: number | null
	data: Uint8Array
}

function joined(parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
	let at = 0

	for (const part of parts) {
		out.set(part, at)
		at += part.length
	}

	return out
}

// `units` back to back in PES of `size` bytes, each with the PTS of the first unit starting in it (none where none does).
function pesOf(id: number, units: Unit[], size: number, header: number[] = []): PesPacket[] {
	const stream = joined(units.map(unit => unit.data))
	const packets: PesPacket[] = []
	let next = 0
	let nextAt = 0

	for (let at = 0; at < stream.length; at += size) {
		let pts: number | null = null

		while (next < units.length && nextAt < at + size) {
			pts ??= units[next]?.pts ?? null
			nextAt += units[next]?.data.length ?? 0
			next++
		}

		packets.push({ id, pts, data: joined([Uint8Array.from(header), stream.subarray(at, at + size)]) })
	}

	return packets
}

// Packs of `perPack` PES, the streams interleaved evenly.
function programStream(streams: PesPacket[][], perPack = 1): Uint8Array {
	const order = streams
		.flatMap(packets => packets.map((packet, i) => ({ packet, place: i / packets.length })))
		.sort((a, b) => a.place - b.place)
	const parts: Uint8Array[] = []

	for (const [i, { packet }] of order.entries()) {
		const header = packet.pts === null ? [0x80, 0x00, 0] : [0x80, 0x80, 5, ...ptsField(packet.pts)]
		const length = header.length + packet.data.length

		if (i % perPack === 0) {
			parts.push(Uint8Array.from([0, 0, 1, 0xba, 0x44, 0, 4, 0, 4, 1, 0x01, 0x89, 0xc3, 0xf8]))
		}

		parts.push(Uint8Array.from([0, 0, 1, packet.id, length >> 8, length & 0xff, ...header]), packet.data)
	}

	return joined(parts)
}

const psInput = (bytes: Uint8Array): Input => new Input({ formats: [MPEG_PS], source: new BufferSource(bytes) })

// Every unit once, in order, at its time.
function expectUnits(packets: EncodedPacket[], units: Unit[], label?: string): void {
	expect(packets, label).toHaveLength(units.length)

	const first = units[0]?.pts ?? 0

	for (const [i, packet] of packets.entries()) {
		const unit = defined(units[i])

		expect(Buffer.compare(packet.data, unit.data), `unit ${String(i)}`).toBe(0)
		expect(packet.timestamp - (packets[0]?.timestamp ?? 0), `unit ${String(i)}`).toBeCloseTo((unit.pts - first) / 90_000, 3)
	}
}

// Pictures of two slices each, opened by a delimiter or not, of sizes that never line up with a PES.
function pictureUnits(count: number, delimiter: boolean): Unit[] {
	return Array.from({ length: count }, (_, i) => ({
		pts: 90_000 + i * 3600,
		data: Uint8Array.from([
			...(delimiter ? [0, 0, 0, 1, 0x09, 0xf0] : []),
			...(i === 0 ? [0, 0, 0, 1, ...SPS_NAL, 0, 0, 0, 1, ...PPS_NAL] : []),
			...[0, 0, 0, 1, 0x65, 0x88, 0x84],
			...new Array<number>(4000 + ((i * 1237) % 5000)).fill(1 + (i % 250)),
			// first_mb_in_slice 1: the same picture's second slice.
			...[0, 0, 1, 0x65, 0x47, 0x84],
			...new Array<number>(3000).fill(1 + (i % 250))
		])
	}))
}

// A picture opened by a delimiter or not, parameter sets and an SEI, then one slice with `slice` bytes behind its header,
// at the 24 frames a second the SPS counts.
function openedPicture(index: number, delimiter: boolean, slice: number): Unit {
	return {
		pts: 90_000 + index * 3750,
		data: Uint8Array.from([
			...(delimiter ? [0, 0, 0, 1, 0x09, 0xf0] : []),
			...[0, 0, 0, 1, ...SPS_NAL, 0, 0, 0, 1, ...PPS_NAL],
			...[0, 0, 1, 0x06, 0x04, 30, ...new Array<number>(30).fill(0x33), 0x80],
			...[0, 0, 1, 0x65, 0x88, 0x84],
			...new Array<number>(slice).fill(1 + (index % 250))
		])
	}
}

// One video stream whose first read window (256 KiB) ends `cut` bytes into it, padding filling the window up.
function splitAt(units: Unit[], cut: number): Uint8Array {
	const size = 2025
	const stream = joined(units.map(unit => unit.data))
	const starts: { at: number; pts: number }[] = []
	let at = 0

	for (const unit of units) {
		starts.push({ at, pts: unit.pts })
		at += unit.data.length
	}

	const packs = (from: number, to: number): Uint8Array => {
		const parts: PesPacket[] = []

		for (let pos = from; pos < to; pos += size) {
			const end = Math.min(to, pos + size)

			const opened = starts.find(start => start.at >= pos && start.at < end)

			parts.push({ id: 0xe0, pts: opened?.pts ?? null, data: stream.subarray(pos, end) })
		}

		return programStream([parts])
	}
	const before = packs(0, cut)
	const parts = [before]

	for (let left = 256 * 1024 - before.length; left > 0; left -= 32 * 1024) {
		const length = 32 * 1024 - 20

		parts.push(
			Uint8Array.from([0, 0, 1, 0xba, 0x44, 0, 4, 0, 4, 1, 0x01, 0x89, 0xc3, 0xf8, 0, 0, 1, 0xbe, length >> 8, length & 0xff]),
			new Uint8Array(length).fill(0xff)
		)
	}

	return joined([...parts, packs(cut, stream.length)])
}

function soundUnits(count: number, header: number[], bytes: number, ticks: number, planted: [number, number[]][] = []): Unit[] {
	return Array.from({ length: count }, (_, i) => {
		const data = new Uint8Array(bytes).fill(1 + (i % 250))

		data.set(header)

		for (const [at, value] of planted) {
			data.set(value, at)
		}

		return { data, pts: 90_000 + i * ticks }
	})
}

// AC-3 at 48 kHz, 1536 samples a frame.
const AC3_448 = [0x0b, 0x77, 0, 0, 0x1e, 0x40]
const AC3_640 = [0x0b, 0x77, 0, 0, 0x24, 0x40]
const AC3_PRIVATE_HEADER = [0x80, 1, 0, 1]

describe("MPEG program stream demuxer over several read windows", () => {
	it("gives every picture once, whole, where the PES it starts in opens with the rest of the one before", async () => {
		for (const delimiter of [true, false]) {
			const pictures = pictureUnits(150, delimiter)

			expectUnits(await all(psInput(programStream([pesOf(0xe0, pictures, 2025)])).getPrimaryVideoTrack()), pictures)
		}
	})

	it("times a picture without a PTS that opens a window by the ones the last window read", async () => {
		// The SPS counts 24 frames a second.
		const pictures = pictureUnits(150, true).map((unit, i) => ({ ...unit, pts: 90_000 + i * 3750 }))
		let starts = 0
		const packets = pesOf(0xe0, pictures, 2025).map(packet =>
			packet.pts !== null && starts++ % 5 !== 0 ? { ...packet, pts: null } : packet
		)

		expectUnits(await all(psInput(programStream([packets])).getPrimaryVideoTrack()), pictures)
	})

	it("gives a picture once where a window ends anywhere between its first bytes and its first slice", async () => {
		const sizes = (at: number): number => 6000 + ((at * 1237) % 3000)
		// The picture whose opening the window ends in: one whose rest ends in the next PES, which so has the PTS of the
		// picture after it, and one that goes on past that PES.
		const SPLIT = 30

		for (const delimiter of [true, false]) {
			for (const slice of [600, 5000]) {
				const pictures = Array.from({ length: 36 }, (_, i) => openedPicture(i, delimiter, i === SPLIT ? slice : sizes(i)))
				const start = pictures.slice(0, SPLIT).reduce((sum, unit) => sum + unit.data.length, 0)
				const opening = defined(pictures[SPLIT]).data.length - slice

				for (let cut = 0; cut <= opening; cut++) {
					const bytes = splitAt(pictures, start + cut)

					expectUnits(await all(psInput(bytes).getPrimaryVideoTrack()), pictures)
				}
			}
		}
	})

	it("goes on after a picture read again from its own pack, which opens inside the picture before", async () => {
		for (const delimiter of [true, false]) {
			// Every PES but the first starts ten bytes into a picture, before its parameter sets end, with the PTS of the next.
			const opening = openedPicture(0, delimiter, 0).data.length
			const pictures = Array.from({ length: 4500 }, (_, i) => openedPicture(i, delimiter, (i === 0 ? 2015 : 2025) - opening))
			const track = defined(await psInput(programStream([pesOf(0xe0, pictures, 2025)])).getPrimaryVideoTrack())
			const sink = new EncodedPacketSink(track)
			const packets: EncodedPacket[] = []

			// More than the demuxer keeps, so its start is no longer held at the end.
			for await (const packet of sink.packets()) {
				packets.push(packet)
			}

			expectUnits(packets, pictures)

			const next = defined(await sink.getNextPacket(defined(packets[10])))

			expect(next.sequenceNumber).toBe(packets[11]?.sequenceNumber)
			expect(Buffer.compare(next.data, defined(pictures[11]).data)).toBe(0)
		}
	})

	it("goes on after a picture or a frame without a PTS of its own once it is dropped", async () => {
		const spaced = (packets: PesPacket[]): PesPacket[] => {
			let starts = 0

			return packets.map(packet => (packet.pts !== null && starts++ % 5 !== 0 ? { ...packet, pts: null } : packet))
		}
		const pictures = pictureUnits(1500, true).map((unit, i) => ({ ...unit, pts: 90_000 + i * 3750 }))
		const sound = soundUnits(1950, AC3_448, 1792, 2880)
		const file = programStream([spaced(pesOf(0xe0, pictures, 2025)), spaced(pesOf(0xbd, sound, 2013, AC3_PRIVATE_HEADER))])

		for (const [units, track] of [
			[pictures, "getPrimaryVideoTrack"],
			[sound, "getPrimaryAudioTrack"]
		] as const) {
			const sink = new EncodedPacketSink(defined(await psInput(file)[track]()))
			const packets: EncodedPacket[] = []

			// More than the demuxer keeps, so its start is no longer held at the end.
			for await (const packet of sink.packets()) {
				packets.push(packet)
			}

			expectUnits(packets, units)

			for (let i = 100; i < 120; i++) {
				const next = await sink.getNextPacket(defined(packets[i]))

				expect(next?.sequenceNumber, `${track} ${String(i)}`).toBe(packets[i + 1]?.sequenceNumber)
				expect(Buffer.compare(defined(next).data, defined(units[i + 1]).data)).toBe(0)
			}
		}
	})

	it("gives every picture and every AC-3 frame once where frames cross PES, windows and packs", async () => {
		const pictures = pictureUnits(150, true)

		for (const [header, bytes] of [
			[AC3_448, 1792],
			// Longer than a PES.
			[AC3_640, 2560]
		] as const) {
			for (const perPack of [1, 3]) {
				const sound = soundUnits(187, [...header], bytes, 2880)
				const file = programStream([pesOf(0xe0, pictures, 2025), pesOf(0xbd, sound, 2013, AC3_PRIVATE_HEADER)], perPack)

				expect(file.length).toBeGreaterThan(5 * 256 * 1024)
				expectUnits(await all(psInput(file).getPrimaryVideoTrack()), pictures)
				expectUnits(await all(psInput(file).getPrimaryAudioTrack()), sound)
			}
		}
	})

	it("gives every frame of a sound stream with a PTS on every third PES only", async () => {
		const pictures = pictureUnits(150, true)
		const dependent = [0x0b, 0x77, 0x40, 0xff, 0x3f, 0x80]

		for (const [name, id, header, bytes, ticks, planted, privateHeader] of [
			["AC-3", 0xbd, AC3_448, 1792, 2880, [], AC3_PRIVATE_HEADER],
			// Longer than a PES.
			["AC-3, 640 kbit/s", 0xbd, AC3_640, 2560, 2880, [], AC3_PRIVATE_HEADER],
			["E-AC-3", 0xbd, [0x0b, 0x77, 0x01, 0xff, 0x3f, 0x80], 1536, 2880, [[1024, dependent]], AC3_PRIVATE_HEADER],
			["MP3", 0xc0, [0xff, 0xfb, 0xe4, 0x00], 960, 2160, [], []]
		] as [string, number, number[], number, number, [number, number[]][], number[]][]) {
			const sound = soundUnits(Math.floor(330_000 / bytes), header, bytes, ticks, planted)

			for (const perPack of [1, 3]) {
				let starts = 0
				const packets = pesOf(id, sound, 2013, privateHeader).map(packet =>
					packet.pts !== null && starts++ % 3 !== 0 ? { ...packet, pts: null } : packet
				)
				const file = programStream([pesOf(0xe0, pictures, 2025), packets], perPack)

				expectUnits(await all(psInput(file).getPrimaryAudioTrack()), sound, `${name}, ${String(perPack)} a pack`)
			}
		}
	})

	it("takes no false header in the rest of a frame for an MP3 frame, not even two that match each other", async () => {
		const pictures = pictureUnits(150, true)
		// 320 kbit/s at 48 kHz; inside every frame, a 417-byte 44.1 kHz header where the same one follows it.
		const falseHeader = [0xff, 0xfb, 0x90, 0x00]
		const sound = soundUnits(250, [0xff, 0xfb, 0xe4, 0x00], 960, 2160, [
			[100, falseHeader],
			[517, falseHeader]
		])
		const file = programStream([pesOf(0xe0, pictures, 2025), pesOf(0xc0, sound, 2013)])

		expectUnits(await all(psInput(file).getPrimaryAudioTrack()), sound)
	})

	it("keeps the last MP3 frame of the file, which nothing follows, alone in its window", async () => {
		const sound = soundUnits(1, [0xff, 0xfb, 0xe4, 0x00], 960, 2160)
		const file = programStream([pesOf(0xc0, sound, 2013)])

		expectUnits(await all(psInput(file).getPrimaryAudioTrack()), sound)
	})

	it("follows a stream whose frames change their shape part way", async () => {
		const pictures = pictureUnits(150, true)
		const sound = [
			...soundUnits(125, [0xff, 0xfb, 0xe4, 0x00], 960, 2160),
			// The same with a CRC.
			...soundUnits(125, [0xff, 0xfa, 0xe4, 0x00], 960, 2160).map(unit => ({ ...unit, pts: unit.pts + 125 * 2160 }))
		]
		const file = programStream([pesOf(0xe0, pictures, 2025), pesOf(0xc0, sound, 2013)])

		expectUnits(await all(psInput(file).getPrimaryAudioTrack()), sound)
	})
})
