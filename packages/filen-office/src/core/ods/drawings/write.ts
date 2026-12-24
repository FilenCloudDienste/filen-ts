import { drawingTheme } from "../../drawingml/color"
import type { PartChange } from "../../opc/index"
import { partKey } from "../../opc/partNames"
import { columnName } from "../../sheet/refs/cellRef"
import { chartBook } from "../../xlsx/charts/book"
import type { DrawingAnchor, DrawingMarker } from "../../xlsx/drawings/anchor"
import { anchorBox, axisPositions } from "../../xlsx/drawings/geometry"
import { CONTENT_TYPES } from "../../xlsx/drawings/mediaTypes"
import { readDrawingPart, type DrawingObjectRecord, type DrawingPartRecord } from "../../xlsx/drawings/read"
import { drawingStore } from "../../xlsx/drawings/store"
import type { XlsxDocument } from "../../xlsx/edit/document"
import { clonedFrom } from "../../xlsx/edit/sheetCopy"
import type { XlsxSheetEntry } from "../../xlsx/model/types"
import { XmlEditor, decodeUtf8, encodeUtf8, escapeAttribute, escapeText, parseXml, type XmlDocument } from "../../xml/index"
import type { OdsChartSource, OdsDrawingSource } from "../charts/read"
import { copiedObject } from "../charts/write"
import { cornerRadiusGuides, presetOfOdfType, resizedCornerRadius, resizedTypeModifiers } from "../../odf/presetShapes"
import { parseLength } from "../../odf/units"
import { chartObject } from "../convert/chart"
import { EMU_PER_PT } from "../convert/shapes"
import { ofSheetName } from "../formula/toOf"
import { parseCaptured } from "../read/captured"
import { odsSource, type OdsSource } from "../source"
import { shapeEndKey } from "../unheld"
import { OdsSheet, sourceTableOf } from "../workbook"
import type { SourceAxis } from "../write/axis"
import type { CellShapeEdit } from "../write/features"
import { BLIP_EMBED, frameMarkup, imageMarkup, objectMarkup, type FrameBox } from "./frame"
import { modifiersOf } from "./read"

// What a save writes of a sheet's drawing an edit changed. Each object read from the file stays its element as
// written, changed where the drawing now differs: one moved, resized, renamed or given other alternative text where
// it is (a child of table:shapes on the page, or of its cell: one moved between cells taken from where it was and
// written where it is now, with its offset in it and its end cell where it spans cells: table:end-cell-address,
// ODF 1.3 Part 3 §19.597), one deleted left out. Each picture or chart added is a frame of its own on the page (a
// picture as a draw:image of a file added to the package's Pictures/, §10.4.4, one file per image; a chart as a chart
// object of its own, §10.4.6). A sheet the file has no table of (a copy) has its objects where those of the sheet it
// copies are, on its page or in its cells, its charts each a chart object of its own. An object moved between the page
// and a cell, a turned object moved, an object hidden or shown and objects of other kinds added are refused.

export class DrawingRefused extends Error {}

function refuse(why: string): never {
	throw new DrawingRefused(`A drawing edit cannot be written to the OpenDocument file: ${why}`)
}

export interface OdsDrawingWrite {
	// table:shapes written again ("" leaves it out), by source table index; those of sheets the file has no table of,
	// by sheet.
	readonly shapes: ReadonlyMap<number, string>
	readonly fresh: ReadonlyMap<number, string>
	// Objects anchored to cells of sheets the file has no table of, by sheet: markup by "row,col".
	readonly freshCells: ReadonlyMap<number, ReadonlyMap<string, string>>
	// Cells whose shapes changed, by source table index.
	readonly cells: ReadonlyMap<number, ReadonlyMap<string, CellShapeEdit>>
	// End cells placed anew (shapeEndKey), which read back as written.
	readonly ends: ReadonlySet<string>
	// Files added to the package (pictures, chart objects), with their manifest entries.
	readonly add: readonly PartChange[]
	readonly manifest: readonly { readonly path: string; readonly mediaType: string }[]
}

export const NO_DRAWING_WRITE: OdsDrawingWrite = {
	shapes: new Map(),
	fresh: new Map(),
	freshCells: new Map(),
	cells: new Map(),
	ends: new Set(),
	add: [],
	manifest: []
}

const DRAWING_PART = /^xl\/drawings\/drawing\d+\.xml$/
const CHART_MEDIA_TYPE = "application/vnd.oasis.opendocument.chart"
const END_ATTRIBUTES = ["table:end-cell-address", "table:end-x", "table:end-y"] as const
// Copies of copies followed back to a sheet of the file.
const MAX_CLONE_STEPS = 64

type SourceObject = OdsChartSource | OdsDrawingSource

function points(emu: number): string {
	return `${String(Math.round((emu / EMU_PER_PT) * 1e6) / 1e6)}pt`
}

function anchorKey(anchor: DrawingAnchor | null | undefined): string {
	return JSON.stringify(anchor ?? null)
}

function cNvPrId(record: DrawingPartRecord, object: DrawingObjectRecord): number {
	const node = object.properties[0]

	return node === undefined ? -1 : Number(record.document.attribute(node, "id") ?? "-1")
}

// The source objects, indexed once per source: each drawing part's table, and per table its charts by relationship,
// its pictures by cNvPr id and media part, its shapes by cNvPr id.
interface SourceIndex {
	readonly drawings: Map<string, { readonly table: number; readonly name: string }>
	readonly tables: Map<number, TableIndex>
	// The package path each media part read from the file has.
	readonly paths: Map<string, string>
	// Each chart by its chart part.
	readonly chartParts: Map<string, OdsChartSource>
}

interface TableIndex {
	readonly charts: Map<string, OdsChartSource>
	readonly pictures: Map<string, OdsDrawingSource>
	readonly shapes: Map<number, OdsDrawingSource>
	readonly all: SourceObject[]
}

function pictureKey(id: number, media: string): string {
	return `${String(id)}\u0000${partKey(media)}`
}

const indexes = new WeakMap<OdsSource, SourceIndex>()

function sourceIndex(source: OdsSource): SourceIndex {
	let index = indexes.get(source)

	if (index === undefined) indexes.set(source, (index = indexOf(source)))

	return index
}

function indexOf(source: OdsSource): SourceIndex {
	const drawings = new Map<string, { table: number; name: string }>()
	const tables = new Map<number, TableIndex>()
	const paths = new Map<string, string>()
	const chartParts = new Map<string, OdsChartSource>()
	const tableOf = (object: SourceObject): TableIndex => {
		let index = tables.get(object.table)

		if (index === undefined) tables.set(object.table, (index = { charts: new Map(), pictures: new Map(), shapes: new Map(), all: [] }))

		drawings.set(partKey(object.drawing), { table: object.table, name: object.drawing })
		index.all.push(object)

		return index
	}

	for (const chart of source.charts) {
		tableOf(chart).charts.set(chart.relationship, chart)
		chartParts.set(partKey(chart.part), chart)
	}

	for (const object of source.drawings.objects) {
		const index = tableOf(object)

		if (object.media === null) index.shapes.set(object.id, object)
		else {
			index.pictures.set(pictureKey(object.id, object.media), object)
			if (object.path !== null) paths.set(partKey(object.media), object.path)
		}
	}

	return { drawings, tables, paths, chartParts }
}

// A drawing's relationship targets (parts of the package), by id, read once.
function targetsOf(document: XlsxDocument, name: string): (id: string | null | undefined) => string | undefined {
	const targets = new Map<string, string | undefined>()

	for (const relationship of drawingStore(document.workbook).relationships(name))
		if (!relationship.external && !targets.has(relationship.id)) targets.set(relationship.id, relationship.partName)

	return id => (id === null || id === undefined ? undefined : targets.get(id))
}

const NO_TABLE: TableIndex = { charts: new Map(), pictures: new Map(), shapes: new Map(), all: [] }

// The drawing parts an edit changed (added, rewritten or removed), each with the sheet it shows on and the source
// table index that sheet came from (null: a sheet the file has no table of).
function changedDrawings(
	document: XlsxDocument,
	source: OdsSource,
	index: SourceIndex
): { name: string; entry: XlsxSheetEntry | undefined; own: number | null }[] {
	const out: { name: string; entry: XlsxSheetEntry | undefined; own: number | null }[] = []
	let sheets: Map<string, XlsxSheetEntry> | null = null

	for (const name of document.workbook.changes.parts.keys()) {
		if (!DRAWING_PART.test(name)) continue

		// A source drawing's own table; else the sheet whose drawing it now is.
		const table = source.tables[index.drawings.get(partKey(name))?.table ?? -1]
		let entry: XlsxSheetEntry | undefined

		if (table !== undefined)
			entry = document.workbook.sheets.find(candidate => candidate.id === table.id && candidate.kind === "worksheet")
		else {
			if (sheets === null) {
				const store = drawingStore(document.workbook)

				sheets = new Map()

				for (const candidate of document.workbook.sheets) {
					const part = candidate.kind === "worksheet" ? store.part(candidate.id)?.name : undefined

					if (part !== undefined) sheets.set(partKey(part), candidate)
				}
			}

			entry = sheets.get(partKey(name))
		}

		out.push({ name, entry, own: entry === undefined ? null : (sourceTableOf(source, entry)?.index ?? null) })
	}

	return out
}

interface Added {
	readonly kind: "picture" | "chart"
	readonly object: DrawingObjectRecord
	readonly target: string
	// The file's chart a copy's is one of, in its cell too where that one is anchored to a cell.
	readonly origin?: OdsChartSource | undefined
}

// The source object a drawing's object is (its chart by relationship, its picture by image and id, its shape by id),
// else the picture or chart it adds.
function matched(
	record: DrawingPartRecord,
	object: DrawingObjectRecord,
	index: TableIndex,
	targetOf: (id: string | null | undefined) => string | undefined
): SourceObject | Added {
	if (object.kind === "chart") {
		const source = index.charts.get(object.chartRelationship ?? "")

		if (source !== undefined) return source

		const target = targetOf(object.chartRelationship)

		if (target === undefined) refuse("a chart without its part")

		return { kind: "chart", object, target }
	}

	if (object.kind === "picture") {
		const target = targetOf(BLIP_EMBED.exec(decodeUtf8(record.document.raw(object.content)))?.[1])

		if (target === undefined) refuse("a picture without its image")

		// Its image and its id (an edit keeps both; a picture added has an image of its own).
		return index.pictures.get(pictureKey(cNvPrId(record, object), target)) ?? { kind: "picture", object, target }
	}

	if (object.kind === "shape" || object.kind === "connector") {
		const source = index.shapes.get(cNvPrId(record, object))

		if (source !== undefined) return source
	}

	refuse("objects of this kind added to the sheet")
}

function isAdded(found: SourceObject | Added): found is Added {
	return "target" in found
}

// Where an object goes: on the page at a box, or in a cell at an offset into it, with its end cell where it spans
// cells (EMU).
type Placement =
	| { readonly kind: "page"; readonly box: FrameBox }
	| { readonly kind: "cell"; readonly row: number; readonly col: number; readonly box: FrameBox; readonly end: DrawingMarker | null }

function placementOf(document: XlsxDocument, entry: XlsxSheetEntry, anchor: DrawingAnchor | null): Placement {
	if (anchor === null) refuse("an object without a place")
	if (anchor.mode === "absolute") return { kind: "page", box: anchor }

	const { from } = anchor

	if (anchor.mode === "oneCell")
		return {
			kind: "cell",
			row: from.row,
			col: from.col,
			box: { x: from.colOff, y: from.rowOff, cx: anchor.cx, cy: anchor.cy },
			end: null
		}

	const box = boxOn(document, entry, anchor)

	return { kind: "cell", row: from.row, col: from.col, box: { x: from.colOff, y: from.rowOff, cx: box.cx, cy: box.cy }, end: anchor.to }
}

// The box an anchor puts an object in on the sheet, EMU.
function boxOn(document: XlsxDocument, entry: XlsxSheetEntry, anchor: DrawingAnchor | null): FrameBox {
	if (anchor === null) refuse("an object without a place")
	if (anchor.mode === "absolute") return anchor

	const layout = document.layout(entry.id)

	return anchorBox(anchor, axisPositions(layout.rows), axisPositions(layout.cols))
}

// What an object now says of itself beside its place: its name, its alternative text (null: as it was).
interface Named {
	readonly name: string | null
	readonly alt: string | null
}

function namedOf(was: DrawingObjectRecord | undefined, now: DrawingObjectRecord): Named | null {
	if (was === undefined) return null

	const name = was.name === now.name ? null : now.name
	const alt = was.alt === now.alt ? null : now.alt

	return name === null && alt === null ? null : { name, alt }
}

// An element's draw:name and alternative text (svg:desc, after an svg:title; last in a frame, before its contour, and
// first in a shape, as the schema orders them). No text takes both away, its svg:title (read as one) too.
function describe(editor: XmlEditor, node: number, named: Named): void {
	const document = editor.document

	if (named.name !== null) {
		if (named.name === "") editor.removeAttribute(node, "draw:name")
		else editor.setAttribute(node, "draw:name", named.name)
	}

	if (named.alt === null) return

	let title = -1
	let desc = -1
	let contour = -1

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "title" && title < 0) title = child
		else if (local === "desc" && desc < 0) desc = child
		else if ((local === "contour-polygon" || local === "contour-path") && contour < 0) contour = child
	}

	if (named.alt === "") {
		if (desc >= 0) editor.remove(desc)
		if (title >= 0) editor.remove(title)

		return
	}

	if (desc >= 0) {
		editor.setText(desc, named.alt)

		return
	}

	const markup = `<svg:desc>${escapeText(named.alt)}</svg:desc>`

	if (title >= 0) editor.insertAfter(title, markup)
	else if (contour >= 0) editor.insertBefore(contour, markup)
	else if (document.localName(node) === "frame") editor.append(node, markup)
	else editor.prepend(node, markup)
}

// An end cell as table:end-cell-address names it, on the sheet by its name now.
function endAddress(sheet: string, end: DrawingMarker): string {
	return `${ofSheetName(sheet)}.${columnName(end.col)}${String(end.row + 1)}`
}

// An object's element placed (null: where it is) and named (null: as it is), edited on `editor`.
function edit(editor: XmlEditor, node: number, from: SourceObject, sheet: string, placement: Placement | null, named: Named | null): void {
	if (placement !== null) {
		if ("transformed" in from && from.transformed) refuse("a turned object moved")

		const { box } = placement

		if ("line" in from && from.line) {
			editor.setAttribute(node, "svg:x1", points(from.flipH ? box.x + box.cx : box.x))
			editor.setAttribute(node, "svg:x2", points(from.flipH ? box.x : box.x + box.cx))
			editor.setAttribute(node, "svg:y1", points(from.flipV ? box.y + box.cy : box.y))
			editor.setAttribute(node, "svg:y2", points(from.flipV ? box.y : box.y + box.cy))
		} else {
			keepAdjustments(editor, node, points(box.cx), points(box.cy))
			editor.setAttribute(node, "svg:x", points(box.x))
			editor.setAttribute(node, "svg:y", points(box.y))
			editor.setAttribute(node, "svg:width", points(box.cx))
			editor.setAttribute(node, "svg:height", points(box.cy))
		}

		placeEnd(editor, node, sheet, placement.kind === "cell" ? placement.end : null)
	}

	if (named !== null) describe(editor, node, named)
}

// A shape's adjustments, which DrawingML measures on the shorter side, kept on the box it is about to take: ODF holds
// a rectangle's corner radius as a length and some of a type's modifiers in shares of the width or height.
function keepAdjustments(editor: XmlEditor, node: number, width: string, height: string): void {
	const { document } = editor
	const local = document.localName(node)
	const sides = [document.attribute(node, "svg:width"), document.attribute(node, "svg:height"), width, height].map(parseLength)
	const [wasW = 0, wasH = 0, w = 0, h = 0] = sides

	// (Moved only: its length may be spelled otherwise.)
	if (Math.round((w - wasW) * EMU_PER_PT) === 0 && Math.round((h - wasH) * EMU_PER_PT) === 0) return

	if (local === "rect") {
		const radius = document.attribute(node, "draw:corner-radius")
		const length = parseLength(radius) ?? 0
		const kept =
			radius === undefined || length <= 0 ? undefined : resizedCornerRadius(radius, cornerRadiusGuides(length, wasW, wasH), w, h)

		if (kept !== undefined) editor.setAttribute(node, "draw:corner-radius", kept)

		return
	}

	if (local !== "custom-shape") return

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) !== "enhanced-geometry") continue

		const type = document.attribute(child, "draw:type") ?? ""
		const modifiers = modifiersOf(document.attribute(child, "draw:modifiers"))
		const guides = presetOfOdfType(type, modifiers, wasW, wasH)?.guides
		const kept = guides === undefined ? undefined : resizedTypeModifiers(type, modifiers, guides, w, h)

		if (kept !== undefined) editor.setAttribute(child, "draw:modifiers", kept.modifiers)

		return
	}
}

// An element's end cell written (null: none).
function placeEnd(editor: XmlEditor, node: number, sheet: string, end: DrawingMarker | null): void {
	if (end === null) {
		for (const name of END_ATTRIBUTES) editor.removeAttribute(node, name)

		return
	}

	editor.setAttribute(node, "table:end-cell-address", endAddress(sheet, end))
	editor.setAttribute(node, "table:end-x", points(end.colOff))
	editor.setAttribute(node, "table:end-y", points(end.rowOff))
}

// The element a captured editor holds, as it now is.
function capturedMarkup(editor: XmlEditor): string {
	const serialized = decodeUtf8(editor.serialize())

	return serialized.slice(serialized.indexOf(">") + 1, serialized.lastIndexOf("</captured>"))
}

// An element's markup edited (`apply`), on its own.
function edited(markup: Uint8Array, prefixes: ReadonlyMap<string, string>, apply: (editor: XmlEditor, node: number) => void): string {
	const captured = parseCaptured(markup, prefixes)
	const editor = new XmlEditor(captured.document)

	apply(editor, captured.node)

	return capturedMarkup(editor)
}

// A table's table:shapes as written, parsed, with its children.
interface PageElements {
	readonly document: XmlDocument
	readonly node: number
	readonly children: readonly number[]
}

function pageElements(source: OdsSource, table: number): PageElements | null {
	const markup = source.drawings.shapes.get(table)

	if (markup === undefined) return null

	const captured = parseCaptured(markup, source.prefixes)
	const children: number[] = []

	for (let node = captured.document.firstChildElement(captured.node); node >= 0; node = captured.document.nextSiblingElement(node))
		children.push(node)

	return { document: captured.document, node: captured.node, children }
}

// A source object's element as written: a child of table:shapes, or of its cell.
function sourceMarkup(page: PageElements | null, from: SourceObject): Uint8Array {
	if (from.place.kind === "cell") return from.place.markup

	const node = page?.children[from.place.frame]

	if (page === null || node === undefined) refuse("an object the sheet lacks")

	return page.document.raw(node)
}

// The first package path `make` gives (Pictures/image1.png, Object 1) that neither the archive nor this save holds.
function freePath(taken: Set<string>, make: (n: number) => string, holds: (path: string) => boolean): string {
	for (let n = 1; ; n++) {
		const path = make(n)

		if (!taken.has(path) && !holds(path)) {
			taken.add(path)

			return path
		}
	}
}

interface Files {
	readonly add: PartChange[]
	readonly manifest: { path: string; mediaType: string }[]
	readonly taken: Set<string>
	// The package path each media part added has (one file however many frames show it).
	readonly media: Map<string, string>
}

// An end cell's attributes on an element (ODF 1.3 Part 3 §19.597, §19.598, §19.599).
function endAttributes(sheet: string, end: DrawingMarker | null): string {
	return end === null
		? ""
		: ` table:end-cell-address="${escapeAttribute(endAddress(sheet, end))}" table:end-x="${points(end.colOff)}" table:end-y="${points(end.rowOff)}"`
}

// A picture or chart added, as a frame where `placement` puts it: a picture of the file's own Pictures/ as it is, any
// other as a file added (once however many frames show it); a chart as a chart object of its own.
function addedFrame(
	document: XlsxDocument,
	source: OdsSource,
	index: SourceIndex,
	entry: XlsxSheetEntry,
	added: Added,
	placement: Placement,
	z: number,
	files: Files
): string {
	const archive = source.odf.archive
	const holds = (path: string): boolean => archive.get(path) !== undefined
	const dot = added.target.lastIndexOf(".")
	const extension = dot < 0 ? "" : added.target.slice(dot + 1).toLowerCase()
	const { box } = placement
	const attributes = placement.kind === "cell" ? endAttributes(entry.name, placement.end) : ""

	if (added.kind === "picture") {
		const mediaType = CONTENT_TYPES[extension]
		const key = partKey(added.target)
		let path = index.paths.get(key) ?? files.media.get(key)

		if (mediaType === undefined) refuse("a picture whose image the file cannot hold")

		if (path === undefined) {
			const bytes = drawingStore(document.workbook).bytes(added.target)

			if (bytes === null || bytes === undefined) refuse("a picture whose image the file cannot hold")

			path = freePath(files.taken, n => `Pictures/image${String(n)}.${extension}`, holds)
			files.media.set(key, path)
			files.add.push({ name: path, bytes })
			files.manifest.push({ path, mediaType })
		}

		return frameMarkup(z, added.object.name, box, points, imageMarkup(path, mediaType), added.object.alt, attributes)
	}

	const bytes = chartBook(document.workbook).bytes(added.target)
	const written =
		bytes === null
			? null
			: chartObject(
					parseXml(bytes),
					drawingTheme(undefined, () => undefined),
					entry.name,
					points(Math.max(0, box.cx)),
					points(Math.max(0, box.cy))
				)

	// Data of its own, which a new object does not hold, stays in the object the chart is a copy of.
	const content =
		bytes !== null && added.origin?.ownData === true
			? copiedObject(source, added.origin, bytes)
			: written === null || written.lost
				? null
				: encodeUtf8(written.content)

	if (content === null) refuse("a chart the file cannot hold whole")

	const object = freePath(
		files.taken,
		n => `Object ${String(n)}`,
		path => holds(`${path}/content.xml`) || holds(`${path}/`)
	)

	files.add.push({ name: `${object}/content.xml`, bytes: content })
	files.manifest.push({ path: `${object}/`, mediaType: CHART_MEDIA_TYPE }, { path: `${object}/content.xml`, mediaType: "text/xml" })

	return frameMarkup(z, added.object.name, box, points, objectMarkup(written?.ranges ?? "", object), added.object.alt, attributes)
}

interface Axes {
	readonly rows: SourceAxis
	readonly cols: SourceAxis
}

// Where the rows and columns inserted or deleted since open put an anchor read from a cell: its markers' cells moved
// with them; null where a marker's cell is gone.
function carried(anchor: DrawingAnchor | null | undefined, axes: Axes | null): DrawingAnchor | null {
	if (anchor === null || anchor === undefined || axes === null || anchor.mode === "absolute") return anchor ?? null

	const marker = (at: DrawingMarker): DrawingMarker | null => {
		const row = axes.rows.target(at.row)
		const col = axes.cols.target(at.col)

		return row < 0 || col < 0 ? null : { ...at, row, col }
	}
	const from = marker(anchor.from)

	if (from === null) return null
	if (anchor.mode === "oneCell") return { ...anchor, from }

	const to = marker(anchor.to)

	return to === null ? null : { ...anchor, from, to }
}

// A source object written otherwise: placed anew (null: where it is), named anew (null: as it is), or deleted.
interface Change {
	readonly source: SourceObject
	readonly placement: Placement | null
	readonly named: Named | null
	readonly deleted: boolean
}

interface Planned {
	readonly changes: Change[]
	readonly added: Added[]
}

// What a source table's drawing now holds against what was read: its objects changed, deleted and added.
function plan(
	document: XlsxDocument,
	entry: XlsxSheetEntry,
	name: string,
	table: TableIndex,
	read: Uint8Array | undefined,
	now: Uint8Array | null,
	axes: Axes | null
): Planned {
	const store = drawingStore(document.workbook)
	const before = read === undefined ? [] : readDrawingPart(parseXml(read)).objects
	const record = now === null ? null : (store.record(name) ?? readDrawingPart(parseXml(now)))
	const targetOf = targetsOf(document, name)
	const changes: Change[] = []
	const added: Added[] = []
	const seen = new Set<SourceObject>()

	for (const object of record?.objects ?? []) {
		if (record === null) break

		const found = matched(record, object, table, targetOf)

		if (isAdded(found)) {
			added.push(found)

			continue
		}

		if (seen.has(found)) refuse("objects of this kind added to the sheet")

		seen.add(found)

		const was = before[found.anchor]

		if (was !== undefined && was.hidden !== object.hidden) refuse("an object hidden or shown")

		// One in a cell moves with its cell as rows and columns go in or out.
		const stays =
			found.place.kind === "cell"
				? anchorKey(carried(was?.anchor, axes)) === anchorKey(object.anchor)
				: anchorKey(was?.anchor) === anchorKey(object.anchor)
		const named = namedOf(was, object)

		if (stays && named === null) continue

		const placement = stays ? null : placementOf(document, entry, object.anchor)

		// A move keeps an object on the page or in a cell (drawing.move keeps its anchor's kind).
		if (placement !== null && placement.kind !== found.place.kind) refuse("an object moved between the page and a cell")

		changes.push({ source: found, placement, named, deleted: false })
	}

	for (const source of table.all) if (!seen.has(source)) changes.push({ source, placement: null, named: null, deleted: true })

	return { changes, added }
}

// What one sheet's drawing writes: its table:shapes (null: as written) and its cells' shapes.
interface Written {
	readonly shapes: string | null
	readonly cells: Map<string, { readonly swap: Map<string, string>; add: string }>
	readonly ends: string[]
}

function sourceWritten(
	document: XlsxDocument,
	source: OdsSource,
	index: SourceIndex,
	entry: XlsxSheetEntry,
	own: number,
	planned: Planned,
	axes: Axes | null,
	files: Files
): Written {
	const cells: Written["cells"] = new Map()
	const ends: string[] = []
	const sheet = entry.name
	const cellAt = (row: number, col: number): { swap: Map<string, string>; add: string } => {
		const key = `${String(row)},${String(col)}`
		let cell = cells.get(key)

		if (cell === undefined) cells.set(key, (cell = { swap: new Map(), add: "" }))

		return cell
	}
	// A source object's element taken from its cell (where its cell still is), or replaced there.
	const swap = (from: OdsChartSource | OdsDrawingSource, now: string): void => {
		if (from.place.kind !== "cell") return

		const row = axes === null ? from.place.row : axes.rows.target(from.place.row)
		const col = axes === null ? from.place.col : axes.cols.target(from.place.col)

		if (row < 0 || col < 0) return

		const was = decodeUtf8(from.place.markup)
		const cell = cellAt(row, col)

		if (cell.swap.has(was)) refuse("two alike objects in one cell")

		cell.swap.set(was, now)
	}
	// The table's table:shapes, where an object on the page changes or one is added.
	const page =
		planned.added.length > 0 || planned.changes.some(change => change.source.place.kind === "page") ? pageElements(source, own) : null
	const editor = page === null ? null : new XmlEditor(page.document)
	const onPage: string[] = []
	let gone = 0
	let pageChanged = false

	for (const change of planned.changes) {
		const from = change.source
		const placement = change.placement

		if (from.place.kind === "page") {
			const node = page?.children[from.place.frame]

			if (page === null || editor === null || node === undefined) refuse("an object the sheet lacks")

			pageChanged = true

			if (change.deleted) {
				editor.remove(node)
				gone++
			} else edit(editor, node, from, sheet, placement, change.named)

			continue
		}

		if (change.deleted) {
			swap(from, "")

			continue
		}

		// Renamed where it is: its addresses as written, which the save moves with its cell's.
		if (placement?.kind !== "cell") {
			swap(
				from,
				edited(from.place.markup, source.prefixes, (inner, at) => edit(inner, at, from, sheet, null, change.named))
			)

			continue
		}

		swap(from, "")
		cellAt(placement.row, placement.col).add += edited(from.place.markup, source.prefixes, (inner, at) =>
			edit(inner, at, from, sheet, placement, change.named)
		)
		if (placement.end !== null) ends.push(shapeEndKey(sheet, placement.row, placement.col, endAddress(sheet, placement.end)))
	}

	// Pictures and charts added, above every object the table has.
	let z = source.drawings.z.get(own) ?? -1

	for (const added of planned.added)
		onPage.push(
			addedFrame(
				document,
				source,
				index,
				entry,
				added,
				{ kind: "page", box: boxOn(document, entry, added.object.anchor) },
				++z,
				files
			)
		)

	if (!pageChanged && onPage.length === 0) return { shapes: null, cells, ends }
	if (page === null || editor === null)
		return { shapes: onPage.length === 0 ? "" : `<table:shapes>${onPage.join("")}</table:shapes>`, cells, ends }

	if (onPage.length > 0) editor.append(page.node, onPage.join(""))

	// Every child left out: no table:shapes (it holds one shape at least, ODF 1.3 schema).
	return { shapes: gone === page.children.length && onPage.length === 0 ? "" : capturedMarkup(editor), cells, ends }
}

// An anchor as its object sits in its first cell (its offsets, its size or its end cell's distance and offsets), or
// on the page: where a copy's object in a cell stays as written.
function cellKey(anchor: DrawingAnchor | null | undefined): string {
	if (anchor === null || anchor === undefined || anchor.mode === "absolute") return anchorKey(anchor)

	const { from } = anchor

	if (anchor.mode === "oneCell") return JSON.stringify([from.colOff, from.rowOff, anchor.cx, anchor.cy])

	const { to } = anchor

	return JSON.stringify([from.colOff, from.rowOff, to.row - from.row, to.col - from.col, to.colOff, to.rowOff, anchor.editAs])
}

// The part `part` was cloned from by copies of copies, back to `known`'s (undefined: none).
function originOf<T>(document: XlsxDocument, part: string, known: (part: string) => T | undefined): T | undefined {
	for (let at = clonedFrom(document.workbook, part), steps = 0; at !== undefined && steps < MAX_CLONE_STEPS; steps++) {
		const found = known(at)

		if (found !== undefined) return found

		at = clonedFrom(document.workbook, at)
	}

	return undefined
}

// A sheet the file has no table of (a copy, or a new sheet): its objects in the drawing's order. Those of the sheet it
// copies are their elements there; its charts are its own (they read the copy), each one added.
function copyPlan(
	document: XlsxDocument,
	index: SourceIndex,
	name: string,
	now: Uint8Array | null
): { record: DrawingPartRecord | null; origin: number | null; found: (SourceObject | Added)[]; added: Added[] } {
	if (now === null) return { record: null, origin: null, found: [], added: [] }

	const record = drawingStore(document.workbook).record(name) ?? readDrawingPart(parseXml(now))
	const targetOf = targetsOf(document, name)
	const origin = originOf(document, name, part => index.drawings.get(partKey(part))?.table) ?? null
	const table = origin === null ? NO_TABLE : (index.tables.get(origin) ?? NO_TABLE)
	const objects: TableIndex = { ...table, charts: new Map() }
	const found = record.objects.map(object => {
		if (object.hidden) refuse("a hidden object")

		const match = matched(record, object, objects, targetOf)

		if (!isAdded(match) || match.kind !== "chart") return match

		// A chart of the file's: written from what the chart part says, which is all of it unless it was refused; in
		// its cell where it was in one.
		const chart = originOf(document, match.target, part => index.chartParts.get(partKey(part)))

		if (chart !== undefined && chart.refusal !== null) refuse(`a chart the file cannot hold whole (${chart.refusal})`)

		return { ...match, origin: chart }
	})

	return { record, origin, found, added: found.filter(isAdded) }
}

// What a copy's drawing writes: its table:shapes ("" for none), its cells' objects by "row,col", their end cells.
interface CopyWritten {
	readonly shapes: string
	readonly cells: Map<string, string>
	readonly ends: string[]
}

function copyWritten(
	document: XlsxDocument,
	source: OdsSource,
	index: SourceIndex,
	entry: XlsxSheetEntry,
	planned: ReturnType<typeof copyPlan>,
	files: Files
): CopyWritten {
	const { record, origin } = planned
	const sheet = entry.name
	const out: string[] = []
	const cells = new Map<string, string>()
	const ends: string[] = []

	if (record === null || planned.found.length === 0) return { shapes: "", cells, ends }

	let page: PageElements | null | undefined
	const originName = origin === null ? undefined : index.tables.get(origin)?.all[0]?.drawing
	const originBytes = originName === undefined ? undefined : source.parts.get(originName)
	const before = originBytes === undefined ? [] : readDrawingPart(parseXml(originBytes)).objects
	const put = (placement: Placement, markup: string): void => {
		if (placement.kind === "page") {
			out.push(markup)

			return
		}

		const key = `${String(placement.row)},${String(placement.col)}`

		cells.set(key, (cells.get(key) ?? "") + markup)
		if (placement.end !== null) ends.push(shapeEndKey(sheet, placement.row, placement.col, endAddress(sheet, placement.end)))
	}

	planned.found.forEach((found, z) => {
		const object = record.objects[z]

		if (object === undefined) return

		if (isAdded(found)) {
			const placement: Placement =
				found.origin?.place.kind === "cell"
					? placementOf(document, entry, object.anchor)
					: { kind: "page", box: boxOn(document, entry, object.anchor) }

			put(placement, addedFrame(document, source, index, entry, found, placement, z, files))

			return
		}

		const placement = placementOf(document, entry, object.anchor)

		if (placement.kind !== found.place.kind) refuse("an object moved between the page and a cell")
		if (found.place.kind === "page" && page === undefined) page = origin === null ? null : pageElements(source, origin)

		const was = before[found.anchor]
		// A turned object stays as written where it sits as it did (on the page, or in its cell).
		const kept =
			"transformed" in found &&
			found.transformed &&
			(found.place.kind === "page"
				? anchorKey(was?.anchor) === anchorKey(object.anchor)
				: cellKey(was?.anchor) === cellKey(object.anchor))

		put(
			placement,
			edited(sourceMarkup(page ?? null, found), source.prefixes, (editor, node) => {
				editor.setAttribute(node, "draw:z-index", String(z))
				edit(editor, node, found, sheet, kept ? null : placement, namedOf(was, object))
			})
		)
	})

	return { shapes: out.length === 0 ? "" : `<table:shapes>${out.join("")}</table:shapes>`, cells, ends }
}

// Proofs of a drawing's state: what it now is (its bytes, its sheet's name and the bytes of the charts it adds, which
// a chart object is written from), and what was found writing it.
interface Proof {
	readonly now: Uint8Array | null
	readonly sheet: string
	readonly charts: readonly (readonly [string, Uint8Array | null])[]
	readonly result: DrawingRefused | null
}

const proofs = new WeakMap<OdsSource, Map<string, Proof>>()

function written(document: XlsxDocument, source: OdsSource, check: boolean): OdsDrawingWrite {
	const shapes = new Map<number, string>()
	const fresh = new Map<number, string>()
	const freshCells = new Map<number, ReadonlyMap<string, string>>()
	const cells = new Map<number, ReadonlyMap<string, CellShapeEdit>>()
	const ends = new Set<string>()
	const files: Files = { add: [], manifest: [], taken: new Set(), media: new Map() }
	const store = drawingStore(document.workbook)
	const book = chartBook(document.workbook)
	const index = sourceIndex(source)
	let known = proofs.get(source)

	if (known === undefined) proofs.set(source, (known = new Map()))

	for (const { name, entry, own } of changedDrawings(document, source, index)) {
		const read = source.parts.get(name)
		const now = store.bytes(name)

		// A sheet deleted takes its drawing with it; a part never read since open is as it was.
		if (entry === undefined || now === undefined || now === read) continue

		const key = partKey(name)
		const proof = known.get(key)

		// An edit after the drawing's last one is proved once: its verdict stands while the drawing and its charts do.
		if (
			check &&
			proof !== undefined &&
			proof.now === now &&
			proof.sheet === entry.name &&
			proof.charts.every(([chart, bytes]) => book.bytes(chart) === bytes)
		) {
			if (proof.result !== null) throw proof.result

			continue
		}

		let charts: (readonly [string, Uint8Array | null])[] = []
		const chartsOf = (added: readonly Added[]): (readonly [string, Uint8Array | null])[] =>
			added.filter(item => item.kind === "chart").map(item => [item.target, book.bytes(item.target)] as const)

		try {
			if (own === null) {
				const planned = copyPlan(document, index, name, now)

				charts = chartsOf(planned.added)

				const out = copyWritten(document, source, index, entry, planned, files)

				fresh.set(entry.id, out.shapes)
				if (out.cells.size > 0) freshCells.set(entry.id, out.cells)

				for (const end of out.ends) ends.add(end)
			} else {
				const model = entry.model
				const axes = model instanceof OdsSheet ? { rows: model.rowAxis, cols: model.colAxis } : null
				const planned = plan(document, entry, name, index.tables.get(own) ?? NO_TABLE, read, now, axes)

				charts = chartsOf(planned.added)

				const out = sourceWritten(document, source, index, entry, own, planned, axes, files)

				if (out.shapes !== null) shapes.set(own, out.shapes)
				if (out.cells.size > 0) cells.set(own, out.cells)

				for (const end of out.ends) ends.add(end)
			}

			known.set(key, { now, sheet: entry.name, charts, result: null })
		} catch (error) {
			if (error instanceof DrawingRefused) known.set(key, { now, sheet: entry.name, charts, result: error })

			throw error
		}
	}

	return { shapes, fresh, freshCells, cells, ends, add: files.add, manifest: files.manifest }
}

// Why the drawings as they now are cannot be written to the OpenDocument file, null when they can (or none
// changed): asked once an edit ran, so an edit the file cannot hold is refused when made.
export function odsDrawingsRefusal(document: XlsxDocument): string | null {
	const source = odsSource(document.workbook)

	if (source === undefined) return null

	try {
		written(document, source, true)

		return null
	} catch (error) {
		if (error instanceof DrawingRefused) return error.message

		throw error
	}
}

export async function writeOdsDrawings(document: XlsxDocument, source: OdsSource): Promise<OdsDrawingWrite> {
	const changed = changedDrawings(document, source, sourceIndex(source))

	if (changed.length === 0) return NO_DRAWING_WRITE

	// Every drawing, its relationships and the charts' parts read, so each one's state now is known.
	const store = drawingStore(document.workbook)

	for (const { entry } of changed) if (entry !== undefined) await store.load(document, entry.id)

	await chartBook(document.workbook).load(document)

	return written(document, source, false)
}
