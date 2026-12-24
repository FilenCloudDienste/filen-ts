// @vitest-environment jsdom

import { Blob as NodeBlob } from "node:buffer"
import { deflateSync } from "node:zlib"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { SourceInfo } from "@/features/preview/imageEdit/types"
import { linkedFileItem } from "@/tests/fixtures/sdk"

// The editor works on a source's raw values and carries its ICC profile, which only holds for an RGB profile: a CMYK or
// greyscale one describes no RGB pixels, so its picture is taken converted to sRGB and saved without the profile.

const { sniffImage, getPreviewBytes, createBitmap, drawImage } = vi.hoisted(() => ({
	sniffImage: vi.fn(),
	getPreviewBytes: vi.fn(),
	createBitmap: vi.fn(),
	drawImage: vi.fn()
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@/lib/sdk/client", () => ({
	sdkApi: { readFileBytesRange: () => Promise.resolve(new Uint8Array(16)), cancelPreviewDownload: vi.fn() }
}))
vi.mock("@/features/preview/lib/previewCache", () => ({ getPreviewBytes, loadPreviewBytes: vi.fn() }))
vi.mock("@/features/preview/lib/imageSniff/sniffImage", () => ({ sniffImage }))
vi.mock("@/features/preview/imageEdit/renderClient", () => ({
	openEditSession: () =>
		Promise.resolve({
			session: { close: vi.fn() },
			capabilities: { webgl2: true, maxTextureSize: 4096, maxPixels: 50_000_000, canEncodeWebp: true }
		})
}))

const { enterImageEdit } = await import("@/features/preview/imageEdit/editSession")

function profile(space: string): Uint8Array {
	const bytes = new Uint8Array(128)

	bytes.set(
		Array.from(space, c => c.charCodeAt(0)),
		16
	)
	bytes.set([0x61, 0x63, 0x73, 0x70], 36)

	return bytes
}

// A PNG's raw iCCP data: a name, its terminator, compression method 0, then the zlib stream.
function iccp(raw: Uint8Array): Uint8Array {
	return Uint8Array.from([0x67, 0, 0, ...deflateSync(raw)])
}

function info(overrides: Partial<SourceInfo>): SourceInfo {
	return {
		mime: "image/jpeg",
		width: 8,
		height: 4,
		orientation: 1,
		hasAlpha: false,
		animated: false,
		pngTruecolor8: false,
		webpLossless: false,
		jpegQuality: null,
		icc: null,
		exif: null,
		needsTail: false,
		...overrides
	}
}

interface FakeBitmap {
	width: number
	height: number
	of: unknown
	close: ReturnType<typeof vi.fn>
}

// The bitmap a canvas hands over.
const converted = "converted"

class FakeOffscreenCanvas {
	readonly width: number
	readonly height: number

	constructor(width: number, height: number) {
		this.width = width
		this.height = height
	}

	getContext() {
		return { drawImage }
	}

	transferToImageBitmap(): FakeBitmap {
		return { width: this.width, height: this.height, of: converted, close: vi.fn() }
	}
}

beforeEach(() => {
	getPreviewBytes.mockReset()
	drawImage.mockReset()
	createBitmap.mockReset()
	createBitmap.mockImplementation((of: unknown) => Promise.resolve({ width: 8, height: 4, of, close: vi.fn() }))
	vi.stubGlobal("createImageBitmap", createBitmap)
	vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas)
	// jsdom's Blob has no stream(), which inflating a PNG's profile reads.
	vi.stubGlobal("Blob", NodeBlob)
})

afterEach(() => {
	vi.unstubAllGlobals()
})

// The viewer's <img>, decoded at the picture's own size.
function shownImage(): HTMLImageElement {
	const image = document.createElement("img")

	Object.defineProperties(image, {
		complete: { value: true },
		naturalWidth: { value: 8 },
		naturalHeight: { value: 4 },
		decode: { value: () => Promise.resolve() }
	})

	return image
}

async function enter(name: string, sniffed: SourceInfo, image: HTMLImageElement | null) {
	sniffImage.mockReturnValue(sniffed)

	const item = linkedFileItem(name, { size: 4096n })
	const outcome = await enterImageEdit({
		item,
		frozenUuid: item.data.uuid,
		cacheScope: null,
		image,
		signal: new AbortController().signal
	})

	if (outcome.status !== "ready") {
		throw new Error(`not ready: ${outcome.status}`)
	}

	return outcome.state
}

describe("a source with a profile that is not RGB", () => {
	it("is converted from its held bytes and drops the profile", async () => {
		getPreviewBytes.mockReturnValue(new Uint8Array(16))

		for (const space of ["CMYK", "GRAY"]) {
			const state = await enter("scan.jpg", info({ icc: profile(space) }), null)

			expect(state.source).toMatchObject({ kind: "bitmap", bitmap: { of: converted, width: 8, height: 4 } })
			expect(state.info.icc).toBeNull()
			expect(state.buffered).toBe(true)
		}

		// Decoded with its profile applied, and the decoded picture freed once drawn.
		expect(createBitmap.mock.lastCall?.[1]).not.toMatchObject({ colorSpaceConversion: "none" })
		expect((drawImage.mock.lastCall?.[0] as FakeBitmap).close).toHaveBeenCalledOnce()
	})

	it("is converted from the shown picture without reading the file", async () => {
		const image = shownImage()
		const state = await enter("scan.jpg", info({ icc: profile("CMYK") }), image)

		expect(state.source).toMatchObject({ kind: "bitmap", bitmap: { of: converted } })
		expect(state.info.icc).toBeNull()
		expect(state.buffered).toBe(false)
	})

	it("keeps straight alpha, which a canvas's own bitmap has not", async () => {
		const state = await enter("scan.png", info({ mime: "image/png", hasAlpha: true, icc: iccp(profile("GRAY")) }), shownImage())

		expect(state.source).toMatchObject({ kind: "bitmap", bitmap: { of: expect.any(FakeOffscreenCanvas) as unknown } })
		expect(createBitmap.mock.lastCall?.[1]).toEqual({ colorSpaceConversion: "none", premultiplyAlpha: "none" })
	})

	it("is recognised in a PNG's compressed profile", async () => {
		const state = await enter("scan.png", info({ mime: "image/png", icc: iccp(profile("GRAY")) }), shownImage())

		expect(state.source).toMatchObject({ kind: "bitmap", bitmap: { of: converted } })
		expect(state.info.icc).toBeNull()
	})
})

describe("a source with an RGB profile or none", () => {
	it("keeps its raw values and its profile", async () => {
		const rgb = profile("RGB ")
		const image = shownImage()
		const shown = await enter("photo.jpg", info({ icc: rgb }), image)

		expect(shown.source).toMatchObject({ kind: "bitmap", bitmap: { of: image } })
		expect(shown.info.icc).toBe(rgb)
		expect(createBitmap.mock.lastCall?.[1]).toMatchObject({ colorSpaceConversion: "none", premultiplyAlpha: "none" })

		getPreviewBytes.mockReturnValue(new Uint8Array(16))

		expect((await enter("photo.jpg", info({ icc: rgb }), null)).source.kind).toBe("blob")
		expect((await enter("photo.jpg", info({}), null)).source.kind).toBe("blob")
		expect(drawImage).not.toHaveBeenCalled()
	})
})
