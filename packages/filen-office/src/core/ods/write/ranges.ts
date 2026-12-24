import { hiddenRowSpans } from "../../xlsx/edit/filter"
import { encodeUtf8 } from "../../xml/index"
import type { OdsTableSource } from "../source"
import { addressBoxes, patchAttributes, type Shifter, type UnheldItem } from "../unheld"
import type { OdsSheet } from "../workbook"
import type { SourceAxis } from "./axis"
import { ANONYMOUS_RANGE, ContentRefused, openingTag, replaceAttribute, topElements, type EditedRange } from "./content"
import { sectionText } from "./features"
import { filterRange } from "./filters"
import { tagAttributes } from "./stream"

// A sheet's autofilter in the source's own table:database-range (ODF 1.3 Part 3 §9.4.15): an edit gives it the range
// and the criteria the sheet has now, and what the model does not hold of it (its name, sort, subtotals, conditions
// SpreadsheetML has no form for) stays, moved with the cells.

export interface FilterEdit {
	readonly table: OdsTableSource
	readonly model: OdsSheet
	// The sheet's name and its filter now as filterRange writes one (null for none).
	readonly sheet: string
	readonly now: string | null
	// Whether that filter was turned on since, the source's off: it takes no conditions and no sort from it.
	readonly fresh: boolean
	readonly shifter: Shifter
}

interface Box {
	readonly startRow: number
	readonly startCol: number
	readonly endRow: number
	readonly endCol: number
}

// Where a position in the source range is in the range now, -1 for one deleted or outside it.
type Position = (index: number) => number

function position(axis: SourceAxis, from: number, first: number, last: number): Position {
	return index => {
		const at = axis.target(from + index)

		return at >= first && at <= last ? at - first : -1
	}
}

// The writer matches the table namespace under its own prefix only (ContentRefused).
const TABLE = (prefix: string): boolean => prefix === "table"

function childrenOf(markup: string): string[] {
	const open = openingTag(markup)

	return open.endsWith("/>") ? [] : topElements(markup.slice(open.length, markup.lastIndexOf("<")))
}

function nameOf(markup: string): string {
	return /^<([^\s/>]+)/.exec(markup)?.[1] ?? ""
}

function addressOf(range: string): string {
	return tagAttributes(encodeUtf8(openingTag(range))).get("table:target-range-address") ?? ""
}

function filterOf(range: string): string {
	return childrenOf(range).find(child => nameOf(child) === "table:filter") ?? ""
}

function isCondition(markup: string): boolean {
	return nameOf(markup) === "table:filter-condition"
}

function conditionCount(markup: string): number {
	return markup.match(/<table:filter-condition[\s/>]/g)?.length ?? 0
}

function fieldsOf(markup: string): Set<number> {
	return new Set([...markup.matchAll(/\stable:field-number="(\d+)"/g)].map(match => Number(match[1])))
}

// An element of the range with the columns or rows it names by position, and the cells it names, where they are now:
// "" for one whose position was deleted or that has nothing left in it. A range it reads from or writes to that was
// deleted is no longer named.
function follow(markup: string, at: Position, shifter: Shifter): string {
	const open = openingTag(markup)
	const gone: string[] = []
	let tag = patchAttributes(open, TABLE, (local, value) => {
		if (local === "field-number" || local === "group-by-field-number") {
			const now = at(Number(value))

			return now < 0 ? null : String(now)
		}

		if (local !== "condition-source-range-address" && local !== "target-range-address") return undefined

		const address = shifter.address(value)

		if (address === null) gone.push(local)

		return address ?? undefined
	})

	if (tag === null) return ""

	for (const local of gone) tag = replaceAttribute(tag, `table:${local}`, undefined)

	const children = childrenOf(markup)

	if (children.length === 0) return tag + markup.slice(open.length)

	const left = children.map(child => follow(child, at, shifter)).filter(child => child !== "")

	return left.length === 0 ? "" : tag + left.join("") + markup.slice(markup.lastIndexOf("<"))
}

// A range whose filter did not change, the cells of other sheets its criteria are read from where they are now.
export function movedSources(range: string, shifter: Shifter): string {
	if (!range.includes("condition-source-range-address")) return range

	const children = childrenOf(range).map(child => follow(child, index => index, shifter))

	return `${openingTag(range)}${children.join("")}</table:database-range>`
}

// The child of a range named `tag` with the positions it names moved: a sort's are rows where its records are in
// columns (table:orientation).
function moveChild(child: string, tag: string, columns: Position, rows: Position, shifter: Shifter): string {
	const byRow = nameOf(child) === "table:sort" && tagAttributes(encodeUtf8(tag)).get("table:orientation") === "column"

	return follow(child, byRow ? rows : columns, shifter)
}

// A range the model does not hold, moved with the cells: its address and what its children name.
export function movedRange(range: string, shifter: Shifter): string {
	const open = openingTag(range)
	const source = addressOf(range)
	const address = shifter.address(source)

	if (address === null) throw new ContentRefused("A database range cannot be moved with its cells")

	const tag = patchAttributes(open, TABLE, local => (local === "target-range-address" ? address : undefined)) ?? open

	if (open.endsWith("/>")) return tag

	const from = addressBoxes(source, "")?.[0]
	const now = boxOf(address)
	const move = from === undefined ? undefined : shifter.moves.get(from.sheet)
	const still: Position = index => index
	let columns = still
	let rows = still

	if (from !== undefined && now !== undefined && move !== null && move !== undefined) {
		columns = position(move.cols, from.startCol, now.startCol, now.endCol)
		rows = position(move.rows, from.startRow, now.startRow, now.endRow)
	}

	return `${tag}${childrenOf(range)
		.map(child => moveChild(child, open, columns, rows, shifter))
		.join("")}</table:database-range>`
}

// What a table:filter joins by and, as the reader takes it: a group of one stands for what it holds, any other group
// inside is one of the terms.
function andTerms(filter: string): string[] {
	const alone = (markup: string): string => {
		const children = isCondition(markup) ? [] : childrenOf(markup)

		return children.length === 1 ? alone(children[0] ?? "") : markup
	}

	if (childrenOf(filter).length === 0) return []

	const root = alone(filter)

	return nameOf(root) === "table:filter-and" ? childrenOf(root).map(alone) : [root]
}

// Whether a row the source hides in its range is shown now, as clearing its filter shows them all; rows hidden by
// hand since say nothing.
function rowsShown(edit: FilterEdit, source: Box): boolean {
	const { rowProps } = edit.table
	const { rowAxis } = edit.model
	const hidden = hiddenRowSpans(edit.model)
	let next = 0

	for (let row = source.startRow + 1; row <= source.endRow;) {
		const end = Math.min(source.endRow + 1, row + rowProps.runFrom(row))

		if (rowProps.at(row)?.hidden === true)
			for (let kept = rowAxis.nextKept(row); kept >= 0 && kept < end;) {
				const first = rowAxis.target(kept)
				const count = Math.min(end - kept, rowAxis.runFrom(kept))

				while ((hidden[next]?.last ?? first) < first) next++

				const span = hidden[next]

				if (span === undefined || span.first > first || span.last < first + count - 1) return true

				kept = rowAxis.nextKept(kept + count)
			}

		row = end
	}

	return false
}

// The range's table:filter: the source's with its columns moved while the criteria the model holds are the ones it
// read; else those of now, with the source's conditions the model does not hold on other columns, where all are
// joined by and (the reader takes no other mix). A filter cleared has none of them.
function filterNow(source: string, wanted: string, edit: FilterEdit, at: Position, cleared: () => boolean): string {
	const before = sectionText(edit.table.sections, "autoFilter")
	const columns = childrenOf(before).flatMap(column => {
		const tag = openingTag(column)
		const colId = at(Number(tagAttributes(encodeUtf8(tag)).get("colId") ?? "0"))

		return colId < 0 ? [] : [replaceAttribute(tag, "colId", String(colId)) + column.slice(tag.length)]
	})
	const read = filterOf(filterRange(`${openingTag(before)}${columns.join("")}</autoFilter>`, edit.sheet, "") ?? "")

	if (wanted === "" && (read !== "" || cleared())) return ""

	const moved = follow(source, at, edit.shifter)
	const flat = andTerms(source).every(isCondition)

	// Nested criteria that lost a condition would say something else.
	if (wanted === read) return flat || conditionCount(moved) === conditionCount(source) ? moved : wanted

	const held = new Set([...fieldsOf(read), ...fieldsOf(wanted)])
	const own = andTerms(wanted)
	const others = flat && own.every(isCondition) ? andTerms(moved).filter(term => ![...fieldsOf(term)].some(field => held.has(field))) : []
	const terms = [...own, ...others]

	if (terms.length === 0) return ""

	let tag = (openingTag(source) || "<table:filter>").replace(/\s*\/>$/, ">")

	// The conditions are the filter's own now, not those of a cell range.
	for (const name of ["table:condition-source", "table:condition-source-range-address"]) tag = replaceAttribute(tag, name, undefined)

	return `${tag}${terms.length === 1 ? (terms[0] ?? "") : `<table:filter-and>${terms.join("")}</table:filter-and>`}</table:filter>`
}

function sameBox(a: Box | undefined, b: Box): boolean {
	return a?.startRow === b.startRow && a.startCol === b.startCol && a.endRow === b.endRow && a.endCol === b.endCol
}

function boxOf(address: string): Box | undefined {
	return addressBoxes(address, "")?.[0]
}

// The source's database range `element` as the edit leaves it. A filter turned off takes an anonymous range with it; a
// range the user named stays without its buttons and criteria (`kept`: what the save's proof reads back outside the
// model), or goes where cells shifted within rows may have moved it, which the axes do not tell. A filter turned on
// since is a range of its own, but on the named range's very cells.
export function editedRange(element: string, edit: FilterEdit, kept: UnheldItem[]): EditedRange {
	const open = openingTag(element)
	const attributes = tagAttributes(encodeUtf8(open))
	const name = attributes.get("table:name") ?? ""
	const source = addressOf(element)
	const named = name !== "" && !name.startsWith(ANONYMOUS_RANGE)
	const from = boxOf(source)
	const left = edit.shifter.address(source)
	const moved = left === null ? undefined : boxOf(left)
	const now = edit.now === null ? undefined : boxOf(addressOf(edit.now))
	const known = named && moved !== undefined && edit.model.movedFrom > moved.endRow
	const filtered = now !== undefined && (!edit.fresh || (known && sameBox(moved, now)))
	const added = filtered ? null : edit.now

	if (!filtered && !known) return { range: "", added }
	if (from === undefined || moved === undefined || left === null) return { range: filtered ? (edit.now ?? "") : "", added }

	// Cells inserted or deleted within some rows changed how many columns it has: which are the source's is not known.
	const resized = filtered && now.endCol - now.startCol !== moved.endCol - moved.startCol
	const columns = resized ? () => -1 : position(edit.model.colAxis, from.startCol, moved.startCol, moved.endCol)
	const rows = position(edit.model.rowAxis, from.startRow, moved.startRow, moved.endRow)
	const before: string[] = []
	const after: string[] = []

	for (const child of childrenOf(element)) {
		const local = nameOf(child)

		if (local === "table:sort" || local === "table:subtotal-rules") after.push(moveChild(child, open, columns, rows, edit.shifter))
		else if (local !== "table:filter") before.push(child)
	}

	// As the source writes it where it only moved, else as the model has it.
	const address = filtered && edit.now !== null && !sameBox(moved, now) ? addressOf(edit.now) : left
	let tag = (patchAttributes(open, TABLE, local => (local === "target-range-address" ? address : undefined)) ?? open).replace(
		/\s*\/>$/,
		">"
	)

	if (filtered && edit.now !== null) {
		const wanted = filterOf(edit.now)

		before.push(edit.fresh ? wanted : filterNow(filterOf(element), wanted, edit, columns, () => rowsShown(edit, from)))
	} else {
		tag = replaceAttribute(tag, "table:display-filter-buttons", undefined)
		kept.push({
			kind: "address",
			sheet: "",
			row: -1,
			rows: 0,
			col: -1,
			cols: 0,
			key: `db\u0000${name}\u0000target-range-address`,
			text: source
		})
	}

	return { range: `${tag}${before.join("")}${after.join("")}</table:database-range>`, added }
}
