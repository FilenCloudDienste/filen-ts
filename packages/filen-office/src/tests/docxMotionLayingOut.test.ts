import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { layoutDocument, openDocxPackage } from "@filen/office/core/docx"
import { DocxEditorSession, openDocxEditContext } from "@filen/office/core/docx/edit"
import { DocumentEdits, PagedEditor, selectAll } from "@filen/office/core/docx/paged"
import { HitTester } from "@filen/office/core/text"
import { buildDocx, p } from "./docxSynthetic"
import { HmtxMeasurer, LAYOUT_DATE, loadDocx } from "./layoutFixtures"
import { pagedEditor, settleAll } from "./pagedFixtures"

// Up and Down in an editor opened while the first layout is still under way: the caret, or the page it goes to,
// may not be laid out yet, which is not the document's first or last line.

const LINE = '<w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr>'
const FIRST_HEADER_SECTION =
	'<w:sectPr><w:headerReference w:type="first" r:id="rId20"/><w:pgSz w:w="12240" w:h="15840"/><w:titlePg/></w:sectPr>'

// One-line paragraphs over several pages.
function lines(count: number): string {
	return Array.from({ length: count }, (_, k) => `<w:p>${LINE}<w:r><w:t>Line ${String(k)}</w:t></w:r></w:p>`).join("")
}

// An editor over `bytes` with `pages` pages laid out; the run waits there until settleAll() takes it on.
async function openedLayingOut(bytes: Uint8Array, pages: number, maxPages?: number): Promise<PagedEditor> {
	const loaded = await loadDocx(bytes)
	const opened = await openDocxPackage(bytesSource(bytes))

	if (!opened.ok) throw new Error(opened.message)

	const context = await openDocxEditContext(opened.package, loaded.model, { store: loaded.store, resolver: loaded.resolver })
	const edits = new DocumentEdits(loaded.model)

	edits.define({ context, styles: undefined, numbering: undefined })

	let next: (() => void) | undefined
	const layout = layoutDocument(edits.model, loaded.resolver, loaded.fonts, new HmtxMeasurer(), {
		store: loaded.store,
		sliceMs: 0,
		yield: () =>
			new Promise(resolve => {
				next = resolve
			}),
		recordMaps: true,
		date: LAYOUT_DATE,
		edits,
		...(maxPages === undefined ? {} : { maxPages })
	})
	const editor = new PagedEditor({
		session: new DocxEditorSession(context),
		edits,
		layout,
		tester: new HitTester(layout.styles),
		options: { budgetMs: Infinity }
	})

	for (let turn = 0; editor.pageCount < pages; turn++) {
		if (turn > 10_000) throw new Error("no pages")

		next?.()
		await new Promise(resolve => setImmediate(resolve))
	}

	expect(layout.final).toBe(false)

	return editor
}

function ends(editor: PagedEditor): { anchor: number; head: number } {
	const { anchor, head } = editor.state.selection

	return { anchor, head }
}

function line(editor: PagedEditor): string {
	return editor.state.selection.$head.parent.textContent
}

// The caret in the last line laid out so far.
function toLastLaid(editor: PagedEditor): void {
	const page = editor.pageCount - 1
	const hit = editor.hitTest(page, 200, (editor.page(page)?.height ?? 0) - 1)

	if (hit === undefined) throw new Error("no line")

	editor.select(hit)
}

describe("vertical motion while the first layout is under way", () => {
	it.each([false, true])("keeps a caret no page shows yet where it is (extending: %s)", async extend => {
		const editor = await openedLayingOut(buildDocx({ body: lines(300) }), 2)

		editor.moveDocumentBoundary(1, false)
		expect(editor.caret()).toBeUndefined()

		const before = ends(editor)

		expect(editor.moveVertical(-1, extend)).toBe(false)
		expect(ends(editor)).toEqual(before)

		await settleAll(editor)
		expect(editor.moveVertical(-1, extend)).toBe(true)
		expect(line(editor)).toBe("Line 298")
		expect(editor.state.selection.empty).toBe(!extend)
		editor.dispose()
	})

	it.each([false, true])("does not go from the last line laid out to the document's end (extending: %s)", async extend => {
		const editor = await openedLayingOut(buildDocx({ body: lines(300) }), 2)

		toLastLaid(editor)

		const from = Number(line(editor).slice(5))
		const before = ends(editor)

		expect(from).toBeGreaterThan(20)
		expect(editor.moveVertical(1, extend)).toBe(false)
		expect(ends(editor)).toEqual(before)

		await settleAll(editor)
		expect(editor.moveVertical(1, extend)).toBe(true)
		expect(line(editor)).toBe(`Line ${String(from + 1)}`)
		editor.dispose()
	})

	it.each([false, true])("nor when the last paragraph runs on past the pages laid out (extending: %s)", async extend => {
		const body = `<w:p>${LINE}<w:r>${Array.from({ length: 600 }, (_, k) => `<w:t>Line ${String(k)}</w:t><w:br/>`).join("")}</w:r></w:p>`
		const editor = await openedLayingOut(buildDocx({ body }), 2)

		// Neither from a caret in the part no page shows yet.
		editor.session.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 3000)))
		expect(editor.caret()).toBeUndefined()
		expect(editor.moveVertical(1, extend)).toBe(false)
		expect(ends(editor)).toEqual({ anchor: 3000, head: 3000 })

		toLastLaid(editor)

		const before = ends(editor)

		expect(before.head).toBeLessThan(TextSelection.atEnd(editor.state.doc).head)
		expect(editor.moveVertical(1, extend)).toBe(false)
		expect(ends(editor)).toEqual(before)

		await settleAll(editor)
		expect(editor.moveVertical(1, extend)).toBe(true)
		expect(ends(editor).head - before.head).toBeLessThan(20)
		editor.dispose()
	})

	it("goes to the document's start from its first line", async () => {
		const editor = await openedLayingOut(buildDocx({ body: lines(300) }), 2)

		editor.session.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 4)))
		expect(editor.caret()).toBeDefined()
		expect(editor.moveVertical(-1, false)).toBe(true)
		expect(ends(editor)).toEqual({ anchor: 1, head: 1 })
		editor.dispose()
	})

	it.each([1, -1] as const)("collapses the whole document selected to its end or start (%i)", async dir => {
		const editor = await openedLayingOut(buildDocx({ body: lines(300) }), 2)

		editor.session.dispatch(selectAll(editor.state))
		expect(editor.moveVertical(dir, false)).toBe(true)
		expect(editor.state.selection.empty).toBe(true)
		expect(line(editor)).toBe(dir > 0 ? "Line 299" : "Line 0")
		editor.dispose()
	})

	it("goes to a header's end from its last line", async () => {
		const editor = await openedLayingOut(
			buildDocx({ body: lines(300) + FIRST_HEADER_SECTION, headers: { rId20: p("Head") + p("Second") } }),
			2
		)
		const header = editor.edits.model.stories.findIndex(story => story.kind === "header")

		expect(editor.enterStory(header, 0)).toBe(true)

		const end = TextSelection.atEnd(editor.state.doc).head

		editor.session.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, end - 3)))
		expect(editor.moveVertical(1, false)).toBe(true)
		expect(ends(editor)).toEqual({ anchor: end, head: end })
		editor.dispose()
	})
})

describe("vertical motion at the document's ends", () => {
	it("goes to the end of the last line while an edit is still being laid out", async () => {
		const { editor } = await pagedEditor(buildDocx({ body: lines(300) }))

		await settleAll(editor)

		const end = TextSelection.atEnd(editor.state.doc).head

		editor.session.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, end - 3)))
		editor.layout.beginEdit(0, undefined)
		expect(editor.layout.final).toBe(false)
		expect(editor.moveVertical(1, false)).toBe(true)
		expect(ends(editor)).toEqual({ anchor: end, head: end })
		editor.dispose()
	})

	it.each([false, true])(
		"does not go to the start from a page's first line while the page before is let go (extending: %s)",
		async extend => {
			const { editor } = await pagedEditor(buildDocx({ body: lines(1500) }))

			await settleAll(editor)
			editor.setVisible(7, 7)

			const hit = editor.hitTest(7, 200, 1)

			if (hit === undefined) throw new Error("no line")

			editor.select(hit)
			editor.setVisible(15, 16)
			expect(editor.layout.pages[6]?.resident).toBe(false)
			expect(editor.layout.pages[7]?.resident).toBe(true)

			const from = Number(line(editor).slice(5))
			const before = ends(editor)

			editor.layout.beginEdit(0, undefined)
			expect(editor.layout.final).toBe(false)
			expect(editor.caret()?.page).toBe(7)
			expect(editor.moveVertical(-1, extend)).toBe(false)
			expect(ends(editor)).toEqual(before)

			await settleAll(editor)
			expect(editor.moveVertical(-1, extend)).toBe(true)
			expect(line(editor)).toBe(`Line ${String(from - 1)}`)
			editor.dispose()
		}
	)

	it.each([1, -1] as const)("collapses the whole document selected while an edit is still being laid out (%i)", async dir => {
		const { editor } = await pagedEditor(buildDocx({ body: lines(300) }))

		await settleAll(editor)

		editor.layout.beginEdit(0, undefined)
		expect(editor.layout.final).toBe(false)
		editor.session.dispatch(selectAll(editor.state))
		expect(editor.moveVertical(dir, false)).toBe(true)
		expect(editor.state.selection.empty).toBe(true)
		expect(line(editor)).toBe(dir > 0 ? "Line 299" : "Line 0")
		editor.dispose()
	})

	it("goes there from a caret the finished pages leave out", async () => {
		const editor = await openedLayingOut(buildDocx({ body: lines(300) }), 1, 2)

		await settleAll(editor)
		expect(editor.pageCount).toBe(2)

		editor.session.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, editor.state.doc.content.size - 20)))
		expect(editor.caret()).toBeUndefined()

		expect(editor.moveVertical(1, false)).toBe(true)
		expect(line(editor)).toBe("Line 299")
		expect(editor.moveVertical(-1, false)).toBe(true)
		expect(line(editor)).toBe("Line 0")
		editor.dispose()
	})
})
