import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { plainText, plainTextRange, replaceSelectionText } from "@filen/office/react/docx/editor"
import { sessionOf } from "./docxEditFixtures"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor } from "./pagedFixtures"

// The assistant's rewrite of a selection lands as one undo step through the story's own dispatch.

function select(editor: PagedEditor, from: number, to: number): void {
	editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)))
}

function paragraphs(editor: PagedEditor): string[] {
	const out: string[] = []

	editor.state.doc.forEach(node => {
		if (node.type.name === "paragraph") out.push(node.textContent)
	})

	return out
}

async function open(body: string): Promise<PagedEditor> {
	const opened = await pagedEditor(buildDocx({ body }))

	opened.context.identity.author = "Ann Lee"
	opened.context.identity.initials = "AL"

	return opened.editor
}

// Positions of `text` in the first paragraph holding it.
function rangeOf(editor: PagedEditor, text: string): { from: number; to: number } {
	let found: { from: number; to: number } | undefined

	editor.state.doc.descendants((node, pos) => {
		const at = node.isText ? (node.text ?? "").indexOf(text) : -1

		if (found === undefined && at !== -1) found = { from: pos + at, to: pos + at + text.length }

		return found === undefined
	})

	if (found === undefined) throw new Error(`no "${text}"`)

	return found
}

function last(editor: PagedEditor, text: string): { from: number; to: number } {
	let found = { from: 0, to: 0 }

	editor.state.doc.descendants((node, pos) => {
		const at = node.isText ? (node.text ?? "").indexOf(text) : -1

		if (at !== -1) found = { from: pos + at, to: pos + at + text.length }
	})

	return found
}

// What the paragraphs are beyond their text and identity.
function properties(editor: PagedEditor): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = []

	editor.state.doc.forEach(node => {
		const { src: _src, before: _before, revision: _revision, sectPr: _sectPr, ...rest } = node.attrs

		out.push(rest)
	})

	return out
}

describe("replaceSelectionText", () => {
	it("replaces the selection as one undo step and keeps one line in its paragraph", async () => {
		const editor = await open(p("Hello wrold, how are you?") + p("Second"))
		const range = rangeOf(editor, "Hello wrold")

		select(editor, range.from, range.to)
		expect(replaceSelectionText(editor, "Hello world")).toBe(true)
		expect(paragraphs(editor)).toEqual(["Hello world, how are you?", "Second"])

		const selection = editor.selection()

		expect(editor.state.doc.textBetween(selection.from, selection.to)).toBe("Hello world")
		expect(editor.execute({ type: "history.undo" })).toBe(true)
		expect(paragraphs(editor)).toEqual(["Hello wrold, how are you?", "Second"])
		expect(editor.execute({ type: "history.undo" })).toBe(false)
	})

	it("splits paragraphs for several lines, as a paste of plain text does, and replaces a given range", async () => {
		const editor = await open(p("One two three"))
		const range = rangeOf(editor, "two")

		expect(replaceSelectionText(editor, "2\n2b", range)).toBe(true)
		expect(paragraphs(editor)).toEqual(["One 2", "2b three"])
		expect(editor.execute({ type: "history.undo" })).toBe(true)
		expect(paragraphs(editor)).toEqual(["One two three"])
	})

	it("keeps the formatting the replaced text starts with", async () => {
		const editor = await open(
			'<w:p><w:r><w:t xml:space="preserve">plain </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>bold</w:t></w:r></w:p>'
		)
		const range = rangeOf(editor, "bold")

		expect(replaceSelectionText(editor, "BOLD", range)).toBe(true)

		const replaced = rangeOf(editor, "BOLD")
		const node = editor.state.doc.nodeAt(replaced.from)

		expect(node?.marks.some(mark => mark.type.name === "bold")).toBe(true)
	})

	it("gives each line the properties of the paragraph it replaces, as many lines as paragraphs", async () => {
		const editor = await open(
			p("Title", '<w:pStyle w:val="Heading1"/><w:pageBreakBefore/>') +
				p("First item", '<w:numPr><w:ilvl w:val="1"/><w:numId w:val="7"/></w:numPr>') +
				p("Centred", '<w:jc w:val="center"/><w:ind w:left="720"/>') +
				p("Second item", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="7"/></w:numPr>')
		)
		const before = properties(editor)

		expect(replaceSelectionText(editor, "TITLE\nFIRST\nCENTRED\nSECOND", { from: 1, to: last(editor, "Second").to })).toBe(true)
		expect(paragraphs(editor)).toEqual(["TITLE", "FIRST", "CENTRED", "SECOND item"])
		expect(properties(editor)).toEqual(before)
		expect(editor.execute({ type: "history.undo" })).toBe(true)

		// The whole document selected.
		expect(replaceSelectionText(editor, "a\nb\nc\nd", { from: 0, to: editor.state.doc.content.size })).toBe(true)
		expect(paragraphs(editor)).toEqual(["a", "b", "c", "d"])
		expect(properties(editor)).toEqual(before)
	})

	it("keeps the lines of a different number of paragraphs formatted, a heading's properties to itself", async () => {
		const body =
			p("Title", '<w:pStyle w:val="Heading1"/>') + p("One", '<w:jc w:val="center"/>') + p("Two tail", '<w:jc w:val="right"/>')
		const editor = await open(body)
		const align = (): unknown[] => properties(editor).map(entry => [entry["styleId"], entry["align"]])

		expect(replaceSelectionText(editor, "a\nb\nc\nd\ne", { from: 1, to: last(editor, "Two").to })).toBe(true)
		expect(paragraphs(editor)).toEqual(["a", "b", "c", "d", "e tail"])
		expect(align()).toEqual([
			["Heading1", null],
			[null, "center"],
			[null, "right"],
			[null, "right"],
			[null, "right"]
		])
		expect(editor.execute({ type: "history.undo" })).toBe(true)
		expect(replaceSelectionText(editor, "a\nb", { from: 1, to: last(editor, "Two").to })).toBe(true)
		expect(paragraphs(editor)).toEqual(["a", "b tail"])
		expect(align()).toEqual([
			["Heading1", null],
			[null, "right"]
		])
	})

	it("counts the lines of a paragraph with line breaks as its own", async () => {
		const item = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="7"/></w:numPr>'
		const broken = (properties: string, ...lines: string[]): string =>
			`<w:p><w:pPr>${properties}</w:pPr><w:r>${lines.map(line => `<w:t>${line}</w:t>`).join("<w:br/>")}</w:r></w:p>`
		const editor = await open(
			broken("<w:pageBreakBefore/>", "Street", "City") +
				p("Heading", '<w:pStyle w:val="Heading1"/>') +
				broken(item, "Item", "more") +
				broken('<w:pageBreakBefore/><w:jc w:val="right"/>', "Name", "Town")
		)
		const range = { from: 1, to: last(editor, "Town").to }
		const text = plainText(editor.state.doc, range.from, range.to, () => "")
		const shown = (): unknown[] =>
			properties(editor).map(entry => [entry["styleId"], entry["numId"], entry["align"], entry["pageBreakBefore"]])

		expect(replaceSelectionText(editor, text, range)).toBe(true)
		expect(paragraphs(editor)).toEqual(["Street", "City", "Heading", "Item", "more", "Name", "Town"])
		expect(shown()).toEqual([
			[null, null, null, true],
			[null, null, null, null],
			["Heading1", null, null, null],
			[null, 7, null, null],
			[null, 7, null, null],
			[null, null, "right", true],
			[null, null, "right", null]
		])
		expect(editor.execute({ type: "history.undo" })).toBe(true)

		// Fewer lines: the last one starts the paragraph the range ends in.
		expect(replaceSelectionText(editor, "a\nb\nc", range)).toBe(true)
		expect(shown()).toEqual([
			[null, null, null, true],
			[null, null, null, null],
			[null, null, "right", true]
		])
		expect(editor.execute({ type: "history.undo" })).toBe(true)

		// From a second line to a first one.
		expect(replaceSelectionText(editor, "a\nb\nc", { from: rangeOf(editor, "City").from, to: rangeOf(editor, "Item").to })).toBe(true)
		expect(shown().slice(0, 3)).toEqual([
			[null, null, null, true],
			["Heading1", null, null, null],
			[null, 7, null, null]
		])
	})

	it("splits a paragraph into lines with its properties, its page break before it only", async () => {
		const editor = await open(
			p("Before") + p("One two", '<w:pageBreakBefore/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="7"/></w:numPr>')
		)

		expect(replaceSelectionText(editor, "1\n2\n3", rangeOf(editor, "One two"))).toBe(true)
		expect(paragraphs(editor)).toEqual(["Before", "1", "2", "3"])
		expect(properties(editor).map(entry => [entry["numId"], entry["pageBreakBefore"]])).toEqual([
			[null, null],
			[7, true],
			[7, null],
			[7, null]
		])
	})

	it("keeps tracked lines in the list they replace items of", async () => {
		const item = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="7"/></w:numPr>'
		const editor = await open(p("one", item) + p("two", item) + p("three", item))

		expect(await editor.execute({ type: "review.track", on: true })).toBe(true)
		expect(replaceSelectionText(editor, "a\nb\nc", { from: 1, to: last(editor, "three").to })).toBe(true)
		expect(paragraphs(editor).join("|")).toMatch(/a.*b.*c/)
		expect(properties(editor).every(entry => entry["numId"] === 7)).toBe(true)
	})

	it("restores a page break before a paragraph when its tracked lines are rejected", async () => {
		const editor = await open(p("Before") + p("one", "<w:pageBreakBefore/>"))
		const breaks = (): unknown[] => properties(editor).map(entry => entry["pageBreakBefore"])

		expect(await editor.execute({ type: "review.track", on: true })).toBe(true)
		expect(replaceSelectionText(editor, "a\nb", rangeOf(editor, "one"))).toBe(true)
		expect(breaks()).toEqual([null, true, null])
		expect(await editor.execute({ type: "review.rejectAll" })).toBe(true)
		expect(paragraphs(editor)).toEqual(["Before", "one"])
		expect(breaks()).toEqual([null, true])
	})

	it("splits a paragraph with a page break before it in a range open to edits", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body: '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:permStart w:id="1" w:edGrp="everyone"/><w:r><w:t>One two</w:t></w:r><w:permEnd w:id="1"/></w:p>',
				settings: '<w:documentProtection w:edit="readOnly" w:enforcement="1"/>'
			})
		)

		expect(replaceSelectionText(editor, "1\n2", rangeOf(editor, "One two"))).toBe(true)
		expect(paragraphs(editor)).toEqual(["1", "2"])
		expect(properties(editor).map(entry => entry["pageBreakBefore"])).toEqual([true, null])
	})

	it("refuses ranges that are not plain text: across a table's cells, a tracked change, an empty range", async () => {
		const table =
			"<w:tbl><w:tr><w:tc><w:p><w:r><w:t>left</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>right</w:t></w:r></w:p></w:tc></w:tr></w:tbl>"
		const tracked = '<w:p><w:ins w:id="1" w:author="Bob" w:date="2024-01-02T03:04:05Z"><w:r><w:t>new</w:t></w:r></w:ins></w:p>'
		const editor = await open(p("Before") + table + tracked)
		const left = rangeOf(editor, "left")
		const right = rangeOf(editor, "right")

		expect(plainTextRange(editor.state.doc, left)).toBe(true)
		expect(plainTextRange(editor.state.doc, { from: left.from, to: right.to })).toBe(false)
		expect(plainTextRange(editor.state.doc, rangeOf(editor, "new"))).toBe(false)
		expect(plainTextRange(editor.state.doc, { from: left.from, to: left.from })).toBe(false)
		expect(replaceSelectionText(editor, "x", { from: left.from, to: right.to })).toBe(false)
	})

	it("is refused by a read-only session", async () => {
		const session = await sessionOf({ body: p("Read only") }, { readOnly: true })
		const before = session.state.doc

		expect(replaceSelectionText(session, "Changed", { from: 1, to: 5 })).toBe(false)
		expect(session.state.doc).toBe(before)
	})

	it("is tracked as a deletion and an insertion with track changes on", async () => {
		const editor = await open(p("Fix this text"))
		const range = rangeOf(editor, "this")

		expect(await editor.execute({ type: "review.track", on: true })).toBe(true)
		expect(replaceSelectionText(editor, "that", range)).toBe(true)

		const marked: string[] = []

		editor.state.doc.descendants(node => {
			if (node.isText) marked.push(`${node.text ?? ""}:${node.marks.map(mark => mark.type.name).join("+")}`)
		})

		expect(marked.some(entry => entry.startsWith("this:") && entry.includes("deletion"))).toBe(true)
		expect(marked.some(entry => entry.startsWith("that:") && entry.includes("insertion"))).toBe(true)
		expect(editor.execute({ type: "history.undo" })).toBe(true)
		expect(paragraphs(editor)).toEqual(["Fix this text"])
	})
})
