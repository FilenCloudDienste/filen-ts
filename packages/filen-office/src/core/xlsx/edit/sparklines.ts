import type { SheetId, SheetRange, SheetRefusal } from "../../sheet/protocol"
import type { SheetChangeSink, SheetHandled } from "../../sheet/registry"
import { X14_NS, XM_NS, parseSections } from "../../sheet/cf/rules"
import { referenceText } from "../../sheet/refs/formulaRefs"
import { SPARKLINE_EXT, groupElements, type SparklineKind } from "../../sheet/sparkline/read"
import { decodeUtf8, escapeAttribute, escapeText, XmlEditor, type XmlDocument } from "../../xml/index"
import { childByLocal, childElements } from "../read/styleRecords"
import { RefRefused } from "../refs/catalogue"
import { formatSqref, parseSqref } from "../refs/sqref"
import { refState } from "../refs/state"
import type { XlsxSheetModel } from "../model/types"
import type { XlsxDocument } from "./document"
import { elementPrefix } from "./dv"

// Sparklines written into a worksheet's extLst ([MS-XLSX] §2.6.85 x14:sparklineGroup in the extension
// {05C60535-1F16-4fd2-B633-F4F36F0B64E0}): a group inserted as Excel's Insert > Sparklines makes it (one sparkline per
// location cell, each plotting one row or column of the data range), sparklines cleared from cells, and a group's type,
// points shown and colour set. The section is written through the reference catalogue's state, so structure edits go
// on moving what this wrote, and each edit is one undo step.

// The most sparklines one insert makes (a location of this many cells).
export const MAX_SPARKLINES = 10_000

// The other extensions Excel writes before the sparklines' ([MS-XLSX] §2.3.3 worksheet extLst order): conditional
// formats and validations.
const BEFORE_SPARKLINES: ReadonlySet<string> = new Set(["{78C0D931-6437-407D-A8EE-F0AAD7539E65}", "{CCE6A557-97BC-4B89-ADB6-D9C93CAAB3DF}"])

// What a group's settings change to: the type and the points it marks; the series colour as 0xRRGGBB.
export interface SparklineGroupPatch {
	readonly kind?: SparklineKind
	readonly markers?: boolean
	readonly high?: boolean
	readonly low?: boolean
	readonly first?: boolean
	readonly last?: boolean
	readonly negative?: boolean
	readonly color?: number
}

function refused(reason: SheetRefusal["reason"], detail: string): { readonly refused: SheetRefusal } {
	return { refused: { reason, detail } }
}

function cellIn(ranges: readonly SheetRange[], row: number, col: number): boolean {
	return ranges.some(range => row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol)
}

// The markup an editor over parseSections holds, without the wrapper.
export function wrappedText(editor: XmlEditor): string {
	const text = decodeUtf8(editor.serialize())

	return text.slice(text.indexOf("<sections>") + "<sections>".length, text.lastIndexOf("</sections>"))
}

function prefixOf(document: XmlDocument, node: number): string {
	const prefix = document.prefix(node)

	return prefix === "" ? "" : `${prefix}:`
}

// The location cell of a sparkline element, null when it does not read.
function locationOf(document: XmlDocument, line: number): { row: number; col: number } | null {
	const sqref = childByLocal(document, line, "sqref")
	const range = sqref < 0 ? undefined : parseSqref(document.textContent(sqref))?.[0]

	return range === undefined ? null : { row: range.startRow, col: range.startCol }
}

function sparklinesOf(document: XmlDocument, group: number): number[] {
	const list = childByLocal(document, group, "sparklines")

	return list < 0 ? [] : [...childElements(document, list)].filter(node => document.localName(node) === "sparkline")
}

function cellRange(row: number, col: number): SheetRange {
	return { startRow: row, startCol: col, endRow: row, endCol: col }
}

interface ExtEdit {
	// The extLst markup after the edit ("" for none).
	readonly markup: string
	// The location cells whose sparklines changed.
	readonly touched: readonly SheetRange[]
}

// The extLst without the sparklines located in `cuts` (groups, the extension and the list left empty go too), with
// `added` (an x14:sparklineGroup binding its own prefixes) in the sparklines' extension.
function editExtension(markup: string, cuts: readonly SheetRange[], added: string | null, tag: string): ExtEdit | null {
	const touched: SheetRange[] = []
	const fresh = (groups: string): string =>
		`<${tag}ext uri="{05C60535-1F16-4fd2-B633-F4F36F0B64E0}" xmlns:x14="${X14_NS}"><x14:sparklineGroups xmlns:xm="${XM_NS}">${groups}</x14:sparklineGroups></${tag}ext>`

	if (markup.trim() === "")
		return added === null ? { markup, touched } : { markup: `<${tag}extLst>${fresh(added)}</${tag}extLst>`, touched }

	const document = parseSections(markup)

	if (document === null) return null

	const editor = new XmlEditor(document)
	const lists = [...childElements(document, document.documentElement())].filter(node => document.localName(node) === "extLst")
	const list = lists[0]

	if (list === undefined) {
		if (added === null) return { markup, touched }

		editor.append(document.documentElement(), `<${tag}extLst>${fresh(added)}</${tag}extLst>`)

		return { markup: wrappedText(editor), touched }
	}

	let placed = added === null
	let extensions = 0
	// An extension already holding sparkline groups takes the new group.
	const home = lists.some(extList =>
		[...childElements(document, extList)].some(
			ext =>
				document.localName(ext) === "ext" &&
				(document.attribute(ext, "uri") ?? "").toUpperCase() === SPARKLINE_EXT &&
				childByLocal(document, ext, "sparklineGroups") >= 0
		)
	)

	// Removals, each written once at the outermost element that goes (an edit never removes inside a removed element).
	const removed: { readonly group: number; readonly lines: number[] | null }[] = []
	const gone: number[] = []

	for (const extList of lists) {
		for (const ext of childElements(document, extList)) {
			if (document.localName(ext) !== "ext") continue

			const uri = (document.attribute(ext, "uri") ?? "").toUpperCase()

			if (uri !== SPARKLINE_EXT) {
				// The sparklines go before the first extension Excel writes after them.
				if (!placed && !home && extList === list && !BEFORE_SPARKLINES.has(uri)) {
					editor.insertBefore(ext, fresh(added ?? ""))
					placed = true
					extensions++
				}

				extensions++

				continue
			}

			const container = childByLocal(document, ext, "sparklineGroups")
			const cut: { group: number; lines: number[] | null }[] = []
			let groups = 0

			for (const group of container < 0 ? [] : childElements(document, container)) {
				if (document.localName(group) !== "sparklineGroup") {
					groups++

					continue
				}

				const lines = sparklinesOf(document, group)
				const leaving: number[] = []

				for (const line of lines) {
					const at = locationOf(document, line)

					if (at !== null && cellIn(cuts, at.row, at.col)) {
						leaving.push(line)
						touched.push(cellRange(at.row, at.col))
					}
				}

				const empty = lines.length > 0 && leaving.length === lines.length

				if (leaving.length > 0) cut.push({ group, lines: empty ? null : leaving })
				if (!empty) groups++
			}

			if (!placed && container >= 0) {
				editor.append(container, added ?? "")
				placed = true
				groups++
			}

			if (groups === 0) gone.push(ext)
			else {
				extensions++
				removed.push(...cut)
			}
		}
	}

	if (!placed) {
		editor.append(list, fresh(added ?? ""))
		extensions++
	}

	if (extensions === 0) {
		for (const extList of lists) editor.remove(extList)

		return { markup: wrappedText(editor), touched }
	}

	for (const ext of gone) editor.remove(ext)

	for (const { group, lines } of removed) {
		if (lines === null) editor.remove(group)
		else for (const line of lines) editor.remove(line)
	}

	return { markup: wrappedText(editor), touched }
}

// A sheet ready for a sparkline edit, and its extLst as it stands.
async function target(
	document: XlsxDocument,
	sheet: SheetId
): Promise<{ model: XlsxSheetModel; before: readonly string[]; tag: string } | { refused: SheetRefusal }> {
	const entry = document.entry(sheet)

	if (entry === undefined || entry.kind !== "worksheet") return refused("unsupported", "sheet")
	// An OpenDocument spreadsheet keeps no sparklines.
	if (document.workbook.format === "ods") return refused("unsupported", "sparklines")

	const model = await document.ready(sheet)

	// Excel edits no sparklines on a protected sheet.
	if (model.protection !== null) return refused("protectedSheet", "sparklines")

	const prefix = await elementPrefix(document.workbook, model)

	try {
		return { model, before: refState(document.workbook).sectionMarkup(model, "extLst"), tag: prefix === "" ? "" : `${prefix}:` }
	} catch (error) {
		if (error instanceof RefRefused) return { refused: error.refusal }

		throw error
	}
}

// The extLst written as one step; the location cells' tiles drawn again.
function write(
	document: XlsxDocument,
	sheet: SheetId,
	model: XlsxSheetModel,
	before: readonly string[],
	edit: ExtEdit,
	changes: SheetChangeSink
): SheetHandled {
	if (edit.markup === before.join("")) return null

	const state = refState(document.workbook)
	const after = edit.markup.trim() === "" ? [] : [edit.markup]
	const apply = (occurrences: readonly string[], sink: SheetChangeSink): void => {
		state.setSection(model, "extLst", occurrences)

		for (const range of edit.touched) sink.look(sheet, range)

		sink.layout(sheet)
	}

	apply(after, changes)

	return {
		bytes: 2 * (edit.markup.length + before.join("").length),
		undo: sink => apply(before, sink),
		redo: sink => apply(after, sink)
	}
}

// Excel's new group: its default colours (the theme's accent 1 shades, accent 2 for negative points) and gaps for empty cells.
function groupMarkup(kind: SparklineKind, lines: readonly { readonly data: string; readonly row: number; readonly col: number }[]): string {
	const accent = (name: string, tint?: string): string => `<x14:${name} theme="4"${tint === undefined ? "" : ` tint="${tint}"`}/>`
	const sparklines = lines
		.map(
			line =>
				`<x14:sparkline><xm:f>${escapeText(line.data)}</xm:f><xm:sqref>${formatSqref([cellRange(line.row, line.col)])}</xm:sqref></x14:sparkline>`
		)
		.join("")

	return (
		`<x14:sparklineGroup xmlns:x14="${X14_NS}" xmlns:xm="${XM_NS}"${kind === "line" ? "" : ` type="${kind}"`} displayEmptyCellsAs="gap">` +
		accent("colorSeries", "-0.499984740745262") +
		'<x14:colorNegative theme="5"/><x14:colorAxis rgb="FF000000"/>' +
		accent("colorMarkers", "-0.499984740745262") +
		accent("colorFirst", "0.39997558519241921") +
		accent("colorLast", "0.39997558519241921") +
		accent("colorHigh") +
		accent("colorLow") +
		`<x14:sparklines>${sparklines}</x14:sparklines></x14:sparklineGroup>`
	)
}

// Sparklines at the cells of `location` (one row or column), each plotting one row or column of `data` on `dataSheet`:
// by rows when the data has as many rows as the location has cells (for a column of locations, when both fit), else by
// columns; a single location plots a data range one row or column deep. Sparklines already at those cells are replaced.
export async function insertSparklines(
	document: XlsxDocument,
	sheet: SheetId,
	kind: SparklineKind,
	dataSheet: SheetId,
	data: SheetRange,
	location: SheetRange,
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const source = document.entry(dataSheet)

	if (source === undefined || source.kind !== "worksheet") return refused("unsupported", "sparklineDataSheet")

	const locationRows = location.endRow - location.startRow + 1
	const locationCols = location.endCol - location.startCol + 1
	const dataRows = data.endRow - data.startRow + 1
	const dataCols = data.endCol - data.startCol + 1

	if (locationRows < 1 || locationCols < 1 || dataRows < 1 || dataCols < 1) return refused("unsupported", "sparklineData")
	if (locationRows > 1 && locationCols > 1) return refused("unsupported", "sparklineLocation")

	const count = locationRows * locationCols

	if (count > MAX_SPARKLINES) return refused("tooLarge", "sparklines")

	let byRows: boolean

	if (count === 1) {
		if (dataRows > 1 && dataCols > 1) return refused("unsupported", "sparklineData")

		byRows = dataRows === 1
	} else if (locationCols === 1) {
		if (dataRows === count) byRows = true
		else if (dataCols === count) byRows = false
		else return refused("unsupported", "sparklineData")
	} else if (dataCols === count) byRows = false
	else if (dataRows === count) byRows = true
	else return refused("unsupported", "sparklineData")

	const found = await target(document, sheet)

	if ("refused" in found) return found

	const lines = Array.from({ length: count }, (_, k) => {
		const area = byRows
			? {
					startRow: data.startRow + (count === 1 ? 0 : k),
					endRow: data.startRow + (count === 1 ? 0 : k),
					startCol: data.startCol,
					endCol: data.endCol
				}
			: {
					startRow: data.startRow,
					endRow: data.endRow,
					startCol: data.startCol + (count === 1 ? 0 : k),
					endCol: data.startCol + (count === 1 ? 0 : k)
				}

		return {
			data: referenceText(
				{
					kind: "cell",
					range: area.startRow !== area.endRow || area.startCol !== area.endCol,
					...area,
					startRowAbs: false,
					startColAbs: false,
					endRowAbs: false,
					endColAbs: false
				},
				source.name
			),
			row: location.startRow + (locationCols === 1 ? k : 0),
			col: location.startCol + (locationCols === 1 ? 0 : k)
		}
	})
	const edit = editExtension(found.before.join(""), [location], groupMarkup(kind, lines), found.tag)

	if (edit === null) return refused("unsupported", "sparklines")

	return write(document, sheet, found.model, found.before, { markup: edit.markup, touched: [...edit.touched, location] }, changes)
}

// The sparklines located in `ranges` removed (Excel's Clear Selected Sparklines).
export async function clearSparklines(
	document: XlsxDocument,
	sheet: SheetId,
	ranges: readonly SheetRange[],
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const found = await target(document, sheet)

	if ("refused" in found) return found

	const edit = editExtension(found.before.join(""), ranges, null, found.tag)

	if (edit === null) return refused("unsupported", "sparklines")
	if (edit.touched.length === 0) return null

	return write(document, sheet, found.model, found.before, edit, changes)
}

const POINTS = ["markers", "high", "low", "first", "last", "negative"] as const

// The settings of every group with a sparkline located in `ranges` changed as `patch` says.
export async function setSparklineGroups(
	document: XlsxDocument,
	sheet: SheetId,
	ranges: readonly SheetRange[],
	patch: SparklineGroupPatch,
	changes: SheetChangeSink
): Promise<SheetHandled> {
	if (patch.color !== undefined && (!Number.isInteger(patch.color) || patch.color < 0 || patch.color > 0xffffff))
		return refused("unsupported", "color")

	const found = await target(document, sheet)

	if ("refused" in found) return found

	const markup = found.before.join("")
	const xml = markup === "" ? null : parseSections(markup)

	if (xml === null) return null

	const editor = new XmlEditor(xml)
	const touched: SheetRange[] = []

	for (const group of groupElements(xml)) {
		const lines = sparklinesOf(xml, group)
		const cells = lines.map(line => locationOf(xml, line)).filter(at => at !== null)

		if (!cells.some(at => cellIn(ranges, at.row, at.col))) continue

		for (const at of cells) touched.push(cellRange(at.row, at.col))

		if (patch.kind !== undefined) {
			if (patch.kind === "line") editor.removeAttribute(group, "type")
			else editor.setAttribute(group, "type", patch.kind)
		}

		for (const point of POINTS) {
			const value = patch[point]

			if (value === undefined) continue
			if (value) editor.setAttribute(group, point, "1")
			else editor.removeAttribute(group, point)
		}

		if (patch.color !== undefined) {
			const p = prefixOf(xml, group)
			const color = `<${p}colorSeries rgb="${escapeAttribute(`FF${patch.color.toString(16).padStart(6, "0").toUpperCase()}`)}"/>`
			const series = childByLocal(xml, group, "colorSeries")

			if (series >= 0) editor.replace(series, color)
			else {
				const first = xml.firstChildElement(group)

				if (first >= 0) editor.insertBefore(first, color)
				else editor.append(group, color)
			}
		}
	}

	if (touched.length === 0) return null

	return write(document, sheet, found.model, found.before, { markup: wrappedText(editor), touched }, changes)
}
