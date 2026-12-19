import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import {
	TURN_FLOATS,
	TURN_INTS,
	TurnInt,
	WARP,
	turnMatrixAt,
	turnRect,
	turnsOf,
	unturnX,
	unturnY,
	type DocumentLayout,
	type TurnedRect
} from "@filen/office/core/docx"
import { Region, SOURCE_INTS, SourceInt, type PageDisplayList } from "../core/docx/layout/index"
import { LINE_INTS, LineInt } from "@filen/office/core/text"
import { writeDocxPdf } from "../core/docx/pdf/write"
import { bytesSource } from "../core/opc/index"
import { DocxEngine } from "../dom/docx/index"
import { docxPdfSnapshot } from "../dom/docx/pdfClient"
import { buildDocx } from "./docxSynthetic"
import { pdfAssets } from "./docxPdfFixtures"
import { engineServices } from "./engineFixtures"
import { layOut, pageLines } from "./layoutFixtures"
import { pagedEditor } from "./pagedFixtures"

// WordArt warps (a:prstTxWarp in wps:bodyPr) of Word text boxes: the layout draws the box's text through the warp's
// affine fit, as a turn record of the page, and reports the warps it draws only approximately.

const SECTION =
	'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'

// A text box 2 in wide and 1 in tall (192 x 96 px) unless sized in EMU, 1 in from the page's left and 2 in from its
// top, without insets.
function wordArt(warp: string, vert = "horz", cx = 1828800, cy = 914400): string {
	return (
		'<w:p><w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="2" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/>' +
		'<wp:positionH relativeFrom="page"><wp:posOffset>914400</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>1828800</wp:posOffset></wp:positionV>' +
		`<wp:extent cx="${cx}" cy="${cy}"/><wp:wrapNone/>` +
		'<wp:docPr id="2" name="t"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">' +
		'<wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="' +
		cx +
		'" cy="' +
		cy +
		'"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr>' +
		"<wps:txbx><w:txbxContent><w:p><w:r><w:t>WordArt</w:t></w:r></w:p></w:txbxContent></wps:txbx>" +
		`<wps:bodyPr vert="${vert}" lIns="0" tIns="0" rIns="0" bIns="0">${warp}</wps:bodyPr></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>` +
		"<w:t>body</w:t></w:r></w:p>"
	)
}

function preset(name: string): string {
	return `<a:prstTxWarp prst="${name}"><a:avLst/></a:prstTxWarp>`
}

async function layout(warp: string, vert?: string): Promise<DocumentLayout> {
	return layOut(buildDocx({ body: wordArt(warp, vert) + SECTION }))
}

// The page's warp records.
function warps(result: DocumentLayout): number[] {
	const page = result.pages[0]
	const out: number[] = []

	for (let t = 0; t < (page?.turnCount ?? 0); t++) if (page?.turnInts[t * TURN_INTS + TurnInt.ANGLE] === WARP) out.push(t)

	return out
}

// The text box's object id.
function boxId(result: DocumentLayout): number {
	for (let id = 0; id < result.objects.count; id++) if (result.objects.textboxes[id] !== undefined) return id

	return -1
}

describe("Word WordArt warps", () => {
	it("draws a text box's textPlain text stretched over the whole box", async () => {
		const result = await layout(preset("textPlain"))
		const page = result.pages[0]
		const [warp] = warps(result)

		expect(warp).toBeDefined()
		expect(Array.from(page?.turnFloats.subarray((warp ?? 0) * TURN_FLOATS, (warp ?? 0) * TURN_FLOATS + 4) ?? [])).toEqual([
			96, 192, 192, 96
		])

		const lines = pageLines(result, 0)
		const index = lines.findIndex(line => line.text === "WordArt")
		const turn = turnsOf(page?.turnCount ?? 0, page?.turnInts, lines.length, TurnInt.LINE_FROM)?.[index] ?? -1

		expect(turn).toBe(warp)

		const m = turnMatrixAt(page?.turnFloats ?? [], page?.turnInts ?? [], turn)
		const line = lines[index]
		const drawn: TurnedRect = { x: 0, y: 0, width: 0, height: 0 }

		turnRect(m, line?.x ?? 0, line?.top ?? 0, line?.width ?? 0, (line?.bottom ?? 0) - (line?.top ?? 0), drawn)

		// Its horizontal extent onto the box's sides; its glyphs' height (within the line's) over the box's height.
		expect(drawn.x).toBeCloseTo(96, 3)
		expect(drawn.x + drawn.width).toBeCloseTo(288, 3)
		expect(drawn.y).toBeLessThanOrEqual(192.001)
		expect(drawn.y + drawn.height).toBeGreaterThanOrEqual(287.999)
		// The body text is not warped.
		expect(
			turnsOf(page?.turnCount ?? 0, page?.turnInts, lines.length, TurnInt.LINE_FROM)?.[lines.findIndex(l => l.text === "body")]
		).toBe(-1)
		// Hit testing maps the page back into the box's frame.
		expect(unturnX(m, 96, 192)).toBeCloseTo(line?.x ?? 0, 3)
		expect(unturnY(m, 288, 288) - unturnY(m, 96, 192)).toBeGreaterThan(0)
		expect(result.objects.warpApproximation(boxId(result))).toBeUndefined()
	})

	it("reports a curved warp as approximated, and draws it through its fit", async () => {
		const result = await layout(preset("textArchUp"))

		expect(warps(result)).toHaveLength(1)
		expect(result.objects.warpApproximation(boxId(result))).toBe("prstTxWarp:textArchUp")
	})

	it("leaves sideways text, unknown presets and collapsing fits straight, and reports them", async () => {
		const sideways = await layout(preset("textPlain"), "vert")
		const unknown = await layout(preset("notAWarp"))
		const button = await layout(preset("textButton"))

		expect(warps(button)).toEqual([])
		expect(button.objects.warpApproximation(boxId(button))).toBe("prstTxWarp:textButton")

		expect(warps(sideways)).toEqual([])
		expect(sideways.objects.warpApproximation(boxId(sideways))).toBe("prstTxWarp:textPlain")
		expect(warps(unknown)).toEqual([])
		expect(unknown.objects.warpApproximation(boxId(unknown))).toBe("prstTxWarp:notAWarp")
	})

	it("draws a square slanted box's caret upright across its text", async () => {
		// 150 x 150 px: the textSlantUp fit shears the lines' frame and stretches it across them.
		const { editor } = await pagedEditor(buildDocx({ body: wordArt(preset("textSlantUp"), "horz", 1428750, 1428750) + SECTION }))
		const page = editor.page(0) as PageDisplayList
		let story = -1

		for (let line = 0; line < page.text.lineCount && story < 0; line++) {
			const source = page.text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1

			if (source >= 0 && page.sourceInts[source * SOURCE_INTS + SourceInt.REGION] === Region.TEXTBOX)
				story = page.sourceInts[source * SOURCE_INTS + SourceInt.STORY] ?? -1
		}

		expect(editor.enterStory(story, 0)).toBe(true)
		editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 2)))

		const caret = editor.caret()

		expect(caret?.turn).toBeUndefined()
		expect(caret?.height ?? 0).toBeGreaterThan(10)
		expect(caret?.x ?? 0).toBeGreaterThan(96)
		expect(caret?.x ?? 0).toBeLessThan(96 + 150)
		editor.dispose()
	})

	it("reads no warp for textNoShape or a body without one", async () => {
		for (const warp of [preset("textNoShape"), ""]) {
			const result = await layout(warp)

			expect(warps(result)).toEqual([])
			expect(result.objects.warpApproximation(boxId(result))).toBeUndefined()
		}
	})

	it("counts the approximated warps in the PDF export's report", async () => {
		const report = async (warp: string): Promise<number | undefined> => {
			const engine = new DocxEngine(
				bytesSource(buildDocx({ body: wordArt(warp) + SECTION })),
				engineServices({ yield: () => new Promise(resolve => setTimeout(resolve, 0)), sliceMs: 8 }),
				() => undefined,
				{ retain: true, view: "final" }
			)

			await engine.run()

			const live = engine.pdfSource()

			if (live === undefined) throw new Error("not laid out")

			const result = await writeDocxPdf(await docxPdfSnapshot(live, { title: "WordArt" }), { assets: pdfAssets, deterministic: true })

			engine.close()

			return result.report.refused.get("warp")
		}

		expect(await report(preset("textArchUp"))).toBe(1)
		expect(await report(preset("textPlain"))).toBeUndefined()
	})
})
