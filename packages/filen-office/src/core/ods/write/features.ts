import { partKey, resolvePartName } from "../../opc/partNames"
import type { Relationship } from "../../opc/relationships"
import { MAX_SHEET_LINKS } from "../../xlsx/hyperlinks/edit"
import { MAX_READ_LINKS } from "../../xlsx/read/limits"
import { cellsForm, externalTarget, placeSheetName, resolvePlace, resolveReference, sheetAlone } from "../../xlsx/hyperlinks/location"
import { placeOf } from "../../xlsx/hyperlinks/target"
import { parseCellRef, parseRangeRef, rangeRef } from "../../xlsx/write/text"
import { CellKind, type XlsxSection, type XlsxSheetModel, type XlsxWorkbookModel } from "../../xlsx/model/types"
import type { SheetStore } from "../../xlsx/model/store"
import { RangeIndex } from "../../sheet/cf/ranges"
import { SHEET_MAX_ROWS, type SheetId, type SheetRange } from "../../sheet/protocol"
import type { RowSpan } from "../../sheet/visibleRows"
import { decodeUtf8, encodeUtf8, escapeText, NodeKind, parseXml, type XmlDocument } from "../../xml/index"
import type { OdsSource, OdsTableSource } from "../source"
import { SourceAxis } from "./axis"
import { OdsSheet } from "../workbook"
import { paragraphText } from "./cells"
import { sheetValidationsSteps, validationRects, type Rect, type SheetValidations } from "./validations"
import { runSliced, type SliceClock } from "../../slicing"

// The cell features an edit changed, as the writer needs them: each sheet's notes and links as they are now, by
// cell, and the rows where they differ from what the source held there (written again). A feature an edit left alone
// is not read: its cells are copied with the rest.

const COMMENTS_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments"
const HYPERLINK_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink"

export interface NoteState {
	readonly text: string
	readonly author: string
}

// A sheet's links by cell ("row,col"), as text:a's xlink:href.
export interface SheetLinks {
	// The cells a save puts a link on: each one with text under it, and of a link over none the first, or all of them
	// where they are few.
	readonly cells: ReadonlyMap<string, string>
	// Those of them without text.
	readonly empty: readonly string[]
	// The link over a cell, also over one without text that no save puts it on. The source may hold it there.
	at(cell: string): string | undefined
}

export interface SheetFeatures {
	// Null: as the source has them.
	readonly notes: ReadonlyMap<string, NoteState> | null
	readonly links: SheetLinks | null
	readonly validations: SheetValidations | null
	// Cells whose shapes a drawing edit changed, by target "row,col" (drawings/write.ts).
	readonly shapes?: ReadonlyMap<string, CellShapeEdit>
	// Target rows a change of the notes, links or shapes is on.
	readonly rows: ReadonlySet<number>
	// Target rows a merge or a validation changed on (ascending, apart), which a whole column's makes a million: alike
	// but where a merge or a validation starts or ends (TableWriter.coverBreaks).
	readonly spans: readonly RowSpan[]
}

// A cell's shapes as an edit left them: elements it holds as written each replaced ("" removes it), and elements
// placed in it anew, whose addresses are the sheet's now (never moved again as the source's are).
export interface CellShapeEdit {
	readonly swap: ReadonlyMap<string, string>
	readonly add: string
}

export const NO_FEATURES: SheetFeatures = { notes: null, links: null, validations: null, rows: new Set(), spans: [] }

function key(row: number, col: number): string {
	return `${row},${col}`
}

function children(document: XmlDocument, node: number, local: string): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (document.localName(child) === local) out.push(child)

	return out
}

function text(document: XmlDocument, node: number): string {
	let out = ""

	const walk = (parent: number): void => {
		for (let child = document.firstChild(parent); child >= 0; child = document.nextSibling(child)) {
			const kind = document.kind(child)

			if (kind === NodeKind.Text || kind === NodeKind.CData) out += document.text(child)
			else if (kind === NodeKind.Element && document.localName(child) !== "rPh") walk(child)
		}
	}

	walk(node)

	return out
}

// A comments part's notes by cell.
function readNotes(bytes: Uint8Array | undefined): Map<string, NoteState> {
	const out = new Map<string, NoteState>()

	if (bytes === undefined) return out

	const document = parseXml(bytes)
	const root = document.documentElement()
	const authors = children(document, children(document, root, "authors")[0] ?? -1, "author").map(node => document.textContent(node))

	for (const list of children(document, root, "commentList")) {
		for (const comment of children(document, list, "comment")) {
			const ref = parseCellRef(document.attribute(comment, "ref") ?? "")

			if (ref === null || ref === undefined) continue

			const body = children(document, comment, "text")[0]

			out.set(key(ref.row, ref.col), {
				text: body === undefined ? "" : text(document, body),
				author: authors[Number(document.attribute(comment, "authorId") ?? "0")] ?? ""
			})
		}
	}

	return out
}

// Overlapping links visit a cell once each, so the visits of a sheet's links are bounded by its cells and this much
// over them: far above any real sheet's overlaps, it stops thousands of whole-sheet links over the same cells.
const MAX_LINK_OVERLAP = 1_048_576

export class LinksRefused extends Error {}

// Counts one visit of a link's cell, refusing past a store's cells and the overlap allowed over them.
export function linkVisits(store: SheetStore): () => void {
	let left = store.cellCount + MAX_LINK_OVERLAP

	return () => {
		if (--left < 0) throw new LinksRefused("The links of a sheet overlap on more cells than the limit")
	}
}

// A link's cells without text are gone through one by one up to this many of a link, and of a sheet's links together
// (fewer where each, read back as a link of its own, would leave the sheet with more than an edit may, or than it opens
// with where it holds more already).
const MAX_LINK_EMPTY = 1024
const MAX_SHEET_EMPTY = 16_384

interface Link {
	readonly range: SheetRange
	readonly href: string
}

// A hyperlinks section's links, as text:a's xlink:href (a place in the workbook as "#Sheet.A1"). `readBack` false: a
// name stays written as it is where it would now read as cells (asRead), as the source has it.
function readLinks(
	workbook: XlsxWorkbookModel,
	own: SheetId,
	markup: string,
	relationships: readonly Relationship[],
	readBack = true
): Link[] {
	const out: Link[] = []

	if (markup.trim() === "") return out

	const external = new Map<string, string>()

	for (const relationship of relationships) if (relationship.type === HYPERLINK_TYPE) external.set(relationship.id, relationship.target)

	const document = parseXml(encodeUtf8(markup))

	for (const link of children(document, document.documentElement(), "hyperlink")) {
		const range = parseRangeRef(document.attribute(link, "ref") ?? "")

		if (range === null || range === undefined) continue

		let id: string | undefined

		for (const { name, value } of document.attributes(link)) if (name.endsWith(":id")) id = value

		const target = id === undefined ? undefined : external.get(id)
		const location = placeOf(target, document.attribute(link, "location"))
		const href =
			externalTarget(target, location ?? null) ??
			(location === undefined ? target : `#${placeHref(workbook, own, location, readBack)}`)

		if (href !== undefined) out.push({ range, href })
	}

	return out
}

function areaOf(range: SheetRange): number {
	return (range.endRow - range.startRow + 1) * (range.endCol - range.startCol + 1)
}

// Links by cell. A link's cells with text are found in the store, never by its whole rectangle, which a whole-column
// or whole-sheet link makes millions.
function linksByCell(links: readonly Link[], store: SheetStore): SheetLinks {
	const cells = new Map<string, string>()
	const empty: string[] = []
	// Under a link that has text elsewhere.
	const beside = new Map<string, string>()
	const large: Link[] = []
	const visited = linkVisits(store)
	const texted = links.map(({ range, href }) => {
		let texts = 0

		store.forEachCell(range, (row, col, slot) => {
			if (store.kind(slot) === CellKind.EMPTY) return

			visited()
			texts++
			cells.set(key(row, col), href)
		})

		return texts
	})
	// Those over no text count one each: their first cell is written whatever is left.
	const held = cells.size + texted.filter(texts => texts === 0).length
	let left = Math.min(MAX_SHEET_EMPTY, (held > MAX_SHEET_LINKS ? MAX_READ_LINKS : MAX_SHEET_LINKS) - held)

	for (const [k, link] of links.entries()) {
		const { range, href } = link
		const area = areaOf(range)
		const texts = texted[k] ?? 0

		if (texts === area) continue

		const few = area === 1 || (area <= MAX_LINK_EMPTY && area <= left)

		if (few) left -= area
		else large.push(link)

		if (!few && texts > 0) continue

		const { endRow, endCol } = few ? range : { endRow: range.startRow, endCol: range.startCol }

		for (let row = range.startRow; row <= endRow; row++)
			for (let col = range.startCol; col <= endCol; col++) {
				const cell = key(row, col)

				if (texts === 0) {
					empty.push(cell)
					cells.set(cell, href)
				} else if (!cells.has(cell)) beside.set(cell, href)
			}
	}

	// Where the large ones are, and each one's place among them: of two on a cell the later one is its link.
	const areas = new RangeIndex(large.map(link => link.range))
	const places = new Map(large.map((link, place) => [link.range, place]))

	return {
		cells,
		empty,
		at: cell => {
			const found = cells.get(cell) ?? beside.get(cell)

			if (found !== undefined || large.length === 0) return found

			const [row = 0, col = 0] = cell.split(",").map(Number)
			let last = -1

			areas.each({ startRow: row, startCol: col, endRow: row, endCol: col }, range => {
				last = Math.max(last, places.get(range) ?? -1)
			})

			return large[last]?.href
		}
	}
}

// Every cell a table's links are on, where it is now (without the deleted ones). Each is an element of its own or a
// copy of one, so they are no more than the cells read.
function tableLinks(links: readonly Link[], rows: SourceAxis, cols: SourceAxis): Map<string, string> {
	const out = new Map<string, string>()

	for (const { range, href } of links)
		for (let row = rows.nextKept(range.startRow); row >= 0 && row <= range.endRow; row = rows.nextKept(row + 1))
			for (let col = cols.nextKept(range.startCol); col >= 0 && col <= range.endCol; col = cols.nextKept(col + 1))
				out.set(key(rows.target(row), cols.target(col)), href)

	return out
}

// The cells of a table with `links` that lack a link a save puts on them, or have one the sheet does not. By cell, as
// the same links are cut into ranges by how a table repeats its cells.
function* linkDifferences(now: SheetLinks, links: ReadonlyMap<string, string>): Generator<string, void> {
	for (const [cell, href] of now.cells) if (links.get(cell) !== href) yield cell
	for (const [cell, href] of links) if (now.at(cell) !== href) yield cell
}

// A place in the workbook ("Sheet 2!A1", a name) as LibreOffice writes it after "#" ("Sheet 2.A1"), its cells in the
// one form the reader gives them, whatever case the place names them in.
// A place whose cells were deleted ("Sheet 2!#REF!") keeps its error whole ("Sheet 2.#REF!").
function placeHref(workbook: XlsxWorkbookModel, own: SheetId, location: string, readBack: boolean): string {
	const dead = /(?:^|!)#REF!$/.test(location)
	const bang = dead ? location.length - "!#REF!".length : location.lastIndexOf("!")

	// No "!" past a quoted name ("'Q1!'"): it is part of the name.
	if (bang < 0 || /^\$?'(?:[^']|'')+'(?:[^'!]|$)/.test(location)) return encodeURI(asRead(workbook, own, location, location, readBack))

	const place = location.slice(bang + 1).replaceAll("$", "")
	const cells = cellsForm(place)

	// Nor one in a bare name that is a sheet's.
	if (!dead && !cells && sheetAlone(workbook, own, location) !== null) return encodeURI(location)

	const sheet = sheetText(
		location
			.slice(0, bang)
			.replace(/^'(.*)'$/, "$1")
			.replaceAll("''", "'")
	)

	return encodeURI(cells ? `${sheet}.${place.toUpperCase()}` : asRead(workbook, own, location, `${sheet}.${place}`, readBack))
}

// A sheet's name in a place: bare, whatever it holds, but for a "$" it starts with, which would read as an absolute
// sheet's, and a "!", which would read as the end of the name.
function sheetText(name: string): string {
	return /^\$|!/.test(name) ? `'${name.replaceAll("'", "''")}'` : name
}

// `place`, the text of a location that names no cells, where its end reads as cells ("sales.q1"): as it is for a defined
// name, the cells it names where the rest is a sheet's name (the place would be that sheet's cells), else in the one form
// the reader gives cells.
function asRead(workbook: XlsxWorkbookModel, own: SheetId, location: string, place: string, readBack: boolean): string {
	const dot = place.lastIndexOf(".")
	const cells = place.slice(dot + 1).replaceAll("$", "")

	if (dot < 1 || !cellsForm(cells)) return place

	const before = placeSheetName(place.slice(0, dot)).toUpperCase()
	const target =
		readBack && workbook.sheets.some(entry => entry.name.toUpperCase() === before) ? resolvePlace(workbook, own, location) : null
	const sheet = workbook.sheets.find(entry => entry.id === target?.sheet)

	if (target !== null && sheet !== undefined) return `${sheetText(sheet.name)}.${rangeRef(target.range)}`

	return resolveReference(workbook, own, location) === null ? `${place.slice(0, dot + 1)}${cells.toUpperCase()}` : place
}

export function sectionText(sections: readonly XlsxSection[], name: string): string {
	return sections
		.filter(section => section.name === name)
		.map(section => decodeUtf8(section.bytes ?? new Uint8Array(0)))
		.join("")
}

// A sheet section's markup as the save has it: its writer's, or the model's own.
export function currentSection(workbook: XlsxWorkbookModel, model: XlsxSheetModel, name: string): string | null {
	const marked = workbook.changes.sheets.get(model.id)?.sections

	if (marked?.has(name) !== true) return null

	const writer = marked.get(name)

	if (writer === null || writer === undefined) return null

	const markup = writer(model, workbook)

	return typeof markup === "string" ? markup : decodeUtf8(markup)
}

// The sheet part's relationships as the save has them, by id.
function relationshipsOf(workbook: XlsxWorkbookModel, model: XlsxSheetModel): Relationship[] {
	const change = workbook.changes.relationships.get(model.part)
	const removed = change?.removed ?? new Set<string>()

	return [...model.relationships.all.filter(relationship => !removed.has(relationship.id)), ...(change?.added ?? [])]
}

async function partBytes(workbook: XlsxWorkbookModel, source: OdsSource, name: string): Promise<Uint8Array | undefined> {
	const write = workbook.changes.parts.get(name)

	if (write === null) return undefined
	if (write !== undefined) {
		const bytes = await write.write(workbook)

		return bytes instanceof Uint8Array ? bytes : await joined(bytes)
	}

	for (const [part, bytes] of source.parts) if (partKey(part) === partKey(name)) return bytes

	return undefined
}

async function joined(bytes: { chunks(): AsyncIterable<Uint8Array> }): Promise<Uint8Array> {
	const pieces: Uint8Array[] = []
	let size = 0

	for await (const chunk of bytes.chunks()) {
		pieces.push(chunk)
		size += chunk.length
	}

	const out = new Uint8Array(size)
	let at = 0

	for (const piece of pieces) {
		out.set(piece, at)
		at += piece.length
	}

	return out
}

// Source cells' entries moved to where they are now (deleted ones gone).
function moved<T>(entries: ReadonlyMap<string, T>, rows: SourceAxis, cols: SourceAxis): Map<string, T> {
	const out = new Map<string, T>()

	for (const [cell, value] of entries) {
		const [row = 0, col = 0] = cell.split(",").map(Number)
		const targetRow = rows.target(row)
		const targetCol = cols.target(col)

		if (targetRow >= 0 && targetCol >= 0) out.set(key(targetRow, targetCol), value)
	}

	return out
}

function differing<T>(a: ReadonlyMap<string, T>, b: ReadonlyMap<string, T>, same: (x: T, y: T) => boolean, into: Set<number>): void {
	for (const [cell, value] of a) {
		const other = b.get(cell)

		if (other === undefined || !same(value, other)) into.add(Number(cell.split(",")[0]))
	}

	for (const cell of b.keys()) if (!a.has(cell)) into.add(Number(cell.split(",")[0]))
}

// Spans in any order as ascending ones apart.
function apart(spans: RowSpan[]): RowSpan[] {
	const out: { readonly first: number; last: number }[] = []

	for (const { first, last } of spans.sort((a, b) => a.first - b.first)) {
		const previous = out[out.length - 1]

		if (previous !== undefined && first <= previous.last + 1) previous.last = Math.max(previous.last, last)
		else out.push({ first, last })
	}

	return out
}

// A sheet's notes as the save has them, by cell.
export async function currentNotes(workbook: XlsxWorkbookModel, source: OdsSource, model: XlsxSheetModel): Promise<Map<string, NoteState>> {
	const comments = relationshipsOf(workbook, model).find(relationship => relationship.type === COMMENTS_TYPE)
	const part = comments === undefined ? undefined : resolvePartName(model.part, comments.target)

	return readNotes(part === undefined ? undefined : await partBytes(workbook, source, part))
}

function linksOf(workbook: XlsxWorkbookModel, model: XlsxSheetModel): Link[] {
	const markup = currentSection(workbook, model, "hyperlinks") ?? sectionText(model.sections, "hyperlinks")

	return readLinks(workbook, model.id, markup, relationshipsOf(workbook, model))
}

// A sheet's links as the save has them.
export function currentLinks(workbook: XlsxWorkbookModel, model: XlsxSheetModel): SheetLinks {
	return linksByCell(linksOf(workbook, model), model.store as SheetStore)
}

// The first cell whose link a written sheet, read back as `again`, has otherwise than the sheet; null for none.
export function linksDiffer(
	workbook: XlsxWorkbookModel,
	model: XlsxSheetModel,
	againWorkbook: XlsxWorkbookModel,
	again: XlsxSheetModel
): string | null {
	const identity = SourceAxis.identity(SHEET_MAX_ROWS)

	for (const cell of linkDifferences(currentLinks(workbook, model), tableLinks(linksOf(againWorkbook, again), identity, identity)))
		return cell

	return null
}

// Whether a sheet has a name no table of the source has.
function namesNewSheet(workbook: XlsxWorkbookModel, source: OdsSource): boolean {
	const names = new Set(source.tables.map(table => table.name.toUpperCase()))

	return workbook.sheets.some(entry => !names.has(entry.name.toUpperCase()))
}

// The notes and links of a sheet, where an edit changed them.
export async function sheetFeatures(
	workbook: XlsxWorkbookModel,
	source: OdsSource,
	model: XlsxSheetModel,
	sheetName: string,
	table: OdsTableSource | null,
	taken: Set<string>,
	clock?: SliceClock
): Promise<SheetFeatures> {
	// A sheet with no source table holds no source cells: every source row and column is gone.
	const rowAxis = model instanceof OdsSheet ? model.rowAxis : SourceAxis.identity(0)
	const colAxis = model instanceof OdsSheet ? model.colAxis : SourceAxis.identity(0)
	const rows = new Set<number>()
	const spans: RowSpan[] = []
	const relationships = relationshipsOf(workbook, model)
	let notes: Map<string, NoteState> | null = null
	let links: SheetLinks | null = null

	// Notes: the comments part the sheet relates to now, against the source's.
	const comments = relationships.find(relationship => relationship.type === COMMENTS_TYPE)
	const commentsPart = comments === undefined ? undefined : resolvePartName(model.part, comments.target)
	const sourceComments = table === null ? undefined : `xl/comments${table.index + 1}.xml`
	const commentsChanged =
		table === null ||
		(commentsPart !== undefined && workbook.changes.parts.has(commentsPart)) ||
		commentsPart !== (source.parts.has(sourceComments ?? "") ? sourceComments : undefined) ||
		!rowAxis.identity ||
		!colAxis.identity

	if (commentsChanged) {
		const now = readNotes(commentsPart === undefined ? undefined : await partBytes(workbook, source, commentsPart))
		const before =
			table === null ? new Map<string, NoteState>() : moved(readNotes(source.parts.get(sourceComments ?? "")), rowAxis, colAxis)

		differing(now, before, (a, b) => a.text === b.text && a.author === b.author, rows)

		if (rows.size > 0 || table === null) notes = now
	}

	// Links: the hyperlinks section now, against the source's. A sheet with a new name can change how a link's place reads.
	const linkMarkup = currentSection(workbook, model, "hyperlinks")

	if (
		linkMarkup !== null ||
		table === null ||
		!rowAxis.identity ||
		!colAxis.identity ||
		(model.sections.some(section => section.name === "hyperlinks") && namesNewSheet(workbook, source))
	) {
		const now = linksByCell(
			readLinks(workbook, model.id, linkMarkup ?? sectionText(model.sections, "hyperlinks"), relationships),
			model.store as SheetStore
		)
		// The source's, on its cells where they are now.
		const before =
			table === null
				? new Map<string, string>()
				: tableLinks(
						readLinks(workbook, model.id, sectionText(table.sections, "hyperlinks"), table.relationships, false),
						rowAxis,
						colAxis
					)

		if (table === null) links = now

		for (const cell of linkDifferences(now, before)) {
			links = now
			rows.add(Number(cell.split(",")[0]))
		}
	}

	// Merges: the rows of each one that differs from the source's (its anchor's spans, its covered cells).
	if (table === null || model.merges !== table.merges) {
		const quads = (merges: Uint32Array, map: (row: number, col: number) => [number, number] | null): Map<string, RowSpan> => {
			const out = new Map<string, RowSpan>()

			for (let k = 0; k + 3 < merges.length; k += 4) {
				const start = map(merges[k] ?? 0, merges[k + 1] ?? 0)
				const end = map(merges[k + 2] ?? 0, merges[k + 3] ?? 0)

				if (start === null || end === null) continue

				out.set(`${start[0]},${start[1]},${end[0]},${end[1]}`, { first: start[0], last: end[0] })
			}

			return out
		}
		const now = quads(model.merges, (row, col) => [row, col])
		const before =
			table === null
				? new Map<string, RowSpan>()
				: quads(table.merges, (row, col) => {
						const r = rowAxis.target(row)
						const c = colAxis.target(col)

						return r < 0 || c < 0 ? null : [r, c]
					})

		for (const [key, span] of now) if (!before.has(key)) spans.push(span)
		for (const [key, span] of before) if (!now.has(key)) spans.push(span)
	}

	const validations = await runSliced(
		sheetValidationsSteps(model, sheetName, table, currentSection(workbook, model, "dataValidations"), taken),
		clock
	)

	for (const span of validations?.spans ?? []) spans.push(span)

	return { notes, links, validations, rows, spans: apart(spans) }
}

// A sheet's validations as the save has them, as rectangles naming their rules.
export function currentValidations(workbook: XlsxWorkbookModel, model: XlsxSheetModel): Rect[] {
	return validationRects(currentSection(workbook, model, "dataValidations") ?? sectionText(model.sections, "dataValidations"))
}

// An office:annotation of a note (ODF 1.3 Part 3 §14.1): its author and its lines as paragraphs.
export function annotationMarkup(note: NoteState): string {
	const author = note.author === "" ? "" : `<dc:creator>${escapeText(note.author)}</dc:creator>`
	const lines = note.text.split("\n").map(line => `<text:p>${paragraphText(line)}</text:p>`)

	return `<office:annotation>${author}${lines.join("")}</office:annotation>`
}
