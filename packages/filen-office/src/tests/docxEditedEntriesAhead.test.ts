import type { Node } from "prosemirror-model"
import { describe, expect, it } from "vitest"
import { REF_SPAN, refItem, refPart } from "../core/docx/layout/edits"
import { buildDocx, p } from "./docxSynthetic"
import { editedLayout, pageDigest, savedDigest } from "./pagedFixtures"

// While editing, a page snapshot looks up the list markers and note numbers of its blocks ahead unless an edited
// block stands for one of them (its entries are then keyed under its source's, anywhere): the edits tell which
// source blocks edited blocks stand for.

const NUMBERING =
	'<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'
const ITEM = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'

// A numbered list over several pages.
const LIST = buildDocx({
	body: Array.from({ length: 60 }, (_, k) => p(`item ${String(k)} ${"lorem ipsum ".repeat(30)}`, ITEM)).join(""),
	parts: [
		{
			name: "word/numbering.xml",
			contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml",
			data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${NUMBERING}</w:numbering>`
		}
	],
	relationships: [{ id: "rIdN1", type: "numbering", target: "numbering.xml" }]
})

function paragraphPos(doc: Node, index: number): number {
	let found = -1

	doc.forEach((_node, offset, k) => {
		if (k === index) found = offset
	})

	return found
}

describe("entries ahead while editing", () => {
	it("tells the source blocks edited blocks stand for, and numbers the list as a fresh layout does", async () => {
		const edited = await editedLayout(LIST)
		const part = edited.story.part.index

		expect(edited.layout.pages.length).toBeGreaterThan(3)
		// An editing session before any edit: no block stands for another.
		expect(edited.edits.sourcesWithin(part, 0, REF_SPAN)).toBe(false)

		await edited.edit(edited.session.state.tr.insertText("zzq ", paragraphPos(edited.session.state.doc, 30) + 2))

		const bases = [...edited.edits.overlayRecords()].map(record => record.base).filter(base => base >= 0)

		expect(bases.length).toBe(1)

		const base = bases[0] ?? -1

		expect(refPart(base)).toBe(part)

		const item = refItem(base)

		expect(edited.edits.sourcesWithin(part, item, item + 1)).toBe(true)
		expect(edited.edits.sourcesWithin(part, 0, item)).toBe(false)
		expect(edited.edits.sourcesWithin(part, item + 1, REF_SPAN)).toBe(false)
		expect(edited.edits.sourcesWithin(part + 1, item, item + 1)).toBe(false)

		// Typed again: the record the first edit wrote is dropped for the new one.
		await edited.edit(edited.session.state.tr.insertText("xyw ", paragraphPos(edited.session.state.doc, 30) + 2))

		expect(edited.edits.sourcesWithin(part, item, item + 1)).toBe(true)
		expect([...edited.edits.overlayRecords()].filter(record => record.base >= 0)).toHaveLength(1)

		const shown = pageDigest(edited.layout)

		expect(shown.join("\n")).toContain("xyw zzq")
		expect(shown).toEqual(await savedDigest(await edited.save()))
	})
})
