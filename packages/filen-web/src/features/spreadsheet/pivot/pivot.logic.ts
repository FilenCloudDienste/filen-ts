import { singleReference, type PivotFunction, type SheetPivotArea, type SheetPivotLayout, type SheetRange } from "@filen/office/core/sheet"
import type { PreviewKey } from "@/lib/i18n"

// The PivotTable Fields pane's edits as layouts (each one pivot.update), and the Create PivotTable dialog's references.

export type PivotAreaName = "filters" | "cols" | "rows" | "values"

export const PIVOT_AREAS: readonly { readonly area: PivotAreaName; readonly key: PreviewKey }[] = [
	{ area: "filters", key: "previewSheetPivotAreaFilters" },
	{ area: "cols", key: "previewSheetPivotAreaColumns" },
	{ area: "rows", key: "previewSheetPivotAreaRows" },
	{ area: "values", key: "previewSheetPivotAreaValues" }
]

export const PIVOT_FUNCTION_KEYS: readonly { readonly fn: PivotFunction; readonly key: PreviewKey }[] = [
	{ fn: "sum", key: "previewSheetPivotFnSum" },
	{ fn: "count", key: "previewSheetPivotFnCount" },
	{ fn: "average", key: "previewSheetPivotFnAverage" },
	{ fn: "max", key: "previewSheetPivotFnMax" },
	{ fn: "min", key: "previewSheetPivotFnMin" },
	{ fn: "product", key: "previewSheetPivotFnProduct" },
	{ fn: "countNums", key: "previewSheetPivotFnCountNums" },
	{ fn: "stdDev", key: "previewSheetPivotFnStdDev" },
	{ fn: "stdDevp", key: "previewSheetPivotFnStdDevp" },
	{ fn: "var", key: "previewSheetPivotFnVar" },
	{ fn: "varp", key: "previewSheetPivotFnVarp" }
]

type AxisName = Exclude<PivotAreaName, "values">

function withoutField(layout: SheetPivotLayout, field: number): SheetPivotLayout {
	return {
		...layout,
		rows: layout.rows.filter(entry => entry !== field),
		cols: layout.cols.filter(entry => entry !== field),
		filters: layout.filters.filter(entry => entry !== field)
	}
}

// The axis area a field is in (rows, columns or filters), null when none.
export function fieldAxis(layout: SheetPivotLayout, field: number): AxisName | null {
	if (layout.rows.includes(field)) return "rows"
	if (layout.cols.includes(field)) return "cols"
	if (layout.filters.includes(field)) return "filters"

	return null
}

export function fieldUsed(layout: SheetPivotLayout, field: number): boolean {
	return fieldAxis(layout, field) !== null || layout.values.some(value => value.field === field)
}

// A field checked in the list: a numeric one is summed in Values, any other goes to Rows (Excel's rule).
export function addField(layout: SheetPivotLayout, field: number, numeric: boolean): SheetPivotLayout {
	if (fieldUsed(layout, field)) return layout
	if (numeric) return { ...layout, values: [...layout.values, { field, fn: "sum" }] }

	return { ...layout, rows: [...layout.rows, field] }
}

// A field unchecked: out of every area, its filtered items with it.
export function removeField(layout: SheetPivotLayout, field: number): SheetPivotLayout {
	const out = withoutField(layout, field)

	return {
		...out,
		values: layout.values.filter(value => value.field !== field),
		hidden: layout.hidden.filter(entry => entry.field !== field)
	}
}

// An entry of an area (by its place) moved to another area, at its end. A field moves out of the axis area it was
// in (a field is in one of them at most); one moved into Values is summed when numeric and counted otherwise, as Excel
// adds it. `fields`: the source's fields, by their index.
export function moveEntry(
	layout: SheetPivotLayout,
	from: PivotAreaName,
	index: number,
	to: PivotAreaName,
	fields: readonly { readonly numeric: boolean }[]
): SheetPivotLayout {
	const field = from === "values" ? layout.values[index]?.field : layout[from][index]

	if (field === undefined || from === to) return layout

	let next: SheetPivotLayout = from === "values" ? { ...layout, values: layout.values.filter((_, at) => at !== index) } : layout

	if (to === "values") {
		next = from === "values" ? next : withoutField(next, field)

		return {
			...next,
			values: [...next.values, { field, fn: fields[field]?.numeric === true ? "sum" : "count" }],
			hidden: next.hidden.filter(entry => entry.field !== field)
		}
	}

	next = withoutField(next, field)

	return { ...next, [to]: [...next[to], field] }
}

// An entry moved up or down within its area.
export function reorderEntry(layout: SheetPivotLayout, area: PivotAreaName, index: number, offset: -1 | 1): SheetPivotLayout {
	const target = index + offset
	const list: readonly unknown[] = area === "values" ? layout.values : layout[area]

	if (target < 0 || target >= list.length || index < 0 || index >= list.length) return layout

	const swap = <T>(items: readonly T[]): T[] => {
		const copy = items.slice()
		const moved = copy[index] as T

		copy[index] = copy[target] as T
		copy[target] = moved

		return copy
	}

	return area === "values" ? { ...layout, values: swap(layout.values) } : { ...layout, [area]: swap(layout[area]) }
}

export function removeEntry(layout: SheetPivotLayout, area: PivotAreaName, index: number): SheetPivotLayout {
	if (area === "values") return { ...layout, values: layout.values.filter((_, at) => at !== index) }

	const field = layout[area][index]

	return field === undefined
		? layout
		: { ...layout, [area]: layout[area].filter((_, at) => at !== index), hidden: layout.hidden.filter(entry => entry.field !== field) }
}

// A data field summarized another way: its caption follows the function.
export function setFunction(layout: SheetPivotLayout, index: number, fn: PivotFunction): SheetPivotLayout {
	return {
		...layout,
		values: layout.values.map((value, at) => (at === index ? { field: value.field, fn } : value))
	}
}

export function hiddenKeys(layout: SheetPivotLayout, field: number): ReadonlySet<string> {
	return new Set(layout.hidden.find(entry => entry.field === field)?.keys ?? [])
}

export function setHidden(layout: SheetPivotLayout, field: number, keys: ReadonlySet<string>): SheetPivotLayout {
	const rest = layout.hidden.filter(entry => entry.field !== field)

	return { ...layout, hidden: keys.size === 0 ? rest : [...rest, { field, keys: [...keys] }] }
}

// Layout edits of the table `part` sent and not read back yet.
export interface PivotEdits {
	readonly part: string
	// The last layout sent: what the next edit builds on, and what the pane shows.
	readonly layout: SheetPivotLayout
	// It came with another source: its fields are the old source's by their index, so nothing may build on it.
	readonly source: boolean
	// Commands not answered yet.
	readonly inFlight: number
	// The last layout the session took, and the version it then had.
	readonly landed: { readonly layout: SheetPivotLayout; readonly version: number } | null
}

// An edit sent on top of `before`, the table's edits not read back yet.
export function sendEdit(before: PivotEdits | null, part: string, layout: SheetPivotLayout, source: boolean): PivotEdits {
	return { part, layout, source, inFlight: (before?.inFlight ?? 0) + 1, landed: before?.landed ?? null }
}

// An edit answered: `version` the session's after it, null when it was refused or failed. Once the last one is
// answered, what the session took last stands until the table is read again.
export function settleEdit(edits: PivotEdits | null, sent: PivotEdits, version: number | null): PivotEdits | null {
	if (edits?.part !== sent.part) return edits

	const landed = version === null ? edits.landed : { layout: sent.layout, version }
	const inFlight = edits.inFlight - 1

	if (inFlight > 0) return { ...edits, inFlight, landed }

	return landed === null
		? null
		: { part: edits.part, layout: landed.layout, source: version !== null && sent.source, inFlight: 0, landed }
}

// An undo went through: what the session took before it stands no longer, what is still on its way does.
export function undoneEdits(edits: PivotEdits | null): PivotEdits | null {
	if (!edits?.landed) return edits

	return edits.inFlight === 0 ? null : { ...edits, landed: null }
}

// The edits of `part` that a read of it at `version` does not hold yet, null when it holds them all.
export function unreadEdits(edits: PivotEdits | null, part: string | null, version: number): PivotEdits | null {
	if (edits === null || edits.part !== part) return null

	return edits.inFlight === 0 && edits.landed !== null && version >= edits.landed.version ? null : edits
}

// The pivot table covering a cell of the sheet's.
export function pivotAt(pivots: readonly SheetPivotArea[] | undefined, row: number, col: number): SheetPivotArea | undefined {
	return pivots?.find(
		pivot => row >= pivot.area.startRow && row <= pivot.area.endRow && col >= pivot.area.startCol && col <= pivot.area.endCol
	)
}

// A reference typed into the Create PivotTable dialog ("Data!$A$1:$C$20", "A1:C20" on the sheet shown, "H3"): its
// sheet and range, null when it is no reference to a sheet the workbook has.
export function parseRange(
	text: string,
	sheets: readonly { readonly id: number; readonly name: string }[],
	current: number
): { readonly sheet: number; readonly range: SheetRange } | null {
	const ref = singleReference(text.trim().replace(/^=/, ""))

	if (ref === null || ref.external || ref.area === null || ref.lastSheet !== null) return null

	const name = ref.sheet
	const sheet = name === null ? current : sheets.find(entry => entry.name.toLowerCase() === name.toLowerCase())?.id

	if (sheet === undefined) return null

	const area = ref.area

	return {
		sheet,
		range: {
			startRow: area.kind === "cols" ? 0 : area.startRow,
			startCol: area.kind === "rows" ? 0 : area.startCol,
			endRow: area.kind === "cols" ? 1_048_575 : area.endRow,
			endCol: area.kind === "rows" ? 16_383 : area.endCol
		}
	}
}
