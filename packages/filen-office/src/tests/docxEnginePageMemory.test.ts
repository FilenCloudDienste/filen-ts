import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import type { DocumentLayout } from "@filen/office/core/docx"
import { bytesSource } from "@filen/office/core/opc"
import { DocxEngine, findMatches, type DocxEngineOptions, type DocxPageData, type FindablePage } from "@filen/office/dom/docx"
import { DocumentEdits } from "../core/docx/paged/index"
import type { DocxEngineEditing } from "../dom/docx/engine"
import { buildDocx, p } from "./docxSynthetic"
import { engineServices } from "./engineFixtures"

// One copy of every page: an engine in the renderer's realm hands over the layout's own arrays, a worker's
// copies them for transfer, and a viewer drops its layout once the document is laid out, find still reading every page.

type LaidPage = DocumentLayout["pages"][number]

function fixture(name: string): Uint8Array {
	return new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)))
}

const BORDER =
	'<w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/>'

// Underlined text (decorations), a bordered table (graphics, formatting marks for an editor) and a cell whose text
// runs bottom to top (turns).
const SYNTHETIC = buildDocx({
	body:
		'<w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>underlined</w:t></w:r></w:p>' +
		`<w:tbl><w:tblPr><w:tblBorders>${BORDER}</w:tblBorders></w:tblPr><w:tblGrid><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/></w:tblGrid>` +
		`<w:tr><w:tc><w:tcPr><w:textDirection w:val="btLr"/></w:tcPr>${p("turned label")}</w:tc><w:tc>${p("upright")}</w:tc></w:tr></w:tbl>` +
		p("after")
})

// A text box's paragraphs (sources owned by an object).
const TEXT_BOX = fixture("06-textbox-shape.docx")
const NOTES = fixture("03-header-footer-footnotes.docx")

// The arrays a page's data takes from its display list.
const SHARED: readonly (readonly [keyof DocxPageData, (page: LaidPage) => ArrayBufferView])[] = [
	["lineFloats", page => page.text.lineFloats],
	["lineInts", page => page.text.lineInts],
	["fragmentFloats", page => page.text.fragmentFloats],
	["fragmentInts", page => page.text.fragmentInts],
	["decorationFloats", page => page.text.decorationFloats],
	["decorationInts", page => page.text.decorationInts],
	["graphicFloats", page => page.graphicFloats],
	["graphicInts", page => page.graphicInts],
	["sourceInts", page => page.sourceInts],
	["sourceOwners", page => page.sourceOwners],
	["sourceMarks", page => page.sourceMarks],
	["turnFloats", page => page.turnFloats],
	["turnInts", page => page.turnInts]
]

// An editor's engine (formatting marks recorded), over no edits.
const EDITING: DocxEngineEditing = {
	prepare(model) {
		const edits = new DocumentEdits(model)

		return { model: edits.model, edits }
	},
	opened: () => undefined
}

interface Shipped {
	readonly data: DocxPageData
	// The display list the page was made from, as the layout held it when the page was shipped.
	readonly laid: LaidPage
}

interface Opened {
	readonly engine: DocxEngine
	readonly pages: DocxPageData[]
	readonly shipped: Shipped[]
	readonly transferred: ArrayBuffer[]
}

async function opened(
	bytes: Uint8Array,
	rendererRealm: boolean,
	options: DocxEngineOptions = {},
	editing?: DocxEngineEditing
): Promise<Opened> {
	const pages: DocxPageData[] = []
	const shipped: Shipped[] = []
	const transferred: ArrayBuffer[] = []
	const engine: DocxEngine = new DocxEngine(
		bytesSource(bytes),
		engineServices({ replayFonts: !rendererRealm, rendererRealm }),
		(event, transfer) => {
			if (event.type !== "pages") return

			// The layout as a PDF export reads it: the one the pages come from.
			const layout = engine.pdfSource()?.layout

			for (const page of event.pages) {
				const laid = layout?.pages[page.index]

				if (laid === undefined) throw new Error(`Page ${page.index} shipped without its display list`)

				pages[page.index] = page
				shipped.push({ data: page, laid })
			}

			transferred.push(...transfer)
		},
		options,
		editing
	)

	await engine.run()

	return { engine, pages, shipped, transferred }
}

// Every way a page is opened here, so that each array a page can carry is shipped at least once.
async function openedAll(rendererRealm: boolean, retain: boolean): Promise<Opened[]> {
	const options: DocxEngineOptions = retain ? { retain: true } : {}

	return [
		await opened(SYNTHETIC, rendererRealm, options),
		await opened(TEXT_BOX, rendererRealm, options),
		await opened(NOTES, rendererRealm, options),
		// Formatting marks are recorded for an editor only.
		await opened(SYNTHETIC, rendererRealm, {}, EDITING)
	]
}

function present(data: DocxPageData, key: keyof DocxPageData): ArrayBufferView | undefined {
	const value: unknown = data[key]

	return ArrayBuffer.isView(value) ? value : undefined
}

function expectEveryArrayShipped(seen: ReadonlySet<keyof DocxPageData>): void {
	expect([...seen].sort()).toEqual(SHARED.map(([key]) => key).sort())
}

describe("DocxEngine page memory", () => {
	it("an engine in the renderer's realm ships the layout's own arrays and transfers none of them", async () => {
		const seen = new Set<keyof DocxPageData>()

		for (const { engine, shipped, transferred } of await openedAll(true, true)) {
			expect(shipped.length).toBeGreaterThan(0)

			for (const { data, laid } of shipped) {
				for (const [key, of] of SHARED) {
					const array = present(data, key)

					if (array === undefined) continue

					expect(array, key).toBe(of(laid))

					if (array.byteLength > 0) seen.add(key)
				}
			}

			expect(transferred).toEqual([])

			engine.close()
		}

		expectEveryArrayShipped(seen)
	})

	for (const retain of [true, false]) {
		it(`a worker's ${retain ? "retained" : "viewing"} engine ships copies and transfers them, the layout's arrays left whole`, async () => {
			const seen = new Set<keyof DocxPageData>()

			for (const { engine, shipped, transferred } of await openedAll(false, retain)) {
				expect(shipped.length).toBeGreaterThan(0)

				for (const { data, laid } of shipped) {
					for (const [key, of] of SHARED) {
						const array = present(data, key)

						if (array === undefined) continue

						const own = of(laid)

						expect(array, key).not.toBe(own)
						expect(array.buffer, key).not.toBe(own.buffer)
						expect(new Uint8Array(array.buffer, array.byteOffset, array.byteLength), key).toEqual(
							new Uint8Array(own.buffer, own.byteOffset, own.byteLength)
						)
						expect(transferred, key).not.toContain(own.buffer)

						if (array.byteLength === 0) continue

						expect(transferred, key).toContain(array.buffer)
						seen.add(key)
					}
				}

				engine.close()
			}

			expectEveryArrayShipped(seen)
		})
	}

	// What find reads of a page, from the data the renderer was sent.
	function findableData(page: DocxPageData): FindablePage {
		return {
			index: page.index,
			sourceCount: page.sourceCount,
			sourceTexts: page.sourceTexts,
			lineCount: page.lineCount,
			lineInts: page.lineInts
		}
	}

	for (const rendererRealm of [true, false]) {
		it(`a ${rendererRealm ? "renderer's realm" : "worker's"} viewer drops its layout once laid out and still finds in every page`, async () => {
			const { engine, pages, transferred } = await opened(NOTES, rendererRealm)

			expect(pages.length).toBeGreaterThan(0)
			// Released: no layout is left to export from.
			expect(engine.pdfSource()).toBeUndefined()

			if (rendererRealm) expect(transferred).toEqual([])

			const expected = findMatches(pages.map(findableData), "footnote")

			expect(expected.length).toBeGreaterThan(0)
			expect(Array.from(await engine.find("footnote"))).toEqual(Array.from(expected))

			engine.close()
			expect((await engine.find("footnote")).length).toBe(0)
		})
	}
})
