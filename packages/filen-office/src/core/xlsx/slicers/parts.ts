import { decodeUtf8, encodeUtf8, escapeAttribute, parseXml, type XmlDocument } from "../../xml/index"
import { isoSerial } from "../../sheet/numfmt/date"
import { decodeXstring } from "../model/strings"
import { childByLocal, childElements } from "../refs/markup"

// Slicers and timelines as SpreadsheetML 2010 and 2013 write them ([MS-XLSX] 2.6.x): a sheet's slicers part lists
// the slicers it shows (CT_Slicer: name, cache, caption, columns), its timelines part its timelines (CT_Timeline); a
// slicer cache (CT_SlicerCacheDefinition) names the field it filters and where (a table's column, by the
// x15:tableSlicerCache extension, or pivot tables, with the state of each item), a timeline cache
// (CT_TimelineCacheDefinition) a pivot table field's dates, the range selected and the range shown. Everything is read
// leniently: what does not read is left as written.

export const SLICER_CACHE_TYPE = "application/vnd.ms-excel.slicerCache+xml"
export const TIMELINE_CACHE_TYPE = "application/vnd.ms-excel.timelineCache+xml"

export interface SlicerView {
	readonly name: string
	readonly cache: string
	readonly caption: string
	readonly showCaption: boolean
	readonly columns: number
	// A button's height, in EMU.
	readonly rowHeight: number
	readonly style: string
}

// A timeline's scale: years, quarters, months or days (CT_Timeline level).
export type TimelineLevel = 0 | 1 | 2 | 3

export interface TimelineView {
	readonly name: string
	readonly cache: string
	readonly caption: string
	readonly level: TimelineLevel
	readonly showHeader: boolean
	readonly showSelectionLabel: boolean
	readonly showTimeLevel: boolean
	readonly style: string
}

// A pivot table a cache filters: its sheet's sheetId (tabId) and its name.
export interface SlicerPivotTable {
	readonly tabId: number
	readonly name: string
}

export type SlicerSortOrder = "ascending" | "descending"
// Items no record holds (under the other filters): dimmed and listed last, dimmed in place, or listed as the others.
export type SlicerCrossFilter = "showItemsWithDataAtTop" | "showItemsWithNoData" | "none"

export interface SlicerCacheItem {
	// The pivot cache's shared item.
	readonly x: number
	readonly selected: boolean
	readonly noData: boolean
}

export interface SlicerCacheRecord {
	readonly part: string
	readonly name: string
	readonly sourceName: string
	readonly sortOrder: SlicerSortOrder
	readonly crossFilter: SlicerCrossFilter
	// Items no record holds are to be hidden (x15:slicerCacheHideItemsWithNoData), whatever `crossFilter` says.
	readonly hidesNoData: boolean
	// A table slicer: the table's id and its column's id.
	readonly table: { readonly id: number; readonly column: number } | null
	// A pivot slicer: the tables it filters and its items.
	readonly pivot: { readonly tables: readonly SlicerPivotTable[]; readonly items: readonly SlicerCacheItem[] } | null
}

export interface DateRange {
	readonly start: number
	readonly end: number
}

export interface TimelineCacheRecord {
	readonly part: string
	readonly name: string
	readonly sourceName: string
	readonly tables: readonly SlicerPivotTable[]
	// The pivot tables' filter it sets (null when it sets none).
	readonly filterId: number | null
	// Serials in the workbook's date system; the end is a whole day included.
	readonly selection: DateRange | null
	readonly bounds: DateRange | null
}

function attribute(document: XmlDocument, node: number, name: string): string | undefined {
	return node < 0 ? undefined : document.attribute(node, name)
}

// An ST_Xstring attribute as the text it stands for.
function textAttribute(document: XmlDocument, node: number, name: string): string | undefined {
	const value = attribute(document, node, name)

	return value === undefined ? undefined : decodeXstring(value)
}

function integer(value: string | undefined, fallback: number): number {
	return value !== undefined && /^\s*-?\d+\s*$/.test(value) ? Number(value) : fallback
}

function flag(value: string | undefined, fallback: boolean): boolean {
	if (value === undefined) return fallback

	return value === "1" || value === "true" ? true : value === "0" || value === "false" ? false : fallback
}

function named(document: XmlDocument, root: number, local: string): number[] {
	return root < 0 ? [] : childElements(document, root).filter(node => document.localName(node) === local)
}

function parsed(bytes: Uint8Array): { document: XmlDocument; root: number } | null {
	try {
		const document = parseXml(bytes)

		return { document, root: document.documentElement() }
	} catch {
		return null
	}
}

// The slicers a sheet's slicers part lists.
export function readSlicers(bytes: Uint8Array): SlicerView[] {
	const read = parsed(bytes)

	if (read === null) return []

	const { document, root } = read

	return named(document, root, "slicer").flatMap(node => {
		const name = textAttribute(document, node, "name")
		const cache = attribute(document, node, "cache")

		if (name === undefined || cache === undefined) return []

		return [
			{
				name,
				cache,
				caption: textAttribute(document, node, "caption") ?? name,
				showCaption: flag(attribute(document, node, "showCaption"), true),
				columns: Math.max(1, Math.min(20_000, integer(attribute(document, node, "columnCount"), 1))),
				rowHeight: Math.max(0, integer(attribute(document, node, "rowHeight"), 241_300)),
				style: attribute(document, node, "style") ?? "SlicerStyleLight1"
			}
		]
	})
}

// The timelines a sheet's timelines part lists.
export function readTimelines(bytes: Uint8Array): TimelineView[] {
	const read = parsed(bytes)

	if (read === null) return []

	const { document, root } = read

	return named(document, root, "timeline").flatMap(node => {
		const name = textAttribute(document, node, "name")
		const cache = attribute(document, node, "cache")

		if (name === undefined || cache === undefined) return []

		const level = integer(attribute(document, node, "level"), 2)

		return [
			{
				name,
				cache,
				caption: textAttribute(document, node, "caption") ?? name,
				level: (level >= 0 && level <= 3 ? level : 2) as TimelineLevel,
				showHeader: flag(attribute(document, node, "showHeader"), true),
				showSelectionLabel: flag(attribute(document, node, "showSelectionLabel"), true),
				showTimeLevel: flag(attribute(document, node, "showTimeLevel"), true),
				style: attribute(document, node, "style") ?? "TimeSlicerStyleLight1"
			}
		]
	})
}

// The slicer or timeline a drawing's frame shows. The frame holds the name as plain text (a line break is one, not
// _x000a_); a frame earlier versions wrote may hold it escaped as the part does.
export function viewNamed<T extends { readonly name: string }>(views: readonly T[], shown: string): T | undefined {
	return views.find(view => view.name === shown) ?? views.find(view => view.name === decodeXstring(shown))
}

function pivotTables(document: XmlDocument, root: number): SlicerPivotTable[] {
	return named(document, childByLocal(document, root, "pivotTables"), "pivotTable").flatMap(node => {
		const name = attribute(document, node, "name")
		const tabId = integer(attribute(document, node, "tabId"), -1)

		return name === undefined || tabId < 0 ? [] : [{ tabId, name }]
	})
}

function sortOrder(value: string | undefined): SlicerSortOrder {
	return value === "descending" ? "descending" : "ascending"
}

function crossFilter(value: string | undefined): SlicerCrossFilter {
	return value === "none" || value === "showItemsWithNoData" ? value : "showItemsWithDataAtTop"
}

// A slicer cache; null when it does not read or filters neither a table nor pivot tables (an OLAP slicer).
export function readSlicerCache(part: string, bytes: Uint8Array): SlicerCacheRecord | null {
	const read = parsed(bytes)

	if (read === null || read.root < 0 || read.document.localName(read.root) !== "slicerCacheDefinition") return null

	const { document, root } = read
	const name = attribute(document, root, "name")
	const sourceName = textAttribute(document, root, "sourceName")

	if (name === undefined || sourceName === undefined) return null

	const tabular = childByLocal(document, childByLocal(document, root, "data"), "tabular")
	let table: SlicerCacheRecord["table"] = null
	let tableSettings = -1
	let hidesNoData = false

	for (const ext of named(document, childByLocal(document, root, "extLst"), "ext")) {
		if (childByLocal(document, ext, "slicerCacheHideItemsWithNoData") >= 0) hidesNoData = true

		const found = childByLocal(document, ext, "tableSlicerCache")

		if (found < 0) continue

		const id = integer(attribute(document, found, "tableId"), -1)
		const column = integer(attribute(document, found, "column"), -1)

		if (id >= 0 && column >= 0) {
			table = { id, column }
			tableSettings = found
		}
	}

	const settings = table !== null ? tableSettings : tabular

	if (table === null && tabular < 0) return null

	return {
		part,
		name,
		sourceName,
		sortOrder: sortOrder(attribute(document, settings, "sortOrder")),
		crossFilter: crossFilter(attribute(document, settings, "crossFilter")),
		hidesNoData,
		table,
		pivot:
			table !== null
				? null
				: {
						tables: pivotTables(document, root),
						items: named(document, childByLocal(document, tabular, "items"), "i").map(node => ({
							x: integer(attribute(document, node, "x"), -1),
							selected: flag(attribute(document, node, "s"), false),
							noData: flag(attribute(document, node, "nd"), false)
						}))
					}
	}
}

function dateOf(document: XmlDocument, node: number, name: string, date1904: boolean): number {
	const value = attribute(document, node, name)

	return value === undefined ? Number.NaN : isoSerial(value, date1904)
}

function rangeOf(document: XmlDocument, node: number, date1904: boolean): DateRange | null {
	const start = dateOf(document, node, "startDate", date1904)
	const end = dateOf(document, node, "endDate", date1904)

	return Number.isFinite(start) && Number.isFinite(end) && end >= start ? { start, end } : null
}

export function readTimelineCache(part: string, bytes: Uint8Array, date1904: boolean): TimelineCacheRecord | null {
	const read = parsed(bytes)

	if (read === null || read.root < 0 || read.document.localName(read.root) !== "timelineCacheDefinition") return null

	const { document, root } = read
	const name = attribute(document, root, "name")
	const sourceName = textAttribute(document, root, "sourceName")

	if (name === undefined || sourceName === undefined) return null

	const state = childByLocal(document, root, "state")
	const filtering = (attribute(document, state, "filterType") ?? "unknown") !== "unknown"
	const filterId = integer(attribute(document, state, "filterId"), -1)

	return {
		part,
		name,
		sourceName,
		tables: pivotTables(document, root),
		filterId: filterId >= 0 ? filterId : null,
		selection: filtering && state >= 0 ? rangeOf(document, childByLocal(document, state, "selection"), date1904) : null,
		bounds: state < 0 ? null : rangeOf(document, childByLocal(document, state, "bounds"), date1904)
	}
}

// --- Writing ---

// A start tag's text with attributes set (null removes one).
function retag(tag: string, set: Readonly<Record<string, string | null>>): string {
	const selfClosing = tag.endsWith("/>")
	let head = tag.slice(0, selfClosing ? -2 : -1)

	for (const [name, value] of Object.entries(set)) {
		head = head.replace(new RegExp(`\\s${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`), "")

		if (value !== null) head += ` ${name}="${escapeAttribute(value)}"`
	}

	return head + (selfClosing ? "/>" : ">")
}

function startTag(bytes: Uint8Array, document: XmlDocument, node: number): string {
	const own = bytes.subarray(document.start(node), document.end(node))

	return decodeUtf8(own.subarray(0, own.indexOf(0x3e) + 1))
}

// Bytes with ranges replaced, in order.
function spliced(bytes: Uint8Array, cuts: readonly { readonly start: number; readonly end: number; readonly text: string }[]): Uint8Array {
	const pieces: string[] = []
	let at = 0

	for (const cut of [...cuts].sort((a, b) => a.start - b.start)) {
		pieces.push(decodeUtf8(bytes.subarray(at, cut.start)), cut.text)
		at = cut.end
	}

	pieces.push(decodeUtf8(bytes.subarray(at)))

	return encodeUtf8(pieces.join(""))
}

// A pivot slicer cache with its items' states set (by place); null when it has no items list.
export function slicerCacheWithItems(bytes: Uint8Array, items: readonly SlicerCacheItem[]): Uint8Array | null {
	const read = parsed(bytes)

	if (read === null) return null

	const { document, root } = read
	const list = childByLocal(document, childByLocal(document, childByLocal(document, root, "data"), "tabular"), "items")

	if (list < 0) return null

	const nodes = named(document, list, "i")
	const cuts = nodes.flatMap((node, k) => {
		const item = items[k]

		if (item === undefined) return []

		const tag = startTag(bytes, document, node)

		return [
			{
				start: document.start(node),
				end: document.start(node) + encodeUtf8(tag).length,
				text: retag(tag, { s: item.selected ? "1" : null, nd: item.noData ? "1" : null })
			}
		]
	})

	return spliced(bytes, cuts)
}

// An ISO 8601 date-time of a serial in the workbook's date system (as timeline caches write them).
export function serialIso(serial: number, date1904: boolean): string {
	const day = Math.floor(serial)
	// The 1900 system counts a day 60 (1900-02-29) that never was.
	const days = date1904 ? day + 1462 : day < 61 ? day + 1 : day
	const time = Date.UTC(1899, 11, 30) + days * 86_400_000

	return `${new Date(time).toISOString().slice(0, 19)}`
}

// A timeline cache with its selection set (null: none, the pivot tables unfiltered) as filter `filterId` of theirs,
// held by pivot table `holder`.
export function timelineCacheWithSelection(
	bytes: Uint8Array,
	selection: DateRange | null,
	filter: { readonly id: number; readonly holder: SlicerPivotTable },
	date1904: boolean
): Uint8Array | null {
	const read = parsed(bytes)

	if (read === null) return null

	const { document, root } = read
	const state = childByLocal(document, root, "state")

	if (state < 0) return null

	const p = document.prefix(state) === "" ? "" : `${document.prefix(state)}:`
	const tag = startTag(bytes, document, state)
	const cuts: { start: number; end: number; text: string }[] = []
	const selectionNode = childByLocal(document, state, "selection")
	const markup =
		selection === null
			? ""
			: `<${p}selection startDate="${serialIso(selection.start, date1904)}" endDate="${serialIso(selection.end, date1904)}"/>`
	const head = retag(tag, {
		filterType: selection === null ? "unknown" : "dateBetween",
		filterId: selection === null ? null : String(filter.id),
		filterTabId: selection === null ? null : String(filter.holder.tabId),
		filterPivotName: selection === null ? null : filter.holder.name
	})

	if (tag.endsWith("/>")) {
		cuts.push({
			start: document.start(state),
			end: document.end(state),
			text: `${head.slice(0, -2)}>${markup}</${document.name(state)}>`
		})

		return spliced(bytes, cuts)
	}

	cuts.push({ start: document.start(state), end: document.start(state) + encodeUtf8(tag).length, text: head })

	// The selection is the state's first child.
	if (selectionNode >= 0) cuts.push({ start: document.start(selectionNode), end: document.end(selectionNode), text: markup })
	else {
		const at = document.start(state) + encodeUtf8(tag).length

		cuts.push({ start: at, end: at, text: markup })
	}

	return spliced(bytes, cuts)
}
