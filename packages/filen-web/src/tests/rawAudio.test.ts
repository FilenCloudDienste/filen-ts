import { describe, expect, it, vi } from "vitest"
import { findRawSync, measureRawStream, nextRawUnit, parseRawFrame, rawUnitAt } from "@/workers/remux/rawAudio.logic"
import { alacExtradata, ffmpegSampleReader, rawPackets, rawStreamOf } from "@/workers/remux/audioInput"
import { ffmpegDecoders, type DecodedFrame, type FfmpegCodec } from "@/workers/remux/ffmpegDecoder"
import type { RemuxStats } from "@/lib/media/remuxTypes"
import { BlockCache } from "@/lib/media/blockCache"

// Frame headers written field by field, the rest of each frame zeros: enough for the parser, nothing a
// decoder would accept.
function bitsToBytes(fields: [number, number][], size: number): Uint8Array {
	const out = new Uint8Array(size)
	let bit = 0

	for (const [value, count] of fields) {
		for (let i = count - 1; i >= 0; i--) {
			if (((value >> i) & 1) === 1) {
				out[bit >> 3] = (out[bit >> 3] ?? 0) | (0x80 >> (bit & 7))
			}

			bit++
		}
	}

	return out
}

// 48 kHz, 192 kb/s (frmsizecod 20: 384 words), bsid 8, 3/2 with LFE. At 44.1 kHz (fscod 1) the same rate is
// 417 words, or 418 with frmsizecod's padding bit set.
function ac3Frame(fscod = 0, frmsizecod = 20): Uint8Array {
	const words = fscod === 1 ? 417 + (frmsizecod & 1) : 384

	return bitsToBytes(
		[
			[0x0b77, 16],
			[0, 16],
			[fscod, 2],
			[frmsizecod, 6],
			[8, 5],
			[0, 3],
			[7, 3],
			[0, 2],
			[0, 2],
			[1, 1]
		],
		words * 2
	)
}

// An E-AC-3 frame: `type` 0 independent, 1 dependent; 48 kHz, six blocks, 3/2 with LFE.
function eac3Frame(type: number, bytes: number): Uint8Array {
	return bitsToBytes(
		[
			[0x0b77, 16],
			[type, 2],
			[0, 3],
			[bytes / 2 - 1, 11],
			[0, 2],
			[3, 2],
			[7, 3],
			[1, 1],
			[16, 5]
		],
		bytes
	)
}

// A DTS core frame: 16 blocks of 32 samples at 48 kHz, 3/2 (AMODE 9) with LFE.
function dtsFrame(bytes: number): Uint8Array {
	return bitsToBytes(
		[
			[0x7ffe, 16],
			[0x8001, 16],
			[1, 1],
			[31, 5],
			[0, 1],
			[15, 7],
			[bytes - 1, 14],
			[9, 6],
			[13, 4],
			[15, 5],
			[0, 10],
			[1, 2]
		],
		bytes
	)
}

function concat(...parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
	let at = 0

	for (const part of parts) {
		out.set(part, at)
		at += part.length
	}

	return out
}

describe("parseRawFrame", () => {
	it("reads an AC-3 frame's size, rate and channels", () => {
		expect(parseRawFrame(ac3Frame(), 0)).toEqual({
			codec: "ac3",
			bytes: 768,
			samples: 1536,
			sampleRate: 48_000,
			channels: 6,
			unitStart: true
		})
	})

	it("tells an E-AC-3 dependent frame from the independent one it extends", () => {
		expect(parseRawFrame(eac3Frame(0, 512), 0)).toMatchObject({
			codec: "eac3",
			bytes: 512,
			samples: 1536,
			sampleRate: 48_000,
			channels: 6,
			unitStart: true
		})
		expect(parseRawFrame(eac3Frame(1, 256), 0)?.unitStart).toBe(false)
	})

	it("reads a DTS core frame", () => {
		expect(parseRawFrame(dtsFrame(2048), 0)).toEqual({
			codec: "dts",
			bytes: 2048,
			samples: 512,
			sampleRate: 48_000,
			channels: 6,
			unitStart: true
		})
	})

	it("finds nothing in other bytes, nor in a header cut short", () => {
		expect(parseRawFrame(new Uint8Array(64), 0)).toBeNull()
		expect(parseRawFrame(ac3Frame().subarray(0, 8), 0)).toBeNull()
	})
})

describe("measureRawStream", () => {
	it("measures a stream behind leading junk, confirmed by the frame that follows", () => {
		const frame = ac3Frame()
		const junk = new Uint8Array(100)
		const info = measureRawStream(concat(junk, frame, frame, frame), 100 + 768 * 1000)

		expect(info).toEqual({
			codec: "ac3",
			start: 100,
			unitBytes: 768,
			unitSamples: 1536,
			sampleRate: 48_000,
			channels: 6,
			units: 1000,
			duration: 32,
			variable: false,
			timeline: null
		})
	})

	it("counts an E-AC-3 unit's dependent frames into it", () => {
		const unit = concat(eac3Frame(0, 512), eac3Frame(1, 256))
		const info = measureRawStream(concat(unit, unit, unit), 768 * 10)

		expect(info).toMatchObject({ codec: "eac3", unitBytes: 768, units: 10 })
	})

	it("counts a DTS-HD extension between core frames into the unit", () => {
		const unit = concat(dtsFrame(2048), Uint8Array.from([0x64, 0x58, 0x20, 0x25]), new Uint8Array(508))
		const info = measureRawStream(concat(unit, unit, unit), 2560 * 4)

		expect(info).toMatchObject({ codec: "dts", unitBytes: 2560, units: 4, duration: (4 * 512) / 48_000 })
	})

	it("is no stream for a lone sync word", () => {
		expect(measureRawStream(concat(ac3Frame(), new Uint8Array(2000)), 10_000)).toBeNull()
		expect(measureRawStream(new Uint8Array(4096), 4096)).toBeNull()
	})
})

describe("rawUnitAt", () => {
	it("maps a time to its unit's offset and timestamp, clamped to the stream", () => {
		const frame = ac3Frame()
		const info = measureRawStream(concat(frame, frame), 768 * 1000)

		if (info === null) {
			throw new Error("no stream")
		}

		expect(rawUnitAt(info, 10)).toEqual({ index: 312, offset: 312 * 768 })
		expect(rawUnitAt(info, 1000).index).toBe(999)
		expect(rawUnitAt(info, -1).index).toBe(0)
	})

	it("finds the next sync of a codec past damaged bytes", () => {
		const bytes = concat(new Uint8Array(10), ac3Frame())

		expect(findRawSync(bytes, 0, "ac3")).toBe(10)
		expect(findRawSync(bytes, 11, "ac3")).toBe(-1)
	})
})

// An ALACSpecificConfig: frame length, compatible version, bit depth, pb, mb, kb, channels, max run, max frame
// bytes, average bitrate, sample rate.
function alacConfig(frameLength: number, channels: number): Uint8Array {
	const config = new Uint8Array(24)
	const view = new DataView(config.buffer)

	view.setUint32(0, frameLength)
	config.set([0, 16, 40, 10, 14, channels], 4)
	view.setUint16(10, 255)
	view.setUint32(12, 0)
	view.setUint32(16, 0)
	view.setUint32(20, 44_100)

	return config
}

describe("alacExtradata", () => {
	it("gives FFmpeg the 36-byte atom from Matroska's bare config or MP4's box payload", () => {
		const config = alacConfig(4096, 2)
		const atom = alacExtradata(config)

		expect(atom?.length).toBe(36)
		expect(Array.from(atom?.subarray(0, 12) ?? [])).toEqual([0, 0, 0, 36, 0x61, 0x6c, 0x61, 0x63, 0, 0, 0, 0])
		expect(atom?.subarray(12)).toEqual(config)
		expect(alacExtradata(concat(new Uint8Array(4), config))).toEqual(atom)
		expect(alacExtradata(new Uint8Array(10))).toBeNull()
	})

	it("refuses a cookie whose frame length or channel count would size FFmpeg's buffers past any real stream", () => {
		expect(alacExtradata(alacConfig(65_536, 8))).not.toBeNull()
		expect(alacExtradata(alacConfig(16_777_216, 2))).toBeNull()
		expect(alacExtradata(alacConfig(65_537, 2))).toBeNull()
		expect(alacExtradata(alacConfig(0, 2))).toBeNull()
		expect(alacExtradata(alacConfig(4096, 0))).toBeNull()
		expect(alacExtradata(alacConfig(4096, 9))).toBeNull()
		expect(alacExtradata(concat(new Uint8Array(4), alacConfig(16_777_216, 2)))).toBeNull()
	})
})

function noStats(): RemuxStats {
	return {
		blockReads: 0,
		bytesRead: 0,
		rangeReads: 0,
		readAheadBlocks: 0,
		segmentsOut: 0,
		bytesOut: 0,
		transcodeSeconds: 0,
		decodeWaitSeconds: 0,
		transcodedMediaSeconds: 0
	}
}

describe("ffmpegSampleReader", () => {
	it("opens no decoder for a pull that outlives close(), so every open is released", async () => {
		const lease = { handle: 1, worker: {} as Worker }
		const open = vi.spyOn(ffmpegDecoders, "open").mockResolvedValue(lease)
		const release = vi.spyOn(ffmpegDecoders, "release").mockImplementation(() => undefined)
		// TrueHD after a seek: nothing decodes until a major sync.
		const request = vi.spyOn(ffmpegDecoders, "request").mockResolvedValue({ id: 0, frames: [] })
		const late = Promise.withResolvers<number | null>()
		const reader = ffmpegSampleReader<number>({
			codec: "ac3",
			packets: {
				first: () => Promise.resolve(0),
				// The block holding the second packet is still downloading.
				next: previous => (previous === 0 ? late.promise : Promise.resolve(null)),
				data: () => new Uint8Array(8),
				timestamp: packet => packet * 0.032
			},
			stats: noStats()
		})
		const pulled = reader.first(0)

		await vi.waitFor(() => {
			expect(request).toHaveBeenCalledOnce()
		})
		await reader.close()
		late.resolve(1)

		expect(await pulled).toBeNull()
		expect(open).toHaveBeenCalledOnce()
		expect(release).toHaveBeenCalledOnce()
		expect(request).toHaveBeenCalledOnce()
	})

	it("ends a pull whose decoder close() took away without an error", async () => {
		const lease = { handle: 1, worker: {} as Worker }

		vi.spyOn(ffmpegDecoders, "open").mockResolvedValue(lease)
		vi.spyOn(ffmpegDecoders, "release").mockImplementation(() => undefined)

		const answer = Promise.withResolvers<never>()

		const request = vi.spyOn(ffmpegDecoders, "request").mockReturnValue(answer.promise)

		const reader = ffmpegSampleReader<number>({
			codec: "ac3",
			packets: {
				first: () => Promise.resolve(0),
				next: () => Promise.resolve(null),
				data: () => new Uint8Array(8),
				timestamp: () => 0
			},
			stats: noStats()
		})
		const pulled = reader.first(0)

		await vi.waitFor(() => {
			expect(request).toHaveBeenCalledOnce()
		})
		await reader.close()
		answer.reject(new Error("the audio decoder worker was stopped"))

		expect(await pulled).toBeNull()
	})

	// Where every sample starts that is decoded from packets of one frame each, timestamped as `stated` says (null: the
	// decoder gives no timestamp, "empty": it gives no frame).
	async function decodedFrom(params: {
		codec: FfmpegCodec
		stated: readonly (number | null | "empty")[]
		frameSeconds: number
		from?: number
	}) {
		const { codec, stated, frameSeconds, from = 0 } = params
		const frames = Math.round(frameSeconds * 48_000)
		let decoded = 0

		vi.spyOn(ffmpegDecoders, "open").mockResolvedValue({ handle: 1, worker: {} as Worker })
		vi.spyOn(ffmpegDecoders, "release").mockImplementation(() => undefined)
		vi.spyOn(ffmpegDecoders, "request").mockImplementation((_, request) => {
			if (request.type !== "decode") {
				return Promise.resolve({ id: 0, frames: [] })
			}

			const timestamp = stated[decoded++] ?? null

			if (timestamp === "empty") {
				return Promise.resolve({ id: 0, frames: [] })
			}

			const frame: DecodedFrame = {
				data: new Float32Array(frames).buffer,
				format: "f32-planar",
				channels: 1,
				channelMask: -1,
				sampleRate: 48_000,
				frames,
				timestampUs: timestamp === null ? Number.NaN : timestamp * 1_000_000
			}

			return Promise.resolve({ id: 0, frames: [frame] })
		})

		const reader = ffmpegSampleReader<number>({
			codec,
			packets: {
				first: () => Promise.resolve(0),
				next: previous => Promise.resolve(previous + 1 < stated.length ? previous + 1 : null),
				data: () => new Uint8Array(8),
				timestamp: packet => from + packet * frameSeconds
			},
			stats: noStats()
		})
		const starts: number[] = []

		for (let item = await reader.first(from); item !== null; item = await reader.next(item)) {
			starts.push(item.timestamp)
			item.sample.close()
		}

		await reader.close()

		return starts
	}

	it("starts a first frame without a timestamp at its packet's time", async () => {
		const starts = await decodedFrom({ codec: "wmapro", stated: [null, null, 1200.08], frameSeconds: 0.04, from: 1200 })

		expect(starts[0]).toBeCloseTo(1200, 6)
		expect(starts[1]).toBeCloseTo(1200.04, 6)
		expect(starts[2]).toBeCloseTo(1200.08, 6)
	})

	it("starts it at the packet it came from, not at one before that decoded to nothing", async () => {
		const starts = await decodedFrom({ codec: "wmapro", stated: ["empty", null, 1200.4], frameSeconds: 0.3, from: 1200 })

		expect(starts[0]).toBeCloseTo(1200.3, 6)
		expect(starts[1]).toBeCloseTo(1200.6, 6)
	})

	it.each(["wmapro", "wmalossless"] as const)("counts %s frames on through timestamps that jitter by several of them", async codec => {
		// Up to 15 frames of 40 ms off, without drifting.
		const stated = Array.from({ length: 200 }, (_, i) => 5 + i * 0.04 + ((i * 7) % 16) * 0.04)
		const starts = await decodedFrom({ codec, stated, frameSeconds: 0.04 })

		expect(starts).toHaveLength(200)

		for (const [i, start] of starts.entries()) {
			expect(start).toBeCloseTo(5 + i * 0.04, 6)
		}
	})

	it("follows a WMA track across a gap longer than its jitter", async () => {
		const starts = await decodedFrom({ codec: "wmapro", stated: [5, 5.04, 9, 9.1], frameSeconds: 0.04 })

		expect(starts.map(start => Math.round(start * 1000))).toEqual([5000, 5040, 9000, 9040])
	})

	it("keeps other codecs on the timestamps the decoder states", async () => {
		const starts = await decodedFrom({ codec: "mp2", stated: [5, 5.024, 5.2], frameSeconds: 0.024 })

		expect(starts.map(start => Math.round(start * 1000))).toEqual([5000, 5024, 5200])
	})
})

// A 44.1 kHz AC-3 stream whose frames alternate between the plain and the padded size, as encoders write it.
function paddedAc3(frames: number): Uint8Array {
	return concat(...Array.from({ length: frames }, (_, i) => ac3Frame(1, 20 + (i % 2))))
}

function cacheOf(bytes: Uint8Array): BlockCache {
	return new BlockCache(bytes.length, (start, end) => Promise.resolve(bytes.slice(start, end)))
}

describe("variable unit sizes", () => {
	it("measures the average unit of a stream whose frames alternate in size", () => {
		const stream = paddedAc3(200)
		const info = measureRawStream(stream, stream.length)

		expect(info).toMatchObject({ codec: "ac3", sampleRate: 44_100, unitBytes: 835, units: 200 })
	})

	it("walks each unit's own size and lands a far start on the unit its offset names", async () => {
		const stream = paddedAc3(2000)
		const info = measureRawStream(stream.subarray(0, 262_144), stream.length)

		if (info === null) {
			throw new Error("no stream")
		}

		const packets = rawPackets(cacheOf(stream), info)
		const unitSeconds = 1536 / 44_100
		const far = await packets.first(1500 * unitSeconds + 0.001)

		expect(far?.offset).toBe(1500 * 835)
		expect(far?.index).toBe(1500)

		const sizes: number[] = []
		let packet = far

		for (let i = 0; i < 4 && packet !== null; i++) {
			sizes.push(packet.data.length)
			packet = await packets.next(packet)
		}

		expect(sizes).toEqual([834, 836, 834, 836])
		expect(packet === null ? null : packets.timestamp(packet)).toBeCloseTo(1504 * unitSeconds)
	})

	it("resyncs past a DTS-HD extension of varying size", async () => {
		const unit = (extension: number) => concat(dtsFrame(2048), Uint8Array.from([0x64, 0x58, 0x20, 0x25]), new Uint8Array(extension - 4))
		const stream = concat(unit(512), unit(800), unit(512), unit(1200), unit(512))
		const info = measureRawStream(stream, stream.length)

		if (info === null) {
			throw new Error("no stream")
		}

		const packets = rawPackets(cacheOf(stream), info)
		const sizes: number[] = []

		for (let packet = await packets.first(0); packet !== null; packet = await packets.next(packet)) {
			sizes.push(packet.data.length)
		}

		expect(sizes).toEqual([2560, 2848, 2560, 3248, 2560])
	})

	it("passes over an E-AC-3 dependent frame's sync to the next unit start", () => {
		const unit = concat(eac3Frame(0, 512), eac3Frame(1, 256))
		const bytes = concat(eac3Frame(1, 256), unit, unit, unit)

		expect(findRawSync(bytes, 0, "eac3")).toBe(0)
		expect(nextRawUnit(bytes, 0, "eac3", true)).toBe(256)
		expect(nextRawUnit(new Uint8Array(4096), 0, "eac3", true)).toBe(-1)
	})
})

describe("variable-bitrate timeline", () => {
	// DTS core frames each followed by an extension substream growing from 100 to ~2000 bytes: the bitrate rises
	// through the file, as a lossless extension's does with denser content.
	function rampingDts(units: number): Uint8Array {
		return concat(
			...Array.from({ length: units }, (_, i) =>
				concat(dtsFrame(2048), Uint8Array.from([0x64, 0x58, 0x20, 0x25]), new Uint8Array(96 + Math.floor((1900 * i) / units)))
			)
		)
	}

	async function opened(units: number) {
		const stream = rampingDts(units)
		const cache = cacheOf(stream)
		const input = { getFormat: () => Promise.reject(new Error("not a container")) }
		const raw = await rawStreamOf(cache, input as never)

		if (raw === null) {
			throw new Error("no stream")
		}

		return { stream, info: raw.info, packets: rawPackets(cache, raw.info) }
	}

	it("samples the timeline: a duration near the real one, and a tail that plays to the last unit", async () => {
		const { stream, info, packets } = await opened(1200)
		const unitSeconds = 512 / 48_000

		expect(info.variable).toBe(true)
		expect(Math.abs(info.units - 1200)).toBeLessThan(1200 * 0.02)
		expect(info.duration).toBeCloseTo(info.units * unitSeconds)

		const last = await packets.first(info.duration - unitSeconds / 2)

		expect(last === null ? null : last.offset + last.data.length).toBe(stream.length)
		expect(last?.index).toBe(info.units - 1)
		expect(last === null ? null : await packets.next(last)).toBeNull()
	})

	it("gives a unit the same bytes whether a seek reaches it or playback walks into it", async () => {
		const { info, packets } = await opened(1200)
		const unitSeconds = 512 / 48_000
		const walked = new Map<number, number>()

		for (let packet = await packets.first(0); packet !== null; packet = await packets.next(packet)) {
			expect(walked.has(packet.index)).toBe(false)
			walked.set(packet.index, packet.offset)
		}

		expect(walked.size).toBe(info.units)

		for (const index of [1, 467, 468, 469, 700, 937, info.units - 2]) {
			const sought = await packets.first(index * unitSeconds + unitSeconds / 4)

			expect([sought?.index, sought?.offset]).toEqual([index, walked.get(index)])
		}
	})
})
