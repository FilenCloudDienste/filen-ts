import type { EmitPiece, EmitResult } from "../../../pptx/write/types"
import { sameDigest } from "../../../presentation/edit/changes"
import {
	refused,
	type FillProps,
	type LineProps,
	type ListStyle,
	type ParaProps,
	type Refused,
	type RunProps,
	type ShapeNode,
	type SlideNode,
	type TableCell,
	type TableCellProps,
	type TableModel
} from "../../../presentation/model"
import { decodeUtf8, escapeAttribute } from "../../../xml/index"
import type { Fragment, OdpContext } from "../../read/context"
import { cellProps, cellTextDefaults, tableCellStyles } from "../../read/shapes"
import type { OdpEmitContext, OdpEmitFamily } from "../emit"
import {
	FILL_PROPERTIES,
	OdpStyles,
	alphaOf,
	cm,
	declared,
	hexColor,
	paragraphAttributes,
	percent,
	runAttributes,
	setChild,
	setProperty,
	styleChanges,
	type StyleChanges
} from "../styles"
import { CELL_ROTATIONS } from "../forms"
import { odpResourceFill } from "./design"
import { IDENTITY, OdpShapeWriter, familyFragment, frameBox, markupOf, newElementCommon } from "./shape"
import { emitOdpText } from "./text"
import { isRefused } from "../../../presentation/refusal"

// The table family's ODF markup: a draw:frame holding table:table (ODF 1.3 Part 3 §10.3.6, Part 1 §9.1). The frame's
// box, name and title are the shape family's (a source frame is patched there); the table is written from the model:
// a table:table-column per grid column and a table:table-row per row with their sizes in automatic styles, each
// cell's text through the text family, its spans, and its properties (fill, borders, padding, vertical alignment) in
// an automatic table-cell style derived from the one the cell's source takes (its own, else its row's or column's
// default, ODF 1.3 §17.18 style:table-cell-properties: the standard's place for them), a cell an op made from the one
// the cell it copies takes. What that style states and the cell has no more is taken out of it, and what the styles it
// inherits from or the template role of the cell's place give and the cell lacks taken back by its plain value. A
// covered cell is table:covered-table-cell (§9.1.5), with its style. The template and the flags of which template styles
// apply are the source's, the flags from the model.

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

// What ODF draws of a property nothing gives (its margins as the renderer's).
const PLAIN = {
	fill: "none",
	anchor: "t",
	vert: "horz",
	marL: 91_440,
	marR: 91_440,
	marT: 45_720,
	marB: 45_720
} as const satisfies Omit<TableCellProps, "borders">

const ANCHORS: Readonly<Record<string, string>> = { t: "top", ctr: "middle", b: "bottom" }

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

type GraphicKind = "graphic" | "loext:graphic"

// A cell's new fill: its colour as fo:background-color, and as a graphic fill (what LibreOffice writes and its reader
// takes first) in `drawn`, the kinds the style it is written over has one in, every attribute that fill may have left
// set again. A half transparent colour, which only a graphic fill holds, always so.
function fillChanges(
	changes: StyleChanges,
	fill: FillProps | "none",
	drawn: readonly GraphicKind[],
	context: OdpEmitContext
): Refused | undefined {
	if (fill === "none") {
		setProperty(changes, "table-cell", "fo:background-color", "transparent")

		for (const kind of drawn) setProperty(changes, kind, "draw:fill", "none")

		return undefined
	}

	const kinds = drawn.length === 0 ? (["loext:graphic"] as const) : drawn

	// A gradient a cell brings without a style that draws it (a page of another deck); no other fill reads back as it was.
	if (fill.kind === "gradient") {
		setProperty(changes, "table-cell", "fo:background-color", null)

		for (const kind of kinds) {
			const failed = odpResourceFill(changes, fill, context, kind)

			if (failed !== undefined) return failed
		}

		return undefined
	}

	if (fill.kind !== "solid") return refused("unsupported", `a ${fill.kind} cell fill`)

	const color = hexColor(fill.color)
	const alpha = alphaOf(fill.color)

	if (isRefused(color)) return color

	setProperty(changes, "table-cell", "fo:background-color", color)

	for (const kind of alpha === 100_000 ? drawn : kinds) {
		setProperty(changes, kind, "draw:fill", "solid")
		setProperty(changes, kind, "draw:fill-color", color)
		setProperty(changes, kind, "draw:opacity", percent(alpha / 1000))
		setProperty(changes, kind, "draw:opacity-name", null)
		setProperty(changes, kind, "draw:transparency", null)
	}

	return undefined
}

// A cell's properties but those that are what a cell without any draws.
export function visibleCellProps(props: TableCellProps | undefined): TableCellProps {
	const { borders, ...rest } = props ?? {}
	const lines = Object.entries(borders ?? {}).filter(([, line]) => line !== "none")

	return {
		...Object.fromEntries(Object.entries(rest).filter(([key, value]) => value !== PLAIN[key as keyof typeof PLAIN])),
		...(lines.length === 0 ? {} : { borders: Object.fromEntries(lines) })
	}
}

// The properties a cell is written with over the styles that give `given`: its own, and the plain value of each one it
// lacks that they draw.
function writtenProps(props: TableCellProps | undefined, given: readonly (TableCellProps | undefined)[]): TableCellProps | undefined {
	return given.reduce((held, style) => {
		const { borders, ...rest } = visibleCellProps(style)
		const lacks = Object.keys(rest).filter(key => held?.[key as keyof typeof rest] === undefined)
		const open = Object.keys(borders ?? {}).filter(side => held?.borders?.[side as keyof typeof borders] === undefined)

		if (lacks.length === 0 && open.length === 0) return held

		return {
			...held,
			...Object.fromEntries(lacks.map(key => [key, PLAIN[key as keyof typeof PLAIN]])),
			...(open.length === 0 ? {} : { borders: { ...held?.borders, ...Object.fromEntries(open.map(side => [side, "none"])) } })
		}
	}, props)
}

// Whether only a style of the file is sure to draw a fill as it is.
function heldByStyle(fill: FillProps | "none" | undefined): boolean {
	return fill !== undefined && fill !== "none" && fill.kind !== "solid"
}

// The properties elements a table-cell style states a cell's properties in (read/shapes.ts cellProps).
const CELL_KINDS = ["table-cell", "paragraph", "graphic", "loext:graphic"] as const

// The attributes of each property the style a cell is written over states (`before`) and the cell has differently now
// taken out: those the model does not state any more, and those in an element read before the one cellChanges writes.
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

// A cell's properties but its fill as table-cell style changes. `before`: what the style they change states.
function cellChanges(props: TableCellProps | undefined, before: TableCellProps | undefined): StyleChanges | Refused {
	const changes = styleChanges()

	if (before !== undefined) clearedCellChanges(changes, before, props ?? {})
	if (props === undefined) return changes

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
	const rotation = props.vert === undefined ? undefined : CELL_ROTATIONS.get(props.vert)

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

// Attributes a source style may give a text property in that the reader takes before the one it is written in.
const READ_FIRST: Readonly<Record<string, string>> = {
	latin: "style:font-name",
	ea: "style:font-name-asian",
	cs: "style:font-name-complex",
	fill: "style:use-window-font-color",
	lnSpc: "style:line-height-at-least"
}

// What a text property neither a style nor the deck's defaults give reads as; one without such a value (a font, a
// language) can only be left out.
const PLAIN_RUN: RunProps = {
	sz: 1800,
	b: false,
	i: false,
	u: "none",
	strike: "noStrike",
	baseline: 0,
	cap: "none",
	spc: 0
}
const PLAIN_PARAGRAPH: ParaProps = {
	algn: "l",
	marL: 0,
	marR: 0,
	indent: 0,
	lnSpc: { pct: 100_000 },
	spcBef: { pts: 0 },
	spcAft: { pts: 0 },
	rtl: false,
	tabs: []
}
const PLAIN_COLORS: Readonly<Record<string, ReadonlyMap<string, string>>> = {
	fill: new Map([["style:use-window-font-color", "true"]]),
	highlight: new Map([["fo:background-color", "transparent"]])
}

// The names of the properties two sets give other values.
function differing<T extends object>(want: T, held: T): (keyof T)[] {
	const keys = [...new Set([...Object.keys(want), ...Object.keys(held)])] as (keyof T)[]

	return keys.filter(key => !sameDigest(want[key], held[key]))
}

// The text defaults of a cell where they are not those its style and its template role give (its text came from another
// cell, or its style is no longer in the file). One ODF does not hold stays as the style has it: a cell's text defaults
// never keep its table from being saved. `inherited`: what of `held` a derived style still has where it leaves a property
// out, taken back by the value the deck's defaults give it, else by its plain one.
function textChanges(
	changes: StyleChanges,
	want: ListStyle | undefined,
	held: ListStyle | undefined,
	inherited: ListStyle | undefined,
	defaults: ListStyle
): void {
	const { defRPr: run = {}, ...own }: ParaProps = want?.levels[0] ?? {}
	const paragraph: ParaProps = own
	const { defRPr: heldRun = {}, ...heldParagraph }: ParaProps = held?.levels[0] ?? {}
	const inheritedParagraph: ParaProps = inherited?.levels[0] ?? {}
	const inheritedRun: RunProps = inheritedParagraph.defRPr ?? {}
	const { defRPr: plainRun = {}, ...plainParagraph }: ParaProps = defaults.levels[0] ?? {}
	const put = (
		kind: "paragraph" | "text",
		key: string,
		next: ReadonlyMap<string, string> | Refused,
		last: ReadonlyMap<string, string> | Refused
	): void => {
		if (isRefused(next)) return

		const first = READ_FIRST[key]

		if (first !== undefined) setProperty(changes, kind, first, null)
		if (!isRefused(last)) for (const name of last.keys()) if (!next.has(name)) setProperty(changes, kind, name, null)
		for (const [name, value] of next) setProperty(changes, kind, name, value)
	}

	for (const key of differing<RunProps>(run, heldRun)) {
		const plain = run[key] === undefined && inheritedRun[key] !== undefined

		put(
			"text",
			key,
			(plain && plainRun[key] === undefined ? PLAIN_COLORS[key] : undefined) ??
				runAttributes({ [key]: (plain ? { ...PLAIN_RUN, ...plainRun } : run)[key] }),
			runAttributes({ [key]: heldRun[key] })
		)
	}

	const keys = differing<ParaProps>(paragraph, heldParagraph)

	for (const key of keys) {
		// Off for every cell a style gives anything (read/text.ts levelStyle).
		if (key === "fontIndependentLineSpacing" || key === "tabs") continue

		const attributes = (props: ParaProps): ReadonlyMap<string, string> | Refused => {
			const out = paragraphAttributes(key === "marL" ? {} : { [key]: props[key] }, key === "marL" ? props.marL : undefined)

			return isRefused(out) ? out : out.attributes
		}

		const plain = paragraph[key] === undefined && inheritedParagraph[key] !== undefined

		put("paragraph", key, attributes(plain ? { ...PLAIN_PARAGRAPH, ...plainParagraph } : paragraph), attributes(heldParagraph))
	}

	// Tab stops are written from the margin.
	if (keys.includes("tabs") || (keys.includes("marL") && paragraph.tabs !== undefined)) {
		const {
			tabs = inheritedParagraph.tabs === undefined ? undefined : (plainParagraph.tabs ?? []),
			marL = inheritedParagraph.marL === undefined ? undefined : plainParagraph.marL
		} = paragraph
		const out = tabs === undefined ? undefined : paragraphAttributes({ tabs }, marL)

		if (!isRefused(out)) setChild(changes, "paragraph", "style:tab-stops", out?.tabs ?? null)
	}
}

// A source table's cell styles as the reader takes them.
class SourceTable {
	private readonly styles: OdpStyles
	private readonly fragment: Fragment
	// The table:table's own attributes.
	readonly attributes: ReadonlyMap<string, string>
	private readonly template: ReturnType<OdpContext["template"]>
	private readonly read = new Map<string, TableCellProps | undefined>()
	private readonly texts = new Map<string, ListStyle | undefined>()
	// The style of each cell element, one for each column a repeated one stands in.
	private readonly named: ReadonlyMap<number, readonly (string | undefined)[]>
	// The styles of its template's roles.
	private readonly roles: readonly (string | undefined)[]

	constructor(styles: OdpStyles, fragment: Fragment, node: number) {
		this.styles = styles
		this.fragment = fragment
		this.attributes = node < 0 ? new Map() : fragment.attributes(node)
		this.template = styles.env.context.template(this.attributes.get("table:template-name"))

		// A name no stylesheet has gives nothing.
		const known = (name: string | undefined): string | undefined =>
			name === undefined || styles.style("table-cell", name) === undefined ? undefined : name

		this.named = new Map(
			node < 0 ? [] : [...tableCellStyles(styles.env.context, fragment, node)].map(([cell, names]) => [cell, names.map(known)])
		)
		this.roles = styles.env.context.templateStyles(this.attributes.get("table:template-name")).map(known)
	}

	// The properties a cell style gives.
	props(style: string | undefined): TableCellProps | undefined {
		if (style === undefined) return undefined
		if (!this.read.has(style)) this.read.set(style, cellProps(this.styles.env.context, this.fragment, style))

		return this.read.get(style)
	}

	// The fill a cell of a style and a template role reads with.
	fill(style: string | undefined, role: string | undefined): FillProps | "none" | undefined {
		return this.props(style)?.fill ?? this.props(role)?.fill
	}

	// The kinds of graphic properties a fill is written in over `styles`: those one of them has a fill in, with
	// LibreOffice's own, which its reader takes first.
	drawn(styles: readonly (string | undefined)[]): readonly GraphicKind[] {
		const has = (kind: GraphicKind): boolean =>
			styles.some(
				style =>
					style !== undefined &&
					this.styles.env.context.ownProperties("table-cell", style, this.fragment.scope, kind).attributes.has("draw:fill")
			)

		return has("graphic") ? ["graphic", "loext:graphic"] : has("loext:graphic") ? ["loext:graphic"] : []
	}

	// The style each cell of the table is written over: the one its source element takes, else (a cell an insert or a
	// split made, or one an undo put back) the one of the table's that gives it its text defaults, of the same fill first,
	// or that draws a fill only a style holds. What it gives that the cell lacks is taken back (writtenProps).
	bases(table: TableModel): (string | undefined)[][] {
		const missing: [number, number][] = []
		const bases = table.rows.map((row, r) => {
			// The cells one repeated source cell stands for, counted.
			let last = -1
			let nth = 0

			return row.cells.map((cell, c) => {
				if (this.holds(cell)) {
					nth = cell.src.node === last ? nth + 1 : 0
					last = cell.src.node

					const role = this.role(table, r, c)
					const style = this.styleOf(cell, cell.src.node, nth, role)

					if (style !== undefined || sameDigest(cell.text.lstStyle, this.defaults(undefined, role))) {
						// A fill its template role gave it where it stood before is looked for too.
						if (heldByStyle(cell.props?.fill) && !sameDigest(cell.props?.fill, this.fill(style, role))) missing.push([r, c])

						return style
					}
				}

				missing.push([r, c])

				return undefined
			})
		})

		if (missing.length === 0) return bases

		// Those only cells taken out since had too, and the template's.
		const held = [...new Set([...[...this.named.values()].flat(), ...this.roles])].filter(style => style !== undefined)

		for (const [r, c] of missing) {
			const cell = table.rows[r]?.cells[c]
			const row = bases[r]

			if (cell === undefined || row === undefined) continue

			const fill = cell.props?.fill
			const role = this.role(table, r, c)
			const drawing = (style: string): boolean => sameDigest(fill, this.fill(style, role))
			const alike = held.filter(style => sameDigest(cell.text.lstStyle, this.defaults(style, role)))

			row[c] = alike.find(drawing) ?? (heldByStyle(fill) ? held.find(drawing) : undefined) ?? row[c] ?? alike[0]
		}

		return bases
	}

	// The text defaults the file gives a cell of a style and a template role.
	defaults(style: string | undefined, role: string | undefined): ListStyle | undefined {
		const key = `${style ?? ""}\u0000${role ?? ""}`

		if (!this.texts.has(key)) this.texts.set(key, cellTextDefaults(this.styles.env.context, this.fragment, role, style))

		return this.texts.get(key)
	}

	// The style a style derived from this one inherits from (OdpStyles.derived).
	parent(style: string | undefined): string | undefined {
		const found = style === undefined ? undefined : this.styles.style("table-cell", style)

		return found?.automatic === true ? found.parent : style
	}

	// The template role's style of a cell where the table now has it (table:table-template).
	role(table: TableModel, r: number, c: number): string | undefined {
		return this.template?.(r, table.rows.length, c, table.grid.length, table.flags)
	}

	private holds(cell: TableCell): cell is TableCell & { readonly src: { readonly node: number } } {
		return this.fragment.holds(cell.src)
	}

	// The style of the `nth` column a repeated cell stands in or, when columns before it were taken out, of the first
	// after it whose text defaults the cell has.
	private styleOf(cell: TableCell, node: number, nth: number, role: string | undefined): string | undefined {
		const names = (this.named.get(node) ?? []).slice(nth)

		return names.every(name => name === names[0])
			? names[0]
			: (names.find(name => sameDigest(this.defaults(name, role), cell.text.lstStyle)) ?? names[0])
	}
}

// The name of the style a cell is written with over `base`, undefined when it needs none.
function cellStyle(
	context: OdpEmitContext,
	styles: OdpStyles,
	cell: TableCell,
	source: SourceTable | undefined,
	base: string | undefined,
	role: string | undefined
): string | undefined | Refused {
	const props = source === undefined ? cell.props : writtenProps(cell.props, [source.props(source.parent(base)), source.props(role)])
	const changes = cellChanges(props, source?.props(base))

	if (isRefused(changes)) return changes

	const fill = props?.fill

	// A fill the style draws already stays as the style has it (a gradient, a hatch, a picture).
	if (fill !== undefined && !sameDigest(fill, source?.fill(base, role))) {
		const failed = fillChanges(changes, fill, source?.drawn([base, role]) ?? [], context)

		if (failed !== undefined) return failed
	}

	textChanges(
		changes,
		cell.text.lstStyle,
		source?.defaults(base, role),
		source?.defaults(source.parent(base), role),
		context.deck.defaultTextStyle
	)

	return changes.attributes.size === 0 && changes.children.size === 0 && base === undefined
		? undefined
		: styles.derived("table-cell", base, changes)
}

function cellXml(
	context: OdpEmitContext,
	styles: OdpStyles,
	slide: SlideNode,
	shape: ShapeNode,
	cell: TableCell,
	source: SourceTable | undefined,
	base: string | undefined,
	role: string | undefined
): string | Refused {
	const style = cellStyle(context, styles, cell, source, base, role)

	// A covered cell keeps the style a split gives back; one no style can hold never keeps its table from being saved.
	if (cell.hMerge === true || cell.vMerge === true) {
		const name = isRefused(style) ? base : style

		return `<table:covered-table-cell${name === undefined ? "" : ` table:style-name="${escapeAttribute(name)}"`}/>`
	}

	if (isRefused(style)) return style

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
	source?: SourceTable
): string | Refused {
	if (!(context.styles instanceof OdpStyles)) return refused("failed", "the save's styles")

	const styles = context.styles
	const kept = source?.attributes ?? new Map<string, string>()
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

	const bases = source?.bases(table)

	for (const [r, row] of table.rows.entries()) {
		const changes = styleChanges()

		setProperty(changes, "table-row", "style:row-height", cm(row.h))
		out +=
			row.h > 0
				? `<table:table-row table:style-name="${escapeAttribute(styles.derived("table-row", undefined, changes))}">`
				: "<table:table-row>"

		for (const [c, cell] of row.cells.entries()) {
			const markup = cellXml(context, styles, slide, shape, cell, source, bases?.[r]?.[c], source?.role(table, r, c))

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

		const markup = odpTableXml(context, request.slide, shape, table, new SourceTable(styles, fragment, tableNode))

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
