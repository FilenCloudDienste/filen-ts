import type { EmitPiece, EmitResult } from "../../../pptx/write/types"
import {
	refused,
	type LineProps,
	type Refused,
	type ShapeNode,
	type SlideNode,
	type TableCell,
	type TableCellProps,
	type TableModel
} from "../../../presentation/model"
import { decodeUtf8, escapeAttribute } from "../../../xml/index"
import { cellProps } from "../../read/shapes"
import type { OdpEmitContext, OdpEmitFamily } from "../emit"
import { FILL_PROPERTIES, OdpStyles, alphaOf, cm, declared, hexColor, setProperty, styleChanges, type StyleChanges } from "../styles"
import { IDENTITY, OdpShapeWriter, familyFragment, frameBox, markupOf, newElementCommon } from "./shape"
import { emitOdpText } from "./text"
import { isRefused } from "../../../presentation/refusal"

// The table family's ODF markup: a draw:frame holding table:table (ODF 1.3 Part 3 §10.3.6, Part 1 §9.1). The frame's
// box, name and title are the shape family's (a source frame is patched there); the table is written from the model:
// a table:table-column per grid column and a table:table-row per row with their sizes in automatic styles, each
// cell's text through the text family, its spans, and its properties (fill, borders, padding, vertical alignment) in
// an automatic table-cell style derived from the cell's own (ODF 1.3 §17.18 style:table-cell-properties: the
// standard's place for them). A covered cell is table:covered-table-cell (§9.1.5). The template and the flags of
// which template styles apply are the source's, the flags from the model.

const FLAGS = [
	["firstRow", "table:use-first-row-styles"],
	["lastRow", "table:use-last-row-styles"],
	["firstCol", "table:use-first-column-styles"],
	["lastCol", "table:use-last-column-styles"],
	["bandRow", "table:use-banding-rows-styles"],
	["bandCol", "table:use-banding-columns-styles"]
] as const

const SIDES = [
	["l", "left"],
	["r", "right"],
	["t", "top"],
	["b", "bottom"]
] as const

const DIAGONALS = [
	["tl2br", "style:diagonal-tl-br"],
	["bl2tr", "style:diagonal-bl-tr"]
] as const

const MARGINS = [
	["marL", "left"],
	["marR", "right"],
	["marT", "top"],
	["marB", "bottom"]
] as const

const ANCHORS: Readonly<Record<string, string>> = { t: "top", ctr: "middle", b: "bottom" }
const ROTATIONS: ReadonlyMap<string, string> = new Map([
	["horz", "0"],
	["vert", "270"],
	["eaVert", "270"],
	["mongolianVert", "270"],
	["vert270", "90"]
])

function border(line: LineProps | "none"): string | Refused {
	if (line === "none") return "none"

	const fill = line.fill

	if (fill === "none") return "none"
	if (fill !== undefined && fill.kind !== "solid") return refused("unsupported", `a ${fill.kind} cell border`)

	const color = fill === undefined ? "#000000" : hexColor(fill.color)

	if (isRefused(color)) return color

	// In cm, to the EMU (a width in pt to four places reads back off by one).
	return `${cm(line.w ?? 9525)} solid ${color}`
}

// The properties elements a table-cell style states a cell's properties in (read/shapes.ts cellProps).
const GRAPHIC_KINDS = ["graphic", "loext:graphic"] as const
const CELL_KINDS = ["table-cell", "paragraph", ...GRAPHIC_KINDS] as const

// The attributes of each property the source cell's style states (`before`) and the cell has differently now taken out:
// those the model does not state any more, and those in an element read before the one cellChanges writes.
function clearedCellChanges(changes: StyleChanges, before: TableCellProps, now: TableCellProps): void {
	const clear = (was: unknown, is: unknown, ...names: readonly string[]): void => {
		if (was === undefined || JSON.stringify(was) === JSON.stringify(is)) return

		for (const kind of CELL_KINDS) for (const name of names) setProperty(changes, kind, name, null)
	}

	clear(before.fill, now.fill, "fo:background-color", ...FILL_PROPERTIES)

	for (const [side, name] of SIDES) clear(before.borders?.[side], now.borders?.[side], `fo:border-${name}`)
	for (const [side, name] of DIAGONALS) clear(before.borders?.[side], now.borders?.[side], name)
	for (const [key, name] of MARGINS) clear(before[key], now[key], `fo:padding-${name}`)

	clear(before.anchor, now.anchor, "style:vertical-align", "draw:textarea-vertical-align")
	clear(before.vert, now.vert, "style:rotation-angle")
}

// A cell's properties as table-cell style changes. `before`: what the style they change states; `over`: the kinds of the
// graphic properties a style it inherits from states a fill in, which are read before the cell's own.
function cellChanges(
	props: TableCellProps | undefined,
	before: TableCellProps | undefined,
	over: readonly string[]
): StyleChanges | Refused {
	const changes = styleChanges()

	if (before !== undefined) clearedCellChanges(changes, before, props ?? {})
	if (props === undefined) return changes

	const fill = props.fill

	if (fill !== undefined) {
		if (fill === "none") {
			setProperty(changes, "table-cell", "fo:background-color", "transparent")

			for (const kind of over) setProperty(changes, kind, "draw:fill", "none")
		} else if (fill.kind === "solid") {
			const color = hexColor(fill.color)

			if (isRefused(color)) return color
			if (alphaOf(fill.color) !== 100_000) return refused("unsupported", "a transparent cell fill")

			setProperty(changes, "table-cell", "fo:background-color", color)

			for (const kind of over) {
				setProperty(changes, kind, "draw:fill", "solid")
				setProperty(changes, kind, "draw:fill-color", color)
				setProperty(changes, kind, "draw:opacity", "100%")
			}
		} else {
			return refused("unsupported", `a ${fill.kind} cell fill`)
		}
	}

	for (const [side, name] of SIDES) {
		const line = props.borders?.[side]

		if (line === undefined) continue

		const value = border(line)

		if (isRefused(value)) return value

		setProperty(changes, "table-cell", `fo:border-${name}`, value)
	}

	for (const [key, name] of MARGINS) {
		const value = props[key]

		if (value !== undefined) setProperty(changes, "table-cell", `fo:padding-${name}`, cm(value))
	}

	if (props.anchor !== undefined) setProperty(changes, "table-cell", "style:vertical-align", ANCHORS[props.anchor] ?? "top")

	// The turn of the text (§20.339 style:rotation-angle, counter-clockwise degrees): vert runs top to bottom.
	const rotation = props.vert === undefined ? undefined : ROTATIONS.get(props.vert)

	if (rotation !== undefined) setProperty(changes, "table-cell", "style:rotation-angle", rotation)
	if (props.borders?.tl2br !== undefined || props.borders?.bl2tr !== undefined) {
		for (const [side, name] of DIAGONALS) {
			const line = props.borders[side]

			if (line === undefined) continue

			const value = border(line)

			if (isRefused(value)) return value

			setProperty(changes, "table-cell", name, value)
		}
	}

	return changes
}

interface Source {
	// The source cell's own style name by its node (a style the source names stays the parent of the written one).
	styleOf(cell: TableCell): string | undefined
	// What that style states of the cell.
	propsOf(style: string): TableCellProps | undefined
	// The kinds of the graphic properties the styles it inherits from state a fill in.
	inheritedFill(style: string): readonly string[]
	attributes(): ReadonlyMap<string, string>
}

function cellXml(
	context: OdpEmitContext,
	styles: OdpStyles,
	slide: SlideNode,
	shape: ShapeNode,
	cell: TableCell,
	source: Source | undefined
): string | Refused {
	if (cell.hMerge === true || cell.vMerge === true) return "<table:covered-table-cell/>"

	const base = source?.styleOf(cell)
	const before = base === undefined ? undefined : source?.propsOf(base)
	const refilled = base !== undefined && JSON.stringify(before?.fill) !== JSON.stringify(cell.props?.fill)
	const changes = cellChanges(cell.props, before, refilled ? (source?.inheritedFill(base) ?? []) : [])

	if (isRefused(changes)) return changes

	const style = changes.attributes.size === 0 && base === undefined ? undefined : styles.derived("table-cell", base, changes)
	const { frame: _frame, ph: _ph, ...plain } = shape
	const text = markupOf(
		emitOdpText.emit(
			{
				slide,
				shape: { ...plain, kind: "sp", text: cell.text },
				touch: { kind: "shape", slide: slide.ref, shape: shape.id, dirt: { kind: "text" } }
			},
			context
		)
	)

	if (isRefused(text)) return text

	return (
		`<table:table-cell${style === undefined ? "" : ` table:style-name="${escapeAttribute(style)}"`}` +
		`${cell.gridSpan === undefined ? "" : ` table:number-columns-spanned="${String(cell.gridSpan)}"`}` +
		`${cell.rowSpan === undefined ? "" : ` table:number-rows-spanned="${String(cell.rowSpan)}"`}` +
		` office:value-type="string">${text === "" ? "<text:p/>" : text}</table:table-cell>`
	)
}

// table:table of the model.
export function odpTableXml(
	context: OdpEmitContext,
	slide: SlideNode,
	shape: ShapeNode,
	table: TableModel,
	source?: Source
): string | Refused {
	if (!(context.styles instanceof OdpStyles)) return refused("failed", "the save's styles")

	const styles = context.styles
	const kept = source?.attributes() ?? new Map<string, string>()
	let out = "<table:table"

	for (const [name, value] of kept) {
		if (FLAGS.some(([, attribute]) => attribute === name)) continue

		out += ` ${name}="${escapeAttribute(value)}"`
	}

	for (const [flag, attribute] of FLAGS) if (table.flags[flag]) out += ` ${attribute}="true"`

	out += ">"

	// Sizes are positive lengths (§20.244, §20.348): a column or row of no size takes none (it fits its content).
	for (const width of table.grid) {
		const changes = styleChanges()

		setProperty(changes, "table-column", "style:column-width", cm(width))
		out +=
			width > 0
				? `<table:table-column table:style-name="${escapeAttribute(styles.derived("table-column", undefined, changes))}"/>`
				: "<table:table-column/>"
	}

	for (const row of table.rows) {
		const changes = styleChanges()

		setProperty(changes, "table-row", "style:row-height", cm(row.h))
		out +=
			row.h > 0
				? `<table:table-row table:style-name="${escapeAttribute(styles.derived("table-row", undefined, changes))}">`
				: "<table:table-row>"

		for (const cell of row.cells) {
			const markup = cellXml(context, styles, slide, shape, cell, source)

			if (isRefused(markup)) return markup

			out += markup
		}

		out += "</table:table-row>"
	}

	return `${out}</table:table>`
}

export const emitOdpTable: OdpEmitFamily = {
	emit(request, context): EmitResult {
		const shape = request.shape

		if (shape === undefined) return refused("failed", "a table emit without a shape")
		if (shape.frame?.kind !== "table") return refused("unsupported", "a table emit for a shape that is not a table")
		if (!(context.styles instanceof OdpStyles)) return refused("failed", "the save's styles")

		const styles = context.styles
		const fragment = familyFragment(styles, context, shape)
		const writer = new OdpShapeWriter(context, fragment, request.slide, () => undefined)
		const node = writer.sourceNode(shape)
		const table = shape.frame.table

		if (node === undefined || fragment === undefined) {
			if (shape.xfrm === undefined) return refused("unsupported", "a new table without a box")

			const markup = odpTableXml(context, request.slide, shape, table)

			if (isRefused(markup)) return markup

			const common = newElementCommon(shape, styles)

			if (isRefused(common.listeners)) return common.listeners

			return {
				kind: "markup",
				pieces: [
					`<draw:frame${common.attributes}${frameBox(shape, shape.xfrm, context)}>${markup}${common.listeners}${common.alt}</draw:frame>`
				]
			}
		}

		const document = fragment.document
		let tableNode = -1

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
			if (fragment.name(child) === "table:table") tableNode = child

		const source: Source = {
			styleOf: cell => {
				const src = cell.src

				if (src?.format !== "odp" || !fragment.holds(src)) return undefined

				return fragment.attributes(src.node).get("table:style-name")
			},
			propsOf: style => cellProps(styles.env.context, fragment, style),
			inheritedFill: name => {
				const style = styles.style("table-cell", name)
				const parent = style?.automatic === true ? style.parent : name

				return parent === undefined
					? []
					: GRAPHIC_KINDS.filter(kind =>
							styles.env.context.ownProperties("table-cell", parent, fragment.scope, kind).attributes.has("draw:fill")
						)
			},
			attributes: () => (tableNode < 0 ? new Map() : fragment.attributes(tableNode))
		}
		const markup = odpTableXml(context, request.slide, shape, table, source)

		if (isRefused(markup)) return markup

		const aspects = { xfrm: true, alt: true, name: true, hidden: true, actions: context.aspects?.actions === true }
		const pieces = writer.element(shape, context.mapping ?? IDENTITY, aspects, true)

		if (isRefused(pieces)) return pieces

		const out: EmitPiece[] = []
		let replaced = false

		// The shape writer nests this frame in the one it patches, which takes markup only: the frame's kept children (a
		// replacement image, a title) are written as their source text.
		for (const piece of pieces) {
			if (typeof piece === "string") {
				out.push(piece)
			} else if (piece instanceof Uint8Array) {
				out.push(decodeUtf8(piece))
			} else if (piece.hole === tableNode) {
				out.push(declared(markup, fragment.namespaces.inScope(tableNode)))
				replaced = true
			} else {
				out.push(decodeUtf8(document.raw(piece.hole)))
			}
		}

		if (!replaced) return refused("malformed", "a table frame without its table:table")

		return { kind: "markup", pieces: out }
	}
}
