import { cellStyleNameProblem, type SheetCellStyleEntry, type SheetCellStyleGroup } from "../../sheet/style/cellStyles"
import {
	SHEET_MAX_COLS,
	SHEET_MAX_ROWS,
	type SheetCell,
	type SheetId,
	type SheetQueryMap,
	type SheetRange,
	type SheetRefusal
} from "../../sheet/protocol"
import { defineSheetFeature, type SheetChangeSink, type SheetEditStep, type SheetHandled } from "../../sheet/registry"
import { SheetStyles } from "../../sheet/style/resolve"
import type { Slicing } from "../../slicing"
import { IMPLIED_STYLE_XF, recordKey, type StyleTable } from "../model/styles"
import type { SheetStore } from "../model/store"
import {
	XF_APPLY_PARTS,
	XfApply,
	type XlsxBorder,
	type XlsxCellStyle,
	type XlsxColor,
	type XlsxFill,
	type XlsxFont,
	type XlsxXf
} from "../model/types"
import { XlsxReadError } from "../read/errors"
import { IMPLIED_XF } from "../write/styles"
import type { XlsxDocument } from "./document"
import { visibleSelection } from "./filter"
import { appendXf, formatPlan, StyleLimitError, type FormatPlanEntry } from "./format"
import { styledRows } from "./formatAxes"

// Named cell styles (ECMA-376 Part 1 §18.8.7): the Cell Styles gallery's list, a style applied to cells, and a style
// made or redefined from a cell's format. A style "sets" the parts its record applies (a style made here applies
// those differing from Normal's); applied, those replace the cell's own and the rest stay, as Excel applies a style.

const ALL_PARTS = XF_APPLY_PARTS

const KEPT_FLAGS = XfApply.QUOTE_PREFIX | XfApply.PIVOT_BUTTON

// Excel's built-in styles (builtinId, §18.8.7), as Excel 2013 and later define them over Normal's font.
interface BuiltinStyle {
	readonly name: string
	readonly builtinId: number
	readonly group: SheetCellStyleGroup
	readonly font?: XlsxFont
	readonly fill?: XlsxColor
	readonly border?: XlsxBorder
	readonly numFmt?: string
}

const argb = (value: number): XlsxColor => ({ argb: value })
const theme = (index: number, tint?: number): XlsxColor => (tint === undefined ? { theme: index } : { theme: index, tint })
const box = (style: "thin" | "double", color: XlsxColor): XlsxBorder => ({
	left: { style, color },
	right: { style, color },
	top: { style, color },
	bottom: { style, color }
})

// Theme indices (§18.8.3): 0 Background 1, 1 Text 1, 3 Text 2, 4-9 Accent 1-6.
const ACCENT_TINTS = [
	{ prefix: "20% - ", offset: 1, tint: 0.7999816888943144, font: 1 },
	{ prefix: "40% - ", offset: 2, tint: 0.5999938962981048, font: 1 },
	{ prefix: "60% - ", offset: 3, tint: 0.3999755851924192, font: 0 }
] as const

const THEMED: readonly BuiltinStyle[] = [
	...ACCENT_TINTS.flatMap(row =>
		[1, 2, 3, 4, 5, 6].map(accent => ({
			name: `${row.prefix}Accent${String(accent)}`,
			builtinId: 29 + 4 * (accent - 1) + row.offset,
			group: "themed" as const,
			font: { color: theme(row.font) },
			fill: theme(3 + accent, row.tint)
		}))
	),
	...[1, 2, 3, 4, 5, 6].map(accent => ({
		name: `Accent${String(accent)}`,
		builtinId: 29 + 4 * (accent - 1),
		group: "themed" as const,
		font: { color: theme(0) },
		fill: theme(3 + accent)
	}))
]

export const BUILTIN_CELL_STYLES: readonly BuiltinStyle[] = [
	{ name: "Bad", builtinId: 27, group: "goodBadNeutral", font: { color: argb(0xff9c0006) }, fill: argb(0xffffc7ce) },
	{ name: "Good", builtinId: 26, group: "goodBadNeutral", font: { color: argb(0xff006100) }, fill: argb(0xffc6efce) },
	{ name: "Neutral", builtinId: 28, group: "goodBadNeutral", font: { color: argb(0xff9c5700) }, fill: argb(0xffffeb9c) },
	{
		name: "Calculation",
		builtinId: 22,
		group: "dataModel",
		font: { bold: true, color: argb(0xfffa7d00) },
		fill: argb(0xfff2f2f2),
		border: box("thin", argb(0xff7f7f7f))
	},
	{
		name: "Check Cell",
		builtinId: 23,
		group: "dataModel",
		font: { bold: true, color: theme(0) },
		fill: argb(0xffa5a5a5),
		border: box("double", argb(0xff3f3f3f))
	},
	{ name: "Explanatory Text", builtinId: 53, group: "dataModel", font: { italic: true, color: argb(0xff7f7f7f) } },
	{
		name: "Input",
		builtinId: 20,
		group: "dataModel",
		font: { color: argb(0xff3f3f76) },
		fill: argb(0xffffcc99),
		border: box("thin", argb(0xff7f7f7f))
	},
	{
		name: "Linked Cell",
		builtinId: 24,
		group: "dataModel",
		font: { color: argb(0xfffa7d00) },
		border: { bottom: { style: "double", color: argb(0xffff8001) } }
	},
	{ name: "Note", builtinId: 10, group: "dataModel", fill: argb(0xffffffcc), border: box("thin", argb(0xffb2b2b2)) },
	{
		name: "Output",
		builtinId: 21,
		group: "dataModel",
		font: { bold: true, color: argb(0xff3f3f3f) },
		fill: argb(0xfff2f2f2),
		border: box("thin", argb(0xff3f3f3f))
	},
	{ name: "Warning Text", builtinId: 11, group: "dataModel", font: { color: argb(0xffff0000) } },
	{
		name: "Heading 1",
		builtinId: 16,
		group: "titles",
		font: { bold: true, size: 15, color: theme(3) },
		border: { bottom: { style: "thick", color: theme(4) } }
	},
	{
		name: "Heading 2",
		builtinId: 17,
		group: "titles",
		font: { bold: true, size: 13, color: theme(3) },
		border: { bottom: { style: "thick", color: theme(4, 0.499984740745262) } }
	},
	{
		name: "Heading 3",
		builtinId: 18,
		group: "titles",
		font: { bold: true, color: theme(3) },
		border: { bottom: { style: "medium", color: theme(4, 0.3999755851924192) } }
	},
	{ name: "Heading 4", builtinId: 19, group: "titles", font: { bold: true, color: theme(3) } },
	{ name: "Title", builtinId: 15, group: "titles", font: { size: 18, color: theme(3), scheme: "major" } },
	{
		name: "Total",
		builtinId: 25,
		group: "titles",
		font: { bold: true, color: theme(1) },
		border: { top: { style: "thin", color: theme(4) }, bottom: { style: "double", color: theme(4) } }
	},
	...THEMED,
	{ name: "Comma", builtinId: 3, group: "number", numFmt: '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)' },
	{ name: "Comma [0]", builtinId: 6, group: "number", numFmt: '_(* #,##0_);_(* \\(#,##0\\);_(* "-"_);_(@_)' },
	{ name: "Currency", builtinId: 4, group: "number", numFmt: '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)' },
	{ name: "Currency [0]", builtinId: 7, group: "number", numFmt: '_("$"* #,##0_);_("$"* \\(#,##0\\);_("$"* "-"_);_(@_)' },
	{ name: "Percent", builtinId: 5, group: "number", numFmt: "0%" }
]

const BUILTIN_IDS: ReadonlySet<number> = new Set(BUILTIN_CELL_STYLES.map(style => style.builtinId))

const same = (a: unknown, b: unknown): boolean => recordKey(a) === recordKey(b)

function nameKey(name: string): string {
	return name.trim().toLowerCase()
}

// The workbook's Normal style: its index among the named styles (-1 when it names none) and its record.
function normalOf(styles: StyleTable): { readonly index: number; readonly xfId: number; readonly xf: XlsxXf } {
	const index = styles.cellStyles.findIndex(style => style.builtinId === 0)
	const xfId = index < 0 ? 0 : (styles.cellStyles[index]?.xfId ?? 0)

	return { index, xfId, xf: styles.cellStyleXfs[xfId] ?? IMPLIED_STYLE_XF }
}

// The parts a style record sets: those it applies (§18.8.45, as Excel reads a cellStyleXfs record); Normal sets all.
function partsOf(xf: XlsxXf, normal: XlsxXf): number {
	return xf === normal ? ALL_PARTS : xf.flags & ALL_PARTS
}

// The parts a style made here applies: those differing from Normal's.
function differingParts(styles: StyleTable, xf: XlsxXf, normal: XlsxXf): number {
	let parts = 0

	if (xf.numFmtId !== normal.numFmtId) parts |= XfApply.NUMBER_FORMAT
	if (!same(styles.fonts[xf.fontId], styles.fonts[normal.fontId])) parts |= XfApply.FONT
	if (!same(styles.fills[xf.fillId], styles.fills[normal.fillId])) parts |= XfApply.FILL
	if (!same(styles.borders[xf.borderId], styles.borders[normal.borderId])) parts |= XfApply.BORDER
	if (!same(xf.alignment, normal.alignment)) parts |= XfApply.ALIGNMENT
	if (!same(xf.protection, normal.protection)) parts |= XfApply.PROTECTION

	return parts
}

// A built-in style's records over Normal's (appended when `append`, else in the scratch lists given).
function builtinRecords(
	document: XlsxDocument,
	builtin: BuiltinStyle,
	add: {
		font: (font: XlsxFont) => number
		fill: (fill: XlsxFill) => number
		border: (border: XlsxBorder) => number
		numFmt: (code: string) => number
	}
): XlsxXf {
	const styles = document.workbook.styles
	const normal = normalOf(styles).xf
	const base = styles.fonts[normal.fontId] ?? styles.fonts[0] ?? {}
	let fontId = normal.fontId

	if (builtin.font !== undefined) {
		const major = builtin.font.scheme === "major" ? document.workbook.theme?.majorFont : undefined

		fontId = add.font({ ...base, ...builtin.font, ...(major !== undefined && major !== "" && { name: major }) })
	}

	return {
		numFmtId: builtin.numFmt === undefined ? normal.numFmtId : add.numFmt(builtin.numFmt),
		fontId,
		fillId:
			builtin.fill === undefined
				? normal.fillId
				: add.fill({ kind: "pattern", pattern: "solid", fg: builtin.fill, bg: { indexed: 64 } }),
		borderId: builtin.border === undefined ? normal.borderId : add.border(builtin.border),
		xfId: -1,
		flags: 0
	}
}

function findBuiltin(name: string): BuiltinStyle | undefined {
	const key = nameKey(name)

	return BUILTIN_CELL_STYLES.find(style => nameKey(style.name) === key)
}

// The workbook's style a built-in one is: by its builtinId, else by its name.
function definedBuiltin(styles: StyleTable, builtin: BuiltinStyle): XlsxCellStyle | undefined {
	const key = nameKey(builtin.name)

	return (
		styles.cellStyles.find(style => style.builtinId === builtin.builtinId) ??
		styles.cellStyles.find(style => style.builtinId === undefined && nameKey(style.name) === key)
	)
}

function findDefined(styles: StyleTable, name: string): number {
	const key = nameKey(name)
	const index = styles.cellStyles.findIndex(style => nameKey(style.name) === key)

	if (index >= 0) return index

	const builtin = findBuiltin(name)
	const defined = builtin === undefined ? undefined : definedBuiltin(styles, builtin)

	return defined === undefined ? -1 : styles.cellStyles.indexOf(defined)
}

// The list as last built for a document, while its named styles and their records stay (both change only by edits
// that replace the list or append records).
interface Built {
	readonly cellStyles: readonly XlsxCellStyle[]
	readonly records: number
	readonly entries: readonly SheetCellStyleEntry[]
	readonly unlisted: readonly string[]
	readonly revision: number
}

const built = new WeakMap<XlsxDocument, Built>()
// Counted over every document, so no two lists share one.
let revisions = 0

function builtList(document: XlsxDocument): Built {
	const styles = document.workbook.styles
	const held = built.get(document)

	if (held !== undefined && held.cellStyles === styles.cellStyles && held.records === styles.cellStyleXfs.length) return held

	const next = {
		cellStyles: styles.cellStyles,
		records: styles.cellStyleXfs.length,
		...buildList(document),
		revision: ++revisions
	}

	built.set(document, next)

	return next
}

// cellStyle.list: Normal, the built-in styles (the workbook's definition of one it holds), then its own.
export function listCellStyles(
	document: XlsxDocument,
	request: SheetQueryMap["cellStyle.list"]["request"]
): SheetQueryMap["cellStyle.list"]["result"] {
	const { entries, unlisted, revision } = builtList(document)
	const current = currentStyle(document, request)

	return request.revision === revision
		? { styles: [], unlisted: [], current, revision }
		: { styles: entries, unlisted, current, revision }
}

function buildList(document: XlsxDocument): Pick<Built, "entries" | "unlisted"> {
	const styles = document.workbook.styles
	const normal = normalOf(styles)
	// Scratch records the looks resolve through: the workbook's, then those of built-in styles it lacks.
	const fonts = [...styles.fonts]
	const fills = [...styles.fills]
	const borders = [...styles.borders]
	const xfs: XlsxXf[] = []
	const rows: { name: string; builtinId?: number; group: SheetCellStyleGroup; numFmt: string; defined: boolean }[] = []
	const push = <T>(list: T[], record: T): number => list.push(record) - 1
	const listed = new Set<XlsxCellStyle>()
	const unlisted: string[] = []
	const codeOf = (xf: XlsxXf): string => styles.numberFormat(xf.numFmtId) ?? "General"

	const normalStyle = normal.index < 0 ? undefined : styles.cellStyles[normal.index]

	if (normalStyle !== undefined) {
		listed.add(normalStyle)

		if (nameKey(normalStyle.name) !== "normal") unlisted.push("Normal")
	}

	xfs.push(normal.xf)
	rows.push({ name: normalStyle?.name ?? "Normal", builtinId: 0, group: "goodBadNeutral", numFmt: codeOf(normal.xf), defined: true })

	for (const builtin of BUILTIN_CELL_STYLES) {
		const defined = definedBuiltin(styles, builtin)
		const xf = defined === undefined ? undefined : styles.styleXf(defined.xfId)

		if (defined !== undefined && xf !== undefined) {
			listed.add(defined)

			if (nameKey(defined.name) !== nameKey(builtin.name)) unlisted.push(builtin.name)

			xfs.push(xf)
			rows.push({ name: defined.name, builtinId: builtin.builtinId, group: builtin.group, numFmt: codeOf(xf), defined: true })
			continue
		}

		xfs.push(
			builtinRecords(document, builtin, {
				font: font => push(fonts, font),
				fill: fill => push(fills, fill),
				border: border => push(borders, border),
				numFmt: () => 0
			})
		)
		rows.push({
			name: builtin.name,
			builtinId: builtin.builtinId,
			group: builtin.group,
			numFmt: builtin.numFmt ?? "General",
			defined: false
		})
	}

	for (const style of styles.cellStyles) {
		const xf = styles.styleXf(style.xfId)

		if (listed.has(style)) continue

		// Built-in styles the gallery does not offer (outline levels, hyperlinks, emphasis) stay out, as Excel's does.
		if (xf === undefined || style.hidden === true || (style.builtinId !== undefined && !BUILTIN_IDS.has(style.builtinId))) {
			unlisted.push(style.name)
			continue
		}

		xfs.push(xf)
		rows.push({ name: style.name, group: "custom", numFmt: codeOf(xf), defined: true })
	}

	const looks = new SheetStyles(
		{ numFmts: styles.numFmts, fonts, fills, borders, cellStyleXfs: [], cellXfs: xfs, indexedColors: styles.indexedColors },
		document.workbook.theme
	)

	return { entries: rows.map((row, k) => ({ ...row, look: looks.renderStyle(k) })), unlisted }
}

// The named style of a cell's format.
function currentStyle(document: XlsxDocument, cell: SheetCell): string | null {
	const styles = document.workbook.styles
	const model = document.model(cell.sheet)

	if (model === null) return null

	const store = model.store as SheetStore
	const slot = store.locate(cell.row, cell.col)
	const index = slot < 0 ? document.startingStyle(model, cell.row, cell.col) : store.style(slot)
	const xfId = (styles.cellXfs[index] ?? styles.cellXfs[0])?.xfId ?? 0
	const style = styles.cellStyles.find(candidate => candidate.xfId === xfId)

	return style?.name ?? (xfId === 0 && styles.cellStyles.length === 0 ? "Normal" : null)
}

// The step that puts the named styles back as they were (and forward again).
function listStep(styles: StyleTable, before: readonly XlsxCellStyle[], after: readonly XlsxCellStyle[]): SheetEditStep {
	return {
		bytes: 64 * (before.length + after.length),
		undo: () => {
			styles.cellStyles = before
		},
		redo: () => {
			styles.cellStyles = after
		}
	}
}

function combine(steps: readonly SheetEditStep[]): SheetEditStep {
	return {
		bytes: steps.reduce((sum, step) => sum + step.bytes, 0),
		undo: async changes => {
			for (let k = steps.length - 1; k >= 0; k--) await steps[k]?.undo(changes)
		},
		redo: async changes => {
			for (const step of steps) await step.redo(changes)
		}
	}
}

// The record a built-in style of the workbook would have, its fonts, fills, borders and number format appended:
// undefined for another style.
function builtinXf(document: XlsxDocument, style: XlsxCellStyle | undefined): XlsxXf | undefined {
	if (style === undefined) return undefined
	if (style.builtinId === 0) return IMPLIED_STYLE_XF

	const builtin =
		style.builtinId === undefined
			? findBuiltin(style.name)
			: BUILTIN_CELL_STYLES.find(candidate => candidate.builtinId === style.builtinId)

	return builtin === undefined ? undefined : appendedBuiltin(document, builtin)
}

// A built-in style's record, applying what differs from Normal's.
function appendedBuiltin(document: XlsxDocument, builtin: BuiltinStyle): XlsxXf {
	const styles = document.workbook.styles
	const xf = builtinRecords(document, builtin, {
		font: font => styles.appendFont(font),
		fill: fill => styles.appendFill(fill),
		border: border => styles.appendBorder(border),
		numFmt: code => styles.numFmtId(code)
	})

	return { ...xf, flags: differingParts(styles, xf, normalOf(styles).xf) }
}

// A style record appended (`named`: at the index the source names it by), a refusal past the workbook's limit.
function appendStyleXf(document: XlsxDocument, xf: XlsxXf, named?: number): number {
	const styles = document.workbook.styles

	try {
		const index = styles.appendStyleXf(xf, named, xfId =>
			builtinXf(
				document,
				styles.cellStyles.find(style => style.xfId === xfId)
			)
		)

		document.workbook.changes.stylesAppended()

		return index
	} catch (error) {
		if (error instanceof XlsxReadError && error.code === "styleLimit") throw new StyleLimitError()

		throw error
	}
}

// A workbook naming no styles implies Normal on the first record: named, before another style joins it.
function withNormal(document: XlsxDocument): void {
	const styles = document.workbook.styles

	if (styles.cellStyleXfs.length === 0) appendStyleXf(document, IMPLIED_STYLE_XF)
	if (styles.cellStyles.length === 0) styles.cellStyles = [{ name: "Normal", xfId: 0, builtinId: 0 }]
}

// A style naming a record the workbook lacks (its xfId is untrusted) takes the look the gallery shows for it: Normal
// the implied record, a built-in style its own records. Another such style has none to apply (-1).
function repairStyle(document: XlsxDocument, index: number): number {
	const styles = document.workbook.styles
	const style = styles.cellStyles[index]

	if (style === undefined || styles.styleXf(style.xfId) !== undefined) return index

	withNormal(document)

	if (styles.styleXf(style.xfId) !== undefined) return index

	const xf = builtinXf(document, style)

	if (xf === undefined) return -1

	const xfId = appendStyleXf(document, xf, style.xfId)

	styles.cellStyles = styles.cellStyles.map((candidate, k) => (k === index ? { ...candidate, xfId } : candidate))

	return index
}

// The named style's index, a built-in one the workbook lacks added first; -1 for a name neither has.
function ensureStyle(document: XlsxDocument, name: string): number {
	const styles = document.workbook.styles
	const index = findDefined(styles, name)

	if (index >= 0) return repairStyle(document, index)

	if (nameKey(name) === "normal") {
		withNormal(document)

		return normalOf(styles).index
	}

	const builtin = findBuiltin(name)

	if (builtin === undefined) return -1

	withNormal(document)

	const xfId = appendStyleXf(document, appendedBuiltin(document, builtin))

	styles.cellStyles = [...styles.cellStyles, { name: builtin.name, xfId, builtinId: builtin.builtinId }]

	return styles.cellStyles.length - 1
}

// A cell format taking a style record: the parts in `parts` from the style, the rest the cell's own (applied where
// they differ from the style's, MS-OI29500 §2.1.721).
function styledXf(document: XlsxDocument, index: number, styleXfId: number, parts: number): number {
	const styles = document.workbook.styles
	const cell = styles.cellXfs[index] ?? styles.cellXfs[0] ?? IMPLIED_XF
	const style = styles.cellStyleXfs[styleXfId] ?? IMPLIED_STYLE_XF
	let flags = cell.flags & KEPT_FLAGS
	const part = <K extends "numFmtId" | "fontId" | "fillId" | "borderId">(bit: number, key: K): number => {
		if ((parts & bit) !== 0) return style[key]
		if (cell[key] !== style[key]) flags |= bit

		return cell[key]
	}
	const next: { -readonly [K in keyof XlsxXf]: XlsxXf[K] } = {
		numFmtId: part(XfApply.NUMBER_FORMAT, "numFmtId"),
		fontId: part(XfApply.FONT, "fontId"),
		fillId: part(XfApply.FILL, "fillId"),
		borderId: part(XfApply.BORDER, "borderId"),
		xfId: styleXfId,
		flags: 0
	}
	const alignment = (parts & XfApply.ALIGNMENT) !== 0 ? style.alignment : document.styles.alignment(index)
	const protection = (parts & XfApply.PROTECTION) !== 0 ? style.protection : document.styles.protection(index)

	if ((parts & XfApply.ALIGNMENT) === 0 && !same(alignment, style.alignment)) flags |= XfApply.ALIGNMENT
	if ((parts & XfApply.PROTECTION) === 0 && !same(protection, style.protection)) flags |= XfApply.PROTECTION
	if (alignment !== undefined) next.alignment = alignment
	if (protection !== undefined) next.protection = protection

	next.flags = flags

	return appendXf(document, next)
}

function refused(refusal: SheetRefusal): SheetHandled {
	return { refused: refusal }
}

// cellStyle.apply: the ranges' cells take the style (whole columns and rows their axes' too).
export async function applyCellStyle(
	document: XlsxDocument,
	sheet: SheetId,
	ranges: readonly SheetRange[],
	name: string,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const styles = document.workbook.styles
	const before = styles.cellStyles
	let index: number

	try {
		index = ensureStyle(document, name)
	} catch (error) {
		styles.cellStyles = before

		if (error instanceof StyleLimitError) return refused({ reason: "styleLimit" })

		throw error
	}

	const style = styles.cellStyles[index]

	if (style === undefined) return refused({ reason: "unsupported", detail: "cellStyle" })

	const styleXf = styles.cellStyleXfs[style.xfId] ?? IMPLIED_STYLE_XF
	const parts = partsOf(styleXf, normalOf(styles).xf)
	const done = new Map<number, number>()
	const patch = (xf: number): number => {
		let next = done.get(xf)

		if (next === undefined) {
			next = styledXf(document, xf, style.xfId, parts)
			done.set(xf, next)
		}

		return next
	}
	const handled = await formatPlan(
		document,
		sheet,
		ranges.map(range => ({ range, patch })),
		changes,
		slicing,
		true
	)

	if (handled !== null && "refused" in handled) {
		styles.cellStyles = before

		return handled
	}

	const after = styles.cellStyles
	const steps = [...(after === before ? [] : [listStep(styles, before, after)]), ...(handled === null ? [] : [handled])]

	return steps.length === 0 ? null : steps.length === 1 ? (steps[0] ?? null) : combine(steps)
}

// The style record a cell's format makes: its parts, the alignment and protection it shows.
function exampleXf(document: XlsxDocument, sheet: SheetId, row: number, col: number): XlsxXf | null {
	const model = document.model(sheet)

	if (model === null) return null

	const styles = document.workbook.styles
	const store = model.store as SheetStore
	const slot = store.locate(row, col)
	const index = slot < 0 ? document.startingStyle(model, row, col) : store.style(slot)
	const cell = styles.cellXfs[index] ?? styles.cellXfs[0] ?? IMPLIED_XF
	const xf: { -readonly [K in keyof XlsxXf]: XlsxXf[K] } = {
		numFmtId: cell.numFmtId,
		fontId: cell.fontId,
		fillId: cell.fillId,
		borderId: cell.borderId,
		xfId: -1,
		flags: 0
	}
	const alignment = document.styles.alignment(index)
	const protection = document.styles.protection(index)

	if (alignment !== undefined) xf.alignment = alignment
	if (protection !== undefined) xf.protection = protection

	return xf
}

const LAST_ROW = SHEET_MAX_ROWS - 1
const LAST_COL = SHEET_MAX_COLS - 1

// What of every worksheet has a format with the style record `xfId`: its cells, as runs along their rows, then its
// formatted whole columns and rows (whole-axis ranges, so the cells they give their format follow too).
async function styledRuns(
	document: XlsxDocument,
	xfId: number,
	slicing: Slicing | undefined
): Promise<{ readonly sheet: SheetId; readonly ranges: SheetRange[] }[] | { refused: SheetRefusal }> {
	const styles = document.workbook.styles
	const using = new Set<number>()

	styles.cellXfs.forEach((xf, index) => {
		if (xf.xfId === xfId) using.add(index)
	})

	const found: { sheet: SheetId; ranges: SheetRange[] }[] = []

	if (using.size === 0) return found

	for (const entry of document.worksheets()) {
		const model = await document.ready(entry.id, slicing)
		const store = model.store as SheetStore
		const ranges: SheetRange[] = []
		let last: { startRow: number; startCol: number; endRow: number; endCol: number } | undefined

		if (store.rowExtent > 0 && store.colExtent > 0) {
			store.forEachCell({ startRow: 0, startCol: 0, endRow: store.rowExtent - 1, endCol: store.colExtent - 1 }, (row, col, slot) => {
				if (!using.has(store.style(slot))) return

				if (last !== undefined && last.startRow === row && last.endCol === col - 1) {
					last.endCol = col

					return
				}

				last = { startRow: row, startCol: col, endRow: row, endCol: col }
				ranges.push(last)
			})
		}

		for (const col of model.cols) {
			if (using.has(col.style)) ranges.push({ startRow: 0, startCol: col.first, endRow: LAST_ROW, endCol: col.last })
		}

		let rows: { startRow: number; startCol: number; endRow: number; endCol: number } | undefined

		for (const [row, style] of [...styledRows(store)].sort((a, b) => a[0] - b[0])) {
			if (!using.has(style)) continue

			if (rows !== undefined && rows.endRow === row - 1) {
				rows.endRow = row
				continue
			}

			rows = { startRow: row, startCol: 0, endRow: row, endCol: LAST_COL }
			ranges.push(rows)
		}

		if (ranges.length === 0) continue

		const refusal = document.protects(entry.id, "formatCells")

		if (refusal !== null) return { refused: refusal }

		found.push({ sheet: entry.id, ranges })
	}

	return found
}

// cellStyle.define: a new style from the cell's format, or a style the workbook has redefined by it, every cell of
// the old definition taking the new one where its format followed the style. Normal stays as it is: every cell
// without a format of its own shows it.
export async function defineCellStyle(
	document: XlsxDocument,
	sheet: SheetId,
	row: number,
	col: number,
	name: string,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	if (cellStyleNameProblem(name) !== null) return refused({ reason: "unsupported", detail: "cellStyleName" })

	const styles = document.workbook.styles
	const example = exampleXf(document, sheet, row, col)

	if (example === null) return refused({ reason: "unsupported", detail: "cellStyle" })

	const before = styles.cellStyles
	const index = findDefined(styles, name)
	const existing = index < 0 ? undefined : styles.cellStyles[index]

	if (nameKey(name) === "normal" || existing?.builtinId === 0) return refused({ reason: "unsupported", detail: "cellStyleNormal" })

	const runs = existing === undefined ? [] : await styledRuns(document, existing.xfId, slicing)

	if (!Array.isArray(runs)) return runs

	let xfId: number

	try {
		withNormal(document)
		xfId = appendStyleXf(document, { ...example, flags: differingParts(styles, example, normalOf(styles).xf) })
	} catch (error) {
		styles.cellStyles = before

		if (error instanceof StyleLimitError) return refused({ reason: "styleLimit" })

		throw error
	}

	if (existing === undefined) {
		const builtin = findBuiltin(name)

		styles.cellStyles = [
			...styles.cellStyles,
			builtin === undefined
				? { name: name.trim(), xfId }
				: { name: builtin.name, xfId, builtinId: builtin.builtinId, customBuiltin: true }
		]

		return listStep(styles, before, styles.cellStyles)
	}

	const position = styles.cellStyles.indexOf(existing)
	const redefined: XlsxCellStyle = existing.builtinId === undefined ? { ...existing, xfId } : { ...existing, xfId, customBuiltin: true }

	styles.cellStyles = styles.cellStyles.map((style, k) => (k === position ? redefined : style))

	const steps: SheetEditStep[] = [listStep(styles, before, styles.cellStyles)]
	const old = styles.cellStyleXfs[existing.xfId] ?? IMPLIED_STYLE_XF
	const done = new Map<number, number>()
	// A cell's parts that were the old definition's follow the new one; parts of its own stay. Formats of other
	// styles (cells in a styled row or column) stay as they are.
	const patch = (cellXf: number): number => {
		let next = done.get(cellXf)

		if (next === undefined) {
			const cell = styles.cellXfs[cellXf] ?? IMPLIED_XF

			if (cell.xfId !== existing.xfId) {
				done.set(cellXf, cellXf)

				return cellXf
			}
			let parts = 0

			if (cell.numFmtId === old.numFmtId) parts |= XfApply.NUMBER_FORMAT
			if (cell.fontId === old.fontId) parts |= XfApply.FONT
			if (cell.fillId === old.fillId) parts |= XfApply.FILL
			if (cell.borderId === old.borderId) parts |= XfApply.BORDER
			if (same(document.styles.alignment(cellXf), old.alignment)) parts |= XfApply.ALIGNMENT
			if (same(document.styles.protection(cellXf), old.protection)) parts |= XfApply.PROTECTION

			next = styledXf(document, cellXf, xfId, parts)
			done.set(cellXf, next)
		}

		return next
	}

	for (const run of runs) {
		const entries: FormatPlanEntry[] = run.ranges.map(range => ({ range, patch }))
		const handled = await formatPlan(document, run.sheet, entries, changes, slicing, true)

		if (handled !== null && "refused" in handled) {
			for (let k = steps.length - 1; k >= 0; k--) await steps[k]?.undo(changes)

			return handled
		}

		if (handled !== null) steps.push(handled)
	}

	return steps.length === 1 ? (steps[0] ?? null) : combine(steps)
}

export const cellStylesFeature = defineSheetFeature<XlsxDocument>({
	id: "cellStyles",
	commands: {
		"cellStyle.apply": {
			info: { write: true, protection: "formatCells" },
			run: async (context, command) =>
				applyCellStyle(
					context.doc,
					command.sheet,
					await visibleSelection(context.doc, command.sheet, command.ranges),
					command.name,
					context.changes,
					context.slicing
				)
		},
		"cellStyle.define": {
			info: { write: true },
			run: (context, command) =>
				defineCellStyle(context.doc, command.sheet, command.row, command.col, command.name, context.changes, context.slicing)
		}
	},
	queries: {
		"cellStyle.list": { run: (context, request) => listCellStyles(context.doc, request) }
	}
})
