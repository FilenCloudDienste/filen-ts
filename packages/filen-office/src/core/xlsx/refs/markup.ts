import { XmlEditor, XmlError, parseXml, type Markup, type XmlDocument } from "../../xml/index"
import type { SheetRange } from "../../sheet/protocol"
import { preimageCell, shiftIndex, type AxisShift } from "./axis"
import type { BandRule } from "./bandRules"
import { refuse, type RefConstruct } from "./catalogue"
import type { FormulaShift } from "./formulas"
import { formatSqref, listPieces, parseRef, parseSqref, shiftRangeList, shiftRanges, topLeft } from "./sqref"

// What one sheet's (or part's) rewrite needs: the edit as it applies here, and where to report.
export interface RefJob {
	// The sheet the markup belongs to (unqualified references point into it); null for a workbook-level part.
	readonly own: string | null
	// Set when positions on this sheet move.
	readonly shift: AxisShift | null
	readonly formulas: FormulaShift
	// The sheet's relationship ids of the pivot tables the edit removes (their views' pivot selections go).
	readonly removedPivots?: ReadonlySet<string>
	// The targets of the sheet's relationships by id (linkTargets); absent where there are no links.
	readonly linkTargets?: ReadonlyMap<string, string>
	// A link's location that is a sheet's name alone, which holds no reference, as it is after the edit; null for any
	// other. Set where links may name a sheet so (an OpenDocument spreadsheet).
	readonly sheetLocation?: (location: string) => string | null
	touch(construct: RefConstruct): void
}

// Edits recorded first and applied at serialize: a rule may drop an element after another rule edited inside it
// (a sort state losing its last condition), and an edit inside a removed element is then simply not made.
export class Edits {
	private readonly document: XmlDocument
	private readonly removed = new Set<number>()
	private readonly ops: { readonly node: number; readonly apply: (editor: XmlEditor) => void }[] = []

	constructor(document: XmlDocument) {
		this.document = document
	}

	get changed(): boolean {
		return this.ops.length > 0 || this.removed.size > 0
	}

	setAttribute(node: number, name: string, value: string): void {
		this.ops.push({ node, apply: editor => editor.setAttribute(node, name, value) })
	}

	removeAttribute(node: number, name: string): void {
		this.ops.push({ node, apply: editor => editor.removeAttribute(node, name) })
	}

	setText(node: number, text: string): void {
		this.ops.push({ node, apply: editor => editor.setText(node, text) })
	}

	insertAfter(node: number, markup: Markup): void {
		this.ops.push({ node, apply: editor => editor.insertAfter(node, markup) })
	}

	prepend(node: number, markup: Markup): void {
		this.ops.push({ node, apply: editor => editor.prepend(node, markup) })
	}

	remove(node: number): void {
		this.removed.add(node)
	}

	private inside(node: number, self: boolean): boolean {
		for (let at = self ? node : this.document.parent(node); at >= 0; at = this.document.parent(at))
			if (this.removed.has(at)) return true

		return false
	}

	serialize(): Uint8Array {
		const editor = new XmlEditor(this.document)

		for (const node of this.removed) if (!this.inside(node, false)) editor.remove(node)
		for (const op of this.ops) if (!this.inside(op.node, true)) op.apply(editor)

		return editor.serialize()
	}
}

export interface Edited {
	readonly document: XmlDocument
	readonly editor: Edits
}

// Parses markup for an edit; markup that does not read refuses the edit (`what` names it).
export function editMarkup(bytes: Uint8Array, what: string): Edited {
	try {
		const document = parseXml(bytes)

		return { document, editor: new Edits(document) }
	} catch (error) {
		if (error instanceof XmlError) refuse("structureLocked", `${what}: malformed`)

		throw error
	}
}

export function childElements(document: XmlDocument, node: number): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) out.push(child)

	return out
}

export function childByLocal(document: XmlDocument, node: number, local: string): number {
	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (document.localName(child) === local) return child

	return -1
}

// Every element below `node` (itself included), in document order.
export function* descendants(document: XmlDocument, node: number): Generator<number> {
	yield node

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		yield* descendants(document, child)
}

// Formulas written relative to a range list's top-left cell (the rectangle around its ranges: conditional formats,
// validations) are written again for the cell that is the top-left after the edit: `rows`/`cols` from the old
// top-left (`from`) to where that cell was. Where cells were shifted in a band, only some of the ranges' cells or of
// what they read may have moved: they are written as is right for most (BandRule).
export type RangeAnchor =
	| {
			readonly from: { readonly row: number; readonly col: number }
			readonly rows: number
			readonly cols: number
	  }
	| BandRule

// A range list attribute (sqref) moved. Returns the moved ranges (empty: all deleted) and the anchor move, or null
// when the attribute is absent. Unreadable lists refuse. `mode`: how the list follows cells shifted in a band
// (shiftRangeList).
export function shiftSqrefAttribute(
	edited: Edited,
	node: number,
	name: string,
	job: RefJob,
	construct: RefConstruct,
	mode: "list" | "cells" = "list"
): { ranges: readonly SheetRange[]; anchor: RangeAnchor } | null {
	const text = edited.document.attribute(node, name)

	if (text === undefined) return null

	return shiftSqrefText(text, job, construct, next => edited.editor.setAttribute(node, name, next), mode)
}

export function shiftSqrefText(
	text: string,
	job: RefJob,
	construct: RefConstruct,
	write: (next: string) => void,
	mode: "list" | "cells" = "list"
): { ranges: readonly SheetRange[]; anchor: RangeAnchor } {
	const ranges = parseSqref(text)

	if (ranges === null) refuse("structureLocked", `${construct}: range "${text}"`)

	const before = topLeft(ranges)
	const { op } = job.formulas
	const banded = ranges.length > 0 && op.kind === "axis" && op.shift.band !== undefined ? op.shift : null
	const still: RangeAnchor =
		banded === null ? { from: before, rows: 0, cols: 0 } : { shift: banded, moves: false, pieces: ranges, from: before, to: before }

	if (job.shift === null || ranges.length === 0) return { ranges, anchor: still }

	const next = shiftRangeList(ranges, job.shift, mode)

	if (next !== ranges) {
		job.touch(construct)

		if (next.length > 0) write(formatSqref(next))
	}

	if (next.length === 0) return { ranges: next, anchor: still }

	const after = topLeft(next)

	if (banded !== null)
		return {
			ranges: next,
			anchor: { shift: banded, moves: true, pieces: listPieces(ranges, banded, mode), from: before, to: after }
		}

	// The cell now at the new top-left was at its preimage before; a new one was nowhere.
	const preimage = preimageCell(after.row, after.col, job.shift)
	const was = preimage.row < 0 || preimage.col < 0 ? after : preimage

	return { ranges: next, anchor: { from: before, rows: was.row - before.row, cols: was.col - before.col } }
}

// A single range attribute (ref) moved: false when the range was deleted (the caller drops the element), true
// otherwise (also when absent).
export function shiftRefAttribute(edited: Edited, node: number, name: string, job: RefJob, construct: RefConstruct): boolean {
	const text = edited.document.attribute(node, name)

	if (text === undefined || job.shift === null) return true

	const range = parseRef(text)

	if (range === null) refuse("structureLocked", `${construct}: range "${text}"`)

	const next = shiftRanges([range], job.shift)

	if (next.length === 0) return false

	if (next[0] !== range) {
		job.touch(construct)
		edited.editor.setAttribute(node, name, formatSqref(next))
	}

	return true
}

// A cell attribute moved: false when the cell was deleted.
export function shiftCellAttribute(edited: Edited, node: number, name: string, job: RefJob, construct: RefConstruct): boolean {
	return shiftRefAttribute(edited, node, name, job, construct)
}

// A formula held as an element's text or an attribute, anchored at `anchor` (relative references are relative
// to it) or plain.
export function shiftFormulaText(edited: Edited, node: number, job: RefJob, construct: RefConstruct, anchor: RangeAnchor | null): void {
	const text = edited.document.textContent(node)
	const next = anchoredShift(text, job, anchor)

	if (next !== text) {
		job.touch(construct)
		edited.editor.setText(node, next)
	}
}

export function shiftFormulaAttribute(
	edited: Edited,
	node: number,
	name: string,
	job: RefJob,
	construct: RefConstruct,
	anchor: RangeAnchor | null
): void {
	const text = edited.document.attribute(node, name)

	if (text === undefined || text === "") return

	const next = anchoredShift(text, job, anchor)

	if (next !== text) {
		job.touch(construct)
		edited.editor.setAttribute(node, name, next)
	}
}

function anchoredShift(text: string, job: RefJob, anchor: RangeAnchor | null): string {
	if (anchor === null) return job.formulas.shift(text, job.own)

	return "pieces" in anchor
		? job.formulas.shiftRule(text, job.own, anchor)
		: job.formulas.shiftAnchored(text, job.own, anchor.rows, anchor.cols, anchor.from)
}

// A zero-based index held as text or attribute on the shifted axis: -1 when deleted.
export function shiftedIndex(text: string | undefined, shift: AxisShift): number | null {
	if (text === undefined) return null

	const value = Number(text)

	if (!Number.isInteger(value) || value < 0) return null

	return shiftIndex(value, shift)
}
