import type { XmlDocument } from "../../xml/index"

// Tables of contents built as paragraphs (a TOC field begun in its first entry and ended in its last, as the
// translator reads an index): the blocks [first, last] each spans, in order. A rewrite pairs the source's entries
// with the edit's within these spans only, so an entry never takes the place of a block outside its index.

// The index elements read as such a TOC field.
export const TOC_INDEXES: ReadonlySet<string> = new Set(["text:table-of-content", "text:illustration-index", "text:table-index"])

interface FieldMarks {
	// A TOC field begins in the paragraph; a field ends in it that began before it (or the TOC it began ends there).
	begins: boolean
	ends: boolean
}

function marksOf(document: XmlDocument, paragraph: number, deleted: boolean): FieldMarks {
	const marks: FieldMarks = { begins: false, ends: false }
	const fields: { code: boolean; instruction: string }[] = []
	let tocDepth = -1
	const walk = (node: number): void => {
		for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) {
			const local = document.localName(at)

			if (local === "fldChar") {
				const type = document.attribute(at, "w:fldCharType")
				const field = fields[fields.length - 1]

				if (type === "begin") fields.push({ code: true, instruction: "" })
				else if (type === "separate" && field !== undefined) {
					field.code = false

					if (/^\s*TOC\b/iu.test(field.instruction) && tocDepth < 0) {
						tocDepth = fields.length
						marks.begins = true
					}
				} else if (type === "end") {
					if (field === undefined) marks.ends = true
					else {
						if (fields.length === tocDepth) marks.ends = true

						fields.pop()
					}
				}
			} else if (local === "instrText" || (deleted && local === "delInstrText")) {
				const field = fields[fields.length - 1]

				if (field?.code === true) field.instruction += document.textContent(at)
			} else if (local !== "pPr" && local !== "rPr" && local !== "t") walk(at)
		}
	}

	walk(paragraph)

	return marks
}

// `deleted`: those whose field a tracked deletion took too.
export function tocSpans(document: XmlDocument, blocks: readonly number[], deleted = false): [number, number][] {
	const spans: [number, number][] = []
	let open = -1

	for (let k = 0; k < blocks.length; k++) {
		const block = blocks[k] ?? -1

		if (document.localName(block) !== "p") continue

		const marks = marksOf(document, block, deleted)

		if (marks.begins) open = k
		if (marks.ends && open >= 0) {
			spans.push([open, k])
			open = -1
		}
	}

	return spans
}
