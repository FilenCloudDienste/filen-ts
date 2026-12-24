import { afterEach, describe, expect, it, vi } from "vitest"
import type { HeicTransformDeps } from "@/features/preview/lib/rasterCodecs/heic"
import { depsFor, fakeLib } from "@/tests/heicFakes"
import { readExifSummary } from "@/features/preview/imageEdit/lib/exifSummary"
import { readExifOrientation, walkJpegSegments } from "@/features/preview/imageEdit/lib/jpegMeta"
import { concat, text, u16 } from "@/tests/support/containerBytes"
import { exifBlock, field } from "@/tests/support/exifBytes"
import { heif } from "@/tests/support/heifBytes"

// rasterCodecs/heic.ts keeps its shared-decoder memoization in a module-level `let`, so every test needs its
// own module instance -- vi.resetModules() + a dynamic re-import before each one (mirrors
// saveDownload.test.ts's own freshModule() pattern), instead of a reset export added just for tests.
// log is hoisted-mocked up front: a plain vi.spyOn on the statically-imported instance wouldn't reach
// the freshly re-imported module's own reference to it once resetModules() decouples them.
const { errorSpy } = vi.hoisted(() => ({ errorSpy: vi.fn() }))

vi.mock("@/lib/log", () => ({
	log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: errorSpy, dump: () => [] }
}))

async function freshModule() {
	vi.resetModules()
	return import("@/features/preview/lib/rasterCodecs/heic")
}

afterEach(() => {
	errorSpy.mockClear()
})

const BYTES = new Uint8Array([1, 2, 3])

describe("runHeicTransform — happy path", () => {
	it("resolves with the exact Blob encodeJpeg produced", async () => {
		const { runHeicTransform } = await freshModule()
		const { lib } = fakeLib()
		const producedBlob = new Blob(["jpeg-bytes"], { type: "image/jpeg" })
		const { deps } = depsFor(lib, () => Promise.resolve(producedBlob))

		await expect(runHeicTransform(BYTES, deps)).resolves.toBe(producedBlob)
	})

	it("passes the decoded dimensions and old-web's JPEG quality (0.85) to encodeJpeg", async () => {
		const { runHeicTransform } = await freshModule()
		const { lib } = fakeLib({ width: 4, height: 3 })
		const encodeJpeg = vi.fn((): Promise<Blob> => Promise.resolve(new Blob(["jpeg"])))
		const { deps } = depsFor(lib, encodeJpeg)

		await runHeicTransform(BYTES, deps)

		expect(encodeJpeg).toHaveBeenCalledWith(expect.objectContaining({ width: 4, height: 3 }), 0.85)
	})

	it("frees every decoded image and the decoder context after a successful decode", async () => {
		const { runHeicTransform } = await freshModule()
		const { lib, freeCalls, contextFreeCalls } = fakeLib()
		const { deps } = depsFor(lib)

		await runHeicTransform(BYTES, deps)

		expect(freeCalls).toEqual([0])
		expect(contextFreeCalls).toHaveLength(1)
	})
})

// The encode step has exactly one shape now: HEIC thumbnails moved to the SDK, taking the
// maxDimension/encodeThumb variant with them, so preview's full-resolution JPEG is all that is left.
describe("runHeicTransform — encode", () => {
	it("always calls encodeJpeg with the decoded pixels and the frozen quality", async () => {
		const { runHeicTransform } = await freshModule()
		const { lib } = fakeLib({ width: 4, height: 3 })
		const encodeJpeg = vi.fn((): Promise<Blob> => Promise.resolve(new Blob(["jpeg"])))
		const { deps } = depsFor(lib, encodeJpeg)

		await runHeicTransform(BYTES, deps)

		expect(encodeJpeg).toHaveBeenCalledWith(expect.objectContaining({ width: 4, height: 3 }), 0.85)
	})

	it("resolves with the exact Blob encodeJpeg produced", async () => {
		const { runHeicTransform } = await freshModule()
		const { lib } = fakeLib()
		const producedBlob = new Blob(["jpeg-bytes"], { type: "image/jpeg" })
		const { deps } = depsFor(lib, () => Promise.resolve(producedBlob))

		await expect(runHeicTransform(BYTES, deps)).resolves.toBe(producedBlob)
	})
})

describe("runHeicTransform — decoder memoization", () => {
	it("loads the decoder once across sequential calls", async () => {
		const { runHeicTransform } = await freshModule()
		const { lib } = fakeLib()
		const { deps, getDecoderSpy } = depsFor(lib)

		await runHeicTransform(BYTES, deps)
		await runHeicTransform(BYTES, deps)

		expect(getDecoderSpy).toHaveBeenCalledTimes(1)
	})

	it("loads the decoder once across concurrent calls", async () => {
		const { runHeicTransform } = await freshModule()
		const { lib } = fakeLib()
		const { deps, getDecoderSpy } = depsFor(lib)

		await Promise.all([runHeicTransform(BYTES, deps), runHeicTransform(BYTES, deps)])

		expect(getDecoderSpy).toHaveBeenCalledTimes(1)
	})

	it("does not cache a failed decoder load — a later call retries", async () => {
		const { runHeicTransform } = await freshModule()
		const { lib } = fakeLib()
		let attempt = 0
		const getDecoderSpy = vi.fn(() => {
			attempt += 1

			return attempt === 1 ? Promise.reject(new Error("wasm init failed")) : Promise.resolve(lib)
		})
		const deps: HeicTransformDeps = {
			getDecoder: getDecoderSpy,
			encodeJpeg: () => Promise.resolve(new Blob(["jpeg"]))
		}

		await expect(runHeicTransform(BYTES, deps)).rejects.toThrow()
		await expect(runHeicTransform(BYTES, deps)).resolves.toBeInstanceOf(Blob)

		expect(getDecoderSpy).toHaveBeenCalledTimes(2)
	})
})

describe("runHeicTransform — error mapping (never a throw-through)", () => {
	it("wraps a raw string thrown from decode() into a clean Error", async () => {
		const { runHeicTransform } = await freshModule()
		const { lib } = fakeLib({ decodeThrows: "native boom" })
		const { deps } = depsFor(lib)

		const rejection: unknown = await runHeicTransform(BYTES, deps).catch((e: unknown) => e)

		expect(rejection).toBeInstanceOf(Error)
		expect((rejection as Error).message).not.toBe("native boom")
	})

	it("wraps an empty images array into a clean Error", async () => {
		const { runHeicTransform } = await freshModule()
		const { lib } = fakeLib({ imageCount: 0 })
		const { deps } = depsFor(lib)

		await expect(runHeicTransform(BYTES, deps)).rejects.toBeInstanceOf(Error)
	})

	it.each([null, undefined])("wraps display() invoking its callback with %s into a clean Error", async displayResult => {
		const { runHeicTransform } = await freshModule()
		const { lib } = fakeLib({ displayResult })
		const { deps } = depsFor(lib)

		await expect(runHeicTransform(BYTES, deps)).rejects.toBeInstanceOf(Error)
	})

	it.each([0, -1])("wraps an invalid width (%i) into a clean Error", async size => {
		const { runHeicTransform } = await freshModule()
		const { lib } = fakeLib({ width: size })
		const { deps } = depsFor(lib)

		await expect(runHeicTransform(BYTES, deps)).rejects.toBeInstanceOf(Error)
	})

	it("wraps a non-Error encodeJpeg rejection into a clean Error, not a throw-through", async () => {
		const { runHeicTransform } = await freshModule()
		const { lib } = fakeLib()
		// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- deliberately a non-Error rejection, proving runHeicTransform never throws one through
		const { deps } = depsFor(lib, () => Promise.reject("encode boom"))

		const rejection: unknown = await runHeicTransform(BYTES, deps).catch((e: unknown) => e)

		expect(rejection).toBeInstanceOf(Error)
		expect((rejection as Error).message).not.toBe("encode boom")
	})

	it("still frees the decoded image and decoder context when display() fails", async () => {
		const { runHeicTransform } = await freshModule()
		const { lib, freeCalls, contextFreeCalls } = fakeLib({ displayResult: null })
		const { deps } = depsFor(lib)

		await runHeicTransform(BYTES, deps).catch(() => undefined)

		expect(freeCalls).toEqual([0])
		expect(contextFreeCalls).toHaveLength(1)
	})

	it("logs the underlying failure via log.error before rejecting", async () => {
		const { runHeicTransform } = await freshModule()
		const { lib } = fakeLib({ decodeThrows: new Error("native boom") })
		const { deps } = depsFor(lib)

		await runHeicTransform(BYTES, deps).catch(() => undefined)

		expect(errorSpy).toHaveBeenCalledWith("heic-decode", expect.anything())
	})
})

// A JPEG holds no transparency, and a canvas encode would lay it on black.
describe("runHeicTransform — transparency", () => {
	it("refuses an image with a translucent pixel by name, encoding nothing and logging no failure", async () => {
		const { runHeicTransform } = await freshModule()
		const { lib, freeCalls, contextFreeCalls } = fakeLib({ alpha: 0 })
		const encodeJpeg = vi.fn((): Promise<Blob> => Promise.resolve(new Blob(["jpeg"])))
		const { deps } = depsFor(lib, encodeJpeg)

		await expect(runHeicTransform(BYTES, deps)).rejects.toMatchObject({ name: "TranslucentImageError" })
		expect(encodeJpeg).not.toHaveBeenCalled()
		expect(errorSpy).not.toHaveBeenCalled()
		expect(freeCalls).toEqual([0])
		expect(contextFreeCalls).toHaveLength(1)
	})

	it("converts an image with an alpha channel whose every pixel is opaque", async () => {
		const { runHeicTransform } = await freshModule()
		const { deps } = depsFor(fakeLib({ alpha: 255 }).lib)

		await expect(runHeicTransform(BYTES, deps)).resolves.toBeInstanceOf(Blob)
	})

	it("reads no alpha of an image without an alpha channel", async () => {
		const { runHeicTransform } = await freshModule()
		// The fake fills every byte, alpha included, with 128.
		const { deps } = depsFor(fakeLib().lib)

		await expect(runHeicTransform(BYTES, deps)).resolves.toBeInstanceOf(Blob)
	})
})

// Convert-on-upload: a canvas encode carries no metadata, so the HEIC's own Exif and ICC are written back.
describe("runHeicTransform — metadata", () => {
	// What a canvas encoder hands back: a bare JFIF with no Exif or ICC of its own.
	const ENCODED: Uint8Array<ArrayBuffer> = Uint8Array.from(
		concat(
			[0xff, 0xd8],
			[0xff, 0xe0, ...u16(16)],
			text("JFIF\0"),
			[1, 2, 0, 0, 1, 0, 1, 0, 0],
			[0xff, 0xc0, ...u16(11), 8, ...u16(3), ...u16(4), 1, 1, 0x11, 0],
			[0xff, 0xda, ...u16(8), 1, 1, 0, 0, 63, 0],
			[0x12, 0x34, 0xff, 0xd9]
		)
	)

	function iphoneExif(le: boolean): Uint8Array {
		return exifBlock(le, {
			ifd0: [field.ascii(0x010f, "Apple"), field.ascii(0x0110, "iPhone 15 Pro"), field.short(le, 0x0112, 6)],
			exif: [field.ascii(0x9003, "2024:06:15 14:30:05")],
			gps: [
				field.ascii(0x0001, "N"),
				field.rational(le, 0x0002, [52, 1], [31, 1], [12, 1]),
				field.ascii(0x0003, "W"),
				field.rational(le, 0x0004, [13, 1], [24, 1], [1800, 100])
			]
		})
	}

	function segments(file: Uint8Array): { marker: number; payload: Uint8Array }[] {
		const out: { marker: number; payload: Uint8Array }[] = []

		walkJpegSegments(file, segment => {
			out.push({ marker: segment.marker, payload: file.subarray(segment.payloadStart, segment.end) })

			return segment.marker !== 0xda
		})

		return out
	}

	async function convert(file: Uint8Array): Promise<Uint8Array> {
		const { runHeicTransform } = await freshModule()
		const { deps } = depsFor(fakeLib({ width: 3, height: 4 }).lib, () => Promise.resolve(new Blob([ENCODED], { type: "image/jpeg" })))

		return new Uint8Array(await (await runHeicTransform(file, deps)).arrayBuffer())
	}

	for (const le of [true, false]) {
		it(`keeps the date taken, GPS and camera, with Orientation 1 (${le ? "II" : "MM"})`, async () => {
			const out = await convert(heif({ major: "heic", compatible: ["mif1", "heic"], primaryType: "hvc1", exif: iphoneExif(le) }))
			const app1 = segments(out).find(segment => segment.marker === 0xe1)
			const tiff = app1?.payload.subarray(6) ?? new Uint8Array()

			expect(app1?.payload.subarray(0, 6)).toEqual(Uint8Array.from(text("Exif\0\0")))
			expect(readExifSummary(tiff)).toMatchObject({
				takenMs: new Date(2024, 5, 15, 14, 30, 5).getTime(),
				make: "Apple",
				model: "iPhone 15 Pro",
				latitude: expect.closeTo(52 + 31 / 60 + 12 / 3600, 6) as number,
				longitude: expect.closeTo(-(13 + 24 / 60 + 18 / 3600), 6) as number
			})
			// libheif has already turned the pixels: a viewer must not turn them again.
			expect(readExifOrientation(tiff)).toBe(1)
			// The encoder's scan is untouched.
			expect(out.subarray(out.length - 4)).toEqual(Uint8Array.from([0x12, 0x34, 0xff, 0xd9]))
		})
	}

	it("keeps the ICC profile, as APP2 chunks", async () => {
		const icc = Uint8Array.from({ length: 300 }, (_, i) => i & 0xff)
		const out = await convert(heif({ major: "heic", compatible: ["mif1", "heic"], primaryType: "hvc1", icc }))
		const app2 = segments(out).filter(segment => segment.marker === 0xe2)

		expect(app2).toHaveLength(1)
		expect(app2[0]?.payload.subarray(14)).toEqual(icc)
		expect(segments(out).some(segment => segment.marker === 0xe1)).toBe(false)
	})

	it("hands back the encoder's JPEG as it is when the HEIC has neither Exif nor ICC", async () => {
		const { runHeicTransform } = await freshModule()
		const encoded = new Blob([ENCODED], { type: "image/jpeg" })
		const { deps } = depsFor(fakeLib().lib, () => Promise.resolve(encoded))

		await expect(runHeicTransform(heif({ major: "heic", compatible: ["mif1", "heic"], primaryType: "hvc1" }), deps)).resolves.toBe(
			encoded
		)
	})

	it("splits a large ICC profile over numbered APP2 chunks", async () => {
		const icc = Uint8Array.from({ length: 65519 * 2 + 10 }, (_, i) => (i * 7) & 0xff)
		const out = await convert(heif({ major: "heic", compatible: ["mif1", "heic"], primaryType: "hvc1", icc }))
		const app2 = segments(out).filter(segment => segment.marker === 0xe2)

		expect(app2.map(segment => [segment.payload[12], segment.payload[13]])).toEqual([
			[1, 3],
			[2, 3],
			[3, 3]
		])
		expect(concat(...app2.map(segment => segment.payload.subarray(14)))).toEqual(icc)
	})

	it("drops the Exif thumbnail (IFD1), which shows the picture unturned", async () => {
		// Big endian: IFD0 (Orientation 6) at 8, IFD1 at 26 (Compression, the thumbnail's offset and length), the
		// thumbnail at 68.
		const ifd1 = [0, 3, ...[0x01, 0x03, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0], ...[0x02, 0x01, 0, 4, 0, 0, 0, 1, 0, 0, 0, 68]]
		const tiff = Uint8Array.from([
			...[0x4d, 0x4d, 0, 42, 0, 0, 0, 8],
			...[0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 26],
			...ifd1,
			...[0x02, 0x02, 0, 4, 0, 0, 0, 1, 0, 0, 0, 8, 0, 0, 0, 0],
			...new Array<number>(8).fill(0xab)
		])
		const out = await convert(heif({ major: "heic", compatible: ["mif1", "heic"], primaryType: "hvc1", exif: tiff }))
		const kept =
			segments(out)
				.find(segment => segment.marker === 0xe1)
				?.payload.subarray(6) ?? new Uint8Array()
		const view = new DataView(kept.buffer, kept.byteOffset, kept.byteLength)

		expect(kept.length).toBe(26)
		expect(view.getUint32(22)).toBe(0)
		expect(readExifOrientation(kept)).toBe(1)
	})

	it("writes no Exif from a block it cannot walk, and still converts", async () => {
		// A TIFF header whose IFD0 lies past the block.
		const broken = Uint8Array.from([0x4d, 0x4d, 0, 42, 0, 0, 0xff, 0xff])
		const out = await convert(heif({ major: "heic", compatible: ["mif1", "heic"], primaryType: "hvc1", exif: broken }))

		expect(segments(out).some(segment => segment.marker === 0xe1)).toBe(false)
		expect(out.subarray(out.length - 4)).toEqual(Uint8Array.from([0x12, 0x34, 0xff, 0xd9]))
	})

	// The metadata is a bonus: failing to write it costs the metadata, never the conversion.
	it("hands back the plain converted JPEG when the metadata cannot be written", async () => {
		const { runHeicTransform } = await freshModule()
		const encoded = new Blob([Uint8Array.from([1, 2, 3])], { type: "image/jpeg" })
		const { deps } = depsFor(fakeLib().lib, () => Promise.resolve(encoded))
		const file = heif({ major: "heic", compatible: ["mif1", "heic"], primaryType: "hvc1", exif: iphoneExif(true) })

		await expect(runHeicTransform(file, deps)).resolves.toBe(encoded)
	})
})

describe("runHeicDecodeRgba — pixel budget", () => {
	it("refuses a picture past the budget before its frame is decoded, as a budget error", async () => {
		const { runHeicDecodeRgba } = await freshModule()
		const { lib, freeCalls, contextFreeCalls } = fakeLib({ width: 2, height: 2 })
		const { deps } = depsFor(lib)
		const rejection: unknown = await runHeicDecodeRgba(BYTES, deps, 3).catch((e: unknown) => e)

		expect(rejection).toMatchObject({ name: "RasterBudgetError" })
		expect(errorSpy).not.toHaveBeenCalled()
		expect(freeCalls).toEqual([0])
		expect(contextFreeCalls).toHaveLength(1)
	})

	it("decodes one within it", async () => {
		const { runHeicDecodeRgba } = await freshModule()
		const { deps } = depsFor(fakeLib({ width: 2, height: 2 }).lib)

		await expect(runHeicDecodeRgba(BYTES, deps, 4)).resolves.toMatchObject({ width: 2, height: 2 })
	})
})
