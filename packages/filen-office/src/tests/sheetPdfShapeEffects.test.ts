import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { describe, expect, it } from "vitest"
import { DEFAULT_PAGE_SETUP } from "../core/sheet/print/setup"
import type { RealmCanvas } from "../dom/presentation/services"
import { exportSheetPdf, type SheetPdfRequest } from "../react/sheet/print/pdfExport"
import { openPdf } from "./docxPdfFixtures"
import { RecordingCanvas } from "./presentationCanvasRecorder"
import { openDrawings, wsDr } from "./sheetDrawingsFixtures"
import { nodeFontAssets, pdfBytes } from "./sheetPdfFixtures"
import { buildFixture } from "./sheetSessionFixtures"
import { TYPES, relationship } from "./xlsxRefsFixtures"

// A sheet's objects with shape effects in its PDF: the outer ones drawn from the realm's raster of them (the PDF has no
// blur), a grouped member's between the vectors before and after it; what is not drawn counted.

const EMU = 9525
const GLOW = '<a:glow rad="63500"><a:srgbClr val="FFC000"/></a:glow>'
const SOFT = '<a:softEdge rad="31750"/>'

function member(id: number, x: number, y: number, cx: number, cy: number, color: string, effects: string): string {
	return (
		`<xdr:sp macro="" textlink=""><xdr:nvSpPr><xdr:cNvPr id="${String(id)}" name="Member ${String(id)}"/><xdr:cNvSpPr/></xdr:nvSpPr>` +
		`<xdr:spPr><a:xfrm><a:off x="${String(x * EMU)}" y="${String(y * EMU)}"/><a:ext cx="${String(cx * EMU)}" cy="${String(cy * EMU)}"/></a:xfrm>` +
		`<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${color}"/></a:solidFill>` +
		`${effects === "" ? "" : `<a:effectLst>${effects}</a:effectLst>`}</xdr:spPr></xdr:sp>`
	)
}

// A group (a panel, then a member with a glow that falls on it) and a shape with a soft edge.
function workbook(): Uint8Array {
	const group =
		`<xdr:absoluteAnchor><xdr:pos x="${String(20 * EMU)}" y="${String(20 * EMU)}"/><xdr:ext cx="${String(200 * EMU)}" cy="${String(100 * EMU)}"/>` +
		'<xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="2" name="Group 1"/><xdr:cNvGrpSpPr/></xdr:nvGrpSpPr><xdr:grpSpPr><a:xfrm>' +
		`<a:off x="${String(20 * EMU)}" y="${String(20 * EMU)}"/><a:ext cx="${String(200 * EMU)}" cy="${String(100 * EMU)}"/>` +
		`<a:chOff x="0" y="0"/><a:chExt cx="${String(200 * EMU)}" cy="${String(100 * EMU)}"/></a:xfrm></xdr:grpSpPr>` +
		`${member(3, 0, 0, 200, 100, "D9D9D9", "")}${member(4, 50, 25, 100, 50, "4472C4", GLOW)}</xdr:grpSp><xdr:clientData/></xdr:absoluteAnchor>`
	const soft =
		`<xdr:absoluteAnchor><xdr:pos x="${String(300 * EMU)}" y="${String(20 * EMU)}"/><xdr:ext cx="${String(100 * EMU)}" cy="${String(50 * EMU)}"/>` +
		`${member(5, 300, 20, 100, 50, "70AD47", SOFT)}<xdr:clientData/></xdr:absoluteAnchor>`

	return buildFixture({
		sheets: [
			{
				name: "One",
				body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><drawing r:id="rId1"/>',
				rels: relationship("rId1", "drawing", "../drawings/drawing1.xml")
			}
		],
		parts: { "xl/drawings/drawing1.xml": { text: wsDr(group, soft), type: TYPES.drawing } }
	})
}

const RANGES = [{ startRow: 0, startCol: 0, endRow: 20, endCol: 8 }]
const REQUEST: SheetPdfRequest = {
	sheets: [{ sheet: 0, name: "One", setup: DEFAULT_PAGE_SETUP, ranges: RANGES, used: RANGES[0] ?? null }],
	values: { date: "1/2/2026", time: "10:00", file: "book.xlsx", path: "" },
	title: "book.xlsx",
	kind: "xlsx",
	summaries: [],
	date1904: false,
	showFormulas: false
}

// A realm canvas whose contexts record what is drawn and read back half-transparent grey.
function recordingRealm(): { readonly canvas: RealmCanvas; readonly made: RecordingCanvas[] } {
	const made: RecordingCanvas[] = []
	const canvas: RealmCanvas = {
		canvas: (width, height) => {
			const context = new RecordingCanvas(width, height)

			context.pixels.fill(128)
			made.push(context)

			return {
				width,
				height,
				close: () => undefined,
				getContext: () => context,
				transferToImageBitmap: () => ({ width, height, close: () => undefined })
			} as never
		},
		decode: () => Promise.resolve(undefined),
		copy: () => Promise.resolve(undefined),
		fontsReady: () => Promise.resolve()
	}

	return { canvas, made }
}

describe("a sheet's PDF shape effects", () => {
	it("counts the glow and the soft edge as left out when the realm cannot draw them", { timeout: 60_000 }, async () => {
		const { session } = await openDrawings(workbook())
		const result = await exportSheetPdf(REQUEST, { session, assets: nodeFontAssets, deterministic: true })

		if (!result.ok) throw new Error(result.reason)

		expect(result.undrawnEffects).toBe(2)
		session.close()
	})

	it("places a grouped member's glow from the realm's raster over the panel drawn before it", { timeout: 60_000 }, async () => {
		const { session } = await openDrawings(workbook())
		const realm = recordingRealm()
		const result = await exportSheetPdf(REQUEST, { session, assets: nodeFontAssets, deterministic: true, canvas: realm.canvas })

		if (!result.ok) throw new Error(result.reason)

		// Only the soft edge has no PDF form.
		expect(result.undrawnEffects).toBe(1)
		expect(realm.made).toHaveLength(1)
		expect(realm.made[0]?.calls.some(call => call.op === "fill" && call.shadow[0].startsWith("#ffc000") && call.shadow[1] > 0)).toBe(
			true
		)

		const operators = await (await (await openPdf(pdfBytes(result.output.parts))).getPage(1)).getOperatorList()
		const image = operators.fnArray.indexOf(pdfjs.OPS.paintImageXObject)
		const colors = (from: number, to: number): string[] =>
			operators.fnArray
				.slice(from, to)
				.flatMap((fn, k) =>
					fn === pdfjs.OPS.setFillRGBColor ? [String((operators.argsArray[from + k] as unknown[])[0]).toLowerCase()] : []
				)

		expect(image).toBeGreaterThanOrEqual(0)
		// The panel's fill under the glow, the member's and the soft-edged shape's over it.
		expect(colors(0, image)).toContain("#d9d9d9")
		expect(colors(0, image)).not.toContain("#4472c4")
		expect(colors(image, operators.fnArray.length)).toEqual(expect.arrayContaining(["#4472c4", "#70ad47"]))
		expect(colors(image, operators.fnArray.length)).not.toContain("#d9d9d9")
		session.close()
	})
})
