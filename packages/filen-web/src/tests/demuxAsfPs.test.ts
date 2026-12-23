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
