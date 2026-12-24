import { describe, expect, it } from "vitest"
import { Schema, type Node } from "prosemirror-model"
import { EditorState, NodeSelection, TextSelection } from "prosemirror-state"
import { docxSchema, findInStory, type DocxFindSyntax } from "@filen/office/core/docx/edit"
import {
	FIND_CLOSED,
	FIND_SEED_MAX,
	closedFind,
	findSeed,
	openedFind,
	selectedText,
	wheelZoom
} from "@/features/preview/components/docxEditorFind.logic"
import { seededFind } from "@/features/preview/components/docxNavigation.logic"

// Find's query from the selection and across closing (Word's Find what), and Ctrl/Cmd+wheel zoom steps.

const schema = new Schema({ nodes: { doc: { content: "paragraph+" }, paragraph: { content: "text*" }, text: {} } })

function editorWith(paragraphs: readonly string[], from: number, to: number): { state: EditorState } {
	const doc = schema.node(
		"doc",
		null,
		paragraphs.map(text => schema.node("paragraph", null, text === "" ? [] : [schema.text(text)]))
	)

	return { state: EditorState.create({ doc, selection: TextSelection.create(doc, from, to) }) }
}

describe("findSeed", () => {
	it("takes a short selection within one paragraph", () => {
		expect(findSeed(editorWith(["zebra okapi"], 1, 6))).toBe("zebra")
	})

	it("takes nothing from a caret, a selection across paragraphs or one past the limit", () => {
		expect(findSeed(editorWith(["zebra okapi"], 3, 3))).toBeUndefined()
		expect(findSeed(editorWith(["zebra", "okapi"], 2, 9))).toBeUndefined()

		const long = "a".repeat(FIND_SEED_MAX + 1)

		expect(findSeed(editorWith([long], 1, FIND_SEED_MAX + 1))).toBe("a".repeat(FIND_SEED_MAX))
		expect(findSeed(editorWith([long], 1, FIND_SEED_MAX + 2))).toBeUndefined()
	})
})

describe("Find seeded from a selection", () => {
	const nodes = docxSchema.nodes
	const SYNTAXES: readonly DocxFindSyntax[] = ["literal", "wildcards", "regex"]

	// The selection of `content`, between plain text either side.
	function selecting(...content: (string | Node)[]): { state: EditorState; from: number; to: number } {
		const inline = content.map(item => (typeof item === "string" ? docxSchema.text(item) : item))
		const doc = nodes.doc.create(null, [
			nodes.paragraph.create(null, docxSchema.text("before")),
			nodes.paragraph.create(null, [docxSchema.text("x "), ...inline, docxSchema.text(" x")])
		])
		const from = 11
		const to = from + inline.reduce((size, node) => size + node.nodeSize, 0)

		return { state: EditorState.create({ doc, selection: TextSelection.create(doc, from, to) }), from, to }
	}

	const cases: readonly [name: string, content: (string | Node)[]][] = [
		["a tab", ["Name:", nodes.tab.create(), "Value"]],
		["a line break", ["Line one", nodes.break.create(), "two"]],
		["a page break", ["one", nodes.break.create({ type: "page" }), "two"]],
		["a column break", ["one", nodes.break.create({ type: "column" }), "two"]],
		["a soft hyphen", ["auto", nodes.hyphen.create({ soft: true }), "mobile"]],
		["a nonbreaking hyphen", ["e", nodes.hyphen.create({ soft: false }), "mail"]],
		["carets", ["mc^2 x^n ^p ^^t"]],
		["pattern characters", ["(a|b)? [c-d] {2} <e> 5*3 @f \\1 $1.00 + /"]],
		["a character whose half equals an object's stand-in", ["\u{1F7F0} a"]]
	]

	it.each(cases)("finds the selection holding %s, in every syntax", (_name, content) => {
		const editor = selecting(...content)
		const seed = findSeed(editor)

		for (const syntax of SYNTAXES) {
			const opened = openedFind({ ...FIND_CLOSED, syntax }, false, seed)

			expect(findInStory(editor.state.doc, opened.query, { syntax }), syntax).toEqual([{ from: editor.from, to: editor.to }])
			// Opened again on the same selection: the same search, its current match kept.
			expect(openedFind({ ...opened, active: 2 }, false, seed).active).toBe(2)

			const searched = seededFind({ ...FIND_CLOSED, syntax }, seed)

			expect(searched).toMatchObject({ query: opened.query, active: -1, open: false })
			expect(seededFind(searched, seed)).toBe(searched)
		}
	})

	it.each([
		["a footnote", nodes.note_ref.create()],
		["an endnote", nodes.note_ref.create({ kind: "endnote" })],
		["a graphic", nodes.drawing.create()]
	])("finds the selection holding %s, but keeps the last regular expression, which matches none", (_name, object) => {
		const editor = selecting("a", object, "b")
		const seed = findSeed(editor)

		for (const syntax of ["literal", "wildcards"] as const) {
			const { query } = openedFind({ ...FIND_CLOSED, syntax }, false, seed)

			expect(findInStory(editor.state.doc, query, { syntax }), syntax).toEqual([{ from: editor.from, to: editor.to }])
		}

		expect(openedFind({ ...FIND_CLOSED, syntax: "regex", query: "last" }, false, seed).query).toBe("last")
	})

	it("takes nothing from a selection the syntax has no query for", () => {
		const editor = selecting("a", nodes.note_ref.create(), "b")

		expect(findSeed(editor, "regex")).toBeUndefined()
		expect(findSeed(editor, "wildcards")).toBe(findSeed(editor))
		expect(findSeed(editor, "literal")).toBe(findSeed(editor))
		expect(findSeed(selecting("a.b"), "regex")).toBe("a.b")
	})

	it("takes nothing from a selection holding what no query matches, and leaves out what is zero width", () => {
		expect(findSeed(selecting("page ", nodes.field.create({ result: "1" }), " of"))).toBeUndefined()
		expect(findSeed(selecting(nodes.proof_err.create(), "wrld", nodes.marker.create()))).toBe("wrld")
		expect(findSeed(selecting(nodes.marker.create()))).toBeUndefined()
	})

	const objects: readonly [name: string, object: Node][] = [
		["graphic", nodes.drawing.create()],
		["footnote", nodes.note_ref.create()],
		["endnote", nodes.note_ref.create({ kind: "endnote" })],
		["field", nodes.field.create({ result: "1" })]
	]

	it.each(objects)("keeps the last search when only a %s is selected", (_name, object) => {
		const { state, from } = selecting(object)
		const seed = findSeed({ state: state.apply(state.tr.setSelection(NodeSelection.create(state.doc, from))) })
		const previous = { ...FIND_CLOSED, query: "last", active: 2 }

		expect(seed).toBeUndefined()
		expect(findSeed(selecting(object, object))).toBeUndefined()
		expect(openedFind(previous, true, seed).query).toBe("last")
		expect(seededFind(previous, seed)).toBe(previous)
	})

	it.each(objects)("leaves out a %s at an end of the selection, so the text is found elsewhere too", (_name, object) => {
		expect(findSeed(selecting(object, "Heading"))).toBe("Heading")
		expect(findSeed(selecting("word", object, object))).toBe("word")
		expect(findSeed(selecting(object, nodes.marker.create(), "\u{1F7F0} a \u{1F7FF}", object))).toBe("\u{1F7F0} a \u{1F7FF}")
	})

	it("measures the selection, not the query it gives", () => {
		expect(findSeed(selecting("^".repeat(FIND_SEED_MAX)))).toHaveLength(FIND_SEED_MAX)
		expect(findSeed(selecting("^".repeat(FIND_SEED_MAX + 1)))).toBeUndefined()
	})

	it("gives plain text without codes for what is no search", () => {
		expect(selectedText(selecting("x^2", nodes.tab.create(), "b"))).toBe("x^2b")
	})
})

describe("find state across closing", () => {
	it("keeps the query and case option once closed, and a seed replaces them as a new search", () => {
		const searched = { ...FIND_CLOSED, open: true, query: "zebra", caseSensitive: true, wholeWord: true, active: 3 }
		const closed = closedFind(searched)

		expect(FIND_CLOSED.wholeWord).toBe(false)
		expect(closed).toMatchObject({ open: false, query: "zebra", caseSensitive: true, wholeWord: true, active: -1 })

		const reopened = openedFind(closed, false, undefined)

		expect(reopened).toMatchObject({ open: true, replace: false, query: "zebra", caseSensitive: true, wholeWord: true, active: -1 })
		expect(openedFind(closed, true, "okapi")).toMatchObject({ open: true, replace: true, query: "okapi", active: -1 })
		// Open already: a seed starts a new search there, the same query keeps the current match.
		expect(openedFind(searched, false, "okapi")).toMatchObject({ query: "okapi", active: -1, focus: searched.focus + 1 })
		expect(openedFind(searched, true, "zebra")).toMatchObject({ query: "zebra", active: 3, replace: true })
	})
})

describe("wheelZoom", () => {
	it("steps from the fit zoom first, then from the previous step, so quick steps add up", () => {
		const first = wheelZoom("fit", 1, -100)
		const second = wheelZoom(first, 1, -100)

		expect(first).toBeCloseTo(1.15)
		expect(second).toBeCloseTo(1.3)
		expect(wheelZoom(1, 0.5, 100_000)).toBe(0.25)
	})
})
