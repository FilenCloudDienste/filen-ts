import { TextSelection } from "prosemirror-state"
import { describe, expect, it, vi } from "vitest"
import {
	docxListMarkerSample,
	parseDocxEditorCommand,
	type DocxEditorSession,
	type DocxListLevelDefinition
} from "@filen/office/core/docx/edit"
import { listValueAtCaret, type PagedEditor } from "@filen/office/core/docx/paged"
import { listLevel } from "../core/docx/edit/listLibrary"
import { RevisionView } from "../core/docx/model/kinds"
import { readRtf } from "../core/rtf/index"
import { StoryCounters } from "../core/docx/reflow/counters"
import { Names } from "../core/docx/write/markup"
import { abstractNumbering, planNumbering } from "../core/docx/write/numbering"
import { NUMBERING_PART, STYLES_PART, sessionOf } from "./docxEditFixtures"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"
import { editRtf, latin1, paragraphs, saveRtf } from "./rtfWriteFixtures"

// Bullets, Numbering and Multilevel list library formats, Restart at 1, Set Numbering Value and Continue
// Numbering: what the commands make of the paragraphs, the numbering a save writes, and the markers the pages and
// the reflowed view show.

const STYLES = STYLES_PART(
	'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
		'<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>' +
		'<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>'
)

const NUMBERING = NUMBERING_PART(
	'<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>' +
		'<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2)"/></w:lvl></w:abstractNum>' +
		'<w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
		'<w:abstractNum w:abstractNumId="3"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>' +
		'<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2."/></w:lvl></w:abstractNum>' +
		'<w:abstractNum w:abstractNumId="4"><w:lvl w:ilvl="0"><w:start w:val="3"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
		'<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num><w:num w:numId="3"><w:abstractNumId w:val="2"/></w:num>' +
		'<w:num w:numId="4"><w:abstractNumId w:val="3"/></w:num>' +
		'<w:num w:numId="5"><w:abstractNumId w:val="2"/><w:lvlOverride w:ilvl="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="upperRoman"/><w:lvlText w:val="%1."/></w:lvl></w:lvlOverride></w:num>' +
		'<w:num w:numId="6"><w:abstractNumId w:val="4"/></w:num>'
)

const HIDDEN_MARKER_NUMBERING = NUMBERING_PART(
	'<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
		'<w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:rPr><w:vanish/></w:rPr></w:lvl></w:abstractNum>' +
		'<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num><w:num w:numId="7"><w:abstractNumId w:val="2"/></w:num>'
)

const PARTS = {
	parts: [STYLES, NUMBERING],
	relationships: [
		{ id: "rIdS", type: "styles", target: "styles.xml" },
		{ id: "rIdN", type: "numbering", target: "numbering.xml" }
	]
}

const item = (numId: number, text: string, ilvl = 0): string =>
	p(text, `<w:numPr><w:ilvl w:val="${String(ilvl)}"/><w:numId w:val="${String(numId)}"/></w:numPr>`)

const OUTLINE = item(4, "One") + item(4, "Two") + item(4, "Sub", 1) + item(4, "Sub two", 1) + item(4, "Three")

const TWO_LISTS =
	item(2, "One") + item(2, "Two") + item(2, "Three") + item(2, "Four") + p("Between") + item(3, "Other one") + item(3, "Other two")

// The caret into top-level paragraph `index`.
function caretIn(session: DocxEditorSession, index: number): void {
	let pos = 0

	for (let k = 0; k < index; k++) pos += session.state.doc.child(k).nodeSize

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, pos + 1)))
}

function numIds(session: DocxEditorSession): (number | null)[] {
	const out: (number | null)[] = []

	session.state.doc.forEach(node => out.push(node.attrs["numId"] as number | null))

	return out
}

function numberingXml(session: DocxEditorSession): string {
	const planned = planNumbering(session.context.numbering?.document, session.context.numbering, session.newLists)

	return new TextDecoder().decode(planned.bytes() ?? new Uint8Array())
}

// The list markers the pages show and those the reflowed view counts, of every top-level paragraph.
function markers(editor: PagedEditor): { pages: string[]; reflow: string[] } {
	const session = editor.body.session
	const doc = session.state.doc
	const story = editor.body.edits
	const counted = new Map<number, string>()

	new StoryCounters(editor, session).count(
		session,
		doc,
		0,
		doc.childCount,
		index => story.starts[index] ?? doc.content.size,
		(pos, text) => counted.set(pos, text),
		() => undefined
	)

	const pages: string[] = []
	const reflow: string[] = []

	doc.forEach((_node, offset) => {
		pages.push(editor.geometry.markerText(offset + 1).replace(/\t$/u, ""))
		reflow.push(counted.get(offset + 1) ?? "")
	})

	return { pages, reflow }
}

describe("docx list commands from untrusted input", () => {
	it("parses library formats and numbering values, and refuses others", () => {
		expect(parseDocxEditorCommand({ type: "list.library", format: "upperRomanPeriod" })).toEqual({
			type: "list.library",
			format: "upperRomanPeriod"
		})
		expect(parseDocxEditorCommand({ type: "list.library", format: "toString" })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "list.restart" })).toEqual({ type: "list.restart" })
		expect(parseDocxEditorCommand({ type: "list.restart", value: 7 })).toEqual({ type: "list.restart", value: 7 })
		expect(parseDocxEditorCommand({ type: "list.restart", value: 40000 })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "list.restart", value: 1.5 })).toBeUndefined()
	})

	it("parses defined formats and refuses levels Word could not number", () => {
		const level = { format: "upperRoman", text: "(%1)", start: 1, jc: "right" }
		const define = (levels: unknown): unknown => parseDocxEditorCommand({ type: "list.define", levels })

		expect(define([level])).toEqual({ type: "list.define", levels: [level] })
		expect(define([{ format: "bullet", text: "★", start: 1, jc: "left", left: 720, hanging: 360 }])).toEqual({
			type: "list.define",
			levels: [{ format: "bullet", text: "★", start: 1, jc: "left", left: 720, hanging: 360 }]
		})
		// A one-level number is %1; its own number is required; a % stands for a level.
		expect(define([{ ...level, text: "%2." }])).toBeUndefined()
		expect(define([{ ...level, text: "Item" }])).toBeUndefined()
		expect(define([{ ...level, text: "%1%" }])).toBeUndefined()
		expect(define([{ ...level, format: "none", text: "" }])).toEqual({
			type: "list.define",
			levels: [{ ...level, format: "none", text: "" }]
		})
		expect(define([{ ...level, format: "hex" }])).toBeUndefined()
		expect(define([{ ...level, text: "%1\u0007" }])).toBeUndefined()
		expect(define([{ ...level, jc: "both" }])).toBeUndefined()
		expect(define([{ ...level, start: -1 }])).toBeUndefined()
		expect(define([{ ...level, left: 40000 }])).toBeUndefined()
		expect(define([{ format: "bullet", text: "", start: 1, jc: "left" }])).toBeUndefined()
		expect(define([{ format: "bullet", text: "%", start: 1, jc: "left" }])).toBeUndefined()
		expect(define([{ format: "bullet", text: "•••••", start: 1, jc: "left" }])).toBeUndefined()
		for (const text of ["ab", "••", "\t", "\ud83d", "e\u0301", "•\ufe0f\ufe0f"])
			expect(define([{ format: "bullet", text, start: 1, jc: "left" }])).toBeUndefined()
		for (const text of ["😀", "✔\ufe0f", "😀\udb40\udd00"])
			expect(define([{ format: "bullet", text, start: 1, jc: "left" }])).toEqual({
				type: "list.define",
				levels: [{ format: "bullet", text, start: 1, jc: "left" }]
			})
		expect(define([{ format: "decimal", text: "\t%1.", start: 1, jc: "left" }])).toBeUndefined()
		// One level or all nine; a multilevel level refers to itself and the levels above it.
		expect(define([level, level])).toBeUndefined()
		expect(define([])).toBeUndefined()

		const outline = Array.from({ length: 9 }, (_, k) => ({
			format: "decimal",
			text: Array.from({ length: k + 1 }, (_unused, n) => `%${String(n + 1)}.`).join(""),
			start: 1,
			jc: "left"
		}))

		expect(define(outline)).toEqual({ type: "list.define", levels: outline })
		expect(define(outline.map((entry, k) => (k === 1 ? { ...entry, text: "%3." } : entry)))).toBeUndefined()
		expect(define("levels")).toBeUndefined()
	})
})

describe("docx Restart at 1, Set Numbering Value and Continue Numbering", () => {
	it("restarts the list at the item: it and the rest of its list take a w:num restarting there", async () => {
		const session = await sessionOf({ body: TWO_LISTS, ...PARTS })

		caretIn(session, 2)
		expect(session.snapshot().enabled["list.restart"]).toBe(true)
		expect(session.execute({ type: "list.restart" })).toBe(true)

		const ids = numIds(session)

		expect(ids.slice(0, 2)).toEqual([2, 2])
		expect(ids[2]).toBeLessThan(0)
		expect(ids[3]).toBe(ids[2])
		expect(ids.slice(4)).toEqual([null, 3, 3])
		expect(session.newLists.get(ids[2] ?? 0)).toEqual({ kind: "numbered", basedOn: 2, start: { level: 0, value: 1 } })

		const xml = numberingXml(session)

		expect(xml).toContain(
			'<w:num w:numId="7"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>'
		)
	})

	it("sets the item's number at its level", async () => {
		const session = await sessionOf({ body: item(2, "One") + item(2, "Sub", 1) + item(2, "Sub two", 1), ...PARTS })

		caretIn(session, 1)
		expect(session.execute({ type: "list.restart", value: 5 })).toBe(true)

		const ids = numIds(session)

		expect(ids[0]).toBe(2)
		expect(ids[1]).toBeLessThan(0)
		expect(ids[2]).toBe(ids[1])
		expect(session.state.doc.child(1).attrs["ilvl"]).toBe(1)
		expect(numberingXml(session)).toContain('<w:lvlOverride w:ilvl="1"><w:startOverride w:val="5"/></w:lvlOverride>')
	})

	it("continues the list before: the item and the rest of its list join it", async () => {
		const session = await sessionOf({ body: TWO_LISTS, ...PARTS })

		caretIn(session, 5)
		expect(session.execute({ type: "list.continue" })).toBe(true)
		expect(numIds(session)).toEqual([2, 2, 2, 2, null, 2, 2])

		// Nothing before the first list to continue.
		caretIn(session, 0)
		expect(session.execute({ type: "list.continue" })).toBe(false)
	})

	it("offers Continue Numbering only where a list starts again", async () => {
		const session = await sessionOf({ body: TWO_LISTS, ...PARTS })

		caretIn(session, 5)
		expect(session.snapshot().enabled["list.continue"]).toBe(true)
		// An item within a list: continuing would split it.
		caretIn(session, 6)
		expect(session.snapshot().enabled["list.continue"]).toBe(false)
		expect(session.execute({ type: "list.continue" })).toBe(false)
		caretIn(session, 2)
		expect(session.snapshot().enabled["list.continue"]).toBe(false)
		expect(numIds(session)).toEqual([2, 2, 2, 2, null, 3, 3])
	})

	it("keeps offering Continue Numbering as the item is typed in, and follows a change before it", async () => {
		const session = await sessionOf({ body: TWO_LISTS, ...PARTS })

		caretIn(session, 5)
		expect(session.snapshot().enabled["list.continue"]).toBe(true)
		session.dispatch(session.state.tr.insertText("x"))
		expect(session.snapshot().enabled["list.continue"]).toBe(true)

		// The list before taken out of numbering: nothing before to continue.
		let pos = 0

		for (let k = 0; k < 4; k++) {
			const node = session.state.doc.child(k)

			session.dispatch(session.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, numId: 0 }))
			pos += node.nodeSize
		}

		caretIn(session, 5)
		expect(session.snapshot().enabled["list.continue"]).toBe(false)
	})

	it("keeps the level definitions the list's w:num overrides", async () => {
		const session = await sessionOf({ body: item(5, "One") + item(5, "Two") + item(5, "Three"), ...PARTS })

		caretIn(session, 1)
		expect(session.execute({ type: "list.restart" })).toBe(true)
		expect(numberingXml(session)).toContain(
			'<w:num w:numId="7"><w:abstractNumId w:val="2"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="upperRoman"/>'
		)
	})

	it("restarts a list the editor made on its definition, at one level", async () => {
		const session = await sessionOf({
			body:
				p("One") + p("Two") + p("Sub", '<w:pStyle w:val="Heading2"/>') + p("Sub two", '<w:pStyle w:val="Heading2"/>') + p("Three"),
			...PARTS
		})

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1, session.state.doc.content.size - 1)))
		expect(session.execute({ type: "list.library", format: "outlineDecimal" })).toBe(true)

		const made = numIds(session)[0] ?? 0

		caretIn(session, 3)
		expect(session.execute({ type: "list.restart", value: 5 })).toBe(true)

		const restarted = numIds(session)[3] ?? 0

		expect(session.newLists.get(restarted)).toEqual({
			kind: "numbered",
			basedOn: made,
			library: { id: "outlineDecimal", level: 0 },
			start: { level: 1, value: 5 }
		})

		// One definition, two instances of it.
		const xml = numberingXml(session)

		expect(xml.match(/<w:abstractNum /g)?.length).toBe(5)
		expect(xml).toContain(
			'<w:num w:numId="8"><w:abstractNumId w:val="5"/><w:lvlOverride w:ilvl="1"><w:startOverride w:val="5"/></w:lvlOverride></w:num>'
		)
	})

	it("is off outside a numbered list", async () => {
		const session = await sessionOf({ body: TWO_LISTS, ...PARTS })

		caretIn(session, 4)

		const enabled = session.snapshot().enabled

		expect(enabled["list.restart"]).toBe(false)
		expect(enabled["list.continue"]).toBe(false)
		expect(enabled["list.library"]).toBe(true)
		expect(session.execute({ type: "list.restart" })).toBe(false)
	})
})

describe("docx list library formats", () => {
	it("applies a numbering format to the whole list the caret is in, at the item's level", async () => {
		const session = await sessionOf({ body: TWO_LISTS, ...PARTS })

		caretIn(session, 1)
		expect(session.execute({ type: "list.library", format: "lowerLetterParen" })).toBe(true)

		const ids = numIds(session)
		const id = ids[0] ?? 0

		expect(id).toBeLessThan(0)
		expect(ids.slice(0, 4)).toEqual([id, id, id, id])
		expect(ids.slice(4)).toEqual([null, 3, 3])
		// The list's definition, its level 0 in the chosen format.
		expect(session.newLists.get(id)).toEqual({ kind: "numbered", basedOn: 2, levels: [{ id: "lowerLetterParen", level: 0 }] })
		expect(numberingXml(session)).toContain(
			'<w:num w:numId="7"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%1)"/>'
		)
	})

	it("makes paragraphs a bulleted list in the chosen glyph", async () => {
		const session = await sessionOf({ body: p("Alpha") + p("Beta"), ...PARTS })

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1, session.state.doc.content.size - 1)))
		expect(session.execute({ type: "list.library", format: "check" })).toBe(true)
		expect(session.snapshot().paragraph.list).toBe("bullet")

		const xml = numberingXml(session)

		expect(xml).toContain('<w:numFmt w:val="bullet"/><w:lvlText w:val=""/>')
		expect(xml).toContain('<w:rFonts w:ascii="Wingdings" w:hAnsi="Wingdings" w:hint="default"/>')
	})

	it("numbers headings at their outline levels with a multilevel list", async () => {
		const session = await sessionOf({
			body: p("Chapter", '<w:pStyle w:val="Heading1"/>') + p("Section", '<w:pStyle w:val="Heading2"/>') + p("Body"),
			...PARTS
		})

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1, session.state.doc.content.size - 1)))
		expect(session.execute({ type: "list.library", format: "outlineDecimal" })).toBe(true)

		const levels: unknown[] = []

		session.state.doc.forEach(node => levels.push(node.attrs["ilvl"]))
		expect(levels).toEqual([0, 1, 0])
		// Headings keep their styles.
		expect(session.state.doc.child(0).attrs["styleId"]).toBe("Heading1")
		expect(numberingXml(session)).toContain(
			'<w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2.%3."/>'
		)
	})

	it("defines Word's levels for every library format", () => {
		expect(listLevel({ kind: "numbered", library: { id: "outlineParen", level: 0 } }, 3).text).toBe("(%4)")
		expect(listLevel({ kind: "numbered", library: { id: "upperRomanPeriod", level: 1 } }, 1)).toMatchObject({
			format: "upperRoman",
			text: "%2.",
			jc: "right"
		})
		// A one-level format leaves the other levels Word's defaults.
		expect(listLevel({ kind: "numbered", library: { id: "upperRomanPeriod", level: 1 } }, 0).format).toBe("decimal")
		expect(abstractNumbering(new Names("w", ""), 4, { kind: "bullet", library: { id: "dash", level: 0 } })).toContain(
			'<w:lvlText w:val="–"/>'
		)
	})
})

describe("docx defined list formats", () => {
	it("applies a defined number format at the item's level, its %1 the level's number", async () => {
		const session = await sessionOf({ body: OUTLINE, ...PARTS })

		caretIn(session, 2)
		expect(session.execute({ type: "list.define", levels: [{ format: "upperLetter", text: "(%1)", start: 2, jc: "center" }] })).toBe(
			true
		)

		const id = numIds(session)[0] ?? 0

		expect(id).toBeLessThan(0)
		expect(numberingXml(session)).toContain(
			'<w:lvlOverride w:ilvl="1"><w:lvl w:ilvl="1"><w:start w:val="2"/><w:numFmt w:val="upperLetter"/><w:lvlText w:val="(%2)"/><w:lvlJc w:val="center"/><w:pPr><w:ind w:left="1440" w:hanging="360"/></w:pPr></w:lvl></w:lvlOverride>'
		)
	})

	it("makes paragraphs a bulleted list in a character of the user's", async () => {
		const session = await sessionOf({ body: p("Alpha") + p("Beta"), ...PARTS })

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1, session.state.doc.content.size - 1)))
		expect(session.execute({ type: "list.define", levels: [{ format: "bullet", text: "★", start: 1, jc: "left" }] })).toBe(true)
		expect(session.snapshot().paragraph.list).toBe("bullet")
		expect(numberingXml(session)).toContain('<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="★"/>')
	})

	it("numbers headings at their outline levels with a defined multilevel list, alike on both views", async () => {
		const levels = Array.from({ length: 9 }, (_, k): DocxListLevelDefinition => ({
			format: k === 1 ? "lowerRoman" : "decimal",
			text: k === 1 ? "%1-%2" : `Part %${String(k + 1)}:`,
			start: k === 0 ? 4 : 1,
			jc: "left",
			left: 360 * (k + 1),
			hanging: 360
		}))
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					p("Chapter", '<w:pStyle w:val="Heading1"/>') +
					p("Section", '<w:pStyle w:val="Heading2"/>') +
					p("Section two", '<w:pStyle w:val="Heading2"/>') +
					p("Chapter two", '<w:pStyle w:val="Heading1"/>'),
				...PARTS
			})
		)
		const session = editor.body.session

		await settleAll(editor)
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1, session.state.doc.content.size - 1)))
		expect(await editor.execute({ type: "list.define", levels })).toBe(true)
		await settleAll(editor)

		const shown = markers(editor)

		expect(shown.pages).toEqual(["Part 4:", "4-i", "4-ii", "Part 5:"])
		expect(shown.reflow).toEqual(shown.pages)
		expect(numberingXml(session)).toContain(
			'<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerRoman"/><w:lvlText w:val="%1-%2"/>'
		)
	})

	it("previews a definition's markers", () => {
		const one = [{ format: "lowerRoman", text: "(%1)", start: 2, jc: "left" }] as const

		expect(docxListMarkerSample(one, 0, 0)).toBe("(ii)")
		expect(docxListMarkerSample(one, 0, 2)).toBe("(iv)")
		expect(docxListMarkerSample([{ format: "bullet", text: "★", start: 1, jc: "left" }], 0, 3)).toBe("★")

		const outline = [
			{ format: "upperLetter", text: "%1.", start: 1, jc: "left" },
			{ format: "decimal", text: "%1.%2", start: 3, jc: "left" }
		] as const

		expect(docxListMarkerSample(outline, 1, 1)).toBe("A.4")
	})

	it("tells the number the item at the caret shows", async () => {
		const { editor } = await pagedEditor(buildDocx({ body: TWO_LISTS, ...PARTS }))
		const session = editor.body.session

		await settleAll(editor)
		caretIn(session, 2)
		expect(listValueAtCaret(editor)).toBe(3)
		expect(await editor.execute({ type: "list.restart", value: 7 })).toBe(true)
		await settleAll(editor)
		caretIn(session, 3)
		expect(listValueAtCaret(editor)).toBe(8)
		caretIn(session, 4)
		expect(listValueAtCaret(editor)).toBeUndefined()
		caretIn(session, 6)
		expect(listValueAtCaret(editor)).toBe(2)
	})
})

describe("numbers in the reflowed view of what the pages do not show", () => {
	const CHANGE = 'w:id="9" w:author="A" w:date="2024-01-01T00:00:00Z"'
	const tracked = (kind: "del" | "ins", content: string): string => `<w:${kind} ${CHANGE}>${content}</w:${kind}>`
	const cell = (content: string, tcPr = ""): string => `<w:tc>${tcPr === "" ? "" : `<w:tcPr>${tcPr}</w:tcPr>`}${content}</w:tc>`
	const row = (cells: string, change?: "del" | "ins"): string =>
		`<w:tr>${change === undefined ? "" : `<w:trPr><w:${change} ${CHANGE}/></w:trPr>`}${cells}</w:tr>`
	const table = (rows: readonly string[]): string =>
		`<w:tbl><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>${rows.join("")}</w:tbl>`
	const control = (content: string): string => `<w:sdt><w:sdtPr><w:richText/></w:sdtPr><w:sdtContent>${content}</w:sdtContent></w:sdt>`
	const LIST = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>'
	const reference = (id: number, rPr = ""): string =>
		`<w:r>${rPr === "" ? "" : `<w:rPr>${rPr}</w:rPr>`}<w:footnoteReference w:id="${String(id)}"/></w:r>`
	const FOOTNOTES = [1, 2, 3, 4, 5].map(id => `<w:footnote w:id="${String(id)}">${p(`Note ${String(id)}`)}</w:footnote>`).join("")

	// Each paragraph's list marker and each note reference's number, on the pages and as counted (those of the
	// top-level blocks from `from` on).
	function numbers(editor: PagedEditor, counters: StoryCounters, from = 0): { pages: string[]; reflow: string[] } {
		const session = editor.body.session
		const doc = session.state.doc
		const counted = new Map<number, string>()
		const pages: string[] = []
		const reflow: string[] = []

		counters.count(
			session,
			doc,
			from,
			doc.childCount,
			index => editor.body.edits.starts[index] ?? doc.content.size,
			(pos, text) => counted.set(pos, text),
			(pos, text) => counted.set(pos, text)
		)

		doc.descendants((node, pos) => {
			const name = node.type.name

			if (name !== "paragraph" && name !== "note_ref") return

			const at = name === "paragraph" ? pos + 1 : pos

			pages.push(name === "paragraph" ? editor.geometry.markerText(at).replace(/\t$/u, "") : editor.geometry.atomText(at))
			reflow.push(counted.get(at) ?? "")
		})

		return { pages, reflow }
	}

	for (const extra of [0, 80])
		it(`passes over the rows and cells the view hides, in a table of ${String(extra + 5)} rows`, async () => {
			const { editor } = await pagedEditor(
				buildDocx({
					body:
						item(2, "Before") +
						table([
							row(cell(item(2, "Kept")) + cell(p(""))),
							row(cell(item(2, "Deleted")) + cell(p("")), "del"),
							row(cell(item(2, "Inserted")) + cell(p("")), "ins"),
							row(
								cell(item(2, "Cell deleted"), `<w:cellDel ${CHANGE}/>`) +
									cell(item(2, "Cell inserted"), `<w:cellIns ${CHANGE}/>`)
							),
							...Array.from({ length: extra }, (_, k) => row(cell(item(2, `Row ${String(k)}`)) + cell(p("")))),
							row(cell(item(2, "Last")) + cell(p("")))
						]) +
						item(2, "After"),
					...PARTS
				})
			)
			const session = editor.body.session
			const counters = new StoryCounters(editor, session)

			for (const [view, last] of [
				[RevisionView.Markup, 8],
				[RevisionView.Final, 6],
				[RevisionView.Original, 6]
			] as const) {
				editor.setView(view)
				await settleAll(editor)
				counters.invalidate(-1)

				const { pages, reflow } = numbers(editor, counters)

				expect(reflow).toEqual(pages)
				expect(reflow.at(-1)).toBe(`${String(last + extra)}.`)
				// From after the table: a long one is passed over from the state kept after its rows.
				expect(numbers(editor, counters, session.state.doc.childCount - 1).reflow.at(-1)).toBe(`${String(last + extra)}.`)
				caretIn(session, 2)
				expect(listValueAtCaret(editor)).toBe(last + extra)
			}
		})

	it("passes over note references the view hides, and hidden ones unless hidden text is shown", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					`<w:p><w:r><w:t>Text</w:t></w:r>${reference(1)}${tracked("del", reference(2))}${tracked("ins", reference(3))}` +
					`${reference(4, "<w:vanish/>")}${reference(5)}</w:p>`,
				footnotes: FOOTNOTES
			})
		)
		const counters = new StoryCounters(editor, editor.body.session)
		const check = async (expected: readonly string[]): Promise<void> => {
			await settleAll(editor)
			counters.invalidate(-1)

			const { pages, reflow } = numbers(editor, counters)

			expect(reflow).toEqual(pages)
			expect(reflow.slice(1)).toEqual(expected)
		}

		editor.setView(RevisionView.Markup)
		await check(["1", "2", "3", "", "4"])
		editor.setView(RevisionView.Final)
		await check(["1", "", "2", "", "3"])
		editor.setView(RevisionView.Original)
		await check(["1", "2", "", "", "3"])
		editor.setFormattingMarks(true)
		await check(["1", "2", "", "3", "4"])
	})

	it("joins no paragraphs across a section break", async () => {
		const deleted = `<w:rPr><w:del ${CHANGE}/></w:rPr>`
		const vanished = "<w:rPr><w:vanish/></w:rPr>"
		const next = item(2, "Next") + item(2, "Last")

		for (const [body, expected] of [
			[p("End", `${LIST}${deleted}<w:sectPr/>`) + next, ["1.", "2.", "3."]],
			// The break at the end of a control (of nested ones), its paragraph numbered or not.
			[control(p("End", `${LIST}${deleted}<w:sectPr/>`)) + next, ["1.", "2.", "3."]],
			[control(p("End", `${deleted}<w:sectPr/>`)) + next, ["", "1.", "2."]],
			[control(p("End", `${vanished}<w:sectPr/>`)) + next, ["", "1.", "2."]],
			[control(p("Cover") + control(p("End", `${deleted}<w:sectPr/>`))) + next, ["", "", "1.", "2."]],
			// The break inside a control.
			[control(p("End", `${LIST}${deleted}<w:sectPr/>`) + item(2, "Inside")) + next, ["1.", "2.", "3.", "4."]]
		] as const) {
			const { editor } = await pagedEditor(buildDocx({ body, ...PARTS }))

			editor.setView(RevisionView.Final)
			await settleAll(editor)

			const { pages, reflow } = numbers(editor, new StoryCounters(editor, editor.body.session))

			expect(reflow).toEqual(pages)
			expect(reflow).toEqual(expected)
		}
	})

	it("reads of a control that holds no number only its last paragraph", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body: control(Array.from({ length: 50 }, (_, k) => p(`Paragraph ${String(k)}`)).join("")) + item(2, "After"),
				...PARTS
			})
		)
		const session = editor.body.session
		const counters = new StoryCounters(editor, session)

		numbers(editor, counters)

		const read = vi.spyOn(session.formats, "paragraph")

		expect(numbers(editor, counters).reflow.at(-1)).toBe("1.")
		expect(read.mock.calls.length).toBeLessThan(5)
		read.mockRestore()
	})

	it("joins paragraphs across the edges of content controls, and not across a table", async () => {
		const deleted = `<w:rPr><w:del ${CHANGE}/></w:rPr>`
		const inserted = `<w:rPr><w:ins ${CHANGE}/></w:rPr>`
		const vanished = "<w:rPr><w:vanish/></w:rPr>"
		const { editor } = await pagedEditor(
			buildDocx({
				body: [deleted, inserted, vanished]
					.map(
						mark =>
							// Into a control, out of one, out of one that holds no number, and through nested ones.
							p("Before", LIST + mark) +
							control(p("Inside", LIST) + p("Last inside", LIST + mark)) +
							p("After", LIST) +
							control(p("Plain", mark)) +
							p("After plain", LIST) +
							control(control(p("Nested", LIST + mark)) + control(p("Beside", mark))) +
							p("After nested", LIST) +
							p("Before the table", LIST + mark) +
							table([row(cell(p("In the cell", LIST + mark) + control(p("In its control", LIST))) + cell(p("")))]) +
							p("After the table", LIST)
					)
					.join(""),
				...PARTS
			})
		)
		const counters = new StoryCounters(editor, editor.body.session)

		for (const [view, last] of [
			[RevisionView.Markup, 28],
			[RevisionView.Final, 23],
			[RevisionView.Original, 23]
		] as const) {
			editor.setView(view)
			await settleAll(editor)
			counters.invalidate(-1)

			const { pages, reflow } = numbers(editor, counters)

			expect(reflow).toEqual(pages)
			expect(reflow.at(-1)).toBe(`${String(last)}.`)
		}
	})

	it("numbers a paragraph whose mark is hidden on its own, and shows a hidden marker, while hidden text is shown", async () => {
		const hiddenMark = "<w:rPr><w:vanish/></w:rPr>"
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					`<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>${hiddenMark}</w:pPr><w:r><w:t>One</w:t></w:r></w:p>` +
					item(2, "Two") +
					item(7, "Marker hidden") +
					item(2, "Three"),
				parts: [STYLES, HIDDEN_MARKER_NUMBERING],
				relationships: PARTS.relationships
			})
		)

		await settleAll(editor)

		const hidden = markers(editor)

		expect(hidden.reflow).toEqual(hidden.pages)
		editor.setFormattingMarks(true)
		await settleAll(editor)

		const shown = markers(editor)

		expect(shown.reflow).toEqual(shown.pages)
		expect(shown.reflow).toEqual(["1.", "2.", "1.", "3."])
	})
})

describe("docx list commands on the pages and in the reflowed view", () => {
	it("numbers as the new definitions say, alike on both", async () => {
		const { editor } = await pagedEditor(buildDocx({ body: TWO_LISTS, ...PARTS }))
		const session = editor.body.session

		await settleAll(editor)
		caretIn(session, 2)
		expect(await editor.execute({ type: "list.restart", value: 7 })).toBe(true)
		await settleAll(editor)

		let shown = markers(editor)

		expect(shown.pages).toEqual(["1.", "2.", "7.", "8.", "", "1.", "2."])
		expect(shown.reflow).toEqual(shown.pages)

		caretIn(session, 5)
		expect(await editor.execute({ type: "list.library", format: "upperLetterPeriod" })).toBe(true)
		await settleAll(editor)
		shown = markers(editor)
		expect(shown.pages).toEqual(["1.", "2.", "7.", "8.", "", "A.", "B."])
		expect(shown.reflow).toEqual(shown.pages)
	})

	it("restarts at 1 a list whose level starts at another number", async () => {
		const body = item(6, "One") + item(6, "Two") + item(6, "Three")

		for (const [index, expected] of [
			[0, ["1.", "2.", "3."]],
			[1, ["3.", "1.", "2."]]
		] as const) {
			const { editor } = await pagedEditor(buildDocx({ body, ...PARTS }))

			await settleAll(editor)
			expect(markers(editor).pages).toEqual(["3.", "4.", "5."])
			caretIn(editor.body.session, index)
			expect(await editor.execute({ type: "list.restart" })).toBe(true)
			await settleAll(editor)

			const shown = markers(editor)

			expect(shown.pages).toEqual(expected)
			expect(shown.reflow).toEqual(shown.pages)
			editor.dispose()
		}
	})

	it("restarts at 1 a list made from a typed number", async () => {
		for (const [index, expected] of [
			[0, ["1.", "2."]],
			[1, ["3.", "1."]]
		] as const) {
			const { editor } = await pagedEditor(buildDocx({ body: p(""), ...PARTS }))
			const session = editor.body.session

			await settleAll(editor)
			caretIn(session, 0)
			for (const char of "3. One") session.dispatch(session.state.tr.insertText(char))
			session.dispatch(session.state.tr.split(session.state.selection.from))
			await settleAll(editor)
			expect(markers(editor).pages).toEqual(["3.", "4."])
			caretIn(session, index)
			expect(await editor.execute({ type: "list.restart" })).toBe(true)
			await settleAll(editor)

			const shown = markers(editor)

			expect(shown.pages).toEqual(expected)
			expect(shown.reflow).toEqual(shown.pages)
			editor.dispose()
		}
	})

	it("counts a level restarted in a document's list on with the list's other levels", async () => {
		const { editor } = await pagedEditor(buildDocx({ body: OUTLINE, ...PARTS }))

		await settleAll(editor)
		caretIn(editor.body.session, 3)
		expect(await editor.execute({ type: "list.restart", value: 5 })).toBe(true)
		await settleAll(editor)

		const shown = markers(editor)

		expect(shown.pages).toEqual(["1.", "2.", "2.1.", "2.5.", "3."])
		expect(shown.reflow).toEqual(shown.pages)
	})

	it("counts a level restarted in a list the editor made on with its other levels", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					p("One") +
					p("Two") +
					p("Sub", '<w:pStyle w:val="Heading2"/>') +
					p("Sub two", '<w:pStyle w:val="Heading2"/>') +
					p("Three"),
				...PARTS
			})
		)
		const session = editor.body.session

		await settleAll(editor)
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1, session.state.doc.content.size - 1)))
		expect(await editor.execute({ type: "list.library", format: "outlineDecimal" })).toBe(true)
		await settleAll(editor)
		caretIn(session, 3)
		expect(await editor.execute({ type: "list.restart", value: 5 })).toBe(true)
		await settleAll(editor)

		const shown = markers(editor)

		expect(shown.pages).toEqual(["1.", "2.", "2.1.", "2.5.", "3."])
		expect(shown.reflow).toEqual(shown.pages)
	})

	it("formats one level of a document's list and keeps its others", async () => {
		const { editor } = await pagedEditor(buildDocx({ body: OUTLINE, ...PARTS }))

		await settleAll(editor)
		caretIn(editor.body.session, 2)
		expect(await editor.execute({ type: "list.library", format: "lowerRomanPeriod" })).toBe(true)
		await settleAll(editor)

		const shown = markers(editor)

		expect(shown.pages).toEqual(["1.", "2.", "i.", "ii.", "3."])
		expect(shown.reflow).toEqual(shown.pages)
	})

	it("numbers a list started on a definition as the pages do, from its restart", async () => {
		// The document's only numbered definition starts at 3.
		const numbering = NUMBERING_PART(
			'<w:abstractNum w:abstractNumId="4"><w:lvl w:ilvl="0"><w:start w:val="3"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
				'<w:num w:numId="6"><w:abstractNumId w:val="4"/></w:num>'
		)
		const { editor } = await pagedEditor(
			buildDocx({ body: item(6, "Listed") + p("Between") + p("Plain"), ...PARTS, parts: [STYLES, numbering] })
		)
		const session = editor.body.session

		await settleAll(editor)
		caretIn(session, 2)
		expect(await editor.execute({ type: "list.numbered" })).toBe(true)
		await settleAll(editor)

		const shown = markers(editor)

		expect(shown.pages).toEqual(["3.", "", "1."])
		expect(shown.reflow).toEqual(shown.pages)
	})
})

describe("RTF list restarts", () => {
	it("writes a restarted list as a list of its own starting at the number set", async () => {
		const rtf = latin1(
			"{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\froman Times New Roman;}}" +
				"{\\*\\listtable{\\list\\listtemplateid1{\\listlevel\\levelnfc0\\levelnfcn0\\leveljc0\\leveljcn0\\levelfollow0\\levelstartat1" +
				"{\\leveltext\\'02\\'00.;}{\\levelnumbers\\'01;}\\fi-360\\li720}\\listid1}}" +
				"{\\*\\listoverridetable{\\listoverride\\listid1\\listoverridecount0\\ls1}}" +
				"\\pard\\plain\\ls1\\fi-360\\li720 Item one of the list\\par\n" +
				"\\pard\\plain\\ls1\\fi-360\\li720 Item two of the list\\par\n" +
				"\\pard\\plain\\ls1\\fi-360\\li720 Item three of the list\\par\n}"
		)
		const editing = await editRtf(rtf)
		const session = editing.session
		const second = paragraphs(session.state.doc)[1]

		if (second === undefined) throw new Error("no paragraph")

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, second.pos + 1)))
		expect(session.execute({ type: "list.restart", value: 5 })).toBe(true)

		const out = new TextDecoder("latin1").decode((await saveRtf(editing)).bytes)

		expect(out).toContain("\\listoverridestartat\\levelstartat5")

		const read = await readRtf(latin1(out))

		expect(read.ok).toBe(true)
	})

	it("writes a list restarted at a sub-level as an override of the same list", async () => {
		const rtf = latin1(
			"{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\froman Times New Roman;}}" +
				"{\\*\\listtable{\\list\\listtemplateid1" +
				"{\\listlevel\\levelnfc0\\levelnfcn0\\leveljc0\\leveljcn0\\levelfollow0\\levelstartat1{\\leveltext\\'02\\'00.;}{\\levelnumbers\\'01;}\\fi-360\\li720}" +
				"{\\listlevel\\levelnfc0\\levelnfcn0\\leveljc0\\leveljcn0\\levelfollow0\\levelstartat1{\\leveltext\\'04\\'00.\\'01.;}{\\levelnumbers\\'01\\'03;}\\fi-360\\li1440}" +
				"\\listid1}}" +
				"{\\*\\listoverridetable{\\listoverride\\listid1\\listoverridecount0\\ls1}}" +
				"\\pard\\plain\\ls1\\ilvl0\\fi-360\\li720 Item one of the list\\par\n" +
				"\\pard\\plain\\ls1\\ilvl1\\fi-360\\li1440 Item one of the sub-list\\par\n" +
				"\\pard\\plain\\ls1\\ilvl1\\fi-360\\li1440 Item two of the sub-list\\par\n" +
				"\\pard\\plain\\ls1\\ilvl0\\fi-360\\li720 Item two of the list\\par\n}"
		)
		const editing = await editRtf(rtf)
		const session = editing.session
		const third = paragraphs(session.state.doc)[2]

		if (third === undefined) throw new Error("no paragraph")

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, third.pos + 1)))
		expect(session.execute({ type: "list.restart", value: 5 })).toBe(true)

		const out = new TextDecoder("latin1").decode((await saveRtf(editing)).bytes)

		// No list of its own: an override of the source's, restarting level 1.
		expect(out.match(/\\listtemplateid/g)?.length).toBe(1)
		expect(out).toContain(
			"{\\listoverride\\listid1\\listoverridecount9{\\lfolevel}{\\lfolevel\\listoverridestartat\\levelstartat5}{\\lfolevel}"
		)

		const read = await readRtf(latin1(out))

		expect(read.ok).toBe(true)
	})

	it("writes a one-level format as a level override that reads back with that level", async () => {
		const rtf = latin1(
			"{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\froman Times New Roman;}}" +
				"{\\*\\listtable{\\list\\listtemplateid1{\\listlevel\\levelnfc0\\levelnfcn0\\leveljc0\\leveljcn0\\levelfollow0\\levelstartat1" +
				"{\\leveltext\\'02\\'00.;}{\\levelnumbers\\'01;}\\fi-360\\li720}\\listid1}}" +
				"{\\*\\listoverridetable{\\listoverride\\listid1\\listoverridecount0\\ls1}}" +
				"\\pard\\plain\\ls1\\fi-360\\li720 Item one of the list\\par\n" +
				"\\pard\\plain\\ls1\\fi-360\\li720 Item two of the list\\par\n}"
		)
		const editing = await editRtf(rtf)
		const session = editing.session
		const first = paragraphs(session.state.doc)[0]

		if (first === undefined) throw new Error("no paragraph")

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, first.pos + 1)))
		expect(session.execute({ type: "list.library", format: "lowerLetterParen" })).toBe(true)

		// The save's read-back compares the list's levels, the redefined one included.
		const out = new TextDecoder("latin1").decode((await saveRtf(editing)).bytes)

		expect(out).toMatch(/\\lfolevel\\listoverrideformat\{\\listlevel\\levelnfc4\\/u)

		const read = await readRtf(latin1(out))

		expect(read.ok).toBe(true)
	})

	it("writes a defined format that reads back with that level", async () => {
		const rtf = latin1(
			"{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\froman Times New Roman;}}" +
				"{\\*\\listtable{\\list\\listtemplateid1{\\listlevel\\levelnfc0\\levelnfcn0\\leveljc0\\leveljcn0\\levelfollow0\\levelstartat1" +
				"{\\leveltext\\'02\\'00.;}{\\levelnumbers\\'01;}\\fi-360\\li720}\\listid1}}" +
				"{\\*\\listoverridetable{\\listoverride\\listid1\\listoverridecount0\\ls1}}" +
				"\\pard\\plain\\ls1\\fi-360\\li720 Item one of the list\\par\n" +
				"\\pard\\plain\\ls1\\fi-360\\li720 Item two of the list\\par\n}"
		)
		const editing = await editRtf(rtf)
		const session = editing.session
		const first = paragraphs(session.state.doc)[0]

		if (first === undefined) throw new Error("no paragraph")

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, first.pos + 1)))
		expect(session.execute({ type: "list.define", levels: [{ format: "upperRoman", text: "<%1>", start: 3, jc: "right" }] })).toBe(true)

		const out = new TextDecoder("latin1").decode((await saveRtf(editing)).bytes)

		expect(out).toMatch(/\\lfolevel\\listoverrideformat\{\\listlevel\\levelnfc1\\/u)

		const read = await readRtf(latin1(out))

		expect(read.ok).toBe(true)
	})
})
