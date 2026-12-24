import { TextSelection } from "prosemirror-state"
import { expect, it } from "vitest"
import { insertTab } from "../core/docx/paged/keys"
import { buildDocx } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

const PAGE =
	'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'

// Spaces typed at a line's end hang past it (no width for alignment), yet the caret moves on through them as Word's
// does, and a tab after them still reaches its stop.
it("moves the caret through spaces typed at a paragraph's end, and on to a tab's stop after them", async () => {
	const { editor } = await pagedEditor(
		buildDocx({
			body: `<w:p><w:r><w:t xml:space="preserve">Hello world</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t></w:r></w:p>${PAGE}`
		})
	)
	const session = editor.body.session
	const caretX = async (): Promise<number> => {
		await settleAll(editor)

		return editor.caret()?.x ?? Number.NaN
	}

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1 + "Hello world".length)))

	const end = await caretX()

	session.dispatch(session.state.tr.insertText(" "))

	const one = await caretX()

	session.dispatch(session.state.tr.insertText(" "))

	const two = await caretX()

	expect(one).toBeGreaterThan(end)
	expect(two - one).toBeCloseTo(one - end, 3)

	// A letter after them stands where they ended.
	session.dispatch(session.state.tr.insertText("x"))

	const letter = await caretX()

	session.dispatch(session.state.tr.delete(session.state.selection.from - 1, session.state.selection.from))
	expect(await caretX()).toBeCloseTo(two, 3)
	expect(letter).toBeGreaterThan(two)

	// A tab after the spaces goes to the next default stop (half an inch, 48 px, from the 96 px margin).
	session.dispatch(insertTab(session.state) ?? session.state.tr)

	const tab = await caretX()

	expect(tab).toBeGreaterThan(two)
	expect((tab - 96) % 48).toBeCloseTo(0, 3)
	editor.dispose()
})

// Before a line break too: a caret in every space, clicks and the selection reach them, and one past them stays on
// the line. They count for no alignment.
it("keeps the spaces before a line break in reach of carets, clicks and selections", async () => {
	const centred = '<w:pPr><w:jc w:val="center"/></w:pPr>'
	const { editor } = await pagedEditor(
		buildDocx({
			body: `<w:p>${centred}<w:r><w:t xml:space="preserve">Hello    </w:t><w:br/><w:t>Next</w:t></w:r></w:p><w:p>${centred}<w:r><w:t>Hello</w:t></w:r></w:p>${PAGE}`
		})
	)

	await settleAll(editor)

	const { geometry } = editor
	const page = editor.page(0)

	if (page === undefined) throw new Error("no page")

	const at = (offset: number) => geometry.locate(1 + offset, 1)
	const text = "Hello".length
	const carets = [0, 1, 2, 3, 4].map(k => at(text + k)?.x ?? Number.NaN)
	const space = (carets[1] ?? 0) - (carets[0] ?? 0)

	// Centred as the word alone.
	expect(at(0)?.x).toBeCloseTo(geometry.locate(1 + "Hello    ".length + 1 + "Next".length + 2, 1)?.x ?? 0, 3)
	expect(space).toBeGreaterThan(1)

	for (let k = 0; k < 5; k++) {
		expect(carets[k]).toBeCloseTo((carets[0] ?? 0) + k * space, 3)
		expect(geometry.atLine(page, 0, carets[k] ?? 0)?.pos).toBe(1 + text + k)
	}

	expect(geometry.atLine(page, 0, 10_000)).toMatchObject({ pos: 1 + text + 4, affinity: 1, line: 0 })

	const [first] = geometry.rects(1, 1 + text + 4, 0)

	expect((first?.x ?? 0) + (first?.width ?? 0)).toBeCloseTo(carets[4] ?? 0, 3)
	editor.dispose()
})
