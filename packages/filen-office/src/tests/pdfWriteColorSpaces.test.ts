import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { zlibSync } from "fflate"
import { describe, expect, it } from "vitest"
import { PdfWriter, type PdfImageDecoder } from "../core/pdfwrite"
import { ByteSource, iccProfile, jpegIccProfile, pngCalibration, pngIccProfile, readJpeg, readPng } from "../core/pdfwrite/images"
import { srgbProfile } from "../core/pdfwrite/srgbProfile"
import { encodePng, JPEG_32x24, latin1, TestDecoder } from "./pdfWriteFixtures"

async function bytesOf(writer: PdfWriter): Promise<Uint8Array> {
	const output = await writer.finish()
	const chunks: Uint8Array[] = []

	for (const part of output.parts) chunks.push(part instanceof Uint8Array ? part : new Uint8Array(await part.arrayBuffer()))

	return Buffer.concat(chunks)
}

// A copy of the sRGB profile declaring another data colour space ("GRAY", "CMYK") in its header.
function profileAs(space: string): Uint8Array {
	const bytes = srgbProfile().slice()

	for (let k = 0; k < 4; k++) bytes[16 + k] = space.charCodeAt(k)

	return bytes
}

// APP2 ICC_PROFILE segments carrying `profile` in `parts` slices, listed in `order` (1-based sequence numbers).
function app2(profile: Uint8Array, parts: number, order: readonly number[] = Array.from({ length: parts }, (_, k) => k + 1)): number[] {
	const size = Math.ceil(profile.length / parts)

	return order.flatMap(sequence => {
		const body = [
			...Array.from("ICC_PROFILE", c => c.charCodeAt(0)),
			0,
			sequence,
			parts,
			...profile.subarray((sequence - 1) * size, sequence * size)
		]

		return [0xff, 0xe2, (body.length + 2) >> 8, (body.length + 2) & 255, ...body]
	})
}

// JPEG_32x24 with extra segments right after SOI.
function jpegWith(segments: readonly number[]): Uint8Array {
	return Uint8Array.from([0xff, 0xd8, ...segments, ...JPEG_32x24.subarray(2)])
}

// A minimal four-component baseline frame after an Adobe APP14 marker.
function cmykJpeg(segments: readonly number[]): Uint8Array {
	const segment = (marker: number, body: number[]): number[] => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255, ...body]

	return Uint8Array.from([
		0xff,
		0xd8,
		...segments,
		...segment(0xee, [0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, 2]),
		...segment(0xc0, [8, 0, 10, 0, 20, 4, ...Array.from({ length: 12 }, () => 1)]),
		0xff,
		0xd9
	])
}

function iccpChunk(profile: Uint8Array): { readonly type: string; readonly data: Uint8Array } {
	return { type: "iCCP", data: Uint8Array.from([...Array.from("Display P3", c => c.charCodeAt(0)), 0, 0, ...zlibSync(profile)]) }
}

function u32(value: number): number[] {
	return [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]
}

function gama(value: number): { readonly type: string; readonly data: Uint8Array } {
	return { type: "gAMA", data: Uint8Array.from(u32(value)) }
}

function chrm(values: readonly number[]): { readonly type: string; readonly data: Uint8Array } {
	return { type: "cHRM", data: Uint8Array.from(values.flatMap(u32)) }
}

const rgb = (x: number, y: number): number[] => [x * 40, y * 40, 90]

async function written(data: Uint8Array, options: { readonly pdfa?: "2b"; readonly decoder?: PdfImageDecoder } = {}): Promise<string> {
	const writer = await PdfWriter.create({ deterministic: true, deflate: null, ...options })
	const image = await writer.image({ data })
	const page = writer.beginPage(100, 100)

	page.drawImage(image, 0, 0, 50, 50)
	await writer.endPage(page)

	const bytes = await bytesOf(writer)
	// Every colour space must parse and the image paint.
	const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise
	const ops = await (await doc.getPage(1)).getOperatorList()

	expect(ops.fnArray).toContain(pdfjs.OPS.paintImageXObject)

	return latin1(bytes)
}

describe("PDF writer image colour spaces", () => {
	it("joins a JPEG's APP2 ICC profile in sequence order and writes it as /ICCBased", async () => {
		const profile = srgbProfile()
		const bytes = jpegWith(app2(profile, 3, [2, 3, 1]))
		const jpeg = await readJpeg(new ByteSource(bytes))

		expect(jpeg?.icc).toHaveLength(3)
		expect(jpeg === undefined ? undefined : (await jpegIccProfile(new ByteSource(bytes), jpeg))?.bytes).toEqual(profile)

		const text = await written(bytes)

		expect(text).toMatch(/\/ColorSpace \[\/ICCBased \d+ 0 R\] \/BitsPerComponent 8 \/Filter \/DCTDecode/)
		expect(text).toContain("<</N 3 /Length")
		expect(text).not.toContain("/DeviceRGB")
		expect(text.indexOf(latin1(profile))).toBeGreaterThan(0)
	})

	it("keeps the device space when the profile is incomplete or does not match the samples", async () => {
		const profile = srgbProfile()

		// Slice 2 of 3 missing.
		expect(await written(jpegWith(app2(profile, 3, [1, 3])))).toContain("/ColorSpace /DeviceRGB")
		// A grey profile on YCbCr data.
		expect(await written(jpegWith(app2(profileAs("GRAY"), 1)))).toContain("/ColorSpace /DeviceRGB")
		// A Lab profile has no ICCBased use here.
		expect(iccProfile(profileAs("Lab "))).toBeUndefined()
		// Not a profile at all.
		expect(iccProfile(new Uint8Array(200))).toBeUndefined()
	})

	it("writes one profile stream for every image that carries it", async () => {
		const writer = await PdfWriter.create({ deterministic: true, deflate: null })
		const profile = srgbProfile()

		await writer.image({ data: jpegWith(app2(profile, 1)) })
		await writer.image({ data: encodePng({ width: 2, height: 2, colorType: 2, pixel: rgb, chunks: [iccpChunk(profile)] }) })

		const text = latin1(await bytesOf(writer))

		expect(text.match(/\/ICCBased (\d+) 0 R/g)).toHaveLength(2)
		expect(new Set(text.match(/\/ICCBased (\d+) 0 R/g)).size).toBe(1)
		expect(text.match(/<<\/N 3 /g)).toHaveLength(1)
	})

	it("passes a profiled CMYK JPEG through in PDF/A, where bare DeviceCMYK is not allowed", async () => {
		const profiled = await written(cmykJpeg(app2(profileAs("CMYK"), 1)), { pdfa: "2b" })

		expect(profiled).toMatch(
			/\/ColorSpace \[\/ICCBased \d+ 0 R\] \/BitsPerComponent 8 \/Filter \/DCTDecode \/Decode \[1 0 1 0 1 0 1 0\]/
		)
		expect(profiled).toContain("<</N 4 /Length")
		expect(profiled).not.toContain("/DeviceCMYK")
		// Outside PDF/A a bare CMYK JPEG stays DeviceCMYK.
		expect(await written(cmykJpeg([]))).toContain("/ColorSpace /DeviceCMYK")
	})

	it("writes a PNG's iCCP profile for truecolor, palette and grey data", async () => {
		const profile = srgbProfile()
		const truecolor = await written(encodePng({ width: 2, height: 2, colorType: 2, pixel: rgb, chunks: [iccpChunk(profile)] }))

		expect(truecolor).toMatch(/\/ColorSpace \[\/ICCBased \d+ 0 R\] \/BitsPerComponent 8 \/Filter \/FlateDecode/)

		const palette = await written(
			encodePng({ width: 2, height: 2, colorType: 3, pixel: x => [x], palette: [255, 0, 0, 0, 0, 255], chunks: [iccpChunk(profile)] })
		)

		expect(palette).toMatch(/\/ColorSpace \[\/Indexed \[\/ICCBased \d+ 0 R\] 1 </)

		const gray = await written(
			encodePng({ width: 2, height: 2, colorType: 0, pixel: x => [x * 200], chunks: [iccpChunk(profileAs("GRAY"))] })
		)

		expect(gray).toMatch(/\/ColorSpace \[\/ICCBased \d+ 0 R\]/)
		expect(gray).toContain("<</N 1 /Length")
		// A damaged zlib stream leaves the device space.
		const damaged = { type: "iCCP", data: Uint8Array.from([0x50, 0, 0, 0x78, 0x9c, 1, 2, 3]) }

		expect(await written(encodePng({ width: 2, height: 2, colorType: 2, pixel: rgb, chunks: [damaged] }))).toContain(
			"/ColorSpace /DeviceRGB"
		)
	})

	it("drops an iCCP profile that inflates past the size cap", async () => {
		// 9 MiB of zeros compresses to a few KiB.
		const huge = new Uint8Array(9 * 1024 * 1024)

		huge.set(srgbProfile())

		const png = encodePng({ width: 2, height: 2, colorType: 2, pixel: rgb, chunks: [iccpChunk(huge)] })
		const info = await readPng(new ByteSource(png))

		expect(info?.iccp).toBeDefined()
		expect(info === undefined ? "missing" : await pngIccProfile(new ByteSource(png), info)).toBeUndefined()
	})

	it("writes no profile stream for an image that fails to decode", async () => {
		const writer = await PdfWriter.create({ deterministic: true, deflate: null })
		// RGBA needs a decoder, and there is none.
		const png = encodePng({
			width: 2,
			height: 2,
			colorType: 6,
			pixel: (x, y) => [...rgb(x, y), 128],
			chunks: [iccpChunk(srgbProfile())]
		})

		await expect(writer.image({ data: png })).rejects.toThrow()

		const text = latin1(await bytesOf(writer))

		expect(text).not.toContain("<</N 3 ")
		expect(text.indexOf(latin1(srgbProfile()))).toBe(-1)
	})

	it("tags decoded RGB pixels with the source profile, since the decoder does not convert them", async () => {
		const png = encodePng({
			width: 2,
			height: 2,
			colorType: 6,
			pixel: (x, y) => [...rgb(x, y), 128],
			chunks: [iccpChunk(srgbProfile())]
		})
		const text = await written(png, { decoder: new TestDecoder() })

		expect(text).toMatch(/\/ColorSpace \[\/ICCBased \d+ 0 R\] \/BitsPerComponent 8 \/SMask/)
	})

	it("turns gAMA and cHRM into /CalRGB and /CalGray, leaving sRGB-equivalent values as device colour", async () => {
		const linear = await written(encodePng({ width: 2, height: 2, colorType: 2, pixel: rgb, chunks: [gama(100000)] }))

		expect(linear).toMatch(
			/\/ColorSpace \[\/CalRGB <<\/WhitePoint \[0\.95046 1 1\.08906\] \/Gamma \[1 1 1\] \/Matrix \[0\.41239 0\.21264 0\.01933 /
		)

		const gray = await written(encodePng({ width: 2, height: 2, colorType: 0, pixel: x => [x * 100], chunks: [gama(55556)] }))

		expect(gray).toMatch(/\/ColorSpace \[\/CalGray <<\/WhitePoint \[0\.95046 1 1\.08906\] \/Gamma 1\.79999>>\]/)

		// gAMA 1/2.2 with sRGB primaries, or any values next to an sRGB chunk, are sRGB already.
		const srgb = [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000]

		expect(await written(encodePng({ width: 2, height: 2, colorType: 2, pixel: rgb, chunks: [gama(45455), chrm(srgb)] }))).toContain(
			"/ColorSpace /DeviceRGB"
		)
		expect(
			await written(
				encodePng({
					width: 2,
					height: 2,
					colorType: 2,
					pixel: rgb,
					chunks: [{ type: "sRGB", data: Uint8Array.of(0) }, gama(100000)]
				})
			)
		).toContain("/ColorSpace /DeviceRGB")
	})

	it("derives the RGB to XYZ matrix from cHRM so full RGB lands on the white point", async () => {
		// Adobe RGB (1998) primaries, D65, gamma 2.2.
		const adobe = [31270, 32900, 64000, 33000, 21000, 71000, 15000, 6000]
		const png = encodePng({ width: 1, height: 1, colorType: 2, pixel: () => [1, 2, 3], chunks: [gama(45455), chrm(adobe)] })
		const info = await readPng(new ByteSource(png))
		const calibration = info === undefined ? undefined : pngCalibration(info)

		expect(calibration?.gamma).toBeCloseTo(2.2, 3)

		const m = calibration?.matrix ?? []

		// Columns are the primaries' XYZ: their sum is the white point (Y = 1).
		expect((m[0] ?? 0) + (m[3] ?? 0) + (m[6] ?? 0)).toBeCloseTo(0.9505, 3)
		expect((m[1] ?? 0) + (m[4] ?? 0) + (m[7] ?? 0)).toBeCloseTo(1, 6)
		expect((m[2] ?? 0) + (m[5] ?? 0) + (m[8] ?? 0)).toBeCloseTo(1.0889, 3)
		// Adobe RGB's published red XYZ (D65).
		expect(m[0]).toBeCloseTo(0.5767, 3)
		expect(m[1]).toBeCloseTo(0.2974, 3)
	})
})
