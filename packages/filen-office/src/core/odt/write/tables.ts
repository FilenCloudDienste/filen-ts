import type { XmlDocument } from "../../xml/index"
import { ByteKeyMap } from "./byteKeys"
import { childNamed, readProps, type Props, type PropertyValue, type StyleChains } from "./meaning"

// A table as its cells show it (ECMA-376 Part 1 §17.4): each cell's borders and margins with the table's (its own
// tblBorders and tblCellMar, else its style's) where the cell sets none — the outer edges from the table's
// top/left/bottom/right, the inner ones from insideH/insideV — and its width as its grid columns'. ODF has borders
// and padding on cells only (Part 3 §17.18), so this is what the translation of a table written as ODF says.

export interface EffectiveCell {
	readonly node: number
	readonly column: number
	readonly span: number
	// tcPr as it takes effect: tcBorders and tcMar complete, from the start edge, tcW left out (the grid says it).
	readonly props: Props
	// What it states otherwise than the table gives a cell here: its properties' names, "side" before a border's and
	// "margin" before a margin's side.
	readonly stated: ReadonlySet<string>
}

export interface EffectiveRow {
	readonly node: number
	readonly trPr: Props
	readonly cells: readonly EffectiveCell[]
}

export interface EffectiveTable {
	readonly tblPr: Props
	// Its columns run from the right (w:bidiVisual).
	readonly rtl: boolean
	readonly grid: readonly number[]
	readonly rows: readonly EffectiveRow[]
}

const SIDES = ["top", "left", "bottom", "right"] as const
const NO_BYTES = new Uint8Array(0)

// Sides of a tcBorders/tcMar/tblBorders/tblCellMar value, start and end as left and right.
function sides(value: PropertyValue | undefined): Map<string, Map<string, string>> {
	const out = new Map<string, Map<string, string>>()

	if (value === undefined) return out

	for (const match of value.children.matchAll(/<([a-zA-Z]+)((?: [a-zA-Z:]+="[^"]*")*)>/gu)) {
		const local = match[1] ?? ""
		const side = local === "start" ? "left" : local === "end" ? "right" : local
		const attributes = new Map<string, string>()

		for (const pair of (match[2] ?? "").matchAll(/ ([a-zA-Z:]+)="([^"]*)"/gu)) attributes.set(pair[1] ?? "", pair[2] ?? "")

		out.set(side, attributes)
	}

	return out
}

function rightToLeft(tblPr: Props, style: Props): boolean {
	const value = tblPr.get("bidiVisual") ?? style.get("bidiVisual")

	return value !== undefined && value.attributes.get("val") !== "off"
}

// Whether the table a row is in runs right to left.
export function rowRtl(document: XmlDocument, row: number, chains: StyleChains): boolean {
	const tblPr: Props = new Map()
	const node = childNamed(document, document.parent(row), "tblPr")

	if (node >= 0) readProps(document, node, tblPr)

	return rightToLeft(tblPr, chains.table(tblPr.get("tblStyle")?.attributes.get("val")))
}

const OPPOSITE: Readonly<Record<string, string>> = { left: "right", start: "right", right: "left", end: "left" }

// A right-to-left table's cell properties with its margins from the start edge, as fo:padding is there (tables.ts):
// WordprocessingML's margins stay on the sides they name.
export function paddedCell(props: Props): Props {
	const margins = props.get("tcMar")

	if (margins === undefined) return props

	return new Map([...props, ["tcMar", turned(margins)]])
}

// A cell's properties with left and right the other way round: from its own start edge, where it runs otherwise than its
// table.
export function turnedCell(props: Props): Props {
	const out: Props = new Map(props)

	for (const local of ["tcMar", "tcBorders"]) {
		const value = props.get(local)

		if (value !== undefined) out.set(local, turned(value))
	}

	return out
}

function turned({ attributes, children }: PropertyValue): PropertyValue {
	return { attributes, children: children.replace(/<(left|start|right|end)\b/gu, (_match, side: string) => `<${OPPOSITE[side] ?? side}`) }
}

function sideMarkup(entries: Map<string, Map<string, string>>): string {
	return [...entries]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(
			([side, attributes]) =>
				`<${side}${[...attributes]
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					.map(([name, value]) => ` ${name}=${JSON.stringify(value)}`)
					.join("")}>`
		)
		.join("")
}

// A border as it shows: none for nil or none, an automatic colour as black (the colour a border is drawn in).
function border(attributes: Map<string, string> | undefined): Map<string, string> | undefined {
	if (attributes === undefined) return undefined

	const value = attributes.get("val")

	if (value === undefined || value === "nil" || value === "none") return undefined

	const out = new Map(attributes)

	if ((out.get("color") ?? "auto") === "auto") out.set("color", "000000")
	if (out.get("space") === undefined) out.set("space", "0")

	return out
}

function marginWidth(margin: Map<string, string> | undefined): string {
	return margin === undefined || (margin.get("type") ?? "dxa") !== "dxa" ? "0" : (margin.get("w") ?? "0")
}

function sameSide(a: ReadonlyMap<string, string> | undefined, b: ReadonlyMap<string, string> | undefined): boolean {
	return a?.size === b?.size && [...(a ?? [])].every(([name, value]) => b?.get(name) === value)
}

function unfilled(shading: ReadonlyMap<string, string> | undefined): boolean {
	return shading !== undefined && ["clear", "nil"].includes(shading.get("val") ?? "clear") && (shading.get("fill") ?? "auto") === "auto"
}

// `place`: where the rows `table` holds are among the table's own (a table written in pieces): the first's index
// among them, and how many it has.
export function effectiveTable(
	document: XmlDocument,
	table: number,
	chains: StyleChains,
	place?: { readonly offset: number; readonly total: number }
): EffectiveTable {
	const tblPr: Props = new Map()
	const tblPrNode = childNamed(document, table, "tblPr")

	if (tblPrNode >= 0) readProps(document, tblPrNode, tblPr)

	const style = chains.table(tblPr.get("tblStyle")?.attributes.get("val"))
	const tableBorders = sides(tblPr.get("tblBorders") ?? style.get("tblBorders"))
	const rtl = rightToLeft(tblPr, style)
	const tableMargins = sides(tblPr.get("tblCellMar") ?? style.get("tblCellMar"))
	const grid: number[] = []
	const gridNode = childNamed(document, table, "tblGrid")

	for (let col = gridNode < 0 ? -1 : document.firstChildElement(gridNode); col >= 0; col = document.nextSiblingElement(col)) {
		if (document.localName(col) === "gridCol") grid.push(Number(document.attribute(col, "w:w") ?? "0"))
	}

	const rowNodes: number[] = []

	for (let child = document.firstChildElement(table); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) === "tr") rowNodes.push(child)
	}

	const shared = new ByteKeyMap<{ readonly props: Props; readonly span: number; readonly stated: ReadonlySet<string> }>(1 << 16)
	const rows: EffectiveRow[] = rowNodes.map((row, rowIndex) => {
		const trPr: Props = new Map()
		const trPrNode = childNamed(document, row, "trPr")

		if (trPrNode >= 0) readProps(document, trPrNode, trPr)

		const cells: EffectiveCell[] = []
		let column = 0

		for (let cell = document.firstChildElement(row); cell >= 0; cell = document.nextSiblingElement(cell)) {
			if (document.localName(cell) !== "tc") continue

			const tcPr = childNamed(document, cell, "tcPr")
			// Cells with the same tcPr on the same edges of the table show alike: one Props for them (read only).
			const first = (place?.offset ?? 0) + rowIndex === 0
			const last = (place?.offset ?? 0) + rowIndex === (place?.total ?? rowNodes.length) - 1
			const raw = tcPr < 0 ? NO_BYTES : document.raw(tcPr)
			const salt = (first ? 1 : 0) | (last ? 2 : 0) | (column << 2)
			const known = shared.get(raw, salt)

			if (known !== undefined) {
				cells.push({ node: cell, column, span: known.span, props: known.props, stated: known.stated })
				column += known.span

				continue
			}

			const props: Props = new Map()

			if (tcPr >= 0) readProps(document, tcPr, props)

			const span = gridSpan(props)
			const own = sides(props.get("tcBorders"))
			const borders = new Map<string, Map<string, string>>()
			const stated = new Set<string>()
			const edge = {
				top: first ? "top" : "insideH",
				bottom: last ? "bottom" : "insideH",
				left: column === 0 ? "left" : "insideV",
				right: column + span >= grid.length ? "right" : "insideV"
			}

			for (const side of SIDES) {
				const shown = border(own.get(side) ?? tableBorders.get(edge[side]))

				if (own.has(side) && !sameSide(shown, border(tableBorders.get(edge[side])))) stated.add(`side ${side}`)
				if (shown !== undefined) borders.set(side, shown)
			}

			const margins = new Map<string, Map<string, string>>()
			const ownMargins = sides(props.get("tcMar"))

			for (const side of SIDES) {
				const width = marginWidth(ownMargins.get(side) ?? tableMargins.get(side))

				if (ownMargins.has(side) && width !== marginWidth(tableMargins.get(side)))
					stated.add(`margin ${rtl ? (OPPOSITE[side] ?? side) : side}`)

				margins.set(side, new Map([["w", width]]))
			}

			props.delete("tcW")
			props.delete("tcBorders")
			props.delete("tcMar")

			// No fill, and what stands at the top, as a cell that says nothing of either has it.
			if (props.get("vAlign")?.attributes.get("val") === "top") props.delete("vAlign")
			if (unfilled(props.get("shd")?.attributes)) props.delete("shd")

			for (const name of props.keys()) if (name !== "gridSpan" && name !== "vMerge") stated.add(name)

			if (borders.size > 0) props.set("tcBorders", { attributes: new Map(), children: sideMarkup(borders) })

			props.set("tcMar", { attributes: new Map(), children: sideMarkup(margins) })

			const look = rtl ? paddedCell(props) : props

			shared.set(raw, { props: look, span, stated }, salt)
			cells.push({ node: cell, column, span, props: look, stated })
			column += span
		}

		return { node: row, trPr, cells }
	})

	return { tblPr, rtl, grid, rows }
}

// Whether what a cell states is so in `first`, the cell whose vertical merge it goes on with: ODF gives a merged cell
// one look (table:covered-table-cell has none).
export function looksAs(cell: EffectiveCell, first: EffectiveCell): boolean {
	if (cell.stated.size === 0) return true

	const partsOf = ({ props }: EffectiveCell) => ({ side: sides(props.get("tcBorders")), margin: sides(props.get("tcMar")) })
	const own = partsOf(cell)
	const whole = partsOf(first)

	return [...cell.stated].every(name => {
		const [kind, side] = name.split(" ")

		if (side !== undefined && (kind === "side" || kind === "margin")) return sameSide(own[kind].get(side), whole[kind].get(side))

		const [a, b] = [cell.props.get(name), first.props.get(name)]

		return a !== undefined && b !== undefined && a.children === b.children && sameSide(a.attributes, b.attributes)
	})
}

// A cell's w:gridSpan, clamped to Word's 63 columns a table holds ([MS-DOC] TDefTableOperand.NumberOfColumns), which
// bounds the covered cells written after it.
export function gridSpan(props: Props): number {
	return Math.min(63, Math.max(1, Number(props.get("gridSpan")?.attributes.get("val") ?? "1") || 1))
}

// The side of the page a table is aligned to (w:jc is from the start edge).
export function tableAlignment(table: EffectiveTable): string {
	const jc = table.tblPr.get("jc")?.attributes.get("val") ?? "left"

	if (jc === "left" || jc === "start") return table.rtl ? "right" : "left"
	if (jc === "right" || jc === "end") return table.rtl ? "left" : "right"

	return jc
}

// The table's own properties as they show: direction, alignment, indent, shading; the width its grid gives. Borders and cell
// margins are the cells'; the look and layout select nothing without a style's conditional formats or content to fit.
export function tableProperties(table: EffectiveTable): string {
	const out: string[] = []
	const align = tableAlignment(table)
	const indent = table.tblPr.get("tblInd")
	const shd = table.tblPr.get("shd")

	if (table.rtl) out.push("rtl")

	out.push(`jc=${align}`)

	if (align === "left")
		out.push(
			`ind=${indent?.attributes.get("type") === "dxa" || indent?.attributes.get("type") === undefined ? (indent?.attributes.get("w") ?? "0") : "0"}`
		)
	if (shd !== undefined && (shd.attributes.get("fill") ?? "auto") !== "auto") out.push(`shd=${shd.attributes.get("fill") ?? ""}`)

	out.push(`grid=${table.grid.join(",")}`)

	return out.join(" ")
}
