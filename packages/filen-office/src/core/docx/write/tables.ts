import type { Node } from "prosemirror-model"
import { NodeKind, decodeUtf8 } from "../../xml/index"
import { NO_SOURCE, NO_WRAPPERS, docxSchema, endsWithTable, type WrapperList } from "../edit/schema"
import {
	baseRowProps,
	baseTableProps,
	cellOverrides,
	gridWidths,
	previousGrid,
	propertySource,
	rowGrid,
	rowOverrides,
	sourceCellProps,
	sourceChanges,
	sourceRowProps,
	sourceTableGrid,
	sourceTableProps,
	tableMap,
	tableOverrides,
	unresolvedChange,
	type CellBorderOverrides,
	type CellOverrides,
	type RowOverrides,
	type ShadingTheme,
	type SourceResolution,
	type TableCellMargins,
	type TableMap,
	type TableOverrides,
	type TrackStamp
} from "../edit/tables/map"
import { DOCX_BORDER_STYLES, DOCX_THEME_COLORS } from "../edit/commands/formatting"
import type { DocxCellBorder } from "../edit/commands/tables"
import { MAIN, dataAttr, dataChildren, type ElementData } from "../edit/copies"
import { Item, Revision, RevisionFlag, type StoryPart } from "../model/index"
import { Ns } from "../model/namespaces"
import type { PropsStore, TableCellProps, TableLook, TableProps, TableRowProps } from "../props/index"
import { closeTag, copyNode, freshContainer, openTag, Out, spliceChildren } from "./markup"
import { closeSdtWrapper, openSourceSdt } from "./sdt"
import { refuseBlockMarks, src } from "./source"
import type { StoryWriting } from "./story"
import { DocxWriteError, integer, name as checkName } from "./values"

// Tables, rows and cells. What is as the source has it is copied as its bytes; what table commands changed
// is spliced into a copy of the source's property elements (w:tblPr, w:tblGrid, w:trPr, w:tcPr) in schema
// order, and new rows and cells start from the properties of the source row or cell they were modelled on.
// A cell's width in twips (w:tcW) is its `colwidth` once an edit set one; a grid a row outgrew grows with it
// (and the table's width in twips with its grid). A property change recorded while tracking is written as
// Word writes one (w:tblPrChange, w:tblGridChange, w:trPrChange, w:tcPrChange: the whole property element as
// it was before, ECMA-376 Part 1 §17.13.5.33-37); a source's own change accepted is left out, rejected puts
// the properties it holds back in place of the current ones.

const marks = docxSchema.marks

// Children of container properties a copy leaves out: tracked changes, whose ids are the original's.
const TRACKED_TABLE = ["tblPrChange", "tblGridChange"]
const TRACKED_ROW = ["ins", "del", "trPrChange", "tblPrExChange"]
const TRACKED_CELL = ["cellIns", "cellDel", "cellMerge", "tcPrChange"]
// CT_TblPrExBase: child order.
const EXCEPTION_PROPERTIES = [
	"tblW",
	"jc",
	"tblCellSpacing",
	"tblInd",
	"tblBorders",
	"shd",
	"tblLayout",
	"tblCellMar",
	"tblLook",
	"tblPrExChange"
]

// ECMA-376 Part 1 (Transitional) CT_TblPr, CT_TrPr and CT_TcPr: child order.
const TABLE_PROPERTIES = [
	"tblStyle",
	"tblpPr",
	"tblOverlap",
	"bidiVisual",
	"tblStyleRowBandSize",
	"tblStyleColBandSize",
	"tblW",
	"jc",
	"tblCellSpacing",
	"tblInd",
	"tblBorders",
	"shd",
	"tblLayout",
	"tblCellMar",
	"tblLook",
	"tblCaption",
	"tblDescription",
	"tblPrChange"
]
const ROW_PROPERTIES = [
	"cnfStyle",
	"divId",
	"gridBefore",
	"gridAfter",
	"wBefore",
	"wAfter",
	"cantSplit",
	"trHeight",
	"tblHeader",
	"tblCellSpacing",
	"jc",
	"hidden",
	"ins",
	"del",
	"trPrChange"
]
const CELL_PROPERTIES = [
	"cnfStyle",
	"tcW",
	"gridSpan",
	"hMerge",
	"vMerge",
	"tcBorders",
	"shd",
	"noWrap",
	"tcMar",
	"textDirection",
	"tcFitText",
	"vAlign",
	"hideMark",
	"headers",
	"cellIns",
	"cellDel",
	"cellMerge",
	"tcPrChange"
]

const JC = { start: "left", center: "center", end: "right" } as const
const FILL = /^(?:auto|[0-9A-F]{6})$/
// ST_ThemeColor values a command may give a fill.
const THEME_FILLS: ReadonlySet<string> = new Set(DOCX_THEME_COLORS)

// w:themeFill with its tint or shade (ST_UcharHexNumber).
function themeFill(theme: ShadingTheme): (readonly [string, string])[] {
	if (!THEME_FILLS.has(theme.theme)) throw new DocxWriteError("invalidValue", `w:themeFill: ${JSON.stringify(theme.theme)}`)
	if (theme.tint !== undefined && theme.shade !== undefined)
		throw new DocxWriteError("invalidValue", "A theme fill both tinted and shaded")

	const tone = (local: string, value: number | undefined): (readonly [string, string])[] => {
		if (value === undefined) return []

		integer(`w:${local}`, value, 0, 255)

		return [[local, value.toString(16).toUpperCase().padStart(2, "0")]]
	}

	return [["themeFill", theme.theme], ...tone("themeFillTint", theme.tint), ...tone("themeFillShade", theme.shade)]
}
// Grid column width of a new table without a grid (twips).
const NEW_COLUMN = 2000

function markup(write: (out: Out) => void): string {
	const out = new Out()

	write(out)

	return decodeUtf8(out.finish())
}

// A row's or cell's property element left with no child is left out (both optional: CT_Row, CT_Tc).
function unlessEmpty(element: string): string {
	return /^<([^\s/>]+)>\s*<\/\1>$/.test(element) ? "" : element
}

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
	return a === b || (a.length === b.length && a.every((value, k) => value === b[k]))
}

// Whether a table is as wide as `grid`, the one before a tracked change, once its tracked changes are taken back: a row
// is, and none is wider (as one a column was added to untracked since), but by cells merged since.
function fitsRecorded(table: Node, part: StoryPart, store: PropsStore, grid: readonly number[]): boolean {
	let fits = false

	for (let r = 0; r < table.childCount; r++) {
		const row = table.child(r)

		if (insertedAt(row)) continue

		const { width, reshaped } = recordedWidth(row, part, store)

		if (width > grid.length && !reshaped) return false
		if (width === grid.length) fits = true
	}

	return fits
}

function insertedAt(node: Node): boolean {
	return ((node.attrs["revision"] as number) & RevisionFlag.Inserted) !== 0
}

// The grid columns a row took before its tracked changes, the source's own or those recorded since: its cells without
// the inserted ones, the columns before and after them; whether a cell was merged or split since its record.
function recordedWidth(row: Node, part: StoryPart, store: PropsStore): { readonly width: number; readonly reshaped: boolean } {
	const now = rowGrid(part, store, row)
	const change = rowOverrides(row).change?.props
	const before = unresolvedChange(part, row, Revision.RowProperties)
		? sourceRowProps(part, store, src(row), true)
		: change === undefined
			? { gridBefore: now.before, gridAfter: now.after }
			: {
					gridBefore: change.gridBefore ?? baseRowProps(part, store, row).gridBefore,
					gridAfter: change.gridAfter ?? baseRowProps(part, store, row).gridAfter
				}
	let width = (before.gridBefore ?? 0) + (before.gridAfter ?? 0)
	let reshaped = false

	row.forEach(cell => {
		if (insertedAt(cell)) return

		const record = cellOverrides(cell).change
		const span = cell.attrs["colspan"] as number

		reshaped ||= record?.reshaped === true
		width += unresolvedChange(part, cell, Revision.CellProperties)
			? (sourceCellProps(part, store, src(cell), true).gridSpan ?? 1)
			: record?.reshaped === true
				? span
				: (record?.colspan ?? span)
	})

	return { width, reshaped }
}

// A w:tblGrid of `grid`, with the w:tblGridChange of a grid change recorded while tracking.
function gridMarkup(w: StoryWriting, grid: readonly number[], change?: { readonly grid: readonly number[] }): string {
	const names = w.names
	const columns = (widths: readonly number[]): string => {
		for (const width of widths) integer("w:gridCol w", width, 0)

		return widths.map(width => names.empty("gridCol", [["w", String(width)]])).join("")
	}
	const recorded =
		change === undefined
			? ""
			: `<${names.el("tblGridChange")} ${names.attr("id")}="${String(w.env.nextRevisionId())}"><${names.el("tblGrid")}>${columns(change.grid)}</${names.el("tblGrid")}></${names.el("tblGridChange")}>`

	return `<${names.el("tblGrid")}>${columns(grid)}${recorded}</${names.el("tblGrid")}>`
}

// ---- row- and cell-level wrappers ------------------------------------------------------------------------

// What opens and closes the content controls and custom XML elements around a container's rows or cells (their
// `wrappers`) as writeChildren writes them: those of the previous child that the next one does not share are
// closed, the next one's others opened. A source control opened again (its rows no longer together) has no w:id.
function wrapping(w: StoryWriting): (out: Out, child: Node | null) => void {
	const open: number[] = []

	return (out, child) => {
		const wanted = child === null ? NO_WRAPPERS : ((child.attrs["wrappers"] as WrapperList | undefined) ?? NO_WRAPPERS)

		if (open.length === 0 && wanted.length === 0) return

		let common = 0

		while (common < open.length && common < wanted.length && open[common] === wanted[common]) common++

		while (open.length > common) {
			const item = open.pop()

			if (item !== undefined) closeWrapper(w, out, item)
		}

		for (let k = common; k < wanted.length; k++) {
			const item = wanted[k] ?? NO_SOURCE

			openWrapper(w, out, item)
			open.push(item)
		}
	}
}

function openWrapper(w: StoryWriting, out: Out, item: number): void {
	const part = w.part
	const again = w.openedWrappers.has(item)

	w.openedWrappers.add(item)

	switch (part.kinds[item]) {
		case Item.Sdt:
			openSourceSdt(w, out, item, null, again)

			return
		case Item.CustomXml: {
			openTag(out, part.document, part.node(item))

			const properties = part.aux[item] ?? -1

			if (properties >= 0) w.copyNode(out, properties)

			return
		}
		default:
			throw new DocxWriteError("missingSource", "A table row or cell wrapper without its source")
	}
}

function closeWrapper(w: StoryWriting, out: Out, item: number): void {
	const part = w.part

	if (part.kinds[item] === Item.Sdt) closeSdtWrapper(w, out, item)
	else closeTag(out, part.document, part.node(item))
}

// ---- tracked property changes ---------------------------------------------------------------------------

// A w:tblPrChange / w:trPrChange / w:tcPrChange the editor recorded: its stamp and the property element as it
// was before (`previous`, markup).
function changeElement(w: StoryWriting, local: string, stamp: TrackStamp, previous: string): string {
	if (stamp.author === "") throw new DocxWriteError("missingSource", `A tracked ${local} without an author`)

	checkName(`w:${local} author`, stamp.author)

	const open = w.names.empty(local, [
		["id", String(w.env.nextRevisionId())],
		["author", stamp.author],
		["date", stamp.date]
	])

	return `${open.slice(0, -2)}>${previous}</${w.names.el(local)}>`
}

// The W children of source element `node` by local name.
function childrenOf(w: StoryWriting, node: number): Map<string, number[]> {
	const out = new Map<string, number[]>()
	const reader = w.part.reader
	const document = w.part.document

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		if (reader.group(child) !== Ns.W) continue

		const local = document.localName(child)
		const list = out.get(local)

		if (list === undefined) out.set(local, [child])
		else list.push(child)
	}

	return out
}

// What a source property element (`container`: w:tblPr, w:trPr, w:tblPrEx, w:tcPr) becomes once the source's
// own tracked change in it (`local`, holding the element before it as `inner`) is resolved: accepted, the
// change leaves; rejected, the children it holds replace the others (the tracked ones, `kept`, stay). `also`:
// further records the resolution takes out (w:cellMerge).
function resolvedChanges(
	w: StoryWriting,
	container: number,
	local: string,
	inner: string,
	resolution: SourceResolution | undefined,
	kept: readonly string[],
	also: readonly string[] = []
): Map<string, string> {
	const changes = new Map<string, string>()

	if (resolution === undefined || container < 0) return changes

	for (const name of [local, ...also]) changes.set(name, "")

	if (resolution === "accepted") return changes

	const change = childrenOf(w, container).get(local)?.[0]
	const previous = change === undefined ? undefined : childrenOf(w, change).get(inner)?.[0]

	if (previous === undefined) return changes

	const now = childrenOf(w, container)
	const before = childrenOf(w, previous)
	const document = w.part.document

	for (const name of now.keys()) if (!kept.includes(name) && !before.has(name)) changes.set(name, "")

	for (const [name, nodes] of before) {
		if (kept.includes(name)) continue

		changes.set(
			name,
			markup(out => nodes.forEach(node => copyNode(out, document, node)))
		)
	}

	return changes
}

// CT_TblBorders, CT_TcBorders, CT_TblCellMar, CT_TcMar: child order.
const SIDES = ["top", "start", "left", "bottom", "end", "right", "insideH", "insideV", "tl2br", "tr2bl"]
const NESTED: ReadonlySet<string> = new Set(["tblBorders", "tcBorders", "tblCellMar", "tcMar"])

// A copy of source element `node` with its WordprocessingML children in schema order (`order`), or undefined when
// they are in it already.
function inOrder(w: StoryWriting, node: number, order: readonly string[]): string | undefined {
	const document = w.part.document
	const reader = w.part.reader
	const children: { node: number; rank: number }[] = []
	let previous = -1
	let disordered = false

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		const index = reader.group(child) === Ns.W ? order.indexOf(document.localName(child)) : -1
		const rank = index < 0 ? order.length : index

		disordered ||= rank < previous
		previous = rank
		children.push({ node: child, rank })
	}

	if (!disordered) return undefined

	children.sort((a, b) => a.rank - b.rank)

	return markup(out => {
		openTag(out, document, node)

		for (const child of children) copyNode(out, document, child.node)

		closeTag(out, document, node)
	})
}

// The property element as it was before a change recorded while tracking: the base element (`container`, or
// a new one) with `changes`, without what carries ids (`tracked`). Its copies of the base's children are in
// schema order (Word writes the record from its own model; a source out of order is not copied into it so).
function previousElement(
	w: StoryWriting,
	container: number,
	local: string,
	changes: Map<string, string>,
	tracked: readonly string[],
	order: readonly string[]
): string {
	strip(changes, tracked)

	if (container >= 0) {
		for (const [name, nodes] of childrenOf(w, container)) {
			if (!NESTED.has(name) || changes.has(name)) continue

			const node = nodes[0]
			const ordered = node === undefined ? undefined : inOrder(w, node, SIDES)

			if (ordered !== undefined) changes.set(name, ordered)
		}

		return markup(sub => spliceChildren(sub, w.part.reader, container, changes, order))
	}

	const fresh = freshContainer(w.names, local, changes, order)

	return fresh === "" ? w.names.empty(local) : fresh
}

// A w:ins / w:del / w:cellIns / w:cellDel recording a change the editor tracked.
function trackElement(w: StoryWriting, local: string, stamp: TrackStamp | undefined): string {
	const author = stamp?.author ?? w.env.context.identity.author

	if (author === undefined || author === "") throw new DocxWriteError("missingSource", `A tracked ${local} without an author`)

	checkName(`w:${local} author`, author)

	return w.names.empty(local, [
		["id", String(w.env.nextRevisionId())],
		["author", author],
		["date", stamp?.date]
	])
}

// The tracked insertion and deletion children (`locals`) where the revision bits differ from what the
// source has (`had`). A copy (`owned` false) whose record stayed with its original is no tracked change, as a
// copy of the source's leaves its tracked children out: records are written from stamps, never invented.
function trackChanges(
	w: StoryWriting,
	changes: Map<string, string>,
	bits: number,
	had: number,
	locals: readonly [string, string],
	stamps: { readonly ins?: TrackStamp; readonly del?: TrackStamp },
	owned: boolean
): void {
	const flags = [RevisionFlag.Inserted, RevisionFlag.Deleted] as const

	flags.forEach((flag, k) => {
		const local = locals[k] as string
		const want = (bits & flag) !== 0
		const stamp = k === 0 ? stamps.ins : stamps.del

		if (want === ((had & flag) !== 0)) return
		if (want && !owned && stamp === undefined) return

		changes.set(local, want ? trackElement(w, local, stamp) : "")
	})
}

// What a command recorded must be what the writer knows: anything else refuses the save rather than being
// left out.
// What a change record keeps of the properties before it.
const TABLE_PROPS = new Set(["align", "width", "borders", "look", "layout", "cellMargins", "styleOptions"])
const ROW_PROPS = new Set(["header", "gridBefore", "gridAfter", "height", "cantSplit"])
const CELL_PROPS = new Set(["shading", "shadingTheme", "vAlign", "borders", "textDirection", "autoWidth", "margins"])
const RECORDS = ["from", "copy", "change", "source"]
const TABLE_KEYS = new Set([...RECORDS, ...TABLE_PROPS, "gridChange"])
const ROW_KEYS = new Set([...RECORDS, ...ROW_PROPS, "ins", "del"])
const CELL_KEYS = new Set([...RECORDS, ...CELL_PROPS, "ins", "del"])
const V_ALIGN = new Set(["top", "center", "bottom"])
const TEXT_DIRECTIONS = new Set(["lrTb", "tbRl", "btLr"])
const BORDER_STYLES: ReadonlySet<string> = new Set(DOCX_BORDER_STYLES)
const BORDER_COLOR = /^(?:auto|[0-9A-F]{6})$/
const LOOK_BITS: readonly (readonly [keyof TableLook, number])[] = [
	["firstRow", 0x0020],
	["lastRow", 0x0040],
	["firstColumn", 0x0080],
	["lastColumn", 0x0100],
	["noHBand", 0x0200],
	["noVBand", 0x0400]
]

function checkKeys(value: object, known: ReadonlySet<string>, what: string): void {
	for (const key of Object.keys(value))
		if (!known.has(key)) throw new DocxWriteError("unsupported", `A ${what} change the writer does not know: ${key}`)
}

function checkStamp(stamp: TrackStamp | undefined): void {
	if (stamp === undefined) return
	if (typeof stamp.author !== "string" || (stamp.date !== undefined && typeof stamp.date !== "string"))
		throw new DocxWriteError("invalidValue", "A tracked change stamp is not valid")
}

// A change record and a source resolution as the writer knows them.
function checkRecord(
	value: { readonly change?: TrackStamp & { readonly props?: object }; readonly source?: string },
	known: ReadonlySet<string>,
	what: string
): void {
	if (value.source !== undefined && value.source !== "accepted" && value.source !== "rejected")
		throw new DocxWriteError("invalidValue", `A ${what} change resolution: ${JSON.stringify(value.source)}`)

	if (value.change === undefined) return

	checkStamp(value.change)

	if (typeof value.change.props !== "object" || value.change.props === null)
		throw new DocxWriteError("invalidValue", `A tracked ${what} change without the properties before it`)

	checkKeys(value.change.props, known, `${what} property`)
}

// CT_OnOff children of w:trPr and w:tcPr. The Open XML SDK takes only "on"/"off" for most of them (Office's
// ST_OnOffOnly), while Word writes neither (ECMA-376 Part 1 §22.9.2.7, MS-OI29500 2.1.1744): what every reader
// takes is a bare element for on, and no element for off (each is off by default).
const SWITCHES: ReadonlySet<string> = new Set(["cantSplit", "tblHeader", "hidden", "noWrap", "tcFitText", "hideMark"])
const OFF: ReadonlySet<string> = new Set(["0", "false", "off"])

// Switch `local` of value `value` as a bare element, or "" when it is off.
function switchMarkup(w: StoryWriting, local: string, value: string): string {
	return OFF.has(value) ? "" : w.names.empty(local)
}

// The children of the properties of another part's table, row or cell a copy keeps (its overrides' `copy`), as
// markup of this part by local name, its switches without a value.
function copiedProperties(w: StoryWriting, data: ElementData | undefined): Map<string, string> {
	if (data === undefined) return new Map()

	const out = dataChildren(w.part, w.names.w, data)

	for (const child of data.children) {
		const value = child.uri === MAIN && SWITCHES.has(child.name) ? dataAttr(child, "val") : undefined

		if (value !== undefined) out.set(child.name, switchMarkup(w, child.name, value))
	}

	return out
}

// What a row or cell made from a source one changes in the source's property element (`container`) to write
// only what its schema allows (`order`): WordprocessingML children it does not have go, and a switch with a
// value becomes a bare element (on) or goes (off). The source keeps its bytes.
function schemaFixes(w: StoryWriting, container: number, order: readonly string[], changes: Map<string, string>): void {
	if (container < 0) return

	const part = w.part
	const document = part.document
	const reader = part.reader

	for (let child = document.firstChild(container); child >= 0; child = document.nextSibling(child)) {
		if (document.kinds[child] !== NodeKind.Element || reader.group(child) !== Ns.W) continue

		const local = document.localName(child)

		if (changes.has(local)) continue

		if (!order.includes(local)) {
			changes.set(local, "")

			continue
		}

		if (!SWITCHES.has(local)) continue

		const value = reader.attr(child, Ns.W, "val")

		if (value !== undefined) changes.set(local, switchMarkup(w, local, value))
	}
}

// Children a copy leaves out, unless a change sets them.
function strip(changes: Map<string, string>, locals: readonly string[]): void {
	for (const local of locals) if (!changes.has(local)) changes.set(local, "")
}

// ---- tables ---------------------------------------------------------------------------------------------

// The w:tblPr children table commands set: style `styleId` (`baseStyle` the base element's), `overrides`, and
// the width in twips a changed grid gives a table whose width is in twips (`width`: the base's).
function tableChanges(
	w: StoryWriting,
	styleId: string | null,
	baseStyle: string | null,
	overrides: TableOverrides,
	width: TableProps["width"],
	grid: readonly number[],
	gridChanged: boolean,
	fresh: boolean
): Map<string, string> {
	const names = w.names

	checkKeys(overrides, TABLE_KEYS, "table")

	if (overrides.align !== undefined && !(overrides.align in JC))
		throw new DocxWriteError("invalidValue", `w:jc: ${JSON.stringify(overrides.align)}`)
	if (
		overrides.width !== undefined &&
		overrides.width.type !== "dxa" &&
		overrides.width.type !== "pct" &&
		overrides.width.type !== "auto"
	)
		throw new DocxWriteError("invalidValue", `w:tblW type: ${JSON.stringify(overrides.width.type)}`)
	const changes = new Map<string, string>()

	if (styleId !== baseStyle) {
		if (styleId !== null) checkName("w:tblStyle", styleId)

		changes.set("tblStyle", styleId === null ? "" : names.val("tblStyle", styleId))
	}

	if (overrides.width !== undefined) {
		integer("w:tblW w", overrides.width.value, 0)
		changes.set(
			"tblW",
			names.empty("tblW", [
				["w", String(overrides.width.value)],
				["type", overrides.width.type]
			])
		)
	} else if (fresh) {
		changes.set(
			"tblW",
			names.empty("tblW", [
				["w", "0"],
				["type", "auto"]
			])
		)
	} else if (gridChanged && width?.type === "dxa" && grid.some(value => value > 0)) {
		changes.set(
			"tblW",
			names.empty("tblW", [
				["w", String(grid.reduce((sum, value) => sum + value, 0))],
				["type", "dxa"]
			])
		)
	}

	if (overrides.align !== undefined) changes.set("jc", names.val("jc", JC[overrides.align]))

	if (overrides.borders === true) {
		const side = (local: string): string =>
			names.empty(local, [
				["val", "single"],
				["sz", "4"],
				["space", "0"],
				["color", "auto"]
			])

		changes.set(
			"tblBorders",
			`<${names.el("tblBorders")}>${["top", "left", "bottom", "right", "insideH", "insideV"].map(side).join("")}</${names.el("tblBorders")}>`
		)
	}

	if (overrides.layout !== undefined) {
		if (overrides.layout !== "fixed" && overrides.layout !== "autofit")
			throw new DocxWriteError("invalidValue", `w:tblLayout: ${JSON.stringify(overrides.layout)}`)

		changes.set("tblLayout", names.empty("tblLayout", [["type", overrides.layout]]))
	}

	if (overrides.cellMargins !== undefined) changes.set("tblCellMar", marginsElement(w, "tblCellMar", overrides.cellMargins))

	if (overrides.styleOptions !== undefined) {
		const look = overrides.styleOptions
		let mask = 0

		for (const [key, bit] of LOOK_BITS) {
			if (typeof look[key] !== "boolean") throw new DocxWriteError("invalidValue", `w:tblLook ${key}`)
			if (look[key]) mask |= bit
		}

		// Both forms, as Word writes them: the attributes, and the hex mask readers before Word 2010 take.
		changes.set(
			"tblLook",
			names.empty("tblLook", [
				["val", mask.toString(16).toUpperCase().padStart(4, "0")],
				...LOOK_BITS.map(([key]) => [key, look[key] ? "1" : "0"] as const)
			])
		)
	} else if (overrides.look === true) {
		changes.set(
			"tblLook",
			names.empty("tblLook", [
				["val", "04A0"],
				["firstRow", "1"],
				["lastRow", "0"],
				["firstColumn", "1"],
				["lastColumn", "0"],
				["noHBand", "0"],
				["noVBand", "1"]
			])
		)
	}

	return changes
}

// What the w:tblPr of a table becomes: the source's resolution (`base`), the commands' changes, and a change
// recorded while tracking (`baseGrid`: the grid the base element goes with).
function tableProperties(
	w: StoryWriting,
	node: Node,
	tblPr: number,
	base: Map<string, string>,
	baseStyle: string | null,
	props: TableProps,
	baseGrid: readonly number[],
	grid: readonly number[],
	fresh: boolean
): Map<string, string> {
	const overrides = tableOverrides(node)
	const gridChanged = !sameNumbers(grid, baseGrid)
	const styleId = node.attrs["styleId"] as string | null

	checkRecord(overrides, TABLE_PROPS, "table")
	checkStamp(overrides.gridChange)

	if (overrides.gridChange !== undefined && !Array.isArray(overrides.gridChange.grid))
		throw new DocxWriteError("invalidValue", "A tracked grid change without the grid before it")

	const changes = new Map([...base, ...tableChanges(w, styleId, baseStyle, overrides, props.width, grid, gridChanged, fresh)])
	const change = overrides.change

	if (change !== undefined) {
		const before = overrides.gridChange?.grid ?? grid
		const previous = new Map([
			...base,
			...tableChanges(w, change.styleId, baseStyle, change.props, props.width, before, !sameNumbers(before, baseGrid), fresh)
		])

		if (tblPr < 0 && !fresh && !previous.has("tblW")) previous.set("tblW", autoWidth(w))

		changes.set(
			"tblPrChange",
			changeElement(w, "tblPrChange", change, previousElement(w, tblPr, "tblPr", previous, TRACKED_TABLE, TABLE_PROPERTIES))
		)
	}

	return changes
}

// The w:tblW Word gives a table without one.
function autoWidth(w: StoryWriting): string {
	return w.names.empty("tblW", [
		["w", "0"],
		["type", "auto"]
	])
}

// Rows of `map` wider than `columns` grid columns.
function wideRows(map: TableMap, columns: number): number {
	let count = 0

	for (let r = 0; r < map.height; r++) if (map.row(r).end + map.row(r).after > columns) count++

	return count
}

// The grid as written: as wide as the table's rows need when one outgrew it. A table whose grid and rows
// wider than it are as the story was opened keeps its grid.
function fittedGrid(map: TableMap, original: TableMap | undefined): readonly number[] {
	const grid = map.grid
	const columns = map.width

	if (columns <= grid.length) return grid
	if (original !== undefined && sameNumbers(grid, original.grid) && wideRows(map, grid.length) <= wideRows(original, grid.length))
		return grid
	if (grid.length === 0) return Array.from({ length: columns }, () => NEW_COLUMN)

	const average = Math.round(grid.reduce((sum, value) => sum + value, 0) / grid.length)

	return [...grid, ...Array.from({ length: columns - grid.length }, () => average)]
}

export function* writeTable(w: StoryWriting, out: Out, node: Node): Generator<void, void> {
	const part = w.part
	const document = part.document
	const names = w.names
	const item = src(node)
	const store = w.env.context.store
	const overrides = tableOverrides(node)

	if (item === NO_SOURCE || part.kinds[item] !== Item.Table) {
		const grid = fittedGrid(tableMap(node, part, store), undefined)
		const model = propertySource(part, node, Item.Table)

		if (model === NO_SOURCE) {
			// A copy of another part's table starts from its properties, which go with the grid it was copied with: one
			// widened for its rows only (fittedGrid) is no edit.
			const copied = overrides.copy
			const props = baseTableProps(part, store, node)
			const baseGrid =
				copied === undefined ? [] : sameNumbers(node.attrs["grid"] as readonly number[], copied.grid) ? grid : copied.grid
			const changes = tableProperties(
				w,
				node,
				-1,
				copiedProperties(w, copied),
				props.styleId ?? null,
				props,
				baseGrid,
				grid,
				copied === undefined
			)

			if (copied !== undefined && !changes.has("tblW")) changes.set("tblW", autoWidth(w))

			out.text(
				`<${names.el("tbl")}>${freshContainer(names, "tblPr", changes, TABLE_PROPERTIES)}${gridMarkup(w, grid, overrides.gridChange)}`
			)
		} else {
			// A new table modelled on a source one (a copy): that table's properties without its tracked change, as
			// resolving it left them.
			const modelRow = part.aux[model] ?? -1
			const modelPr = part.tables.tblPr[modelRow] ?? -1
			const props = baseTableProps(part, store, node)
			const modelGrid = sourceTableGrid(part, model, overrides.source === "rejected")
			const base = resolvedChanges(w, modelPr, "tblPrChange", "tblPr", overrides.source, [])
			const changes = tableProperties(w, node, modelPr, base, props.styleId ?? null, props, modelGrid, grid, false)

			out.text(`<${names.el("tbl")}>`)

			if (changes.size === 0 && modelPr >= 0) {
				w.copyProperties(out, [modelPr], TRACKED_TABLE)
			} else {
				strip(changes, ["tblPrChange"])
				out.text(
					modelPr >= 0
						? markup(sub => spliceChildren(sub, part.reader, modelPr, changes, TABLE_PROPERTIES))
						: freshContainer(names, "tblPr", new Map([["tblW", autoWidth(w)], ...changes]), TABLE_PROPERTIES)
				)
			}

			out.text(gridMarkup(w, grid, overrides.gridChange))
		}

		yield* w.writeChildren(out, node, NO_SOURCE, (row, rowOut) => writeRow(w, rowOut, row, gridBefore(node)), undefined, wrapping(w))
		out.text(`</${names.el("tbl")}>`)

		return
	}

	const row = part.aux[item] ?? -1
	const tblPr = part.tables.tblPr[row] ?? -1
	const tblGrid = part.tables.tblGrid[row] ?? -1
	const original = w.original(node)
	const resolution = overrides.source
	const rejected = resolution === "rejected"
	const props = sourceTableProps(part, store, item, rejected)
	const sourceStyle = rejected || original === undefined ? (props.styleId ?? null) : (original.attrs["styleId"] as string | null)
	const written = fittedGrid(tableMap(node, part, store), original === undefined ? undefined : tableMap(original, part, store))
	const fileGrid = (original?.attrs["grid"] as readonly number[] | undefined) ?? gridWidths(part, tblGrid)
	const gridRecord = sourceChanges(part, item).get(Revision.TableGrid)
	// The grid the properties go with: the one before the source's change once that was rejected.
	const baseGrid = (rejected ? previousGrid(part, gridRecord) : undefined) ?? fileGrid
	// Written anew: changed, with a change recorded, or without the source's change once that was resolved.
	const gridWritten =
		!sameNumbers(written, fileGrid) || overrides.gridChange !== undefined || (resolution !== undefined && gridRecord !== undefined)
	// The source's own record of the grid stays with one changed again.
	const recorded = resolution === undefined ? previousGrid(part, gridRecord) : undefined
	const gridChange =
		overrides.gridChange ?? (recorded !== undefined && fitsRecorded(node, part, store, recorded) ? { grid: recorded } : undefined)
	const base = resolvedChanges(w, tblPr, "tblPrChange", "tblPr", resolution, [])
	const changes = tableProperties(w, node, tblPr, base, sourceStyle, props, baseGrid, written, false)
	const tblPrMarkup = (): string =>
		tblPr >= 0
			? markup(sub => spliceChildren(sub, part.reader, tblPr, changes, TABLE_PROPERTIES))
			: freshContainer(names, "tblPr", new Map([["tblW", autoWidth(w)], ...changes]), TABLE_PROPERTIES)

	if (!w.owns(node)) {
		// A second table from one source (a split, a move of part of it): its own properties, no ids.
		out.text(`<${names.el("tbl")}>`)

		if (changes.size === 0) {
			w.copyProperties(out, [tblPr], TRACKED_TABLE)
		} else {
			strip(changes, ["tblPrChange"])
			out.text(tblPrMarkup())
		}

		if (!gridWritten && tblGrid >= 0) w.copyProperties(out, [tblGrid], TRACKED_TABLE)
		else out.text(gridMarkup(w, written, overrides.gridChange))

		yield* w.writeChildren(
			out,
			node,
			NO_SOURCE,
			(child, rowOut) => writeRow(w, rowOut, child, gridBefore(node)),
			undefined,
			wrapping(w)
		)
		out.text(`</${names.el("tbl")}>`)

		return
	}

	const element = part.node(item)

	openTag(out, document, element)

	let from = document.openEnd(element)

	if (tblPr < 0 && changes.size > 0) out.text(tblPrMarkup())

	for (const property of [tblPr, tblGrid].sort((a, b) => a - b)) {
		if (property < 0) continue

		if (property === tblPr && changes.size > 0) out.text(tblPrMarkup())
		else if (property === tblGrid && gridWritten) out.text(gridMarkup(w, written, gridChange))
		else w.copyWhole(out, property)

		from = document.end(property)
	}

	if (tblGrid < 0 && gridWritten) out.text(gridMarkup(w, written, overrides.gridChange))

	yield* w.writeChildren(
		out,
		node,
		item,
		(child, rowOut) => writeRow(w, rowOut, child, gridBefore(node)),
		{ from, to: document.contentEnd(element), tail: [] },
		wrapping(w)
	)
	closeTag(out, document, element)
}

// The grid a table's recorded changes were made against: the one before its recorded grid change.
function gridBefore(table: Node): readonly number[] {
	return tableOverrides(table).gridChange?.grid ?? (table.attrs["grid"] as readonly number[])
}

// ---- rows -----------------------------------------------------------------------------------------------

// The w:trPr children row commands set (`props`: the base element's).
function rowChanges(w: StoryWriting, overrides: RowOverrides, props: TableRowProps): Map<string, string> {
	const names = w.names
	const changes = new Map<string, string>()

	if (overrides.header !== undefined && typeof overrides.header !== "boolean") throw new DocxWriteError("invalidValue", "w:tblHeader")
	if (overrides.header !== undefined && overrides.header !== (props.header ?? false))
		changes.set("tblHeader", overrides.header ? names.empty("tblHeader") : "")

	for (const [local, width] of [
		["gridBefore", "wBefore"],
		["gridAfter", "wAfter"]
	] as const) {
		const value = overrides[local]

		if (value === undefined || value === (props[local] ?? 0)) continue

		integer(`w:${local}`, value, 0)
		changes.set(local, value > 0 ? names.val(local, String(value)) : "")
		// Its width was the old columns'.
		changes.set(width, "")
	}

	if (overrides.cantSplit !== undefined) {
		if (typeof overrides.cantSplit !== "boolean") throw new DocxWriteError("invalidValue", "w:cantSplit")
		if (overrides.cantSplit !== (props.cantSplit ?? false))
			changes.set("cantSplit", overrides.cantSplit ? names.empty("cantSplit") : "")
	}

	const height = overrides.height

	if (height === null) {
		if (props.height !== undefined) changes.set("trHeight", "")
	} else if (height !== undefined) {
		if (height.rule !== "atLeast" && height.rule !== "exact") throw new DocxWriteError("invalidValue", "w:trHeight hRule")

		integer("w:trHeight val", height.value, 1)

		if (props.height?.value !== height.value || props.height.rule !== height.rule)
			changes.set(
				"trHeight",
				// "atLeast" is the default rule (§17.4.81), which Word leaves out.
				names.empty("trHeight", [
					["val", String(height.value)],
					["hRule", height.rule === "exact" ? "exact" : undefined]
				])
			)
	}

	return changes
}

function* writeRow(w: StoryWriting, out: Out, node: Node, grid: readonly number[]): Generator<void, void> {
	refuseBlockMarks(node, marks.row_props)

	const part = w.part
	const document = part.document
	const names = w.names
	const overrides = rowOverrides(node)
	const own = src(node)
	const owned = own !== NO_SOURCE && part.kinds[own] === Item.Row && w.owns(node)
	const model = propertySource(part, node, Item.Row)
	const modelRow = model === NO_SOURCE ? -1 : (part.aux[model] ?? -1)
	const trPr = modelRow < 0 ? -1 : (part.rows.trPr[modelRow] ?? -1)
	const tblPrEx = modelRow < 0 ? -1 : (part.rows.tblPrEx[modelRow] ?? -1)
	const resolution = overrides.source
	const props = baseRowProps(part, w.env.context.store, node)

	checkKeys(overrides, ROW_KEYS, "row")
	checkStamp(overrides.ins)
	checkStamp(overrides.del)
	checkRecord(overrides, ROW_PROPS, "row")

	const base =
		model === NO_SOURCE ? copiedProperties(w, overrides.copy) : resolvedChanges(w, trPr, "trPrChange", "trPr", resolution, TRACKED_ROW)
	const changes = new Map([...base, ...rowChanges(w, overrides, props)])

	trackChanges(
		w,
		changes,
		node.attrs["revision"] as number,
		owned ? (part.rows.revision[modelRow] ?? 0) : 0,
		["ins", "del"],
		overrides,
		owned
	)

	if (overrides.change !== undefined) {
		const previous = new Map([...base, ...rowChanges(w, overrides.change.props, props)])

		changes.set(
			"trPrChange",
			changeElement(w, "trPrChange", overrides.change, previousElement(w, trPr, "trPr", previous, TRACKED_ROW, ROW_PROPERTIES))
		)
	}

	if (!owned && model !== NO_SOURCE) schemaFixes(w, trPr, ROW_PROPERTIES, changes)

	const exceptions = resolvedChanges(w, tblPrEx, "tblPrExChange", "tblPrEx", resolution, [])
	const spans = reshapedSpans(w, node, grid)
	const cell = (child: Node, cellOut: Out): Generator<void, void> => writeCell(w, cellOut, child, spans?.get(child)?.shift())

	if (owned) {
		const element = part.node(own)

		openTag(out, document, element)

		// w:tblPrEx and w:trPr in the order the source has them (CT_Row puts tblPrEx first).
		let from = document.openEnd(element)

		for (const property of [trPr, tblPrEx].sort((a, b) => a - b)) {
			if (property < 0) continue

			if (property === trPr && changes.size > 0)
				out.text(unlessEmpty(markup(sub => spliceChildren(sub, part.reader, trPr, changes, ROW_PROPERTIES))))
			else if (property === tblPrEx && exceptions.size > 0)
				out.text(markup(sub => spliceChildren(sub, part.reader, tblPrEx, exceptions, EXCEPTION_PROPERTIES)))
			else w.copyWhole(out, property)

			from = document.end(property)
		}

		if (trPr < 0 && changes.size > 0) out.text(freshContainer(names, "trPr", changes, ROW_PROPERTIES))

		yield* w.writeChildren(out, node, own, cell, { from, to: document.contentEnd(element), tail: [] }, wrapping(w))
		closeTag(out, document, element)

		return
	}

	out.text(`<${names.el("tr")}>`)

	if (model !== NO_SOURCE && changes.size === 0 && exceptions.size === 0) {
		// A copy of a source row, or a new row modelled on one: its properties without tracked changes.
		w.copyProperties(out, [trPr, tblPrEx], TRACKED_ROW)
	} else if (model !== NO_SOURCE) {
		if (tblPrEx >= 0 && exceptions.size === 0) w.copyProperties(out, [tblPrEx], TRACKED_ROW)
		else if (tblPrEx >= 0) out.text(markup(sub => spliceChildren(sub, part.reader, tblPrEx, exceptions, EXCEPTION_PROPERTIES)))

		strip(changes, TRACKED_ROW)
		out.text(
			trPr >= 0
				? unlessEmpty(markup(sub => spliceChildren(sub, part.reader, trPr, changes, ROW_PROPERTIES)))
				: freshContainer(names, "trPr", changes, ROW_PROPERTIES)
		)
	} else {
		out.text(freshContainer(names, "trPr", changes, ROW_PROPERTIES))
	}

	yield* w.writeChildren(out, node, NO_SOURCE, cell, undefined, wrapping(w))
	out.text(`</${names.el("tr")}>`)
}

// ---- cells ----------------------------------------------------------------------------------------------

// For the cells of `row` merged or split since their recorded change: the width of the grid columns each spans
// in `grid` (the grid before), what rejecting the change gives it (in a queue per node: a row may hold one
// node twice). Undefined without such a cell.
function reshapedSpans(w: StoryWriting, row: Node, grid: readonly number[]): Map<Node, number[]> | undefined {
	let out: Map<Node, number[]> | undefined
	let column = rowGrid(w.part, w.env.context.store, row).before

	row.forEach(cell => {
		const span = Math.max(1, cell.attrs["colspan"] as number)

		if (cellOverrides(cell).change?.reshaped === true) {
			let width = 0

			for (let c = column; c < column + span; c++) width += grid[c] ?? 0

			out ??= new Map()
			out.set(cell, [...(out.get(cell) ?? []), width])
		}

		column += span
	})

	return out
}

function* writeCell(w: StoryWriting, out: Out, node: Node, spanned: number | undefined): Generator<void, void> {
	w.cells++

	try {
		yield* writeCellContent(w, out, node, spanned)
	} finally {
		w.cells--
	}
}

// The w:tcPr children cell commands set: the cell's span and merge against the base element's (`baseSpan`,
// `baseVMerge`), its width `colwidth` and `overrides` (`props`: the base element's).
function cellChanges(
	w: StoryWriting,
	node: Node,
	span: number,
	overrides: CellOverrides,
	colwidth: number | null,
	props: TableCellProps,
	baseSpan: number,
	baseVMerge: string | null,
	modelled: boolean,
	baseBorders: () => Map<string, string>
): Map<string, string> {
	const names = w.names
	const vMerge = node.attrs["vMerge"] as string | null
	const changes = new Map<string, string>()

	if (overrides.vAlign !== undefined && !V_ALIGN.has(overrides.vAlign))
		throw new DocxWriteError("invalidValue", `w:vAlign: ${JSON.stringify(overrides.vAlign)}`)

	if (modelled) for (const local of ["gridSpan", "vMerge", "hMerge"]) changes.set(local, "")

	if (span !== baseSpan) changes.set("gridSpan", span > 1 ? names.val("gridSpan", String(span)) : "")
	if (vMerge !== baseVMerge)
		changes.set("vMerge", vMerge === null ? "" : vMerge === "continue" ? names.empty("vMerge") : names.val("vMerge", "restart"))

	if (overrides.autoWidth !== undefined && typeof overrides.autoWidth !== "boolean") throw new DocxWriteError("invalidValue", "w:tcW")

	// A width an edit gave the cell (twips), else none when the column is sized by its content.
	if (colwidth === null && overrides.autoWidth === true) {
		if (props.width?.type !== "auto")
			changes.set(
				"tcW",
				names.empty("tcW", [
					["w", "0"],
					["type", "auto"]
				])
			)
	} else if (colwidth !== null && (props.width?.type !== "dxa" || props.width.value !== colwidth)) {
		integer("w:tcW w", colwidth, 0)
		changes.set(
			"tcW",
			names.empty("tcW", [
				["w", String(colwidth)],
				["type", "dxa"]
			])
		)
	}

	if (overrides.shading !== undefined) {
		const fill = overrides.shading ?? "auto"

		if (!FILL.test(fill)) throw new DocxWriteError("invalidValue", `w:shd fill: ${JSON.stringify(fill)} is not a valid value`)

		const theme = overrides.shading === null ? undefined : overrides.shadingTheme

		changes.set(
			"shd",
			names.empty("shd", [
				["val", "clear"],
				["color", "auto"],
				["fill", fill],
				// Word writes the theme colour next to the fill it computed (ECMA-376 Part 1 §17.3.5).
				...(theme === undefined ? [] : themeFill(theme))
			])
		)
	} else if (overrides.shadingTheme !== undefined) throw new DocxWriteError("invalidValue", "A theme fill without its fill")

	if (overrides.vAlign !== undefined) changes.set("vAlign", names.val("vAlign", overrides.vAlign))

	if (overrides.textDirection !== undefined) {
		if (!TEXT_DIRECTIONS.has(overrides.textDirection))
			throw new DocxWriteError("invalidValue", `w:textDirection: ${JSON.stringify(overrides.textDirection)}`)

		changes.set("textDirection", overrides.textDirection === "lrTb" ? "" : names.val("textDirection", overrides.textDirection))
	}

	if (overrides.borders !== undefined) changes.set("tcBorders", cellBorders(w, overrides.borders, baseBorders()))

	if (overrides.margins !== undefined)
		changes.set("tcMar", overrides.margins === null ? "" : marginsElement(w, "tcMar", overrides.margins))

	return changes
}

// A w:tblCellMar or w:tcMar of twips (CT_TcMar order: top, left, bottom, right).
function marginsElement(w: StoryWriting, local: string, margins: TableCellMargins): string {
	const names = w.names
	const side = (name: string, value: number): string => {
		integer(`w:${local} ${name}`, value, 0)

		return names.empty(name, [
			["w", String(value)],
			["type", "dxa"]
		])
	}

	return `<${names.el(local)}>${side("top", margins.top)}${side("left", margins.left)}${side("bottom", margins.bottom)}${side("right", margins.right)}</${names.el(local)}>`
}

// One side of w:tcBorders: a line, or none (w:val="nil", which hides the neighbouring cell's and the table's too).
function borderElement(w: StoryWriting, local: string, border: DocxCellBorder | null): string {
	if (border === null) return w.names.empty(local, [["val", "nil"]])
	if (!BORDER_STYLES.has(border.style)) throw new DocxWriteError("invalidValue", `w:${local} val: ${JSON.stringify(border.style)}`)
	if (!BORDER_COLOR.test(border.color)) throw new DocxWriteError("invalidValue", `w:${local} color: ${JSON.stringify(border.color)}`)

	integer(`w:${local} sz`, border.size, 2, 96)

	return w.names.empty(local, [
		["val", border.style],
		["sz", String(border.size)],
		["space", "0"],
		["color", border.color]
	])
}

// The sides of w:tcBorders a command left as they were, by local name: the source's or a copy's (`base`).
// CT_TcBorders order: top, start (left), bottom, end (right), insideH, insideV, tl2br, tr2bl.
function cellBorders(w: StoryWriting, sides: CellBorderOverrides, base: Map<string, string>): string {
	const keep = (...locals: string[]): string => locals.map(local => base.get(local) ?? "").join("")
	const side = (key: keyof CellBorderOverrides, local: string, ...aliases: string[]): string => {
		const value = sides[key]

		return value === undefined ? keep(local, ...aliases) : borderElement(w, local, value)
	}
	const inner =
		side("top", "top") +
		side("start", "left", "start") +
		side("bottom", "bottom") +
		side("end", "right", "end") +
		keep("insideH", "insideV", "tl2br", "tr2bl")

	return inner === "" ? "" : `<${w.names.el("tcBorders")}>${inner}</${w.names.el("tcBorders")}>`
}

// The children of the w:tcBorders a cell's properties start from, as markup by local name: its source's
// (`tcPr`: as before the source's own change once that was rejected), or a copy's.
function sourceBorders(w: StoryWriting, tcPr: number, rejected: boolean, copy: ElementData | undefined): Map<string, string> {
	const out = new Map<string, string>()

	if (tcPr >= 0) {
		const change = rejected ? childrenOf(w, tcPr).get("tcPrChange")?.[0] : undefined
		const container = (change === undefined ? undefined : childrenOf(w, change).get("tcPr")?.[0]) ?? tcPr
		const borders = childrenOf(w, container).get("tcBorders")?.[0]

		if (borders !== undefined)
			for (const [local, nodes] of childrenOf(w, borders))
				out.set(
					local,
					markup(sub => nodes.forEach(node => copyNode(sub, w.part.document, node)))
				)

		return out
	}

	const holder = copy?.children.find(child => child.uri === MAIN && child.name === "tcBorders")

	return holder === undefined ? out : dataChildren(w.part, w.names.w, holder)
}

function* writeCellContent(w: StoryWriting, out: Out, node: Node, spanned: number | undefined): Generator<void, void> {
	refuseBlockMarks(node, marks.cell_props)

	const part = w.part
	const document = part.document
	const names = w.names
	// Word wants a cell to end with a paragraph, which a table as its last block would not.
	const endsWithParagraph = !endsWithTable(node)
	const overrides = cellOverrides(node)
	const own = src(node)
	const isSource = own !== NO_SOURCE && part.kinds[own] === Item.Cell
	const owned = isSource && w.owns(node)
	const model = propertySource(part, node, Item.Cell)
	const modelRow = model === NO_SOURCE ? -1 : (part.aux[model] ?? -1)
	const tcPr = modelRow < 0 ? -1 : (part.cells.tcPr[modelRow] ?? -1)
	const resolution = overrides.source
	const props =
		model === NO_SOURCE
			? w.env.context.store.cell(document, -1)
			: sourceCellProps(part, w.env.context.store, model, resolution === "rejected")
	const span = node.attrs["colspan"] as number
	// A new cell modelled on a source cell takes its properties, not its span and merge.
	const modelled = model !== NO_SOURCE && !isSource
	// As the editor reads them (a span below 1 is 1).
	const baseSpan = isSource ? Math.max(1, props.gridSpan ?? 1) : 1
	const baseVMerge = isSource ? (props.vMerge ?? null) : null

	checkKeys(overrides, CELL_KEYS, "cell")
	checkStamp(overrides.ins)
	checkStamp(overrides.del)
	checkRecord(overrides, CELL_PROPS, "cell")
	integer("w:gridSpan", span, 1)

	// A cell carries one tracked change at most (CT_TcPr: cellIns, cellDel or cellMerge).
	if (
		((node.attrs["revision"] as number) & (RevisionFlag.Inserted | RevisionFlag.Deleted)) ===
		(RevisionFlag.Inserted | RevisionFlag.Deleted)
	)
		throw new DocxWriteError("unsupported", "A table cell both inserted and deleted as tracked changes")

	const base =
		model === NO_SOURCE
			? copiedProperties(w, overrides.copy)
			: resolvedChanges(w, tcPr, "tcPrChange", "tcPr", resolution, ["cellIns", "cellDel"], ["cellMerge"])
	let borders: Map<string, string> | undefined
	const baseBorders = (): Map<string, string> =>
		(borders ??= sourceBorders(w, tcPr, resolution === "rejected", model === NO_SOURCE ? overrides.copy : undefined))
	const changes = new Map([
		...base,
		...cellChanges(
			w,
			node,
			span,
			overrides,
			node.attrs["colwidth"] as number | null,
			props,
			baseSpan,
			baseVMerge,
			modelled,
			baseBorders
		)
	])

	trackChanges(
		w,
		changes,
		node.attrs["revision"] as number,
		owned ? (part.cells.revision[modelRow] ?? 0) : 0,
		["cellIns", "cellDel"],
		overrides,
		owned
	)

	const change = overrides.change

	if (change !== undefined) {
		// Merged or split since: the width of the columns it spans, as rejecting it in the editor gives it.
		const colwidth = change.reshaped === true && spanned !== undefined ? spanned : change.colwidth
		const spanBefore = change.reshaped === true ? span : (change.colspan ?? span)

		integer("w:gridSpan", spanBefore, 1)

		const previous = new Map([
			...base,
			...cellChanges(w, node, spanBefore, change.props, colwidth, props, baseSpan, baseVMerge, modelled, baseBorders)
		])

		changes.set(
			"tcPrChange",
			changeElement(w, "tcPrChange", change, previousElement(w, tcPr, "tcPr", previous, TRACKED_CELL, CELL_PROPERTIES))
		)
	}

	if (!owned && model !== NO_SOURCE) schemaFixes(w, tcPr, CELL_PROPERTIES, changes)

	const content = (region?: { readonly from: number; readonly to: number }): Generator<void, boolean> =>
		w.writeChildren(
			out,
			node,
			owned ? own : NO_SOURCE,
			(child, blockOut) => w.writeBlock(blockOut, child),
			region === undefined ? undefined : { ...region, tail: [] }
		)

	if (owned) {
		const element = part.node(own)

		openTag(out, document, element)

		if (tcPr >= 0 && changes.size === 0) w.copyWhole(out, tcPr)
		else if (tcPr >= 0) out.text(unlessEmpty(markup(sub => spliceChildren(sub, part.reader, tcPr, changes, CELL_PROPERTIES))))
		else out.text(freshContainer(names, "tcPr", changes, CELL_PROPERTIES))

		yield* content({ from: tcPr >= 0 ? document.end(tcPr) : document.openEnd(element), to: document.contentEnd(element) })

		if (!endsWithParagraph) out.text(`<${names.el("p")}/>`)

		closeTag(out, document, element)

		return
	}

	out.text(`<${names.el("tc")}>`)

	if (model !== NO_SOURCE && changes.size === 0) {
		w.copyProperties(out, [tcPr], TRACKED_CELL)
	} else if (model !== NO_SOURCE && tcPr >= 0) {
		strip(changes, TRACKED_CELL)
		out.text(unlessEmpty(markup(sub => spliceChildren(sub, part.reader, tcPr, changes, CELL_PROPERTIES))))
	} else {
		out.text(freshContainer(names, "tcPr", changes, CELL_PROPERTIES))
	}

	yield* content()

	if (!endsWithParagraph) out.text(`<${names.el("p")}/>`)

	out.text(`</${names.el("tc")}>`)
}
