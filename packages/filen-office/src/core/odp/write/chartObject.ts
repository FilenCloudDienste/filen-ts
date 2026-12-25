import type { DrawingTheme } from "../../drawingml/color"
import { D, drawingReader, type DrawingReader } from "../../drawingml/reader"
import { chartObject } from "../../ods/convert/chart"
import { dataStyles } from "../../ods/write/dataStyle"
import { formatValue } from "../../sheet/numfmt/index"
import { encodeUtf8, escapeAttribute, escapeText, parseXml, XmlEditor, type XmlDocument } from "../../xml/index"
import { isFormatted, type TableCell } from "../../xlsx/charts/rows"
import { MAX_CELLS, MAX_POINTS, MAX_SERIES } from "../localTable"

// A DrawingML chart part (ECMA-376 Part 1 §21.2) as the object an ODF presentation embeds (ODF 1.3 Part 3 §11): the
// chart as core/ods/convert/chart.ts writes one, reading a table of its own (§11.1 table:table in chart:chart) that
// holds what the part's caches hold (c:strCache, c:numCache, §21.2.2.199, §21.2.2.120) the way LibreOffice lays one
// out: the series' names in the first row, the categories in the first column, a column per series, x values of a
// series' own (c:xVal) in a column before its values. A presentation keeps no sheet the object could read.

export const LOCAL_TABLE = "local-table"

// The data styles (§16.29) and table-cell styles a table's formatted numbers are written with, for the object's
// office:automatic-styles; `lost`: a format no data style can say (its cells keep their value and shown text only).
export interface LocalTableStyles {
	readonly markup: string
	// By format code: the table-cell style its cells name, and the data style itself (an axis showing it names that).
	readonly cells: ReadonlyMap<string, { readonly name: string; readonly dataStyle: string }>
	readonly lost: boolean
}

// Names of the styles a chart's own table is written with, and of an axis style stating its cells' format
// (ownTableStyle tells them).
const NUMBER_STYLE = "ltN"
const CELL_STYLE = "ltC"
export const AXIS_STYLE = "ltA"

// Whether a style name is one of a chart table's own (written again with the table).
export function ownTableStyle(name: string): boolean {
	return /^lt[NCA]\d+(?:P\d+)?$/u.test(name)
}

export function localTableStyles(rows: readonly (readonly TableCell[])[]): LocalTableStyles {
	const cells = new Map<string, { readonly name: string; readonly dataStyle: string }>()
	const seen = new Set<string>()
	let markup = ""
	let lost = false

	for (const row of rows)
		for (const cell of row) {
			if (!isFormatted(cell) || cell.format === "General" || seen.has(cell.format)) continue

			seen.add(cell.format)

			const index = String(seen.size)
			const written = dataStyles(cell.format, `${NUMBER_STYLE}${index}`)
			const main = "refused" in written ? undefined : written.styles[written.styles.length - 1]

			if ("refused" in written || main === undefined) {
				lost = true

				continue
			}

			const name = `${CELL_STYLE}${index}`

			markup += written.styles.map(style => style.markup).join("")
			markup += `<style:style style:name="${name}" style:family="table-cell" style:data-style-name="${main.name}"/>`
			cells.set(cell.format, { name, dataStyle: main.name })
		}

	return { markup, cells, lost }
}

// `markup` added to a content.xml's office:automatic-styles (made before office:body when it has none).
export function withAutomaticStyles(content: string, markup: string): string {
	if (markup === "") return content

	const end = content.indexOf("</office:automatic-styles>")

	if (end >= 0) return `${content.slice(0, end)}${markup}${content.slice(end)}`

	const empty = content.indexOf("<office:automatic-styles/>")

	if (empty >= 0)
		return `${content.slice(0, empty)}<office:automatic-styles>${markup}</office:automatic-styles>${content.slice(empty + "<office:automatic-styles/>".length)}`

	const body = content.indexOf("<office:body")

	return body < 0
		? content
		: `${content.slice(0, body)}<office:automatic-styles>${markup}</office:automatic-styles>${content.slice(body)}`
}

// A chart's own table:table of `rows` (§9.1), its first row the header and its first column the categories;
// `declarations`: namespace declarations its start tag carries (a table written into a document in place); `styles`:
// the cell styles of its formatted numbers (localTableStyles, written with it), each shown in its format.
export function odpLocalTable(
	rows: readonly (readonly TableCell[])[],
	name = LOCAL_TABLE,
	declarations = "",
	styles?: LocalTableStyles
): string {
	const cols = Math.max(
		1,
		rows.reduce((max, row) => Math.max(max, row.length), 0)
	)
	const number = (value: number, format: string): string => {
		const style = format === "General" ? undefined : styles?.cells.get(format)
		const shown = formatValue(value, format).text

		return (
			// Always a float: LibreOffice reads a chart's own table's numbers from float cells only (a percentage cell
			// reads as no value); the cell's data style says how it shows.
			`<table:table-cell${style === undefined ? "" : ` table:style-name="${style.name}"`} office:value-type="float"` +
			` office:value="${String(value)}"><text:p>${escapeText(shown)}</text:p></table:table-cell>`
		)
	}
	const cell = (value: TableCell): string =>
		value === null || value === ""
			? "<table:table-cell/>"
			: typeof value === "number"
				? number(value, "General")
				: isFormatted(value)
					? number(value.number, value.format)
					: `<table:table-cell office:value-type="string"><text:p>${escapeText(value)}</text:p></table:table-cell>`
	const line = (row: readonly TableCell[]): string =>
		`<table:table-row>${Array.from({ length: cols }, (_, k) => cell(row[k] ?? null)).join("")}</table:table-row>`
	const [header, ...body] = rows
	const columns =
		cols > 1
			? `<table:table-columns><table:table-column table:number-columns-repeated="${String(cols - 1)}"/></table:table-columns>`
			: ""

	return (
		`<table:table${declarations} table:name="${escapeAttribute(name)}"><table:table-header-columns><table:table-column/></table:table-header-columns>` +
		`${columns}<table:table-header-rows>${line(header ?? [])}</table:table-header-rows>` +
		`<table:table-rows>${body.map(line).join("")}</table:table-rows></table:table>`
	)
}

function cacheOf(reader: DrawingReader, holder: number): number {
	return reader.child(holder, D.C, "numCache") >= 0
		? reader.child(holder, D.C, "numCache")
		: reader.child(holder, D.C, "strCache") >= 0
			? reader.child(holder, D.C, "strCache")
			: reader.descendant(holder, D.C, "lvl")
}

// A number cache's format code (c:formatCode, §21.2.2.71), General when it states none.
function cacheFormat(reader: DrawingReader, holder: number): string {
	const code = reader.child(cacheOf(reader, holder), D.C, "formatCode")

	return code < 0 ? "General" : reader.text(code) || "General"
}

// A cache's points by index (c:pt idx, c:v), at most MAX_POINTS; a number in a format other than General (the
// cache's, or the point's own c:pt/@formatCode) keeps it.
function cachePoints(reader: DrawingReader, holder: number, numeric: boolean): TableCell[] {
	return pointsOf(reader, cacheOf(reader, holder), numeric ? cacheFormat(reader, holder) : undefined)
}

// The points of a cache, or of one level of it: numbers in `format`, texts without one.
function pointsOf(reader: DrawingReader, cache: number, format: string | undefined): TableCell[] {
	const out: TableCell[] = []

	for (const pt of reader.children(cache, D.C, "pt")) {
		const idx = reader.number(pt, "idx", -1)
		const text = reader.text(reader.child(pt, D.C, "v"))

		if (idx < 0 || idx >= MAX_POINTS) continue
		if (format === undefined) {
			out[idx] = text

			continue
		}

		const value = Number(text)
		const own = reader.attr(pt, "formatCode") ?? format

		out[idx] = !Number.isFinite(value) ? null : own === "General" ? value : { number: value, format: own }
	}

	return out
}

// The characters joined category labels may take, past which only the innermost level is kept.
const MAX_JOINED = 1_000_000

// A category source's points. The levels of a multi-level one (c:multiLvlStrCache, a c:lvl each, innermost first) are
// joined outermost first, `joined` telling so, as a table's column holds one label a point: an outer level's value
// stands until its next one.
function categoryPoints(reader: DrawingReader, holder: number): { readonly values: readonly TableCell[]; readonly joined: boolean } {
	const levels = reader
		.children(reader.child(holder, D.C, "multiLvlStrCache"), D.C, "lvl")
		.map(level => pointsOf(reader, level, undefined))
	const [inner, ...outer] = levels

	if (inner === undefined || outer.every(level => level.length === 0))
		return { values: cachePoints(reader, holder, reader.is(holder, D.C, "numRef")), joined: false }

	const length = levels.reduce((most, level) => Math.max(most, level.length), 0)
	const standing: TableCell[] = outer.map(() => null)
	const values: TableCell[] = []
	let written = 0

	for (let point = 0; point < length; point++) {
		const parts: TableCell[] = []

		for (let level = outer.length - 1; level >= 0; level--) {
			const value = outer[level]?.[point] ?? standing[level] ?? null

			standing[level] = value
			parts.push(value)
		}

		parts.push(inner[point] ?? null)

		const label = parts.filter(part => part !== null && part !== "").join(" ")

		written += label.length + levels.length
		values.push(label)

		if (written > MAX_JOINED) return { values: inner, joined: true }
	}

	return { values, joined: true }
}

// Whether two columns hold the same values in their first `count` rows, whatever their formats.
function sameValues(a: readonly TableCell[], b: readonly TableCell[], count: number): boolean {
	const plain = (cell: TableCell | undefined): string | number | null => {
		const value = cell ?? null

		return isFormatted(value) ? value.number : value
	}

	for (let row = 0; row < count; row++) if (plain(a[row]) !== plain(b[row])) return false

	return true
}

// Axes whose number format is linked to the source (c:numFmt sourceLinked="1", §21.2.2.121) given the format of the
// cells they show (a category or date axis and a scatter chart's x axis: the categories' cache; a value axis: the
// values' cache): the object has no source cells to link to, so it states the format itself.
function withSourceFormats(document: XmlDocument, reader: DrawingReader, categories: string, values: string): XmlDocument {
	if (categories === "General" && values === "General") return document

	const editor = new XmlEditor(document)
	let xAxis: string | undefined

	for (let node = 0; node < document.count && xAxis === undefined; node++)
		if (reader.is(node, D.C, "scatterChart")) xAxis = reader.attr(reader.child(node, D.C, "axId"), "val")

	for (let node = 0; node < document.count; node++) {
		const value = reader.is(node, D.C, "valAx")

		if (!value && !reader.is(node, D.C, "catAx") && !reader.is(node, D.C, "dateAx")) continue

		const numFmt = reader.child(node, D.C, "numFmt")

		if (numFmt < 0 || reader.attr(numFmt, "sourceLinked") !== "1") continue

		const format =
			!value || (xAxis !== undefined && reader.attr(reader.child(node, D.C, "axId"), "val") === xAxis) ? categories : values

		if (format === "General") continue

		editor.setAttribute(numFmt, "formatCode", format)
		editor.setAttribute(numFmt, "sourceLinked", "0")
	}

	return editor.changed ? parseXml(editor.serialize()) : document
}

// The reference element of a data source (c:tx, c:cat, c:val, c:xVal, c:yVal): its strRef, numRef or multiLvlStrRef.
function referenceOf(reader: DrawingReader, source: number): number {
	for (const local of ["strRef", "numRef", "multiLvlStrRef"]) {
		const ref = reader.child(source, D.C, local)

		if (ref >= 0) return ref
	}

	return -1
}

function column(index: number): string {
	let out = ""

	for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + ((n - 1) % 26)) + out

	return out
}

export interface PresentationChartObject {
	// The object's content.xml.
	readonly content: Uint8Array
	// It holds less than the part (core/ods/convert/chart.ts ChartObject.lost).
	readonly lost: boolean
}

// The object of a chart part in a cx × cy (cm text) frame, or undefined for a chart the object cannot hold (its
// plots, chart types the converter has no class for).
export function presentationChartObject(
	document: XmlDocument,
	theme: DrawingTheme,
	width: string,
	height: string
): PresentationChartObject | undefined {
	const reader = drawingReader(document)
	const series: number[] = []

	for (let node = 0; node < document.count && series.length < MAX_SERIES; node++) if (reader.is(node, D.C, "ser")) series.push(node)

	const sources = series.map(ser => {
		const xVal = reader.child(ser, D.C, "cat") >= 0 ? -1 : reader.child(ser, D.C, "xVal")
		const cat = xVal >= 0 ? xVal : reader.child(ser, D.C, "cat")
		const val = reader.child(ser, D.C, "val") >= 0 ? reader.child(ser, D.C, "val") : reader.child(ser, D.C, "yVal")

		return {
			tx: referenceOf(reader, reader.child(ser, D.C, "tx")),
			cat: referenceOf(reader, cat),
			val: referenceOf(reader, val),
			// A scatter chart's series, and one whose x values are literals (c:xVal/c:numLit).
			xy: xVal >= 0 || reader.child(ser, D.C, "yVal") >= 0,
			literal: xVal >= 0 && referenceOf(reader, xVal) < 0
		}
	})
	const first = sources[0]
	// The series the table's first column is of: the first with categories, or a scatter chart's first series (one
	// without x values reads that column, so another's never go there).
	const base = first?.xy === true ? (first.cat >= 0 ? first : undefined) : sources.find(source => source.cat >= 0 && !source.xy)
	const categories = base === undefined ? undefined : categoryPoints(reader, base.cat)
	// A name of the series' own (c:tx/c:v, §21.2.2.215) goes into the table with the others, read by reference: the
	// object then needs no name literal (LibreOffice's loext:label-string, no ODF 1.3 attribute).
	const literals = series.map(ser => {
		const tx = reader.child(ser, D.C, "tx")
		const v = reader.child(tx, D.C, "v")

		return tx >= 0 && v >= 0 && referenceOf(reader, tx) < 0 ? { tx, name: reader.text(v) } : undefined
	})
	const names = sources.map((source, index) =>
		source.tx < 0 ? (literals[index]?.name ?? null) : (cachePoints(reader, source.tx, false)[0] ?? null)
	)
	const columns: { readonly name: TableCell; readonly values: readonly TableCell[] }[] = [
		{ name: null, values: categories?.values ?? [] }
	]
	// The columns a series' x values may be found in.
	const xColumns = base === undefined ? [] : [0]
	let lost = categories?.joined === true
	let xBefore = false
	// The columns each series reads its x values (or categories) and its values from.
	const layout = sources.map((source, index) => {
		const values = source.val < 0 ? [] : cachePoints(reader, source.val, true)
		let x = 0

		if (source.xy && source.cat >= 0) {
			xBefore = true

			const own = source === base ? undefined : categoryPoints(reader, source.cat)

			if (own !== undefined && own.values.length > 0) {
				const count = Math.max(own.values.length, values.length)
				const shared = xColumns.find(col => sameValues(columns[col]?.values ?? [], own.values, count))

				x = shared ?? columns.push({ name: null, values: own.values }) - 1

				if (shared === undefined) xColumns.push(x)
				if (own.joined) lost = true
			} else if (own !== undefined && (columns[0]?.values.length ?? 0) > 0)
				// Blank x cells: the series takes the first column's.
				lost = true
		} else if (source.literal || (source.xy && xBefore))
			// The object's series without x values takes those of one before it.
			lost = true
		else if (first?.xy === true && !source.xy && source.cat >= 0 && categoryPoints(reader, source.cat).values.length > 0)
			// Bars or lines after points: the object has categories of its first plot only.
			lost = true

		return { x: column(x), y: column(columns.push({ name: names[index] ?? null, values }) - 1) }
	})
	const points = columns.reduce((most, { values }) => Math.max(most, values.length), 0)

	if (series.length === 0 || (points + 1) * columns.length > MAX_CELLS) return undefined

	// Each series reads its column of the table, every range to the longest series' last point.
	const editor = new XmlEditor(document)
	const last = String(Math.max(1, points) + 1)
	const formula = (ref: number, address: string): void => {
		const f = reader.child(ref, D.C, "f")

		if (f >= 0) editor.replace(f, `<${document.name(f)}>${escapeText(address)}</${document.name(f)}>`)
	}

	layout.forEach(({ x, y: col }, index) => {
		const source = sources[index]

		if (source === undefined) return

		const literal = literals[index]

		if (literal !== undefined) {
			const prefix = document.prefix(literal.tx) === "" ? "" : `${document.prefix(literal.tx)}:`

			editor.replace(
				literal.tx,
				`<${prefix}tx><${prefix}strRef><${prefix}f>'${LOCAL_TABLE}'!$${col}$1</${prefix}f></${prefix}strRef></${prefix}tx>`
			)
		}

		if (source.tx >= 0) formula(source.tx, `'${LOCAL_TABLE}'!$${col}$1`)
		if (source.cat >= 0) formula(source.cat, `'${LOCAL_TABLE}'!$${x}$2:$${x}$${last}`)
		if (source.val >= 0) formula(source.val, `'${LOCAL_TABLE}'!$${col}$2:$${col}$${last}`)
	})

	const rewritten = editor.changed ? parseXml(editor.serialize()) : document
	const formats = withSourceFormats(
		rewritten,
		drawingReader(rewritten),
		base === undefined ? "General" : cacheFormat(reader, base.cat),
		first === undefined || first.val < 0 ? "General" : cacheFormat(reader, first.val)
	)
	const object = chartObject(formats, theme, LOCAL_TABLE, width, height)

	if (object === null) return undefined

	const rows: TableCell[][] = [columns.map(({ name }) => name)]

	for (let point = 0; point < points; point++) rows.push(columns.map(({ values }) => values[point] ?? null))

	const at = object.content.lastIndexOf("</chart:chart>")

	if (at < 0) return undefined

	const styles = localTableStyles(rows)

	return {
		content: encodeUtf8(
			withAutomaticStyles(
				`${object.content.slice(0, at)}${odpLocalTable(rows, LOCAL_TABLE, "", styles)}${object.content.slice(at)}`,
				styles.markup
			)
		),
		lost: lost || object.lost || styles.lost
	}
}
