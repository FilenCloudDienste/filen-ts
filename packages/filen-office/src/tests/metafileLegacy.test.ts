import { describe, expect, it } from "vitest"
import { gzipSync } from "fflate"
import { DocxDrawings } from "../core/docx/drawing"
import { ITEM_INTS, ItemInt, ItemKind, rgba } from "../core/drawingml/displayList"
import { convertMetafile, hasMetafileImages } from "../core/metafile/index"
import type { SheetDrawingData } from "../core/xlsx/drawings/render"
import { modelOf } from "./docxSynthetic"
import { converted, glyphs, wmf, wmfFontParams, wmfTextParams } from "./metafileFixtures"
import { DRAWINGS, PICTURE, openDrawings, withMedia, wsDr } from "./sheetDrawingsFixtures"
import { VML_HEAD, settle } from "./sheetNotesFixtures"
import { openFixture } from "./sheetSessionFixtures"
import { TYPES, relationship } from "./xlsxRefsFixtures"
import { buildFixture } from "./xlsxWriteFixtures"

// StarView (ODF object replacements, LibreOffice Math formulas) and QuickDraw PICT (Mac Word and PowerPoint blips)
// convert through the shared converter every host uses: documents, sheets, their print path and presentations.

const SVM = Uint8Array.from([
	...new TextEncoder().encode("VCLMTF"),
	// VersionCompat 1, length 45: compression 0, map mode (1/100 mm, origin 0, scale 1), 2540 x 2540, no actions.
	1,
	0,
	45,
	0,
	0,
	0,
	0,
	0,
	0,
	0,
	1,
	0,
	27,
	0,
	0,
	0,
	0,
	0,
	0,
	0,
	0,
	0,
	0,
	0,
	0,
	0,
	1,
	0,
	0,
	0,
	1,
	0,
	0,
	0,
	1,
	0,
	0,
	0,
	1,
	0,
	0,
	0,
	0,
	0xec,
	9,
	0,
	0,
	0xec,
	9,
	0,
	0,
	0,
	0,
	0,
	0
])
// picSize, picFrame 0,0,72,72, version 2, standard header, end.
const PICT = Uint8Array.from([
	0,
	0,
	0,
	0,
	0,
	0,
	0,
	72,
	0,
	72,
	0,
	0x11,
	2,
	0xff,
	0x0c,
	0,
	0xff,
	0xff,
	0xff,
	0xff,
	...new Array<number>(16).fill(0),
	0,
	0,
	0,
	0,
	0,
	0xff
])

describe("StarView and PICT metafiles", () => {
	it("convert through the shared converter", () => {
		expect(convertMetafile(SVM)).toMatchObject({ ok: true, format: "svm", frame: [0, 0, 96, 96] })
		expect(convertMetafile(PICT)).toMatchObject({ ok: true, format: "pict", frame: [0, 0, 96, 96] })
		expect(convertMetafile(new Uint8Array(64))).toEqual({ ok: false, reason: "malformed" })
	})

	it("convert when gzip-compressed", () => {
		expect(convertMetafile(gzipSync(SVM))).toMatchObject({ ok: true, format: "svm" })
		expect(convertMetafile(gzipSync(PICT))).toMatchObject({ ok: true, format: "pict" })
	})
})

// A 72 x 72 version 2 picture painting its top-left quarter red: RGBFgColor, then paintRect (top, left, bottom, right).
const RED_PICT = Uint8Array.from([
	...PICT.subarray(0, PICT.length - 2),
	0,
	0x1a,
	0xff,
	0xff,
	0,
	0,
	0,
	0,
	0,
	0x31,
	0,
	0,
	0,
	0,
	0,
	36,
	0,
	36,
	0,
	0xff
])

// A 1-inch StarView metafile (1/100 mm) painting its top-left quarter red with no outline: fill colour, line colour
// (none), rectangle.
function svmAction(type: number, body: readonly number[]): number[] {
	return [type, 0, 1, 0, body.length, 0, 0, 0, ...body]
}

function i32(value: number): number[] {
	return [value & 255, (value >> 8) & 255, (value >> 16) & 255, (value >>> 24) & 255]
}

const RED_SVM = Uint8Array.from([
	...SVM.subarray(0, SVM.length - 4),
	...i32(3),
	...svmAction(133, [0, 0, 0xff, 0, 1]),
	...svmAction(132, [0, 0, 0, 0, 0]),
	...svmAction(103, [...i32(0), ...i32(0), ...i32(1270), ...i32(1270)])
])

const RED_PICTURES = [
	{ extension: "pct", contentType: "image/x-pict", data: RED_PICT },
	{ extension: "svm", contentType: "image/x-svm", data: RED_SVM }
] as const

function pictureDocx(partName: string, contentType: string | undefined, data: Uint8Array): ReturnType<typeof modelOf> {
	const blip =
		'<pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="p"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId10"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"/></pic:spPr></pic:pic>'

	return modelOf({
		body: `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name="d"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">${blip}</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`,
		relationships: [{ id: "rId10", type: "image", target: partName.slice("word/".length) }],
		parts: [contentType === undefined ? { name: partName, data } : { name: partName, contentType, data }]
	})
}

describe("a PICT or StarView picture in a Word document", () => {
	it("draws as the picture's shapes, by content type or extension, never as a placeholder", async () => {
		for (const { extension, contentType, data } of RED_PICTURES) {
			for (const [partName, type] of [
				["word/media/image1.bin", contentType],
				[`word/media/image1.${extension}`, undefined]
			] as const) {
				const document = await pictureDocx(partName, type, data)
				const info = document.drawings[0]
				const result = info === undefined ? undefined : await (await DocxDrawings.open(document)).drawing(info)

				if (result?.kind !== "drawing") throw new Error(`${partName} converts`)

				expect(hasMetafileImages(result.list), partName).toBe(false)
				expect(result.list.itemCount, partName).toBe(1)
				expect(result.list.kind(0), partName).toBe(ItemKind.PATH)
				expect(result.list.paints[result.list.itemInt(0, ItemInt.FILL)], partName).toEqual({ kind: "solid", color: rgba("FF0000") })
			}
		}
	})
})

// The kinds of a sheet drawing's items, and the fills of its paths.
function sheetItems(drawing: SheetDrawingData): { kinds: number[]; fills: unknown[] } {
	const kinds: number[] = []
	const fills: unknown[] = []

	for (let item = 0; item < drawing.itemCount; item++) {
		const kind = drawing.itemInts[item * ITEM_INTS + ItemInt.KIND] ?? -1

		kinds.push(kind)

		if (kind === ItemKind.PATH) fills.push(drawing.paints[drawing.itemInts[item * ITEM_INTS + ItemInt.FILL] ?? -1])
	}

	return { kinds, fills }
}

describe("a PICT or StarView picture in a workbook", () => {
	it("draws over the cells as the picture's shapes", async () => {
		for (const { extension, data } of RED_PICTURES) {
			const media = `xl/media/image1.${extension}`
			const bytes = withMedia(
				buildFixture({
					...DRAWINGS,
					parts: {
						...DRAWINGS.parts,
						"xl/drawings/drawing1.xml": { text: wsDr(PICTURE), type: TYPES.drawing },
						"xl/drawings/_rels/drawing1.xml.rels": {
							text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationship("rId1", "image", `../media/image1.${extension}`)}</Relationships>`,
							type: TYPES.relationships
						}
					}
				}),
				{ [media]: data }
			)
			const { session, sheets } = await openDrawings(bytes)
			const sheet = sheets[0] ?? 0

			await session.layout(sheet)
			await settle()

			const picture = (await session.layout(sheet)).extensions?.drawings?.objects[0]

			if (picture === undefined) throw new Error(`${media} lists`)

			const rendered = await session.query("drawing.render", { sheet, key: picture.key, stamp: picture.stamp })

			if (rendered?.kind !== "drawing") throw new Error(`${media} draws`)

			const { kinds, fills } = sheetItems(rendered.drawing)

			expect(kinds, media).not.toContain(ItemKind.IMAGE)
			expect(fills, media).toContainEqual({ kind: "solid", color: rgba("FF0000") })
			session.close()
		}
	})

	it("prints in the header as the picture's shapes", async () => {
		for (const { extension, data } of RED_PICTURES) {
			const media = `xl/media/image1.${extension}`
			const { session } = await openFixture(
				withMedia(
					buildFixture({
						sheets: [
							{
								name: "S",
								body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><headerFooter><oddHeader>&amp;C&amp;G</oddHeader></headerFooter><legacyDrawingHF r:id="rId1"/>',
								rels: relationship("rId1", "vmlDrawing", "../drawings/vmlDrawing1.vml")
							}
						],
						parts: {
							"xl/drawings/vmlDrawing1.vml": {
								text: `${VML_HEAD}<v:shape id="CH" o:spid="_x0000_s1025" type="#_x0000_t75" style="position:absolute;margin-left:0;margin-top:0;width:72pt;height:72pt;z-index:1"><v:imagedata o:relid="rId1" o:title="logo"/></v:shape></xml>`,
								type: TYPES.vml
							},
							"xl/drawings/_rels/vmlDrawing1.vml.rels": {
								text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationship("rId1", "image", `../media/image1.${extension}`)}</Relationships>`,
								type: TYPES.relationships
							}
						}
					}),
					{ [media]: data }
				)
			)
			const [header] = await session.query("print.headerImages", { sheet: 0 })

			if (header?.image.kind !== "drawing") throw new Error(`${media} prints`)

			const { kinds, fills } = sheetItems(header.image.drawing)

			expect(kinds, media).not.toContain(ItemKind.IMAGE)
			expect(fills, media).toEqual([{ kind: "solid", color: rgba("FF0000") }])
			session.close()
		}
	})
})

describe("WMF text in East Asian charsets", () => {
	// Each character's centre, in the bytes before it (the record's advances are 15 units, a pixel, per byte).
	const centres = (charset: number, bytes: readonly number[]): { text: string | undefined; at: number[] } => {
		const [text] = glyphs(
			converted(
				wmf()
					.recordBytes(0x2fb, wmfFontParams(-240, "Gothic", charset))
					.record(0x12d, [0])
					.recordBytes(0xa32, wmfTextParams(0, 0, String.fromCharCode(...bytes), new Array<number>(bytes.length).fill(15)))
					.build([0, 0, 1440, 720])
			).list
		)

		return { text: text?.run.text, at: Array.from(text?.positions ?? [], value => Number(value.toFixed(2))) }
	}
	const DEGREES = [0x32, 0x35]

	it("advances half-width katakana by one byte and two-byte signs by both of theirs", () => {
		expect(centres(128, [...DEGREES, 0x81, 0x8b, 0x43, 0xb6, 0xc5, 0x8a, 0xbf, 0x8e, 0x9a, 0x41])).toEqual({
			text: "25°Cｶﾅ漢字A",
			at: [0.5, 1.5, 3, 4.5, 5.5, 6.5, 8, 10, 11.5]
		})
		// GB2312, Hangul and Big5; Mac Japanese.
		expect(centres(134, [...DEGREES, 0xa1, 0xe3, 0x43, 0xd6, 0xd0])).toEqual({ text: "25°C中", at: [0.5, 1.5, 3, 4.5, 6] })
		expect(centres(129, [...DEGREES, 0xa1, 0xc6, 0x43, 0xb0, 0xa1])).toEqual({ text: "25°C가", at: [0.5, 1.5, 3, 4.5, 6] })
		expect(centres(136, [0xa1, 0xd3, 0x35, 0xa4, 0xa4])).toEqual({ text: "±5中", at: [1, 2.5, 4] })
		expect(centres(78, [0xb6, 0x81, 0x8b, 0x43])).toEqual({ text: "ｶ°C", at: [0.5, 2, 3.5] })
	})

	it("counts a lead byte without its second as one", () => {
		expect(centres(128, [0x81, 0x20, 0x41, 0x8a, 0xbf, 0x42])).toEqual({ text: "\ufffdA漢B", at: [0.5, 2.5, 4, 5.5] })
	})
})
