import { childNamed, type OdfElement } from "../odf/tree"
import { elementText } from "../ods/read/captured"
import type { ChartCell, ChartCells, ChartSheetCells } from "../xlsx/charts/cache"

// A chart object's own table (ODF 1.3 Part 3 §11.1 local-table): its bounds, one for the writer laying a table out and
// the readers taking one in (the points of a series, the series, and the cells of the whole table), and a chart's
// references to it read as the data they name.
export const MAX_POINTS = 10_000
export const MAX_SERIES = 255
export const MAX_CELLS = 1_000_000
// The rows, or columns, the readers take in: the points of a series and its name.
const MAX_LINES = MAX_POINTS + 1
// The columns taken in of every table, however few its references name.
const MIN_COLUMNS = 1000

interface LocalCell {
	readonly text: string
	readonly value: number | null
}

// A chart's own table (§11.1 local-table) as a grid: header rows first, cells by column (repeats expanded, each
// repeat the one cell object: nothing writes to a grid's cells), as wide as the ranges `own` read. Undefined past
// MAX_CELLS cells.
function localGrid(table: OdfElement, own: readonly LocalRange[]): (readonly LocalCell[])[] | undefined {
	const grid: LocalCell[][] = []
	const width = own.reduce((most, range) => Math.max(most, Math.min(MAX_LINES, range.c2 + 1)), MIN_COLUMNS)
	let count = 0
	const rowsOf = (rows: readonly OdfElement[] = []): boolean => {
		for (const row of rows) {
			if (row.name !== "table:table-row" || grid.length >= MAX_LINES) continue

			const cells: LocalCell[] = []

			for (const cell of row.children) {
				if (cells.length >= width) break
				if (cell.name !== "table:table-cell" && cell.name !== "table:covered-table-cell") continue

				const repeat = Math.min(width, Math.max(1, Number(cell.attributes.get("table:number-columns-repeated") ?? "1") || 1))
				const raw = cell.attributes.get("office:value")
				const value = raw === undefined || !Number.isFinite(Number(raw)) ? null : Number(raw)
				const shared: LocalCell = { text: elementText(cell), value }

				for (let k = 0; k < repeat && cells.length < width; k++) cells.push(shared)
			}

			count += cells.length

			if (count > MAX_CELLS) return false

			grid.push(cells)
		}

		return true
	}

	// Excel writes the rows after the header straight under the table.
	return rowsOf(childNamed(table, "table:table-header-rows")?.children) &&
		rowsOf(childNamed(table, "table:table-rows")?.children) &&
		rowsOf(table.children)
		? grid
		: undefined
}

interface LocalRange {
	readonly r1: number
	readonly c1: number
	readonly r2: number
	readonly c2: number
}

// A quoted name of any length would overflow the matcher's stack.
const SHEET = String.raw`\$?(?:'(?:[^']|''){0,1024}'|[^\s.:'$]+)`
const LEADING_SHEET = new RegExp(String.raw`^\s*(${SHEET})\.`, "u")
const RANGE = new RegExp(String.raw`^\s*(${SHEET})\.\$?([A-Z]{1,3})\$?(\d+)(?::\s*(${SHEET})?\.\$?([A-Z]{1,3})\$?(\d+))?\s*$`, "u")

function sheetName(written: string): string {
	const name = written.replace(/^\$/, "")

	return (name.startsWith("'") ? name.slice(1, -1).replaceAll("''", "'") : name).toUpperCase()
}

// The names (upper case) a chart's references give its own table: the table's, and "local-table" whatever it is called.
function ownNames(chart: OdfElement): Set<string> {
	return new Set(["LOCAL-TABLE", (childNamed(chart, "table:table")?.attributes.get("table:name") ?? "local-table").toUpperCase()])
}

// Whether an address starts in a table of `names`.
function isOwn(address: string | undefined, names: ReadonlySet<string>): boolean {
	const sheet = LEADING_SHEET.exec(address ?? "")?.[1]

	return sheet !== undefined && names.has(sheetName(sheet))
}

// "local-table.$B$2:.$D$2" as its corners (top left, bottom right); undefined for any other reference.
function localRange(address: string | undefined, names: ReadonlySet<string>): LocalRange | undefined {
	const match = RANGE.exec(address ?? "")

	if (match === null || !names.has(sheetName(match[1] ?? "")) || (match[4] !== undefined && !names.has(sheetName(match[4]))))
		return undefined

	const column = (letters: string): number => [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1
	// A grid holds at most MAX_LINES rows: a row past them (a number of any length) is one past the grid's last.
	const row = (digits: string): number => Math.min(MAX_LINES, Number(digits) - 1)
	const c1 = column(match[2] ?? "A")
	const r1 = row(match[3] ?? "1")
	const c2 = match[5] === undefined ? c1 : column(match[5])
	const r2 = match[6] === undefined ? r1 : row(match[6])

	return { r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2) }
}

function cellCount(range: LocalRange): number {
	return (range.r2 - range.r1 + 1) * (range.c2 - range.c1 + 1)
}

// How many cells a range gives (localCells' length) without listing them.
function rangeSize(range: LocalRange | undefined): number {
	return range === undefined ? 0 : Math.min(MAX_POINTS, cellCount(range))
}

// A range's cell positions in reading order, at most MAX_POINTS; undefined for no range.
function localCells(range: LocalRange | undefined): [number, number][] | undefined {
	if (range === undefined) return undefined

	const out: [number, number][] = []

	for (let r = range.r1; r <= range.r2 && out.length < MAX_POINTS; r++)
		for (let c = range.c1; c <= range.c2 && out.length < MAX_POINTS; c++) out.push([r, c])

	return out
}

function named(name: string, attributes: ReadonlyMap<string, string>, children: readonly OdfElement[], text = ""): OdfElement {
	return { name, attributes, children, text }
}

function tableCell(text: string, value: number | null): OdfElement {
	return named(
		"table:table-cell",
		new Map(
			value === null
				? [["office:value-type", "string"]]
				: [
						["office:value-type", "float"],
						["office:value", String(value)]
					]
		),
		[named("text:p", new Map(), [], text)]
	)
}

const REFERENCES: ReadonlySet<string> = new Set(["chart:values-cell-range-address", "chart:label-cell-address", "table:cell-range-address"])

// The addresses the plot area's elements read.
function addressesOf(chart: OdfElement): string[] {
	const out: string[] = []
	const walk = (element: OdfElement): void => {
		for (const child of element.children) {
			for (const [name, value] of child.attributes) if (REFERENCES.has(name)) out.push(value)

			walk(child)
		}
	}
	const plot = childNamed(chart, "chart:plot-area")

	if (plot !== undefined) walk(plot)

	return out
}

// The ranges of its own table a chart reads.
function ownRanges(chart: OdfElement, names: ReadonlySet<string>): LocalRange[] {
	return addressesOf(chart).flatMap(address => localRange(address, names) ?? [])
}

// The chart with its series, names and categories taken out of its own table whatever their layout (series in rows
// or columns, §19.15 chart:values-cell-range-address), laid out again as the chart converter reads a table without
// references: the categories in the first column, one column per series; a name is its series' text, an x range
// (chart:domain) holds its cells itself. A chart reading no values there keeps its table, its categories holding
// their cells likewise. References to anything else stay. Undefined for a table past the writer's
// bounds (MAX_SERIES series, MAX_CELLS cells) or names and categories of more than `maxText` characters (a repeated
// cell's text read once per repeat), which the object's picture stands for.
export function withLocalTable(chart: OdfElement, maxText: number, names: ReadonlySet<string> = ownNames(chart)): OdfElement | undefined {
	const table = childNamed(chart, "table:table")
	const plot = childNamed(chart, "chart:plot-area")

	if (table === undefined || plot === undefined) return chart

	const series = plot.children.filter(child => child.name === "chart:series")

	if (series.length > MAX_SERIES) return undefined

	const own = ownRanges(chart, names)

	if (own.length === 0) return chart

	const rangeOf = (element: OdfElement | undefined, attribute: string): LocalRange | undefined =>
		localRange(element?.attributes.get(attribute), names)
	const valueRanges = series.map(item => rangeOf(item, "chart:values-cell-range-address"))
	const labelRanges = series.map(item => rangeOf(item, "chart:label-cell-address"))
	const categoryRange = rangeOf(
		plot.children
			.find(child => child.name === "chart:axis" && child.attributes.get("chart:dimension") === "x")
			?.children.find(child => child.name === "chart:categories"),
		"table:cell-range-address"
	)
	const firstRange = valueRanges[0]
	// The rows the table is laid out with, sized from the references before any cell is read.
	let length = rangeSize(categoryRange ?? firstRange)
	// The x ranges' cells, laid out beside the table: a series without one repeats the first a series before it has.
	let domains = 0
	let first: number | undefined

	for (const range of valueRanges) length = Math.max(length, rangeSize(range))
	for (const item of series) {
		const sizes = item.children
			.filter(child => child.name === "chart:domain")
			.map(child => rangeSize(rangeOf(child, "table:cell-range-address")))

		first ??= sizes[0]
		domains += sizes.length === 0 ? (first ?? 0) : sizes.reduce((sum, size) => sum + size, 0)
	}

	// The writer's rule (core/odp/write/chartObject.ts): a header row and a category column around the values.
	if ((length + 1) * (series.length + 1) + domains > MAX_CELLS) return undefined

	const grid = localGrid(table, own)

	if (grid === undefined) return undefined

	const at = ([row, column]: [number, number]): LocalCell | undefined => grid[row]?.[column]
	// The texts names and categories take, counted before any is joined or laid out (a name's cells with the space
	// that joins them), the count stopping past `maxText`.
	let text = 0
	const texts = (cells: readonly [number, number][], joined: number): string[] => {
		const out: string[] = []

		for (const cell of cells) {
			if (text > maxText) break

			const value = at(cell)?.text ?? ""

			text += value.length + joined
			out.push(value)
		}

		return out
	}
	const labels = labelRanges.map(range => (range === undefined ? [] : texts(localCells(range) ?? [], 1)))
	// Without categories, a series' cells are labelled by the first column (series in columns) or the first row
	// (series in rows) of the table.
	const firstCells = localCells(firstRange) ?? []
	const vertical = firstCells.length < 2 || firstCells[0]?.[1] === firstCells[1]?.[1]
	const categoryCells = localCells(categoryRange)
	const categories = texts(categoryCells ?? firstCells.map(([row, column]): [number, number] => (vertical ? [row, 0] : [0, column])), 0)

	if (text > maxText) return undefined

	const ownValues = valueRanges.some(range => range !== undefined)
	const nameOf = new Map(series.map((item, index) => [item, labels[index]?.join(" ") ?? ""]))
	const cellsOf = (element: OdfElement): OdfElement[] | undefined => {
		if (element.name === "chart:domain")
			return localCells(rangeOf(element, "table:cell-range-address"))?.map(cell => tableCell("", at(cell)?.value ?? null))

		return element.name === "chart:categories" && !ownValues
			? categoryCells?.map((cell, k) => tableCell(categories[k] ?? "", at(cell)?.value ?? null))
			: undefined
	}
	// The element without its references to the table, itself where neither it nor one inside it has any.
	const strip = (element: OdfElement): OdfElement => {
		const read = [...element.attributes].filter(([name, value]) => REFERENCES.has(name) && isOwn(value, names)).map(([name]) => name)
		const children = cellsOf(element) ?? element.children.map(strip)

		if (read.length === 0 && children.every((child, k) => child === element.children[k])) return element

		const attributes = new Map(element.attributes)

		for (const name of read) attributes.delete(name)
		// The name its cell gives, before one written beside it.
		if (read.includes("chart:label-cell-address"))
			attributes.set("loext:label-string", `"${(nameOf.get(element) ?? "").replaceAll('"', '""')}"`)

		return named(element.name, attributes, children, element.text)
	}
	const stripped = (rebuilt: OdfElement): OdfElement =>
		named(
			chart.name,
			chart.attributes,
			chart.children.map(child => (child === table ? rebuilt : strip(child))),
			chart.text
		)

	if (!ownValues) return stripped(table)

	const columns = valueRanges.map(range => (localCells(range) ?? []).map(cell => at(cell)?.value ?? null))
	const rows = named(
		"table:table-rows",
		new Map(),
		Array.from({ length }, (_, row) => {
			const category = categoryCells?.[row]

			return named("table:table-row", new Map(), [
				tableCell(categories[row] ?? String(row + 1), category === undefined ? null : (at(category)?.value ?? null)),
				...columns.map(column => tableCell("", column[row] ?? null))
			])
		})
	)

	return stripped(
		named("table:table", table.attributes, [
			named("table:table-header-columns", new Map(), [named("table:table-column", new Map(), [])]),
			rows
		])
	)
}

const EMPTY: ChartCell = { kind: "empty", number: Number.NaN, text: "", format: "General" }

// The cells of a chart's own table where a reference quotes its name ('local-table'.B2), as the chart editor writes
// them: such a chart keeps its references, with their caches read from these cells, as the editor left it. Undefined
// for a chart no edit wrote.
export function editedTable(chart: OdfElement): ChartCells | undefined {
	const names = ownNames(chart)
	const table = childNamed(chart, "table:table")

	if (table === undefined || !addressesOf(chart).some(address => /^\s*\$?'/.test(address) && isOwn(address, names))) return undefined

	const grid = localGrid(table, ownRanges(chart, names))

	if (grid === undefined) return undefined

	const sheet: ChartSheetCells = {
		lastRow: grid.length - 1,
		lastCol: grid.reduce((width, row) => Math.max(width, row.length), 0) - 1,
		hidden: () => false,
		hiddenRow: () => false,
		hiddenCol: () => false,
		cell(row, col) {
			const cell = grid[row]?.[col]

			if (cell === undefined) return EMPTY
			if (cell.value !== null)
				return { kind: "number", number: cell.value, text: cell.text === "" ? String(cell.value) : cell.text, format: "General" }

			return cell.text === "" ? EMPTY : { ...EMPTY, kind: "text", text: cell.text }
		}
	}

	return { names: () => undefined, sheet: name => (names.has(name.toUpperCase()) ? sheet : null) }
}

// A spreadsheet's chart read likewise, where its references name its own table and no sheet of the workbook (`sheets`,
// upper case) goes by that name; itself for one reading only cells, though it may carry a copy of them. Undefined
// also for references to the table that do not read or give more than the bounds let in.
export function withOwnData(chart: OdfElement, maxText: number, sheets: ReadonlySet<string>): OdfElement | undefined {
	const names = new Set([...ownNames(chart)].filter(name => !sheets.has(name)))
	const own = addressesOf(chart).filter(address => isOwn(address, names))

	if (own.length === 0) return chart

	const within = (range: LocalRange | undefined): boolean =>
		range !== undefined && cellCount(range) <= MAX_POINTS && range.r2 < MAX_LINES && range.c2 < MAX_LINES

	if (!own.every(address => within(localRange(address, names)))) return undefined

	const local = withLocalTable(chart, maxText, names)

	return local === undefined || addressesOf(local).some(address => isOwn(address, names)) ? undefined : local
}
