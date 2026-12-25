import { readdirSync } from "node:fs"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it, vi } from "vitest"
import { RevisionView, type DocumentLayout, type PageDisplayList } from "@filen/office/core/docx"
import { bytesSource } from "@filen/office/core/opc"
import { EditAnnotations, RESIDENT_MARGIN, type PagedEditor } from "@filen/office/core/docx/paged"
import { writerProof } from "@filen/office/core/docx/write"
import { DocxEngine, type DocxPageData } from "@filen/office/dom/docx"
import { inThreadEditingHost } from "@filen/office/dom/docx/editing"
import type { DocxEngineEditing } from "../dom/docx/engine"
import { DocumentEdits } from "../core/docx/paged/index"
import { RunStyles } from "../core/docx/layout/styles"
import { TableLayout } from "../core/docx/layout/table"
import { docxReferenceTargets } from "../core/docx/paged/uiQueries"
import { buildDocx, p } from "./docxSynthetic"
import { engineServices } from "./engineFixtures"
import { LAYOUT_DATE, layOut, readBytes } from "./layoutFixtures"
import { editedLayout, pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

// Pages away from the view are evicted (a stand-in keeps their place, number, size and sources) and laid out again
// from the layout's snapshots when shown or read: the same page, whatever was laid out since.

function fixture(name: string): Uint8Array {
	return readBytes(new URL(`./fixtures/${name}`, import.meta.url).pathname)
}

// Every word-processing fixture that opens without a password.
const FIXTURES = [
	...readdirSync(new URL("./fixtures/", import.meta.url)).filter(name => name.endsWith(".docx")),
	...readdirSync(new URL("./fixtures/docx-corpus/", import.meta.url))
		.filter(name => /\.(docx|docm|dotx|dotm)$/.test(name) && !name.includes("password"))
		.map(name => `docx-corpus/${name}`)
]

// Everything a page shows, as plain values.
function shown(page: PageDisplayList): unknown {
	const text = page.text

	return {
		index: page.index,
		number: page.number,
		numberText: page.numberText,
		section: page.section,
		size: [page.width, page.height],
		body: [page.bodyFirst, page.bodyLast],
		footnotes: [...page.footnotes],
		arrays: [
			text.lineFloats,
			text.lineInts,
			text.fragmentFloats,
			text.fragmentInts,
			text.decorationFloats,
			text.decorationInts,
			page.graphicFloats,
			page.graphicInts,
			page.objectFloats,
			page.objectInts,
			page.sourceInts,
			page.sourceParts,
			page.sourceOwners,
			page.sourceMarks,
			page.sourceMapPool,
			page.sourceMapRanges,
			page.clipFloats,
			page.clipInts,
			page.turnFloats,
			page.turnInts
		].map(array => Array.from(array)),
		texts: [...page.sourceTexts]
	}
}

// Every page evicted, then each laid out again apart (in an order no run would take) and kept again.
function expectRelaidAlike(layout: DocumentLayout): void {
	const before = layout.pages.map(shown)
	const count = layout.pages.length

	expect(count).toBeGreaterThan(0)

	for (let index = 0; index < count; index++) expect(layout.evict(index)?.resident).toBe(false)

	for (let index = count - 1; index >= 0; index -= 2) expect(shown(layout.peek(index) as PageDisplayList)).toEqual(before[index])

	expect(layout.restore(0, count - 1)).toEqual(Array.from({ length: count }, (_, index) => index))
	expect(layout.pages.map(shown)).toEqual(before)
}

const LONG_TABLE = buildDocx({
	body:
		p("before the table") +
		'<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="2500"/><w:gridCol w:w="2500"/></w:tblGrid>' +
		Array.from({ length: 400 }, (_, row) => `<w:tr><w:tc>${p(`row ${row} a`)}</w:tc><w:tc>${p(`row ${row} b`)}</w:tc></w:tr>`).join(
			""
		) +
		"</w:tbl>" +
		p("after the table")
})

// Comments and tracked insertions throughout many pages.
const REVIEWED = buildDocx({
	body: Array.from({ length: 2400 }, (_, k) =>
		k % 60 === 0
			? `<w:p><w:commentRangeStart w:id="${k}"/><w:r><w:t>Commented ${k}</w:t></w:r><w:commentRangeEnd w:id="${k}"/><w:r><w:commentReference w:id="${k}"/></w:r>` +
				`<w:ins w:id="${k + 1}" w:author="Bo" w:date="2024-01-02T03:04:05Z"><w:r><w:t xml:space="preserve"> inserted ${k}</w:t></w:r></w:ins></w:p>`
			: p(`Paragraph ${k} with words enough to fill a line or two of the page`)
	).join(""),
	comments: Array.from(
		{ length: 40 },
		(_, k) =>
			`<w:comment w:id="${k * 60}" w:author="Bo" w:date="2020-01-01T00:00:00Z"><w:p><w:r><w:t>Note ${k}</w:t></w:r></w:p></w:comment>`
	).join("")
})

// A footnote referred to on the first page, then text running onto many pages.
const NOTED = buildDocx({
	body:
		'<w:p><w:r><w:t>Noted</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>' +
		Array.from({ length: 2000 }, (_, k) => p(`Paragraph ${k} with words enough to fill a line or two of the page`)).join(""),
	footnotes:
		'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
		'<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
		'<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> the note</w:t></w:r></w:p></w:footnote>'
})

// Page count fields in the footer (Page X of Y) over text running onto many pages.
const PARAGRAPHS = 2000
const COUNTED = buildDocx({
	body:
		Array.from({ length: PARAGRAPHS }, (_, k) => p(`Paragraph ${k} with words enough to fill a line or two of the page`)).join("") +
		'<w:sectPr><w:footerReference w:type="default" r:id="rIdF1"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>',
	footers: {
		rIdF1:
			'<w:p><w:r><w:t xml:space="preserve">Page </w:t></w:r><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple>' +
			'<w:r><w:t xml:space="preserve"> of </w:t></w:r><w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p>'
	}
})

describe("evicted pages", () => {
	for (const name of FIXTURES)
		it(`are laid out again as they were: ${name}`, async () => {
			expectRelaidAlike(await layOut(fixture(name), { date: LAYOUT_DATE, recordMaps: true }))
		})

	it("are laid out again as they were with page counts that settled after the first layout", async () => {
		expectRelaidAlike(await layOut(COUNTED, { date: LAYOUT_DATE, estimatedPages: 1 }))
	})

	it("are laid out again as they were while a font an edit needs elsewhere loads", async () => {
		for (const source of [NOTED, LONG_TABLE]) {
			const layout = await layOut(source, { date: LAYOUT_DATE })
			let asked = 0
			const missing = vi.spyOn(RunStyles.prototype, "hasMissing", "get").mockImplementation(() => {
				if (++asked > 100_000) throw new Error("Waits for a font that cannot load meanwhile")

				return true
			})

			try {
				expectRelaidAlike(layout)
			} finally {
				missing.mockRestore()
			}
		}
	})

	it("inside a long table restart in the table, laying out about one page of rows", async () => {
		const layout = await layOut(LONG_TABLE, { date: LAYOUT_DATE })
		const middle = layout.pages.length >> 1
		const before = shown(layout.pages[middle] as PageDisplayList)
		const rows = vi.spyOn(TableLayout.prototype as unknown as { layoutRow: (...args: unknown[]) => unknown }, "layoutRow")

		expect(layout.pages.length).toBeGreaterThan(6)

		for (let index = 0; index < layout.pages.length; index++) layout.evict(index)

		rows.mockClear()
		expect(shown(layout.peek(middle) as PageDisplayList)).toEqual(before)
		// One page holds some 40 rows: the rows before it are not laid out again.
		expect(rows.mock.calls.length).toBeLessThan(80)
		rows.mockRestore()
	})

	it("keep their content token through eviction and restoring, and hold their sources alone", async () => {
		const layout = await layOut(COUNTED, { date: LAYOUT_DATE })
		const page = layout.pages[3] as PageDisplayList
		const full = layout.byteLength
		const stub = layout.evict(3) as PageDisplayList

		expect(stub.content).toBe(page.content)
		expect(stub.text.lineCount).toBe(0)
		expect(stub.sourceTexts).toEqual([])
		expect(stub.sourceInts).toBe(page.sourceInts)
		expect(stub.moved(4, 5, "5").content).toBe(page.content)
		expect(layout.byteLength).toBeLessThan(full)
		expect(layout.evict(3)).toBeUndefined()

		layout.restore(3, 3)

		expect(layout.pages[3]?.resident).toBe(true)
		expect(layout.pages[3]?.content).toBe(page.content)
	})

	it("show what a fresh layout of the saved document shows after edits that move and renumber them", async () => {
		const edited = await editedLayout(COUNTED)
		const layout = edited.layout

		// Evicted before the edits: kept pages move as stand-ins, stale ones are brought up to date without their body.
		for (let index = 0; index < layout.pages.length; index++) layout.evict(index)

		await edited.edit(session => session.dispatch(session.state.tr.insertText("Inserted words. ".repeat(60), 3)))
		expect(pageDigest(layout)).toEqual(await savedDigest(await edited.save()))

		for (let index = 0; index < layout.pages.length; index++) layout.evict(index)

		await edited.edit(session => session.dispatch(session.state.tr.delete(3, 3 + "Inserted words. ".length * 50)))
		expect(pageDigest(layout)).toEqual(await savedDigest(await edited.save()))
	})

	it("take a new content token when their header or footer is laid out with other page values", async () => {
		const edited = await editedLayout(COUNTED)
		const layout = edited.layout
		const count = layout.pages.length

		for (let index = 0; index < count; index++) layout.evict(index)

		const before = new Set(layout.pages.map(page => page.content))

		// A page added at the end: every page's "of N" changes, the earlier pages' bodies do not.
		await edited.edit(session =>
			session.dispatch(session.state.tr.insertText("Inserted words. ".repeat(400), session.state.doc.content.size - 1))
		)

		expect(layout.pages.length).toBeGreaterThan(count)
		expect(layout.pages.filter(page => before.has(page.content))).toEqual([])
		expect(pageDigest(layout)).toEqual(await savedDigest(await edited.save()))
	})
})

// Pages of the layout an editor holds laid out (what they show kept), and those outside [first, last].
function residents(editor: PagedEditor, first: number, last: number): { held: number; outside: number[] } {
	let held = 0
	const outside: number[] = []

	editor.layout.pages.forEach((page, index) => {
		if (!page.resident) return

		held++

		if (index < first || index > last) outside.push(index)
	})

	return { held, outside }
}

describe("a paged editor's resident pages", () => {
	it("are those in view and RESIDENT_MARGIN either side; others are laid out again on demand, as they were", async () => {
		const { editor } = await pagedEditor(COUNTED)

		await settleAll(editor)

		const layout = editor.layout
		const count = layout.pages.length
		const before = layout.pages.map(shown)
		const bytes = layout.pages.map(page => page.byteLength)

		expect(count).toBeGreaterThan(4 * RESIDENT_MARGIN)

		editor.setVisible(20, 21)
		await Promise.resolve()

		expect(residents(editor, 20 - RESIDENT_MARGIN, 21 + RESIDENT_MARGIN)).toEqual({ held: 2 + 2 * RESIDENT_MARGIN, outside: [] })
		// The pages held: those in view and around them whole, of the others their sources alone.
		expect(layout.byteLength).toBe(
			layout.pages.reduce(
				(sum, page, index) =>
					sum +
					(index >= 20 - RESIDENT_MARGIN && index <= 21 + RESIDENT_MARGIN ? (bytes[index] ?? 0) : page.sourceInts.byteLength),
				0
			)
		)
		// Shown as stand-ins: number and size known, nothing laid out.
		expect(editor.pageInfo(0)?.resident).toBe(false)
		expect(editor.pageInfo(0)?.number).toBe(1)

		// Read away from the view: laid out again as it was, at most RESIDENT_MARGIN of them held besides the view.
		for (let index = 0; index < 2 * RESIDENT_MARGIN; index++)
			expect(shown(editor.page(index) as PageDisplayList)).toEqual(before[index])

		expect(residents(editor, 20 - RESIDENT_MARGIN, 21 + RESIDENT_MARGIN).outside.length).toBeLessThanOrEqual(RESIDENT_MARGIN)

		// Peeked pages stay evicted.
		const peeked = editor.peekPages(count - 3, count - 1)

		expect(peeked.map(page => shown(page as PageDisplayList))).toEqual(before.slice(count - 3))
		expect(editor.pageInfo(count - 1)?.resident).toBe(false)

		// Scrolled to the end: the pages there laid out again, those left behind evicted.
		editor.setVisible(count - 2, count - 1)
		await Promise.resolve()

		expect(residents(editor, count - 2 - RESIDENT_MARGIN, count - 1)).toEqual({ held: 2 + RESIDENT_MARGIN, outside: [] })

		for (let index = count - 2 - RESIDENT_MARGIN; index < count; index++)
			expect(shown(layout.pages[index] as PageDisplayList)).toEqual(before[index])
	})

	it("stay bounded while an edit lays the document out again, and show the edit when laid out again", async () => {
		const { editor, pkg, context } = await pagedEditor(COUNTED)

		await settleAll(editor)
		editor.setVisible(0, 1)
		await Promise.resolve()

		const session = editor.body.session

		session.dispatch(session.state.tr.insertText("Typed at the start. ".repeat(40), 3))
		await editor.whenSettled()
		await Promise.resolve()

		expect(residents(editor, 0, 1 + RESIDENT_MARGIN).outside).toEqual([])

		const { saveDocx } = await import("@filen/office/core/docx/write")
		const saved = await saveDocx({ pkg, context, sessions: editor.sessions })

		await settleAll(editor)
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(saved.bytes as Uint8Array))
	})
})

describe("a paged editor's evicted pages", () => {
	it("keep their annotation boxes by content, not holding the page, and reuse them once laid out again", async () => {
		const { editor } = await pagedEditor(REVIEWED)

		editor.setView(RevisionView.Markup)
		await settleAll(editor)

		const count = editor.pageCount
		const annotations = new EditAnnotations(editor)

		expect(count).toBeGreaterThan(4 * RESIDENT_MARGIN)
		editor.setVisible(0, 0)
		await Promise.resolve()

		const first = editor.page(0) as PageDisplayList
		const read = annotations.read([0])

		expect(read.comments.some(comment => comment.rectCount > 0)).toBe(true)
		expect(read.revisions.length).toBeGreaterThan(0)

		editor.setVisible(count - 1, count - 1)
		await Promise.resolve()
		expect(editor.pageInfo(0)?.resident).toBe(false)

		editor.setVisible(0, 0)
		await Promise.resolve()

		const boxes = vi.spyOn(EditAnnotations.prototype as unknown as { pageBoxes: (...args: unknown[]) => unknown }, "pageBoxes")
		const again = annotations.read([0])

		// Laid out again: another page, the same content, its boxes kept.
		expect(editor.page(0)).not.toBe(first)
		expect(editor.page(0)?.content).toBe(first.content)
		expect(boxes).not.toHaveBeenCalled()
		expect(again).toEqual(read)
		boxes.mockRestore()
		annotations.dispose()
	})

	it("are not laid out again by line motion out of a story they do not show", async () => {
		const { editor } = await pagedEditor(NOTED)

		await settleAll(editor)

		const story = editor.edits.model.stories.find(entry => entry?.kind === "footnote" && entry.id === "1")

		if (story === undefined) throw new Error("no note")

		editor.setVisible(0, 0)
		await Promise.resolve()
		expect(editor.pageCount).toBeGreaterThan(4 * RESIDENT_MARGIN)
		expect(editor.enterStory(story.index, 0)).toBe(true)

		const geometry = editor.geometry
		const end = editor.session.state.doc.content.size - 1
		const caret = geometry.locate(end)
		const peeks = vi.spyOn(editor.layout, "peekRange")

		// Down from the note's last line: no later page shows the note.
		expect(geometry.verticalMove(end, 1, caret?.x ?? 0, 1)).toBeUndefined()
		expect(peeks).not.toHaveBeenCalled()
		peeks.mockRestore()
		editor.dispose()
	})
})

// An editor's engine (formatting marks recorded), over no edits.
const EDITING: DocxEngineEditing = {
	prepare(model) {
		const edits = new DocumentEdits(model)

		return { model: edits.model, edits }
	},
	opened: () => undefined
}

function data(page: DocxPageData): unknown {
	return [
		page.lineFloats,
		page.lineInts,
		page.fragmentFloats,
		page.fragmentInts,
		page.graphicFloats,
		page.graphicInts,
		page.sourceInts
	].map(array => Array.from(array))
}

for (const rendererRealm of [true, false]) {
	const mode = rendererRealm ? "in the renderer's realm" : "in a worker"

	describe(`an editing engine ${mode}`, () => {
		it("sends a stand-in for an evicted page, nothing transferred, and the page again once laid out again", async () => {
			const received: DocxPageData[] = []
			const transferred: ArrayBuffer[] = []
			const engine: DocxEngine = new DocxEngine(
				bytesSource(COUNTED),
				engineServices({ replayFonts: !rendererRealm, rendererRealm }),
				(event, transfer) => {
					if (event.type !== "pages") return

					for (const page of event.pages) received[page.index] = page

					transferred.push(...transfer)
				},
				{},
				EDITING
			)

			await engine.run()

			const layout = engine.pdfSource()?.layout

			if (layout === undefined) throw new Error("no layout")

			const first = received.map(data)
			const indices = [2, 3, 4]

			for (const index of indices) layout.evict(index)

			transferred.length = 0
			engine.shipPages(indices)

			for (const index of indices) {
				expect(received[index]?.resident).toBe(false)
				expect(received[index]?.lineCount).toBe(0)
				expect(received[index]?.height).toBe(layout.pages[index]?.height)
			}

			expect(transferred).toEqual([])

			layout.restore(2, 4)
			engine.shipPages(indices)

			for (const index of indices) {
				const page = received[index] as DocxPageData

				expect(page.resident).toBeUndefined()
				expect(data(page)).toEqual(first[index])
				// The layout's own arrays in this realm, copies sent to another.
				expect(page.lineInts === layout.pages[index]?.text.lineInts).toBe(rendererRealm)
			}

			expect(transferred.length > 0).toBe(!rendererRealm)
			// Find still reads every page, evicted ones laid out again for it.
			for (let index = 0; index < layout.pages.length; index++) layout.evict(index)

			const found = await engine.find(`Paragraph ${PARAGRAPHS - 1} `)

			expect(found.length).toBeGreaterThan(0)
			engine.close()
		})
	})

	describe(`an in-thread editing host ${mode}`, () => {
		it("keeps the renderer's pages away from the view as stand-ins, and sends them again as the view reaches them", async () => {
			const received: DocxPageData[] = []
			const editing = inThreadEditingHost(() => engineServices({ replayFonts: !rendererRealm, rendererRealm }), {
				proof: writerProof
			})
			const session = editing.host(bytesSource(COUNTED), event => {
				if (event.type === "pages") for (const page of event.pages) received[page.index] = page
			})
			const editor = await editing.editor

			await editor.whenSettled()
			await Promise.resolve()

			const count = editor.pageCount
			const held = (): number => received.filter(page => page.resident !== false).length

			expect(count).toBeGreaterThan(4 * RESIDENT_MARGIN)

			editor.setVisible(0, 1)
			await Promise.resolve()

			expect(held()).toBe(2 + RESIDENT_MARGIN)
			expect(received.length).toBe(count)
			expect(received[count - 1]?.resident).toBe(false)

			editor.setVisible(count - 1, count - 1)
			await Promise.resolve()

			expect(held()).toBe(1 + RESIDENT_MARGIN)
			expect(received[0]?.resident).toBe(false)
			expect(received[count - 1]?.resident).toBeUndefined()
			expect(received[count - 1]?.lineCount).toBe(editor.page(count - 1)?.text.lineCount)
			session.close()
		})
	})
}

// One heading (outline level 1, numbered) a page.
const HEADED = buildDocx({
	body: Array.from(
		{ length: 120 },
		(_, k) =>
			`<w:p><w:pPr>${k === 0 ? "" : "<w:pageBreakBefore/>"}<w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>Heading ${k}</w:t></w:r></w:p>` +
			p(`Text under heading ${k}`)
	).join("")
})

describe("lookups by position over evicted pages", () => {
	it("tell a paragraph's page from the pages' sources, and read many markers a run of pages at a time", async () => {
		const { editor } = await pagedEditor(HEADED)

		await settleAll(editor)

		const session = editor.body.session
		const headings: number[] = []

		session.state.doc.forEach((node, offset) => {
			if (node.textContent.startsWith("Heading")) headings.push(offset)
		})

		const located = headings.map(pos => editor.body.geometry.locate(pos + 1, 1)?.page)
		const targets = docxReferenceTargets(editor)

		expect(editor.pageCount).toBeGreaterThan(100)
		expect(new Set(located).size).toBe(headings.length)

		editor.setVisible(0, 0)
		await Promise.resolve()

		const restore = vi.spyOn(editor.layout, "restore")
		const peek = vi.spyOn(editor.layout, "peekRange")

		// Each heading alone on its page: told without laying a page out.
		expect(headings.map(pos => editor.body.geometry.pageOf(pos + 1))).toEqual(located)
		expect(restore).not.toHaveBeenCalled()
		expect(peek).not.toHaveBeenCalled()

		// The dialog's markers read the evicted pages a run at a time, keeping none.
		expect(docxReferenceTargets(editor)).toEqual(targets)
		expect(restore).not.toHaveBeenCalled()
		expect(peek.mock.calls.length).toBeLessThanOrEqual(Math.ceil(editor.pageCount / 16) + 1)
		expect(residents(editor, 0, RESIDENT_MARGIN).outside).toEqual([])
	})

	it("read the notes' marks a run of pages at a time", async () => {
		const COUNT = 60
		const { editor } = await pagedEditor(
			buildDocx({
				body: Array.from(
					{ length: COUNT },
					(_, k) =>
						`<w:p><w:pPr>${k === 0 ? "" : "<w:pageBreakBefore/>"}</w:pPr><w:r><w:t>Text</w:t></w:r><w:r><w:endnoteReference w:id="${String(k + 1)}"/></w:r></w:p>`
				).join(""),
				endnotes: Array.from({ length: COUNT }, (_, k) => `<w:endnote w:id="${String(k + 1)}">${p("Note")}</w:endnote>`).join(""),
				settings: '<w:endnotePr><w:numFmt w:val="upperLetter"/></w:endnotePr>'
			})
		)

		await settleAll(editor)
		editor.setVisible(0, 0)
		await Promise.resolve()

		const restore = vi.spyOn(editor.layout, "restore")
		const peek = vi.spyOn(editor.layout, "peekRange")
		const labels = docxReferenceTargets(editor).notes.map(note => note.label)

		expect(labels).toHaveLength(COUNT)
		expect([labels[0], labels[25], labels[26]]).toEqual(["A", "Z", "AA"])
		expect(restore).not.toHaveBeenCalled()
		expect(peek.mock.calls.length).toBeGreaterThan(0)
		expect(peek.mock.calls.length).toBeLessThanOrEqual(Math.ceil(editor.pageCount / 16) + 1)
		expect(residents(editor, 0, RESIDENT_MARGIN).outside).toEqual([])
	})

	it("find a position late in a paragraph of many pages without laying out the pages before it", async () => {
		const LINES = 1500
		const { editor } = await pagedEditor(
			buildDocx({
				body: `<w:p><w:r>${Array.from({ length: LINES }, (_, k) => `<w:t xml:space="preserve">Line ${k} of the text</w:t><w:br/>`).join("")}</w:r></w:p>${p("After")}`
			})
		)

		await settleAll(editor)

		const layout = editor.layout
		const count = editor.pageCount
		const geometry = editor.geometry
		const size = editor.state.doc.child(0).nodeSize
		// Every page laid out: a walk over all of them.
		const boxes = new Map<number, unknown>()
		const positions = [1, 2, size - 1, size]

		for (let page = 0; page < count; page++) {
			const list = editor.page(page) as PageDisplayList
			const start = geometry.atLine(list, 0, 0)?.pos ?? 0

			positions.push(start - 1, start, start + 5)
		}

		for (const pos of positions) for (const affinity of [1, -1] as const) boxes.set(pos * affinity, geometry.locate(pos, affinity))

		expect(count).toBeGreaterThan(3 * RESIDENT_MARGIN)
		editor.setVisible(count - 2, count - 1)
		await Promise.resolve()

		const session = editor.body.session

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, size - 200)))
		editor.setVisible(count - 2, count - 1)
		await Promise.resolve()

		const restore = vi.spyOn(layout, "restore")

		expect(editor.caret()?.page).toBe(count - 1)
		editor.snapshot()
		editor.ends()
		editor.moveVertical(-1, false)
		editor.caret()
		expect(restore).not.toHaveBeenCalled()

		// Away from the pages laid out: the same boxes, with the page or two that show the position laid out alone.
		for (const pos of positions)
			for (const affinity of [1, -1] as const) {
				restore.mockClear()
				expect(geometry.locate(pos, affinity)).toEqual(boxes.get(pos * affinity))
				expect(restore.mock.calls.length).toBeLessThanOrEqual(2)
			}

		restore.mockRestore()
	})

	it("find a repeated header row on its first page", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					'<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="5000"/></w:tblGrid>' +
					Array.from(
						{ length: 1200 },
						(_, row) => `<w:tr>${row === 0 ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}<w:tc>${p(`row ${row}`)}</w:tc></w:tr>`
					).join("") +
					"</w:tbl>"
			})
		)

		await settleAll(editor)

		const box = editor.geometry.locate(5)

		expect(editor.pageCount).toBeGreaterThan(2 * RESIDENT_MARGIN)
		editor.setVisible(editor.pageCount - 1, editor.pageCount - 1)
		await Promise.resolve()
		expect(editor.geometry.locate(5)).toEqual(box)
		expect(box?.page).toBe(0)
	})
})
