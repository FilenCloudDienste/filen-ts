import { beforeEach, describe, expect, it, vi } from "vitest"
import type { DicomWorkerApi } from "@/features/preview/workers/dicom.worker"
import type { DicomStatus } from "@/features/preview/lib/dicom/protocol"
import { EXPLICIT_LE, JPEG_BASELINE, dicomFile, encapsulated, frameOffsets, grayModule, text } from "@/tests/support/dicomBytes"

// The DICOM worker's own state across files: a second open on the same worker starts from nothing. The canvas, its
// 2D context and the frame clock are stand-ins; the file, its frames and the pipeline are real.

const h = vi.hoisted((): { api: unknown } => ({ api: null }))

vi.mock("comlink", () => ({
	expose: (api: unknown) => {
		h.api = api
	},
	transfer: <T>(value: T) => value
}))

// What the worker calls on a 2D context, each doing nothing.
const FakeContext = class {
	setTransform = vi.fn()
	clearRect = vi.fn()
	drawImage = vi.fn()
	putImageData = vi.fn()
	getImageData = (_x: number, _y: number, width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) })
	imageSmoothingEnabled = false
	imageSmoothingQuality = "low"
}

class FakeCanvas {
	width: number
	height: number

	constructor(width: number, height: number) {
		this.width = width
		this.height = height
	}

	getContext(): InstanceType<typeof FakeContext> {
		return new FakeContext()
	}
}

class FakeImageData {
	readonly data: Uint8ClampedArray
	readonly width: number
	readonly height: number

	constructor(width: number, height: number) {
		this.width = width
		this.height = height
		this.data = new Uint8ClampedArray(width * height * 4)
	}
}

// Each test's own (the config unstubs globals after each).
beforeEach(() => {
	vi.stubGlobal("OffscreenCanvas", FakeCanvas)
	vi.stubGlobal("ImageData", FakeImageData)
	vi.stubGlobal("requestAnimationFrame", (callback: (now: number) => void) =>
		setTimeout(() => {
			callback(performance.now())
		}, 0)
	)
	vi.stubGlobal("cancelAnimationFrame", (handle: ReturnType<typeof setTimeout>) => {
		clearTimeout(handle)
	})
})

await import("@/features/preview/workers/dicom.worker")

const api = h.api as DicomWorkerApi

// A 2×2 CT frame with its own window.
function ct(center: number, width: number): Uint8Array {
	return dicomFile({
		transferSyntax: EXPLICIT_LE,
		elements: [
			text(0x00080060, "CS", "CT"),
			...grayModule({ rows: 2, columns: 2, bitsAllocated: 16, bitsStored: 16, highBit: 15, signed: false }),
			text(0x00281050, "DS", String(center)),
			text(0x00281051, "DS", String(width))
		],
		pixelData: new Uint8Array(8)
	})
}

const frameTurn = () => new Promise(resolve => setTimeout(resolve, 5))

function shellPort(): { port: MessagePort; posted: DicomStatus[] } {
	const posted: DicomStatus[] = []
	const port = {
		postMessage: (message: { type: string; status?: DicomStatus }) => {
			if (message.type === "status" && message.status !== undefined) posted.push(message.status)
		},
		close: () => undefined,
		onmessage: null as ((event: { data: unknown }) => void) | null
	}

	api.attach(port as unknown as MessagePort)
	port.onmessage?.({ data: { type: "canvas", canvas: new FakeCanvas(64, 64), width: 64, height: 64, hidden: false } })

	return { port: port as unknown as MessagePort, posted }
}

describe("the DICOM worker", () => {
	it("starts a second file on the same worker from nothing: its own window, frame and view", async () => {
		const { posted } = shellPort()

		expect(api.open({ kind: "whole", bytes: ct(40, 400) }, { decodeBytes: 64 * 1024 * 1024 }).info?.rows).toBe(2)
		expect(await api.show(0)).toBe("ok")
		api.setWindow({ center: 7, width: 70 })
		await frameTurn()
		expect(posted.at(-1)?.window).toEqual({ center: 7, width: 70 })

		expect(api.open({ kind: "whole", bytes: ct(100, 1000) }, { decodeBytes: 64 * 1024 * 1024 }).info?.rows).toBe(2)
		expect(await api.show(0)).toBe("ok")
		await frameTurn()
		expect(posted.at(-1)).toMatchObject({ window: { center: 100, width: 1000 }, atDefault: true, frame: 0, failure: null })
	})

	it("windows a frame whose file names none by its own range, for the function its file names", async () => {
		const { posted } = shellPort()
		const file = (voi: string) =>
			dicomFile({
				transferSyntax: EXPLICIT_LE,
				elements: [
					...grayModule({ rows: 1, columns: 2, bitsAllocated: 16, bitsStored: 12, highBit: 11, signed: false }),
					text(0x00281053, "DS", "0.0001"),
					text(0x00281056, "CS", voi)
				],
				pixelData: new Uint8Array(Uint16Array.of(0, 4000).buffer)
			})

		for (const [voi, center, width] of [
			["LINEAR", 0.7, 1.4],
			["LINEAR_EXACT", 0.2, 0.4]
		] as const) {
			api.open({ kind: "whole", bytes: file(voi) }, { decodeBytes: 64 * 1024 * 1024 })
			expect(await api.show(0)).toBe("ok")
			await frameTurn()
			expect(posted.at(-1)?.window?.center).toBeCloseTo(center)
			expect(posted.at(-1)?.window?.width).toBeCloseTo(width)
		}
	})

	it("plays a cine loop through every frame and round again, each next frame decoded ahead of its step", async () => {
		const frames = 4
		const pixels = new Uint8Array(frames * 4).map((_, i) => Math.floor(i / 4) * 60)
		const file = dicomFile({
			transferSyntax: EXPLICIT_LE,
			elements: [
				...grayModule({ rows: 2, columns: 2, bitsAllocated: 8, bitsStored: 8, highBit: 7, signed: false, frames }),
				text(0x00181063, "DS", "1")
			],
			pixelData: pixels
		})
		const { posted } = shellPort()

		expect(api.open({ kind: "whole", bytes: file }, { decodeBytes: 64 * 1024 * 1024 }).info?.frames).toBe(frames)
		expect(await api.show(0)).toBe("ok")
		api.play(true)
		await vi.waitFor(
			() => {
				expect(posted.filter(status => status.playing).map(status => status.frame)).toEqual(expect.arrayContaining([1, 2, 3, 0]))
			},
			{ timeout: 2000 }
		)
		api.play(false)
		expect(posted.some(status => status.failure !== null)).toBe(false)
	})

	it.each([
		[60, 100, 10],
		[60, 40, 25],
		[60, 33.33, 30],
		[60, 25, 40],
		[60, 20, 50],
		[120, 33.33, 30],
		// Faster than the display: a frame of the loop each frame of the display.
		[60, 10, 60]
	])("plays a loop at its own speed: on a %i Hz display, %f ms a frame is %i a second", async (hertz, frameTimeMs, expected) => {
		// What earlier tests left scheduled runs on their clock.
		await frameTurn()

		const callbacks = new Map<number, (now: number) => void>()
		let handle = 0
		let clock = 0
		let painted = 0

		vi.stubGlobal("requestAnimationFrame", (callback: (now: number) => void) => {
			callbacks.set(++handle, callback)

			return handle
		})
		vi.stubGlobal("cancelAnimationFrame", (cancelled: number) => {
			callbacks.delete(cancelled)
		})
		vi.stubGlobal(
			"OffscreenCanvas",
			class extends FakeCanvas {
				override getContext(): InstanceType<typeof FakeContext> {
					const context = super.getContext()

					context.putImageData.mockImplementation(() => {
						painted++
					})

					return context
				}
			}
		)
		vi.spyOn(performance, "now").mockImplementation(() => clock)

		const animate = async (index: number): Promise<void> => {
			const due = [...callbacks.values()]

			callbacks.clear()
			// Timestamps are coarsened to a tenth of a millisecond.
			clock = Math.floor((index * 10_000) / hertz) / 10
			for (const callback of due) callback(clock)
			await new Promise(resolve => setImmediate(resolve))
		}
		const file = dicomFile({
			transferSyntax: EXPLICIT_LE,
			elements: [
				...grayModule({ rows: 2, columns: 2, bitsAllocated: 8, bitsStored: 8, highBit: 7, signed: false, frames: 5 }),
				text(0x00181063, "DS", String(frameTimeMs))
			],
			pixelData: new Uint8Array(20)
		})

		shellPort()
		expect(api.open({ kind: "whole", bytes: file }, { decodeBytes: 64 * 1024 * 1024 }).info?.frameTimeMs).toBe(frameTimeMs)
		expect(await api.show(0)).toBe("ok")
		await animate(0)
		painted = 0
		api.play(true)

		const seconds = 4

		for (let index = 1; index <= seconds * hertz; index++) await animate(index)

		api.play(false)

		const shown = painted

		// What is still scheduled runs on this clock.
		await animate(seconds * hertz + 1)
		await animate(seconds * hertz + 2)
		// A frame on its way out when the time is up is not counted.
		expect(Math.abs(shown - expected * seconds)).toBeLessThanOrEqual(1)
	})

	it("lets a slow decode slow playback, with no burst of steps to catch up", async () => {
		await frameTurn()

		const callbacks: ((now: number) => void)[] = []
		let clock = 0

		vi.stubGlobal("requestAnimationFrame", (callback: (now: number) => void) => callbacks.push(callback))
		vi.stubGlobal("cancelAnimationFrame", () => undefined)
		vi.spyOn(performance, "now").mockImplementation(() => clock)

		const { posted } = shellPort()
		const animate = async (now: number): Promise<number | undefined> => {
			clock = now
			for (const callback of callbacks.splice(0)) callback(now)
			await new Promise(resolve => setImmediate(resolve))
			// The status it posts.
			for (const callback of callbacks.splice(0)) callback(now)
			await new Promise(resolve => setImmediate(resolve))

			return posted.at(-1)?.frame
		}
		const file = dicomFile({
			transferSyntax: EXPLICIT_LE,
			elements: [
				...grayModule({ rows: 2, columns: 2, bitsAllocated: 8, bitsStored: 8, highBit: 7, signed: false, frames: 8 }),
				text(0x00181063, "DS", "40")
			],
			pixelData: new Uint8Array(32)
		})

		api.open({ kind: "whole", bytes: file }, { decodeBytes: 64 * 1024 * 1024 })
		expect(await api.show(0)).toBe("ok")
		api.play(true)
		// Ten frame times pass before the step can run: one step, and the next a frame time later.
		await animate(400)
		await animate(410)
		expect(posted.at(-1)?.frame).toBe(1)
		await animate(430)
		expect(posted.at(-1)?.frame).toBe(1)
		await animate(440)
		await animate(450)
		expect(posted.at(-1)?.frame).toBe(2)
		api.play(false)
		await animate(460)
	})

	it("decodes one frame at a time, a second request waiting for the first to finish", async () => {
		// Two 2 × 2 grey baseline JPEG frames: SOI, SOF0, SOS, EOI. The browser's decode is held open by the test.
		const frame = Uint8Array.from([
			0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 2, 0, 2, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0xff, 0xd9
		])
		const frames = [frame, frame]
		const file = dicomFile({
			transferSyntax: JPEG_BASELINE,
			elements: grayModule({ rows: 2, columns: 2, bitsAllocated: 8, bitsStored: 8, highBit: 7, signed: false, frames: 2 }),
			pixelData: encapsulated(frames, frameOffsets(frames))
		})
		const gates: (() => void)[] = []

		vi.stubGlobal(
			"createImageBitmap",
			() =>
				new Promise(resolve => {
					gates.push(() => {
						resolve({ width: 2, height: 2, close: () => undefined })
					})
				})
		)
		shellPort()

		expect(api.open({ kind: "whole", bytes: file }, { decodeBytes: 64 * 1024 * 1024 }).info?.frames).toBe(2)

		const first = api.show(0)
		const second = api.show(1)

		await vi.waitFor(() => {
			expect(gates).toHaveLength(1)
		})
		await frameTurn()
		// The second has not started while the first holds its decode.
		expect(gates).toHaveLength(1)
		gates[0]?.()
		await vi.waitFor(() => {
			expect(gates).toHaveLength(2)
		})
		gates[1]?.()
		expect(await first).toBe("ok")
		expect(await second).toBe("ok")
	})

	it("posts the page its status once an animation frame, however many changes come in one", async () => {
		const { posted } = shellPort()
		const file = dicomFile({
			transferSyntax: EXPLICIT_LE,
			elements: grayModule({ rows: 2, columns: 2, bitsAllocated: 8, bitsStored: 8, highBit: 7, signed: false, frames: 2 }),
			pixelData: new Uint8Array(8)
		})

		expect(api.open({ kind: "whole", bytes: file }, { decodeBytes: 64 * 1024 * 1024 }).info?.frames).toBe(2)
		expect(await api.show(0)).toBe("ok")
		await frameTurn()

		const before = posted.length

		// Play and pause, five times over, and a window dragged, all before the next frame.
		for (let i = 0; i < 5; i++) {
			api.play(true)
			api.play(false)
		}

		for (let width = 100; width < 110; width++) api.setWindow({ center: 40, width })
		await frameTurn()

		expect(posted.length - before).toBe(1)
		expect(posted.at(-1)).toMatchObject({ playing: false, window: { center: 40, width: 109 } })
	})
})
