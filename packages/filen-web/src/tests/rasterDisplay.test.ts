import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { displayBitmap } from "@/features/preview/lib/rasterCodecs/display"
import type { DecodedRaster } from "@/features/preview/lib/rasterCodecs/raster"

// The display path's bitmap: scaled to the long side asked and to the pixel budget, and the decoded RGBA freed as
// soon as the bitmap holds its copy. createImageBitmap is the browser's; a fake one answers at the size it is asked.

class FakeImageData {
	readonly data: Uint8ClampedArray
	readonly width: number
	readonly height: number
	readonly settings: ImageDataSettings | undefined

	constructor(data: Uint8ClampedArray, width: number, height: number, settings?: ImageDataSettings) {
		this.data = data
		this.width = width
		this.height = height
		this.settings = settings
	}
}

function raster(width: number, height: number): DecodedRaster {
	return { width, height, data: new Uint8ClampedArray(width * height * 4), hasAlpha: false }
}

const createImageBitmap = vi.fn((image: FakeImageData, options?: ImageBitmapOptions) =>
	Promise.resolve({ width: options?.resizeWidth ?? image.width, height: options?.resizeHeight ?? image.height, close: vi.fn() })
)

beforeEach(() => {
	vi.stubGlobal("ImageData", FakeImageData)
	vi.stubGlobal("createImageBitmap", createImageBitmap)
})

afterEach(() => {
	createImageBitmap.mockClear()
})

describe("displayBitmap", () => {
	it("never draws more pixels than the budget", async () => {
		const shown = await displayBitmap(raster(400, 300), null, 1200)

		expect(shown.bitmap.width * shown.bitmap.height).toBeLessThanOrEqual(1200)
		expect([shown.bitmap.width, shown.bitmap.height]).toEqual([40, 30])
		// The picture's own size, for the chip.
		expect([shown.width, shown.height]).toEqual([400, 300])
	})

	it("takes the smaller of the long side and the budget", async () => {
		expect((await displayBitmap(raster(400, 300), 100, 1_000_000)).bitmap.width).toBe(100)
		expect((await displayBitmap(raster(400, 300), 100, 1200)).bitmap.width).toBe(40)
	})

	it("draws a picture within both at its own size, with no resize", async () => {
		await displayBitmap(raster(40, 30), 100, 1200)

		expect(createImageBitmap.mock.calls[0]?.[1]).toBeUndefined()
	})

	it("tags the frame with the colour space given, and leaves an sRGB one untagged", async () => {
		await displayBitmap(raster(40, 30), null, 1200, "display-p3")
		await displayBitmap(raster(40, 30), null, 1200)

		expect(createImageBitmap.mock.calls.map(([image]) => image.settings)).toEqual([{ colorSpace: "display-p3" }, undefined])
	})

	it("frees the decoded RGBA once the bitmap is made", async () => {
		const decoded = raster(40, 30)

		await displayBitmap(decoded, null, Number.POSITIVE_INFINITY)

		expect(decoded.data.buffer.detached).toBe(true)
	})
})
