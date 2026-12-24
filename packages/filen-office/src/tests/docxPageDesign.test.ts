import { unzipSync } from "fflate"
import { OPS as pdfjsOps } from "pdfjs-dist/legacy/build/pdf.mjs"
import { describe, expect, it } from "vitest"
import { GRAPHIC_FLOATS, GRAPHIC_INTS, PageGraphic, Region, type DocumentLayout } from "@filen/office/core/docx"
import { parseDocxEditorCommand } from "@filen/office/core/docx/edit"
import {
	currentPageSetup,
	currentWatermark,
	pageDesignSupportedOf,
	scaledColumnWidths,
	type PagedEditor
} from "@filen/office/core/docx/paged"
import { saveDocx, serializeDocx, verifyDocxParts } from "@filen/office/core/docx/write"
import { bytesSource } from "@filen/office/core/opc"
import { FRAGMENT_INTS, LINE_INTS, LineInt } from "@filen/office/core/text"
import { DocxEngine, type DocxEvent } from "@filen/office/dom/docx"
import { pageColorStyle } from "../react/docx/store"
import { NAMESPACES, buildDocx, p } from "./docxSynthetic"
import { openPdf, pdfOf, snapshotOf } from "./docxPdfFixtures"
import { engineServices } from "./engineFixtures"
import { layOut, pageLines } from "./layoutFixtures"
import { png } from "./presentationObjectsFixtures"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

// Page design: the page colour (w:background, ECMA-376 Part 1 §17.2.1), page borders (w:pgBorders, §17.6.10),
// vertical alignment of the text on the page (w:vAlign, §17.6.23) and unequal columns (w:cols w:equalWidth="0",
// §17.6.4), as layout draws them, the PDF paints them and page.setup and page.color write them; and watermarks, the
// header shapes Word's Design > Watermark writes, which page.watermark sets and removes.

const SECTION =
	'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
const PX_PER_TWIP = 1 / 15
// The switch Word shows a page colour by (§17.15.1.25).
const SHOWN = "<w:displayBackgroundShape/>"

const documentXml = (background: string, body: string): string =>
	`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NAMESPACES}>${background}<w:body>${body}</w:body></w:document>`

const part = (bytes: Uint8Array, name: string): string => new TextDecoder().decode(unzipSync(bytes)[name])

async function saved(editor: PagedEditor, opened: Awaited<ReturnType<typeof pagedEditor>>): Promise<Uint8Array> {
	await settleAll(editor)

	const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: editor.sessions })

	if (result.bytes === undefined) throw new Error(`not saved: ${JSON.stringify(result)}`)

	expect(pageDigest(editor.layout)).toEqual(await savedDigest(result.bytes))

	return result.bytes
}

function graphics(layout: DocumentLayout, page: number, kind: number): { x: number; y: number; width: number; height: number }[] {
	const list = layout.pages[page]
	const out: { x: number; y: number; width: number; height: number }[] = []

	if (list === undefined) return out

	for (let g = 0; g < list.graphicCount; g++) {
		if (list.graphicInts[g * GRAPHIC_INTS] !== kind) continue

		const f = g * GRAPHIC_FLOATS

		out.push({
			x: list.graphicFloats[f] ?? 0,
			y: list.graphicFloats[f + 1] ?? 0,
			width: list.graphicFloats[f + 2] ?? 0,
			height: list.graphicFloats[f + 3] ?? 0
		})
	}

	return out
}

// The colours of the text of `region` on page `index` (undefined: automatic, drawn black).
function textColors(layout: DocumentLayout, index: number, region: Region): (string | undefined)[] {
	const page = layout.pages[index]
	const out = new Set<string | undefined>()

	if (page === undefined) return []

	const text = page.text

	for (let line = 0; line < text.lineCount; line++) {
		const i = line * LINE_INTS

		if (page.sourceRegion(text.lineInts[i + LineInt.SOURCE] ?? -1) !== region) continue

		const first = text.lineInts[i + LineInt.FIRST_FRAGMENT] ?? 0
		const count = text.lineInts[i + LineInt.FRAGMENT_COUNT] ?? 0

		for (let k = first; k < first + count; k++) out.add(layout.styleInfo[text.fragmentInts[k * FRAGMENT_INTS + 2] ?? -1]?.color)
	}

	return [...out]
}

const firstBodyTop = (layout: DocumentLayout): number =>
	Math.min(...pageLines(layout, 0).flatMap(line => (line.region === Region.BODY ? [line.top] : [])))

describe("page colour", () => {
	it("reads w:background as every page's colour, and none for auto or a document without one", async () => {
		const coloured = await layOut(
			buildDocx({ document: documentXml('<w:background w:color="FFF2CC"/>', p("Flyer") + SECTION), settings: SHOWN })
		)

		expect(coloured.pageColor()).toBe("FFF2CC")
		expect(
			(
				await layOut(buildDocx({ document: documentXml('<w:background w:color="auto"/>', p("Plain") + SECTION), settings: SHOWN }))
			).pageColor()
		).toBe("")
		expect((await layOut(buildDocx({ body: p("Plain") + SECTION }))).pageColor()).toBe("")
		expect(pageColorStyle("FFF2CC")).toEqual({ "--fo-page-bg": "#FFF2CC" })
		expect(pageColorStyle("")).toEqual({})
	})

	it.each([
		["no settings", undefined],
		["no display switch", "<w:mirrorMargins/>"],
		["the display switch off", '<w:displayBackgroundShape w:val="0"/>']
	])("shows none with %s, and leaves automatic text black", async (_name, settings) => {
		const bytes = buildDocx({
			document: documentXml('<w:background w:color="1F3864"/>', p("Automatic") + SECTION),
			...(settings === undefined ? {} : { settings })
		})
		const layout = await layOut(bytes)

		expect(layout.pageColor()).toBe("")
		expect(textColors(layout, 0, Region.BODY)).toEqual([undefined])
		expect((await snapshotOf(bytes)).pageColor).toBeUndefined()
	})

	it("is shipped with the pages a renderer draws", async () => {
		const events: DocxEvent[] = []
		const engine = new DocxEngine(
			bytesSource(buildDocx({ document: documentXml('<w:background w:color="E2EFD9"/>', p("Shipped") + SECTION), settings: SHOWN })),
			engineServices(),
			event => {
				events.push(event)
			}
		)

		await engine.run()

		const batches = events.flatMap(event => (event.type === "pages" ? [event] : []))

		expect(batches.length).toBeGreaterThan(0)
		expect(batches.every(batch => batch.pageColor === "E2EFD9")).toBe(true)
	})

	it("fills every page of the PDF with it before anything else", async () => {
		const snapshot = await snapshotOf(
			buildDocx({ document: documentXml('<w:background w:color="1F3864"/>', p("Dark") + SECTION), settings: SHOWN })
		)

		expect(snapshot.pageColor).toBe("1F3864")

		const pdf = await openPdf((await pdfOf(snapshot)).bytes)
		const operators = await (await pdf.getPage(1)).getOperatorList()
		const fill = operators.fnArray.indexOf(pdfjsOps.setFillRGBColor)

		expect(fill).toBeGreaterThanOrEqual(0)
		expect(JSON.stringify(operators.argsArray[fill])).toMatch(/1f3864/i)

		expect((await snapshotOf(buildDocx({ body: p("Plain") + SECTION }))).pageColor).toBeUndefined()
	})

	it("turns automatic text white on a dark page colour, in the body and the header, and leaves set colours", async () => {
		const body =
			p("Automatic") +
			'<w:p><w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t>Red</w:t></w:r></w:p>' +
			'<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
		const dark = await layOut(
			buildDocx({ document: documentXml('<w:background w:color="1F3864"/>', body), headers: { rIdH: p("Head") }, settings: SHOWN })
		)

		expect(textColors(dark, 0, Region.BODY).sort()).toEqual(["FF0000", "FFFFFF"])
		expect(textColors(dark, 0, Region.HEADER)).toEqual(["FFFFFF"])

		const light = await layOut(
			buildDocx({ document: documentXml('<w:background w:color="FFF2CC"/>', body), headers: { rIdH: p("Head") }, settings: SHOWN })
		)

		expect(textColors(light, 0, Region.BODY)).toContain(undefined)
		expect(textColors(light, 0, Region.BODY)).not.toContain("FFFFFF")
		expect(textColors(light, 0, Region.HEADER)).toEqual([undefined])
	})

	it("lays the pages out again with text of the right colour when page.color changes how dark the page is", async () => {
		const opened = await pagedEditor(buildDocx({ body: p("Body text") + SECTION }))
		const { editor } = opened

		expect(textColors(editor.layout, 0, Region.BODY)).toEqual([undefined])
		expect(await editor.execute({ type: "page.color", color: "1F3864" })).toBe(true)
		await settleAll(editor)
		expect(textColors(editor.layout, 0, Region.BODY)).toEqual(["FFFFFF"])
		expect(await editor.execute({ type: "page.color", color: "FFF2CC" })).toBe(true)
		await settleAll(editor)
		expect(textColors(editor.layout, 0, Region.BODY)).toEqual([undefined])
		expect(await editor.execute({ type: "page.color", color: "000000" })).toBe(true)
		await settleAll(editor)
		expect(textColors(editor.layout, 0, Region.BODY)).toEqual(["FFFFFF"])
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		await settleAll(editor)
		expect(textColors(editor.layout, 0, Region.BODY)).toEqual([undefined])
		editor.dispose()
	})

	it("fills hollow text with the page colour in the PDF, as the screen does", async () => {
		const hollow = "<w:p><w:r><w:rPr><w:outline/></w:rPr><w:t>Hollow</w:t></w:r></w:p>"
		// The fill colour each piece of text is shown in.
		const textFills = async (background: string): Promise<string[]> => {
			const snapshot = await snapshotOf(buildDocx({ document: documentXml(background, hollow + SECTION), settings: SHOWN }))
			const operators = await (await (await openPdf((await pdfOf(snapshot)).bytes)).getPage(1)).getOperatorList()
			const out: string[] = []
			let fill = "#000000"

			operators.fnArray.forEach((op, k) => {
				if (op === pdfjsOps.setFillRGBColor) fill = String((operators.argsArray[k] as unknown[])[0]).toLowerCase()
				if (op === pdfjsOps.showText) out.push(fill)
			})

			return out
		}

		expect(await textFills('<w:background w:color="E2EFD9"/>')).toEqual(["#e2efd9"])
		expect(await textFills("")).toEqual(["#ffffff"])
	})

	it("sets, saves, undoes and removes it with page.color, as Word's Design > Page Color writes it", async () => {
		const opened = await pagedEditor(buildDocx({ body: p("Body text") + SECTION }))
		const { editor } = opened

		expect(pageDesignSupportedOf(editor)).toBe(true)
		expect(editor.layout.pageColor()).toBe("")
		expect(await editor.execute({ type: "page.color", color: "DEEAF6" })).toBe(true)
		await settleAll(editor)
		expect(editor.layout.pageColor()).toBe("DEEAF6")
		// The same colour again changes nothing.
		expect(await editor.execute({ type: "page.color", color: "DEEAF6" })).toBe(false)

		const bytes = await saved(editor, opened)

		expect(part(bytes, "word/document.xml")).toContain('<w:background w:color="DEEAF6"/><w:body>')
		expect(part(bytes, "word/settings.xml")).toContain("<w:displayBackgroundShape/>")
		expect((await layOut(bytes)).pageColor()).toBe("DEEAF6")

		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		await settleAll(editor)
		expect(editor.layout.pageColor()).toBe("")
		expect(part(await saved(editor, opened), "word/document.xml")).not.toContain("w:background")
		editor.dispose()
	})

	it("replaces and removes a document's own page colour", async () => {
		const opened = await pagedEditor(
			buildDocx({
				document: documentXml('<w:background w:color="FFFF00" w:themeColor="accent1"/>', p("Body") + SECTION),
				settings: SHOWN
			})
		)
		const { editor } = opened

		expect(await editor.execute({ type: "page.color", color: "E2EFD9" })).toBe(true)

		const recoloured = part(await saved(editor, opened), "word/document.xml")

		expect(recoloured).toContain('<w:background w:color="E2EFD9"/><w:body>')
		expect(recoloured).not.toContain("accent1")

		expect(await editor.execute({ type: "page.color", color: null })).toBe(true)
		await settleAll(editor)
		expect(editor.layout.pageColor()).toBe("")

		const plain = await saved(editor, opened)

		expect(part(plain, "word/document.xml")).not.toContain("w:background")
		expect((await layOut(plain)).pageColor()).toBe("")
		editor.dispose()
	})

	it.each([
		["no settings", undefined],
		["no display switch", "<w:mirrorMargins/>"],
		["the display switch off", '<w:displayBackgroundShape w:val="0"/><w:mirrorMargins/>']
	])("shows a document's own colour chosen with %s, and saves the switch once", async (_name, settings) => {
		const opened = await pagedEditor(
			buildDocx({
				document: documentXml('<w:background w:color="1F3864"/>', p("Body") + SECTION),
				...(settings === undefined ? {} : { settings })
			})
		)
		const { editor } = opened

		// The page already shows none.
		expect(await editor.execute({ type: "page.color", color: null })).toBe(false)
		expect(await editor.execute({ type: "page.color", color: "1F3864" })).toBe(true)
		await settleAll(editor)
		expect(editor.layout.pageColor()).toBe("1F3864")

		const bytes = await saved(editor, opened)

		expect(part(bytes, "word/document.xml")).toContain('<w:background w:color="1F3864"/><w:body>')
		expect(part(bytes, "word/settings.xml").match(/<w:displayBackgroundShape[^>]*>/g)).toEqual([SHOWN])
		expect((await layOut(bytes)).pageColor()).toBe("1F3864")
		editor.dispose()
	})

	it("parses page.color from untrusted input", () => {
		expect(parseDocxEditorCommand({ type: "page.color", color: "a1b2c3" })).toEqual({ type: "page.color", color: "A1B2C3" })
		expect(parseDocxEditorCommand({ type: "page.color", color: null })).toEqual({ type: "page.color", color: null })
		expect(parseDocxEditorCommand({ type: "page.color", color: "red" })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "page.color" })).toBeUndefined()
	})
})

describe("page borders, vertical alignment and unequal columns", () => {
	const BORDER = { style: "double", size: 6, color: "2F5496", space: 24 } as const

	it("sets them with page.setup, reads them back, lays them out and saves them in the section", async () => {
		const opened = await pagedEditor(buildDocx({ body: p("Title page") + SECTION }))
		const { editor } = opened
		const before = firstBodyTop(editor.layout)

		expect(currentPageSetup(editor)).toMatchObject({ verticalAlignment: "top", pageBorders: null })
		expect(
			await editor.execute({
				type: "page.setup",
				verticalAlignment: "center",
				pageBorders: { top: BORDER, left: BORDER, bottom: BORDER, right: BORDER }
			})
		).toBe(true)
		expect(currentPageSetup(editor)).toMatchObject({
			verticalAlignment: "center",
			pageBorders: { offsetFrom: "page", display: "allPages", top: BORDER, right: BORDER }
		})
		await settleAll(editor)

		// Centred between the margins: well below where the text started.
		expect(firstBodyTop(editor.layout)).toBeGreaterThan(before + 4000 * PX_PER_TWIP)

		const borders = graphics(editor.layout, 0, PageGraphic.BORDER)

		expect(borders.length).toBe(4)
		// 24 points from the page's edge (px are points * 4 / 3).
		expect(Math.min(...borders.map(border => border.x))).toBeCloseTo(32, 0)

		const bytes = await saved(editor, opened)
		const xml = part(bytes, "word/document.xml")

		expect(xml).toContain(
			'<w:pgBorders w:offsetFrom="page"><w:top w:val="double" w:sz="6" w:space="24" w:color="2F5496"/><w:left w:val="double" w:sz="6" w:space="24" w:color="2F5496"/><w:bottom w:val="double" w:sz="6" w:space="24" w:color="2F5496"/><w:right w:val="double" w:sz="6" w:space="24" w:color="2F5496"/></w:pgBorders>'
		)
		expect(xml).toContain('<w:vAlign w:val="center"/>')

		// Taken away again: top alignment is no element, no borders none.
		expect(await editor.execute({ type: "page.setup", verticalAlignment: "top", pageBorders: null })).toBe(true)
		expect(currentPageSetup(editor)).toMatchObject({ verticalAlignment: "top", pageBorders: null })

		const plain = part(await saved(editor, opened), "word/document.xml")

		expect(plain).not.toContain("w:pgBorders")
		expect(plain).not.toContain("w:vAlign")
		editor.dispose()
	})

	it("writes unequal columns as Word's Left preset does, and refuses ones the text cannot hold", async () => {
		const opened = await pagedEditor(buildDocx({ body: p("Columns") + SECTION }))
		const { editor } = opened
		// 6.5" of text: a third and two thirds, half an inch apart.
		const widths = [
			{ width: 2760, space: 720 },
			{ width: 5880, space: 0 }
		]

		expect(await editor.execute({ type: "page.setup", columns: { count: 2, widths } })).toBe(true)
		expect(currentPageSetup(editor).columns).toMatchObject({ count: 2, widths })
		expect(part(await saved(editor, opened), "word/document.xml")).toContain(
			'<w:cols w:num="2" w:space="720" w:equalWidth="0"><w:col w:w="2760" w:space="720"/><w:col w:w="5880"/></w:cols>'
		)

		// Wider than the text: refused, nothing changes.
		expect(
			await editor.execute({
				type: "page.setup",
				columns: {
					count: 2,
					widths: [
						{ width: 6000, space: 720 },
						{ width: 6000, space: 0 }
					]
				}
			})
		).toBe(false)
		expect(currentPageSetup(editor).columns.widths).toEqual(widths)

		// Equal again.
		expect(await editor.execute({ type: "page.setup", columns: { count: 2, space: 720 } })).toBe(true)
		expect(currentPageSetup(editor).columns.widths).toBeUndefined()
		editor.dispose()
	})

	it("scales unequal columns to a text width, as page.setup does itself and takes them back", async () => {
		const own = [
			{ width: 3000, space: 720 },
			{ width: 3000, space: 720 },
			{ width: 1920, space: 0 }
		]
		const scaled = [
			{ width: 2727, space: 720 },
			{ width: 2727, space: 720 },
			{ width: 1746, space: 0 }
		]

		expect(scaledColumnWidths(own, 9360, 8640)).toEqual(scaled)
		// The same width, and one the spacing alone fills.
		expect(scaledColumnWidths(own, 9360, 9360)).toBeUndefined()
		expect(scaledColumnWidths(own, 9360, 1440)).toBeUndefined()

		const margins = { left: 1800, right: 1800 }

		for (const columns of [undefined, { count: 3, space: 720, widths: scaled }]) {
			const { editor } = await pagedEditor(buildDocx({ body: p("Columns") + SECTION }))

			expect(await editor.execute({ type: "page.setup", columns: { count: 3, space: 720, widths: own } })).toBe(true)
			expect(
				await editor.execute({ type: "page.setup", margins, ...(columns === undefined ? {} : { columns }), scope: "document" })
			).toBe(true)
			expect(currentPageSetup(editor).columns.widths).toEqual(scaled)
			editor.dispose()
		}
	})

	it("records a tracked change of them in w:sectPrChange, and rejecting it takes them away again", async () => {
		for (const accept of [true, false]) {
			const opened = await pagedEditor(buildDocx({ body: p("Title page") + SECTION }))
			const { editor, context } = opened

			context.identity.author = "Tester"
			context.review.tracking = true
			expect(
				await editor.execute({
					type: "page.setup",
					verticalAlignment: "bottom",
					pageBorders: { top: BORDER, left: BORDER, bottom: BORDER, right: BORDER }
				})
			).toBe(true)
			expect(editor.snapshot().review.revisionCount).toBe(1)

			const recorded = part(await saved(editor, opened), "word/document.xml")

			// The section before: no borders and top alignment, as their absence reads.
			expect(recorded).toMatch(
				/<w:pgBorders w:offsetFrom="page">.*<\/w:pgBorders><w:vAlign w:val="bottom"\/><w:sectPrChange [^>]*><w:sectPr>.*<w:pgBorders\/><w:vAlign w:val="top"\/><\/w:sectPr><\/w:sectPrChange>/
			)

			expect(await editor.execute({ type: accept ? "review.acceptAll" : "review.rejectAll" })).toBe(true)
			expect(currentPageSetup(editor)).toMatchObject(
				accept ? { verticalAlignment: "bottom", pageBorders: { top: BORDER } } : { verticalAlignment: "top", pageBorders: null }
			)

			const resolved = part(await saved(editor, opened), "word/document.xml")

			expect(resolved).not.toContain("sectPrChange")
			expect(resolved.includes("w:pgBorders")).toBe(accept)
			expect(resolved.includes("w:vAlign")).toBe(accept)
			editor.dispose()
		}
	})

	it("parses the new page.setup fields from untrusted input", () => {
		expect(parseDocxEditorCommand({ type: "page.setup", verticalAlignment: "both" })).toEqual({
			type: "page.setup",
			verticalAlignment: "both"
		})
		expect(parseDocxEditorCommand({ type: "page.setup", verticalAlignment: "middle" })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "page.setup", pageBorders: null })).toEqual({ type: "page.setup", pageBorders: null })
		// No side, a side out of range, a style Word does not offer.
		expect(parseDocxEditorCommand({ type: "page.setup", pageBorders: { offsetFrom: "text" } })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "page.setup", pageBorders: { top: { ...BORDER, size: 99 } } })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "page.setup", pageBorders: { top: { ...BORDER, style: "apples" } } })).toBeUndefined()
		expect(
			parseDocxEditorCommand({ type: "page.setup", pageBorders: { top: BORDER, display: "firstPage", offsetFrom: "text" } })
		).toEqual({ type: "page.setup", pageBorders: { top: BORDER, display: "firstPage", offsetFrom: "text" } })
		// As many widths as columns.
		expect(parseDocxEditorCommand({ type: "page.setup", columns: { count: 3, widths: [{ width: 100, space: 0 }] } })).toBeUndefined()
		expect(
			parseDocxEditorCommand({
				type: "page.setup",
				columns: {
					count: 2,
					widths: [
						{ width: 100, space: 10 },
						{ width: 200, space: 0 }
					]
				}
			})
		).toMatchObject({ columns: { count: 2, widths: [{ width: 100 }, { width: 200 }] } })
	})
})

describe("page design of an OpenDocument text", () => {
	it("refuses the page colour, page borders, vertical alignment and unequal columns, and keeps the rest of page.setup", async () => {
		const opened = await pagedEditor(buildDocx({ body: p("Body text") + SECTION }), Infinity, "odt")
		const { editor } = opened
		const widths = [
			{ width: 2760, space: 720 },
			{ width: 5880, space: 0 }
		]

		expect(pageDesignSupportedOf(editor)).toBe(false)
		expect(editor.snapshot().enabled["page.color"]).toBe(false)
		expect(await editor.execute({ type: "page.color", color: "1F3864" })).toBe(false)
		expect(editor.layout.pageColor()).toBe("")
		expect(await editor.execute({ type: "page.setup", verticalAlignment: "center" })).toBe(false)
		expect(await editor.execute({ type: "page.setup", pageBorders: null })).toBe(false)
		expect(await editor.execute({ type: "page.setup", columns: { count: 2, widths } })).toBe(false)
		// The whole document as well, with what it keeps alongside.
		expect(await editor.execute({ type: "page.setup", orientation: "landscape", verticalAlignment: "top", scope: "document" })).toBe(
			false
		)
		expect(currentPageSetup(editor)).toMatchObject({ orientation: "portrait", verticalAlignment: "top", pageBorders: null })
		expect(currentPageSetup(editor).columns.widths).toBeUndefined()

		expect(await editor.execute({ type: "page.setup", columns: { count: 2 }, scope: "document" })).toBe(true)
		expect(currentPageSetup(editor).columns.count).toBe(2)
		editor.dispose()
	})
})

describe("rewritten children of a part's root", () => {
	it("are refused by the save's checks unless each replaces a whole child of the root with exactly one element", async () => {
		const opened = await pagedEditor(buildDocx({ document: documentXml('<w:background w:color="FFFF00"/>', p("Body") + SECTION) }))
		const { editor } = opened

		expect(await editor.execute({ type: "page.color", color: "E2EFD9" })).toBe(true)
		await settleAll(editor)

		const changes = await serializeDocx({ pkg: opened.pkg, context: opened.context, sessions: editor.sessions })
		const [child] = changes.children ?? []

		if (child === undefined) throw new Error("no rewritten child")

		const verify = (patch: Partial<typeof child>) =>
			verifyDocxParts({ original: opened.pkg, context: opened.context, changes: { ...changes, children: [{ ...child, ...patch }] } })
		const encode = (text: string) => new TextEncoder().encode(text)

		await expect(verify({})).resolves.toBeUndefined()
		// Not where a child of the root starts, or not to where it ends.
		await expect(verify({ from: child.from + 1 })).rejects.toMatchObject({ reason: "content", message: /not a child of its root/ })
		await expect(verify({ to: child.to - 1 })).rejects.toMatchObject({ reason: "content", message: /not a child of its root/ })
		// Two elements, text, or an element with text after it.
		await expect(verify({ bytes: encode('<w:background w:color="E2EFD9"/><w:background/>') })).rejects.toMatchObject({
			reason: "content",
			message: /not one element/
		})
		await expect(verify({ bytes: encode("text") })).rejects.toMatchObject({ reason: "content", message: /not one element/ })
		await expect(verify({ bytes: encode('<w:background w:color="E2EFD9"/>tail') })).rejects.toMatchObject({
			reason: "content",
			message: /not one element/
		})
		editor.dispose()
	})
})

describe("watermark", () => {
	const PNG = png(96, 48)
	const HEADED =
		'<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
	// A watermark as Word writes it, in a header with text of its own.
	const WORD_WATERMARK =
		'<w:p><w:r><w:t>Company</w:t></w:r><w:r><w:pict><v:shape id="PowerPlusWaterMarkObject357476642" type="#_x0000_t136" style="position:absolute;margin-left:0;margin-top:0;width:527.85pt;height:131.95pt;z-index:-251657216;mso-position-horizontal:center;mso-position-horizontal-relative:margin;mso-position-vertical:center;mso-position-vertical-relative:margin" o:allowincell="f" fillcolor="#2f5496" stroked="f"><v:textpath style="font-family:&quot;Arial&quot;;font-size:1pt" string="CONFIDENTIAL"/></v:shape></w:pict></w:r></w:p>'
	const headerParts = (bytes: Uint8Array): string[] =>
		Object.entries(unzipSync(bytes))
			.filter(([name]) => /^word\/header\d+\.xml$/.test(name))
			.map(([, data]) => new TextDecoder().decode(data))
	const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0

	it("puts text in a header made for it, as Word writes it, and undoes it", async () => {
		const opened = await pagedEditor(buildDocx({ body: p("Body text") + SECTION }))
		const { editor } = opened

		expect(currentWatermark(editor)).toBeNull()
		expect(editor.snapshot().enabled["page.watermark"]).toBe(true)
		expect(await editor.execute({ type: "page.watermark", watermark: { kind: "text", text: "DRAFT" } })).toBe(true)
		await settleAll(editor)
		expect(currentWatermark(editor)).toEqual({
			kind: "text",
			text: "DRAFT",
			font: "Calibri",
			color: "C0C0C0",
			semitransparent: true,
			layout: "diagonal"
		})

		const bytes = await saved(editor, opened)
		const [header] = headerParts(bytes)

		expect(part(bytes, "word/document.xml")).toMatch(/<w:headerReference w:type="default" r:id="[^"]+"\/>/)
		expect(header).toMatch(/<v:shape id="PowerPlusWaterMarkObject\d+" type="#_x0000_t136"/)
		expect(header).toContain('string="DRAFT"')
		expect(header).toContain("rotation:315")
		expect(header).toContain("z-index:-")
		expect(header).toContain("mso-position-horizontal:center;mso-position-horizontal-relative:margin")
		expect(header).toContain('fillcolor="#C0C0C0"')
		expect(header).toContain('<v:fill opacity=".5"/>')
		expect(header).toContain("font-family:&quot;Calibri&quot;")
		expect(header).toContain('<v:shapetype id="_x0000_t136"')
		// Word's Auto size: turned, its corners on the side margins (6.5 inches of text).
		const [, width, height] = /width:([\d.]+)pt;height:([\d.]+)pt/.exec(header ?? "") ?? []

		expect((Number(width) + Number(height)) / Math.SQRT2).toBeCloseTo(468, 0)

		// Laid out as a shape behind the text, the size it was written.
		const objects = editor.layout.objects
		const drawn = objects.widths.findIndex(px => Math.abs(px - (Number(width) * 4) / 3) < 1)

		expect(drawn).toBeGreaterThanOrEqual(0)
		expect(objects.heights[drawn]).toBeCloseTo((Number(height) * 4) / 3, 0)
		expect(objects.floats[drawn]).toMatchObject({ behindDoc: true })

		// Reopened, the watermark reads as Word's.
		const reopened = await pagedEditor(bytes)

		expect(currentWatermark(reopened.editor)).toMatchObject({ kind: "text", text: "DRAFT", layout: "diagonal" })
		reopened.editor.dispose()

		// One undo takes back the header made and the reference to it; one redo brings both back.
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		await settleAll(editor)
		expect(currentWatermark(editor)).toBeNull()
		expect(editor.snapshot().enabled["history.undo"]).toBe(false)
		expect(headerParts(await saved(editor, opened)).join("")).not.toContain("WaterMark")
		expect(await editor.execute({ type: "history.redo" })).toBe(true)
		await settleAll(editor)
		expect(currentWatermark(editor)).toMatchObject({ kind: "text", text: "DRAFT" })
		editor.dispose()
	})

	it("reads Word's watermark, replaces it keeping the header's text, and removes it", async () => {
		const opened = await pagedEditor(buildDocx({ body: p("Body text") + HEADED, headers: { rIdH: WORD_WATERMARK } }))
		const { editor } = opened

		expect(currentWatermark(editor)).toEqual({
			kind: "text",
			text: "CONFIDENTIAL",
			font: "Arial",
			color: "2F5496",
			semitransparent: false,
			layout: "horizontal"
		})
		expect(
			await editor.execute({
				type: "page.watermark",
				watermark: {
					kind: "text",
					text: "DO NOT COPY",
					font: "Arial",
					color: "FF0000",
					semitransparent: false,
					layout: "horizontal"
				}
			})
		).toBe(true)

		const [replaced = ""] = headerParts(await saved(editor, opened))

		expect(count(replaced, /<v:shape /g)).toBe(1)
		expect(replaced).toContain("Company")
		expect(replaced).toContain('string="DO NOT COPY"')
		expect(replaced).not.toContain("CONFIDENTIAL")
		expect(replaced).not.toContain("rotation:")
		expect(replaced).not.toContain("v:fill")
		// Level, it is as wide as the text.
		expect(replaced).toContain("width:468pt")

		expect(await editor.execute({ type: "page.watermark", watermark: null })).toBe(true)
		await settleAll(editor)
		expect(currentWatermark(editor)).toBeNull()

		const [removed = ""] = headerParts(await saved(editor, opened))

		expect(removed).toContain("Company")
		expect(removed).not.toContain("<v:shape")
		// Nothing left to remove.
		expect(await editor.execute({ type: "page.watermark", watermark: null })).toBe(false)
		editor.dispose()
	})

	it("replaces the watermark of every header in one undo step", async () => {
		const section =
			'<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/><w:headerReference w:type="first" r:id="rIdF"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:titlePg/></w:sectPr>'
		const opened = await pagedEditor(
			buildDocx({
				body: p("Body text") + section,
				headers: { rIdH: WORD_WATERMARK, rIdF: WORD_WATERMARK },
				settings: "<w:evenAndOddHeaders/>"
			})
		)
		const { editor } = opened

		// Two headers changed and an even-page header made: one step.
		expect(await editor.execute({ type: "page.watermark", watermark: { kind: "text", text: "DRAFT" } })).toBe(true)
		expect(headerParts(await saved(editor, opened)).filter(header => header.includes('string="DRAFT"'))).toHaveLength(3)
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		await settleAll(editor)
		expect(editor.snapshot().enabled["history.undo"]).toBe(false)

		const restored = headerParts(await saved(editor, opened))

		expect(restored.join("")).not.toContain('string="DRAFT"')
		expect(restored.filter(header => header.includes('string="CONFIDENTIAL"'))).toHaveLength(2)
		expect(part(await saved(editor, opened), "word/document.xml")).not.toContain('w:type="even"')

		expect(await editor.execute({ type: "history.redo" })).toBe(true)
		expect(headerParts(await saved(editor, opened)).filter(header => header.includes('string="DRAFT"'))).toHaveLength(3)
		editor.dispose()
	})

	it("leaves a header made by the step it undoes or redoes for the body", async () => {
		const section =
			'<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:titlePg/></w:sectPr>'
		const opened = await pagedEditor(buildDocx({ body: p("Body text") + section, headers: { rIdH: p("Head") } }))
		const { editor } = opened
		const body = editor.activeStory
		const existing = opened.context.model.stories.find(candidate => candidate.kind === "header")?.index

		expect(await editor.execute({ type: "page.watermark", watermark: { kind: "text", text: "DRAFT" } })).toBe(true)
		await settleAll(editor)

		const made = editor.sessions.find(session => session.story.story.kind === "header" && session.story.story.index !== existing)

		expect(made).toBeDefined()

		const index = made?.story.story.index ?? -1

		expect(editor.enterStory(index, 0)).toBe(true)
		made?.dispatch(made.state.tr.insertText("X", 1))
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		expect(editor.activeStory).toBe(index)

		// The body's first-page reference goes with this undo: the caret goes back to the body.
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		await settleAll(editor)
		expect(editor.activeStory).toBe(body)
		expect(part(await saved(editor, opened), "word/document.xml")).not.toContain('w:type="first"')

		expect(editor.enterStory(existing ?? -1, 0)).toBe(true)
		expect(await editor.execute({ type: "history.redo" })).toBe(true)
		await settleAll(editor)
		expect(editor.activeStory).toBe(body)
		expect(part(await saved(editor, opened), "word/document.xml")).toContain('w:type="first"')
		editor.dispose()
	})

	it("takes back every story of a grouped change that refuses", async () => {
		const opened = await pagedEditor(buildDocx({ body: p("Body text") + HEADED, headers: { rIdH: p("Head") } }))
		const { editor } = opened
		const story = opened.context.model.stories.find(candidate => candidate.kind === "header")
		const session = story === undefined ? undefined : editor.storySession(story.index)

		expect(session).toBeDefined()
		expect(
			editor.groupHistory(() => {
				editor.body.session.dispatch(editor.body.session.state.tr.insertText("X", 1))
				session?.dispatch(session.state.tr.insertText("Y", 1))

				return false
			})
		).toBe(false)
		expect(editor.body.session.state.doc.textContent).toBe("Body text")
		expect(session?.state.doc.textContent).toBe("Head")
		expect(editor.snapshot().enabled["history.undo"]).toBe(false)
		expect(editor.snapshot().enabled["history.redo"]).toBe(false)
		editor.dispose()
	})

	it("covers the first page and even pages where they show headers of their own", async () => {
		const section =
			'<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:titlePg/></w:sectPr>'
		const opened = await pagedEditor(
			buildDocx({ body: p("Body text") + section, headers: { rIdH: p("Head") }, settings: "<w:evenAndOddHeaders/>" })
		)
		const { editor } = opened

		expect(await editor.execute({ type: "page.watermark", watermark: { kind: "text", text: "DRAFT" } })).toBe(true)

		const bytes = await saved(editor, opened)
		const document = part(bytes, "word/document.xml")

		for (const type of ["default", "first", "even"]) expect(document).toContain(`w:headerReference w:type="${type}"`)

		const headers = headerParts(bytes)

		expect(headers).toHaveLength(3)
		expect(headers.every(header => count(header, /PowerPlusWaterMarkObject/g) === 1)).toBe(true)
		editor.dispose()
	})

	it("covers the first page as rejecting a tracked change to it left the section", async () => {
		const TITLE = "<w:titlePg/>"
		const size =
			'<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'

		for (const [now, before] of [
			["", TITLE],
			[TITLE, ""]
		] as const) {
			const opened = await pagedEditor(
				buildDocx({
					body:
						p("Body text") +
						`<w:sectPr>${size}${now}<w:sectPrChange w:id="9" w:author="Ann" w:date="2026-01-01T00:00:00Z"><w:sectPr>${size}${before}</w:sectPr></w:sectPrChange></w:sectPr>`
				})
			)
			const { editor } = opened

			expect(await editor.execute({ type: "review.rejectAll" })).toBe(true)
			expect(await editor.execute({ type: "page.watermark", watermark: { kind: "text", text: "DRAFT" } })).toBe(true)
			expect(currentWatermark(editor)).not.toHaveProperty("partial")

			const bytes = await saved(editor, opened)
			const first = before === TITLE

			expect(part(bytes, "word/document.xml").includes('w:headerReference w:type="first"')).toBe(first)
			expect(headerParts(bytes)).toHaveLength(first ? 2 : 1)
			expect(headerParts(bytes).every(header => count(header, /PowerPlusWaterMarkObject/g) === 1)).toBe(true)
			editor.dispose()
		}
	})

	it("puts a picture behind the text, washed out", async () => {
		const opened = await pagedEditor(buildDocx({ body: p("Body text") + SECTION }))
		const { editor } = opened
		const media = editor.addMedia(PNG) as number

		expect(await editor.execute({ type: "page.watermark", watermark: { kind: "picture", media } })).toBe(true)
		await settleAll(editor)
		expect(currentWatermark(editor)).toEqual({ kind: "picture", washout: true })

		const bytes = await saved(editor, opened)
		const [header = ""] = headerParts(bytes)

		expect(header).toMatch(/<v:shape id="WordPictureWatermark\d+" type="#_x0000_t75"/)
		expect(header).toMatch(/<v:imagedata r:id="rId\d+" o:title="" gain="19661f" blacklevel="22938f"\/>/)
		expect(Object.keys(unzipSync(bytes)).some(name => /^word\/media\/.+\.png$/.test(name))).toBe(true)
		// Fitted to the margins: as wide as the text (2:1).
		expect(header).toContain("width:468pt;height:234pt")

		// At its own size (96 x 48 px at 96 dpi: 72 x 36 pt), not washed out.
		const scaled = editor.addMedia(PNG) as number

		expect(
			await editor.execute({ type: "page.watermark", watermark: { kind: "picture", media: scaled, scale: 100, washout: false } })
		).toBe(true)

		const [plain = ""] = headerParts(await saved(editor, opened))

		expect(plain).toContain("width:72pt;height:36pt")
		expect(plain).not.toContain("gain=")
		expect(count(plain, /<v:shape /g)).toBe(1)

		// Without a picture, the one the pages show stays: here the editor's own, then the file's once reopened.
		expect(await editor.execute({ type: "page.watermark", watermark: { kind: "picture", washout: true } })).toBe(true)
		expect(currentWatermark(editor)).toEqual({ kind: "picture", washout: true })

		const kept = await saved(editor, opened)

		expect(headerParts(kept)[0]).toContain("width:468pt;height:234pt")

		const reopened = await pagedEditor(kept)

		expect(await reopened.editor.execute({ type: "page.watermark", watermark: { kind: "picture", scale: 100, washout: false } })).toBe(
			true
		)
		expect(currentWatermark(reopened.editor)).toEqual({ kind: "picture", washout: false })

		const [again = ""] = headerParts(await saved(reopened.editor, reopened))

		expect(again).toContain("width:72pt;height:36pt")
		expect(again).toMatch(/<v:imagedata r:id="rId\d+" o:title=""\/>/)

		// Kept at its size: the file's picture at 100% stays so when only its washout changes, as does the editor's own.
		const sized = await pagedEditor(await saved(reopened.editor, reopened))

		reopened.editor.dispose()

		expect(await sized.editor.execute({ type: "page.watermark", watermark: { kind: "picture", keepSize: true, washout: true } })).toBe(
			true
		)
		expect(headerParts(await saved(sized.editor, sized))[0]).toContain("width:72pt;height:36pt")
		expect(await sized.editor.execute({ type: "page.watermark", watermark: { kind: "picture", keepSize: true, washout: false } })).toBe(
			true
		)
		expect(headerParts(await saved(sized.editor, sized))[0]).toContain("width:72pt;height:36pt")
		// Without it, the picture is fitted to the margins again.
		expect(await sized.editor.execute({ type: "page.watermark", watermark: { kind: "picture", washout: false } })).toBe(true)
		expect(headerParts(await saved(sized.editor, sized))[0]).toContain("width:468pt;height:234pt")
		sized.editor.dispose()

		// No picture watermark to keep.
		expect(await editor.execute({ type: "page.watermark", watermark: null })).toBe(true)
		expect(await editor.execute({ type: "page.watermark", watermark: { kind: "picture" } })).toBe(false)
		editor.dispose()
	})

	it("keeps each section's picture at its own size, and reads a watermark only some pages show as partial", async () => {
		const margins = '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'
		const portrait = `<w:p><w:pPr><w:sectPr><w:headerReference w:type="default" r:id="rIdH"/><w:pgSz w:w="12240" w:h="15840"/>${margins}</w:sectPr></w:pPr><w:r><w:t>One</w:t></w:r></w:p>`
		const landscape = `<w:sectPr><w:headerReference w:type="default" r:id="rIdL"/><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/>${margins}</w:sectPr>`
		const opened = await pagedEditor(
			buildDocx({ body: portrait + p("Two") + landscape, headers: { rIdH: p("Head"), rIdL: p("Wide") } })
		)
		const media = opened.editor.addMedia(PNG) as number

		// Fitted to each section's margins: 6.5 by 9 inches, and 9 by 6.5.
		expect(await opened.editor.execute({ type: "page.watermark", watermark: { kind: "picture", media } })).toBe(true)

		const bytes = await saved(opened.editor, opened)
		const fitted = headerParts(bytes).join("")

		expect(fitted).toContain("width:468pt;height:234pt")
		expect(fitted).toContain("width:648pt;height:324pt")
		opened.editor.dispose()

		const reopened = await pagedEditor(bytes)

		expect(currentWatermark(reopened.editor)).toEqual({ kind: "picture", washout: true })
		expect(
			await reopened.editor.execute({ type: "page.watermark", watermark: { kind: "picture", keepSize: true, washout: false } })
		).toBe(true)

		const kept = headerParts(await saved(reopened.editor, reopened)).join("")

		expect(kept).toContain("width:468pt;height:234pt")
		expect(kept).toContain("width:648pt;height:324pt")
		reopened.editor.dispose()

		// A first page with a header of its own and no watermark: the watermark is not on every page.
		const titled = `<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/><w:headerReference w:type="first" r:id="rIdF"/><w:pgSz w:w="12240" w:h="15840"/>${margins}<w:titlePg/></w:sectPr>`
		const partial = await pagedEditor(buildDocx({ body: p("Body text") + titled, headers: { rIdH: WORD_WATERMARK, rIdF: p("First") } }))

		expect(currentWatermark(partial.editor)).toMatchObject({ kind: "text", text: "CONFIDENTIAL", partial: true })
		partial.editor.dispose()

		const whole = await pagedEditor(buildDocx({ body: p("Body text") + HEADED, headers: { rIdH: WORD_WATERMARK } }))

		expect(currentWatermark(whole.editor)).not.toHaveProperty("partial")
		whole.editor.dispose()
	})

	it("parses page.watermark from untrusted input", () => {
		expect(
			parseDocxEditorCommand({
				type: "page.watermark",
				watermark: { kind: "text", text: "ASAP", color: "ff0000", layout: "horizontal" }
			})
		).toEqual({ type: "page.watermark", watermark: { kind: "text", text: "ASAP", color: "FF0000", layout: "horizontal" } })
		expect(parseDocxEditorCommand({ type: "page.watermark", watermark: null })).toEqual({ type: "page.watermark", watermark: null })
		expect(parseDocxEditorCommand({ type: "page.watermark", watermark: { kind: "picture", media: 3, scale: 150 } })).toEqual({
			type: "page.watermark",
			watermark: { kind: "picture", media: 3, scale: 150 }
		})
		expect(parseDocxEditorCommand({ type: "page.watermark", watermark: { kind: "text", text: "A", font: "x<y" } })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "page.watermark", watermark: { kind: "text", text: "x".repeat(256) } })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "page.watermark", watermark: { kind: "picture", media: 0 } })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "page.watermark", watermark: { kind: "picture", keepSize: true } })).toEqual({
			type: "page.watermark",
			watermark: { kind: "picture", keepSize: true }
		})
		expect(parseDocxEditorCommand({ type: "page.watermark", watermark: { kind: "picture", keepSize: 1 } })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "page.watermark", watermark: { kind: "picture", washout: false } })).toEqual({
			type: "page.watermark",
			watermark: { kind: "picture", washout: false }
		})
		// What text XML cannot hold, and line or paragraph separators, are refused in the text and the font.
		for (const bad of ["A\uFFFE", "A\uFFFF", "A\uD800", "A\uDC00B", "A\u2028B", "A\u2029B", "A\u0085B"]) {
			expect(parseDocxEditorCommand({ type: "page.watermark", watermark: { kind: "text", text: bad } })).toBeUndefined()
			expect(parseDocxEditorCommand({ type: "page.watermark", watermark: { kind: "text", text: "A", font: bad } })).toBeUndefined()
		}
		expect(parseDocxEditorCommand({ type: "page.watermark", watermark: { kind: "text", text: "A\u{1F600}" } })).toBeDefined()
	})
})
