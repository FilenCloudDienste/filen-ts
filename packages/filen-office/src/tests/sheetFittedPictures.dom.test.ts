// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FittedPictures, wantsFit } from "../react/sheet/drawings/fitted"

// Copies of pictures far larger than their boxes: made from the encoded picture held in memory (the app's
// Content-Security-Policy lets no page fetch a blob URL), a few at a time, never of one that may be animated.

const SIZE = { width: 192, height: 128 }
const pending: (() => void)[] = []
const bitmap = vi.fn((_blob: Blob, _options: ImageBitmapOptions) => {
	return new Promise(resolve => {
		pending.push(() => {
			resolve({ close: () => undefined })
		})
	})
})

beforeEach(() => {
	pending.length = 0
	bitmap.mockClear()
	vi.stubGlobal("createImageBitmap", bitmap)
	vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Refused to connect because it violates connect-src")))
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: () => undefined } as never)
	vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(callback => {
		callback(new Blob(["copy"], { type: "image/png" }))
	})
})
afterEach(() => {
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

const turn = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

async function decodeAll(): Promise<void> {
	await turn()

	while (pending.length > 0) {
		for (const next of pending.splice(0)) next()

		await turn()
	}
}

describe("copies of pictures at their box's size", () => {
	it("come from the picture's own blob, without a request, once for each part and size", async () => {
		const pictures = new FittedPictures()
		const blob = new Blob(["picture"], { type: "image/jpeg" })
		const first = pictures.acquire("xl/media/image1.jpeg", blob, SIZE)
		const second = pictures.acquire("xl/media/image1.jpeg", blob, SIZE)

		await decodeAll()
		expect(await first.url).toMatch(/^blob:/)
		expect(await second.url).toBe(await first.url)
		expect(bitmap).toHaveBeenCalledTimes(1)
		expect(bitmap.mock.calls[0]?.[0]).toBe(blob)
		pictures.dispose()
	})

	it("decode two at a time, and none that waits when the view goes", async () => {
		const pictures = new FittedPictures()
		const urls = [1, 2, 3, 4].map(k => pictures.acquire(`xl/media/image${String(k)}.png`, new Blob([String(k)]), SIZE).url)

		await turn()
		expect(bitmap).toHaveBeenCalledTimes(2)
		pictures.dispose()
		await decodeAll()
		expect(await Promise.all(urls)).toEqual([undefined, undefined, undefined, undefined])
		expect(bitmap).toHaveBeenCalledTimes(2)
	})

	it("are not made at a size nobody shows any more", async () => {
		const pictures = new FittedPictures()
		const blob = new Blob(["picture"], { type: "image/jpeg" })
		const encode = vi.mocked(HTMLCanvasElement.prototype.toBlob)
		const at = (width: number) => pictures.acquire("xl/media/image1.jpeg", blob, { width, height: 128 })
		const widths = (): (number | undefined)[] => bitmap.mock.calls.map(call => call[1].resizeWidth)
		const steps = [64, 128, 192, 256, 320].map(at)

		await turn()

		for (const step of steps.slice(0, 4)) step.release()

		// Released twice, it stays the one of those who still hold it.
		const again = at(320)

		again.release()
		again.release()
		await decodeAll()
		expect(await Promise.all(steps.map(step => step.url))).toEqual([
			undefined,
			undefined,
			undefined,
			undefined,
			expect.stringMatching(/^blob:/)
		])
		// The two under way when they were let go are not encoded either.
		expect(widths()).toEqual([64, 128, 320])
		expect(encode).toHaveBeenCalledTimes(1)

		// One taken again before its turn is made; one taken again after it was dropped is made anew.
		const first = at(64)
		const second = at(128)
		const third = at(192)

		await turn()
		third.release()

		const taken = at(192)

		await decodeAll()
		expect(await taken.url).toMatch(/^blob:/)
		expect(await first.url).toMatch(/^blob:/)
		expect(await second.url).toMatch(/^blob:/)
		expect(widths()).toEqual([64, 128, 320, 64, 128, 192])
		pictures.dispose()
	})

	it("are not made of a GIF or WebP, whose copy would stand still", () => {
		const pixels = 4000 * 3000

		expect((["png", "jpeg", "bmp", "gif", "webp"] as const).map(format => wantsFit(pixels, SIZE, format))).toEqual([
			true,
			true,
			true,
			false,
			false
		])
		expect(wantsFit(200 * 200, SIZE, "png")).toBe(false)
	})
})
