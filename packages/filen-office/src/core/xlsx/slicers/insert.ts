import { partKey, relativeTarget } from "../../opc/partNames"
import { X14_NS, parseSections } from "../../sheet/cf/rules"
import { definedNameProblem } from "../../sheet/definedNames"
import { PIVOT_BLANK, type PivotCell } from "../../sheet/pivot/compute"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetId, type SheetRange, type SheetRefusal } from "../../sheet/protocol"
import { defineSheetFeature, type SheetChangeSink, type SheetEditStep, type SheetHandled } from "../../sheet/registry"
import { XmlEditor, decodeUtf8, encodeUtf8, escapeAttribute, parseXml, type XmlDocument } from "../../xml/index"
import { freePartName, partFolder } from "../comments/parts"
import type { DrawingMarker } from "../drawings/anchor"
import { appendDrawingObject } from "../drawings/edit"
import { coveringAnchor } from "../drawings/media"
import { DrawingWrites } from "../drawings/writes"
import type { XlsxDocument } from "../edit/document"
import { elementPrefix } from "../edit/dv"
import { loadTables } from "../edit/filter"
import { addWorkbookNames } from "../edit/names"
import { wrappedText } from "../edit/sparklines"
import { decodeXstring, xstringAttribute } from "../model/strings"
import type { XlsxWorkbookModel } from "../model/types"
import { keptCacheKeys, keptPivot, keptRead, partBytes, relationshipsOf, sheetTables, type OpenPivot } from "../pivot/open"
import { PIVOT_CACHE_TYPE, PIVOT_RECORDS_TYPE, cacheFieldDates, readPivotHead, relativePath, takenCacheIds } from "../pivot/parts"
import { RefRefused } from "../refs/catalogue"
import { childByLocal, childElements } from "../refs/markup"
import { lastSegment } from "../refs/plan"
import { refState } from "../refs/state"
import { rootTag } from "../write/markup"
import { namespacesOf, relationshipType } from "../write/namespaces"
import { drawnSlicerCaches, parsedPart } from "./drawn"
import { keptFieldCells, partsOfType, pivotCacheUsable, sameName } from "./feature"
import {
	SLICER_CACHE_TYPE,
	TIMELINE_CACHE_TYPE,
	readSlicerCache,
	readSlicers,
	readTimelineCache,
	readTimelines,
	serialIso,
	slicerCacheWithItems,
	type SlicerCacheRecord,
	type SlicerPivotTable
} from "./parts"
import { timelinePeriods } from "./periods"

// Insert > Slicer and Insert > Timeline as Excel writes them ([MS-XLSX] 2.1.4 slicer cache, 2.1.5 slicers, and the
// timeline cache and timeline parts): one slicer per field picked, of the table or pivot table the cell is in; a
// timeline of a pivot table's date field. Each takes a slicers or timelines part related from the sheet and listed in
// its extLst, a frame in the sheet's drawing (a shape as the fallback older readers show), and a cache part related from
// the workbook and listed in its extLst with a defined name of the cache's name ("#N/A"). A pivot slicer whose field
// already has a cache for the pivot table shares that one instead (two would hold selections of their own), its items
// brought in step with the table. A pivot slicer's cache lists its cache field's shared items and names the pivot cache
// by its x14 pivotCacheId (given one when it has none); a timeline reads a copy of the pivot table's cache marked as a
// timeline's (timelineData), as a timeline's cache MUST NOT be one its pivot tables read. The insert is one edit: undone
// as a whole.

export interface SheetSlicerSource {
	readonly kind: "table" | "pivot"
	// The table's or pivot table's name, and the cells it covers.
	readonly name: string
	readonly range: SheetRange
	// The fields a slicer can filter: a table's columns, a pivot table's cache fields holding items.
	readonly fields: readonly string[]
	// The fields holding dates: those a timeline can filter (a pivot table's only).
	readonly dateFields: readonly string[]
}

declare module "../../sheet/protocol" {
	interface SheetCommandMap {
		// A slicer for each of `fields` of the table or pivot table holding the cell, the first at `from`, the next ones
		// a cell further down and right each (within the grid).
		"slicer.insert": {
			readonly sheet: SheetId
			readonly row: number
			readonly col: number
			readonly fields: readonly string[]
			readonly from: DrawingMarker
		}
		// A timeline of the date field `field` of the pivot table holding the cell.
		"timeline.insert": {
			readonly sheet: SheetId
			readonly row: number
			readonly col: number
			readonly field: string
			readonly from: DrawingMarker
		}
	}
	interface SheetQueryMap {
		// What a slicer or timeline inserted at the cell would filter; null when it is in no table or pivot table.
		"slicer.source": {
			request: { readonly sheet: SheetId; readonly row: number; readonly col: number }
			result: SheetSlicerSource | null
		}
	}
}

// The most slicers one insert makes.
export const MAX_SLICER_INSERT = 64

const MC_NS = "http://schemas.openxmlformats.org/markup-compatibility/2006"
const X15_NS = "http://schemas.microsoft.com/office/spreadsheetml/2010/11/main"
const SLICER_TYPE = "application/vnd.ms-excel.slicer+xml"
const TIMELINE_TYPE = "application/vnd.ms-excel.timeline+xml"
const RELATIONSHIPS_2007 = "http://schemas.microsoft.com/office/2007/relationships"
const RELATIONSHIPS_2011 = "http://schemas.microsoft.com/office/2011/relationships"
const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

// Extension URIs ([MS-XLSX] 2.2.4): the workbook's and the worksheet's, in the order Excel writes them, and the pivot
// cache definition's.
const WORKBOOK_EXTS = {
	slicerCaches: "{BBE1A952-AA13-448e-AADC-164F8A28A991}",
	tableSlicerCaches: "{46BE6895-7355-4a93-B00E-2C351335B9C9}",
	timelineCachePivotCaches: "{A2CB5862-8E78-49c6-8D9D-AF26E26ADB89}",
	timelineCacheRefs: "{D0CA8CA8-9F24-4464-BF8E-62219DCF47F9}"
} as const
const WORKBOOK_ORDER = [
	"{876F7934-8845-4945-9796-88D515C7AA90}",
	WORKBOOK_EXTS.slicerCaches,
	WORKBOOK_EXTS.tableSlicerCaches,
	"{79F54976-1DA5-4618-B147-4CDE4B953A38}",
	"{841E416B-1EF1-43b6-AB56-02D37102CBD5}",
	"{983426D0-5260-488c-9760-48F4B6AC55F4}",
	WORKBOOK_EXTS.timelineCachePivotCaches,
	WORKBOOK_EXTS.timelineCacheRefs,
	"{140A7094-0E35-4892-8432-C4D2E57EDEB5}",
	"{FCE2AD5D-F65C-4FA6-A056-5C36A1767C68}",
	"{B58B0392-4F1F-4190-BB64-5DF3571DCE5F}"
]
const SHEET_EXTS = {
	slicerList: "{A8765BA9-456A-4dab-B4F3-ACF838C121DE}",
	tableSlicerList: "{3A4CF648-6AED-40f4-86FF-DC5316D8AED3}",
	timelineRefs: "{7E03D99C-DC04-49d9-9315-930204A7B6E9}"
} as const
const SHEET_ORDER = [
	"{78C0D931-6437-407D-A8EE-F0AAD7539E65}",
	"{CCE6A557-97BC-4B89-ADB6-D9C93CAAB3DF}",
	"{05C60535-1F16-4FD2-B633-F4F36F0B64E0}",
	SHEET_EXTS.slicerList,
	SHEET_EXTS.tableSlicerList,
	"{FC87AEE6-9EDD-4A0A-B7FB-166176984837}",
	"{01252117-D84E-4E92-8308-4BE1C098FCBB}",
	"{F7C9EE02-42E1-4005-9D12-6889AFFD525C}",
	SHEET_EXTS.timelineRefs
]
const PIVOT_CACHE_EXT = "{725AE2AE-9491-48be-B2B4-4EB974FC3084}"
const TIMELINE_PIVOT_CACHE_EXT = "{5DA0FC9A-693D-419c-AD59-312A39285967}"

// A frame's size when inserted (EMU): a slicer about 2 in by 2.5 in, a timeline 3.5 in by 1.5 in.
const SLICER_SIZE = { cx: 1_828_800, cy: 2_286_000 }
const TIMELINE_SIZE = { cx: 3_200_400, cy: 1_371_600 }
// A button's height as Excel writes it (0.26 in).
const ROW_HEIGHT = 241_300

function refused(refusal: SheetRefusal): { readonly refused: SheetRefusal } {
	return { refused: refusal }
}

function unavailable(detail: string): { readonly refused: SheetRefusal } {
	return refused({ reason: "slicerUnavailable", detail })
}

function within(ref: { startRow: number; startCol: number; endRow: number; endCol: number }, row: number, col: number): boolean {
	return row >= ref.startRow && row <= ref.endRow && col >= ref.startCol && col <= ref.endCol
}

// Reads a part's relationships into the part map's cache (none for a part an edit adds), which new relationship ids are
// allocated against.
async function readRelationships(workbook: XlsxWorkbookModel, part: string): Promise<void> {
	try {
		await workbook.parts.relationships(part)
	} catch {
		// A part without relationships.
	}
}

// --- What the cell is in ---

type Source =
	| {
			readonly kind: "table"
			readonly sheet: SheetId
			readonly id: number
			readonly name: string
			readonly range: SheetRange
			readonly columns: readonly { readonly id: number; readonly name: string }[]
	  }
	| {
			readonly kind: "pivot"
			readonly sheet: SheetId
			readonly table: SlicerPivotTable
			readonly range: SheetRange
			readonly open: OpenPivot & { readonly cache: string; readonly cacheBytes: Uint8Array }
	  }

async function sourceAt(document: XlsxDocument, sheet: SheetId, row: number, col: number): Promise<Source | null> {
	const entry = document.entry(sheet)

	if (entry === undefined || entry.kind !== "worksheet" || document.workbook.format === "ods") return null

	const model = entry.model ?? (await document.ready(sheet))

	for (const part of await sheetTables(document, sheet)) {
		const bytes = await partBytes(document.workbook, part)
		const head = bytes === null ? null : keptRead(document, `pivotHead\n${partKey(part)}`, [bytes], () => readPivotHead(bytes))

		if (head === null || !within(head.location.ref, row, col)) continue

		const open = await keptPivot(document, part)

		if (open === null || open.cache === null || open.cacheBytes === null) return null

		return {
			kind: "pivot",
			sheet,
			table: { tabId: entry.sheetId, name: head.name },
			range: head.location.ref,
			open: { ...open, cache: open.cache, cacheBytes: open.cacheBytes }
		}
	}

	const table = (await loadTables(document, model)).find(candidate => within(candidate.info.ref, row, col))

	return table === undefined
		? null
		: {
				kind: "table",
				sheet,
				id: table.info.id,
				name: table.info.name,
				range: table.info.ref,
				columns: table.info.columns.map(column => ({ id: column.id, name: decodeXstring(column.name) }))
			}
}

function fieldDates(document: XlsxDocument, open: OpenPivot & { readonly cache: string; readonly cacheBytes: Uint8Array }) {
	const bytes = open.cacheBytes

	return keptRead(document, `dates\n${partKey(open.cache)}\n${String(document.date1904)}`, [bytes], () =>
		cacheFieldDates(bytes, document.date1904)
	)
}

async function slicerSource(document: XlsxDocument, sheet: SheetId, row: number, col: number): Promise<SheetSlicerSource | null> {
	const source = await sourceAt(document, sheet, row, col)

	if (source === null) return null
	if (source.kind === "table")
		return {
			kind: "table",
			name: source.name,
			range: source.range,
			fields: source.columns.map(column => column.name),
			dateFields: []
		}

	const keys = keptCacheKeys(document, source.open.cache, source.open.cacheBytes)
	const dates = fieldDates(document, source.open)
	const names = source.open.definition.fieldNames

	return {
		kind: "pivot",
		name: source.table.name,
		range: source.range,
		fields: names.filter((_, k) => (keys[k]?.length ?? 0) > 0),
		dateFields: names.filter((_, k) => dates[k] !== null && dates[k] !== undefined)
	}
}

// --- Names ---

// The names cache parts and views already take, upper case.
async function takenNames(
	document: XlsxDocument,
	contentType: string,
	read: (part: string, bytes: Uint8Array) => { readonly name: string } | null
): Promise<Set<string>> {
	const taken = new Set<string>()

	for (const entry of document.workbook.definedNames) taken.add(entry.name.toUpperCase())

	for (const part of partsOfType(document, contentType)) {
		const bytes = await partBytes(document.workbook, part)
		const record = bytes === null ? null : read(part, bytes)

		if (record !== null) taken.add(record.name.toUpperCase())
	}

	return taken
}

// A cache's name ("Slicer_Region", "NativeTimeline_Date"): the field's name made a defined name's, numbered when taken.
function cacheName(prefix: string, field: string, taken: Set<string>): string {
	const base = `${prefix}${field.replace(/[^\p{L}\p{N}_.]/gu, "_")}`.slice(0, 250)
	let name = definedNameProblem(base) === null ? base : `${prefix}${String(taken.size + 1)}`

	for (let n = 1; taken.has(name.toUpperCase()) || definedNameProblem(name) !== null; n++) name = `${base}${String(n)}`

	taken.add(name.toUpperCase())

	return name
}

// A view's name: the field's on one line without characters XML cannot hold (the drawing takes it unescaped),
// "Region 1" and on when taken.
function viewName(field: string, taken: Set<string>): string {
	const base = field.replace(/\s*[\p{Cc}\p{Cs}\uFFFE\uFFFF]+\s*/gu, " ")
	let name = base

	for (let n = 1; taken.has(name.toUpperCase()); n++) name = `${base} ${String(n)}`

	taken.add(name.toUpperCase())

	return name
}

async function viewNames(document: XlsxDocument, contentType: string, read: (bytes: Uint8Array) => readonly { readonly name: string }[]) {
	const taken = new Set<string>()

	for (const part of partsOfType(document, contentType)) {
		const bytes = await partBytes(document.workbook, part)

		for (const view of bytes === null ? [] : read(bytes)) taken.add(view.name.toUpperCase())
	}

	return taken
}

// --- Extension lists ---

// An extLst's markup ("" for none; its elements prefixed `tag`) with `entry` added to the list `list` of the extension
// `uri`, that extension added in `order` when it has none (`declarations` bound on it).
function withExtEntry(
	markup: string,
	tag: string,
	order: readonly string[],
	uri: string,
	declarations: string,
	list: string,
	entry: string
): string | null {
	const fresh = `<${tag}ext uri="${uri}" ${declarations}><${list}>${entry}</${list}></${tag}ext>`

	if (markup.trim() === "") return `<${tag}extLst>${fresh}</${tag}extLst>`

	const document = parseSections(markup)

	if (document === null) return null

	const editor = new XmlEditor(document)
	const extList = childElements(document, document.documentElement()).find(node => document.localName(node) === "extLst")

	if (extList === undefined) {
		editor.append(document.documentElement(), `<${tag}extLst>${fresh}</${tag}extLst>`)

		return wrappedText(editor)
	}

	const exts = childElements(document, extList).filter(node => document.localName(node) === "ext")
	const own = exts.find(node => (document.attribute(node, "uri") ?? "").toUpperCase() === uri.toUpperCase())
	const local = list.slice(list.indexOf(":") + 1)

	if (own !== undefined) {
		const held = childByLocal(document, own, local)

		if (held >= 0) editor.append(held, entry)
		else editor.append(own, `<${list} ${declarations}>${entry}</${list}>`)

		return wrappedText(editor)
	}

	const rank = order.findIndex(candidate => candidate.toUpperCase() === uri.toUpperCase())
	const after = exts.find(node => {
		const at = order.findIndex(candidate => candidate.toUpperCase() === (document.attribute(node, "uri") ?? "").toUpperCase())

		return at > rank
	})

	if (after !== undefined) editor.insertBefore(after, fresh)
	else editor.append(extList, fresh)

	return wrappedText(editor)
}

// One insert's workbook extLst, written with the parts.
class WorkbookExtWrites {
	private readonly workbook: XlsxWorkbookModel
	private before: string | null = null
	private after = ""

	constructor(workbook: XlsxWorkbookModel) {
		this.workbook = workbook
	}

	set(before: string, after: string): void {
		this.before ??= before
		this.after = after
		refState(this.workbook).setWorkbookSection("extLst", after)
	}

	undo(): void {
		if (this.before !== null) refState(this.workbook).setWorkbookSection("extLst", this.before)
	}

	redo(): void {
		if (this.before !== null) refState(this.workbook).setWorkbookSection("extLst", this.after)
	}
}

interface Context {
	readonly document: XlsxDocument
	readonly sheet: SheetId
	readonly writes: DrawingWrites
	readonly workbookExt: WorkbookExtWrites
	readonly strict: boolean
	readonly relationships: string
	readonly workbookTag: string
	readonly sheetTag: string
}

// The workbook's extLst with an entry relating `target` added to extension `uri`'s list.
function addWorkbookEntry(context: Context, uri: string, declarations: string, list: string, entry: string): boolean {
	const state = refState(context.document.workbook)
	const before = state.workbookMarkup("extLst")
	const after = withExtEntry(before, context.workbookTag, WORKBOOK_ORDER, uri, declarations, list, entry)

	if (after === null) return false

	context.workbookExt.set(before, after)

	return true
}

function addSheetEntry(context: Context, uri: string, declarations: string, list: string, entry: string): boolean {
	const model = context.document.model(context.sheet)

	if (model === null) return false

	const before = refState(context.document.workbook).sectionMarkup(model, "extLst").join("")
	const after = withExtEntry(before, context.sheetTag, SHEET_ORDER, uri, declarations, list, entry)

	if (after === null) return false

	context.writes.setSection(model, "extLst", [after])

	return true
}

// --- Parts ---

function relatedEntry(context: Context, element: string, declarations: string, id: string): string {
	return `<${element} ${declarations} xmlns:r="${context.relationships}" r:id="${escapeAttribute(id)}"/>`
}

const X14 = `xmlns:x14="${X14_NS}"`
const X15 = `xmlns:x15="${X15_NS}"`

// A cache part related from the workbook and listed in its extLst.
function addCache(
	context: Context,
	part: string,
	contentType: string,
	type: string,
	bytes: string,
	ext: { readonly uri: string; readonly declarations: string; readonly list: string; readonly entry: string }
): boolean {
	const workbook = context.document.workbook

	context.writes.setPart(part, contentType, encodeUtf8(bytes))

	const relationship = context.writes.addRelationship(workbook.workbookPart, {
		type,
		target: relativeTarget(workbook.workbookPart, part)
	})

	return addWorkbookEntry(
		context,
		ext.uri,
		ext.declarations,
		ext.list,
		relatedEntry(context, ext.entry, ext.declarations, relationship.id)
	)
}

// A view part related from the sheet and listed in its extLst.
function addViews(
	context: Context,
	part: string,
	contentType: string,
	type: string,
	bytes: string,
	ext: { readonly uri: string; readonly declarations: string; readonly list: string; readonly entry: string }
): boolean {
	const entry = context.document.entry(context.sheet)

	if (entry === undefined) return false

	context.writes.setPart(part, contentType, encodeUtf8(bytes))

	const relationship = context.writes.addRelationship(entry.part, { type, target: relativeTarget(entry.part, part) })

	return addSheetEntry(context, ext.uri, ext.declarations, ext.list, relatedEntry(context, ext.entry, ext.declarations, relationship.id))
}

// A frame showing the slicer or timeline `name` (graphicData `uri`, `element` its name's element), with the shape
// older readers show in its place.
function frameMarkup(
	choice: string,
	uri: string,
	element: string,
	name: string,
	id: number,
	size: { readonly cx: number; readonly cy: number },
	fallback: string
): string {
	const xfrm = `<a:xfrm><a:off x="0" y="0"/><a:ext cx="${String(size.cx)}" cy="${String(size.cy)}"/></a:xfrm>`

	return (
		`<mc:AlternateContent xmlns:mc="${MC_NS}"><mc:Choice ${choice}>` +
		`<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${String(id)}" name="${escapeAttribute(name)}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>` +
		'<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>' +
		`<a:graphic><a:graphicData uri="${uri}">${element}</a:graphicData></a:graphic></xdr:graphicFrame></mc:Choice>` +
		'<mc:Fallback><xdr:sp macro="" textlink=""><xdr:nvSpPr><xdr:cNvPr id="0" name=""/><xdr:cNvSpPr><a:spLocks noTextEdit="1"/></xdr:cNvSpPr></xdr:nvSpPr>' +
		`<xdr:spPr>${xfrm}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:prstClr val="white"/></a:solidFill>` +
		'<a:ln w="1"><a:solidFill><a:prstClr val="green"/></a:solidFill></a:ln></xdr:spPr>' +
		`<xdr:txBody><a:bodyPr vertOverflow="clip" horzOverflow="clip"/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1100"/><a:t>${fallback}</a:t></a:r></a:p></xdr:txBody>` +
		"</xdr:sp></mc:Fallback></mc:AlternateContent>"
	)
}

const SLICER_URI = "http://schemas.microsoft.com/office/drawing/2010/slicer"
const TIMELINE_URI = "http://schemas.microsoft.com/office/drawing/2012/timeslicer"

async function addFrame(
	context: Context,
	from: DrawingMarker,
	size: { readonly cx: number; readonly cy: number },
	frame: (id: number) => string
): Promise<{ readonly refused: SheetRefusal } | null> {
	// Moves with its cells, not sized by them, as Excel places a slicer.
	const anchor = { ...coveringAnchor(context.document, context.sheet, from, size.cx, size.cy), editAs: "oneCell" as const }
	const result = await appendDrawingObject(context.document, context.sheet, context.writes, anchor, (_relate, id) => frame(id))

	return "refused" in result ? result : null
}

// A pivot cache definition with its x14 pivotCacheId set to `id` (kept when it has one): the bytes, and the id it has.
function withPivotCacheId(bytes: Uint8Array, id: number, force: boolean): { readonly bytes: Uint8Array; readonly id: number } | null {
	let document: XmlDocument

	try {
		document = parseXml(bytes)
	} catch {
		return null
	}

	const root = document.documentElement()
	const tag = document.prefix(root) === "" ? "" : `${document.prefix(root)}:`
	const editor = new XmlEditor(document)
	const extList = childByLocal(document, root, "extLst")
	const ext =
		extList < 0
			? undefined
			: childElements(document, extList).find(
					node =>
						document.localName(node) === "ext" &&
						(document.attribute(node, "uri") ?? "").toUpperCase() === PIVOT_CACHE_EXT.toUpperCase()
				)
	const definition = ext === undefined ? -1 : childByLocal(document, ext, "pivotCacheDefinition")
	const held = definition < 0 ? undefined : document.attribute(definition, "pivotCacheId")

	if (held !== undefined && /^\d+$/.test(held) && Number(held) > 0 && !force) return { bytes, id: Number(held) }

	if (definition >= 0) editor.setAttribute(definition, "pivotCacheId", String(id))
	else {
		const markup = `<${tag}ext uri="${PIVOT_CACHE_EXT}" ${X14}><x14:pivotCacheDefinition pivotCacheId="${String(id)}"/></${tag}ext>`

		if (extList >= 0) editor.append(extList, markup)
		else editor.append(root, `<${tag}extLst>${markup}</${tag}extLst>`)
	}

	return { bytes: editor.serialize(), id }
}

// The x14 pivotCacheIds the workbook's pivot caches have.
async function pivotCacheIds(document: XlsxDocument): Promise<Set<number>> {
	const ids = new Set<number>()

	for (const part of partsOfType(document, PIVOT_CACHE_TYPE)) {
		const bytes = await partBytes(document.workbook, part)

		for (const match of bytes === null ? [] : decodeUtf8(bytes).matchAll(/\bpivotCacheId\s*=\s*["'](\d+)["']/g))
			ids.add(Number(match[1]))
	}

	return ids
}

function freeId(taken: ReadonlySet<number>, wanted: number): number {
	let id = Math.max(1, wanted)

	while (taken.has(id)) id++

	return id
}

// Cells sorted as Excel lists a slicer's items: numbers, text, booleans, errors, then blanks.
function itemOrder(cells: readonly PivotCell[]): number[] {
	const rank = (cell: PivotCell): number =>
		cell.kind === "number" ? 0 : cell.kind === "text" ? 1 : cell.kind === "boolean" ? 2 : cell.kind === "error" ? 3 : 4

	return cells
		.map((_, k) => k)
		.sort((a, b) => {
			const x = cells[a]
			const y = cells[b]

			if (x === undefined || y === undefined) return a - b

			const order = rank(x) - rank(y)

			if (order !== 0) return order
			if (x.kind === "number" || x.kind === "boolean") return x.number - y.number

			const text = x.kind === "empty" ? PIVOT_BLANK : x.text
			const other = y.kind === "empty" ? PIVOT_BLANK : y.text

			return text.localeCompare(other, undefined, { sensitivity: "base" })
		})
}

async function begin(document: XlsxDocument, sheet: SheetId): Promise<Context | { readonly refused: SheetRefusal }> {
	const workbook = document.workbook
	const entry = document.entry(sheet)

	if (entry === undefined || entry.kind !== "worksheet" || workbook.format === "ods")
		return refused({ reason: "unsupported", detail: "sheet" })

	const model = entry.model ?? (await document.ready(sheet))
	const strict = workbook.strict

	try {
		const root = await workbook.parts.read(workbook.workbookPart)
		const sheetPrefix = await elementPrefix(workbook, model)

		for (const part of [workbook.workbookPart, entry.part]) await readRelationships(workbook, part)

		return {
			document,
			sheet,
			writes: new DrawingWrites(workbook),
			workbookExt: new WorkbookExtWrites(workbook),
			strict,
			relationships: namespacesOf(strict).relationships,
			workbookTag: rootTag(root).prefix === "" ? "" : `${rootTag(root).prefix}:`,
			sheetTag: sheetPrefix === "" ? "" : `${sheetPrefix}:`
		}
	} catch (error) {
		if (error instanceof RefRefused) return refused(error.refusal)

		throw error
	}
}

// The insert's steps as one: the names first, then the parts.
function finished(context: Context, names: SheetEditStep | null): SheetEditStep {
	const report = (changes: SheetChangeSink): void => {
		changes.layout(context.sheet)
	}
	const parts = context.writes.step(report)

	return {
		bytes: parts.bytes + (names?.bytes ?? 0),
		undo: async changes => {
			context.workbookExt.undo()
			await parts.undo(changes)
			await names?.undo(changes)
		},
		redo: async changes => {
			await names?.redo(changes)
			await parts.redo(changes)
			context.workbookExt.redo()
		}
	}
}

async function abandon(context: Context, names: SheetEditStep | null, changes: SheetChangeSink): Promise<void> {
	context.workbookExt.undo()
	context.writes.undo()
	await names?.undo(changes)
}

function failure(error: unknown): { readonly refused: SheetRefusal } {
	if (error instanceof RefRefused) return refused(error.refusal)

	throw error
}

// --- Slicers ---

type PivotSource = Extract<Source, { kind: "pivot" }>

// The slicer cache already filtering the pivot table by the field, holding each of its `count` items and as usable
// here as a new one; undefined for none. One filtering other pivot tables too counts only while a slicer shows it: the
// new slicer would filter them unseen.
async function pivotSlicerCache(
	document: XlsxDocument,
	table: SlicerPivotTable,
	field: string,
	count: number
): Promise<SlicerCacheRecord | undefined> {
	let drawn: ReadonlySet<string> | null = null

	for (const part of partsOfType(document, SLICER_CACHE_TYPE)) {
		const record = await parsedPart(document, SLICER_CACHE_TYPE, part, bytes => readSlicerCache(part, bytes))

		if (record === null || record.pivot === null || !sameName(record.sourceName, field)) continue
		if (!record.pivot.tables.some(other => other.tabId === table.tabId && other.name === table.name)) continue

		const held = new Set(record.pivot.items.map(item => item.x))

		if (!Array.from({ length: count }, (_, x) => x).every(x => held.has(x)) || !(await pivotCacheUsable(document, record, table)))
			continue

		if (record.pivot.tables.length > 1) {
			drawn ??= await drawnSlicerCaches(document)

			if (!drawn.has(partKey(record.part))) continue
		}

		return record
	}

	return undefined
}

// The pivot table filtered without its slicer, or its slicer deleted, leaves the cache's items as they were: they are
// selected as the table shows them (one that is no shared item, as a group, stays as it is).
async function refreshItems(context: Context, source: PivotSource, field: number, cache: SlicerCacheRecord): Promise<void> {
	const keys = keptCacheKeys(context.document, source.open.cache, source.open.cacheBytes)[field] ?? []
	const hidden = source.open.definition.layout.hidden.get(field)
	const held = cache.pivot?.items ?? []
	const items = held.map(item => {
		const key = keys[item.x]

		return key === undefined ? item : { ...item, selected: hidden?.has(key) !== true }
	})

	if (items.every((item, k) => item.selected === held[k]?.selected)) return

	const bytes = await partBytes(context.document.workbook, cache.part)
	const written = bytes === null ? null : slicerCacheWithItems(bytes, items)

	if (written !== null) context.writes.setPart(cache.part, SLICER_CACHE_TYPE, written)
}

async function insertSlicers(
	document: XlsxDocument,
	command: {
		readonly sheet: SheetId
		readonly row: number
		readonly col: number
		readonly fields: readonly string[]
		readonly from: DrawingMarker
	},
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const { sheet } = command

	if (command.fields.length === 0) return null
	if (command.fields.length > MAX_SLICER_INSERT) return refused({ reason: "tooLarge", detail: "slicers" })

	const source = await sourceAt(document, sheet, command.row, command.col)

	if (source === null) return unavailable("source")

	const fields = [...new Set(command.fields)]
	const known = source.kind === "table" ? source.columns.map(column => column.name) : source.open.definition.fieldNames
	const indexes = fields.map(field => known.findIndex(name => name.trim().toLowerCase() === field.trim().toLowerCase()))

	if (indexes.some(index => index < 0)) return unavailable("field")

	const keys = source.kind === "pivot" ? keptCacheKeys(document, source.open.cache, source.open.cacheBytes) : []

	if (source.kind === "pivot" && indexes.some(index => (keys[index]?.length ?? 0) === 0)) return unavailable("field")

	const started = await begin(document, sheet)

	if ("refused" in started) return started

	const context = started
	const workbook = document.workbook
	const cacheNames = await takenNames(document, SLICER_CACHE_TYPE, readSlicerCache)
	const views = await viewNames(document, SLICER_TYPE, readSlicers)
	const slicers: {
		readonly field: string
		readonly index: number
		readonly cache: string
		readonly shared: SlicerCacheRecord | undefined
		readonly view: string
	}[] = []

	for (const index of indexes) {
		const field = known[index] ?? ""
		const shared = source.kind === "pivot" ? await pivotSlicerCache(document, source.table, field, keys[index]?.length ?? 0) : undefined

		slicers.push({
			field,
			index,
			cache: shared?.name ?? cacheName("Slicer_", field, cacheNames),
			shared,
			view: viewName(field, views)
		})
	}

	const added = slicers.filter(entry => entry.shared === undefined)
	const named = await addWorkbookNames(
		document,
		added.map(entry => ({ name: entry.cache, formula: "#N/A" })),
		changes
	)

	if (named !== null && "refused" in named) return named

	const folder = partFolder(workbook)

	try {
		let pivotCacheId = 0

		if (source.kind === "pivot")
			for (const { index, shared } of slicers) if (shared !== undefined) await refreshItems(context, source, index, shared)

		if (source.kind === "pivot" && added.length > 0) {
			const given = withPivotCacheId(
				source.open.cacheBytes,
				freeId(await pivotCacheIds(document), source.open.definition.cacheId),
				false
			)

			if (given === null) {
				await abandon(context, named, changes)

				return unavailable("pivot table")
			}

			if (given.bytes !== source.open.cacheBytes)
				context.writes.setPart(
					source.open.cache,
					workbook.parts.get(source.open.cache)?.contentType ?? PIVOT_CACHE_TYPE,
					given.bytes
				)

			pivotCacheId = given.id
		}

		for (const { field, index, cache } of added) {
			const part = freePartName(workbook, n => `${folder}slicerCaches/slicerCache${String(n)}.xml`)
			const head = `${DECLARATION}<slicerCacheDefinition xmlns="${X14_NS}" xmlns:mc="${MC_NS}" mc:Ignorable="x" xmlns:x="${namespacesOf(context.strict).main}" name="${escapeAttribute(cache)}" sourceName="${xstringAttribute(field)}">`
			let body: string

			if (source.kind === "table") {
				const column = source.columns[index]

				body = `<extLst><x:ext uri="{2F2917AC-EB37-4324-AD4E-5DD8C200BD13}" ${X15}><x15:tableSlicerCache tableId="${String(source.id)}" column="${String(column?.id ?? 0)}"/></x:ext></extLst>`
			} else {
				const { cells } = keptFieldCells(document, source.open.cache, source.open.cacheBytes, index)
				const hidden = source.open.definition.layout.hidden.get(index)
				const fieldKeys = keys[index] ?? []
				const items = itemOrder(cells)
					.map(x => `<i x="${String(x)}"${hidden?.has(fieldKeys[x] ?? "") === true ? "" : ' s="1"'}/>`)
					.join("")

				body =
					`<pivotTables><pivotTable tabId="${String(source.table.tabId)}" name="${escapeAttribute(source.table.name)}"/></pivotTables>` +
					`<data><tabular pivotCacheId="${String(pivotCacheId)}"><items count="${String(cells.length)}">${items}</items></tabular></data>`
			}

			const cached = addCache(
				context,
				part,
				SLICER_CACHE_TYPE,
				`${RELATIONSHIPS_2007}/slicerCache`,
				`${head}${body}</slicerCacheDefinition>`,
				{
					uri: source.kind === "table" ? WORKBOOK_EXTS.tableSlicerCaches : WORKBOOK_EXTS.slicerCaches,
					declarations: source.kind === "table" ? `${X15} ${X14}` : X14,
					list: source.kind === "table" ? "x15:slicerCaches" : "x14:slicerCaches",
					entry: "x14:slicerCache"
				}
			)

			if (!cached) {
				await abandon(context, named, changes)

				return unavailable("extLst")
			}
		}

		const markup = slicers
			.map(
				({ field, cache, view }) =>
					`<slicer name="${xstringAttribute(view)}" cache="${escapeAttribute(cache)}" caption="${xstringAttribute(field)}" rowHeight="${String(ROW_HEIGHT)}"/>`
			)
			.join("")
		const viewsPart = freePartName(workbook, n => `${folder}slicers/slicer${String(n)}.xml`)
		const listed = addViews(
			context,
			viewsPart,
			SLICER_TYPE,
			`${RELATIONSHIPS_2007}/slicer`,
			`${DECLARATION}<slicers xmlns="${X14_NS}" xmlns:mc="${MC_NS}" mc:Ignorable="x" xmlns:x="${namespacesOf(context.strict).main}">${markup}</slicers>`,
			{
				uri: source.kind === "table" ? SHEET_EXTS.tableSlicerList : SHEET_EXTS.slicerList,
				declarations: source.kind === "table" ? `${X15} ${X14}` : X14,
				list: "x14:slicerList",
				entry: "x14:slicer"
			}
		)

		if (!listed) {
			await abandon(context, named, changes)

			return unavailable("extLst")
		}

		// A table slicer is a 2013 feature, a pivot slicer a 2010 one: the frame asks for what reads each.
		const choice =
			source.kind === "table"
				? 'xmlns:sle15="http://schemas.microsoft.com/office/drawing/2012/slicer" Requires="sle15"'
				: 'xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" Requires="a14"'

		for (const [k, { view }] of slicers.entries()) {
			const from = {
				...command.from,
				row: Math.min(command.from.row + k, SHEET_MAX_ROWS - 1),
				col: Math.min(command.from.col + k, SHEET_MAX_COLS - 1)
			}
			const frame = await addFrame(context, from, SLICER_SIZE, id =>
				frameMarkup(
					choice,
					SLICER_URI,
					`<sle:slicer xmlns:sle="${SLICER_URI}" name="${escapeAttribute(view)}"/>`,
					view,
					id,
					SLICER_SIZE,
					"This shape represents a slicer. Slicers are shown by applications that support them."
				)
			)

			if (frame !== null) {
				await abandon(context, named, changes)

				return frame
			}
		}
	} catch (error) {
		await abandon(context, named, changes)

		return failure(error)
	}

	changes.layout(sheet)

	return finished(context, named)
}

// --- Timelines ---

async function insertTimeline(
	document: XlsxDocument,
	command: { readonly sheet: SheetId; readonly row: number; readonly col: number; readonly field: string; readonly from: DrawingMarker },
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const { sheet } = command
	const source = await sourceAt(document, sheet, command.row, command.col)

	if (source === null || source.kind !== "pivot") return unavailable("pivot table")

	const index = source.open.definition.fieldNames.findIndex(name => name.trim().toLowerCase() === command.field.trim().toLowerCase())
	const span = index < 0 ? null : (fieldDates(document, source.open)[index] ?? null)

	if (span === null) return unavailable("field")

	const started = await begin(document, sheet)

	if ("refused" in started) return started

	const context = started
	const workbook = document.workbook
	const field = source.open.definition.fieldNames[index] ?? command.field
	const cache = cacheName(
		"NativeTimeline_",
		field,
		await takenNames(document, TIMELINE_CACHE_TYPE, (part, bytes) => readTimelineCache(part, bytes, false))
	)
	const view = viewName(field, await viewNames(document, TIMELINE_TYPE, readTimelines))
	const named = await addWorkbookNames(document, [{ name: cache, formula: "#N/A" }], changes)

	if (named !== null && "refused" in named) return named

	const folder = partFolder(workbook)
	const strict = context.strict

	try {
		// The timeline's own copy of the pivot cache (its records too), listed with the workbook's timeline caches.
		const copy = freePartName(workbook, n => `${folder}pivotCache/pivotCacheDefinition${String(n)}.xml`)
		const given = withPivotCacheId(source.open.cacheBytes, freeId(await pivotCacheIds(document), 1), true)

		if (given === null) {
			await abandon(context, named, changes)

			return unavailable("pivot table")
		}

		let copied = parseXml(given.bytes)
		let editor = new XmlEditor(copied)
		const root = copied.documentElement()
		const tag = copied.prefix(root) === "" ? "" : `${copied.prefix(root)}:`
		const extList = childByLocal(copied, root, "extLst")
		const marker = `<${tag}ext uri="${TIMELINE_PIVOT_CACHE_EXT}" ${X15}><x15:timelinePivotCacheDefinition timelineData="1"/></${tag}ext>`

		if (extList >= 0) editor.append(extList, marker)
		else editor.append(root, `<${tag}extLst>${marker}</${tag}extLst>`)

		const records = (await relationshipsOf(workbook, source.open.cache)).find(
			relationship =>
				!relationship.external && relationship.partName !== undefined && lastSegment(relationship.type) === "pivotCacheRecords"
		)
		const recordsBytes = records?.partName === undefined ? null : await partBytes(workbook, records.partName)
		let bytes = editor.serialize()

		await readRelationships(workbook, copy)

		// The root names its records by relationship id: the copy's own, or none when the cache has none here.
		copied = parseXml(bytes)
		editor = new XmlEditor(copied)

		const idAttribute = relationshipAttribute(copied, copied.documentElement())

		if (idAttribute !== null) {
			if (recordsBytes === null) editor.removeAttribute(copied.documentElement(), idAttribute)
			else {
				const recordsPart = freePartName(workbook, n => `${folder}pivotCache/pivotCacheRecords${String(n)}.xml`)

				context.writes.setPart(recordsPart, PIVOT_RECORDS_TYPE, recordsBytes)

				const related = context.writes.addRelationship(copy, {
					type: relationshipType(strict, "pivotCacheRecords"),
					target: relativePath(copy, recordsPart)
				})

				editor.setAttribute(copied.documentElement(), idAttribute, related.id)
			}

			bytes = editor.serialize()
		}

		context.writes.setPart(copy, workbook.parts.get(source.open.cache)?.contentType ?? PIVOT_CACHE_TYPE, bytes)

		const copyRelationship = context.writes.addRelationship(workbook.workbookPart, {
			type: relationshipType(strict, "pivotCacheDefinition"),
			target: relativePath(workbook.workbookPart, copy)
		})
		const cacheId = freeId(
			takenCacheIds(refState(workbook).workbookMarkup("pivotCaches"), refState(workbook).workbookMarkup("extLst")),
			1
		)
		const main = namespacesOf(strict).main
		const listedCopy = addWorkbookEntry(
			context,
			WORKBOOK_EXTS.timelineCachePivotCaches,
			X15,
			"x15:timelineCachePivotCaches",
			`<pivotCache xmlns="${main}" xmlns:r="${context.relationships}" cacheId="${String(cacheId)}" r:id="${escapeAttribute(copyRelationship.id)}"/>`
		)

		// Whole years from the first date's to the last's, as Excel bounds a new timeline.
		const years = timelinePeriods(span, 0, document.date1904)
		const first = years[0]
		const last = years.at(-1)

		if (!listedCopy || first === undefined || last === undefined) {
			await abandon(context, named, changes)

			return unavailable("extLst")
		}

		const part = freePartName(workbook, n => `${folder}timelineCaches/timelineCache${String(n)}.xml`)
		const cacheMarkup =
			`${DECLARATION}<timelineCacheDefinition xmlns="${X15_NS}" xmlns:mc="${MC_NS}" mc:Ignorable="x" xmlns:x="${main}" name="${escapeAttribute(cache)}" sourceName="${xstringAttribute(field)}">` +
			`<pivotTables><pivotTable tabId="${String(source.table.tabId)}" name="${escapeAttribute(source.table.name)}"/></pivotTables>` +
			`<state minimalRefreshVersion="6" lastRefreshVersion="6" pivotCacheId="${String(given.id)}" filterType="unknown">` +
			`<bounds startDate="${serialIso(first.start, document.date1904)}" endDate="${serialIso(last.end, document.date1904)}"/></state></timelineCacheDefinition>`
		const added = addCache(context, part, TIMELINE_CACHE_TYPE, `${RELATIONSHIPS_2011}/timelineCache`, cacheMarkup, {
			uri: WORKBOOK_EXTS.timelineCacheRefs,
			declarations: X15,
			list: "x15:timelineCacheRefs",
			entry: "x15:timelineCacheRef"
		})
		const viewsPart = freePartName(workbook, n => `${folder}timelines/timeline${String(n)}.xml`)
		const listed =
			added &&
			addViews(
				context,
				viewsPart,
				TIMELINE_TYPE,
				`${RELATIONSHIPS_2011}/timeline`,
				`${DECLARATION}<timelines xmlns="${X15_NS}" xmlns:mc="${MC_NS}" mc:Ignorable="x" xmlns:x="${main}">` +
					`<timeline name="${xstringAttribute(view)}" cache="${escapeAttribute(cache)}" caption="${xstringAttribute(field)}" level="2" selectionLevel="2" scrollPosition="${serialIso(first.start, document.date1904)}"/></timelines>`,
				{ uri: SHEET_EXTS.timelineRefs, declarations: X15, list: "x15:timelineRefs", entry: "x15:timelineRef" }
			)

		if (!listed) {
			await abandon(context, named, changes)

			return unavailable("extLst")
		}

		const frame = await addFrame(context, command.from, TIMELINE_SIZE, id =>
			frameMarkup(
				`xmlns:tsle="${TIMELINE_URI}" Requires="tsle"`,
				TIMELINE_URI,
				`<tsle:timeslicer xmlns:tsle="${TIMELINE_URI}" name="${escapeAttribute(view)}"/>`,
				view,
				id,
				TIMELINE_SIZE,
				"Timeline: works in applications that support timelines."
			)
		)

		if (frame !== null) {
			await abandon(context, named, changes)

			return frame
		}
	} catch (error) {
		await abandon(context, named, changes)

		return failure(error)
	}

	changes.layout(sheet)

	return finished(context, named)
}

// The root's attribute naming a relationship id (r:id), null for none.
function relationshipAttribute(document: XmlDocument, node: number): string | null {
	const source = decodeUtf8(document.raw(node))
	const open = source.slice(0, source.indexOf(">") + 1)
	const prefix =
		/\sxmlns:([\w.-]+)\s*=\s*["']http:\/\/(?:schemas\.openxmlformats\.org\/officeDocument\/2006|purl\.oclc\.org\/ooxml\/officeDocument)\/relationships["']/.exec(
			open
		)?.[1]

	return prefix !== undefined && new RegExp(`\\s${prefix.replaceAll(".", "\\.")}:id\\s*=`).test(open) ? `${prefix}:id` : null
}

export const slicerInsertFeature = defineSheetFeature<XlsxDocument>({
	id: "slicerInsert",
	commands: {
		"slicer.insert": {
			info: { write: true, protection: "objects" },
			run: (context, command) => insertSlicers(context.doc, command, context.changes)
		},
		"timeline.insert": {
			info: { write: true, protection: "objects" },
			run: (context, command) => insertTimeline(context.doc, command, context.changes)
		}
	},
	queries: {
		"slicer.source": { run: (context, request) => slicerSource(context.doc, request.sheet, request.row, request.col) }
	}
})
