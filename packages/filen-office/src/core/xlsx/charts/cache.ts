import { D, drawingReader, type DrawingReader } from "../../drawingml/reader"
import { dimensionRank } from "../../drawingml/chart/chartex"
import { MAX_POINTS } from "../../drawingml/chart/data"
import { NodeKind, XmlEditor, decodeUtf8, escapeAttribute, escapeText, parseXml, type XmlDocument } from "../../xml/index"
import { encodeXstring } from "../edit/document"
import { decodeXstring } from "../model/strings"
import { boundedRange, chartAreas, type ChartArea, type ChartNameLookup } from "./refs"

// The values a chart caches beside each data reference (c:numCache, c:strCache, c:multiLvlStrCache; ECMA-376 Part 1
// §21.2.2.120, §21.2.2.199, §21.2.2.116), read again from the cells the reference names, as Excel writes them on
// save: numbers with the first cell's number format (a point whose format differs carries its own), text as the
// cells show it, points only for cells that hold something. A cache whose reference reads nothing here (another
// workbook, a function, a name for something else) stays as the file has it, and so does one already equal to the
// cells: a chart whose caches all match keeps its bytes. Equal means as Excel reads them: numbers by value (Excel
// writes 17 significant digits), text with its ST_Xstring escapes decoded. A pivot chart's caches are the pivot
// table's, never its cells' (its references name the table's area, labels and totals included): kept as they are.

export type ChartCellKind = "number" | "text" | "boolean" | "error" | "empty"

export interface ChartCell {
	readonly kind: ChartCellKind
	// The number a "number" cell holds (dates are serials).
	readonly number: number
	// The cell's text as shown (its number format applied).
	readonly text: string
	// Its number format code.
	readonly format: string
}

export interface ChartSheetCells {
	// The last row and column holding a cell, -1 for none: where a whole column or row reference stops.
	readonly lastRow: number
	readonly lastCol: number
	cell(row: number, col: number): ChartCell
	// Whether the cell's row or column is hidden (hiddenRow or hiddenCol).
	hidden(row: number, col: number): boolean
	hiddenRow(row: number): boolean
	hiddenCol(col: number): boolean
}

export interface ChartCells {
	// A sheet by the name a formula uses (any case), null when the workbook has none by it or it cannot be read.
	sheet(name: string): ChartSheetCells | null
	readonly names: ChartNameLookup
}

const REF_ELEMENTS: ReadonlySet<string> = new Set(["numRef", "strRef", "multiLvlStrRef"])
const CACHE_ELEMENTS: readonly string[] = ["numCache", "strCache", "multiLvlStrCache"]
// The cells data labels show ([MS-ODRAWXML], the c15 elements), each with the element that caches them: a series' label
// range, a cell per point, and the cell of one field in a label's text.
const LABEL_CACHES = { datalabelsRange: "dlblRangeCache", dlblFTEntry: "dlblFieldTableCache" } as const
const LABEL_REF_ELEMENTS: ReadonlySet<string> = new Set(Object.keys(LABEL_CACHES))
// An Office 2016 chart's ([MS-ODRAWXML] §2.24.3): its data dimensions, and text read from a cell (a series name, a
// title).
const CHARTEX_REF_ELEMENTS: ReadonlySet<string> = new Set(["numDim", "strDim", "txData"])

function refElements(group: number): ReadonlySet<string> | undefined {
	return group === D.C ? REF_ELEMENTS : group === D.C15 ? LABEL_REF_ELEMENTS : group === D.Cx ? CHARTEX_REF_ELEMENTS : undefined
}

// The data references of a chart part: each numRef, strRef and multiLvlStrRef with its formula, and each
// c15:datalabelsRange and c15:dlblFTEntry with its c15:f; in a chartex part, each cx:numDim, cx:strDim and cx:txData
// with its cx:f.
export interface ChartReference {
	readonly node: number
	readonly kind: "numRef" | "strRef" | "multiLvlStrRef" | keyof typeof LABEL_CACHES | "numDim" | "strDim" | "txData"
	readonly formula: string
}

export function chartReferences(reader: DrawingReader): ChartReference[] {
	const document = reader.document
	const out: ChartReference[] = []

	for (let node = 0; node < document.count; node++) {
		if (document.kind(node) !== NodeKind.Element) continue

		const group = reader.group(node)
		const local = reader.local(node)

		if (refElements(group)?.has(local) !== true) continue

		const formula = reader.child(node, group, "f")

		if (formula >= 0) out.push({ node, kind: local as ChartReference["kind"], formula: reader.text(formula).trim() })
	}

	return out
}

// The sheets the chart's references read (as their formulas name them, upper case); none for a pivot chart, whose
// caches are never read again from cells.
export function chartSheetNames(document: XmlDocument, names: ChartNameLookup): Set<string> {
	const sheets = new Set<string>()
	const reader = drawingReader(document)

	if (isPivotChart(reader)) return sheets

	for (const reference of chartReferences(reader))
		for (const area of chartAreas(reference.formula, names) ?? []) sheets.add(area.sheet.toUpperCase())

	return sheets
}

interface Point {
	readonly idx: number
	readonly value: string
	// A number point's own format code, when it differs from the cache's.
	readonly format: string | undefined
}

interface Cache {
	readonly format: string | undefined
	readonly count: number
	readonly points: readonly Point[]
}

interface Levels {
	readonly count: number
	readonly levels: readonly (readonly Point[])[]
}

// The cells of the areas in order (each area row by row), or null when a sheet is missing or there are too many.
// `visibleOnly`: cells in hidden rows and columns are left out (a chart that plots visible cells only).
function cellsOf(areas: readonly ChartArea[], cells: ChartCells, visibleOnly: boolean): ChartCell[] | null {
	const out: ChartCell[] = []

	for (const area of areas) {
		const sheet = cells.sheet(area.sheet)

		if (sheet === null) return null

		const range = boundedRange(area.range, sheet.lastRow, sheet.lastCol)

		if ((range.endRow - range.startRow + 1) * (range.endCol - range.startCol + 1) + out.length > MAX_POINTS) return null

		for (let row = range.startRow; row <= range.endRow; row++)
			for (let col = range.startCol; col <= range.endCol; col++)
				if (!visibleOnly || !sheet.hidden(row, col)) out.push(sheet.cell(row, col))
	}

	return out
}

// xsd:double as JavaScript writes it (shortest round trip).
function numberText(value: number): string {
	return String(value)
}

// `fileFormat`: the cache's format code as the file has it, kept when no cell holds a number.
function numberCache(cells: readonly ChartCell[], fileFormat: string | undefined): Cache {
	const first = cells.find(cell => cell.kind === "number")
	const format = first?.format ?? fileFormat ?? "General"
	const points: Point[] = []

	cells.forEach((cell, idx) => {
		if (cell.kind === "number" && Number.isFinite(cell.number))
			points.push({ idx, value: numberText(cell.number), format: cell.format === format ? undefined : cell.format })
	})

	return { format, count: cells.length, points }
}

function stringCache(cells: readonly ChartCell[]): Cache {
	const points: Point[] = []

	cells.forEach((cell, idx) => {
		if (cell.kind !== "empty" && cell.text !== "") points.push({ idx, value: cell.text, format: undefined })
	})

	return { format: undefined, count: cells.length, points }
}

function readCache(reader: DrawingReader, cache: number): Cache | null {
	if (cache < 0) return null

	const formatNode = reader.child(cache, D.C, "formatCode")
	const points = reader.children(cache, D.C, "pt").map(pt => ({
		idx: reader.number(pt, "idx", -1),
		value: decodeXstring(reader.text(reader.child(pt, D.C, "v"))),
		format: reader.attr(pt, "formatCode")
	}))

	return {
		format: formatNode < 0 ? undefined : reader.text(formatNode),
		count: reader.number(reader.child(cache, D.C, "ptCount"), "val", -1),
		points
	}
}

// `numeric`: values compare as the numbers they write (xsd:double), so 0.10000000000000001 is 0.1.
function sameValue(a: string, b: string, numeric: boolean): boolean {
	if (a === b) return true
	if (!numeric) return false

	const x = Number(a)

	return !Number.isNaN(x) && a.trim() !== "" && b.trim() !== "" && x === Number(b)
}

function samePoints(a: readonly Point[], b: readonly Point[], numeric: boolean): boolean {
	if (a.length !== b.length) return false

	for (let index = 0; index < a.length; index++) {
		const x = a[index]
		const y = b[index]

		if (x === undefined || y === undefined || x.idx !== y.idx || x.format !== y.format || !sameValue(x.value, y.value, numeric))
			return false
	}

	return true
}

// The value a formula's reference caches for its last cell; undefined for an empty cell or no cache.
export function lastCachedValue(document: XmlDocument, formula: string): string | undefined {
	const reader = drawingReader(document)

	for (const reference of chartReferences(reader)) {
		if (reference.formula !== formula || !REF_ELEMENTS.has(reference.kind)) continue

		for (const local of CACHE_ELEMENTS) {
			const cache = readCache(reader, reader.child(reference.node, D.C, local))

			if (cache !== null) return cache.points.find(point => point.idx === cache.count - 1)?.value
		}
	}

	return undefined
}

function sameCache(a: Cache | null, b: Cache, numeric: boolean): boolean {
	return (
		a !== null && a.count === b.count && (a.format ?? undefined) === (b.format ?? undefined) && samePoints(a.points, b.points, numeric)
	)
}

function pointsMarkup(prefix: string, points: readonly Point[]): string {
	let out = ""

	for (const point of points) {
		const format = point.format === undefined ? "" : ` formatCode="${escapeAttribute(point.format)}"`

		out += `<${prefix}pt idx="${point.idx}"${format}><${prefix}v>${escapeText(encodeXstring(point.value))}</${prefix}v></${prefix}pt>`
	}

	return out
}

function cacheMarkup(prefix: string, element: string, cache: Cache, extension: string): string {
	const format = cache.format === undefined ? "" : `<${prefix}formatCode>${escapeText(cache.format)}</${prefix}formatCode>`

	return `<${prefix}${element}>${format}<${prefix}ptCount val="${cache.count}"/>${pointsMarkup(prefix, cache.points)}${extension}</${prefix}${element}>`
}

// The levels of multi-level categories (§21.2.2.116): the range's columns when its rows are the points (the column
// nearest the data first), else its rows (the lowest first); a level has a point for each cell that holds text. With
// `visibleOnly`, hidden rows (or columns) drop their point and a hidden column (or row) its level, as Excel shows them.
// `byRowsGiven`, when the reference states it, says whether the rows are the points; otherwise the shape tells.
function levelsOf(
	areas: readonly ChartArea[],
	cells: ChartCells,
	count: number | undefined,
	visibleOnly: boolean,
	byRowsGiven?: boolean
): Levels | null {
	const area = areas[0]

	if (areas.length !== 1 || area === undefined) return null

	const sheet = cells.sheet(area.sheet)

	if (sheet === null) return null

	const range = boundedRange(area.range, sheet.lastRow, sheet.lastCol)
	const rows = range.endRow - range.startRow + 1
	const cols = range.endCol - range.startCol + 1
	const byRows = byRowsGiven ?? (count === undefined ? rows >= cols : rows === count || cols !== count)

	if (rows * cols > MAX_POINTS) return null

	// The points shown: every row (or column) of the range, less the hidden ones when only visible cells are plotted.
	const shown: number[] = []

	for (let idx = 0; idx < (byRows ? rows : cols); idx++) {
		const hidden = byRows ? sheet.hiddenRow(range.startRow + idx) : sheet.hiddenCol(range.startCol + idx)

		if (!visibleOnly || !hidden) shown.push(idx)
	}

	const pointCount = shown.length
	const levelCount = byRows ? cols : rows
	const levels: Point[][] = []

	for (let level = levelCount - 1; level >= 0; level--) {
		if (visibleOnly && (byRows ? sheet.hiddenCol(range.startCol + level) : sheet.hiddenRow(range.startRow + level))) continue

		const points: Point[] = []

		shown.forEach((at, idx) => {
			const cell = byRows
				? sheet.cell(range.startRow + at, range.startCol + level)
				: sheet.cell(range.startRow + level, range.startCol + at)

			if (cell.kind !== "empty" && cell.text !== "") points.push({ idx, value: cell.text, format: undefined })
		})

		levels.push(points)
	}

	return { count: pointCount, levels }
}

function readLevels(reader: DrawingReader, cache: number): Levels | null {
	if (cache < 0) return null

	return {
		count: reader.number(reader.child(cache, D.C, "ptCount"), "val", -1),
		levels: reader.children(cache, D.C, "lvl").map(level =>
			reader.children(level, D.C, "pt").map(pt => ({
				idx: reader.number(pt, "idx", -1),
				value: decodeXstring(reader.text(reader.child(pt, D.C, "v"))),
				format: undefined
			}))
		)
	}
}

function sameLevels(a: Levels | null, b: Levels): boolean {
	if (a === null || a.count !== b.count || a.levels.length !== b.levels.length) return false

	return a.levels.every((level, index) => samePoints(level, b.levels[index] ?? [], false))
}

// The series' value count: what multi-level categories are laid out against (the val or yVal beside them). Every
// cell counts, hidden or not: the orientation is the ranges', and a hidden row must not turn it.
function seriesCount(reader: DrawingReader, reference: number, cells: ChartCells): number | undefined {
	const category = reader.document.parent(reference)
	const series = category < 0 ? -1 : reader.document.parent(category)

	if (series < 0) return undefined

	const values = reader.child(series, D.C, "val") >= 0 ? reader.child(series, D.C, "val") : reader.child(series, D.C, "yVal")
	const numRef = reader.child(values, D.C, "numRef")
	const formula = reader.child(numRef, D.C, "f")

	if (formula < 0) return undefined

	const areas = chartAreas(reader.text(formula).trim(), cells.names)
	const values$ = areas === null ? null : cellsOf(areas, cells, false)

	return values$ === null ? undefined : values$.length
}

// The extension a cache element carries (kept as written).
function extensionOf(reader: DrawingReader, cache: number): string {
	const extension = cache < 0 ? -1 : reader.child(cache, D.C, "extLst")

	return extension < 0 ? "" : decodeUtf8(reader.document.raw(extension))
}

// A pivot chart (c:pivotSource, §21.2.2.143): its data is the pivot table's.
export function isPivotChart(reader: DrawingReader): boolean {
	return reader.child(reader.document.documentElement(), D.C, "pivotSource") >= 0
}

export interface ChartRefresh {
	readonly bytes: Uint8Array
	readonly changed: boolean
}

export interface ChartRefreshOptions {
	// Leave out cells in hidden rows and columns when the chart plots visible cells only (c:plotVisOnly): what it shows,
	// not what a save writes.
	readonly shown?: boolean
	// Only the references of a classic chart that have no cache yet (an edit just wrote them): the others keep theirs.
	readonly missing?: boolean
}

// `bytes` with every cache equal to the cells; the same bytes (changed false) when they all already are, or the part
// does not read. `parsed`: the bytes already parsed (they are then not parsed again, nor changed).
export function refreshChartCaches(
	bytes: Uint8Array,
	cells: ChartCells,
	options: ChartRefreshOptions = {},
	parsed?: XmlDocument
): ChartRefresh {
	let document: XmlDocument

	try {
		document = parsed ?? parseXml(bytes)
	} catch {
		return { bytes, changed: false }
	}

	const reader = drawingReader(document)

	if (isPivotChart(reader)) return { bytes, changed: false }

	const editor = new XmlEditor(document)

	if (reader.is(document.documentElement(), D.Cx, "chartSpace"))
		return refreshChartex(reader, editor, cells) ? { bytes: editor.serialize(), changed: true } : { bytes, changed: false }
	const chart = reader.child(document.documentElement(), D.C, "chart")
	const plotVisOnly = reader.child(chart, D.C, "plotVisOnly")
	const visibleOnly = options.shown === true && plotVisOnly >= 0 && reader.bool(plotVisOnly, "val", true)
	const lost = visibleOnly ? strayLabelTexts(reader, cells) : NO_NODES
	let changed = lost.size > 0

	for (const tx of lost) editor.remove(tx)

	for (const reference of chartReferences(reader)) {
		if (lost.has(document.parent(reference.node))) continue

		if (reference.kind === "datalabelsRange" || reference.kind === "dlblFTEntry") {
			if (options.missing === true && reader.child(reference.node, D.C15, LABEL_CACHES[reference.kind]) >= 0) continue

			changed = refreshLabelCache(reader, editor, cells, reference.node, reference.kind, reference.formula, visibleOnly) || changed

			continue
		}

		if (reference.kind !== "numRef" && reference.kind !== "strRef" && reference.kind !== "multiLvlStrRef") continue
		if (options.missing === true && CACHE_ELEMENTS.some(local => reader.child(reference.node, D.C, local) >= 0)) continue

		const areas = chartAreas(reference.formula, cells.names)

		if (areas === null) continue

		const prefix = document.prefix(reference.node) === "" ? "" : `${document.prefix(reference.node)}:`
		const formula = reader.child(reference.node, D.C, "f")

		if (reference.kind === "multiLvlStrRef") {
			const cache = reader.child(reference.node, D.C, "multiLvlStrCache")
			const levels = levelsOf(areas, cells, seriesCount(reader, reference.node, cells), visibleOnly)

			if (levels === null || sameLevels(readLevels(reader, cache), levels)) continue

			const markup = `<${prefix}multiLvlStrCache><${prefix}ptCount val="${levels.count}"/>${levels.levels
				.map(level => `<${prefix}lvl>${pointsMarkup(prefix, level)}</${prefix}lvl>`)
				.join("")}${extensionOf(reader, cache)}</${prefix}multiLvlStrCache>`

			if (cache >= 0) editor.replace(cache, markup)
			else editor.insertAfter(formula, markup)

			changed = true

			continue
		}

		const labelCell = reference.kind === "strRef" && isLabelText(reader, document.parent(reference.node))
		const values = cellsOf(areas, cells, visibleOnly && !labelCell)

		if (values === null) continue

		const isCategory = reader.is(document.parent(reference.node), D.C, "cat") || reader.is(document.parent(reference.node), D.C, "xVal")
		const hasText = values.some(cell => cell.kind === "text")

		if (reference.kind === "numRef" && isCategory && hasText) {
			// Categories that now hold text: Excel reads them as text (a strRef), as it does when the chart is made.
			const cache = stringCache(values)

			editor.replace(
				reference.node,
				`<${prefix}strRef>${decodeUtf8(document.raw(formula))}${cacheMarkup(prefix, "strCache", cache, "")}${extensionOf(reader, reference.node)}</${prefix}strRef>`
			)
			changed = true

			continue
		}

		const element = reference.kind === "numRef" ? "numCache" : "strCache"
		const cacheNode = reader.child(reference.node, D.C, element)
		const read = readCache(reader, cacheNode)
		const cache = reference.kind === "numRef" ? numberCache(values, read?.format) : stringCache(values)

		if (sameCache(read, cache, reference.kind === "numRef")) continue

		const markup = cacheMarkup(prefix, element, cache, extensionOf(reader, cacheNode))

		if (cacheNode >= 0) editor.replace(cacheNode, markup)
		else editor.insertAfter(formula, markup)

		changed = true
	}

	return changed ? { bytes: editor.serialize(), changed } : { bytes, changed }
}

const NO_NODES: ReadonlySet<number> = new Set()

// The typed texts (c:tx) of the labels of series that now show another number of points than the file holds, because
// other rows or columns are hidden: a label names its point by its place among the shown ones, so it would stand on
// another point. A text made of fields reads its own point's cell and stays.
function strayLabelTexts(reader: DrawingReader, cells: ChartCells): ReadonlySet<number> {
	const document = reader.document
	const counts = new Map<number, boolean>()
	const out = new Set<number>()
	const moved = (series: number): boolean => {
		const values = ["val", "yVal"].map(name => reader.child(series, D.C, name)).find(node => node >= 0) ?? -1
		const numRef = reader.child(values, D.C, "numRef")
		const formula = reader.child(numRef, D.C, "f")
		const held = readCache(reader, reader.child(numRef, D.C, "numCache"))
		const areas = formula < 0 || held === null ? null : chartAreas(reader.text(formula).trim(), cells.names)
		const shown = areas === null ? null : cellsOf(areas, cells, true)

		return held !== null && shown !== null && shown.length !== held.count
	}

	for (let node = 0; node < document.count; node++) {
		if (document.kind(node) !== NodeKind.Element || !isLabelText(reader, node) || holdsField(reader, node)) continue

		// c:tx in c:dLbl in c:dLbls in c:ser.
		const series = document.parent(document.parent(document.parent(node)))

		if (!reader.is(series, D.C, "ser")) continue

		const known = counts.get(series) ?? moved(series)

		counts.set(series, known)

		if (known) out.add(node)
	}

	return out
}

function holdsField(reader: DrawingReader, tx: number): boolean {
	const document = reader.document
	const end = document.end(tx)

	for (let node = tx + 1; node < document.count && document.start(node) < end; node++)
		if (document.kind(node) === NodeKind.Element && reader.is(node, D.A, "fld")) return true

	return false
}

// Whether `tx` is the c:tx of a data label: its cell shows wherever it is.
function isLabelText(reader: DrawingReader, tx: number): boolean {
	return reader.is(tx, D.C, "tx") && reader.is(reader.document.parent(tx), D.C, "dLbl")
}

// The prefix of the chart element nearest around `node`, with its colon.
function chartPrefix(reader: DrawingReader, node: number): string {
	const document = reader.document
	let at = node

	while (at >= 0 && reader.group(at) !== D.C) at = document.parent(at)

	return at < 0 || document.prefix(at) === "" ? "" : `${document.prefix(at)}:`
}

// The cached cells of a c15:datalabelsRange or c15:dlblFTEntry, text as a strCache's. A range drops its hidden cells as
// the values it labels do; the cell of a field shows wherever it is.
function refreshLabelCache(
	reader: DrawingReader,
	editor: XmlEditor,
	cells: ChartCells,
	node: number,
	kind: keyof typeof LABEL_CACHES,
	formula: string,
	visibleOnly: boolean
): boolean {
	const document = reader.document
	const areas = chartAreas(formula, cells.names)
	const values = areas === null ? null : cellsOf(areas, cells, visibleOnly && kind === "datalabelsRange")

	if (values === null) return false

	const element = LABEL_CACHES[kind]
	const cacheNode = reader.child(node, D.C15, element)
	const cache = stringCache(values)

	if (sameCache(readCache(reader, cacheNode), cache, false)) return false

	const own = document.prefix(node) === "" ? "" : `${document.prefix(node)}:`
	const chart = chartPrefix(reader, node)
	const markup = `<${own}${element}><${chart}ptCount val="${cache.count}"/>${pointsMarkup(chart, cache.points)}${extensionOf(reader, cacheNode)}</${own}${element}>`

	if (cacheNode >= 0) editor.replace(cacheNode, markup)
	else editor.insertAfter(reader.child(node, D.C15, "f"), markup)

	return true
}

// Office 2016 charts (cx:chartSpace, [MS-ODRAWXML] §2.24.3): each cx:numDim and cx:strDim of cx:chartData caches its
// cells in cx:lvl elements and each cx:txData its text in cx:v, as Excel writes them: a number level with the first
// number's format code and a point for each cell holding a number; text with one level per column (or row) of the
// range, the one nearest the values first (as multi-level categories, levelsOf), a point for each cell holding text;
// a level's name is kept. These charts plot every cell, hidden or not. Number categories that now hold text become
// text ones, as in a classic chart. Caches already equal to the cells are left as they are.
function refreshChartex(reader: DrawingReader, editor: XmlEditor, cells: ChartCells): boolean {
	const document = reader.document
	let changed = false

	for (const reference of chartReferences(reader)) {
		if (reference.kind !== "numDim" && reference.kind !== "strDim" && reference.kind !== "txData") continue

		const areas = chartAreas(reference.formula, cells.names)

		if (areas === null) continue

		const node = reference.node
		const prefix = document.prefix(node) === "" ? "" : `${document.prefix(node)}:`
		const formula = reader.child(node, D.Cx, "f")

		if (reference.kind === "txData") {
			const values = cellsOf(areas, cells, false)

			if (values === null) continue

			const text = values
				.filter(cell => cell.kind !== "empty" && cell.text !== "")
				.map(cell => cell.text)
				.join(" ")
			const cached = reader.child(node, D.Cx, "v")

			if (cached >= 0 && decodeXstring(reader.text(cached)) === text) continue

			const markup = `<${prefix}v>${escapeText(encodeXstring(text))}</${prefix}v>`

			if (cached >= 0) editor.replace(cached, markup)
			else editor.insertAfter(formula, markup)

			changed = true

			continue
		}

		const existing = reader.children(node, D.Cx, "lvl")
		const format = reader.child(node, D.Cx, "nf")
		const after = format >= 0 ? format : formula
		let markup: string

		if (reference.kind === "numDim") {
			// Several number levels are not a layout these caches are read again for.
			if (existing.length > 1) continue

			const values = cellsOf(areas, cells, false)

			if (values === null) continue

			if ((reader.attr(node, "type") ?? "val") === "cat" && values.some(cell => cell.kind === "text")) {
				const cache = stringCache(values)
				const extension = reader.child(node, D.Cx, "extLst")

				editor.replace(
					node,
					`<${prefix}strDim type="cat">${decodeUtf8(document.raw(formula))}${format >= 0 ? decodeUtf8(document.raw(format)) : ""}` +
						`${chartexLevel(prefix, cache.count, cache.points, existing[0] ?? -1, reader, undefined)}` +
						`${extension >= 0 ? decodeUtf8(document.raw(extension)) : ""}</${prefix}strDim>`
				)
				changed = true

				continue
			}

			const level = existing[0] ?? -1
			const cache = numberCache(values, level < 0 ? undefined : reader.attr(level, "formatCode"))
			const points = cache.points.map(point => ({ ...point, format: undefined }))
			const read = level < 0 ? null : readChartexLevel(reader, level)

			if (
				read !== null &&
				read.count === cache.count &&
				(reader.attr(level, "formatCode") ?? "General") === cache.format &&
				samePoints(read.points, points, true)
			)
				continue

			markup = chartexLevel(prefix, cache.count, points, level, reader, cache.format)
		} else {
			// cx:f dir ([MS-ODRAWXML] ST_FormulaDirection): "row" when each row of the range is a point (the columns its
			// levels), "col" when each column is; without it the range's shape against the values tells.
			const direction = reader.attr(formula, "dir")
			const byRows = direction === "row" ? true : direction === "col" ? false : undefined
			const levels =
				levelsOf(areas, cells, byRows === undefined ? chartexValueCount(reader, node, cells) : undefined, false, byRows) ??
				singleLevel(areas, cells)

			if (levels === null) continue

			if (
				existing.length === levels.levels.length &&
				existing.every((level, index) => {
					const read = readChartexLevel(reader, level)

					return read.count === levels.count && samePoints(read.points, levels.levels[index] ?? [], false)
				})
			)
				continue

			markup = levels.levels
				.map((points, index) => chartexLevel(prefix, levels.count, points, existing[index] ?? -1, reader, undefined))
				.join("")
		}

		const first = existing[0]

		if (first === undefined) editor.insertAfter(after, markup)
		else {
			editor.replace(first, markup)

			for (const level of existing.slice(1)) editor.remove(level)
		}

		changed = true
	}

	return changed
}

// A cx:lvl: `format` for a number level (its formatCode); `previous`, the level it replaces (its name is kept).
function chartexLevel(
	prefix: string,
	count: number,
	points: readonly Point[],
	previous: number,
	reader: DrawingReader,
	format: string | undefined
): string {
	const name = previous < 0 ? undefined : reader.attr(previous, "name")
	let out = `<${prefix}lvl ptCount="${count}"${format === undefined ? "" : ` formatCode="${escapeAttribute(format)}"`}${name === undefined ? "" : ` name="${escapeAttribute(name)}"`}>`

	for (const point of points) out += `<${prefix}pt idx="${point.idx}">${escapeText(encodeXstring(point.value))}</${prefix}pt>`

	return `${out}</${prefix}lvl>`
}

function readChartexLevel(reader: DrawingReader, level: number): { count: number; points: Point[] } {
	return {
		count: reader.number(level, "ptCount", -1),
		points: reader.children(level, D.Cx, "pt").map(pt => ({
			idx: reader.number(pt, "idx", -1),
			value: decodeXstring(reader.text(pt)),
			format: undefined
		}))
	}
}

// Text of a reference levelsOf cannot lay out (a union): one level of its cells in order.
function singleLevel(areas: readonly ChartArea[], cells: ChartCells): Levels | null {
	const values = cellsOf(areas, cells, false)

	if (values === null) return null

	const cache = stringCache(values)

	return { count: cache.count, levels: [cache.points] }
}

// How many values the categories of a cx:data stand beside: its "val" dimension's cells, else its "size" one's (a
// treemap or sunburst), else the first other number dimension's.
function chartexValueCount(reader: DrawingReader, dimension: number, cells: ChartCells): number | undefined {
	const data = reader.document.parent(dimension)
	let best = -1
	let rank = 0

	for (const candidate of reader.children(data, D.Cx, "numDim")) {
		const type = reader.attr(candidate, "type") ?? "val"
		const own = dimensionRank(type, type !== "cat")

		if (own > rank && reader.child(candidate, D.Cx, "f") >= 0) {
			best = candidate
			rank = own
		}
	}

	if (best < 0) return undefined

	const areas = chartAreas(reader.text(reader.child(best, D.Cx, "f")).trim(), cells.names)
	const values = areas === null ? null : cellsOf(areas, cells, false)

	return values === null ? undefined : values.length
}
