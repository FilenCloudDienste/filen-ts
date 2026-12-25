// A pivot table computed from a source range (ECMA-376 Part 1 §18.10): the records grouped by the items of the row
// and column fields, each data field aggregated per group, with subtotals for the outer fields and grand totals, laid
// out as Excel lays one out in compact form (the default for a new pivot: every row field in one indented column,
// subtotals at the top of their group) or in tabular form (a column per row field, subtotals below their group).
// Several data fields show on the column axis, after the column fields, as Excel's Σ Values field does by default.
// Items show in ascending order (numbers, text, logical values, errors, then the blank item), each once per
// distinct value: text compares without case, as Excel's items do.
//
// One pass reads the records into item indices; one more assigns each record a node in each axis's tree; one more
// adds every record to the aggregate of each pair of its row and column ancestors. Nothing holds one object per cell.
// A table larger than a sheet, or than one edit writes, is refused from the trees' sizes, before any aggregate.

import { SHEET_MAX_COLS, SHEET_MAX_EDIT_CELLS, SHEET_MAX_ROWS } from "../protocol"

export type PivotFunction = "sum" | "count" | "average" | "max" | "min" | "product" | "countNums" | "stdDev" | "stdDevp" | "var" | "varp"

export const PIVOT_FUNCTIONS: readonly PivotFunction[] = [
	"sum",
	"count",
	"average",
	"max",
	"min",
	"product",
	"countNums",
	"stdDev",
	"stdDevp",
	"var",
	"varp"
]

// The words of a new table and of the data fields added to one.
export interface PivotText {
	readonly rowLabels: string
	readonly columnLabels: string
	readonly grandTotal: string
	readonly values: string
	// A data field's name, "{function}" and "{field}" filled in.
	readonly dataField: string
	readonly functions: Readonly<Record<PivotFunction, string>>
}

// Excel's in English: also what a table without captions of its own shows.
export const PIVOT_TEXT_EN: PivotText = {
	rowLabels: "Row Labels",
	columnLabels: "Column Labels",
	grandTotal: "Grand Total",
	values: "Values",
	dataField: "{function} of {field}",
	functions: {
		sum: "Sum",
		count: "Count",
		average: "Average",
		max: "Max",
		min: "Min",
		product: "Product",
		countNums: "Count",
		stdDev: "StdDev",
		stdDevp: "StdDevp",
		var: "Var",
		varp: "Varp"
	}
}

export const PIVOT_BLANK = "(blank)"
export const PIVOT_ALL = "(All)"
export const PIVOT_MULTIPLE = "(Multiple Items)"

// A source cell as the pivot reads it: its value as the session shows it, its text as shown, its number format.
export interface PivotCell {
	readonly kind: "number" | "text" | "boolean" | "error" | "empty"
	readonly number: number
	readonly text: string
	readonly format: string
}

export type PivotItemKind = "number" | "text" | "boolean" | "error" | "blank"

export interface PivotItem {
	// The item's identity: equal values (text without case) share it.
	readonly key: string
	readonly kind: PivotItemKind
	// A number's value (a date's serial), a logical value's 0 or 1; NaN otherwise.
	readonly number: number
	// What the item shows: the first value's text as its cell showed it, "(blank)" for the blank item.
	readonly label: string
	// A number's format as its first cell had it.
	readonly format: string
}

export interface PivotField {
	readonly name: string
	// Distinct items in first-seen order (records index them).
	readonly items: readonly PivotItem[]
	// Each item's place in ascending order.
	readonly rank: Int32Array
	// The item of each record.
	readonly records: Int32Array
	// Each record's number (NaN when it holds none) and kind of value.
	readonly numbers: Float64Array
	readonly kinds: Uint8Array
	// Error texts the records hold, by record (only records holding one).
	readonly errors: ReadonlyMap<number, string>
}

export interface PivotTable {
	readonly fields: readonly PivotField[]
	readonly records: number
}

const KIND_NUMBER = 1
const KIND_TEXT = 2
const KIND_BOOLEAN = 3
const KIND_ERROR = 4

// The key of a value: what makes two values one item.
export function itemKey(cell: PivotCell): string {
	switch (cell.kind) {
		case "number":
			return `n${String(cell.number)}`
		case "boolean":
			return cell.number !== 0 ? "b1" : "b0"
		case "error":
			return `e${cell.text}`
		case "text":
			return cell.text === "" ? "" : `s${cell.text.toLowerCase()}`
		case "empty":
			return ""
	}
}

function itemOf(cell: PivotCell, key: string): PivotItem {
	if (key === "") return { key, kind: "blank", number: Number.NaN, label: PIVOT_BLANK, format: "General" }

	switch (cell.kind) {
		case "number":
			return {
				key,
				kind: "number",
				number: cell.number,
				label: cell.text === "" ? String(cell.number) : cell.text,
				format: cell.format
			}
		case "boolean":
			return {
				key,
				kind: "boolean",
				number: cell.number !== 0 ? 1 : 0,
				label: cell.number !== 0 ? "TRUE" : "FALSE",
				format: "General"
			}
		case "error":
			return { key, kind: "error", number: Number.NaN, label: cell.text, format: "General" }
		default:
			return { key, kind: "text", number: Number.NaN, label: cell.text, format: "General" }
	}
}

const KIND_ORDER: Readonly<Record<PivotItemKind, number>> = { number: 0, text: 1, boolean: 2, error: 3, blank: 4 }

const collator = new Intl.Collator("en", { sensitivity: "base", numeric: false })

export function compareItems(a: PivotItem, b: PivotItem): number {
	const kinds = KIND_ORDER[a.kind] - KIND_ORDER[b.kind]

	if (kinds !== 0) return kinds
	if (a.kind === "number" || a.kind === "boolean") return a.number - b.number

	return collator.compare(a.label, b.label)
}

// Reads `records` records of `names.length` fields: `cell(record, field)`.
export function pivotTable(names: readonly string[], records: number, cell: (record: number, field: number) => PivotCell): PivotTable {
	const fields: PivotField[] = []

	for (let field = 0; field < names.length; field++) {
		const items: PivotItem[] = []
		const byKey = new Map<string, number>()
		const indices = new Int32Array(records)
		const numbers = new Float64Array(records)
		const kinds = new Uint8Array(records)
		const errors = new Map<number, string>()

		for (let record = 0; record < records; record++) {
			const value = cell(record, field)
			const key = itemKey(value)
			let index = byKey.get(key)

			if (index === undefined) {
				index = items.length
				byKey.set(key, index)
				items.push(itemOf(value, key))
			}

			indices[record] = index
			numbers[record] = value.kind === "number" ? value.number : Number.NaN
			kinds[record] =
				value.kind === "number"
					? KIND_NUMBER
					: value.kind === "boolean"
						? KIND_BOOLEAN
						: value.kind === "error"
							? KIND_ERROR
							: value.kind === "text" && value.text !== ""
								? KIND_TEXT
								: 0

			if (value.kind === "error") errors.set(record, value.text)
		}

		const order = items.map((_, index) => index).sort((a, b) => compareItems(items[a] as PivotItem, items[b] as PivotItem))
		const rank = new Int32Array(items.length)

		for (let place = 0; place < order.length; place++) rank[order[place] ?? 0] = place

		fields.push({ name: names[field] ?? "", items, rank, records: indices, numbers, kinds, errors })
	}

	return { fields, records }
}

// The items of a field in ascending order.
export function sortedItems(field: PivotField): PivotItem[] {
	const sorted: PivotItem[] = new Array<PivotItem>(field.items.length)

	for (let index = 0; index < field.items.length; index++) sorted[field.rank[index] ?? 0] = field.items[index] as PivotItem

	return sorted
}

export interface PivotDataField {
	readonly field: number
	readonly fn: PivotFunction
	// The caption it shows ("Sum of Sales").
	readonly name: string
	// A number format code for its values; General when absent.
	readonly format?: string
}

// The table's own captions (pivotTableDefinition grandTotalCaption, rowHeaderCaption, colHeaderCaption, dataCaption,
// errorCaption when showError, missingCaption when showMissing); Excel's defaults where absent.
export interface PivotCaptions {
	readonly grandTotal?: string
	readonly rowHeader?: string
	readonly colHeader?: string
	readonly values?: string
	// Shown for an error value.
	readonly error?: string
	// Shown in a data cell without records.
	readonly missing?: string
}

export interface PivotLayout {
	readonly rows: readonly number[]
	readonly cols: readonly number[]
	readonly values: readonly PivotDataField[]
	// Report filter (page) fields, top to bottom.
	readonly filters: readonly number[]
	// Items left out, by field (their keys): on any field, as Excel hides items in a field's filter.
	readonly hidden: ReadonlyMap<number, ReadonlySet<string>>
	// Report filters set to one item (pageField item), by field: that item's key. Its caption is that item's, also when
	// the field has no other item to hide.
	readonly pageItems?: ReadonlyMap<number, string>
	// Compact form (Excel's default) or tabular form.
	readonly compact: boolean
	// The grand total column (rowGrandTotals) and the grand total row (colGrandTotals).
	readonly rowGrandTotals: boolean
	readonly colGrandTotals: boolean
	// Fields without subtotals (defaultSubtotal="0").
	readonly noSubtotals: ReadonlySet<number>
	readonly captions?: PivotCaptions
	// Fields shown under another name (pivotField name), by field.
	readonly fieldCaptions?: ReadonlyMap<number, string>
}

// A caption for a data field that nothing in `taken` has ("Sum of Sales", then "Sum of Sales2"): the layout's other data
// fields and the source's field names, as Excel refuses a data field named as a field.
export function dataFieldName(fn: PivotFunction, fieldName: string, taken: ReadonlySet<string>, text: PivotText = PIVOT_TEXT_EN): string {
	const base = text.dataField.replace(/\{(function|field)\}/g, (_, part) => (part === "function" ? text.functions[fn] : fieldName))
	let name = base

	for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}${String(n)}`

	return name
}

export type PivotOutValue =
	| { readonly kind: "number"; readonly number: number; readonly format: string }
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "error"; readonly text: string }

export interface PivotOutCell {
	// Relative to the body's top-left cell.
	readonly row: number
	readonly col: number
	readonly value: PivotOutValue
	// A header, subtotal or grand total.
	readonly bold: boolean
	// Compact form's indent of an inner row item.
	readonly indent: number
}

export interface PivotOutput {
	// The body's size (the table without its report filters).
	readonly rows: number
	readonly cols: number
	// §18.10.1.49 location: the first row of column items, the first row of data, the first column of data.
	readonly firstHeaderRow: number
	readonly firstDataRow: number
	readonly firstDataCol: number
	readonly cells: readonly PivotOutCell[]
	// The report filters' captions and what each shows.
	readonly pages: readonly { readonly name: string; readonly value: string }[]
	// No field in any area: Excel's empty placeholder.
	readonly empty: boolean
}

// Excel's empty pivot: a placeholder of 3 columns by 18 rows.
export const EMPTY_PIVOT_ROWS = 18
export const EMPTY_PIVOT_COLS = 3

// Aggregate slots per data field: records, values, numbers, sum, mean, m2 (Welford), min, max, product, first error.
const SLOTS = 10
const RECORDS = 0
const VALUES = 1
const NUMBERS = 2
const SUM = 3
const MEAN = 4
const M2 = 5
const MIN = 6
const MAX = 7
const PRODUCT = 8
const ERROR = 9

// One axis's fields as a tree: node 0 is the root (the grand total), a node at depth d is an item of the d-th field
// under its parent.
class AxisTree {
	readonly parent: number[] = [-1]
	readonly item: number[] = [-1]
	readonly depth: number[] = [0]
	readonly children: number[][] = [[]]
	private readonly index = new Map<number, number>()

	child(parent: number, item: number): number {
		const key = parent * 16_777_216 + item
		let node = this.index.get(key)

		if (node === undefined) {
			node = this.parent.length
			this.index.set(key, node)
			this.parent.push(parent)
			this.item.push(item)
			this.depth.push((this.depth[parent] ?? 0) + 1)
			this.children.push([])
			this.children[parent]?.push(node)
		}

		return node
	}

	// The child of `parent` for `item`; -1 for none.
	find(parent: number, item: number): number {
		return this.index.get(parent * 16_777_216 + item) ?? -1
	}

	get size(): number {
		return this.parent.length
	}

	sort(fields: readonly PivotField[]): void {
		for (const list of this.children) {
			if (list.length < 2) continue

			const first = list[0] ?? 0
			const field = fields[(this.depth[first] ?? 1) - 1]

			if (field !== undefined) list.sort((a, b) => (field.rank[this.item[a] ?? 0] ?? 0) - (field.rank[this.item[b] ?? 0] ?? 0))
		}
	}
}

// "group": compact form's row of a group whose field has no subtotals (its label only).
type EntryKind = "item" | "subtotal" | "grand" | "group"

interface Entry {
	readonly node: number
	readonly kind: EntryKind
	// The data field it shows (an index into the layout's values), -1 for each.
	readonly value: number
}

function aggregate(fn: PivotFunction, acc: Float64Array, at: number, errors: readonly string[]): PivotOutValue | null {
	if ((acc[at + RECORDS] ?? 0) === 0) return null

	const values = acc[at + VALUES] ?? 0
	const numbers = acc[at + NUMBERS] ?? 0
	const error = acc[at + ERROR] ?? 0
	const number = (n: number): PivotOutValue => ({ kind: "number", number: n, format: "General" })
	const divZero: PivotOutValue = { kind: "error", text: "#DIV/0!" }

	if (fn === "count") return number(values)
	if (fn === "countNums") return number(numbers)
	if (error > 0) return { kind: "error", text: errors[error - 1] ?? "#N/A" }

	switch (fn) {
		case "sum":
			return number(acc[at + SUM] ?? 0)
		case "average":
			return numbers === 0 ? divZero : number((acc[at + SUM] ?? 0) / numbers)
		case "max":
			return number(numbers === 0 ? 0 : (acc[at + MAX] ?? 0))
		case "min":
			return number(numbers === 0 ? 0 : (acc[at + MIN] ?? 0))
		case "product":
			return number(numbers === 0 ? 0 : (acc[at + PRODUCT] ?? 0))
		case "var":
			return numbers < 2 ? divZero : number((acc[at + M2] ?? 0) / (numbers - 1))
		case "varp":
			return numbers < 1 ? divZero : number((acc[at + M2] ?? 0) / numbers)
		case "stdDev":
			return numbers < 2 ? divZero : number(Math.sqrt((acc[at + M2] ?? 0) / (numbers - 1)))
		case "stdDevp":
			return numbers < 1 ? divZero : number(Math.sqrt((acc[at + M2] ?? 0) / numbers))
	}
}

// Adds the record's value of `source` to a data field's aggregate slots at `at` (the first error kept, by its id in
// `errorTexts`, from 1).
function addRecord(
	acc: Float64Array,
	at: number,
	source: PivotField,
	record: number,
	errorIds: Map<string, number>,
	errorTexts: string[]
): void {
	const kind = source.kinds[record] ?? 0

	acc[at + RECORDS] = (acc[at + RECORDS] ?? 0) + 1

	if (kind === 0) return

	acc[at + VALUES] = (acc[at + VALUES] ?? 0) + 1

	if (kind === KIND_ERROR) {
		if ((acc[at + ERROR] ?? 0) === 0) {
			const text = source.errors.get(record) ?? "#N/A"
			let id = errorIds.get(text)

			if (id === undefined) {
				errorTexts.push(text)
				id = errorTexts.length
				errorIds.set(text, id)
			}

			acc[at + ERROR] = id
		}

		return
	}

	if (kind !== KIND_NUMBER) return

	const x = source.numbers[record] ?? 0
	const n = (acc[at + NUMBERS] ?? 0) + 1
	const mean = acc[at + MEAN] ?? 0
	const delta = x - mean
	const next = mean + delta / n

	acc[at + NUMBERS] = n
	acc[at + SUM] = (acc[at + SUM] ?? 0) + x
	acc[at + MEAN] = next
	acc[at + M2] = (acc[at + M2] ?? 0) + delta * (x - next)
	acc[at + MIN] = Math.min(acc[at + MIN] ?? x, x)
	acc[at + MAX] = Math.max(acc[at + MAX] ?? x, x)
	acc[at + PRODUCT] = (acc[at + PRODUCT] ?? 1) * x
}

// A data cell's value as the table shows it: an error under the table's error caption, a number in the data field's
// format; null for a cell left empty.
function shownValue(result: PivotOutValue | null, data: PivotDataField, captions: PivotCaptions): PivotOutValue | null {
	if (result === null) return captions.missing === undefined || captions.missing === "" ? null : { kind: "text", text: captions.missing }
	if (result.kind === "error" && captions.error !== undefined)
		return captions.error === "" ? null : { kind: "text", text: captions.error }

	return result.kind === "number" ? { ...result, format: data.format ?? "General" } : result
}

// The item of `field` a GETPIVOTDATA argument names: a number names the number item equal to it (a date its serial),
// a logical value the logical item, text the item shown as that text, case aside ("(blank)" the blank item), or else
// the one shown as that text without outer spaces, or with outer spaces of its own; -1 for none.
export function pivotItemOf(field: PivotField, value: number | string | boolean): number {
	if (typeof value === "string") {
		const asked = value.toLowerCase()
		const text = asked.trim()
		let bare = -1
		let spaced = -1

		for (let index = 0; index < field.items.length; index++) {
			const label = field.items[index]?.label.toLowerCase() ?? ""

			if (label === asked) return index
			if (text === "") continue
			if (label === text) bare = bare < 0 ? index : bare
			else if (spaced < 0 && label.trim() === text) spaced = index
		}

		return bare < 0 ? spaced : bare
	}

	if (typeof value === "boolean") return field.items.findIndex(item => item.kind === "boolean" && item.number === (value ? 1 : 0))

	return field.items.findIndex(item => item.kind === "number" && item.number === value)
}

// What GETPIVOTDATA reads where `pairs` (a field and one of its items each) meet for the data field `value` (an index
// into the layout's values), as computePivot shows that cell; "ref" where the table shows no such cell
// (support.microsoft.com "GETPIVOTDATA function": #REF! for a field not shown, an item hidden or not there, or items
// whose total the table does not show), "empty" for a cell it leaves empty. The row fields named must be the outer
// ones in order, a subtotal standing for the inner ones left out (the grand total for none), and so the column
// fields; a report filter may be named only with the one item it shows.
export function pivotValue(
	table: PivotTable,
	layout: PivotLayout,
	value: number,
	pairs: readonly { readonly field: number; readonly item: number }[],
	index: PivotIndex = pivotIndex(table, layout)
): PivotOutValue | "empty" | "ref" {
	const { fields } = table
	const data = layout.values[value]

	if (data === undefined || fields[data.field] === undefined) return "ref"

	const { rowFields, colFields } = index
	const rowItems: number[] = []
	const colItems: number[] = []
	const named = new Map<number, number>()

	for (const { field, item } of pairs) {
		const source = fields[field]
		const key = source?.items[item]?.key

		if (source === undefined || key === undefined || named.has(field) || layout.hidden.get(field)?.has(key) === true) return "ref"

		named.set(field, item)

		const row = rowFields.indexOf(field)
		const col = colFields.indexOf(field)

		if (row >= 0) rowItems[row] = item
		else if (col >= 0) colItems[col] = item
		else if (layout.filters.includes(field)) {
			const hidden = layout.hidden.get(field)

			// Shows that item alone.
			if (
				layout.pageItems?.get(field) !== key &&
				(hidden === undefined || source.items.some((other, at) => at !== item && !hidden.has(other.key)))
			)
				return "ref"
		} else return "ref"
	}

	// The fields named on an axis are its outer ones; fewer than all stand for a subtotal or the grand total.
	const shownTotal = (axis: readonly number[], given: readonly number[], grand: boolean): boolean => {
		for (let depth = 0; depth < given.length; depth++) if (given[depth] === undefined) return false

		if (given.length === axis.length) return true
		if (given.length === 0) return grand

		return !layout.noSubtotals.has(axis[given.length - 1] ?? -1)
	}

	if (!shownTotal(rowFields, rowItems, layout.colGrandTotals) || !shownTotal(colFields, colItems, layout.rowGrandTotals)) return "ref"

	const { rowTree, colTree } = index.trees
	// The row and the column of those items: none where no record shown holds them.
	let row = 0
	let col = 0

	for (const item of rowItems) if ((row = rowTree.find(row, item)) < 0) return "ref"
	for (const item of colItems) if ((col = colTree.find(col, item)) < 0) return "ref"

	const acc = cellAcc(table, layout.values, index, row, col)
	const result = acc === undefined ? null : aggregate(data.fn, acc, value * SLOTS, index.errorTexts)

	return shownValue(result, data, layout.captions ?? {}) ?? "empty"
}

// The records a layout groups, as trees of its row and column items, and their aggregates for every data field where
// a row and a column meet: what GETPIVOTDATA reads (pivotValue) without going through the records again. All of them
// are made at once where they cannot outnumber `maxCells` (the cells one edit writes, as computePivot bounds what it
// lays out); else each is made at its first question from the records under both its nodes, the fewer side's
// (ranges), and as many are held as one edit's cells would make (cleared past that).
export interface PivotIndex {
	readonly rowFields: readonly number[]
	readonly colFields: readonly number[]
	readonly trees: PivotTrees
	// By row node and column node (row * the column tree's size + column), SLOTS for each data field.
	readonly accs: Map<number, Float64Array>
	readonly errorTexts: string[]
	readonly errorIds: Map<string, number>
	// Null where every aggregate is made.
	readonly ranges: { readonly row: AxisRanges; readonly col: AxisRanges } | null
}

export function pivotIndex(table: PivotTable, layout: PivotLayout, maxCells = SHEET_MAX_EDIT_CELLS): PivotIndex {
	const rowFields = layout.rows.filter(field => table.fields[field] !== undefined)
	const colFields = layout.cols.filter(field => table.fields[field] !== undefined)
	const values = Math.max(1, layout.values.length)
	const trees = pivotTrees(table, layout, rowFields, colFields)
	const errorTexts: string[] = []
	const errorIds = new Map<string, number>()

	if (aggregateBound(table, rowFields, colFields) * values <= maxCells)
		return {
			rowFields,
			colFields,
			trees,
			accs: pivotAggregates(table, trees, layout.values, errorIds, errorTexts),
			errorTexts,
			errorIds,
			ranges: null
		}

	const ranges = {
		row: axisRanges(trees.rowTree, trees.rowLeaf, trees.rowLeaf),
		col: axisRanges(trees.colTree, trees.colLeaf, trees.rowLeaf)
	}

	return { rowFields, colFields, trees, accs: new Map(), errorTexts, errorIds, ranges }
}

// Where an axis's records lie: its leaves in tree order, each node's a run of them, and the records shown sorted by
// their leaf, so the records under a node are a run of those too.
interface AxisRanges {
	// Each record's leaf's place; -1 for a record hidden.
	readonly place: Int32Array
	// The records shown by their leaf's place, each leaf's in record order.
	readonly order: Int32Array
	// Where each place's records start in order, and (last) where they end.
	readonly starts: Int32Array
	// Each node's places: from first up to end.
	readonly first: Int32Array
	readonly end: Int32Array
}

// `shown` is a record's row leaf (-1 for a record hidden).
function axisRanges(tree: AxisTree, leaf: Int32Array, shown: Int32Array): AxisRanges {
	const size = tree.size
	const leaves = new Int32Array(size)

	// A node comes after its parent: its leaves are counted before they are added to the parent's.
	for (let node = size - 1; node >= 0; node--) {
		if ((tree.children[node]?.length ?? 0) === 0) leaves[node] = 1

		const parent = tree.parent[node] ?? -1

		if (parent >= 0) leaves[parent] = (leaves[parent] ?? 0) + (leaves[node] ?? 0)
	}

	const first = new Int32Array(size)
	const end = new Int32Array(size)

	end[0] = leaves[0] ?? 0

	for (let node = 0; node < size; node++) {
		let at = first[node] ?? 0

		for (const child of tree.children[node] ?? []) {
			first[child] = at
			at += leaves[child] ?? 0
			end[child] = at
		}
	}

	const records = leaf.length
	const place = new Int32Array(records).fill(-1)
	const starts = new Int32Array((leaves[0] ?? 0) + 1)
	let count = 0

	for (let record = 0; record < records; record++) {
		if ((shown[record] ?? -1) < 0) continue

		const at = first[leaf[record] ?? 0] ?? 0

		place[record] = at
		starts[at + 1] = (starts[at + 1] ?? 0) + 1
		count++
	}

	for (let at = 1; at < starts.length; at++) starts[at] = (starts[at] ?? 0) + (starts[at - 1] ?? 0)

	const order = new Int32Array(count)
	const next = starts.slice(0, -1)

	for (let record = 0; record < records; record++) {
		const at = place[record] ?? -1

		if (at < 0) continue

		order[next[at] ?? 0] = record
		next[at] = (next[at] ?? 0) + 1
	}

	return { place, order, starts, first, end }
}

// The aggregates where a row node and a column node meet; undefined where none is made (no record, no data field).
function cellAcc(
	table: PivotTable,
	values: readonly PivotDataField[],
	index: PivotIndex,
	row: number,
	col: number
): Float64Array | undefined {
	const { accs, ranges } = index
	const key = row * index.trees.colTree.size + col
	const held = accs.get(key)

	if (held !== undefined || ranges === null || values.length === 0) return held

	const runOf = (axis: AxisRanges, node: number): [number, number] => [
		axis.starts[axis.first[node] ?? 0] ?? 0,
		axis.starts[axis.end[node] ?? 0] ?? 0
	]
	const [rowFrom, rowTo] = runOf(ranges.row, row)
	const [colFrom, colTo] = runOf(ranges.col, col)
	// The fewer side's records, those of them under the other node kept.
	const [walked, from, to, other, node] =
		rowTo - rowFrom <= colTo - colFrom ? [ranges.row, rowFrom, rowTo, ranges.col, col] : [ranges.col, colFrom, colTo, ranges.row, row]
	const low = other.first[node] ?? 0
	const high = other.end[node] ?? 0
	const matched = new Int32Array(to - from)
	let count = 0

	for (let at = from; at < to; at++) {
		const record = walked.order[at] ?? 0
		const place = other.place[record] ?? -1

		if (place >= low && place < high) matched[count++] = record
	}

	// In record order, as pivotAggregates adds them: the same sums and the same first error.
	const records = matched.subarray(0, count).sort()
	const V = values.length
	const acc = emptyAcc(V)
	const sources = values.map(value => table.fields[value.field])

	for (const record of records)
		for (let v = 0; v < V; v++) {
			const source = sources[v]

			if (source !== undefined) addRecord(acc, v * SLOTS, source, record, index.errorIds, index.errorTexts)
		}

	if ((accs.size + 1) * V > SHEET_MAX_EDIT_CELLS) accs.clear()

	accs.set(key, acc)

	return acc
}

// At most how many aggregates pivotAggregates makes (a pair of row and column nodes each), from the fields' item
// counts and the records alone, before any tree is built.
function aggregateBound(table: PivotTable, rowFields: readonly number[], colFields: readonly number[]): number {
	const { fields, records } = table
	const nodes = (axis: readonly number[]): number => {
		let total = 1
		let level = 1

		for (const field of axis) {
			level = Math.min(records, level * Math.max(1, (fields[field] as PivotField).items.length))
			total += level
		}

		return total
	}

	return Math.min(nodes(rowFields) * nodes(colFields), records * (rowFields.length + 1) * (colFields.length + 1))
}

// The bytes a table's records hold: its typed arrays, and each item and error text.
export function pivotTableBytes(table: PivotTable): number {
	let bytes = 0

	for (const field of table.fields) {
		bytes += field.rank.byteLength + field.records.byteLength + field.numbers.byteLength + field.kinds.byteLength
		bytes += field.errors.size * 48

		for (const item of field.items) bytes += 80 + (item.key.length + item.label.length + item.format.length) * 2
	}

	return bytes
}

// Each axis's tree of the records shown (none hidden by an item of any field), and each record's leaf in it (-1 for a
// record hidden).
interface PivotTrees {
	readonly rowTree: AxisTree
	readonly colTree: AxisTree
	readonly rowLeaf: Int32Array
	readonly colLeaf: Int32Array
}

// The fields with an item hidden, each item marked 1 where it is.
type HiddenFields = readonly { readonly records: Int32Array; readonly hidden: Uint8Array }[]

function hiddenRecords(table: PivotTable, layout: PivotLayout): HiddenFields {
	const hiddenFields: { readonly records: Int32Array; readonly hidden: Uint8Array }[] = []

	for (const [field, keys] of layout.hidden) {
		const source = table.fields[field]

		if (source === undefined || keys.size === 0) continue

		const hidden = new Uint8Array(source.items.length)

		for (let index = 0; index < source.items.length; index++) if (keys.has(source.items[index]?.key ?? "")) hidden[index] = 1

		hiddenFields.push({ records: source.records, hidden })
	}

	return hiddenFields
}

// Whether a hidden item leaves the record out.
function leftOut(fields: HiddenFields, record: number): boolean {
	for (const { records, hidden } of fields) if (hidden[records[record] ?? 0] === 1) return true

	return false
}

function pivotTrees(table: PivotTable, layout: PivotLayout, rowFields: readonly number[], colFields: readonly number[]): PivotTrees {
	const { fields } = table
	const hiddenFields = hiddenRecords(table, layout)
	const rowTree = new AxisTree()
	const colTree = new AxisTree()
	const rowLeaf = new Int32Array(table.records).fill(-1)
	const colLeaf = new Int32Array(table.records)

	for (let record = 0; record < table.records; record++) {
		if (leftOut(hiddenFields, record)) continue

		let node = 0

		for (const field of rowFields) node = rowTree.child(node, (fields[field] as PivotField).records[record] ?? 0)

		rowLeaf[record] = node
		node = 0

		for (const field of colFields) node = colTree.child(node, (fields[field] as PivotField).records[record] ?? 0)

		colLeaf[record] = node
	}

	return { rowTree, colTree, rowLeaf, colLeaf }
}

// Aggregate slots for `count` data fields, none added yet.
function emptyAcc(count: number): Float64Array {
	const acc = new Float64Array(SLOTS * count)

	for (let v = 0; v < count; v++) {
		acc[v * SLOTS + MIN] = Number.POSITIVE_INFINITY
		acc[v * SLOTS + MAX] = Number.NEGATIVE_INFINITY
		acc[v * SLOTS + PRODUCT] = 1
	}

	return acc
}

// Aggregates by row node and column node (row * the column tree's size + column), SLOTS for each of `values` (one
// whose field the table lacks left empty).
function pivotAggregates(
	table: PivotTable,
	trees: PivotTrees,
	values: readonly PivotDataField[],
	errorIds: Map<string, number>,
	errorTexts: string[]
): Map<number, Float64Array> {
	const { fields } = table
	const { rowTree, colTree, rowLeaf, colLeaf } = trees
	const V = values.length
	const accs = new Map<number, Float64Array>()
	const colCount = colTree.size

	if (V === 0) return accs

	const sources = values.map(value => fields[value.field])
	const rowChain: number[] = []
	const colChain: number[] = []

	for (let record = 0; record < table.records; record++) {
		let node = rowLeaf[record] ?? -1

		if (node < 0) continue

		rowChain.length = 0
		colChain.length = 0

		for (; node >= 0; node = rowTree.parent[node] ?? -1) rowChain.push(node)
		for (node = colLeaf[record] ?? 0; node >= 0; node = colTree.parent[node] ?? -1) colChain.push(node)

		for (const row of rowChain)
			for (const col of colChain) {
				const key = row * colCount + col
				let acc = accs.get(key)

				if (acc === undefined) {
					acc = emptyAcc(V)
					accs.set(key, acc)
				}

				for (let v = 0; v < V; v++) {
					const source = sources[v]

					if (source !== undefined) addRecord(acc, v * SLOTS, source, record, errorIds, errorTexts)
				}
			}
	}

	return accs
}

// The captions of the first row, over the column labels, from the first data column on: a column each, however few the
// columns are. `names`: the source's fields.
export function columnCaptions(layout: PivotLayout, names: readonly string[]): string[] {
	const fields = layout.cols.filter(field => names[field] !== undefined)

	if (fields.length === 0) return []
	if (layout.compact) return [layout.captions?.colHeader ?? PIVOT_TEXT_EN.columnLabels]

	const captions = fields.map(field => layout.fieldCaptions?.get(field) ?? names[field] ?? "")

	if (layout.values.filter(value => names[value.field] !== undefined).length > 1)
		captions.push(layout.captions?.values ?? PIVOT_TEXT_EN.values)

	return captions
}

// What the layout shows of `table`; null when it is larger than a sheet or than one edit writes.
export function computePivot(table: PivotTable, layout: PivotLayout): PivotOutput | null {
	const { fields } = table
	const captions: PivotCaptions = layout.captions ?? {}
	const fieldName = (field: number): string => layout.fieldCaptions?.get(field) ?? fields[field]?.name ?? ""
	const grandTotal = captions.grandTotal ?? PIVOT_TEXT_EN.grandTotal
	const rowFields = layout.rows.filter(field => fields[field] !== undefined)
	const colFields = layout.cols.filter(field => fields[field] !== undefined)
	const values = layout.values.filter(value => fields[value.field] !== undefined)
	const pages = layout.filters
		.filter(field => fields[field] !== undefined)
		.map(field => {
			const source = fields[field] as PivotField
			const chosen = layout.pageItems?.get(field)
			const item = chosen === undefined ? undefined : source.items.find(entry => entry.key === chosen)

			if (item !== undefined) return { name: fieldName(field), value: item.label }

			const hidden = layout.hidden.get(field)
			const shown = source.items.filter(entry => hidden?.has(entry.key) !== true)
			const value =
				hidden === undefined || hidden.size === 0 || shown.length === source.items.length
					? PIVOT_ALL
					: shown.length === 1
						? (shown[0]?.label ?? PIVOT_ALL)
						: PIVOT_MULTIPLE

			return { name: fieldName(field), value }
		})
	const R = rowFields.length
	const C = colFields.length
	const V = values.length

	if (R === 0 && C === 0 && V === 0)
		return {
			rows: EMPTY_PIVOT_ROWS,
			cols: EMPTY_PIVOT_COLS,
			firstHeaderRow: 1,
			firstDataRow: 1,
			firstDataCol: 0,
			cells: [],
			pages,
			empty: true
		}

	const trees = pivotTrees(table, layout, rowFields, colFields)
	const { rowTree, colTree } = trees

	rowTree.sort(rowFields.map(field => fields[field] as PivotField))
	colTree.sort(colFields.map(field => fields[field] as PivotField))

	const label = (tree: AxisTree, axis: readonly number[], node: number): PivotItem | undefined =>
		(fields[axis[(tree.depth[node] ?? 1) - 1] ?? -1] as PivotField | undefined)?.items[tree.item[node] ?? -1]
	const subtotals = (axis: readonly number[], depth: number): boolean => !layout.noSubtotals.has(axis[depth - 1] ?? -1)

	// Column entries: Σ Values after the column fields when there are several data fields.
	const colEntries: Entry[] = []
	const perValue = (node: number, kind: EntryKind): void => {
		if (V > 1) for (let v = 0; v < V; v++) colEntries.push({ node, kind, value: v })
		else colEntries.push({ node, kind, value: V === 1 ? 0 : -1 })
	}

	if (C > 0) {
		const walk = (node: number): void => {
			for (const child of colTree.children[node] ?? []) {
				if ((colTree.depth[child] ?? 0) === C) perValue(child, "item")
				else {
					walk(child)

					if (subtotals(colFields, colTree.depth[child] ?? 0)) perValue(child, "subtotal")
				}
			}
		}

		walk(0)

		if (layout.rowGrandTotals) perValue(0, "grand")
	} else for (let v = 0; v < V; v++) colEntries.push({ node: 0, kind: "item", value: v })

	// Row entries.
	const rowEntries: Entry[] = []

	if (R > 0) {
		const walk = (node: number): void => {
			for (const child of rowTree.children[node] ?? []) {
				const depth = rowTree.depth[child] ?? 0

				if (depth === R) rowEntries.push({ node: child, kind: "item", value: -1 })
				else if (layout.compact) {
					// Compact form: the group's row carries its subtotal (or nothing when the field has none).
					rowEntries.push({ node: child, kind: subtotals(rowFields, depth) ? "subtotal" : "group", value: -1 })
					walk(child)
				} else {
					walk(child)

					if (subtotals(rowFields, depth)) rowEntries.push({ node: child, kind: "subtotal", value: -1 })
				}
			}
		}

		walk(0)

		if (layout.colGrandTotals) rowEntries.push({ node: 0, kind: "grand", value: -1 })
	} else rowEntries.push({ node: 0, kind: "grand", value: -1 })

	const levels = C > 0 ? C + (V > 1 ? 1 : 0) : 0
	const firstHeaderRow = C > 0 ? 1 : V > 1 ? 0 : 1
	const firstDataRow = C > 0 ? 1 + levels : 1
	const firstDataCol = R > 0 ? (layout.compact ? 1 : R) : C > 0 ? 1 : 0
	const outRows = firstDataRow + rowEntries.length
	const headings = columnCaptions(
		layout,
		fields.map(field => field.name)
	)
	const outCols = Math.max(firstDataCol + Math.max(colEntries.length, headings.length), 1)

	if (outRows > SHEET_MAX_ROWS || outCols > SHEET_MAX_COLS || outRows * outCols > SHEET_MAX_EDIT_CELLS) return null

	const errorTexts: string[] = []
	const accs = pivotAggregates(table, trees, values, new Map(), errorTexts)
	const colCount = colTree.size

	const cells: PivotOutCell[] = []
	const text = (row: number, col: number, value: string, bold: boolean, indent = 0): void => {
		cells.push({ row, col, value: { kind: "text", text: value }, bold, indent })
	}
	const itemCell = (row: number, col: number, item: PivotItem | undefined, bold: boolean, indent = 0): void => {
		if (item === undefined) return
		if (item.kind === "number")
			cells.push({ row, col, value: { kind: "number", number: item.number, format: item.format }, bold, indent })
		else text(row, col, item.label, bold, indent)
	}
	const valueName = (v: number): string => values[v]?.name ?? ""

	// The caption row and the column labels.
	if (C > 0) {
		if (V === 1) text(0, 0, valueName(0), true)

		headings.forEach((heading, k) => {
			text(0, firstDataCol + k, heading, true)
		})

		const started: number[] = []

		colEntries.forEach((entry, e) => {
			const col = firstDataCol + e

			if (entry.kind === "grand") {
				text(1, col, V > 1 ? `Total ${valueName(entry.value)}` : grandTotal, true)

				return
			}

			if (entry.kind === "subtotal") {
				const depth = colTree.depth[entry.node] ?? 1
				const item = label(colTree, colFields, entry.node)

				text(depth, col, V > 1 ? `${item?.label ?? ""} ${valueName(entry.value)}` : `${item?.label ?? ""} Total`, true)

				return
			}

			// The labels of the groups this column starts.
			const chain: number[] = []

			for (let node = entry.node; node > 0; node = colTree.parent[node] ?? 0) chain.unshift(node)

			chain.forEach((node, k) => {
				if (started[k] !== node) {
					started[k] = node
					started.length = k + 1
					itemCell(1 + k, col, label(colTree, colFields, node), false)
				}
			})

			if (V > 1) text(1 + C, col, valueName(entry.value), true)
		})
	} else
		colEntries.forEach((entry, e) => {
			text(0, firstDataCol + e, valueName(entry.value), true)
		})

	// The row labels' heading.
	if (R > 0) {
		if (layout.compact) text(firstDataRow - 1, 0, captions.rowHeader ?? PIVOT_TEXT_EN.rowLabels, true)
		else
			rowFields.forEach((field, k) => {
				text(firstDataRow - 1, k, fieldName(field), true)
			})
	}

	// Data rows.
	const started: number[] = []

	rowEntries.forEach((entry, i) => {
		const row = firstDataRow + i
		const bold = entry.kind !== "item" || (layout.compact && (rowTree.depth[entry.node] ?? 0) < R)

		if (entry.kind === "grand") {
			if (R > 0) text(row, 0, grandTotal, true)
		} else if (layout.compact) {
			const depth = rowTree.depth[entry.node] ?? 1

			itemCell(row, 0, label(rowTree, rowFields, entry.node), bold, depth - 1)
		} else if (entry.kind === "subtotal") {
			const depth = rowTree.depth[entry.node] ?? 1

			text(row, depth - 1, `${label(rowTree, rowFields, entry.node)?.label ?? ""} Total`, true)
		} else {
			const chain: number[] = []

			for (let node = entry.node; node > 0; node = rowTree.parent[node] ?? 0) chain.unshift(node)

			chain.forEach((node, k) => {
				if (started[k] !== node) {
					started[k] = node
					started.length = k + 1
					itemCell(row, k, label(rowTree, rowFields, node), false)
				}
			})
		}

		if (V === 0 || entry.kind === "group") return

		colEntries.forEach((column, e) => {
			if (column.value < 0) return

			const acc = accs.get(entry.node * colCount + column.node)
			const data = values[column.value] as PivotDataField
			const result = acc === undefined ? null : aggregate(data.fn, acc, column.value * SLOTS, errorTexts)
			const shown = shownValue(result, data, captions)

			if (shown === null) return

			cells.push({ row, col: firstDataCol + e, value: shown, bold: bold || column.kind !== "item", indent: 0 })
		})
	})

	return {
		rows: outRows,
		cols: outCols,
		firstHeaderRow,
		firstDataRow,
		firstDataCol,
		cells,
		pages,
		empty: false
	}
}
