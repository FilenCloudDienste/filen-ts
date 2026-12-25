import { partKey } from "../../opc/partNames"
import { formatGeneral, formatValue, SYSTEM_SHORT_DATE } from "../../sheet/numfmt/index"
import { PIVOT_BLANK, type PivotCell } from "../../sheet/pivot/compute"
import type { SheetFilterCriteria } from "../../sheet/filter/criteria"
import type { SheetId, SheetRefusal } from "../../sheet/protocol"
import { defineSheetFeature, type SheetChangeSink, type SheetEditStep, type SheetHandled } from "../../sheet/registry"
import type { Slicing } from "../../slicing"
import { AnnotationWrites } from "../comments/parts"
import type { XlsxDocument } from "../edit/document"
import { filterValues, loadTables, setColumn } from "../edit/filter"
import { filterPivot } from "../pivot/feature"
import { keptCacheKeys, keptPivot, keptRead, partBytes, sheetTables } from "../pivot/open"
import { cacheFieldCells, readPivotHead } from "../pivot/parts"
import { listedViews, parsedPart, partsOfType } from "./drawn"
import {
	SLICER_CACHE_TYPE,
	TIMELINE_CACHE_TYPE,
	readSlicerCache,
	readTimelineCache,
	slicerCacheWithItems,
	timelineCacheWithSelection,
	viewNamed,
	type DateRange,
	type SlicerCacheRecord,
	type SlicerPivotTable,
	type SlicerView,
	type TimelineCacheRecord,
	type TimelineLevel,
	type TimelineView
} from "./parts"

export { partsOfType }

// Slicers and timelines ([MS-XLSX] slicers, timelines): read from a sheet's slicers and timelines parts and the
// workbook's caches, listed for the frames that show them (drawings' "slicer" and "timeline" objects, by name), and
// used. A table slicer's items are its column's values, selected as the table's filter lets them through, and a
// selection sets that column's criteria (Excel keeps a table slicer's state in the table's autofilter alone). A pivot
// slicer's items are its cache's, a selection hiding the others in every pivot table it filters and setting each
// item's state in the cache; a timeline sets a date range filter on its pivot tables' field and the range in its
// cache. The slicer and timeline parts, and everything a cache holds that is not its state, are kept as written.

export interface SheetSlicerItem {
	// What a selection names it by.
	readonly key: string
	readonly label: string
	readonly selected: boolean
	// False when no row (record) the other filters let through holds it; always true when the slicer does not mark such
	// items.
	readonly data: boolean
}

export interface SheetSlicer {
	readonly name: string
	readonly caption: string
	readonly showCaption: boolean
	readonly columns: number
	// A button's height, in EMU.
	readonly buttonHeight: number
	readonly style: string
	readonly look: SheetSlicerLook
	readonly items: readonly SheetSlicerItem[]
	// The items without data it hides, when it hides some: a selection not naming one deselects it.
	readonly unlisted?: readonly SheetSlicerItem[]
	// More items than listed.
	readonly more: boolean
	// Some item, listed or not, is not selected.
	readonly filtered: boolean
	// Why a selection is refused, null when one is taken.
	readonly refusal: SheetRefusal | null
}

// What a built-in slicer or timeline style draws with: its theme colour (0xRRGGBB) and whether it is a dark style.
export interface SheetSlicerLook {
	readonly color: number
	readonly dark: boolean
}

export interface SheetTimeline {
	readonly name: string
	readonly caption: string
	// Years, quarters, months or days.
	readonly level: TimelineLevel
	readonly showHeader: boolean
	readonly showSelectionLabel: boolean
	readonly showTimeLevel: boolean
	readonly style: string
	readonly look: SheetSlicerLook
	// The workbook's date system: serials count from 1904-01-01.
	readonly date1904: boolean
	// Serials (whole days): the dates the field spans, and the range selected (null: all).
	readonly bounds: DateRange | null
	readonly selection: DateRange | null
	readonly refusal: SheetRefusal | null
}

declare module "../../sheet/protocol" {
	interface SheetCommandMap {
		// The slicer's items `keys` selected, the others not (null: every item, the filter cleared).
		"slicer.select": { readonly sheet: SheetId; readonly name: string; readonly keys: readonly string[] | null }
		// The timeline's range set (whole days; null clears it).
		"timeline.select": { readonly sheet: SheetId; readonly name: string; readonly range: DateRange | null }
	}
	interface SheetQueryMap {
		// A slicer the sheet shows, by name; null when it has none of that name.
		"slicer.get": { request: { readonly sheet: SheetId; readonly name: string }; result: SheetSlicer | null }
		"timeline.get": { request: { readonly sheet: SheetId; readonly name: string }; result: SheetTimeline | null }
	}
	interface SheetRefusalReasons {
		// The slicer or timeline cannot be used here (detail: what is missing: its cache, table or pivot table).
		slicerUnavailable: true
	}
}

// The most items a table slicer lists (a filter list's limit).
export const SLICER_ITEMS = 10_000

function unavailable(detail: string): SheetRefusal {
	return { reason: "slicerUnavailable", detail }
}

// --- Reading ---

// A built-in style's colour: Light1-6 and Dark1-6 the theme's accents, Other1 and Other2 its dark colours (a custom
// style draws as Light1).
function lookOf(document: XlsxDocument, style: string): SheetSlicerLook {
	const match = /(Light|Dark|Other)(\d)$/.exec(style)
	const kind = match?.[1] ?? "Light"
	const n = Number(match?.[2] ?? 1)
	const theme = kind === "Other" ? (n === 2 ? 3 : 1) : 3 + Math.max(1, Math.min(6, n))
	const color = document.styles.color({ theme })

	return { color: color < 0 ? 0x4472c4 : color, dark: kind === "Dark" }
}

// The slicers and timelines a sheet shows.
async function sheetViews(
	document: XlsxDocument,
	sheet: SheetId
): Promise<{ readonly slicers: SlicerView[]; readonly timelines: TimelineView[] }> {
	const entry = document.entry(sheet)

	if (entry === undefined || entry.kind !== "worksheet" || document.workbook.format === "ods") return { slicers: [], timelines: [] }

	return listedViews(document, entry)
}

async function cacheNamed<T extends { readonly name: string }>(
	document: XlsxDocument,
	contentType: string,
	name: string,
	read: (part: string, bytes: Uint8Array) => T | null
): Promise<T | null> {
	for (const part of partsOfType(document, contentType)) {
		const record = await parsedPart(document, contentType, part, bytes => read(part, bytes))

		if (record !== null && record.name === name) return record
	}

	return null
}

// A pivot table a cache names: its sheet and part.
interface PivotPlace {
	readonly sheet: SheetId
	readonly part: string
	readonly table: SlicerPivotTable
}

async function pivotPlaces(document: XlsxDocument, tables: readonly SlicerPivotTable[]): Promise<PivotPlace[] | SheetRefusal> {
	const places: PivotPlace[] = []

	for (const table of tables) {
		const entry = document.worksheets().find(candidate => candidate.sheetId === table.tabId)
		let found: PivotPlace | null = null

		for (const part of entry === undefined ? [] : await sheetTables(document, entry.id)) {
			if (entry !== undefined && (await parsedPart(document, "pivotHead", part, readPivotHead))?.name === table.name) {
				found = { sheet: entry.id, part, table }

				break
			}
		}

		if (found === null) return unavailable("pivot table")

		places.push(found)
	}

	return places.length === 0 ? unavailable("pivot table") : places
}

// Why a pivot table cannot be filtered by the field here, its sheet's protection aside; null when it can.
async function tableRefusal(document: XlsxDocument, place: PivotPlace, field: string): Promise<SheetRefusal | null> {
	const open = await keptPivot(document, place.part)

	if (open === null) return unavailable("pivot table")
	if (open.definition.refreshRefusal !== null) return { reason: "pivotUnsupported", detail: open.definition.refreshRefusal }

	return open.definition.fieldNames.some(name => sameName(name, field)) ? null : unavailable("field")
}

// Why the pivot tables cannot be filtered here, null when they can.
async function pivotRefusal(document: XlsxDocument, places: readonly PivotPlace[], field: string): Promise<SheetRefusal | null> {
	for (const place of places) {
		const refusal = (await tableRefusal(document, place, field)) ?? document.protects(place.sheet, "pivotTables")

		if (refusal !== null) return refusal
	}

	return null
}

// Whether a pivot slicer's cache can be used here as well as one naming only `own`, a table it names: each pivot table is
// found, and the others can be filtered whenever `own` can (what stops `own`, as its sheet's protection, stops either).
export async function pivotCacheUsable(document: XlsxDocument, cache: SlicerCacheRecord, own: SlicerPivotTable): Promise<boolean> {
	const places = await pivotPlaces(document, cache.pivot?.tables ?? [])

	if ("reason" in places) return false

	for (const place of places) {
		const { tabId, name } = place.table

		if (tabId === own.tabId && name === own.name) continue
		if ((await tableRefusal(document, place, cache.sourceName)) !== null) return false
		if (tabId !== own.tabId && document.protects(place.sheet, "pivotTables") !== null) return false
	}

	return true
}

export function sameName(a: string, b: string): boolean {
	return a.trim().toLowerCase() === b.trim().toLowerCase()
}

// The table and column a table slicer filters: the column's header cell.
async function tableColumn(
	document: XlsxDocument,
	own: SheetId,
	table: { readonly id: number; readonly column: number }
): Promise<{ readonly sheet: SheetId; readonly row: number; readonly col: number } | null> {
	// The slicer's own sheet first: a slicer usually sits beside its table.
	const entries = document.worksheets().sort((a, b) => Number(b.id === own) - Number(a.id === own))

	for (const entry of entries) {
		const model = await document.ready(entry.id)
		const found = (await loadTables(document, model)).find(candidate => candidate.info.id === table.id)

		if (found === undefined) continue

		const index = found.info.columns.findIndex(column => column.id === table.column)

		return index < 0 ? null : { sheet: entry.id, row: found.info.ref.startRow, col: found.info.ref.startCol + index }
	}

	return null
}

function ordered(cache: SlicerCacheRecord, items: SheetSlicerItem[]): SheetSlicerItem[] {
	const sorted = cache.sortOrder === "descending" ? items.reverse() : items

	// Items to hide that are listed all the same (a pivot slicer's) are told apart.
	const crossFilter = cache.hidesNoData ? "showItemsWithDataAtTop" : cache.crossFilter

	if (crossFilter === "none") return sorted.map(item => (item.data ? item : { ...item, data: true }))

	return crossFilter === "showItemsWithDataAtTop" ? [...sorted.filter(item => item.data), ...sorted.filter(item => !item.data)] : sorted
}

const BLANK_KEY = ""

async function tableItems(
	document: XlsxDocument,
	sheet: SheetId,
	cache: SlicerCacheRecord & { readonly table: NonNullable<SlicerCacheRecord["table"]> }
): Promise<{
	items: SheetSlicerItem[]
	more: boolean
	refusal: SheetRefusal | null
	at: { sheet: SheetId; row: number; col: number } | null
}> {
	const at = await tableColumn(document, sheet, cache.table)
	const values = at === null ? null : await filterValues(document, at.sheet, at.row, at.col, SLICER_ITEMS, true)

	if (at === null || values === null) return { items: [], more: false, refusal: unavailable("table"), at }

	const items: SheetSlicerItem[] = values.items.map(item => ({
		key: item.text.toLowerCase(),
		label: item.text,
		selected: item.checked,
		data: item.data !== false
	}))

	if (values.blank !== null)
		items.push({ key: BLANK_KEY, label: PIVOT_BLANK, selected: values.blank.checked, data: values.blank.data !== false })

	return {
		items,
		more: values.more,
		refusal: values.unknown ? unavailable("criteria") : document.protects(at.sheet, "autoFilter"),
		at
	}
}

function cellLabel(document: XlsxDocument, cell: PivotCell, dates: boolean): string {
	switch (cell.kind) {
		case "text":
			return cell.text
		case "number":
			return dates
				? formatValue(cell.number, SYSTEM_SHORT_DATE, {
						date1904: document.date1904,
						...(document.numFmtLocale === undefined ? {} : { locale: document.numFmtLocale })
					}).text
				: formatGeneral(cell.number)
		case "boolean":
			return cell.number !== 0 ? "TRUE" : "FALSE"
		case "error":
			return cell.text
		case "empty":
			return PIVOT_BLANK
	}
}

// A pivot cache field's shared items, kept while the cache's bytes stay the same.
export function keptFieldCells(
	document: XlsxDocument,
	cache: string,
	cacheBytes: Uint8Array,
	field: number
): ReturnType<typeof cacheFieldCells> {
	return keptRead(document, `cells\n${partKey(cache)}\n${String(field)}\n${String(document.date1904)}`, [cacheBytes], () =>
		cacheFieldCells(cacheBytes, field, document.date1904)
	)
}

async function pivotItems(
	document: XlsxDocument,
	cache: SlicerCacheRecord & { readonly pivot: NonNullable<SlicerCacheRecord["pivot"]> }
): Promise<{ items: SheetSlicerItem[]; refusal: SheetRefusal | null }> {
	const places = await pivotPlaces(document, cache.pivot.tables)

	if ("reason" in places) return { items: [], refusal: places }

	const first = places[0]
	const open = first === undefined ? null : await keptPivot(document, first.part)
	const field = open === null ? -1 : open.definition.fieldNames.findIndex(name => sameName(name, cache.sourceName))

	if (open === null || open.cache === null || open.cacheBytes === null || field < 0)
		return { items: [], refusal: unavailable("pivot table") }

	const { cells, dates } = keptFieldCells(document, open.cache, open.cacheBytes, field)
	const items = cache.pivot.items.flatMap(item => {
		const cell = cells[item.x]

		return cell === undefined
			? []
			: [{ key: String(item.x), label: cellLabel(document, cell, dates), selected: item.selected, data: !item.noData }]
	})

	return { items, refusal: await pivotRefusal(document, places, cache.sourceName) }
}

async function slicerOf(document: XlsxDocument, sheet: SheetId, name: string): Promise<SheetSlicer | null> {
	const view = viewNamed((await sheetViews(document, sheet)).slicers, name)

	if (view === undefined) return null

	const cache = await cacheNamed(document, SLICER_CACHE_TYPE, view.cache, readSlicerCache)
	const base = {
		name: view.name,
		caption: view.caption,
		showCaption: view.showCaption,
		columns: view.columns,
		buttonHeight: view.rowHeight,
		style: view.style,
		look: lookOf(document, view.style)
	}

	if (cache === null) return { ...base, items: [], more: false, filtered: false, refusal: unavailable("cache") }

	const read =
		cache.table !== null
			? await tableItems(document, sheet, { ...cache, table: cache.table })
			: cache.pivot !== null
				? { ...(await pivotItems(document, { ...cache, pivot: cache.pivot })), more: false }
				: { items: [], more: false, refusal: unavailable("cache") }
	// Only a table slicer hides items: which of a pivot slicer's have no data is as the file was saved, not as its pivot
	// tables are filtered now, and one hidden could not be picked again.
	const unlisted = cache.table !== null && cache.hidesNoData ? read.items.filter(item => !item.data) : []

	return {
		...base,
		items: ordered(cache, unlisted.length === 0 ? read.items : read.items.filter(item => item.data)),
		...(unlisted.length === 0 ? {} : { unlisted }),
		more: read.more,
		filtered: read.items.some(item => !item.selected),
		refusal: read.refusal
	}
}

async function timelineOf(document: XlsxDocument, sheet: SheetId, name: string): Promise<SheetTimeline | null> {
	const view = viewNamed((await sheetViews(document, sheet)).timelines, name)

	if (view === undefined) return null

	const cache = await cacheNamed(document, TIMELINE_CACHE_TYPE, view.cache, (part, bytes) =>
		readTimelineCache(part, bytes, document.date1904)
	)
	const places = cache === null ? unavailable("cache") : await pivotPlaces(document, cache.tables)
	const refusal = "reason" in places ? places : await pivotRefusal(document, places, cache?.sourceName ?? "")

	return {
		name: view.name,
		caption: view.caption,
		level: view.level,
		showHeader: view.showHeader,
		showSelectionLabel: view.showSelectionLabel,
		showTimeLevel: view.showTimeLevel,
		style: view.style,
		look: lookOf(document, view.style),
		date1904: document.date1904,
		bounds: cache?.bounds ?? null,
		selection: cache?.selection ?? null,
		refusal
	}
}

// --- Selecting ---

// Steps run in order, undone in reverse; `report` tells the session what to show again.
function chained(steps: readonly SheetEditStep[], report: (changes: SheetChangeSink) => void): SheetEditStep {
	return {
		bytes: steps.reduce((sum, step) => sum + step.bytes, 0),
		undo: async changes => {
			for (let k = steps.length - 1; k >= 0; k--) await steps[k]?.undo(changes)

			report(changes)
		},
		redo: async changes => {
			for (const step of steps) await step.redo(changes)

			report(changes)
		}
	}
}

// Each pivot table filtered in turn; a refusal undoes those before it.
async function filterAll(
	document: XlsxDocument,
	places: readonly PivotPlace[],
	filter: Parameters<typeof filterPivot>[3],
	changes: SheetChangeSink,
	slicing: Slicing | undefined
): Promise<SheetEditStep[] | SheetRefusal> {
	const steps: SheetEditStep[] = []

	for (const place of places) {
		const handled = await filterPivot(document, place.sheet, place.part, filter, changes, slicing)

		if (handled !== null && "refused" in handled) {
			for (let k = steps.length - 1; k >= 0; k--) await steps[k]?.undo(changes)

			return handled.refused
		}

		if (handled !== null) steps.push(handled)
	}

	return steps
}

async function selectSlicer(
	document: XlsxDocument,
	command: { readonly sheet: SheetId; readonly name: string; readonly keys: readonly string[] | null },
	changes: SheetChangeSink,
	slicing: Slicing | undefined
): Promise<SheetHandled> {
	const { sheet } = command
	const view = viewNamed((await sheetViews(document, sheet)).slicers, command.name)

	if (view === undefined) return { refused: unavailable("slicer") }

	const cache = await cacheNamed(document, SLICER_CACHE_TYPE, view.cache, readSlicerCache)

	if (cache === null) return { refused: unavailable("cache") }

	const keys = command.keys === null ? null : new Set(command.keys)

	if (cache.table !== null) {
		const read = await tableItems(document, sheet, { ...cache, table: cache.table })

		if (read.at === null) return { refused: unavailable("table") }
		if (read.refusal !== null) return { refused: read.refusal }

		const chosen = keys === null ? read.items : read.items.filter(item => keys.has(item.key))
		// Every item selected (or none): the column is not filtered.
		const criteria: SheetFilterCriteria | null =
			keys === null || chosen.length === 0 || (chosen.length === read.items.length && !read.more)
				? null
				: {
						kind: "values",
						values: chosen.filter(item => item.key !== BLANK_KEY).map(item => item.label),
						blank: chosen.some(item => item.key === BLANK_KEY),
						dates: []
					}

		return setColumn(document, read.at.sheet, read.at.row, read.at.col, criteria, changes, true)
	}

	if (cache.pivot === null) return { refused: unavailable("cache") }

	const places = await pivotPlaces(document, cache.pivot.tables)

	if ("reason" in places) return { refused: places }

	const refusal = await pivotRefusal(document, places, cache.sourceName)

	if (refusal !== null) return { refused: refusal }

	const first = places[0]
	const open = first === undefined ? null : await keptPivot(document, first.part)
	const field = open === null ? -1 : open.definition.fieldNames.findIndex(name => sameName(name, cache.sourceName))

	if (open === null || open.cache === null || open.cacheBytes === null || field < 0) return { refused: unavailable("pivot table") }

	const cacheKeys = keptCacheKeys(document, open.cache, open.cacheBytes)[field] ?? []
	// None selected selects every item, as clearing does.
	const all = keys === null || !cache.pivot.items.some(item => keys.has(String(item.x)))
	const items = cache.pivot.items.map(item => ({ ...item, selected: all || keys.has(String(item.x)) }))
	const hidden = new Set(items.flatMap(item => (item.selected ? [] : [cacheKeys[item.x] ?? ""])))
	const steps = await filterAll(document, places, { field: cache.sourceName, hidden }, changes, slicing)

	if ("reason" in steps) return { refused: steps }

	const bytes = await partBytes(document.workbook, cache.part)
	const written = bytes === null ? null : slicerCacheWithItems(bytes, items)
	const writes = new AnnotationWrites(document.workbook)

	if (written !== null) writes.setPart(cache.part, SLICER_CACHE_TYPE, written)

	const report = (sink: SheetChangeSink): void => {
		sink.layout(sheet)
	}

	report(changes)

	return chained([...steps, writes.step(() => undefined)], report)
}

async function selectTimeline(
	document: XlsxDocument,
	command: { readonly sheet: SheetId; readonly name: string; readonly range: DateRange | null },
	changes: SheetChangeSink,
	slicing: Slicing | undefined
): Promise<SheetHandled> {
	const { sheet, range } = command
	const view = viewNamed((await sheetViews(document, sheet)).timelines, command.name)

	if (view === undefined) return { refused: unavailable("timeline") }
	if (range !== null && (!Number.isFinite(range.start) || !Number.isFinite(range.end) || range.end < range.start))
		return { refused: unavailable("range") }

	const cache: TimelineCacheRecord | null = await cacheNamed(document, TIMELINE_CACHE_TYPE, view.cache, (part, bytes) =>
		readTimelineCache(part, bytes, document.date1904)
	)

	if (cache === null) return { refused: unavailable("cache") }

	const places = await pivotPlaces(document, cache.tables)

	if ("reason" in places) return { refused: places }

	const refusal = await pivotRefusal(document, places, cache.sourceName)

	if (refusal !== null) return { refused: refusal }

	// The filter's id: the cache's, else one no table's date filter has.
	let id = cache.filterId ?? 0

	if (cache.filterId === null)
		for (const place of places) {
			const open = await keptPivot(document, place.part)

			for (const filter of open?.definition.dateFilters.values() ?? []) id = Math.max(id, filter.id)
		}

	if (cache.filterId === null) id++

	const dates = range === null ? null : { start: Math.floor(range.start), end: Math.floor(range.end), name: cache.name, id }
	const steps = await filterAll(document, places, { field: cache.sourceName, hidden: null, dates }, changes, slicing)

	if ("reason" in steps) return { refused: steps }

	const holder = places[0]?.table
	const bytes = await partBytes(document.workbook, cache.part)
	const written =
		bytes === null || holder === undefined
			? null
			: timelineCacheWithSelection(
					bytes,
					dates === null ? null : { start: dates.start, end: dates.end },
					{ id, holder },
					document.date1904
				)
	const writes = new AnnotationWrites(document.workbook)

	if (written !== null) writes.setPart(cache.part, TIMELINE_CACHE_TYPE, written)

	const report = (sink: SheetChangeSink): void => {
		sink.layout(sheet)
	}

	report(changes)

	return chained([...steps, writes.step(() => undefined)], report)
}

export const slicersFeature = defineSheetFeature<XlsxDocument>({
	id: "slicers",
	commands: {
		"slicer.select": {
			info: { write: true },
			run: (context, command) => selectSlicer(context.doc, command, context.changes, context.slicing)
		},
		"timeline.select": {
			info: { write: true },
			run: (context, command) => selectTimeline(context.doc, command, context.changes, context.slicing)
		}
	},
	queries: {
		"slicer.get": { run: (context, request) => slicerOf(context.doc, request.sheet, request.name) },
		"timeline.get": { run: (context, request) => timelineOf(context.doc, request.sheet, request.name) }
	}
})
