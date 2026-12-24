import { readFileSync } from "node:fs"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { BasicMIDI, BasicSample, BasicSoundBank, SoundBankLoader } from "spessasynth_core"
import { exposeRangePort } from "@/lib/media/rangePort"
import { isAudioUnsupported, isSourceReadError } from "@/lib/media/remuxTypes"
import type { SampleReader } from "@/workers/remux/audioTranscode"
import type { SynthRequest, SynthResponse } from "@/workers/synth/protocol"

// The MIDI worker itself (spessasynth with the bundled SoundFont) run in this process behind a stand-in for its worker
// scope, and the remux worker's synthesizer input over it.

type Handler = (event: { data: SynthRequest & { id: number } }) => void

const scope: { handler: Handler | null; answer: (response: SynthResponse) => void } = { handler: null, answer: () => undefined }
const SOUND_FONT = readFileSync(new URL("../assets/soundfonts/GeneralUser-GS-2.0.3.sf3", import.meta.url))
// General MIDI programs that sound for as long as a note is held; the pad's release is a long one.
const ORGAN = 19
const WARM_PAD = 89
const fetches = { count: 0, fail: false }

class InProcessWorker {
	private readonly listeners: ((event: { data: SynthResponse }) => void)[] = []

	public constructor() {
		scope.answer = response => {
			for (const listener of this.listeners) {
				listener({ data: response })
			}
		}
	}

	public addEventListener(type: string, listener: (event: { data: SynthResponse }) => void): void {
		if (type === "message") {
			this.listeners.push(listener)
		}
	}

	public postMessage(message: SynthRequest & { id: number }): void {
		scope.handler?.({ data: message })
	}

	public terminate(): void {
		this.listeners.length = 0
	}
}

vi.mock("@/workers/synth/midi.worker.ts?worker", () => ({ default: InProcessWorker }))
vi.mock("@/workers/synth/module.worker.ts?worker", () => ({ default: InProcessWorker }))

beforeAll(async () => {
	Object.assign(globalThis, {
		self: {
			location: { href: "https://app.example/" },
			addEventListener: (_type: string, handler: Handler) => {
				scope.handler = handler
			},
			postMessage: (response: SynthResponse) => {
				queueMicrotask(() => {
					scope.answer(response)
				})
			},
			close: () => undefined
		}
	})
	await import("@/workers/synth/midi.worker")
})

beforeEach(() => {
	vi.stubGlobal("fetch", (url: string) => {
		fetches.count++

		return Promise.resolve(
			fetches.fail || !url.startsWith("https://app.example/") ? new Response(null, { status: 404 }) : new Response(SOUND_FONT)
		)
	})
})

function vlq(value: number): number[] {
	const out = [value & 0x7f]

	for (let rest = value >> 7; rest > 0; rest >>= 7) {
		out.unshift((rest & 0x7f) | 0x80)
	}

	return out
}

// A MIDI file of one track holding `events`, at 120 BPM (480 ticks a quarter, 960 a second).
function track(events: readonly number[]): Uint8Array {
	const body = [...events, 0x00, 0xff, 0x2f, 0x00]
	const length = body.length

	return Uint8Array.from([
		...new TextEncoder().encode("MThd"),
		...[0, 0, 0, 6],
		...[0, 0, 0, 1, 0x01, 0xe0],
		...new TextEncoder().encode("MTrk"),
		...[length >>> 24, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff],
		...body
	])
}

// `notes` piano notes, an eighth apart.
function song(notes: number): Uint8Array {
	const events = [0x00, 0xc0, 0x00]

	for (let i = 0; i < notes; i++) {
		events.push(...vlq(i === 0 ? 0 : 1), 0x90, 60 + (i % 12), 100, ...vlq(239), 0x80, 60 + (i % 12), 0)
	}

	return track(events)
}

// Notes of `program` held from and to the seconds given, in order and apart. The last voice event is the last note-off.
function held(program: number, notes: readonly (readonly [from: number, to: number])[]): Uint8Array {
	const events = [0x00, 0xc0, program]
	let at = 0

	for (const [from, to] of notes) {
		events.push(...vlq((from - at) * 960), 0x90, 60, 110, ...vlq((to - from) * 960), 0x80, 60, 0)
		at = to
	}

	return track(events)
}

function serve(bytes: Uint8Array): { port: MessagePort; size: number; reads: () => number } {
	const { port1, port2 } = new MessageChannel()
	let reads = 0

	exposeRangePort(
		port1,
		(start, end) => {
			reads++

			return Promise.resolve(bytes.slice(start, end))
		},
		new AbortController()
	)

	return { port: port2, size: bytes.length, reads: () => reads }
}

function peak(data: ArrayBuffer | ArrayBufferView): number {
	const samples = new Float32Array(data instanceof ArrayBuffer ? data : data.buffer)

	return samples.reduce((most, value) => Math.max(most, Math.abs(value)), 0)
}

// The peak of each item `reader` renders from `from` until `to` (seconds), or until the song and its release end.
async function levels(reader: SampleReader, from: number, to = Infinity): Promise<{ at: number; peak: number }[]> {
	const out: { at: number; peak: number }[] = []

	for (let item = await reader.first(from); item !== null; item = await reader.next(item)) {
		const samples = new Float32Array(item.sample.numberOfFrames)

		item.sample.copyTo(samples, { planeIndex: 0, format: "f32-planar" })
		item.sample.close()
		out.push({ at: item.timestamp, peak: peak(samples) })

		if (item.timestamp + item.duration >= to) {
			break
		}
	}

	return out
}

function loudest(parts: readonly { peak: number }[]): number {
	return Math.max(...parts.map(part => part.peak))
}

describe("MIDI synthesizer without its bank", () => {
	it("knows a song's length without its bank, and fails the read, for Retry, when the SoundFont cannot be fetched", async () => {
		const { synthAudioInput } = await import("@/workers/remux/synthAudioInput")
		const source = serve(song(2))

		fetches.fail = true
		fetches.count = 0

		try {
			const input = await synthAudioInput(source.port, source.size, "audio", { kind: "midi", key: "c" })

			expect(input.info.duration).toBeCloseTo(0.5 + 2, 1)
			expect(fetches.count).toBe(0)

			const reader = input.reader({} as never, () => false)

			await expect(reader.first(0)).rejects.toSatisfy(isSourceReadError)
			await reader.close()
			await input.close()
		} finally {
			fetches.fail = false
		}
	})
})

describe("MIDI synthesizer", () => {
	it("plays a song with its release, from where it was asked, fetching the bundled bank once for every song", async () => {
		const { synthAudioInput } = await import("@/workers/remux/synthAudioInput")
		const bytes = song(8)

		fetches.count = 0
		const first = serve(bytes)
		const input = await synthAudioInput(first.port, first.size, "audio", { kind: "midi", key: "a" })

		// Eight eighths at 120 BPM, then the two seconds of release.
		expect(input.info).toMatchObject({ codec: "midi", sampleRate: 48_000, channels: 2 })
		expect(input.info.duration).toBeCloseTo(2 + 2, 1)

		const reader = input.reader({} as never, () => false)
		const start = await reader.first(0)

		expect(start?.timestamp).toBe(0)

		// The first half second: the samples decode as the notes first sound.
		let loudest = 0

		for (let item = start; item !== null && item.timestamp < 0.5; item = await reader.next(item)) {
			const samples = new Float32Array(item.sample.numberOfFrames)

			item.sample.copyTo(samples, { planeIndex: 0, format: "f32-planar" })
			loudest = Math.max(loudest, peak(samples))
		}

		expect(loudest).toBeGreaterThan(0.001)

		// Inside the release tail: only the release plays, up to the end.
		const tail = await reader.first(3)

		expect(tail?.timestamp).toBe(3)

		await reader.close()

		const second = serve(song(4))
		const other = await synthAudioInput(second.port, second.size, "audio", { kind: "midi", key: "b" })
		const otherReader = other.reader({} as never, () => false)

		await otherReader.first(0)
		expect(fetches.count).toBe(1)

		await otherReader.close()
		await other.close()
		await input.close()
	})

	it("refuses a song past the event cap before parsing it, and what is not MIDI", async () => {
		const { synthAudioInput } = await import("@/workers/remux/synthAudioInput")
		const dense = serve(song(130_000))

		await expect(synthAudioInput(dense.port, dense.size, "audio", { kind: "midi", key: "dense" })).rejects.toSatisfy(isAudioUnsupported)

		const garbage = serve(new Uint8Array(2048).fill(7))

		await expect(synthAudioInput(garbage.port, garbage.size, "audio", { kind: "midi", key: "garbage" })).rejects.toSatisfy(
			isAudioUnsupported
		)
	})

	it("refuses a song whose header divides a beat into no ticks, which would never end", async () => {
		const { synthAudioInput } = await import("@/workers/remux/synthAudioInput")
		const bytes = song(4)

		bytes[12] = 0
		bytes[13] = 0

		const endless = serve(bytes)

		await expect(synthAudioInput(endless.port, endless.size, "audio", { kind: "midi", key: "endless" })).rejects.toSatisfy(
			isAudioUnsupported
		)
	})

	it("renders nothing past the song's end and its release", async () => {
		const { synthAudioInput } = await import("@/workers/remux/synthAudioInput")
		const source = serve(song(4))
		const input = await synthAudioInput(source.port, source.size, "audio", { kind: "midi", key: "past" })
		const reader = input.reader({} as never, () => false)

		expect(await reader.first(input.info.duration + 1)).toBeNull()
		await reader.close()
		await input.close()
	})

	it("parses an RMI's own sound bank once, however many renderers play the song", async () => {
		const { synthAudioInput } = await import("@/workers/remux/synthAudioInput")
		const bank = BasicSoundBank.getSampleSoundBankFile()
		const rmi = new Uint8Array(BasicMIDI.fromArrayBuffer(song(4).slice().buffer).writeRMIDI(bank))
		const parses = vi.spyOn(SoundBankLoader, "fromArrayBuffer")

		try {
			const source = serve(rmi)
			const input = await synthAudioInput(source.port, source.size, "audio", { kind: "midi", key: "rmi" })
			const readers = [input.reader({} as never, () => false), input.reader({} as never, () => false)]

			for (const reader of readers) {
				const first = await reader.first(0)

				first?.sample.close()
				await reader.close()
			}

			expect(parses.mock.calls.filter(([buffer]) => buffer.byteLength === bank.byteLength)).toHaveLength(1)
			await input.close()
		} finally {
			parses.mockRestore()
		}
	})

	it("releases the samples a closed renderer decoded, but those another open renderer still holds", async () => {
		const { synthAudioInput } = await import("@/workers/remux/synthAudioInput")
		const source = serve(song(8))
		const input = await synthAudioInput(source.port, source.size, "audio", { kind: "midi", key: "release" })
		const [first, second] = [input.reader({} as never, () => false), input.reader({} as never, () => false)]
		const releases = vi.spyOn(BasicSample.prototype, "releaseDecoded")

		try {
			for (const reader of [first, second]) {
				// The first note's samples decode as it sounds.
				for (let item = await reader.first(0), count = 0; item !== null && count < 8; count++) {
					const next = await reader.next(item)

					item.sample.close()
					item = next
				}
			}

			// The first's renderer is kept for the key's next reader; the second's, closed, shares its samples with it.
			await first.close()
			await second.close()
			// The closes reach the worker on a later turn.
			await new Promise(resolve => setTimeout(resolve, 50))
			expect(releases).not.toHaveBeenCalled()
			// The key's last input goes, and with it the kept renderer and what it decoded.
			await input.close()
			await vi.waitFor(() => {
				expect(releases).toHaveBeenCalled()
			})
		} finally {
			releases.mockRestore()
		}
	})

	it("plays a song again through the renderer a reader left at its end, seeking it back", async () => {
		const { synthAudioInput } = await import("@/workers/remux/synthAudioInput")
		const source = serve(song(4))
		const input = await synthAudioInput(source.port, source.size, "audio", { kind: "midi", key: "replay" })
		const done = input.reader({} as never, () => false)

		for (let item = await done.first(0); item !== null;) {
			const next = await done.next(item)

			item.sample.close()
			item = next
		}

		await done.close()

		// The next reader takes the renderer over, its sequencer stopped at the end: the first note sounds again.
		const replay = input.reader({} as never, () => false)
		let loudest = 0

		for (let item = await replay.first(0), count = 0; item !== null && count < 6; count++) {
			const samples = new Float32Array(item.sample.numberOfFrames)

			item.sample.copyTo(samples, { planeIndex: 0, format: "f32-planar" })
			loudest = Math.max(loudest, peak(samples))

			const next = await replay.next(item)

			item.sample.close()
			item = next
		}

		expect(loudest).toBeGreaterThan(0.001)
		await replay.close()
		await input.close()
	})
	it("releases the last notes at the song's end, rather than holding them through the tail", async () => {
		const { synthAudioInput } = await import("@/workers/remux/synthAudioInput")
		const source = serve(held(ORGAN, [[0, 2]]))
		const input = await synthAudioInput(source.port, source.size, "audio", { kind: "midi", key: "ending" })
		const reader = input.reader({} as never, () => false)
		const parts = await levels(reader, 0)
		const before = loudest(parts.filter(part => part.at >= 1 && part.at < 1.9))
		const tail = loudest(parts.filter(part => part.at >= 3.5))

		expect(before).toBeGreaterThan(0.01)
		expect(tail).toBeLessThan(before / 50)

		await reader.close()
		await input.close()
	})

	it("lands a seek back from the song's end where it was asked, in a rest and in the final held note alike", async () => {
		const { synthAudioInput } = await import("@/workers/remux/synthAudioInput")
		const bytes = held(ORGAN, [
			[0, 0.5],
			[2, 2.5],
			[3, 5]
		])
		const open = async (key: string) => {
			const source = serve(bytes)
			const input = await synthAudioInput(source.port, source.size, "audio", { kind: "midi", key })

			return { input, reader: input.reader({} as never, () => false) }
		}
		const finished = await open("finished")

		await levels(finished.reader, 0)

		for (const from of [1, 4]) {
			const fresh = await open(`fresh-${String(from)}`)
			const expected = await levels(fresh.reader, from)
			const actual = await levels(finished.reader, from)

			expect(actual.map(part => part.at)).toEqual(expected.map(part => part.at))

			for (const [index, part] of actual.entries()) {
				expect(Math.abs(part.peak - (expected[index]?.peak ?? 0)), `${String(part.at)} s`).toBeLessThan(0.01)
			}

			await fresh.reader.close()
			await fresh.input.close()
		}

		await finished.reader.close()
		await finished.input.close()
	})

	it("starts a seek silent on the renderer a reader left with a note sounding", async () => {
		const { synthAudioInput } = await import("@/workers/remux/synthAudioInput")
		const source = serve(
			held(WARM_PAD, [
				[0, 2],
				[8, 9]
			])
		)
		const input = await synthAudioInput(source.port, source.size, "audio", { kind: "midi", key: "ringing" })
		const left = input.reader({} as never, () => false)

		expect(loudest(await levels(left, 0, 1.5))).toBeGreaterThan(0.01)
		await left.close()
		// Kept for the key's next reader on a later turn.
		await new Promise(resolve => setTimeout(resolve, 0))

		const next = input.reader({} as never, () => false)

		expect(loudest(await levels(next, 5, 6))).toBeLessThan(0.0001)
		await next.close()
		await input.close()
	})

	it("reads a small song once, its head taken from the same bytes", async () => {
		const { synthAudioInput } = await import("@/workers/remux/synthAudioInput")
		const source = serve(song(8))
		const input = await synthAudioInput(source.port, source.size, "audio", { kind: "midi", key: "one-read" })

		expect(source.reads()).toBe(1)
		await input.close()
	})
})
