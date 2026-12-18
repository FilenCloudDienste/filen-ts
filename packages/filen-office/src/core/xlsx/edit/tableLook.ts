import { TILE_COLS, TILE_ROWS, type SheetBorderLine, type SheetRange, type SheetRenderStyle } from "../../sheet/protocol"
import type { SheetTileBuilder } from "../../sheet/registry"
import { applyFill } from "../../sheet/cf/xlsx"
import { SYSTEM_FOREGROUND } from "../../sheet/style/palette"
import { spanFrom, type RowSpan } from "../../sheet/visibleRows"
import type { SheetStore } from "../model/store"
import type { XlsxBorderEdge, XlsxColor, XlsxDxf, XlsxSheetModel } from "../model/types"
import type { XlsxDocument } from "./document"
import { hiddenRowSpans } from "./filter"
import { PRESET_TABLE_STYLE_DXFS, PRESET_TABLE_STYLES } from "./tableStyles.generated"

// How a table's style draws its cells (ECMA-376 Part 1 §18.8.40 tableStyle, §18.5.1.5 tableStyleInfo): each part of
// the table (§18.18.83 ST_TableStyleType) its style gives a differential format, laid over the cells in Excel's order
// (the whole table, column stripes, row stripes, the last and first columns, the header and totals rows, their corner
// cells), the parts the table's style options turn off left out. A cell's own formatting stays over the style's: its
// fill, its borders, and a font colour other than automatic. The built-in styles come from the presets ECMA-376 Part 1
// ships (presetTableStyles.xml); a style styles.xml defines, from its dxfs.

type Element =
	| "wholeTable"
	| "firstColumnStripe"
	| "secondColumnStripe"
	| "firstRowStripe"
	| "secondRowStripe"
	| "lastColumn"
	| "firstColumn"
	| "headerRow"
	| "totalRow"
	| "firstHeaderCell"
	| "lastHeaderCell"
	| "firstTotalCell"
	| "lastTotalCell"

// Later over earlier.
const ORDER: readonly Element[] = [
	"wholeTable",
	"firstColumnStripe",
	"secondColumnStripe",
	"firstRowStripe",
	"secondRowStripe",
	"lastColumn",
	"firstColumn",
	"headerRow",
	"totalRow",
	"firstHeaderCell",
	"lastHeaderCell",
	"firstTotalCell",
	"lastTotalCell"
]

type StyleElements = Partial<Record<Element, { readonly dxf: XlsxDxf; readonly size: number }>>

// What a table's layout says of its look.
export interface TableDesign {
	readonly ref: SheetRange
	readonly headerRows: number
	readonly totalsRows: number
	readonly style: string | null
	readonly firstColumn: boolean
	readonly lastColumn: boolean
	readonly rowStripes: boolean
	readonly columnStripes: boolean
}

// --- Built-in styles ---

const presets = new Map<string, StyleElements>()

// A built-in style's parts, as ECMA-376 Part 1's presetTableStyles.xml defines them.
function preset(name: string): StyleElements | null {
	const known = presets.get(name)

	if (known !== undefined) return known

	const definition = Object.hasOwn(PRESET_TABLE_STYLES, name) ? PRESET_TABLE_STYLES[name] : undefined

	if (definition === undefined) return null

	const made: StyleElements = {}

	for (const [type, index, size] of definition) {
		const format = PRESET_TABLE_STYLE_DXFS[index]

		if (format !== undefined && ELEMENTS.has(type)) made[type as Element] = { dxf: format, size }
	}

	presets.set(name, made)

	return made
}

// --- A style's elements ---

const ELEMENTS: ReadonlySet<string> = new Set(ORDER)

// The parts of a style the workbook defines, from its dxfs, per version of its style table.
const defined = new WeakMap<object, Map<string, StyleElements | null>>()

function workbookStyle(document: XlsxDocument, name: string): StyleElements | null {
	const table = document.workbook.styles
	let byName = defined.get(table)

	if (byName === undefined) {
		byName = new Map()
		defined.set(table, byName)
	}

	const known = byName.get(name)

	if (known !== undefined) return known

	const style = table.tableStyles?.find(candidate => candidate.name === name)
	let out: StyleElements | null = null

	if (style !== undefined) {
		const built: StyleElements = {}

		for (const element of style.elements) {
			const format = table.dxfs[element.dxfId]

			if (format !== undefined && ELEMENTS.has(element.type)) built[element.type as Element] = { dxf: format, size: element.size }
		}

		out = built
	}

	byName.set(name, out)

	return out
}

// A style's parts: the workbook's own style of that name first (it may redefine a built-in one), else a built-in one.
function styleElements(document: XlsxDocument, name: string): StyleElements | null {
	return workbookStyle(document, name) ?? preset(name)
}

// --- Looks ---

interface Look {
	readonly fill: XlsxDxf["fill"] | undefined
	readonly color: number
	readonly bold: boolean
	readonly italic: boolean
	readonly top: SheetBorderLine | undefined
	readonly bottom: SheetBorderLine | undefined
	readonly left: SheetBorderLine | undefined
	readonly right: SheetBorderLine | undefined
}

type Building = { -readonly [K in keyof Look]: Look[K] }
type StyleBuilding = { -readonly [K in keyof SheetRenderStyle]: SheetRenderStyle[K] }

// Where a cell lies in one part of the table: on its first or last row or column, or inside it.
interface Place {
	readonly top: boolean
	readonly bottom: boolean
	readonly left: boolean
	readonly right: boolean
}

// The bits of a row's or column's place in a table, read back by looks.
const Row = {
	HEADER: 1 << 0,
	TOTALS: 1 << 1,
	FIRST_STRIPE: 1 << 2,
	SECOND_STRIPE: 1 << 3,
	TABLE_FIRST: 1 << 4,
	TABLE_LAST: 1 << 5,
	PART_FIRST: 1 << 6,
	PART_LAST: 1 << 7,
	STRIPE_FIRST: 1 << 8,
	STRIPE_LAST: 1 << 9,
	BODY_FIRST: 1 << 10,
	BODY_LAST: 1 << 11
} as const

// Below 64: a look's key is a row's bits times 64 plus a column's.
const Col = {
	FIRST: 1 << 0,
	LAST: 1 << 1,
	FIRST_STRIPE: 1 << 2,
	SECOND_STRIPE: 1 << 3,
	STRIPE_FIRST: 1 << 4,
	STRIPE_LAST: 1 << 5
} as const

// A band's place along a run of stripes of `first` then `second` lines: which stripe, and its first or last line.
function stripe(offset: number, first: number, second: number): { first: boolean; start: boolean; end: boolean } {
	const at = offset % (first + second)
	const inFirst = at < first
	const size = inFirst ? first : second
	const k = inFirst ? at : at - first

	return { first: inFirst, start: k === 0, end: k === size - 1 }
}

class TableLooks {
	private readonly looks = new Map<number, Look | null>()
	private readonly document: XlsxDocument
	private readonly design: TableDesign
	private readonly parts: StyleElements

	constructor(document: XlsxDocument, design: TableDesign, parts: StyleElements) {
		this.document = document
		this.design = design
		this.parts = parts
	}

	// `visible`: the body rows shown above `row`, which its row stripe follows.
	rowBits(row: number, visible: number): number {
		const { ref, headerRows, totalsRows, rowStripes } = this.design
		const bodyStart = ref.startRow + headerRows
		const bodyEnd = ref.endRow - totalsRows
		let bits = (row === ref.startRow ? Row.TABLE_FIRST : 0) | (row === ref.endRow ? Row.TABLE_LAST : 0)

		if (row < bodyStart)
			return bits | Row.HEADER | (row === ref.startRow ? Row.PART_FIRST : 0) | (row === bodyStart - 1 ? Row.PART_LAST : 0)
		if (row > bodyEnd) return bits | Row.TOTALS | (row === bodyEnd + 1 ? Row.PART_FIRST : 0) | (row === ref.endRow ? Row.PART_LAST : 0)

		bits |= (row === bodyStart ? Row.BODY_FIRST : 0) | (row === bodyEnd ? Row.BODY_LAST : 0)

		if (!rowStripes) return bits

		const band = stripe(visible, this.parts.firstRowStripe?.size ?? 1, this.parts.secondRowStripe?.size ?? 1)

		return (
			bits |
			(band.first ? Row.FIRST_STRIPE : Row.SECOND_STRIPE) |
			(band.start || row === bodyStart ? Row.STRIPE_FIRST : 0) |
			(band.end || row === bodyEnd ? Row.STRIPE_LAST : 0)
		)
	}

	colBits(col: number): number {
		const { ref, columnStripes } = this.design
		const bits = (col === ref.startCol ? Col.FIRST : 0) | (col === ref.endCol ? Col.LAST : 0)

		if (!columnStripes) return bits

		const band = stripe(col - ref.startCol, this.parts.firstColumnStripe?.size ?? 1, this.parts.secondColumnStripe?.size ?? 1)

		return (
			bits |
			(band.first ? Col.FIRST_STRIPE : Col.SECOND_STRIPE) |
			(band.start || col === ref.startCol ? Col.STRIPE_FIRST : 0) |
			(band.end || col === ref.endCol ? Col.STRIPE_LAST : 0)
		)
	}

	// The look of a cell with these bits, or null when the style gives it nothing.
	look(rowBits: number, colBits: number): Look | null {
		const key = rowBits * 64 + colBits
		const known = this.looks.get(key)

		if (known !== undefined) return known

		const made = this.build(rowBits, colBits)

		this.looks.set(key, made)

		return made
	}

	private build(r: number, c: number): Look | null {
		const { design, parts } = this
		const body = (r & (Row.HEADER | Row.TOTALS)) === 0
		const header = (r & Row.HEADER) !== 0
		const totals = (r & Row.TOTALS) !== 0
		const first = (c & Col.FIRST) !== 0
		const last = (c & Col.LAST) !== 0
		const tableRows = { top: (r & Row.TABLE_FIRST) !== 0, bottom: (r & Row.TABLE_LAST) !== 0 }
		const tableCols = { left: first, right: last }
		const look: Building = {
			fill: undefined,
			color: -1,
			bold: false,
			italic: false,
			top: undefined,
			bottom: undefined,
			left: undefined,
			right: undefined
		}
		let any = false
		const apply = (element: Element, place: Place): void => {
			const part = parts[element]

			if (part === undefined) return

			any = this.lay(look, part.dxf, place) || any
		}

		for (const element of ORDER) {
			switch (element) {
				case "wholeTable":
					apply(element, { ...tableRows, ...tableCols })
					break
				case "firstColumnStripe":
				case "secondColumnStripe":
					if (body && (c & (element === "firstColumnStripe" ? Col.FIRST_STRIPE : Col.SECOND_STRIPE)) !== 0)
						apply(element, {
							top: (r & Row.BODY_FIRST) !== 0,
							bottom: (r & Row.BODY_LAST) !== 0,
							left: (c & Col.STRIPE_FIRST) !== 0,
							right: (c & Col.STRIPE_LAST) !== 0
						})
					break
				case "firstRowStripe":
				case "secondRowStripe":
					if (body && (r & (element === "firstRowStripe" ? Row.FIRST_STRIPE : Row.SECOND_STRIPE)) !== 0)
						apply(element, { top: (r & Row.STRIPE_FIRST) !== 0, bottom: (r & Row.STRIPE_LAST) !== 0, ...tableCols })
					break
				case "lastColumn":
					if (design.lastColumn && last) apply(element, { ...tableRows, left: true, right: true })
					break
				case "firstColumn":
					if (design.firstColumn && first) apply(element, { ...tableRows, left: true, right: true })
					break
				case "headerRow":
					if (header) apply(element, { top: (r & Row.PART_FIRST) !== 0, bottom: (r & Row.PART_LAST) !== 0, ...tableCols })
					break
				case "totalRow":
					if (totals) apply(element, { top: (r & Row.PART_FIRST) !== 0, bottom: (r & Row.PART_LAST) !== 0, ...tableCols })
					break
				case "firstHeaderCell":
					if (header && first && design.firstColumn) apply(element, { top: true, bottom: true, left: true, right: true })
					break
				case "lastHeaderCell":
					if (header && last && design.lastColumn) apply(element, { top: true, bottom: true, left: true, right: true })
					break
				case "firstTotalCell":
					if (totals && first && design.firstColumn) apply(element, { top: true, bottom: true, left: true, right: true })
					break
				case "lastTotalCell":
					if (totals && last && design.lastColumn) apply(element, { top: true, bottom: true, left: true, right: true })
					break
			}
		}

		return any ? look : null
	}

	// A part's format laid over the look: its outline on the part's edges, its inside lines within. Whether it gave
	// anything.
	private lay(look: Building, format: XlsxDxf, place: Place): boolean {
		let any = false
		const font = format.font

		if (font !== undefined) {
			if (font.bold !== undefined) look.bold = font.bold
			if (font.italic !== undefined) look.italic = font.italic

			const color = font.color === undefined || font.color.auto === true ? -1 : this.document.styles.color(font.color)

			if (color >= 0) look.color = color

			any = true
		}

		if (format.fill !== undefined) {
			look.fill = format.fill
			any = true
		}

		const border = format.border

		if (border !== undefined) {
			const line = (value: XlsxBorderEdge | undefined): SheetBorderLine | undefined => {
				if (value?.style === undefined) return undefined

				const rgb = this.document.styles.color(value.color)

				return { style: value.style, color: rgb >= 0 ? rgb : (this.document.styles.palette[SYSTEM_FOREGROUND] ?? 0) }
			}
			const top = line(place.top ? border.top : border.horizontal)
			const bottom = line(place.bottom ? border.bottom : border.horizontal)
			const left = line(place.left ? border.left : border.vertical)
			const right = line(place.right ? border.right : border.vertical)

			if (top !== undefined) look.top = top
			if (bottom !== undefined) look.bottom = bottom
			if (left !== undefined) look.left = left
			if (right !== undefined) look.right = right

			any = any || top !== undefined || bottom !== undefined || left !== undefined || right !== undefined
		}

		return any
	}
}

// Whether a look shows on a cell that holds nothing.
function showsEmpty(look: Look): boolean {
	return (
		look.fill !== undefined ||
		look.top !== undefined ||
		look.bottom !== undefined ||
		look.left !== undefined ||
		look.right !== undefined
	)
}

// The sheet's hidden rows, with the count before each run, for the rows hidden above a row.
class HiddenRows {
	readonly version: number
	readonly runs: XlsxSheetModel["rowRuns"]
	readonly spans: readonly RowSpan[]
	// Hidden rows in the runs before each run.
	private readonly upTo: Float64Array

	constructor(version: number, runs: XlsxSheetModel["rowRuns"], spans: readonly RowSpan[]) {
		this.version = version
		this.runs = runs
		this.spans = spans
		this.upTo = new Float64Array(spans.length + 1)

		for (let k = 0; k < spans.length; k++) {
			const span = spans[k] as RowSpan

			this.upTo[k + 1] = (this.upTo[k] ?? 0) + span.last - span.first + 1
		}
	}

	get length(): number {
		return this.spans.length
	}

	// Hidden rows above `row`.
	before(row: number): number {
		const k = spanFrom(this.spans, row)
		const span = this.spans[k]

		return (this.upTo[k] ?? 0) + (span !== undefined && span.first < row ? row - span.first : 0)
	}
}

const NO_SPANS = new HiddenRows(0, undefined, [])

// Read again once the store is written or its runs replaced.
const hiddenByStore = new WeakMap<SheetStore, HiddenRows>()

function hiddenRows(model: XlsxSheetModel): HiddenRows {
	const store = model.store as SheetStore
	const known = hiddenByStore.get(store)

	if (known !== undefined && known.version === store.version && known.runs === model.rowRuns) return known

	const made = new HiddenRows(store.version, model.rowRuns, hiddenRowSpans(model))

	hiddenByStore.set(store, made)

	return made
}

// The hidden rows each sheet's banded tables were last drawn over, or last checked against.
const drawnOver = new WeakMap<XlsxSheetModel, readonly RowSpan[]>()

// Whether the sheet's hidden rows differ from those its banded tables were last drawn over (true the first time).
export function hiddenRowsChanged(model: XlsxSheetModel): boolean {
	const spans = hiddenRows(model).spans
	const before = drawnOver.get(model)

	drawnOver.set(model, spans)

	if (before === undefined) return true
	if (before === spans) return false
	if (before.length !== spans.length) return true

	for (let k = 0; k < spans.length; k++) if (before[k]?.first !== spans[k]?.first || before[k]?.last !== spans[k]?.last) return true

	return false
}

// The tile's cells in the tables `designs`, each given its table style's look under its own formatting.
export function tableStylesTile(
	document: XlsxDocument,
	model: XlsxSheetModel,
	tile: SheetTileBuilder,
	designs: readonly TableDesign[]
): void {
	const lastRow = tile.firstRow + TILE_ROWS - 1
	const lastCol = tile.firstCol + TILE_COLS - 1
	const store = model.store as SheetStore
	const colorOf = (color: XlsxColor | undefined): number => document.styles.color(color)
	// Interned looks by the cell's style before (its tile style, or -1 - its xf without an entry) and the look.
	const interned = new Map<number, Map<Look, number>>()

	for (const design of designs) {
		const { ref } = design

		if (
			design.style === null ||
			ref.endRow < tile.firstRow ||
			ref.startRow > lastRow ||
			ref.endCol < tile.firstCol ||
			ref.startCol > lastCol
		)
			continue

		const parts = styleElements(document, design.style)

		if (parts === null) continue

		const looks = new TableLooks(document, design, parts)
		const startCol = Math.max(ref.startCol, tile.firstCol)
		const endCol = Math.min(ref.endCol, lastCol)
		const colBits: number[] = []

		for (let col = startCol; col <= endCol; col++) colBits.push(looks.colBits(col))

		// Row stripes run over the rows shown (Excel bands a filtered table's visible rows anew).
		const bodyStart = ref.startRow + design.headerRows
		const hidden = design.rowStripes ? hiddenRows(model) : NO_SPANS

		// Recorded as drawn, so showing rows hidden while no table was banded still draws this table again.
		if (design.rowStripes) drawnOver.set(model, hidden.spans)
		const hiddenAbove = hidden.length === 0 ? 0 : hidden.before(bodyStart)

		for (let row = Math.max(ref.startRow, tile.firstRow), end = Math.min(ref.endRow, lastRow); row <= end; row++) {
			const visible = row - bodyStart - (hidden.length === 0 ? 0 : hidden.before(row) - hiddenAbove)
			const rowBits = looks.rowBits(row, visible)

			for (let col = startCol; col <= endCol; col++) {
				const look = looks.look(rowBits, colBits[col - startCol] ?? 0)

				if (look === null) continue

				const found = tile.find(row, col)

				if (found < 0 && !showsEmpty(look)) continue

				const slot = found >= 0 ? -1 : store.locate(row, col)
				const xf = found >= 0 ? -1 : slot < 0 ? document.startingStyle(model, row, col) : store.style(slot)
				const base = found >= 0 ? tile.style(found) : -1 - xf
				const entry = found >= 0 ? found : tile.entry(row, col)
				let byLook = interned.get(base)

				if (byLook === undefined) {
					byLook = new Map()
					interned.set(base, byLook)
				}

				let index = byLook.get(look)

				if (index === undefined) {
					index = tile.intern(under(found >= 0 ? tile.styleOf(base) : document.styles.renderStyle(xf), look, colorOf))
					byLook.set(look, index)
				}

				tile.setStyle(entry, index)
			}
		}
	}
}

// A cell's render style with a table style's look under it.
function under(cell: SheetRenderStyle, look: Look, colorOf: (color: XlsxColor | undefined) => number): SheetRenderStyle {
	const style: StyleBuilding = { ...cell }

	if (look.fill !== undefined && cell.fill === undefined && cell.pattern === undefined) applyFill(style, look.fill, colorOf)
	// Automatic (or black, as a default font writes it) gives way to the style's colour.
	if (look.color >= 0 && (cell.color === undefined || cell.color === 0)) style.color = look.color
	if (look.bold) style.bold = true
	if (look.italic) style.italic = true
	if (look.top !== undefined && cell.top === undefined) style.top = look.top
	if (look.bottom !== undefined && cell.bottom === undefined) style.bottom = look.bottom
	if (look.left !== undefined && cell.left === undefined) style.left = look.left
	if (look.right !== undefined && cell.right === undefined) style.right = look.right

	return style
}
