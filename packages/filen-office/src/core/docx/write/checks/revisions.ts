import { NodeKind, type XmlDocument } from "../../../xml/index"
import { Ns } from "../../model/namespaces"
import { partReader, type PartReader } from "../../model/reader"
import { DocxVerifyError } from "../failure"
import type { CheckedPart, CheckInput, DocxCheck } from "./index"

// Tracked change shapes in rewritten story markup: deleted text (w:delText, w:delInstrText) only inside a
// deletion or a move away, and every revision element the save added (an id the source does not have) with
// a non-empty author, an ISO 8601 date when it has one (or the author and date of a source change: one an edit
// split is repeated under a new id with both as they were), and, for the run wrappers, content. A source change
// that moved with its paragraph mark is written as the source has it, w:id included. A part the save creates has
// new ids throughout: stray deleted text and empty wrappers count against the part it was made from. Unique
// revision ids are counted by gate 2 itself (verify.ts).

const DELETED_TEXT: ReadonlySet<string> = new Set(["delText", "delInstrText"])
const DELETIONS: ReadonlySet<string> = new Set(["del", "moveFrom"])
const RUN_WRAPPERS: ReadonlySet<string> = new Set(["ins", "del", "moveFrom", "moveTo"])
// Containers whose w:ins / w:del mark something (a paragraph mark, a row, a numbering) rather than wrap runs.
const MARKERS_OF: ReadonlySet<string> = new Set(["rPr", "trPr", "numPr", "tcPr"])
// Revision elements: gate 2 counts their w:id as revision:<id> (verify.ts, a range's end shares its start's id),
// and a new one must have an author and a date as above.
export const REVISION_ELEMENTS: ReadonlySet<string> = new Set([
	"ins",
	"del",
	"moveFrom",
	"moveTo",
	"rPrChange",
	"pPrChange",
	"sectPrChange",
	"tblPrChange",
	"trPrChange",
	"tcPrChange",
	"tblGridChange",
	"tblPrExChange",
	"numberingChange",
	"cellIns",
	"cellDel",
	"cellMerge",
	"moveFromRangeStart",
	"moveToRangeStart"
])
// CT_Markup: an id, no author or date.
const UNSTAMPED = "tblGridChange"
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/

function fail(message: string): never {
	throw new DocxVerifyError("content", message)
}

function isW(reader: PartReader, node: number, names: ReadonlySet<string>): boolean {
	return reader.group(node) === Ns.W && names.has(reader.document.localName(node))
}

function insideDeletion(document: XmlDocument, reader: PartReader, node: number): boolean {
	for (let at = document.parent(node); at >= 0; at = document.parent(at)) if (isW(reader, at, DELETIONS)) return true

	return false
}

function strayDeleted(document: XmlDocument, reader: PartReader, node: number): boolean {
	return isW(reader, node, DELETED_TEXT) && !insideDeletion(document, reader, node)
}

function emptyWrapper(document: XmlDocument, reader: PartReader, node: number): boolean {
	const parent = document.parent(node)

	return isW(reader, node, RUN_WRAPPERS) && !(parent >= 0 && isW(reader, parent, MARKERS_OF)) && document.firstChildElement(node) < 0
}

type Fault = typeof strayDeleted

// How often the part that `part` was made from has `fault`: none for a part the package has, whose source markup
// is told by its ids and copies.
function inTemplate(input: CheckInput, part: CheckedPart, fault: Fault): number {
	const document = part.part?.document

	if (document === undefined || input.original.has(part.name)) return 0

	const reader = partReader(document)
	let count = 0

	for (let node = 0; node < document.count; node++)
		if (document.kinds[node] === NodeKind.Element && fault(document, reader, node)) count++

	return count
}

// The w:author and w:date of a revision element as written, either of them missing or not.
function stampOf(reader: PartReader, node: number): string {
	return JSON.stringify([reader.attr(node, Ns.W, "author") ?? null, reader.attr(node, Ns.W, "date") ?? null])
}

const SOURCE_STAMPS = new WeakMap<object, ReadonlySet<string>>()

// Whether a change in the source's story parts has the author and date of revision element `node`: read (once per
// document) only for one that would be refused.
export function stampInSource(input: CheckInput, reader: PartReader, node: number): boolean {
	const model = input.context.model
	let found = SOURCE_STAMPS.get(model)

	if (found === undefined) {
		const stamps = new Set<string>()

		for (const part of model.parts) {
			if (part === undefined) continue

			const document = part.document

			for (let at = 0; at < document.count; at++)
				if (
					document.kinds[at] === NodeKind.Element &&
					isW(part.reader, at, REVISION_ELEMENTS) &&
					document.localName(at) !== UNSTAMPED
				)
					stamps.add(stampOf(part.reader, at))
		}

		found = stamps
		SOURCE_STAMPS.set(model, found)
	}

	return found.has(stampOf(reader, node))
}

function storyPart(input: CheckInput, part: CheckedPart): void {
	const document = part.document
	const reader = partReader(document)
	// How many of each fault may still be met, read when the first is.
	let strays: number | undefined
	let empties: number | undefined

	for (let node = 0; node < document.count; node++) {
		if (document.kinds[node] !== NodeKind.Element || reader.group(node) !== Ns.W) continue

		const local = document.localName(node)

		if (DELETED_TEXT.has(local)) {
			if (strayDeleted(document, reader, node)) {
				strays = (strays ?? inTemplate(input, part, strayDeleted)) - 1

				if (strays < 0) fail(`${part.name}: w:${local} outside a deletion`)
			}

			continue
		}

		if (!REVISION_ELEMENTS.has(local)) continue

		const id = reader.attr(node, Ns.W, "id")

		// What the source has is checked where it came from.
		if (id === undefined || input.source(`revision:${id}`) > 0) continue

		if (local !== UNSTAMPED && (reader.attr(node, Ns.W, "author") ?? "") === "" && !stampInSource(input, reader, node))
			fail(`${part.name}: a new w:${local} has no author`)

		const date = reader.attr(node, Ns.W, "date")

		if (date !== undefined && !ISO_DATE.test(date) && !stampInSource(input, reader, node))
			fail(`${part.name}: a new w:${local} has the date ${date}`)

		if (emptyWrapper(document, reader, node)) {
			empties = (empties ?? inTemplate(input, part, emptyWrapper)) - 1

			if (empties < 0) fail(`${part.name}: a new w:${local} holds nothing`)
		}
	}
}

export const revisionChecks: readonly DocxCheck[] = [
	{
		part(input, part) {
			if (part.part !== undefined) storyPart(input, part)
		}
	}
]
