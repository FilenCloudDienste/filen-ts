import { inflateSync } from "node:zlib"
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { describe, expect, it } from "vitest"
import { PdfWriteError } from "../core/pdfwrite/errors"
import type { PdfDecodedImage, PdfImageData, PdfImageDecoder } from "../core/pdfwrite/images"
import { xmpMetadata } from "../core/pdfwrite/metadata"
import { srgbProfile } from "../core/pdfwrite/srgbProfile"
import { PdfWriter, type PdfWriterOptions } from "../core/pdfwrite/writer"
import { parseXml } from "../core/xml/index"
import { StubFont, encodePng, inflatedStreams, latin1 } from "./pdfWriteFixtures"

// Archival PDF/A output (ISO 19005-2/-3, level B).

// A 2 x 2 baseline JPEG header with four components (CMYK): enough for the writer's passthrough check.
const CMYK_JPEG = Uint8Array.from([
	0xff, 0xd8, 0xff, 0xc0, 0x00, 0x14, 0x08, 0x00, 0x02, 0x00, 0x02, 0x04, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00, 0x04,
	0x11, 0x00, 0xff, 0xd9
])

class SolidDecoder implements PdfImageDecoder {
	formats: string[] = []

	async decode(_data: PdfImageData, format: string): Promise<PdfDecodedImage> {
		this.formats.push(format)

		return { width: 2, height: 2, rgba: new Uint8Array(16).fill(200) }
	}
}

// A font whose glyph 0 is .notdef, as the embedded fonts report it.
class NotdefFont extends StubFont {
	notdef(glyph: number): boolean {
		return glyph === 0
	}
}

// Streams stay uncompressed unless `compressed` (the platform's deflate).
async function build(
	options: PdfWriterOptions,
	draw?: (writer: PdfWriter) => Promise<void>,
	compressed: boolean = false
): Promise<Uint8Array> {
	const writer = await PdfWriter.create(compressed ? options : { deflate: null, ...options })

	if (draw === undefined) await writer.endPage(writer.beginPage(400, 300))
	else await draw(writer)

	const output = await writer.finish()
	const chunks: Uint8Array[] = []

	for (const part of output.parts) chunks.push(part instanceof Uint8Array ? part : new Uint8Array(await part.arrayBuffer()))

	return Buffer.concat(chunks)
}

function xmpOf(bytes: Uint8Array): string {
	const text = latin1(bytes)
	const start = text.indexOf("<?xpacket begin")
	const end = text.indexOf("<?xpacket end")

	return Buffer.from(bytes.subarray(start, text.indexOf("?>", end) + 2)).toString("utf8")
}

describe("PDF/A export", () => {
	it("identifies the part and conformance in the XMP, which stays well-formed and unfiltered", async () => {
		const bytes = await build({ pdfa: "2b", title: "Report", tagged: true })
		const xmp = xmpOf(bytes)

		expect(xmp).toContain("<pdfaid:part>2</pdfaid:part>")
		expect(xmp).toContain("<pdfaid:conformance>B</pdfaid:conformance>")
		// pdfuaid is not a predefined PDF/A schema: it comes with its extension schema.
		expect(xmp).toContain("<pdfaSchema:prefix>pdfuaid</pdfaSchema:prefix>")
		expect(() =>
			parseXml(new TextEncoder().encode(xmp.replace(/^<\?xpacket[^?]*\?>/u, "").replace(/<\?xpacket[^?]*\?>$/u, "")))
		).not.toThrow()
		expect(latin1(bytes)).toMatch(/\/Type\s*\/Metadata\s*\/Subtype\s*\/XML\s*\/Length/u)
		expect(xmpOf(await build({ pdfa: "3b" }))).toContain("<pdfaid:part>3</pdfaid:part>")
	})

	it("writes no PDF/A claim by default", async () => {
		const xmp = xmpOf(await build({ title: "Report", tagged: true }))

		expect(xmp).not.toContain("pdfaid:part")
		expect(xmp).not.toContain("pdfaExtension")
		expect(inflatedStreams(await build({}))).not.toContain("OutputIntent")
	})

	it("adds an sRGB output intent with an ICC profile", async () => {
		const text = inflatedStreams(await build({ pdfa: "2b" }))

		expect(text).toMatch(/\/OutputIntents\s*\[\s*<<[^>]*\/S\s*\/GTS_PDFA1/u)
		expect(text).toContain("/DestOutputProfile")
		expect(text).toContain("(sRGB IEC61966-2.1)")
	})

	it("builds a version 2 RGB display profile with every tag in bounds", () => {
		const profile = srgbProfile()
		const view = new DataView(profile.buffer, profile.byteOffset, profile.byteLength)
		const tag = (at: number): string => String.fromCharCode(...profile.subarray(at, at + 4))

		expect(view.getUint32(0)).toBe(profile.length)
		expect(profile[8]).toBe(2)
		expect(tag(12)).toBe("mntr")
		expect(tag(16)).toBe("RGB ")
		expect(tag(20)).toBe("XYZ ")
		expect(tag(36)).toBe("acsp")

		const count = view.getUint32(128)
		const signatures: string[] = []

		for (let k = 0; k < count; k++) {
			const entry = 132 + k * 12
			const offset = view.getUint32(entry + 4)
			const size = view.getUint32(entry + 8)

			signatures.push(tag(entry))
			expect(offset % 4).toBe(0)
			expect(offset + size).toBeLessThanOrEqual(profile.length)
		}

		expect(signatures.sort()).toEqual(["bTRC", "bXYZ", "cprt", "desc", "gTRC", "gXYZ", "rTRC", "rXYZ", "wtpt"])
		expect(srgbProfile()).toBe(profile)
	})

	it("dates Info and XMP alike, modification included", async () => {
		const bytes = await build({ pdfa: "2b" })
		const xmp = xmpOf(bytes)
		const text = latin1(bytes)
		const created = /\/CreationDate\s*\(D:(\d{14})Z\)/u.exec(text)?.[1] ?? ""
		const modified = /\/ModDate\s*\(D:(\d{14})Z\)/u.exec(text)?.[1] ?? ""
		const iso = `${created.slice(0, 4)}-${created.slice(4, 6)}-${created.slice(6, 8)}T${created.slice(8, 10)}:${created.slice(10, 12)}:${created.slice(12, 14)}Z`

		expect(created).toHaveLength(14)
		expect(modified).toBe(created)
		expect(xmp).toContain(`<xmp:CreateDate>${iso}</xmp:CreateDate>`)
		expect(xmp).toContain(`<xmp:ModifyDate>${iso}</xmp:ModifyDate>`)
		expect(xmp).toContain(`<xmp:MetadataDate>${iso}</xmp:MetadataDate>`)
	})

	it("opens in pdf.js with its PDF/A identification", async () => {
		const bytes = await build({ pdfa: "2b", title: "Report", tagged: true })
		const document = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise
		const metadata = await document.getMetadata()

		expect(document.numPages).toBe(1)
		expect(metadata.metadata?.get("pdfaid:part")).toBe("2")
	})

	it("refuses encryption", async () => {
		await expect(PdfWriter.create({ pdfa: "2b", password: "secret" })).rejects.toSatisfy(
			error => error instanceof PdfWriteError && error.reason === "conformance"
		)
	})

	it("never interpolates images", async () => {
		const png = encodePng({ width: 4, height: 4, colorType: 2, pixel: () => [10, 20, 30] })
		const draw =
			(interpolate: boolean) =>
			async (writer: PdfWriter): Promise<void> => {
				const image = await writer.image({ data: png, interpolate })
				const page = writer.beginPage(400, 300)

				page.drawImage(image, 0, 0, 40, 40)
				await writer.endPage(page)
			}

		expect(latin1(await build({}, draw(true)))).toContain("/Interpolate true")
		expect(latin1(await build({ pdfa: "2b" }, draw(true)))).not.toContain("/Interpolate")
	})

	it("decodes a CMYK JPEG to RGB rather than writing DeviceCMYK", async () => {
		const draw = async (writer: PdfWriter): Promise<void> => {
			const image = await writer.image({ data: CMYK_JPEG })
			const page = writer.beginPage(400, 300)

			page.drawImage(image, 0, 0, 40, 40)
			await writer.endPage(page)
		}
		const decoder = new SolidDecoder()

		expect(latin1(await build({ decoder: new SolidDecoder() }, draw))).toContain("/DeviceCMYK")

		const archival = latin1(await build({ pdfa: "2b", decoder }, draw))

		expect(archival).not.toContain("/DeviceCMYK")
		expect(decoder.formats).toEqual(["jpeg"])
	})

	it("shows no .notdef glyph, keeping the pen where the text would be", async () => {
		const font = new NotdefFont()
		const draw = async (writer: PdfWriter): Promise<void> => {
			const page = writer.beginPage(400, 300)
			// U+E000 has no glyph in the face: it shapes to .notdef.
			const text = "AB"
			const run = font.shape(text)

			expect(run.glyphs[1]).toBe(0)
			page.text([run], { x: 10, y: 20, size: 12, text })
			await writer.endPage(page)
		}
		const content = (bytes: Uint8Array): string => latin1(inflateSync(Buffer.from(contentStream(bytes))))

		expect(content(await build({}, draw, true))).toContain("\u0000\u0000")

		const archival = content(await build({ pdfa: "2b" }, draw, true))

		expect(archival).not.toContain("\u0000\u0000")
		// A and B, with the missing glyph's advance between them as a pen move.
		expect(archival.replaceAll("\u0000", "@")).toMatch(/\(@.\)\s*-\d+\s*\(@.\)\s*\] TJ/u)
	})

	it("describes no extension schema without the PDF/UA claim", () => {
		const xml = new TextDecoder().decode(xmpMetadata({ title: undefined, lang: undefined, pdfua: false, pdfa: "2b" }))

		expect(xml).toContain("<pdfaid:part>2</pdfaid:part>")
		expect(xml).not.toContain("pdfaExtension")
	})
})

// The first page content stream (the first FlateDecode stream holding a BT operator).
function contentStream(bytes: Uint8Array): Uint8Array {
	const text = latin1(bytes)
	const pattern = /stream\n/g
	let match: RegExpExecArray | null

	while ((match = pattern.exec(text)) !== null) {
		const start = match.index + match[0].length
		const end = text.indexOf("\nendstream", start)
		const data = bytes.subarray(start, end)

		try {
			if (latin1(inflateSync(data)).includes(" Tf")) return data
		} catch {
			// Not deflated.
		}
	}

	throw new Error("no content stream")
}
