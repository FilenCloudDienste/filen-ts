import { ISO_1900, isoSerial } from "../../sheet/numfmt/date"
import { SHEET_MAX_COLS, type SheetRange } from "../../sheet/protocol"
import { columnName } from "../../sheet/refs/cellRef"
import {
	PIVOT_FUNCTIONS,
	PIVOT_TEXT_EN,
	compareItems,
	itemKey,
	pivotTable,
	type PivotCaptions,
	type PivotCell,
	type PivotDataField,
	type PivotFunction,
	type PivotItem,
	type PivotLayout,
	type PivotTable
} from "../../sheet/pivot/compute"
import { XmlEditor, decodeUtf8, encodeUtf8, escapeAttribute, parseXml, type XmlDocument } from "../../xml/index"
import { decodeXstring, xstringAttribute } from "../model/strings"
import { childByLocal, childElements } from "../refs/markup"
import { parseRef } from "../refs/sqref"
import { namespacesOf } from "../write/namespaces"

// The three parts of a pivot table (ECMA-376 Part 1 §18.10): its cache definition (the source and its fields, with the
// distinct items of each field the table shows), the cache's records, and the table (where it is, which field is in
// which area, what each data field aggregates). A table this app writes keeps no records: its cache asks to be
// refreshed on load (§18.10.1.3 refreshOnLoad), so Excel and LibreOffice build them again from the source, and the
// table's row and column items, which those readers lay out again, are left out (both are optional in the schema).

export const PIVOT_TABLE_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.pivotTable+xml"
export const PIVOT_CACHE_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheDefinition+xml"
export const PIVOT_RECORDS_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheRecords+xml"

const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

// A1 text of a range ("B3", "B3:D9").
export function rangeText(range: SheetRange): string {
	const start = `${columnName(range.startCol)}${String(range.startRow + 1)}`

	return range.startRow === range.endRow && range.startCol === range.endCol
		? start
		: `${start}:${columnName(range.endCol)}${String(range.endRow + 1)}`
}

// A path from the folder of `from` to `to`, both part names ("xl/worksheets/sheet1.xml" to
// "xl/pivotTables/pivotTable1.xml": "../pivotTables/pivotTable1.xml").
export function relativePath(from: string, to: string): string {
	const base = from.split("/").slice(0, -1)
	const target = to.split("/")
	let common = 0

	while (common < base.length && common < target.length - 1 && base[common] === target[common]) common++

	return [...base.slice(common).map(() => ".."), ...target.slice(common)].join("/")
}

export interface PivotLocation {
	readonly ref: SheetRange
	readonly firstHeaderRow: number
	readonly firstDataRow: number
	readonly firstDataCol: number
	// Report filters: rows of them, and columns (Excel stacks them in one column by default).
	readonly rowPageCount: number
	readonly colPageCount: number
}

// The columns report filters span: colPageCount groups of a caption and a value, a blank column between groups
// (Excel's "over, then down" layout writes more than one).
export function pageColumns(colPageCount: number): number {
	const groups = Number.isInteger(colPageCount) && colPageCount > 1 ? colPageCount : 1

	return 3 * groups - 1
}

// Everything a table covers: its body and, above it and a blank row, its report filters.
export function pivotArea(location: Pick<PivotLocation, "ref" | "rowPageCount" | "colPageCount">): SheetRange {
	const pages = location.rowPageCount
	const { ref } = location

	return {
		startRow: Math.max(0, ref.startRow - (pages > 0 ? pages + 1 : 0)),
		startCol: ref.startCol,
		endRow: ref.endRow,
		endCol:
			pages > 0
				? Math.min(SHEET_MAX_COLS - 1, Math.max(ref.endCol, ref.startCol + pageColumns(location.colPageCount) - 1))
				: ref.endCol
	}
}

export interface PivotSourceRef {
	// The worksheet and range (worksheetSource sheet and ref), or a table's or a defined name's name.
	readonly sheet: string | null
	readonly ref: SheetRange | null
	readonly name: string | null
}

// What a pivot table part and its cache say.
export interface PivotDefinition {
	readonly name: string
	readonly cacheId: number
	readonly location: PivotLocation
	readonly source: PivotSourceRef | null
	// The cache's field names, in order.
	readonly fieldNames: readonly string[]
	// Its report filters set to one item (pageItems) hide the cache's other items; a source that gains items still shows
	// only that one.
	readonly layout: PivotLayout
	// Each data field's number format (numFmtId), by its place in the layout's values.
	readonly dataFormats: readonly (number | undefined)[]
	// Kept when the table is written again.
	readonly styleInfo: string | null
	readonly extLst: string | null
	readonly dataCaption: string
	// The root's attributes a table written again keeps as they are (its settings this app does not model), and its
	// layout form's (compact, compactData, outline, outlineData), kept while the form stays.
	readonly attributes: RootAttributes
	// Why the table cannot be written again from this app's model (what it would lose), null when it can.
	readonly rewriteRefusal: string | null
	// Why its cells cannot be calculated here (what the app does not calculate), null when they can.
	readonly refreshRefusal: string | null
	// Every reason its cells cannot be calculated here (refreshRefusal is the first).
	readonly refreshRefusals: ReadonlySet<string>
	// Where the values' captions sit when there are several (§18.10.1.80 field x="-2"): the axis and the number of that
	// axis's fields before them. Null when neither axis lists them.
	readonly valuesField: { readonly axis: "row" | "column"; readonly at: number } | null
	// The cache asks to be refreshed when the file opens (§18.10.1.3 refreshOnLoad): its records are the source's.
	readonly refreshOnLoad: boolean
	// Date range filters (a timeline's), by field.
	readonly dateFilters: ReadonlyMap<number, PivotDateFilter>
	// Whether each field shows items its source gains while others are hidden (includeNewItemsInFilter), by field.
	readonly newItemsShown: readonly boolean[]
	// The text of the text items by key (itemKey) of each field hiding items or with a report filter item chosen; read
	// only when asked for (memberTexts), empty otherwise.
	readonly memberTexts: ReadonlyMap<number, ReadonlyMap<string, string>>
}

// A filter letting through a field's dates from `start` to `end` (serials, whole days, both included): §18.10.1.33
// filter of type dateBetween, as a timeline sets it. `id` and `name` are the filter's own (a timeline's cache names
// it by id).
export interface PivotDateFilter {
	readonly start: number
	readonly end: number
	readonly id: number
	readonly name: string
}

// The items of a field a date range leaves out: those holding no date in it (whole days: `end` takes in its day).
export function outsideDates(items: readonly PivotItem[], filter: Pick<PivotDateFilter, "start" | "end">): Set<string> {
	const start = Math.floor(filter.start)
	const after = Math.floor(filter.end) + 1
	const out = new Set<string>()

	for (const item of items) if (item.kind !== "number" || item.number < start || item.number >= after) out.add(item.key)

	return out
}

// The layout as it is calculated: each date filter's field hiding the items outside its range too.
export function withDateFilters(layout: PivotLayout, table: PivotTable, filters: ReadonlyMap<number, PivotDateFilter>): PivotLayout {
	if (filters.size === 0) return layout

	const hidden = new Map(layout.hidden)

	for (const [field, filter] of filters) {
		const items = table.fields[field]?.items

		if (items === undefined) continue

		const out = outsideDates(items, filter)

		for (const key of hidden.get(field) ?? []) out.add(key)

		hidden.set(field, out)
	}

	return { ...layout, hidden }
}

// The table's filters (§18.10.1.34 filters) when each is a date range on a field of `count`; null when any other is.
function readDateFilters(document: XmlDocument, filters: number, count: number): Map<number, PivotDateFilter> | null {
	const out = new Map<number, PivotDateFilter>()

	for (const filter of childElements(document, filters)) {
		if (document.localName(filter) !== "filter") continue

		const field = int(attr(document, filter, "fld"), -1)

		if (attr(document, filter, "type") !== "dateBetween" || field < 0 || field >= count || out.has(field)) return null

		const autoFilter = childByLocal(document, filter, "autoFilter")
		const column = autoFilter < 0 ? -1 : childByLocal(document, autoFilter, "filterColumn")
		const custom = column < 0 ? -1 : childByLocal(document, column, "customFilters")
		let start = Number.NaN
		let end = Number.NaN

		for (const condition of custom < 0 ? [] : childElements(document, custom)) {
			const value = (attr(document, condition, "val") ?? "").trim()
			const number = NUMERIC.test(value) ? Number(value) : Number.NaN
			const operator = attr(document, condition, "operator") ?? "equal"

			if (operator === "greaterThanOrEqual") start = number
			else if (operator === "lessThanOrEqual") end = number
			else return null
		}

		if (!Number.isFinite(start) || !Number.isFinite(end)) return null

		out.set(field, { start, end, id: int(attr(document, filter, "id"), 0), name: attr(document, filter, "name") ?? "" })
	}

	return out
}

const NUMERIC = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/

export interface RootAttributes {
	// Markup of attributes (each led by a space).
	readonly other: string
	readonly form: string
}

// Root attributes a written table sets from its model.
const OWNED_ROOT: ReadonlySet<string> = new Set([
	"xmlns",
	"name",
	"cacheId",
	"dataCaption",
	"rowGrandTotals",
	"colGrandTotals",
	"dataOnRows",
	"dataPosition"
])
const FORM_ROOT: ReadonlySet<string> = new Set(["compact", "compactData", "outline", "outlineData"])

// pivotField attributes read into the model (or refused) below.
const MODELLED_FIELD: ReadonlySet<string> = new Set([
	"axis",
	"dataField",
	"compact",
	"outline",
	"showAll",
	"defaultSubtotal",
	"numFmtId",
	"sortType",
	"subtotalTop",
	"insertBlankRow",
	"name",
	"multipleItemSelectionAllowed",
	"autoShow",
	"hideNewItems",
	"subtotalCaption"
])
const SUBTOTALS = [
	"sumSubtotal",
	"countASubtotal",
	"avgSubtotal",
	"maxSubtotal",
	"minSubtotal",
	"productSubtotal",
	"countSubtotal",
	"stdDevSubtotal",
	"stdDevPSubtotal",
	"varSubtotal",
	"varPSubtotal"
]
// pivotField settings a written table leaves at their schema defaults (§18.10.1.69).
const FIELD_DEFAULTS: Readonly<Record<string, boolean>> = {
	dragToRow: true,
	dragToCol: true,
	dragToPage: true,
	dragToData: true,
	dragOff: true,
	showDropDowns: true,
	hiddenLevel: false,
	insertPageBreak: false,
	topAutoShow: true,
	measureFilter: false,
	includeNewItemsInFilter: false,
	dataSourceSort: false,
	nonAutoSortDefault: false,
	defaultAttributeDrillState: false,
	serverField: false,
	showPropCell: false,
	showPropTip: false,
	showPropAsCaption: false
}

function attr(document: XmlDocument, node: number, name: string): string | undefined {
	return document.attribute(node, name)
}

// An ST_Xstring attribute as the text it stands for.
function textAttr(document: XmlDocument, node: number, name: string): string | undefined {
	const value = document.attribute(node, name)

	return value === undefined ? undefined : decodeXstring(value)
}

function int(value: string | undefined, fallback: number): number {
	if (value === undefined || !/^-?\d+$/.test(value.trim())) return fallback

	return Number(value.trim())
}

function bool(value: string | undefined, fallback: boolean): boolean {
	if (value === undefined) return fallback

	const text = value.trim()

	return text === "1" || text === "true" ? true : text === "0" || text === "false" ? false : fallback
}

// A cache's d item (an ISO 8601 date-time) as the serial its cell holds. In the 1900 system a cache counts days plainly
// from 1899-12-30: serial 1.5 is 1899-12-31T12:00, not the 1900-01-01 the cell shows.
function cacheSerial(text: string, date1904: boolean): number {
	return isoSerial(text, date1904 ? true : ISO_1900)
}

function cacheFieldNodes(document: XmlDocument): number[] {
	const fields = childByLocal(document, document.documentElement(), "cacheFields")

	return fields < 0 ? [] : childElements(document, fields).filter(entry => document.localName(entry) === "cacheField")
}

// A cache field's shared items as cells, and whether they are dates (d items).
export function cacheFieldCells(
	cache: Uint8Array,
	field: number,
	date1904: boolean
): { readonly cells: PivotCell[]; readonly dates: boolean } {
	const document = parseXml(cache)
	const node = cacheFieldNodes(document)[field]
	const shared = node === undefined ? -1 : childByLocal(document, node, "sharedItems")
	const items = shared < 0 ? [] : childElements(document, shared)

	return {
		cells: items.map(item => cacheCell(document, item, date1904)),
		dates: items.some(item => document.localName(item) === "d")
	}
}

// Each cache field's first and last date among its shared items (serials, whole days), null for a field holding no
// date: the fields a timeline can filter.
export function cacheFieldDates(cache: Uint8Array, date1904: boolean): ({ readonly start: number; readonly end: number } | null)[] {
	const document = parseXml(cache)
	const fields = childByLocal(document, document.documentElement(), "cacheFields")

	return (fields < 0 ? [] : childElements(document, fields))
		.filter(field => document.localName(field) === "cacheField")
		.map(field => {
			const shared = childByLocal(document, field, "sharedItems")
			let start = Number.POSITIVE_INFINITY
			let end = Number.NEGATIVE_INFINITY

			for (const node of shared < 0 ? [] : childElements(document, shared)) {
				if (document.localName(node) !== "d") continue

				const serial = Math.floor(cacheSerial(attr(document, node, "v") ?? "", date1904))

				if (!Number.isFinite(serial)) continue

				start = Math.min(start, serial)
				end = Math.max(end, serial)
			}

			// A field without its items listed: the range its sharedItems give (minDate, maxDate).
			if (start > end && shared >= 0) {
				start = Math.floor(cacheSerial(attr(document, shared, "minDate") ?? "", date1904))
				end = Math.floor(cacheSerial(attr(document, shared, "maxDate") ?? "", date1904))
			}

			return Number.isFinite(start) && Number.isFinite(end) && start <= end ? { start, end } : null
		})
}

// Each cache field's name and the keys of its shared items, by index (sharedKeys).
export function cacheFieldKeys(cache: Uint8Array, date1904: boolean): { readonly names: string[]; readonly keys: string[][] } {
	const document = parseXml(cache)
	const fields = childByLocal(document, document.documentElement(), "cacheFields")
	const names: string[] = []
	const keys: string[][] = []

	for (const field of fields < 0 ? [] : childElements(document, fields)) {
		if (document.localName(field) !== "cacheField") continue

		names.push(textAttr(document, field, "name") ?? "")
		keys.push(sharedKeys(document, field, date1904))
	}

	return { names, keys }
}

// The keys of a cache field's shared items, by index (as itemKey makes them from cells).
function sharedKeys(document: XmlDocument, field: number, date1904: boolean): string[] {
	const shared = childByLocal(document, field, "sharedItems")

	if (shared < 0) return []

	return childElements(document, shared).map(node => {
		const value = attr(document, node, "v") ?? ""

		switch (document.localName(node)) {
			case "n":
				return NUMERIC.test(value.trim()) ? `n${String(Number(value))}` : ""
			case "b":
				return bool(value, false) ? "b1" : "b0"
			case "e":
				return `e${decodeXstring(value)}`
			case "d":
				return `n${String(cacheSerial(value, date1904))}`
			case "s":
				return itemKey({ kind: "text", number: Number.NaN, text: decodeXstring(value), format: "General" })
			default:
				return ""
		}
	})
}

// An item as its key names it (sharedKeys), to compare items in Excel's ascending order.
function keyItem(key: string): PivotItem {
	const kind = key.charAt(0)
	const rest = key.slice(1)

	if (kind === "n") return { key, kind: "number", number: Number(rest), label: rest, format: "General" }
	if (kind === "b") return { key, kind: "boolean", number: rest === "1" ? 1 : 0, label: rest, format: "General" }
	if (kind === "e") return { key, kind: "error", number: Number.NaN, label: rest, format: "General" }
	if (kind === "s") return { key, kind: "text", number: Number.NaN, label: rest, format: "General" }

	return { key, kind: "blank", number: Number.NaN, label: "", format: "General" }
}

function rawOf(document: XmlDocument, node: number): string | null {
	return node < 0 ? null : decodeUtf8(document.raw(node))
}

const FUNCTIONS: ReadonlySet<string> = new Set(PIVOT_FUNCTIONS)

// The table `table` (pivotTableDefinition) with its cache `cache` (pivotCacheDefinition, null when unread).
// `memberTexts` also reads the text of the items its fields hide or choose (PivotDefinition.memberTexts).
export function readPivotDefinition(
	table: Uint8Array,
	cache: Uint8Array | null,
	date1904: boolean,
	options: { readonly memberTexts?: boolean } = {}
): PivotDefinition {
	const document = parseXml(table)
	const root = document.documentElement()
	const cacheDocument = cache === null ? null : parseXml(cache)
	const cacheRoot = cacheDocument?.documentElement() ?? -1
	let rewriteRefusal: string | null = null
	let refreshRefusal: string | null = null
	const refreshRefusals = new Set<string>()
	const rewrite = (why: string): void => {
		rewriteRefusal ??= why
	}
	const refresh = (why: string): void => {
		refreshRefusal ??= why
		refreshRefusals.add(why)
		rewrite(why)
	}

	if (document.localName(root) !== "pivotTableDefinition") throw new Error("not a pivot table")
	// Kept markup (style info, extensions) names its namespace by the root's prefix.
	if (document.prefix(root) !== "") rewrite("prefixed markup")

	let other = ""
	let form = ""

	for (const attribute of document.attributes(root)) {
		const markup = ` ${attribute.name}="${escapeAttribute(attribute.value)}"`

		if (FORM_ROOT.has(attribute.name)) form += markup
		else if (!OWNED_ROOT.has(attribute.name)) other += markup
	}

	// What the table shows that a layout of its own settings would show differently.
	if (bool(attr(document, root, "dataOnRows"), false)) rewrite("values on rows")
	if (!bool(attr(document, root, "showHeaders"), true)) refresh("field headers hidden")
	if (bool(attr(document, root, "mergeItem"), false)) refresh("merged labels")

	const pageWrap = int(attr(document, root, "pageWrap"), 0)
	const overThenDown = bool(attr(document, root, "pageOverThenDown"), false)

	if (pageWrap > 0 || overThenDown) rewrite("report filter arrangement")

	const errorCaption = bool(attr(document, root, "showError"), false) ? (textAttr(document, root, "errorCaption") ?? "") : undefined
	const missingCaption = bool(attr(document, root, "showMissing"), true) ? textAttr(document, root, "missingCaption") : undefined
	const grandTotalCaption = textAttr(document, root, "grandTotalCaption")
	const rowHeaderCaption = textAttr(document, root, "rowHeaderCaption")
	const colHeaderCaption = textAttr(document, root, "colHeaderCaption")
	const captions: PivotCaptions = {
		values: textAttr(document, root, "dataCaption") ?? PIVOT_TEXT_EN.values,
		...(grandTotalCaption !== undefined && { grandTotal: grandTotalCaption }),
		...(rowHeaderCaption !== undefined && { rowHeader: rowHeaderCaption }),
		...(colHeaderCaption !== undefined && { colHeader: colHeaderCaption }),
		...(errorCaption !== undefined && { error: errorCaption }),
		...(missingCaption !== undefined && { missing: missingCaption })
	}

	const locationNode = childByLocal(document, root, "location")
	const ref = parseRef(attr(document, locationNode, "ref") ?? "")

	if (locationNode < 0 || ref === null) throw new Error("pivot table without a location")

	const location: PivotLocation = {
		ref,
		firstHeaderRow: int(attr(document, locationNode, "firstHeaderRow"), 1),
		firstDataRow: int(attr(document, locationNode, "firstDataRow"), 1),
		firstDataCol: int(attr(document, locationNode, "firstDataCol"), 0),
		rowPageCount: int(attr(document, locationNode, "rowPageCount"), 0),
		colPageCount: int(attr(document, locationNode, "colPageCount"), 0)
	}

	// The cache: source and fields.
	let source: PivotSourceRef | null = null
	const fieldNames: string[] = []
	const keys: string[][] = []
	const cacheFields: number[] = []

	if (cacheDocument === null || cacheRoot < 0) refresh("cache")
	else {
		const cacheSource = childByLocal(cacheDocument, cacheRoot, "cacheSource")
		const type = attr(cacheDocument, cacheSource, "type") ?? "worksheet"
		const worksheet = childByLocal(cacheDocument, cacheSource, "worksheetSource")

		if (type !== "worksheet" || worksheet < 0) refresh("source")
		else
			source = {
				sheet: attr(cacheDocument, worksheet, "sheet") ?? null,
				ref: parseRef(attr(cacheDocument, worksheet, "ref") ?? ""),
				name: attr(cacheDocument, worksheet, "name") ?? null
			}

		if (attr(cacheDocument, worksheet, "r:id") !== undefined) refresh("external source")
		if (childByLocal(cacheDocument, cacheRoot, "calculatedItems") >= 0) refresh("calculated items")
		if (childByLocal(cacheDocument, cacheRoot, "cacheHierarchies") >= 0) refresh("OLAP")

		const fields = childByLocal(cacheDocument, cacheRoot, "cacheFields")

		for (const field of fields < 0 ? [] : childElements(cacheDocument, fields)) {
			if (cacheDocument.localName(field) !== "cacheField") continue

			fieldNames.push(textAttr(cacheDocument, field, "name") ?? "")
			keys.push(sharedKeys(cacheDocument, field, date1904))
			cacheFields.push(field)

			if (attr(cacheDocument, field, "formula") !== undefined || !bool(attr(cacheDocument, field, "databaseField"), true))
				refresh("calculated field")
			if (childByLocal(cacheDocument, field, "fieldGroup") >= 0) refresh("grouped field")
		}
	}

	// The table's fields.
	const hidden = new Map<number, Set<string>>()
	const noSubtotals = new Set<number>()
	const fieldCaptions = new Map<number, string>()
	const pivotFields = childByLocal(document, root, "pivotFields")
	// Each field's layout form: compact, outline (compact="0") or tabular (outline="0").
	const forms: ("compact" | "outline" | "tabular")[] = []
	const subtotalsBelow = new Set<number>()
	const newItemsShown: boolean[] = []

	const rowFieldIds = (name: string): number[] => {
		const list = childByLocal(document, root, name)

		return list < 0 ? [] : childElements(document, list).map(node => int(attr(document, node, "x"), 0))
	}
	const rowFields = rowFieldIds("rowFields")
	const colFields = rowFieldIds("colFields")
	const valuesAt = colFields.indexOf(-2)

	if (valuesAt >= 0 && valuesAt !== colFields.length - 1) refresh("values position")

	childElements(document, pivotFields).forEach((node, index) => {
		const onAxis = rowFields.includes(index) || colFields.includes(index)

		if (!bool(attr(document, node, "defaultSubtotal"), true)) noSubtotals.add(index)
		if (attr(document, node, "numFmtId") !== undefined && attr(document, node, "numFmtId") !== "0") rewrite("field format")

		for (const name of SUBTOTALS) if (bool(attr(document, node, name), false)) refresh("custom subtotals")

		forms.push(
			!bool(attr(document, node, "outline"), true) ? "tabular" : bool(attr(document, node, "compact"), true) ? "compact" : "outline"
		)

		newItemsShown.push(bool(attr(document, node, "includeNewItemsInFilter"), false))

		const caption = textAttr(document, node, "name")

		if (caption !== undefined) fieldCaptions.set(index, caption)
		if (!bool(attr(document, node, "subtotalTop"), true)) {
			subtotalsBelow.add(index)
			rewrite("subtotal position")
		}

		if (attr(document, node, "subtotalCaption") !== undefined) refresh("subtotal captions")
		if (bool(attr(document, node, "insertBlankRow"), false)) refresh("blank rows")
		if (bool(attr(document, node, "autoShow"), false)) refresh("top items filter")
		if (bool(attr(document, node, "hideNewItems"), false)) refresh("new items hidden")

		// Items without data show (showAll, on by default): this app shows the items records hold.
		if (bool(attr(document, node, "showAll"), true)) {
			if (onAxis) refresh("items without data")

			rewrite("items without data")
		}

		for (const attribute of document.attributes(node)) {
			const { name } = attribute

			if (MODELLED_FIELD.has(name) || SUBTOTALS.includes(name) || name === "xmlns" || name.startsWith("xmlns:")) continue

			const fallback = FIELD_DEFAULTS[name]

			if (
				name === "itemPageCount"
					? int(attribute.value, 10) !== 10
					: fallback === undefined || bool(attribute.value, fallback) !== fallback
			)
				rewrite("field settings")
		}

		const sortType = attr(document, node, "sortType") ?? "manual"

		if (childByLocal(document, node, "autoSortScope") >= 0 || sortType !== "manual") rewrite("sorting")
		if (sortType === "descending" && onAxis) refresh("sorting")

		const items = childByLocal(document, node, "items")

		if (items < 0) return

		let last: PivotItem | undefined

		for (const item of childElements(document, items)) {
			const type = attr(document, item, "t") ?? "data"

			if (type !== "data" && type !== "default") refresh("calculated items")
			if (bool(attr(document, item, "f"), false)) refresh("calculated items")
			if (attr(document, item, "n") !== undefined) rewrite("item captions")
			if (type !== "data") continue
			if (!bool(attr(document, item, "sd"), true) && onAxis) refresh("collapsed items")

			const key = keys[index]?.[int(attr(document, item, "x"), -1)]

			if (key === undefined) continue

			// Items in an order of their own (moved by hand, or added by a refresh after the others) show in it.
			const current = keyItem(key)

			if (sortType === "manual" && onAxis && last !== undefined && compareItems(last, current) > 0) refresh("item order")

			last = current

			if (!bool(attr(document, item, "h"), false)) continue

			let set = hidden.get(index)

			if (set === undefined) {
				set = new Set()
				hidden.set(index, set)
			}

			set.add(key)
		}
	})

	if (rowFields.includes(-2)) refresh("values on rows")

	// The table's form is its row fields' (compact when it has none); outline form and mixed forms are not laid out here.
	const rowForms = new Set(rowFields.map(field => forms[field] ?? "compact"))

	if (rowForms.has("outline")) refresh("outline form")
	if (rowForms.size > 1) refresh("mixed layout forms")

	const compact = !rowForms.has("tabular")

	if (forms.some(entry => entry !== (compact ? "compact" : "tabular"))) rewrite("mixed layout forms")
	if (compact && rowFields.some(field => subtotalsBelow.has(field))) refresh("subtotal position")

	// Report filters: one item chosen (item) hides the others.
	const filters: number[] = []
	const pageItems = new Map<number, string>()
	const pageFields = childByLocal(document, root, "pageFields")

	for (const node of pageFields < 0 ? [] : childElements(document, pageFields)) {
		const field = int(attr(document, node, "fld"), -1)

		if (field < 0) continue

		filters.push(field)

		const item = attr(document, node, "item")

		if (item === undefined) continue

		const items = childByLocal(document, childElements(document, pivotFields)[field] ?? -1, "items")
		const chosen = items < 0 ? undefined : childElements(document, items)[int(item, -1)]
		const chosenKey = chosen === undefined ? undefined : keys[field]?.[int(attr(document, chosen, "x"), -1)]

		if (chosenKey === undefined) continue

		pageItems.set(field, chosenKey)
		hidden.set(field, new Set((keys[field] ?? []).filter(key => key !== chosenKey)))
	}

	// Report filters side by side, or in columns of pageWrap: this app stacks them in one column.
	if ((overThenDown && filters.length > 1) || (pageWrap > 0 && filters.length > pageWrap)) refresh("report filter arrangement")

	// Data fields.
	const dataValues: PivotDataField[] = []
	const dataFormats: (number | undefined)[] = []
	const dataFields = childByLocal(document, root, "dataFields")

	for (const node of dataFields < 0 ? [] : childElements(document, dataFields)) {
		const field = int(attr(document, node, "fld"), -1)
		const fn = attr(document, node, "subtotal") ?? "sum"

		if (field < 0 || field >= fieldNames.length) continue
		if (!FUNCTIONS.has(fn)) refresh("data function")
		if ((attr(document, node, "showDataAs") ?? "normal") !== "normal") refresh("show values as")

		const numFmt = attr(document, node, "numFmtId")

		dataValues.push({
			field,
			fn: FUNCTIONS.has(fn) ? (fn as PivotFunction) : "sum",
			name: textAttr(document, node, "name") ?? fieldNames[field] ?? ""
		})
		dataFormats.push(numFmt === undefined ? undefined : int(numFmt, 0))
	}

	for (const name of ["formats", "conditionalFormats", "chartFormats", "pivotHierarchies", "rowHierarchiesUsage", "colHierarchiesUsage"])
		if (childByLocal(document, root, name) >= 0) rewrite(name)

	const filtersNode = childByLocal(document, root, "filters")
	const dateFilters = filtersNode < 0 ? new Map<number, PivotDateFilter>() : readDateFilters(document, filtersNode, fieldNames.length)

	// Date ranges are calculated, and kept as written when the cells are; a table written again does not write them.
	if (dateFilters === null) refresh("label and value filters")
	else if (dateFilters.size > 0) rewrite("date filters")

	const field = (index: number): boolean => index >= 0 && index < fieldNames.length
	const valuesIn = (list: readonly number[]): number => list.slice(0, list.indexOf(-2)).filter(field).length
	const valuesField = rowFields.includes(-2)
		? { axis: "row" as const, at: valuesIn(rowFields) }
		: colFields.includes(-2)
			? { axis: "column" as const, at: valuesIn(colFields) }
			: null

	const memberTexts = new Map<number, Map<string, string>>()

	if (options.memberTexts === true && cacheDocument !== null)
		for (const index of new Set([...hidden.keys(), ...pageItems.keys()])) {
			const node = cacheFields[index]
			const shared = node === undefined ? -1 : childByLocal(cacheDocument, node, "sharedItems")
			const byKey = new Map<string, string>()

			for (const item of shared < 0 ? [] : childElements(cacheDocument, shared)) {
				const text = cacheDocument.localName(item) === "s" ? (textAttr(cacheDocument, item, "v") ?? "") : ""

				if (text !== "") byKey.set(itemKey({ kind: "text", number: Number.NaN, text, format: "General" }), text)
			}

			memberTexts.set(index, byKey)
		}

	return {
		name: attr(document, root, "name") ?? "",
		cacheId: int(attr(document, root, "cacheId"), 0),
		location,
		source,
		fieldNames,
		layout: {
			rows: rowFields.filter(field),
			cols: colFields.filter(field),
			values: dataValues,
			filters: filters.filter(field),
			hidden,
			pageItems,
			compact,
			rowGrandTotals: bool(attr(document, root, "rowGrandTotals"), true),
			colGrandTotals: bool(attr(document, root, "colGrandTotals"), true),
			noSubtotals,
			captions,
			fieldCaptions
		},
		dataFormats,
		styleInfo: rawOf(document, childByLocal(document, root, "pivotTableStyleInfo")),
		extLst: rawOf(document, childByLocal(document, root, "extLst")),
		dataCaption: textAttr(document, root, "dataCaption") ?? PIVOT_TEXT_EN.values,
		attributes: { other, form },
		rewriteRefusal,
		refreshRefusal,
		refreshRefusals,
		valuesField,
		refreshOnLoad: cacheDocument !== null && cacheRoot >= 0 && bool(attr(cacheDocument, cacheRoot, "refreshOnLoad"), false),
		dateFilters: dateFilters ?? new Map(),
		newItemsShown,
		memberTexts
	}
}

// The name and location of a pivot table part, read without its cache (the sheet's list of tables).
export function readPivotHead(table: Uint8Array): { readonly name: string; readonly location: PivotLocation } | null {
	try {
		const document = parseXml(table)
		const root = document.documentElement()
		const node = childByLocal(document, root, "location")
		const ref = parseRef(attr(document, node, "ref") ?? "")

		if (document.localName(root) !== "pivotTableDefinition" || node < 0 || ref === null) return null

		return {
			name: attr(document, root, "name") ?? "",
			location: {
				ref,
				firstHeaderRow: int(attr(document, node, "firstHeaderRow"), 1),
				firstDataRow: int(attr(document, node, "firstDataRow"), 1),
				firstDataCol: int(attr(document, node, "firstDataCol"), 0),
				rowPageCount: int(attr(document, node, "rowPageCount"), 0),
				colPageCount: int(attr(document, node, "colPageCount"), 0)
			}
		}
	} catch {
		return null
	}
}

const EMPTY_CELL: PivotCell = { kind: "empty", number: Number.NaN, text: "", format: "General" }

// A cache value (§18.10.1: m, n, b, e, s, d) as a source cell holding it.
function cacheCell(document: XmlDocument, node: number, date1904: boolean): PivotCell {
	const value = attr(document, node, "v") ?? ""

	switch (document.localName(node)) {
		case "n":
			return NUMERIC.test(value.trim()) ? { kind: "number", number: Number(value), text: "", format: "General" } : EMPTY_CELL
		case "b":
			return { kind: "boolean", number: bool(value, false) ? 1 : 0, text: "", format: "General" }
		case "e":
			return { kind: "error", number: Number.NaN, text: decodeXstring(value), format: "General" }
		case "d": {
			const serial = cacheSerial(value, date1904)

			return Number.isNaN(serial) ? EMPTY_CELL : { kind: "number", number: serial, text: "", format: "General" }
		}
		case "s":
			return value === "" ? EMPTY_CELL : { kind: "text", number: Number.NaN, text: decodeXstring(value), format: "General" }
		default:
			return EMPTY_CELL
	}
}

// The records a cache holds (pivotCacheRecords, §18.10.1.68), each value as a cell: a field's x indexes its shared
// items. Null for records that do not match the cache's fields, or more than `maxCells` values.
export function readPivotRecords(
	cache: Uint8Array,
	records: Uint8Array,
	fieldNames: readonly string[],
	date1904: boolean,
	maxCells: number
): PivotTable | null {
	const cacheDocument = parseXml(cache)
	const fields = childByLocal(cacheDocument, cacheDocument.documentElement(), "cacheFields")
	const shared: PivotCell[][] = []

	for (
		let field = fields < 0 ? -1 : cacheDocument.firstChildElement(fields);
		field >= 0;
		field = cacheDocument.nextSiblingElement(field)
	) {
		if (cacheDocument.localName(field) !== "cacheField") continue

		const items = childByLocal(cacheDocument, field, "sharedItems")

		shared.push(items < 0 ? [] : childElements(cacheDocument, items).map(node => cacheCell(cacheDocument, node, date1904)))
	}

	const width = fieldNames.length

	if (shared.length !== width || width === 0) return null

	const document = parseXml(records)
	const root = document.documentElement()

	if (document.localName(root) !== "pivotCacheRecords") return null

	let count = 0

	for (let record = document.firstChildElement(root); record >= 0; record = document.nextSiblingElement(record))
		if (document.localName(record) === "r") count++

	if (count * width > maxCells) return null

	// Each record's values, by record then field.
	const nodes = new Int32Array(count * width)
	let at = 0

	for (let record = document.firstChildElement(root); record >= 0; record = document.nextSiblingElement(record)) {
		if (document.localName(record) !== "r") continue

		let field = 0

		for (let value = document.firstChildElement(record); value >= 0; value = document.nextSiblingElement(value)) {
			if (document.localName(value) === "extLst") continue
			if (field === width) return null

			// An index naming no shared item of the field (a malformed cache): the records cannot be read.
			if (document.localName(value) === "x") {
				const index = attr(document, value, "v")
				// Without an index: the first item.
				const item = index === undefined ? 0 : int(index, -1)

				if (!Number.isSafeInteger(item) || item < 0 || item >= (shared[field]?.length ?? 0)) return null
			}

			nodes[at + field] = value
			field++
		}

		if (field !== width) return null

		at += width
	}

	return pivotTable(fieldNames, count, (record, field) => {
		const node = nodes[record * width + field] ?? -1

		if (document.localName(node) !== "x") return cacheCell(document, node, date1904)

		return shared[field]?.[int(attr(document, node, "v"), 0)] ?? EMPTY_CELL
	})
}

// --- Writing ---

export interface PivotCacheField {
	readonly name: string
	// The items in ascending order when the table shows the field (an area holds it), else null.
	readonly items: readonly PivotItem[] | null
}

function number(value: number): string {
	return String(value)
}

function sharedItems(items: readonly PivotItem[] | null): string {
	if (items === null) return "<sharedItems/>"

	let numbers = 0
	let integers = 0
	let others = 0
	let blank = false
	let long = false
	let min = Number.POSITIVE_INFINITY
	let max = Number.NEGATIVE_INFINITY

	const body = items
		.map(item => {
			switch (item.kind) {
				case "number":
					numbers++
					if (Number.isInteger(item.number)) integers++
					min = Math.min(min, item.number)
					max = Math.max(max, item.number)

					return `<n v="${number(item.number)}"/>`
				case "boolean":
					others++

					return `<b v="${item.number !== 0 ? "1" : "0"}"/>`
				case "error":
					others++

					return `<e v="${xstringAttribute(item.label)}"/>`
				case "blank":
					blank = true

					return "<m/>"
				case "text":
					others++
					if (item.label.length > 255) long = true

					return `<s v="${xstringAttribute(item.label)}"/>`
			}
		})
		.join("")
	let flags = ""

	if (numbers > 0) {
		if (others === 0) flags += blank ? ' containsString="0"' : ' containsSemiMixedTypes="0" containsString="0"'
		else flags += ' containsMixedTypes="1"'

		flags += ` containsNumber="1"${integers === numbers ? ' containsInteger="1"' : ""} minValue="${number(min)}" maxValue="${number(max)}"`
	} else if (others === 0 && blank) flags += ' containsString="0"'

	if (blank) flags += ' containsBlank="1"'
	if (long) flags += ' longText="1"'

	return `<sharedItems${flags} count="${String(items.length)}">${body}</sharedItems>`
}

// A cache definition sourced from `sheet`!`ref` (or a named source), its records related as `recordsId`.
export function cachePart(options: {
	readonly strict: boolean
	readonly source: PivotSourceRef
	readonly fields: readonly PivotCacheField[]
	readonly recordsId: string
}): Uint8Array {
	const ns = namespacesOf(options.strict)
	const { source } = options
	const worksheet =
		source.name !== null
			? `<worksheetSource name="${escapeAttribute(source.name)}"/>`
			: `<worksheetSource ref="${source.ref === null ? "A1" : rangeText(source.ref)}" sheet="${escapeAttribute(source.sheet ?? "")}"/>`
	const fields = options.fields
		.map(field => `<cacheField name="${xstringAttribute(field.name)}" numFmtId="0">${sharedItems(field.items)}</cacheField>`)
		.join("")

	return encodeUtf8(
		`${DECLARATION}<pivotCacheDefinition xmlns="${ns.main}" xmlns:r="${ns.relationships}" r:id="${escapeAttribute(options.recordsId)}" refreshOnLoad="1" createdVersion="6" refreshedVersion="6" minRefreshableVersion="3">` +
			`<cacheSource type="worksheet">${worksheet}</cacheSource><cacheFields count="${String(options.fields.length)}">${fields}</cacheFields></pivotCacheDefinition>`
	)
}

// The records of a cache refreshed on load: none.
export function recordsPart(strict: boolean): Uint8Array {
	const ns = namespacesOf(strict)

	return encodeUtf8(`${DECLARATION}<pivotCacheRecords xmlns="${ns.main}" xmlns:r="${ns.relationships}" count="0"/>`)
}

export function locationMarkup(location: PivotLocation): string {
	const pages =
		location.rowPageCount > 0
			? ` rowPageCount="${String(location.rowPageCount)}" colPageCount="${String(Math.max(1, location.colPageCount))}"`
			: ""

	return `<location ref="${rangeText(location.ref)}" firstHeaderRow="${String(location.firstHeaderRow)}" firstDataRow="${String(location.firstDataRow)}" firstDataCol="${String(location.firstDataCol)}"${pages}/>`
}

const DEFAULT_STYLE =
	'<pivotTableStyleInfo name="PivotStyleLight16" showRowHeaders="1" showColHeaders="1" showRowStripes="0" showColStripes="0" showLastColumn="1"/>'

// A new table's own captions, those that differ from what a table without them shows (dataCaption is always written).
function captionAttributes(captions: PivotCaptions | undefined): string {
	const own: readonly (readonly [string, string | undefined, string])[] = [
		["grandTotalCaption", captions?.grandTotal, PIVOT_TEXT_EN.grandTotal],
		["rowHeaderCaption", captions?.rowHeader, PIVOT_TEXT_EN.rowLabels],
		["colHeaderCaption", captions?.colHeader, PIVOT_TEXT_EN.columnLabels]
	]

	return own
		.map(([name, caption, shown]) => (caption === undefined || caption === shown ? "" : ` ${name}="${xstringAttribute(caption)}"`))
		.join("")
}

// A pivot table part for `layout` over a cache of `fields` (each field's items as the cache lists them).
export function tablePart(options: {
	readonly strict: boolean
	readonly name: string
	readonly cacheId: number
	readonly location: PivotLocation
	readonly fields: readonly PivotCacheField[]
	readonly layout: PivotLayout
	readonly dataFormats: readonly (number | undefined)[]
	readonly dataCaption: string
	readonly styleInfo: string | null
	readonly extLst: string | null
	// A table written again: the root attributes it keeps (its form's while the form stays); null for a new table.
	readonly attributes: { readonly other: string; readonly form: string | null } | null
}): Uint8Array {
	const ns = namespacesOf(options.strict)
	const { layout } = options
	const axes = new Map<number, string>()

	for (const field of layout.rows) axes.set(field, "axisRow")
	for (const field of layout.cols) axes.set(field, "axisCol")
	for (const field of layout.filters) axes.set(field, "axisPage")

	const data = new Set(layout.values.map(value => value.field))
	const form = layout.compact ? "" : ' compact="0" outline="0"'
	const pageItem = (field: number): string => {
		const key = layout.pageItems?.get(field)
		const x = key === undefined ? -1 : (options.fields[field]?.items?.findIndex(item => item.key === key) ?? -1)

		return x < 0 ? "" : ` item="${String(x)}"`
	}
	const pivotFields = options.fields
		.map((field, index) => {
			const axis = axes.get(index)
			const caption = layout.fieldCaptions?.get(index)
			const head = `<pivotField${caption === undefined ? "" : ` name="${xstringAttribute(caption)}"`}${axis === undefined ? "" : ` axis="${axis}"`}${data.has(index) ? ' dataField="1"' : ""}${form} showAll="0"${layout.noSubtotals.has(index) ? ' defaultSubtotal="0"' : ""}`
			const single = axis === "axisPage" && pageItem(index) !== ""
			const hidden = single ? undefined : layout.hidden.get(index)
			const multiple = axis === "axisPage" && hidden !== undefined && hidden.size > 0 ? ' multipleItemSelectionAllowed="1"' : ""

			if (axis === undefined || field.items === null) return `${head}${multiple}/>`

			const items = field.items.map((item, x) => `<item${hidden?.has(item.key) === true ? ' h="1"' : ""} x="${String(x)}"/>`).join("")
			const subtotal = layout.noSubtotals.has(index) ? "" : '<item t="default"/>'
			const count = field.items.length + (subtotal === "" ? 0 : 1)

			return `${head}${multiple}><items count="${String(count)}">${items}${subtotal}</items></pivotField>`
		})
		.join("")
	const list = (name: string, fields: readonly number[]): string =>
		fields.length === 0
			? ""
			: `<${name} count="${String(fields.length)}">${fields.map(field => `<field x="${String(field)}"/>`).join("")}</${name}>`
	const cols = layout.values.length > 1 ? [...layout.cols, -2] : layout.cols
	const pages =
		layout.filters.length === 0
			? ""
			: `<pageFields count="${String(layout.filters.length)}">${layout.filters.map(field => `<pageField fld="${String(field)}"${pageItem(field)} hier="-1"/>`).join("")}</pageFields>`
	const dataFields =
		layout.values.length === 0
			? ""
			: `<dataFields count="${String(layout.values.length)}">${layout.values
					.map((value, index) => {
						const format = options.dataFormats[index]

						return `<dataField name="${xstringAttribute(value.name)}" fld="${String(value.field)}"${value.fn === "sum" ? "" : ` subtotal="${value.fn}"`} baseField="0" baseItem="0"${format === undefined ? "" : ` numFmtId="${String(format)}"`}/>`
					})
					.join("")}</dataFields>`
	const totals = `${layout.rowGrandTotals ? "" : ' rowGrandTotals="0"'}${layout.colGrandTotals ? "" : ' colGrandTotals="0"'}`
	const kept = options.attributes
	const tableForm = kept?.form ?? (layout.compact ? ' outline="1" outlineData="1"' : ' compact="0" compactData="0"')
	const settings =
		kept === null
			? ' applyNumberFormats="0" applyBorderFormats="0" applyFontFormats="0" applyPatternFormats="0" applyAlignmentFormats="0" applyWidthHeightFormats="1" updatedVersion="6" minRefreshableVersion="3" useAutoFormatting="1" itemPrintTitles="1" createdVersion="6" indent="0" multipleFieldFilters="0"' +
				captionAttributes(layout.captions)
			: kept.other

	return encodeUtf8(
		`${DECLARATION}<pivotTableDefinition xmlns="${ns.main}" name="${escapeAttribute(options.name)}" cacheId="${String(options.cacheId)}" dataCaption="${xstringAttribute(options.dataCaption)}"${totals}${settings}${tableForm}>` +
			locationMarkup(options.location) +
			`<pivotFields count="${String(options.fields.length)}">${pivotFields}</pivotFields>` +
			list("rowFields", layout.rows) +
			list("colFields", cols) +
			pages +
			dataFields +
			(options.styleInfo ?? DEFAULT_STYLE) +
			(options.extLst ?? "") +
			"</pivotTableDefinition>"
	)
}

// The pivot table part with its location set to `location` and its row and column items left out (the readers lay
// them out again): what a refresh changes in a table it does not write again.
export function relocatedTable(table: Uint8Array, location: PivotLocation): Uint8Array {
	const document = parseXml(table)
	const root = document.documentElement()
	const node = childByLocal(document, root, "location")
	const pieces: string[] = []
	let at = 0
	const cut = (start: number, end: number, insert: string): void => {
		pieces.push(decodeUtf8(table.subarray(at, start)), insert)
		at = end
	}

	for (const child of childElements(document, root)) {
		const local = document.localName(child)

		if (child === node)
			cut(document.start(child), document.end(child), locationMarkup(location).replace("<location", `<${document.name(child)}`))
		else if (local === "rowItems" || local === "colItems") cut(document.start(child), document.end(child), "")
	}

	pieces.push(decodeUtf8(table.subarray(at)))

	return encodeUtf8(pieces.join(""))
}

// A start tag (`markup` an element's text) with attributes set (null removes one).
function retagged(markup: string, set: Readonly<Record<string, string | null>>): string {
	const close = markup.indexOf(">")
	const selfClosing = markup.charAt(close - 1) === "/"
	let head = markup.slice(0, selfClosing ? close - 1 : close)

	for (const [name, value] of Object.entries(set)) {
		head = head.replace(new RegExp(`\\s${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`), "")

		if (value !== null) head += ` ${name}="${escapeAttribute(value)}"`
	}

	return head + markup.slice(selfClosing ? close - 1 : close)
}

// The table's filter on a field's dates (as a timeline writes it: whole days, its own name and id).
function dateFilterMarkup(p: string, field: number, filter: PivotDateFilter): string {
	return (
		`<${p}filter fld="${String(field)}" type="dateBetween" evalOrder="-1" id="${String(filter.id)}" name="${escapeAttribute(filter.name)}">` +
		`<${p}autoFilter ref="A1"><${p}filterColumn colId="0"><${p}customFilters and="1">` +
		`<${p}customFilter operator="greaterThanOrEqual" val="${String(filter.start)}"/><${p}customFilter operator="lessThanOrEqual" val="${String(filter.end)}"/>` +
		`</${p}customFilters></${p}filterColumn></${p}autoFilter>` +
		`<${p}extLst><${p}ext xmlns:x15="http://schemas.microsoft.com/office/spreadsheetml/2010/11/main" uri="{0605FD5F-26C8-4aeb-8148-2DB25E43FE9A}"><x15:pivotFilter useWholeDay="1"/></${p}ext></${p}extLst>` +
		`</${p}filter>`
	)
}

// Elements after filters in a pivotTableDefinition (§A.2 CT_pivotTableDefinition).
const AFTER_FILTERS: ReadonlySet<string> = new Set(["rowHierarchiesUsage", "colHierarchiesUsage", "extLst"])

// The pivot table part refreshed (relocatedTable) with one field's filter set: the items `hidden` names (by key; the
// cache's items `keys` by index) hidden, listed when the field listed none; and, when `dates` is given, its date
// range filter set (null removes it). The rest stays as written.
export function filteredTable(
	table: Uint8Array,
	location: PivotLocation,
	field: number,
	change: {
		readonly keys: readonly string[]
		readonly hidden: ReadonlySet<string> | null
		readonly dates?: PivotDateFilter | null
	}
): Uint8Array {
	const relocated = relocatedTable(table, location)
	const document = parseXml(relocated)
	const root = document.documentElement()
	const text = (node: number): string => decodeUtf8(document.raw(node))
	const pieces: string[] = []
	let at = 0
	const cut = (start: number, end: number, insert: string): void => {
		pieces.push(decodeUtf8(relocated.subarray(at, start)), insert)
		at = end
	}
	const p = document.prefix(root) === "" ? "" : `${document.prefix(root)}:`
	const pageFields = childByLocal(document, root, "pageFields")
	let filtersDone = change.dates === undefined

	for (const child of childElements(document, root)) {
		const local = document.localName(child)

		if (local === "pivotFields" && change.hidden !== null) {
			const node = childElements(document, child).filter(entry => document.localName(entry) === "pivotField")[field]

			if (node === undefined) continue

			const hidden = change.hidden
			const page = attr(document, node, "axis") === "axisPage"
			const multiple = page && hidden.size > 0 ? { multipleItemSelectionAllowed: "1" } : {}
			const items = childByLocal(document, node, "items")
			let markup: string

			if (items >= 0) {
				const inner = childElements(document, items)
					.map(item => {
						const raw = text(item)

						if ((attr(document, item, "t") ?? "data") !== "data") return raw

						const key = change.keys[int(attr(document, item, "x"), -1)]

						return key === undefined ? raw : retagged(raw, { h: hidden.has(key) ? "1" : null })
					})
					.join("")
				const ownBytes = document.raw(node)
				const headEnd = ownBytes.indexOf(0x3e) + 1
				const itemsStart = document.start(items) - document.start(node)
				const itemsEnd = document.end(items) - document.start(node)
				const itemsBytes = ownBytes.subarray(itemsStart, itemsEnd)
				const tag = decodeUtf8(itemsBytes.subarray(0, itemsBytes.indexOf(0x3e) + 1))
				const open = tag.endsWith("/>") ? `${tag.slice(0, -2)}>` : tag
				const closing = `</${document.name(items)}>`

				markup =
					retagged(decodeUtf8(ownBytes.subarray(0, headEnd)), multiple) +
					decodeUtf8(ownBytes.subarray(headEnd, itemsStart)) +
					open +
					inner +
					closing +
					decodeUtf8(ownBytes.subarray(itemsEnd))
			} else {
				const q = document.prefix(node) === "" ? "" : `${document.prefix(node)}:`
				const subtotal = bool(attr(document, node, "defaultSubtotal"), true) ? `<${q}item t="default"/>` : ""
				const list = change.keys.map((key, x) => `<${q}item${hidden.has(key) ? ' h="1"' : ""} x="${String(x)}"/>`).join("")
				const count = change.keys.length + (subtotal === "" ? 0 : 1)
				const own = text(node)
				const head = retagged(own.slice(0, own.indexOf(">") + 1), multiple)
				const selfClosing = head.endsWith("/>")
				const open = selfClosing ? `${head.slice(0, -2)}>` : head

				markup = selfClosing
					? `${open}<${q}items count="${String(count)}">${list}${subtotal}</${q}items></${document.name(node)}>`
					: `${open}<${q}items count="${String(count)}">${list}${subtotal}</${q}items>${own.slice(own.indexOf(">") + 1)}`
			}

			const fields = childElements(document, child)
			const before = fields.indexOf(node)

			cut(document.start(child), document.end(child), "")
			pieces.push(
				decodeUtf8(
					relocated.subarray(document.start(child), fields[0] === undefined ? document.end(child) : document.start(fields[0]))
				)
			)

			for (const [k, entry] of fields.entries()) pieces.push(k === before ? markup : text(entry))

			const last = fields.at(-1)

			pieces.push(decodeUtf8(relocated.subarray(last === undefined ? document.end(child) : document.end(last), document.end(child))))
		} else if (child === pageFields && change.hidden !== null) {
			const entries = childElements(document, child).map(entry =>
				int(attr(document, entry, "fld"), -1) === field ? retagged(text(entry), { item: null }) : text(entry)
			)
			const own = text(child)

			cut(
				document.start(child),
				document.end(child),
				`${own.slice(0, own.indexOf(">") + 1)}${entries.join("")}</${document.name(child)}>`
			)
		} else if (local === "filters" && !filtersDone) {
			filtersDone = true

			const kept = childElements(document, child)
				.filter(entry => int(attr(document, entry, "fld"), -1) !== field)
				.map(text)
			const q = document.prefix(child) === "" ? "" : `${document.prefix(child)}:`

			if (change.dates !== null && change.dates !== undefined) kept.push(dateFilterMarkup(q, field, change.dates))

			cut(
				document.start(child),
				document.end(child),
				kept.length === 0
					? ""
					: `<${document.name(child)} count="${String(kept.length)}">${kept.join("")}</${document.name(child)}>`
			)
		} else if (AFTER_FILTERS.has(local) && !filtersDone) {
			filtersDone = true

			if (change.dates !== null && change.dates !== undefined)
				cut(
					document.start(child),
					document.start(child),
					`<${p}filters count="1">${dateFilterMarkup(p, field, change.dates)}</${p}filters>`
				)
		}
	}

	if (!filtersDone && change.dates !== null && change.dates !== undefined) {
		const close = relocated.lastIndexOf(0x3c)

		cut(close, close, `<${p}filters count="1">${dateFilterMarkup(p, field, change.dates)}</${p}filters>`)
	}

	pieces.push(decodeUtf8(relocated.subarray(at)))

	return encodeUtf8(pieces.join(""))
}

// The cache definition set to refresh on load.
export function refreshingCache(cache: Uint8Array): Uint8Array {
	const document = parseXml(cache)
	const root = document.documentElement()

	if (bool(attr(document, root, "refreshOnLoad"), false)) return cache

	if (attr(document, root, "refreshOnLoad") !== undefined) {
		const editor = new XmlEditor(document)

		editor.setAttribute(root, "refreshOnLoad", "1")

		return editor.serialize()
	}

	// The attribute goes right after the root's name: no other attribute's bytes move.
	const start = document.start(root) + 1 + document.name(root).length

	return encodeUtf8(`${decodeUtf8(cache.subarray(0, start))} refreshOnLoad="1"${decodeUtf8(cache.subarray(start))}`)
}

// The cacheIds the workbook's pivotCaches section lists.
export function cacheIds(section: string): number[] {
	const ids: number[] = []

	for (const match of section.matchAll(/<(?:\w+:)?pivotCache\b[^>]*?\bcacheId="(\d+)"/g)) ids.push(Number(match[1]))

	return ids
}

// The cacheIds the workbook takes: those its pivotCaches section lists and those its extLst lists (a timeline's cache
// is listed there, in x15:timelineCachePivotCaches, and shares the id space).
export function takenCacheIds(caches: string, extLst: string): Set<number> {
	const taken = new Set(cacheIds(caches))

	for (const match of extLst.matchAll(/\bcacheId\s*=\s*["'](\d+)["']/g)) taken.add(Number(match[1]))

	return taken
}

// The pivotCaches section with a cache added (`prefix`: the workbook's SpreadsheetML prefix, "" for the default
// namespace; `relationships`: the prefix bound to the relationships namespace at the root, null when none is).
export function withCache(
	section: string,
	cacheId: number,
	relationshipId: string,
	prefix: string,
	relationships: string | null,
	strict: boolean
): string {
	const p = prefix === "" ? "" : `${prefix}:`
	const r = relationships === null || relationships === "" ? "r" : relationships
	const declare = relationships === null || relationships === "" ? ` xmlns:r="${namespacesOf(strict).relationships}"` : ""
	const entry = `<${p}pivotCache cacheId="${String(cacheId)}"${declare} ${r}:id="${escapeAttribute(relationshipId)}"/>`
	const close = section.lastIndexOf(`</${p}pivotCaches>`)

	if (section === "" || close < 0) return `<${p}pivotCaches>${entry}</${p}pivotCaches>`

	return `${section.slice(0, close)}${entry}${section.slice(close)}`
}

// The pivotCaches section without the cache related as `relationshipId` ("" when it was the last: the element
// needs one), and that cache's cacheId; null when the section does not list it.
export function withoutCache(section: string, relationshipId: string): { readonly section: string; readonly cacheId: number } | null {
	const entries = [...section.matchAll(/<(?:[\w.-]+:)?pivotCache\b([^>]*?)(?:\/>|>\s*<\/(?:[\w.-]+:)?pivotCache\s*>)/g)]
	const found = entries.find(match => attributeOf(match[1] ?? "", "id", true) === relationshipId)

	if (found === undefined) return null

	const cacheId = Number(attributeOf(found[1] ?? "", "cacheId", false))

	if (entries.length === 1) return { section: "", cacheId }

	return { section: section.slice(0, found.index) + section.slice(found.index + found[0].length), cacheId }
}

// An attribute's value in a start tag's attribute text: `prefixed`, the one named with any prefix (r:id).
function attributeOf(text: string, name: string, prefixed: boolean): string | undefined {
	const pattern = prefixed
		? new RegExp(`\\s[\\w.-]+:${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)
		: new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)
	const match = pattern.exec(text)

	return match === null ? undefined : (match[1] ?? match[2])
}
