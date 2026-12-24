import type { EncodedPacket } from "mediabunny"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BlockAbortError } from "@/lib/media/blockCache"
import type { RemuxStats } from "@/lib/media/remuxTypes"
import { sampleReader, TranscodeWriter, type SampleItem } from "@/workers/remux/audioTranscode"
import type { EncoderTarget } from "@/workers/remux/audioMix.logic"
import type { FragmentedTrackOutput } from "@/workers/remux/output"
import { PumpGate } from "@/workers/remux/pump"
import { fakeInstance } from "@/tests/support/fakeInstance"

interface FakeSample {
	timestamp: number
	duration: number
	close: () => void
}

// What each `samples(time)` call of the fake sink decodes, in call order: samples, then an abort or the end.
const decode = vi.hoisted(() => ({
	starts: [] as number[],
	runs: [] as { samples: FakeSample[]; abort: boolean }[]
}))

vi.mock("mediabunny", async importOriginal => ({
	...(await importOriginal<typeof import("mediabunny")>()),
	AudioSampleSink: class {
		public async *samples(time: number): AsyncGenerator<FakeSample, void, unknown> {
			decode.starts.push(time)

			const run = decode.runs[decode.starts.length - 1]

			for (const sample of run?.samples ?? []) {
				yield await Promise.resolve(sample)
			}

			if (run?.abort === true) {
				throw new BlockAbortError()
			}
		}
	}
}))

function decodes(...runs: { samples: FakeSample[]; abort: boolean }[]): void {
	decode.starts = []
	decode.runs = runs
}

const sample = (timestamp: number): FakeSample => ({ timestamp, duration: 1, close: vi.fn() })

function reader(isCancelled = (): boolean => false): ReturnType<typeof sampleReader> {
	return sampleReader({} as never, { decodeWaitSeconds: 0 } as RemuxStats, isCancelled)
}

describe("sampleReader", () => {
	it("restarts once where it left off after an aborted read and drops what ends before that", async () => {
		const stale = sample(1)

		decodes({ samples: [sample(0), sample(1)], abort: true }, { samples: [stale, sample(2)], abort: false })

		const samples = reader()
		const first = await samples.first(0)
		const second = first === null ? null : await samples.next(first)
		const third = second === null ? null : await samples.next(second)

		expect([first?.timestamp, second?.timestamp, third?.timestamp]).toEqual([0, 1, 2])
		expect(decode.starts).toEqual([0, 2])
		expect(stale.close).toHaveBeenCalledOnce()
	})

	it("reads on where the source goes back after a damaged timestamp", async () => {
		decodes({ samples: [sample(0), sample(1200), sample(2), sample(3)], abort: false })

		const samples = reader()
		const starts: number[] = []

		for (let item = await samples.first(0); item !== null; item = await samples.next(item)) {
			starts.push(item.timestamp)
		}

		expect(starts).toEqual([0, 1200, 2, 3])
	})

	it("rethrows a second abort in the same read", async () => {
		decodes({ samples: [], abort: true }, { samples: [], abort: true })

		await expect(reader().first(5)).rejects.toBeInstanceOf(BlockAbortError)
		expect(decode.starts).toEqual([5, 5])
	})

	it("rethrows an abort once the pump is cancelled", async () => {
		decodes({ samples: [], abort: true }, { samples: [sample(5)], abort: false })

		await expect(reader(() => true).first(5)).rejects.toBeInstanceOf(BlockAbortError)
		expect(decode.starts).toEqual([5])
	})
})

// An encoder that fails as soon as it is configured, the way a platform encoder reports a broken config.
class FailingEncoder {
	public state = "configured"
	public encodeQueueSize = 0
	private readonly onError: (error: Error) => void

	public constructor(init: { error: (error: Error) => void }) {
		this.onError = init.error
	}

	public configure(): void {
		this.onError(new Error("encoder broke"))
	}

	public close(): void {
		this.state = "closed"
	}
}

describe("TranscodeWriter", () => {
	it("closes the decoded sample when the encoder has already failed", async () => {
		vi.stubGlobal("AudioEncoder", FailingEncoder)

		const writer = new TranscodeWriter({
			target: { target: "aac", codec: "mp4a.40.2" } satisfies EncoderTarget,
			output: fakeInstance<FragmentedTrackOutput>(),
			stats: { transcodeSeconds: 0, transcodedMediaSeconds: 0 } as RemuxStats,
			layout: () => []
		})
		const close = vi.fn()
		const item = { sample: { close }, timestamp: 0, duration: 0.02, type: "key" } as unknown as SampleItem

		await expect(writer.write(item)).rejects.toThrow("encoder broke")
		expect(close).toHaveBeenCalledOnce()
	})
})

class FakeChunk {
	public readonly type = "key"
	public readonly byteLength = 0
	public readonly timestamp: number
	public readonly duration: number

	public constructor(timestamp: number, duration: number) {
		this.timestamp = timestamp
		this.duration = duration
	}

	public copyTo(): void {
		return undefined
	}
}

// Encodes one chunk per input the way Chromium's and Firefox's encoders time them: from the first input's timestamp
// on, by counting frames, whatever the later inputs say.
class CountingEncoder {
	public static readonly instances: CountingEncoder[] = []

	public state = "configured"
	public encodeQueueSize = 0
	public readonly inputs: { timestamp: number; frames: number; silent: boolean }[] = []
	private base: number | null = null
	private frames = 0
	private readonly onOutput: (chunk: unknown) => void

	public constructor(init: { output: (chunk: unknown) => void }) {
		this.onOutput = init.output
		CountingEncoder.instances.push(this)
	}

	public configure(): void {
		return undefined
	}

	public addEventListener(): void {
		return undefined
	}

	public encode(data: FakeAudioData): void {
		const { timestamp, numberOfFrames: frames } = data.init

		if (this.state === "closed") {
			throw new Error("encoder closed")
		}

		this.base ??= timestamp
		this.inputs.push({ timestamp, frames, silent: data.init.data.every(value => value === 0) })
		this.onOutput(new FakeChunk(this.base + (this.frames * 1_000_000) / 48_000, (frames * 1_000_000) / 48_000))
		this.frames += frames
	}

	public flush(): Promise<void> {
		return Promise.resolve()
	}

	public close(): void {
		this.state = "closed"
	}
}

class FakeAudioData {
	public readonly init: { timestamp: number; numberOfFrames: number; data: Float32Array }

	public constructor(init: { timestamp: number; numberOfFrames: number; data: Float32Array }) {
		this.init = init
	}

	public close(): void {
		return undefined
	}
}

// AC-3's block at 48 kHz: 32 ms.
const BLOCK = 1536

function block(timestamp: number): { item: SampleItem; close: ReturnType<typeof vi.fn> } {
	const close = vi.fn()
	const decoded = {
		timestamp,
		duration: BLOCK / 48_000,
		microsecondTimestamp: Math.trunc(timestamp * 1_000_000),
		microsecondDuration: (BLOCK * 1_000_000) / 48_000,
		numberOfFrames: BLOCK,
		numberOfChannels: 2,
		sampleRate: 48_000,
		copyTo: (plane: Float32Array) => {
			plane.fill(0.5)
		},
		close
	}

	return { item: { timestamp, duration: decoded.duration, type: "key", sample: decoded } as unknown as SampleItem, close }
}

// `seconds` of consecutive blocks from `start` on.
function blocks(start: number, seconds: number): ReturnType<typeof block>[] {
	return Array.from({ length: Math.ceil((seconds * 48_000) / BLOCK) }, (_, index) => block(start + (index * BLOCK) / 48_000))
}

function counting(gate = new PumpGate(Number.POSITIVE_INFINITY)) {
	vi.stubGlobal("AudioEncoder", CountingEncoder)
	vi.stubGlobal("AudioData", FakeAudioData)
	vi.stubGlobal("EncodedVideoChunk", FakeChunk)
	vi.stubGlobal("EncodedAudioChunk", FakeChunk)

	const packets: EncodedPacket[] = []
	const stats = { transcodeSeconds: 0, transcodedMediaSeconds: 0 } as RemuxStats
	const writer = new TranscodeWriter({
		target: { target: "aac", codec: "mp4a.40.2" },
		output: fakeInstance<FragmentedTrackOutput>({
			write: packet => {
				packets.push(packet)
				gate.noteFlushed(packet.timestamp)

				return Promise.resolve()
			},
			waitForRoom: () => gate.waitForRoom(),
			end: () => Promise.resolve()
		}),
		stats,
		layout: () => ["FL", "FR"]
	})
	const encoder = CountingEncoder.instances.at(-1)

	if (encoder === undefined) {
		throw new Error("no encoder")
	}

	return { writer, encoder, packets, stats }
}

// Every input starts where the one before it ended.
function expectContinuous(inputs: CountingEncoder["inputs"]): void {
	for (const [index, input] of inputs.entries()) {
		const before = inputs[index - 1]

		if (before !== undefined) {
			expect(input.timestamp).toBeCloseTo(before.timestamp + (before.frames * 1_000_000) / 48_000, 3)
		}
	}
}

describe("TranscodeWriter across jumps in the source", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it.each([
		["a 2 s gap", 2],
		["a gap just over one block", 0.033]
	])("fills %s with silence, so what follows is written at the source's time", async (_, gap) => {
		const { writer, encoder, packets } = counting()
		const start = 1
		const after = blocks(start + 2 * (BLOCK / 48_000) + gap, 2)

		await writer.write(block(start).item)
		await writer.write(block(start + BLOCK / 48_000).item)

		for (const { item } of after) {
			await writer.write(item)
		}

		const silent = encoder.inputs.filter(input => input.silent)

		expect(encoder.inputs[0]?.timestamp).toBe(1_000_000)
		expect(encoder.inputs.at(-1)?.silent).toBe(false)
		expect(silent.reduce((sum, input) => sum + input.frames, 0)).toBe(Math.round(gap * 48_000))
		expectContinuous(encoder.inputs)
		// Within a frame.
		expect(Math.abs((packets.at(-1)?.timestamp ?? 0) - (after.at(-1)?.item.timestamp ?? 0))).toBeLessThan(1 / 48_000)
		expect(after.every(({ close }) => close.mock.calls.length === 1)).toBe(true)
	})

	it("fills a gap the track ends shortly after", async () => {
		const { writer, encoder, packets } = counting()

		await writer.write(block(0).item)
		await writer.write(block(5).item)
		await writer.end()

		expectContinuous(encoder.inputs)
		expect(Math.abs((packets.at(-1)?.timestamp ?? 0) - 5)).toBeLessThan(1 / 48_000)
	})

	it.each([
		["5 s", 5],
		["20 min", 1200]
	])("plays on through a few blocks stamped %s ahead of the rest", async (_, ahead) => {
		const { writer, encoder, packets } = counting()
		const seconds = BLOCK / 48_000
		// One damaged timestamp moves every frame of its MPEG-TS packet.
		const written = Array.from({ length: 100 }, (_block, index) => block(1 + index * seconds + (index >= 40 && index < 45 ? ahead : 0)))

		for (const { item } of written) {
			await writer.write(item)
		}

		expect(encoder.inputs).toHaveLength(100)
		expect(encoder.inputs.some(input => input.silent)).toBe(false)
		expectContinuous(encoder.inputs)
		expect(Math.abs((packets.at(-1)?.timestamp ?? 0) - (1 + 99 * seconds))).toBeLessThan(1 / 48_000)
		expect(written.every(({ close }) => close.mock.calls.length === 1)).toBe(true)
	})

	it.each([
		["5 s", 5],
		["20 min", 1200]
	])("fills a gap at its own length when blocks stamped %s ahead follow it", async (_, ahead) => {
		const { writer, encoder, packets } = counting()
		const seconds = BLOCK / 48_000
		const written = Array.from({ length: 100 }, (_block, index) =>
			block(1 + index * seconds + (index >= 40 ? 0.1 : 0) + (index >= 50 && index < 55 ? ahead : 0))
		)

		for (const { item } of written) {
			await writer.write(item)
		}

		await writer.end()

		const silent = encoder.inputs.filter(input => input.silent)

		expect(encoder.inputs.length - silent.length).toBe(100)
		expect(silent.reduce((sum, input) => sum + input.frames, 0)).toBe(4800)
		expectContinuous(encoder.inputs)
		expect(Math.abs((packets.at(-1)?.timestamp ?? 0) - (1.1 + 99 * seconds))).toBeLessThan(1 / 48_000)
		expect(written.every(({ close }) => close.mock.calls.length === 1)).toBe(true)
	})

	it("fills gaps that follow each other within a second, holding no more than about a second", async () => {
		const { writer, encoder, packets } = counting()
		const seconds = BLOCK / 48_000
		const written = Array.from({ length: 200 }, (_, index) => block(1 + index * seconds + Math.floor(index / 10) * 0.1))
		let held = 0

		for (const [index, { item }] of written.entries()) {
			await writer.write(item)
			held = Math.max(held, index + 1 - written.filter(({ close }) => close.mock.calls.length === 1).length)
		}

		await writer.end()

		expect(held * seconds).toBeLessThanOrEqual(1 + seconds)
		expectContinuous(encoder.inputs)
		expect(Math.abs((packets.at(-1)?.timestamp ?? 0) - (1 + 199 * seconds + 1.9))).toBeLessThan(1 / 48_000)
	})

	it("plays the last blocks on when they are stamped minutes ahead", async () => {
		const { writer, encoder, packets } = counting()

		await writer.write(block(1).item)

		for (const { item } of blocks(1200, 0.3)) {
			await writer.write(item)
		}

		await writer.end()

		expect(encoder.inputs.some(input => input.silent)).toBe(false)
		expectContinuous(encoder.inputs)
		expect(packets.at(-1)?.timestamp).toBeLessThan(2)
	})

	it("frees the blocks it holds back when it is closed", async () => {
		const { writer, encoder } = counting()
		const late = block(5)

		await writer.write(block(0).item)
		await writer.write(late.item)
		expect(late.close).not.toHaveBeenCalled()
		writer.close()

		expect(late.close).toHaveBeenCalledOnce()
		expect(encoder.inputs).toHaveLength(1)
	})

	it("drops blocks an overlap covers and never goes back in time", async () => {
		const { writer, encoder, packets } = counting()
		const seconds = BLOCK / 48_000

		for (let index = 0; index < 10; index++) {
			await writer.write(block(1 + index * seconds).item)
		}

		// Five blocks back, then on past where the first run ended.
		const repeated = Array.from({ length: 10 }, (_, index) => block(1 + (index + 5) * seconds))

		for (const { item } of repeated) {
			await writer.write(item)
		}

		expect(repeated.every(({ close }) => close.mock.calls.length === 1)).toBe(true)
		expectContinuous(encoder.inputs)
		expect(encoder.inputs.some(input => input.silent)).toBe(false)
		// The last block is due at 14 blocks in; one block of slack is what passes for continuous.
		expect(Math.abs((packets.at(-1)?.timestamp ?? 0) - (1 + 14 * seconds))).toBeLessThanOrEqual(seconds + 1e-6)
	})

	it("fills no further than the buffer horizon, and stops when the pump is cancelled", async () => {
		const gate = new PumpGate(10)
		const { writer, encoder, packets } = counting(gate)
		const late = blocks(600, 2)

		await writer.write(block(0).item)

		const writing = (async () => {
			for (const { item } of late) {
				await writer.write(item)
			}
		})()

		await vi.waitFor(() => {
			expect(gate.flushedUntil).toBeGreaterThanOrEqual(10)
		})

		expect(packets.at(-1)?.timestamp).toBeLessThan(11)
		gate.setHorizon(20)
		await vi.waitFor(() => {
			expect(gate.flushedUntil).toBeGreaterThanOrEqual(20)
		})

		gate.cancel()
		await writing
		writer.close()

		expect(packets.at(-1)?.timestamp).toBeLessThan(21)
		expect(late.every(({ close }) => close.mock.calls.length === 1)).toBe(true)
		expect(encoder.inputs.at(-1)?.silent).toBe(true)
	})

	it("stops a fill waiting on the encoder once that is closed", async () => {
		const { writer, encoder } = counting()

		await writer.write(block(0).item)
		encoder.encodeQueueSize = 100

		const late = blocks(600, 2)
		const writing = (async () => {
			for (const { item } of late) {
				await writer.write(item)
			}
		})()

		await vi.waitFor(() => {
			expect(encoder.inputs.length).toBe(2)
		})
		writer.close()
		await writing

		expect(encoder.inputs.map(input => input.silent)).toEqual([false, true])
		expect(late[0]?.close).toHaveBeenCalledOnce()
	})

	it("counts neither the silence nor the wait for room as transcoding", async () => {
		const { writer, stats } = counting()

		await writer.write(block(0).item)
		await writer.write(block(5).item)
		await writer.end()

		expect(stats.transcodedMediaSeconds).toBeCloseTo((2 * BLOCK) / 48_000)
	})
})
