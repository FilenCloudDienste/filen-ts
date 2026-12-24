import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { RasterDecodeWorkerApi } from "@/features/preview/workers/rasterDecode.worker"
import { heif } from "@/tests/support/heifBytes"
import { iccProfile } from "@/tests/support/iccBytes"

// The worker's display path: which colour space the bitmap of a decoded frame is made in. The worker module exposes its
// api at import, caught here; the decoders are faked, the container is really read.

const { expose, heifIcc, warn } = vi.hoisted(() => ({ expose: vi.fn(), heifIcc: vi.fn(), warn: vi.fn() }))

vi.mock("comlink", () => ({ expose, transfer: (value: unknown) => value }))
vi.mock("@/lib/log", () => ({ log: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), dump: () => [] } }))

function frame() {
	return { width: 2, height: 2, data: new Uint8ClampedArray(16), hasAlpha: false }
}

vi.mock("@/features/preview/lib/rasterCodecs/heic", () => ({
	runHeicDecodeRgba: () => Promise.resolve(frame()),
	runHeicTransform: vi.fn(),
	productionDeps: {}
}))
vi.mock("@/features/preview/lib/rasterCodecs/qoi", () => ({ decodeQoi: () => frame() }))
vi.mock("@/features/preview/imageEdit/lib/heifMeta", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/preview/imageEdit/lib/heifMeta")>()

	heifIcc.mockImplementation(actual.heifIcc)

	return { ...actual, heifIcc }
})

const ImageDataFake = vi.fn()
let api: RasterDecodeWorkerApi

beforeAll(async () => {
	await import("@/features/preview/workers/rasterDecode.worker")

	api = expose.mock.calls[0]?.[0] as RasterDecodeWorkerApi
})

beforeEach(() => {
	vi.stubGlobal("ImageData", ImageDataFake)
	vi.stubGlobal(
		"createImageBitmap",
		vi.fn(() => Promise.resolve({ width: 2, height: 2, close: vi.fn() }))
	)

	ImageDataFake.mockClear()
	warn.mockClear()
})

function heic(icc?: Uint8Array): Uint8Array {
	return heif({ major: "heic", compatible: ["mif1", "heic"], primaryType: "hvc1", ...(icc === undefined ? {} : { icc }) })
}

function settings(): unknown {
	expect(ImageDataFake).toHaveBeenCalledOnce()

	return ImageDataFake.mock.calls[0]?.[3]
}

describe("raster decode worker — display colour space", () => {
	it("shows a HEIC with a wide gamut profile as Display P3", async () => {
		await api.display("heic", heic(iccProfile(0.5151)), 100, null)

		expect(settings()).toEqual({ colorSpace: "display-p3" })
	})

	it.each([
		["an sRGB profile", heic(iccProfile(0.4361))],
		["no profile", heic()]
	])("shows a HEIC with %s as sRGB", async (_label, bytes) => {
		await api.display("heic", bytes, 100, null)

		expect(settings()).toBeUndefined()
	})

	it("still shows a HEIC whose profile cannot be read, as sRGB", async () => {
		heifIcc.mockImplementationOnce(() => {
			throw new RangeError("Offset is outside the bounds of the DataView")
		})

		await expect(api.display("heic", heic(iccProfile(0.5151)), 100, null)).resolves.toMatchObject({ width: 2, height: 2 })
		expect(settings()).toBeUndefined()
		expect(warn).toHaveBeenCalledOnce()
	})

	it("reads no HEIC profile for another format", async () => {
		heifIcc.mockClear()

		await api.display("qoi", heic(iccProfile(0.5151)), 100, null)

		expect(heifIcc).not.toHaveBeenCalled()
		expect(settings()).toBeUndefined()
	})
})
