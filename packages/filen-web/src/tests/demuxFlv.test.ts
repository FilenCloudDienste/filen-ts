import { describe, expect, it } from "vitest"
import { BufferSource, CustomSource, EncodedPacketSink, Input, type EncodedPacket, type InputTrack } from "mediabunny"
import { FLV } from "@/lib/media/demux/flvDemuxer"

// x264 High@L3.1: its SPS, PPS and the avcC holding them.
const SPS = [
	0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9, 0x40, 0x50, 0x05, 0xbb, 0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0x00,
	0xf1, 0x83, 0x19, 0x60
]
const PPS = [0x68, 0xef, 0x89, 0xcb]
const AVCC = [0x01, 0x64, 0x00, 0x1f, 0xff, 0xe1, 0, SPS.length, ...SPS, 0x01, 0, PPS.length, ...PPS]
const FPS = 25
const KEY_EVERY = 25

function be(value: number, bytes: number): number[] {
	return Array.from({ length: bytes }, (_, i) => Math.floor(value / 256 ** (bytes - 1 - i)) & 0xff)
}

function text(value: string): number[] {
	return [...new TextEncoder().encode(value)]
}

function f64(value: number): number[] {
	const bytes = new Uint8Array(8)

	new DataView(bytes.buffer).setFloat64(0, value)

	return [...bytes]
}

function amfNumbers(values: number[]): number[] {
	return [0x0a, ...be(values.length, 4), ...values.flatMap(value => [0x00, ...f64(value)])]
}

function tag(type: number, ms: number, data: number[]): number[] {
	return [type, ...be(data.length, 3), ...be(ms & 0xffffff, 3), ms >>> 24, 0, 0, 0, ...data, ...be(11 + data.length, 4)]
}

function metaData(duration: number, keyframes: { times: number[]; positions: number[] } | null): number[] {
	const index =
		keyframes === null
			? []
			: [
					...be(9, 2),
					...text("keyframes"),
					0x03,
					...be(5, 2),
					...text("times"),
					...amfNumbers(keyframes.times),
					...be(13, 2),
					...text("filepositions"),
					...amfNumbers(keyframes.positions),
					0,
					0,
					9
				]

	return [
		0x02,
		...be(10, 2),
		...text("onMetaData"),
		0x08,
		...be(3, 4),
		...be(8, 2),
		...text("duration"),
		0x00,
		...f64(duration),
		...be(9, 2),
		...text("framerate"),
		0x00,
		...f64(FPS),
		...index,
		0,
		0,
		9
	]
}

// An FLV of `frames` H.264 pictures (a key one every second, `pictureBytes` each) and an AAC frame per 1024 samples
// at 48 kHz; with onMetaData's keyframe list when `indexed`. Without `timed`, neither onMetaData nor the closing
// PreviousTagSize says how long it lasts (a crashed recording's). With `soundFirst`, tags come in time order: the sound
// up to a picture's time before it, so the first after it is later.
function flv(frames: number, pictureBytes: number, indexed: boolean, timed = true, soundFirst = false): Uint8Array {
	const header = [...text("FLV"), 1, 0x05, ...be(9, 4), 0, 0, 0, 0]
	const body: number[][] = [tag(9, 0, [0x17, 0, 0, 0, 0, ...AVCC]), tag(8, 0, [0xaf, 0, 0x11, 0x90])]
	const keys: { times: number[]; positions: number[] } = { times: [], positions: [] }
	let audioMs = 0

	for (let frame = 0; frame < frames; frame++) {
		const ms = (frame * 1000) / FPS
		const key = frame % KEY_EVERY === 0
		const nal = [key ? 0x65 : 0x41, frame & 0xff, ...new Array<number>(pictureBytes).fill(frame & 0x7f)]
		const sound: number[][] = []

		while (audioMs <= ms) {
			sound.push(tag(8, Math.round(audioMs), [0xaf, 1, 0x21, 0x10, 0x04]))
			audioMs += (1024 * 1000) / 48000
		}

		if (soundFirst) {
			body.push(...sound.splice(0))
		}

		if (key) {
			keys.times.push(ms / 1000)
			keys.positions.push(body.reduce((sum, part) => sum + part.length, 0))
		}

		body.push(tag(9, Math.round(ms), [key ? 0x17 : 0x27, 1, 0, 0, 0, ...be(nal.length, 4), ...nal]), ...sound)
	}

	const duration = timed ? frames / FPS : 0
	// The metadata tag's own length shifts the positions after it; it is the same length with and without real ones.
	const draft = tag(18, 0, metaData(duration, indexed ? keys : null))
	const base = header.length + draft.length
	const meta = tag(18, 0, metaData(duration, indexed ? { times: keys.times, positions: keys.positions.map(at => base + at) } : null))

	return Uint8Array.from([...header, ...meta, ...body.flat(), ...(timed ? [] : [0, 0, 0, 0])])
}

function inputOf(bytes: Uint8Array, reads: [number, number][] = []): Input {
	return new Input({
		formats: [FLV],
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

describe("FLV demuxer", () => {
	it("reads the tracks from the sequence headers and onMetaData", async () => {
		const input = new Input({ formats: [FLV], source: new BufferSource(flv(50, 16, true)) })
		const video = await input.getPrimaryVideoTrack()
		const audio = await input.getPrimaryAudioTrack()

		expect(await input.getFormat()).toBe(FLV)
		expect(await video?.getCodec()).toBe("avc")
		expect((await video?.getDecoderConfig())?.codec).toBe("avc1.64001f")
		expect(await video?.getCodedWidth()).toBeGreaterThan(0)
		expect(await audio?.getCodec()).toBe("aac")
		expect(await audio?.getDecoderConfig()).toMatchObject({ codec: "mp4a.40.2", numberOfChannels: 2, sampleRate: 48000 })
		expect(await input.getDurationFromMetadata()).toBe(2)
	})

	it("lists every picture and audio frame in order, with key flags and timestamps", async () => {
		const input = new Input({ formats: [FLV], source: new BufferSource(flv(50, 16, true)) })
		const video = await all(await sinkOf(input.getPrimaryVideoTrack()))
		const audio = await all(await sinkOf(input.getPrimaryAudioTrack()))

		expect(video).toHaveLength(50)
		expect(video.map(packet => packet.type).filter(type => type === "key")).toHaveLength(2)
		expect(video[1]?.timestamp).toBeCloseTo(0.04, 6)
		expect(video[0]?.data.slice(0, 5)).toEqual(Uint8Array.from([0, 0, 0, 18, 0x65]))
		expect(audio.length).toBeGreaterThan(90)
		expect(audio[0]?.data).toEqual(Uint8Array.from([0x21, 0x10, 0x04]))
	})

	it("finds the key picture at or before a time, and the picture at a time", async () => {
		const input = new Input({ formats: [FLV], source: new BufferSource(flv(100, 16, true)) })
		const sink = await sinkOf(input.getPrimaryVideoTrack())

		expect((await sink.getKeyPacket(2.5))?.timestamp).toBeCloseTo(2, 6)
		expect((await sink.getPacket(3.04))?.timestamp).toBeCloseTo(3.04, 6)
		expect(await sink.getPacket(-1)).toBeNull()
	})

	it("seeks a large file without an index by interpolation, reading only around the target", async () => {
		const bytes = flv(1500, 8 * 1024, false)
		const reads: [number, number][] = []
		const input = inputOf(bytes, reads)
		const sink = await sinkOf(input.getPrimaryVideoTrack())
		const key = await sink.getKeyPacket(41.3)

		expect(key?.timestamp).toBeCloseTo(41, 6)
		expect(key?.type).toBe("key")

		const read = reads.reduce((sum, [start, end]) => sum + end - start, 0)

		expect(read).toBeLessThan(bytes.length / 2)
		expect((await sink.getNextPacket(defined(key)))?.timestamp).toBeCloseTo(41.04, 6)
	})

	it("estimates the duration of a file that states none, then seeks it by interpolation", async () => {
		const bytes = flv(1500, 8 * 1024, false, false)
		const reads: [number, number][] = []
		const input = inputOf(bytes, reads)
		const sink = await sinkOf(input.getPrimaryVideoTrack())
		const duration = defined(await input.getDurationFromMetadata())

		expect(Math.abs(duration - 60)).toBeLessThan(3)
		expect((await sink.getKeyPacket(41.3))?.timestamp).toBeCloseTo(41, 6)
		expect(reads.reduce((sum, [start, end]) => sum + end - start, 0)).toBeLessThan(bytes.length / 2)
	})

	it("estimates the duration of a file cut inside a tag, whose last bytes point at no tag", async () => {
		const whole = flv(1500, 8 * 1024, false, false)
		// The cut picture's bytes end the file: read as a PreviousTagSize, they lead into another picture's.
		const bytes = Uint8Array.from([...whole.subarray(0, whole.length - 4), 9, 0, 0x20, 0, 0, 0, 0, 0, 0, 0, 0, 0x27, 0, 0x10, 0, 0])
		const reads: [number, number][] = []
		const input = inputOf(bytes, reads)
		const sink = await sinkOf(input.getPrimaryVideoTrack())

		expect(Math.abs(defined(await input.getDurationFromMetadata()) - 60)).toBeLessThan(3)
		expect((await sink.getKeyPacket(41.3))?.timestamp).toBeCloseTo(41, 6)
		expect(reads.reduce((sum, [start, end]) => sum + end - start, 0)).toBeLessThan(bytes.length / 2)
	})

	it("counts a length told by the last tag from the first picture or sound, not from the sequence headers", async () => {
		// A stream joined an hour in, 20 s of it: its sequence headers stamped 0, as ffmpeg writes them, or with the rest.
		const start = 3_600_000
		const frames = 20 * FPS
		const sound = Array.from({ length: frames }, (_, i) => tag(8, start + i * 40, [0xaf, 1, 0x21, 0x10, 0x04]))
		const pictures = Array.from({ length: frames }, (_, i) =>
			tag(9, start + i * 40, [i % KEY_EVERY === 0 ? 0x17 : 0x27, 1, 0, 0, 0, 0, 0, 0, 2, i % KEY_EVERY === 0 ? 0x65 : 0x41, 0x88])
		)

		for (const headers of [0, start]) {
			for (const stated of [null, 0, 25]) {
				const bytes = Uint8Array.from([
					...text("FLV"),
					1,
					0x05,
					...be(9, 4),
					0,
					0,
					0,
					0,
					...(stated === null ? [] : tag(18, 0, metaData(stated, null))),
					...tag(9, headers, [0x17, 0, 0, 0, 0, ...AVCC]),
					...tag(8, headers, [0xaf, 0, 0x11, 0x90]),
					...pictures.flatMap((picture, i) => [...picture, ...(sound[i] ?? [])])
				])
				const input = inputOf(bytes)
				const video = await all(await sinkOf(input.getPrimaryVideoTrack()))
				const name = `${String(headers)} ${String(stated)}`

				expect(await input.getDurationFromMetadata(), name).toBeCloseTo(stated === 25 ? 25 : 19.96, 6)
				expect([video[0]?.timestamp, video.at(-1)?.timestamp], name).toEqual([0, expect.closeTo(19.96, 6)])
				// Without a stated rate, the step between the first two pictures.
				expect(video[0]?.duration, name).toBeCloseTo(0.04, 6)
			}
		}
	})

	it("lists the streams a header's flags leave out", async () => {
		for (const flags of [0x00, 0x01, 0x04]) {
			const bytes = flv(50, 16, true)

			bytes[4] = flags

			const input = new Input({ formats: [FLV], source: new BufferSource(bytes) })

			expect(await (await input.getPrimaryVideoTrack())?.getCodec()).toBe("avc")
			expect(await (await input.getPrimaryAudioTrack())?.getCodec()).toBe("aac")
		}
	})

	it("uses onMetaData's keyframe list to seek", async () => {
		const bytes = flv(1500, 8 * 1024, true)
		const reads: [number, number][] = []
		const input = inputOf(bytes, reads)
		const sink = await sinkOf(input.getPrimaryVideoTrack())

		expect((await sink.getKeyPacket(55.9))?.timestamp).toBeCloseTo(55, 6)
		expect(reads.reduce((sum, [start, end]) => sum + end - start, 0)).toBeLessThan(bytes.length / 4)
	})

	it("finds the sound at an indexed key picture's time without reading up to it from the start", async () => {
		const bytes = flv(1500, 8 * 1024, true, true, true)
		const reads: [number, number][] = []
		const input = inputOf(bytes, reads)
		const video = await sinkOf(input.getPrimaryVideoTrack())
		const audio = await sinkOf(input.getPrimaryAudioTrack())

		await video.getFirstPacket()
		await audio.getFirstPacket()

		for (const [seek, sound] of [
			[55.9, 54.997],
			[31.3, 30.997],
			[43.5, 42.987]
		] as const) {
			const key = defined(await video.getKeyPacket(seek))

			reads.length = 0

			// The last sound tag at or before the key, just ahead of it in the file.
			const packet = defined(await audio.getPacket(key.timestamp))
			const next = defined(await audio.getNextPacket(packet))

			expect(key.timestamp).toBe(Math.floor(seek))
			expect(packet.timestamp).toBe(sound)
			expect(next.timestamp).toBeGreaterThan(key.timestamp)
			expect(
				reads.reduce((sum, [start, end]) => sum + end - start, 0),
				String(seek)
			).toBeLessThan(1536 * 1024)
		}
	})

	it("starts at no byte of a PreviousTagSize that reads like a tag's type", async () => {
		// Pictures whose tags are 0x2009, 0x2008 and 0x2012 bytes, the types' own values: a tag starting at that last byte
		// would have the next tag's zero stream id for its own and end past what a resync reads.
		for (const low of [0x09, 0x08, 0x12]) {
			const reads: [number, number][] = []
			const sink = await sinkOf(inputOf(flv(1500, 0x2000 + low - 22, false), reads).getPrimaryVideoTrack())

			await sink.getFirstPacket()
			reads.length = 0

			const key = defined(await sink.getKeyPacket(41.3))

			expect([low, key.timestamp, key.type]).toEqual([low, 41, "key"])
			expect((await sink.getNextPacket(key))?.timestamp).toBeCloseTo(41.04, 6)
			expect(
				reads.reduce((sum, [start, end]) => sum + end - start, 0),
				String(low)
			).toBeLessThan(1536 * 1024)
		}
		// Three files of 12 MB each.
	}, 20_000)

	it("cuts PCM and Flash ADPCM sound into packets", async () => {
		// Audio-only FLVs: 10 tags of 1764 bytes of 16-bit stereo PCM at 44.1 kHz (10 ms each), or Flash ADPCM.
		const audioOnly = (flags: number): Uint8Array =>
			Uint8Array.from([
				...text("FLV"),
				1,
				0x04,
				...be(9, 4),
				0,
				0,
				0,
				0,
				...Array.from({ length: 10 }, (_, i) => tag(8, i * 10, [flags, ...new Array<number>(1764).fill(i)])).flat()
			])
		const pcm = new Input({ formats: [FLV], source: new BufferSource(audioOnly(0x3f)) })
		const track = defined(await pcm.getPrimaryAudioTrack())
		const packets = await all(new EncodedPacketSink(track))

		expect(await track.getCodec()).toBe("pcm-s16")
		expect(await track.getNumberOfChannels()).toBe(2)
		expect(packets).toHaveLength(10)
		expect(packets[3]?.duration).toBeCloseTo(0.01, 6)
		expect(packets[3]?.data[0]).toBe(3)

		// Flash ADPCM: no codec mediabunny names, but its tags' bytes after the flags, for FFmpeg's decoder.
		const adpcm = defined(await new Input({ formats: [FLV], source: new BufferSource(audioOnly(0x1f)) }).getPrimaryAudioTrack())
		const adpcmPackets = await all(new EncodedPacketSink(adpcm))

		expect(await adpcm.getCodec()).toBeNull()
		expect(adpcmPackets).toHaveLength(10)
		expect(adpcmPackets[2]?.data.length).toBe(1764)

		// Nellymoser: neither cut nor listed.
		expect(await new Input({ formats: [FLV], source: new BufferSource(audioOnly(0x6f)) }).getPrimaryAudioTrack()).toBeNull()
	})

	it("survives truncated and hostile files", async () => {
		const bytes = flv(30, 16, true)

		for (const end of [9, 13, 40, 120, 400, bytes.length - 7]) {
			const input = new Input({ formats: [FLV], source: new BufferSource(bytes.slice(0, end)) })
			const tracks = await input.getTracks().catch(() => [])

			for (const track of tracks) {
				await all(new EncodedPacketSink(track)).catch(() => [])
			}
		}
	})
})
