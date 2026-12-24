import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { CustomSource, Input, MP4 } from "mediabunny"
import { bytesReadRange, probeSource, probeVideo } from "@filen/shared/videos"
import type { VideoEditRecipe } from "@/features/preview/videoEdit/types"
import type { PreviewWorkerApi } from "@/features/preview/videoEdit/worker/preview.worker"
import { planExport, plannedRanges } from "@/features/preview/videoEdit/lib/plan"
import { FrameDecodeError } from "@/features/preview/videoEdit/worker/gopDecoder"
import { firstFragmentInMoovMp4, fragmentedMp4 } from "@/tests/support/fragmentedMp4"
import { ALL_ENCODERS, recipeFor } from "@/tests/support/videoEditRecipe"

// The preview worker's own surface over a real demuxer: filter thumbnails (one decode, a pass per filter, their own
// supersede counter, behind stage frames), the stage's text textures, and the worker-wide decoder suspension. The
// decoder and the GPU pass are stand-ins, tested on their own.

const h = vi.hoisted(() => ({
	expose: vi.fn(),
	decodes: [] as { time: number; current: () => boolean; gate: PromiseWithResolvers<undefined> }[],
	released: 0,
	renders: [] as { filter: string | null; text: number; width: number; height: number }[],
	pruned: [] as number[],
	source: { bytes: null as Uint8Array | null },
	// The open block inputs' reads wait for this one, when set as they are opened.
	readGate: null as Promise<undefined> | null,
	blocks: [] as { closed: number }[],
	// Every keyframe still asked for, answered at once or by `onKeyFrame`.
	keyFrames: [] as { time: number; current: () => boolean }[],
	onKeyFrame: null as ((time: number) => Promise<void>) | null,
	bitmaps: [] as { closed: boolean }[]
}))

// The fixture file (made before the worker module loads).
function sourceBytes(): Uint8Array {
	if (h.source.bytes === null) {
		throw new Error("no fixture yet")
	}

	return h.source.bytes
}

vi.mock("comlink", () => ({
	expose: h.expose,
	transfer: <T>(value: T) => value,
	releaseProxy: Symbol("releaseProxy")
}))

vi.mock("@/lib/media/blockInput", () => ({
	openBlockInput: () => {
		const bytes = sourceBytes()
		const gate = h.readGate
		const block = { closed: 0 }

		h.blocks.push(block)

		return {
			input: new Input({
				formats: [MP4],
				source: new CustomSource({
					getSize: () => bytes.length,
					read: async (start, end) => {
						await gate

						return bytes.subarray(start, end)
					}
				})
			}),
			cache: { size: bytes.length, read: (start: number, end: number) => bytes.subarray(start, end) },
			close: () => {
				block.closed++
			}
		}
	}
}))

vi.mock("@/features/preview/videoEdit/worker/preview.logic", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/preview/videoEdit/worker/preview.logic")>()

	// No WebCodecs in the test runner: the source is taken as decodable.
	return {
		...actual,
		sourceInfo: (...args: Parameters<typeof actual.sourceInfo>) => ({ ...actual.sourceInfo(...args), previewable: true })
	}
})

vi.mock("@/features/preview/videoEdit/worker/gopDecoder", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/preview/videoEdit/worker/gopDecoder")>()

	class FakeGopDecoder {
		public async frameAt(time: number, current: () => boolean): Promise<VideoFrame> {
			const gate = Promise.withResolvers<undefined>()

			h.decodes.push({ time, current, gate })
			await gate.promise

			if (!current()) {
				throw new actual.SupersededError()
			}

			return { timestamp: time * 1e6, close: vi.fn() } as unknown as VideoFrame
		}

		public async keyFrameAt(time: number, current: () => boolean): Promise<VideoFrame> {
			h.keyFrames.push({ time, current })
			await h.onKeyFrame?.(time)

			if (!current()) {
				throw new actual.SupersededError()
			}

			return { timestamp: time * 1e6, close: vi.fn() } as unknown as VideoFrame
		}

		public release(): void {
			h.released++
		}

		public close(): void {
			h.released++
		}
	}

	return { ...actual, GopDecoder: FakeGopDecoder }
})

vi.mock("@/features/preview/videoEdit/gl/pipeline", () => ({
	createFramePipeline: () => ({
		renderBitmap: (_frame: VideoFrame, recipe: VideoEditRecipe, width: number, height: number) => {
			h.renders.push({ filter: recipe.filter, text: recipe.text.length, width, height })

			return { width, height, close: vi.fn() }
		},
		pruneText: (overlays: readonly unknown[]) => {
			h.pruned.push(overlays.length)
		},
		dispose: vi.fn()
	})
}))

vi.mock("@/features/preview/videoEdit/worker/waveform", () => ({
	WaveformTap: class {
		public start = vi.fn()
		public close = vi.fn()
	}
}))

class FakeCanvas {
	public width: number
	public height: number

	public constructor(width: number, height: number) {
		this.width = width
		this.height = height
	}

	public getContext(): unknown {
		return { translate: vi.fn(), rotate: vi.fn(), drawImage: vi.fn() }
	}

	public transferToImageBitmap(): unknown {
		const state = { closed: false }

		h.bitmaps.push(state)

		return {
			close: () => {
				state.closed = true
			}
		}
	}
}

let api: PreviewWorkerApi

const TEXT = { id: "t", text: "Hi", startSec: 0, endSec: 9, x: 0.5, y: 0.5, size: 0.1, color: "#fff", background: false }

beforeAll(async () => {
	h.source.bytes = await fragmentedMp4({ seconds: 4, audio: false, fastStart: "in-memory" })
	await import("@/features/preview/videoEdit/worker/preview.worker")
	api = h.expose.mock.calls[0]?.[0] as PreviewWorkerApi
})

beforeEach(async () => {
	vi.stubGlobal("OffscreenCanvas", FakeCanvas)
	h.decodes.length = 0
	h.renders.length = 0
	h.pruned.length = 0
	h.readGate = null
	h.blocks.length = 0
	h.keyFrames.length = 0
	h.onKeyFrame = null
	h.bitmaps.length = 0
	api.resumeDecoding()
	await api.open({ port: {} as MessagePort, size: sourceBytes().length, probe: null })
})

afterEach(() => {
	api.close()
})

// Lets the pending decode at `index` answer once it was asked.
async function answer(index: number): Promise<void> {
	await vi.waitFor(() => {
		expect(h.decodes[index]).toBeDefined()
	})
	h.decodes[index]?.gate.resolve(undefined)
}

describe("preview worker", () => {
	it("decodes once and draws one thumbnail per filter, without the text boxes", async () => {
		const recipe = recipeFor(4, { text: [TEXT] })
		const pending = api.filterThumbnails(1, recipe, [null, "vivid", "mono"], 64)

		await answer(0)

		const thumbnails = await pending

		expect(h.decodes).toHaveLength(1)
		expect(thumbnails.map(thumbnail => thumbnail.filter)).toEqual([null, "vivid", "mono"])
		expect(h.renders.map(render => render.filter)).toEqual([null, "vivid", "mono"])
		expect(h.renders.every(render => render.text === 0 && render.height <= 64)).toBe(true)
		// Thumbnails never prune the stage's text textures.
		expect(h.pruned).toEqual([])
	})

	it("never lets thumbnails and stage frames supersede each other; a newer thumbnail call supersedes an older", async () => {
		const recipe = recipeFor(4, { text: [TEXT] })
		const stage = api.frameAt(1, recipe, 640)

		// Stage first; the thumbnail call waits behind it.
		const thumbnails = api.filterThumbnails(1, recipe, [null], 64)

		await answer(0)

		expect((await stage).width).toBeGreaterThan(0)
		// The stage's own text boxes are kept, by id.
		expect(h.pruned).toEqual([1])

		await answer(1)

		expect(await thumbnails).toHaveLength(1)

		const older = api.filterThumbnails(2, recipe, [null], 64)

		await vi.waitFor(() => {
			expect(h.decodes[2]).toBeDefined()
		})

		const newer = api.filterThumbnails(2, recipe, ["vivid"], 64)

		h.decodes[2]?.gate.resolve(undefined)
		await expect(older).rejects.toMatchObject({ name: "AbortError" })
		await answer(3)
		expect((await newer)[0]?.filter).toBe("vivid")
	})

	it("steps a thumbnail decode aside for a stage frame and resumes it after", async () => {
		const recipe = recipeFor(4)
		const thumbnails = api.filterThumbnails(1, recipe, [null], 64)

		await vi.waitFor(() => {
			expect(h.decodes[0]).toBeDefined()
		})

		const stage = api.frameAt(3, recipe, 640)

		// A stage frame is waiting: the thumbnail's decode is no longer current, and stops.
		expect(h.decodes[0]?.current()).toBe(false)
		h.decodes[0]?.gate.resolve(undefined)
		await answer(1)
		expect(await stage).toBeDefined()
		await answer(2)
		expect(await thumbnails).toHaveLength(1)
		expect(h.decodes.map(decode => decode.time)).toEqual([1, 3, 1])
	})

	it("finishes a still although stage frames arrive after it", async () => {
		const recipe = recipeFor(4)
		const still = api.stillAt(2, recipe, 1920)

		await vi.waitFor(() => {
			expect(h.decodes[0]).toBeDefined()
		})

		// The stage frame a pause posts right after: it waits for the still, and never makes it stale.
		const stage = api.frameAt(2, recipe, 640)

		expect(h.decodes[0]?.current()).toBe(true)
		h.decodes[0]?.gate.resolve(undefined)
		expect(await still).toBeDefined()
		await answer(1)
		expect(await stage).toBeDefined()
		// A still never prunes the stage's text textures.
		expect(h.pruned).toEqual([0])
	})

	it("never supersedes a stage frame in flight with a still; a newer still supersedes an older", async () => {
		const recipe = recipeFor(4)
		const stage = api.frameAt(1, recipe, 640)

		await vi.waitFor(() => {
			expect(h.decodes[0]).toBeDefined()
		})

		const older = api.stillAt(1, recipe, 1920)

		expect(h.decodes[0]?.current()).toBe(true)
		h.decodes[0]?.gate.resolve(undefined)
		expect(await stage).toBeDefined()

		await vi.waitFor(() => {
			expect(h.decodes[1]).toBeDefined()
		})

		const newer = api.stillAt(3, recipe, 1920)

		h.decodes[1]?.gate.resolve(undefined)
		await expect(older).rejects.toMatchObject({ name: "AbortError" })
		await answer(2)
		expect(await newer).toBeDefined()
	})

	it("opens a source suspended while decoding is suspended, until resumed", async () => {
		api.suspendDecoding()
		api.close()
		await api.open({ port: {} as MessagePort, size: sourceBytes().length, probe: null })

		await expect(api.frameAt(1, recipeFor(4), 640)).rejects.toMatchObject({ name: "AbortError" })
		await expect(api.filterThumbnails(1, recipeFor(4), [null], 64)).rejects.toMatchObject({ name: "AbortError" })
		await expect(api.stillAt(1, recipeFor(4), 640)).rejects.toMatchObject({ name: "AbortError" })
		expect(h.decodes).toEqual([])

		api.resumeDecoding()

		const frame = api.frameAt(1, recipeFor(4), 640)

		await answer(0)
		expect(await frame).toBeDefined()
	})
})

describe("preview worker, a source overtaken while it opens", () => {
	const open = () => api.open({ port: {} as MessagePort, size: sourceBytes().length, probe: null })

	it("ends an open that close() overtakes, at once, and never makes it current", async () => {
		const gate = Promise.withResolvers<undefined>()

		h.readGate = gate.promise

		const opening = open()

		expect(h.blocks).toHaveLength(2)
		api.close()
		// Its reads stop now, not once the demuxer is done.
		expect(h.blocks[1]?.closed).toBeGreaterThan(0)

		gate.resolve(undefined)
		await expect(opening).rejects.toMatchObject({ name: "AbortError" })
		await expect(api.frameAt(1, recipeFor(4), 640)).rejects.toThrow("no video open")
	})

	it("ends an open a newer one overtakes; the newer still answers frames", async () => {
		const gate = Promise.withResolvers<undefined>()

		h.readGate = gate.promise

		const older = open()

		h.readGate = null

		const newer = open()

		expect(h.blocks[1]?.closed).toBeGreaterThan(0)
		await newer
		gate.resolve(undefined)
		await expect(older).rejects.toMatchObject({ name: "AbortError" })
		expect(h.blocks[2]?.closed).toBe(0)

		const frame = api.frameAt(1, recipeFor(4), 640)

		await answer(0)
		expect(await frame).toBeDefined()

		api.close()
		expect(h.blocks[2]?.closed).toBeGreaterThan(0)
	})

	it("reports a source that fails to open as it failed, and opens the next", async () => {
		const failure = new Error("read failed")
		const gate = Promise.withResolvers<undefined>()

		h.readGate = gate.promise

		const failing = open()

		gate.reject(failure)
		await expect(failing).rejects.toThrow("read failed")

		h.readGate = null
		expect((await open()).duration).toBeCloseTo(4, 1)
	})
})

describe("preview worker filmstrip", () => {
	let ordinary: Uint8Array | null
	let long: Uint8Array

	beforeAll(async () => {
		long = await fragmentedMp4({ seconds: 20, audio: false, fastStart: "in-memory" })
	})

	// Ten keyframes, two seconds apart.
	const times = Array.from({ length: 10 }, (_, index) => index * 2)

	beforeEach(async () => {
		ordinary = h.source.bytes
		h.source.bytes = long
		await api.open({ port: {} as MessagePort, size: long.length, probe: null })
	})

	afterEach(() => {
		h.source.bytes = ordinary
	})

	function failingAt(bad: readonly number[], error: () => Error = () => new FrameDecodeError(new Error("damaged"))) {
		h.onKeyFrame = time => (bad.includes(Math.round(time)) ? Promise.reject(error()) : Promise.resolve())
	}

	it("leaves out a keyframe that does not decode and answers the others", async () => {
		failingAt([2, 10, 12])

		const stills = await api.filmstrip(1, times, 40)

		expect(stills.map(still => still.time)).toEqual(times.filter(time => ![2, 10, 12].includes(time)))
		expect(h.bitmaps.every(bitmap => !bitmap.closed)).toBe(true)
	})

	it("stops after a few failures in a row, keeping the stills it made", async () => {
		failingAt(times.slice(2))

		expect((await api.filmstrip(1, times, 40)).map(still => still.time)).toEqual([0, 2])
		expect(h.keyFrames.length).toBeLessThan(times.length)
	})

	it("rejects when nothing decodes, without trying every keyframe", async () => {
		failingAt(times)

		await expect(api.filmstrip(1, times, 40)).rejects.toBeInstanceOf(FrameDecodeError)
		expect(h.keyFrames.length).toBeLessThan(times.length)
	})

	it("still rejects a failed read, closing the stills already made", async () => {
		failingAt([6], () => new Error("read failed"))

		await expect(api.filmstrip(1, times, 40)).rejects.toThrow("read failed")
		expect(h.bitmaps).toHaveLength(3)
		expect(h.bitmaps.every(bitmap => bitmap.closed)).toBe(true)
	})

	it("ends the still in progress when decoding is suspended, not when the filmstrip is cancelled", async () => {
		const gate = Promise.withResolvers<undefined>()

		h.onKeyFrame = time => (time < 1 ? Promise.resolve() : gate.promise)

		const cancelled = api.filmstrip(1, times, 40)

		await vi.waitFor(() => {
			expect(h.keyFrames).toHaveLength(2)
		})
		api.cancelFilmstrip(1)
		expect(h.keyFrames[1]?.current()).toBe(true)
		api.suspendDecoding()
		expect(h.keyFrames[1]?.current()).toBe(false)
		gate.resolve(undefined)

		expect((await cancelled).map(still => still.time)).toEqual([0])
		expect(h.keyFrames).toHaveLength(2)
	})
})

describe("preview worker over a fragmented source whose moov holds the first fragment", () => {
	const whole = (): Uint8Array => {
		const bytes = h.source.bytes

		if (bytes === null) {
			throw new Error("no fixture yet")
		}

		return bytes
	}
	let ordinary: Uint8Array

	beforeAll(() => {
		ordinary = whole()
	})

	afterEach(() => {
		h.source.bytes = ordinary
	})

	async function openProbed(bytes: Uint8Array) {
		h.source.bytes = bytes

		return api.open({
			port: {} as MessagePort,
			size: bytes.length,
			probe: await probeVideo(probeSource(bytes.length, bytesReadRange(bytes), "full"), "full")
		})
	}

	it("keeps every frame in an edit that only turns the picture", async () => {
		const info = await openProbed(firstFragmentInMoovMp4({ gops: 5 }))
		const recipe = recipeFor(info.duration, { rotate: 90 })

		expect(info.duration).toBe(10)
		expect(Array.from(info.keyframes)).toEqual([0, 2, 4, 6, 8])
		expect(planExport(recipe, info, ALL_ENCODERS).mode).toBe("copy")
		expect(plannedRanges(recipe, info, "copy")).toEqual([{ start: 0, end: 10 }])
	})

	it("lists the moov's keyframes at the times their frames are shown", async () => {
		const info = await openProbed(firstFragmentInMoovMp4({ gops: 4, shownLate: 2 }))

		expect(Array.from(info.keyframes)).toEqual([0.08, 2.08, 4.08, 6.08])
	})

	it("takes the demuxer's duration of a file whose end the probe does not know", async () => {
		const info = await openProbed(firstFragmentInMoovMp4({ gops: 5, mfra: false }))

		expect(info.duration).toBeCloseTo(10, 3)
	})
})
