import { BiffCursor, biffRecords, f64, i16, rkNumber, u16, u32, u8, type BiffRecord, type BiffRichString, type BiffRun } from "./biff"
import { decompileFormula } from "./formula"
import type { SheetLossyReport } from "../ods/convert/report"
import { XlsxReadError } from "../xlsx/read/errors"
import { workbookReadLimits } from "../xlsx/read/limits"
import { cellRef } from "../xlsx/write/text"
import type { XlsBoundSheet, XlsGlobals } from "./workbook"

// A worksheet substream of a BIFF8 Workbook stream ([MS-XLS] §2.1.7.20.5): its cells (values, cell formats and
// formulas), rows and columns, merged areas, notes, hyperlinks, view, protection and page setup. A chart or other
// substream nested inside it (an embedded chart's) is skipped whole.

const BOF = 0x0809
const EOF = 0x000a
const USERSVIEWBEGIN = 0x01aa
const USERSVIEWEND = 0x01ab

// What a custom view's block may hold (§2.1.7.20.5, CUSTOMVIEW) of the records read for the sheet itself: page breaks,
// header and footer, centering, margins, SETUP and the AutoFilter's. Any other record belongs to the sheet, so a block
// without its end hides none of them.
const CUSTOM_VIEW_RECORDS: ReadonlySet<number> = new Set([
	0x001b, 0x001a, 0x0014, 0x0015, 0x0083, 0x0084, 0x0026, 0x0027, 0x0028, 0x0029, 0x00a1, 0x009d, 0x009e
])

// Excel 97–2003's default row height (Arial 10), in twips: a sheet's that does not give its own.
export const DEFAULT_ROW_TWIPS = 255

export const CellKind = {
	Blank: 0,
	Number: 1,
	// The value is an index into the workbook's strings (shared strings, then those the sheets add).
	String: 2,
	Bool: 3,
	Error: 4
} as const

export type CellKind = (typeof CellKind)[keyof typeof CellKind]

// The cells of a sheet in parallel arrays, in the order read.
export class CellTable {
	count = 0
	rows = new Uint32Array(256)
	cols = new Uint16Array(256)
	xfs = new Uint16Array(256)
	kinds = new Uint8Array(256)
	values = new Float64Array(256)
	// Whether every cell came after the one before it (row by row, column by column).
	ordered = true

	add(row: number, col: number, xf: number, kind: CellKind, value: number): number {
		const index = this.count

		if (index === this.rows.length) this.grow()
		if (index > 0) {
			const lastRow = this.rows[index - 1] ?? 0

			if (row < lastRow || (row === lastRow && col <= (this.cols[index - 1] ?? 0))) this.ordered = false
		}

		this.rows[index] = row
		this.cols[index] = col
		this.xfs[index] = xf
		this.kinds[index] = kind
		this.values[index] = value
		this.count++

		return index
	}

	private grow(): void {
		const size = this.rows.length * 2
		const rows = new Uint32Array(size)
		const cols = new Uint16Array(size)
		const xfs = new Uint16Array(size)
		const kinds = new Uint8Array(size)
		const values = new Float64Array(size)

		rows.set(this.rows)
		cols.set(this.cols)
		xfs.set(this.xfs)
		kinds.set(this.kinds)
		values.set(this.values)
		this.rows = rows
		this.cols = cols
		this.xfs = xfs
		this.kinds = kinds
		this.values = values
	}

	// Cell indexes in row, then column order; a later cell at the same place replaces an earlier one.
	order(): Uint32Array {
		const order = new Uint32Array(this.count)

		for (let k = 0; k < this.count; k++) order[k] = k

		if (this.ordered) return order

		const keyed = Array.from(order).sort((a, b) => {
			const byRow = (this.rows[a] ?? 0) - (this.rows[b] ?? 0)

			return byRow !== 0 ? byRow : (this.cols[a] ?? 0) - (this.cols[b] ?? 0) || a - b
		})
		const kept: number[] = []

		for (const index of keyed) {
			const last = kept.at(-1)

			if (last !== undefined && this.rows[last] === this.rows[index] && this.cols[last] === this.cols[index])
				kept[kept.length - 1] = index
			else kept.push(index)
		}

		return Uint32Array.from(kept)
	}
}

export type XlsFormula =
	| { readonly kind: "plain"; readonly text: string }
	// The first cell of a shared formula: its text, the range it covers and its index among the sheet's shared formulas.
	| { readonly kind: "sharedMaster"; readonly text: string; readonly ref: string; readonly si: number }
	| { readonly kind: "shared"; readonly si: number }
	| { readonly kind: "array"; readonly text: string; readonly ref: string }
	// A what-if data table (TABLE): its result range and input cells.
	| { readonly kind: "dataTable"; readonly ref: string; readonly r1: string; readonly r2: string | undefined; readonly rowInput: boolean }

export interface XlsRow {
	// Twips; undefined for the default.
	height: number | undefined
	custom: boolean
	hidden: boolean
	level: number
	collapsed: boolean
	xf: number | undefined
}

export interface XlsCol {
	readonly first: number
	readonly last: number
	// 1/256 of a character.
	readonly width: number
	readonly xf: number
	readonly hidden: boolean
	readonly custom: boolean
	readonly level: number
	readonly collapsed: boolean
}

export interface XlsRange {
	readonly firstRow: number
	readonly lastRow: number
	readonly firstCol: number
	readonly lastCol: number
}

export interface XlsNote {
	readonly row: number
	readonly col: number
	readonly author: string
	readonly text: string
	readonly shown: boolean
}

export interface XlsLink {
	readonly range: XlsRange
	// An external target (a URL or a file path), if any.
	readonly target: string | undefined
	// A place in this workbook ("Sheet2!A1"), if any.
	readonly location: string | undefined
	readonly display: string | undefined
}

export interface XlsView {
	grid: boolean
	headers: boolean
	zeros: boolean
	formulas: boolean
	rightToLeft: boolean
	selected: boolean
	topRow: number
	leftCol: number
	frozen: { readonly rows: number; readonly cols: number; readonly topRow: number; readonly leftCol: number } | null
	// A split window (no frozen panes): where it divides, in twips from the cells' top left, and the bottom-right
	// pane's first cell.
	split: { readonly x: number; readonly y: number; readonly topRow: number; readonly leftCol: number } | null
	zoom: number | undefined
}

export interface XlsSetup {
	readonly paperSize: number | undefined
	readonly scale: number | undefined
	readonly orientation: "portrait" | "landscape" | undefined
	readonly fitWidth: number
	readonly fitHeight: number
	readonly firstPage: number | undefined
	readonly headerMargin: number
	readonly footerMargin: number
}

// The SpreadsheetML sheetProtection switches past objects and scenarios (ECMA-376 §18.3.1.85), true where the action
// is locked, with the value each has when its attribute is left out; in BrtSheetProtection's flag order.
export const XLS_PROTECTION_LOCKS = {
	formatCells: true,
	formatColumns: true,
	formatRows: true,
	insertColumns: true,
	insertRows: true,
	insertHyperlinks: true,
	deleteColumns: true,
	deleteRows: true,
	selectLockedCells: false,
	sort: true,
	autoFilter: true,
	pivotTables: true,
	selectUnlockedCells: false
} as const

export type XlsProtectionLock = keyof typeof XLS_PROTECTION_LOCKS

export interface XlsProtection {
	readonly password: number
	readonly objects: boolean
	readonly scenarios: boolean
	// Unset: every lock at its default.
	readonly locks?: Readonly<Record<XlsProtectionLock, boolean>>
}

export interface XlsSheet {
	readonly bound: XlsBoundSheet
	readonly cells: CellTable
	readonly formulas: Map<number, XlsFormula>
	readonly rows: Map<number, XlsRow>
	readonly cols: XlsCol[]
	// DEFCOLWIDTH: characters of the default font's widest digit, padding apart (SpreadsheetML's baseColWidth).
	baseColWidth: number | undefined
	// STANDARDWIDTH: the default width in characters, padding included (SpreadsheetML's defaultColWidth).
	defaultColWidth: number | undefined
	// Twips, above 0.
	defaultRowHeight: number | undefined
	// Whether the rows without a record of their own are hidden (fDyZero).
	defaultRowHidden: boolean
	readonly merges: XlsRange[]
	readonly notes: XlsNote[]
	readonly links: XlsLink[]
	readonly view: XlsView
	header: string
	footer: string
	protection: XlsProtection | null
	autoFilter: boolean
	readonly margins: { left?: number; right?: number; top?: number; bottom?: number }
	setup: XlsSetup | null
	fitToPage: boolean
	summaryBelow: boolean
	summaryRight: boolean
	centerHorizontally: boolean
	centerVertically: boolean
	printGrid: boolean
	printHeadings: boolean
	readonly rowBreaks: number[]
	readonly colBreaks: number[]
	// The sheet tab's color (an icv or an extended color).
	tabColor: number | undefined
}

// What the sheets of one workbook keep an object for each of, besides their cells.
type XlsReadKind = "merges" | "colRanges" | "rows" | "links" | "notes" | "breaks" | "blocks"

const TOO_MANY: Readonly<Record<XlsReadKind, string>> = {
	merges: "Too many merged ranges",
	colRanges: "Too many column ranges",
	rows: "Too many row records",
	links: "Too many hyperlinks",
	notes: "Too many notes",
	breaks: "Too many page breaks",
	blocks: "Too many shared or array formulas"
}

// Hyperlinks, notes (their authors among them), page breaks and formula blocks no cell named before them (the others are
// at most one per cell) across every sheet, each.
const MAX_SHEET_ITEMS = 1_000_000

// What the sheets of one workbook share as they are read: the strings they add after the shared ones (a formula's
// text result, a LABEL's text, an RSTRING's formatted text), and what they hold so far against the limits, which bound
// a crafted file's memory before the .xlsx is written. Past one, an XlsxReadError "tooLarge".
export class XlsReadState {
	readonly globals: XlsGlobals
	readonly extraStrings: (string | BiffRichString)[] = []
	// What the copy leaves out.
	readonly losses: SheetLossyReport
	private readonly maxCells: number
	private cells = 0
	private bytes = 0
	private readonly left: Record<XlsReadKind, number>

	constructor(globals: XlsGlobals, losses: SheetLossyReport, maxCells: number) {
		const limits = workbookReadLimits(maxCells)

		this.globals = globals
		this.losses = losses
		this.maxCells = maxCells
		this.left = {
			merges: limits.maxMerges,
			colRanges: limits.maxColRanges,
			rows: limits.maxCells,
			links: MAX_SHEET_ITEMS,
			notes: MAX_SHEET_ITEMS,
			breaks: MAX_SHEET_ITEMS,
			blocks: MAX_SHEET_ITEMS
		}
	}

	takeCell(): void {
		if (++this.cells > this.maxCells)
			throw new XlsxReadError("tooLarge", `The workbook holds ${String(this.cells)} cells, over the ${String(this.maxCells)} limit.`)
	}

	// Bytes read of the Workbook stream, `size` long: substreams do not overlap, so together they hold no more than it.
	// Twice that is allowed, as a damaged sheet may run on over the ones after it.
	takeBytes(count: number, size: number): void {
		this.bytes += count

		if (this.bytes > size * 2) throw new XlsxReadError("tooLarge", "The sheets read more than the Workbook stream holds")
	}

	// Called before each one is kept.
	take(kind: XlsReadKind): void {
		if (this.left[kind] <= 0) throw new XlsxReadError("tooLarge", TOO_MANY[kind])

		this.left[kind]--
	}
}

function range8(data: Uint8Array, at: number): XlsRange {
	return { firstRow: u16(data, at), lastRow: u16(data, at + 2), firstCol: u16(data, at + 4), lastCol: u16(data, at + 6) }
}

export function rangeText(range: XlsRange, cellRef: (row: number, col: number) => string): string {
	const first = cellRef(range.firstRow, range.firstCol)

	return range.firstRow === range.lastRow && range.firstCol === range.lastCol
		? first
		: `${first}:${cellRef(range.lastRow, range.lastCol)}`
}

export function newSheet(bound: XlsBoundSheet): XlsSheet {
	return {
		bound,
		cells: new CellTable(),
		formulas: new Map(),
		rows: new Map(),
		cols: [],
		baseColWidth: undefined,
		defaultColWidth: undefined,
		defaultRowHeight: undefined,
		defaultRowHidden: false,
		merges: [],
		notes: [],
		links: [],
		view: {
			grid: true,
			headers: true,
			zeros: true,
			formulas: false,
			rightToLeft: false,
			selected: false,
			topRow: 0,
			leftCol: 0,
			frozen: null,
			split: null,
			zoom: undefined
		},
		header: "",
		footer: "",
		protection: null,
		autoFilter: false,
		margins: {},
		setup: null,
		fitToPage: false,
		summaryBelow: true,
		summaryRight: true,
		centerHorizontally: false,
		centerVertically: false,
		printGrid: false,
		printHeadings: false,
		rowBreaks: [],
		colBreaks: [],
		tabColor: undefined
	}
}

// A cell whose formula is a shared, array or data table formula (PtgExp, PtgTbl): the key (row * columns + column) of the
// cell it names, the cell whose FORMULA record the SHRFMLA, ARRAY or TABLE record follows.
export interface Following {
	readonly index: number
	readonly row: number
	readonly col: number
	readonly key: number
}

export type Block =
	| { readonly kind: "shared"; readonly tokens: Uint8Array; readonly extra: Uint8Array }
	| { readonly kind: "array"; readonly text: string | undefined; readonly ref: string }
	| { readonly kind: "table"; readonly formula: XlsFormula }

const URL_MONIKER = "e0c9ea79f9bace118c8200aa004ba90b"
const FILE_MONIKER = "0303000000000000c000000000000046"

function guid(data: Uint8Array, at: number): string {
	let out = ""

	for (let k = 0; k < 16; k++) out += (data[at + k] ?? 0).toString(16).padStart(2, "0")

	return out
}

// HyperlinkString (§2.5.135): a count of UTF-16 characters, the trailing NUL among them.
function linkString(cursor: BiffCursor): string {
	const count = cursor.u32()
	const text = cursor.chars(Math.min(count, cursor.left >> 1), true)
	const nul = text.indexOf("\0")

	return nul < 0 ? text : text.slice(0, nul)
}

// The most parent-directory steps a file moniker's path is taken with: a path within MAX_PATH (260 characters) cannot
// climb further, and an unbounded count would build a string of up to 196,605 characters per link.
const MAX_LINK_UP = 255

// HLink (§2.4.140) with its Hyperlink Object (§2.3.7 of [MS-OSHARED]): the target of a URL or file moniker, the
// location, the display text. A link whose file moniker climbs further than MAX_LINK_UP is dropped and noted.
function readLink(record: BiffRecord, losses: SheetLossyReport, sheetName: string): XlsLink | undefined {
	const data = record.data

	if (data.length < 32) return undefined

	const cursor = new BiffCursor(record, 32)
	const flags = u32(data, 28)
	let display: string | undefined
	let target: string | undefined
	let location: string | undefined

	// hlstmfHasDisplayName, or hlstmfSiteGaveDisplayName as other readers take it.
	if ((flags & 0x14) !== 0) display = linkString(cursor)
	if ((flags & 0x80) !== 0) linkString(cursor)
	if ((flags & 0x01) !== 0) {
		if ((flags & 0x100) !== 0) {
			target = linkString(cursor)
		} else {
			const clsid = guid(data, cursor.at)

			cursor.skip(16)

			if (clsid === URL_MONIKER) {
				const size = cursor.u32()
				const end = cursor.at + size
				const text = cursor.chars(Math.min(size, cursor.left) >> 1, true)
				const nul = text.indexOf("\0")

				target = nul < 0 ? text : text.slice(0, nul)
				cursor.at = end
			} else if (clsid === FILE_MONIKER) {
				const up = cursor.u16()

				if (up > MAX_LINK_UP) {
					losses.note("other", sheetName)

					return undefined
				}

				const ansiLength = cursor.u32()
				const ansi = cursor.chars(Math.min(ansiLength, cursor.left), false).replace(/\0.*$/s, "")

				cursor.skip(24)

				const unicodeSize = cursor.u32()
				let path = ansi

				if (unicodeSize > 0) {
					const bytes = cursor.u32()

					cursor.skip(2)
					path = cursor.chars(Math.min(bytes, cursor.left) >> 1, true)
				}

				target = "../".repeat(up) + path.replaceAll("\\", "/")
			} else {
				return undefined
			}
		}
	}
	if ((flags & 0x08) !== 0) location = linkString(cursor)

	if (target === undefined && location === undefined) return undefined

	return { range: range8(data, 0), target, location, display }
}

// Whether a BOF's type is a worksheet's or macro sheet's.
function isSheetSubstream(type: number): boolean {
	return type === 0x0010 || type === 0x0040
}

// The worksheet at `bound` in `stream`, its cells counted into `state`.
export function readSheet(stream: Uint8Array, bound: XlsBoundSheet, state: XlsReadState): XlsSheet {
	const sheet = newSheet(bound)
	const { globals } = state
	const names = globals.namesFrom(bound)
	const cells = sheet.cells
	const texts = new Map<number, string>()
	const following: Following[] = []
	const blocks = new Map<number, Block>()
	// The key the last FORMULA's PtgExp or PtgTbl named, which a SHRFMLA, ARRAY or TABLE record after it belongs to.
	let lastKey = -1
	let lastObject = -1
	// The formula cell a STRING record gives the result of.
	let stringFor = -1
	let depth = 0
	// Between USERSVIEWBEGIN and USERSVIEWEND: a saved custom view, whose page settings are not the sheet's.
	let inCustomView = false
	let first = true
	// A macro sheet's cells are read as their values: its formulas are XLM commands.
	let formulas = true

	const add = (row: number, col: number, xf: number, kind: CellKind, value: number): number => {
		state.takeCell()

		return cells.add(row, col, xf, kind, value)
	}
	const addString = (row: number, col: number, xf: number, text: string | BiffRichString): void => {
		state.extraStrings.push(text)
		add(row, col, xf, CellKind.String, globals.strings.length + state.extraStrings.length - 1)
	}
	// Keeps the block of the last cell naming one, else of the first cell of its range.
	const addBlock = (firstRow: number, firstCol: number, block: Block): void => {
		if (lastKey < 0) state.take("blocks")

		blocks.set(lastKey >= 0 ? lastKey : firstRow * 256 + firstCol, block)
	}

	// A sheet whose BOUNDSHEET offset is past the stream or not at a BOF is left empty, the rest of the workbook read.
	if (bound.offset >= stream.length || u16(stream, bound.offset) !== BOF) {
		state.losses.note("other", bound.name)

		return sheet
	}

	for (const record of biffRecords(stream, bound.offset)) {
		const data = record.data

		state.takeBytes(Math.min(record.end, stream.length) - record.offset, stream.length)

		if (first) {
			first = false

			const type = u16(data, 2)

			// A chart, macro module or globals substream where a worksheet was named.
			if (!isSheetSubstream(type)) {
				state.losses.note("other", bound.name)

				break
			}

			formulas = type === 0x0010

			continue
		}

		if (record.id === BOF) {
			// No sheet is nested in another: the one read has no EOF, and ends here.
			if (isSheetSubstream(u16(data, 2))) break

			depth++

			continue
		}

		if (record.id === EOF) {
			if (depth === 0) break

			depth--

			continue
		}

		if (depth > 0) continue

		if (record.id === USERSVIEWBEGIN || record.id === USERSVIEWEND) {
			inCustomView = record.id === USERSVIEWBEGIN

			continue
		}

		if (inCustomView && CUSTOM_VIEW_RECORDS.has(record.id)) continue

		switch (record.id) {
			// NUMBER
			case 0x0203:
				add(u16(data, 0), u16(data, 2), u16(data, 4), CellKind.Number, f64(data, 6))
				break
			// RK
			case 0x027e:
				add(u16(data, 0), u16(data, 2), u16(data, 4), CellKind.Number, rkNumber(u32(data, 6)))
				break
			// MULRK
			case 0x00bd: {
				const row = u16(data, 0)
				const firstCol = u16(data, 2)
				const count = Math.floor((data.length - 6) / 6)

				for (let k = 0; k < count; k++)
					add(row, firstCol + k, u16(data, 4 + k * 6), CellKind.Number, rkNumber(u32(data, 6 + k * 6)))
				break
			}
			// LABELSST
			case 0x00fd:
				add(u16(data, 0), u16(data, 2), u16(data, 4), CellKind.String, u32(data, 6))
				break
			// LABEL
			case 0x0204:
				addString(u16(data, 0), u16(data, 2), u16(data, 4), new BiffCursor(record, 6).string16())
				break
			// RSTRING (§2.4.219): the text, then its formatting runs (FormatRun, §2.5.129).
			case 0x00d6: {
				const cursor = new BiffCursor(record, 6)
				const text = cursor.string16()
				const count = cursor.u16()
				const runs: BiffRun[] = []

				for (let k = 0; k < count && cursor.left >= 4; k++) runs.push({ from: cursor.u16(), font: cursor.u16() })

				addString(u16(data, 0), u16(data, 2), u16(data, 4), runs.length === 0 ? text : { text, runs })
				break
			}
			// BOOLERR
			case 0x0205:
				add(u16(data, 0), u16(data, 2), u16(data, 4), u8(data, 7) === 0 ? CellKind.Bool : CellKind.Error, u8(data, 6))
				break
			// BLANK
			case 0x0201:
				add(u16(data, 0), u16(data, 2), u16(data, 4), CellKind.Blank, 0)
				break
			// MULBLANK
			case 0x00be: {
				const row = u16(data, 0)
				const firstCol = u16(data, 2)
				const count = Math.floor((data.length - 6) / 2)

				for (let k = 0; k < count; k++) add(row, firstCol + k, u16(data, 4 + k * 2), CellKind.Blank, 0)
				break
			}
			// FORMULA
			case 0x0006: {
				const row = u16(data, 0)
				const col = u16(data, 2)
				const xf = u16(data, 4)
				let index: number

				stringFor = -1

				if (u16(data, 12) === 0xffff) {
					const type = u8(data, 6)

					if (type === 1) index = add(row, col, xf, CellKind.Bool, u8(data, 8))
					else if (type === 2) index = add(row, col, xf, CellKind.Error, u8(data, 8))
					else {
						state.extraStrings.push("")
						index = add(row, col, xf, CellKind.String, globals.strings.length + state.extraStrings.length - 1)

						if (type === 0) stringFor = state.extraStrings.length - 1
					}
				} else {
					index = add(row, col, xf, CellKind.Number, f64(data, 6))
				}

				const size = u16(data, 20)
				const tokens = data.subarray(22, 22 + size)

				lastKey = -1

				if (!formulas) {
					if (size > 0) state.losses.note("formula", bound.name)

					break
				}

				if (size === 5 && (tokens[0] === 0x01 || tokens[0] === 0x02)) {
					lastKey = u16(tokens, 1) * 256 + u16(tokens, 3)
					following.push({ index, row, col, key: lastKey })
				} else if (size > 0) {
					const text = decompileFormula(tokens, data.subarray(22 + size), names)

					if (text === undefined) state.losses.note("formula", bound.name)
					else sheet.formulas.set(index, { kind: "plain", text })
				}
				break
			}
			// STRING: the text result of the formula before it.
			case 0x0207:
				if (stringFor >= 0) state.extraStrings[stringFor] = new BiffCursor(record, 0).string16()

				stringFor = -1
				break
			// SHRFMLA
			case 0x04bc: {
				const size = u16(data, 8)

				addBlock(u16(data, 0), u8(data, 4), {
					kind: "shared",
					tokens: data.subarray(10, 10 + size),
					extra: data.subarray(10 + size)
				})
				break
			}
			// ARRAY
			case 0x0221: {
				const range = { firstRow: u16(data, 0), lastRow: u16(data, 2), firstCol: u8(data, 4), lastCol: u8(data, 5) }
				const size = u16(data, 12)

				addBlock(range.firstRow, range.firstCol, {
					kind: "array",
					text: decompileFormula(data.subarray(14, 14 + size), data.subarray(14 + size), names),
					ref: rangeText(range, cellRef)
				})
				break
			}
			// TABLE: a data table, its row input cell first; a one-input table's fRw says which input it is.
			case 0x0236: {
				const range = { firstRow: u16(data, 0), lastRow: u16(data, 2), firstCol: u8(data, 4), lastCol: u8(data, 5) }
				const flags = u16(data, 6)
				const twoInputs = (flags & 0x08) !== 0

				addBlock(range.firstRow, range.firstCol, {
					kind: "table",
					formula: {
						kind: "dataTable",
						ref: rangeText(range, cellRef),
						r1: cellRef(u16(data, 8), u16(data, 10) & 0xff),
						r2: twoInputs ? cellRef(u16(data, 12), u16(data, 14) & 0xff) : undefined,
						rowInput: !twoInputs && (flags & 0x04) !== 0
					}
				})
				break
			}
			// ROW
			case 0x0208: {
				const flags = u16(data, 12)
				const height = u16(data, 6) & 0x7fff

				state.take("rows")
				sheet.rows.set(u16(data, 0), {
					height: height > 0 ? height : undefined,
					custom: (flags & 0x40) !== 0,
					hidden: (flags & 0x20) !== 0,
					level: flags & 0x07,
					collapsed: (flags & 0x10) !== 0,
					xf: (flags & 0x80) !== 0 ? u16(data, 14) & 0x0fff : undefined
				})
				break
			}
			// COLINFO
			case 0x007d: {
				const flags = u16(data, 8)

				state.take("colRanges")
				sheet.cols.push({
					first: u16(data, 0),
					last: Math.min(u16(data, 2), 0xff),
					width: u16(data, 4),
					xf: u16(data, 6),
					hidden: (flags & 0x01) !== 0,
					custom: (flags & 0x02) !== 0,
					level: (flags >> 8) & 0x07,
					collapsed: (flags & 0x1000) !== 0
				})
				break
			}
			// DEFCOLWIDTH
			case 0x0055:
				sheet.baseColWidth = u16(data, 0)
				break
			// STANDARDWIDTH
			case 0x0099:
				sheet.defaultColWidth = u16(data, 0) / 256
				break
			// DEFAULTROWHEIGHT: with fDyZero, the height is what the hidden rows had.
			case 0x0225:
				if ((u16(data, 0) & 0x02) !== 0) sheet.defaultRowHidden = true
				else if (u16(data, 2) > 0) sheet.defaultRowHeight = u16(data, 2)
				break
			// MERGEDCELLS
			case 0x00e5: {
				const count = u16(data, 0)

				for (let k = 0; k < count && 2 + k * 8 + 8 <= data.length; k++) {
					state.take("merges")
					sheet.merges.push(range8(data, 2 + k * 8))
				}
				break
			}
			// OBJ: its FtCmo says which object the next TXO belongs to.
			case 0x005d: {
				const type = u16(data, 0) === 0x15 ? u16(data, 4) : -1

				lastObject = type < 0 ? -1 : u16(data, 6)

				// Notes are read; a drop-down (an AutoFilter's or a list validation's arrow) goes with its owner.
				if (type === 0x05) state.losses.note("chart", bound.name)
				else if (type >= 0 && type !== 0x19 && type !== 0x14) state.losses.note("picture", bound.name)
				break
			}
			// CF, CF12, DV, SXVIEW: conditional formats, data validation and pivot tables are not read.
			case 0x01b1:
			case 0x087a:
				state.losses.note("conditionalFormat", bound.name)
				break
			case 0x01be:
				state.losses.note("dataValidation", bound.name)
				break
			case 0x00b0:
				state.losses.note("pivotTable", bound.name)
				break
			// TXO: the text of the object before it, in the Continue records after it.
			case 0x01b6: {
				const length = u16(data, 10)
				const start = record.breaks[0]

				if (lastObject >= 0 && start !== undefined && length > 0)
					texts.set(lastObject, new BiffCursor(record, start).chars(length, false))
				break
			}
			// NOTE
			case 0x001c: {
				const cursor = new BiffCursor(record, 8)
				const text = texts.get(u16(data, 6)) ?? ""

				state.take("notes")
				// Any number of notes may name one object's text, which each writes in full.
				state.takeBytes(text.length, stream.length)
				sheet.notes.push({
					row: u16(data, 0),
					col: u16(data, 2),
					shown: (u16(data, 4) & 0x02) !== 0,
					author: cursor.left >= 3 ? cursor.string16() : "",
					text
				})
				break
			}
			// HLINK
			case 0x01b8: {
				const link = readLink(record, state.losses, bound.name)

				if (link !== undefined) {
					state.take("links")
					sheet.links.push(link)
				}
				break
			}
			// WINDOW2
			case 0x023e: {
				const flags = u16(data, 0)
				const view = sheet.view

				view.formulas = (flags & 0x01) !== 0
				view.grid = (flags & 0x02) !== 0
				view.headers = (flags & 0x04) !== 0
				view.zeros = (flags & 0x10) !== 0
				view.rightToLeft = (flags & 0x40) !== 0
				view.selected = (flags & 0x200) !== 0
				view.topRow = u16(data, 2)
				view.leftCol = u16(data, 4)

				if ((flags & 0x08) === 0) view.frozen = null
				else view.frozen = { rows: 0, cols: 0, topRow: 0, leftCol: 0 }
				break
			}
			// PANE
			case 0x0041:
				if (sheet.view.frozen !== null)
					sheet.view.frozen = { cols: u16(data, 0), rows: u16(data, 2), topRow: u16(data, 4), leftCol: u16(data, 6) }
				else if (u16(data, 0) > 0 || u16(data, 2) > 0)
					sheet.view.split = { x: u16(data, 0), y: u16(data, 2), topRow: u16(data, 4), leftCol: u16(data, 6) }
				break
			// SCL
			case 0x00a0: {
				const den = u16(data, 2)

				if (den > 0) sheet.view.zoom = Math.round((u16(data, 0) * 100) / den)
				break
			}
			// HEADER, FOOTER
			case 0x0014:
				if (data.length > 0) sheet.header = new BiffCursor(record, 0).string16()
				break
			case 0x0015:
				if (data.length > 0) sheet.footer = new BiffCursor(record, 0).string16()
				break
			// PROTECT, PASSWORD, OBJPROTECT, SCENPROTECT
			case 0x0012:
				sheet.protection = u16(data, 0) === 1 ? (sheet.protection ?? { password: 0, objects: false, scenarios: false }) : null
				break
			case 0x0013:
				if (sheet.protection !== null) sheet.protection = { ...sheet.protection, password: u16(data, 0) }
				break
			case 0x0063:
				if (sheet.protection !== null) sheet.protection = { ...sheet.protection, objects: u16(data, 0) === 1 }
				break
			case 0x00dd:
				if (sheet.protection !== null) sheet.protection = { ...sheet.protection, scenarios: u16(data, 0) === 1 }
				break
			// AUTOFILTERINFO
			case 0x009d:
				sheet.autoFilter = true
				break
			// AUTOFILTER: a column's criteria, not read; the rows they hide stay hidden.
			case 0x009e:
				state.losses.note("filter", bound.name)
				break
			// WSBOOL
			case 0x0081: {
				const flags = u16(data, 0)

				sheet.summaryBelow = (flags & 0x40) !== 0
				sheet.summaryRight = (flags & 0x80) !== 0
				sheet.fitToPage = (flags & 0x100) !== 0
				break
			}
			// LEFTMARGIN, RIGHTMARGIN, TOPMARGIN, BOTTOMMARGIN
			case 0x0026:
				sheet.margins.left = f64(data, 0)
				break
			case 0x0027:
				sheet.margins.right = f64(data, 0)
				break
			case 0x0028:
				sheet.margins.top = f64(data, 0)
				break
			case 0x0029:
				sheet.margins.bottom = f64(data, 0)
				break
			// SETUP
			case 0x00a1: {
				const flags = u16(data, 10)
				const valid = (flags & 0x04) === 0

				sheet.setup = {
					paperSize: valid ? u16(data, 0) : undefined,
					scale: valid ? u16(data, 2) : undefined,
					orientation: !valid || (flags & 0x40) !== 0 ? undefined : (flags & 0x02) !== 0 ? "portrait" : "landscape",
					firstPage: (flags & 0x80) !== 0 ? i16(data, 4) : undefined,
					fitWidth: u16(data, 6),
					fitHeight: u16(data, 8),
					headerMargin: f64(data, 16),
					footerMargin: f64(data, 24)
				}
				break
			}
			case 0x0083:
				sheet.centerHorizontally = u16(data, 0) === 1
				break
			case 0x0084:
				sheet.centerVertically = u16(data, 0) === 1
				break
			case 0x002b:
				sheet.printGrid = u16(data, 0) === 1
				break
			case 0x002a:
				sheet.printHeadings = u16(data, 0) === 1
				break
			// HORIZONTALPAGEBREAKS, VERTICALPAGEBREAKS: each break is the first row (column) of a new page.
			case 0x001b:
			case 0x001a: {
				const breaks = record.id === 0x001b ? sheet.rowBreaks : sheet.colBreaks
				const count = u16(data, 0)

				for (let k = 0; k < count && 2 + k * 6 + 2 <= data.length; k++) {
					state.take("breaks")
					breaks.push(u16(data, 2 + k * 6))
				}
				break
			}
			default:
				break
		}
	}

	resolveFollowing(sheet, following, blocks, globals, (count: number) => state.losses.note("formula", bound.name, count))

	return sheet
}

// The formulas of cells that name a shared, array or data table formula. A shared formula's cells become one
// SpreadsheetML shared formula: its first cell in reading order holds the text and the range of the cells, the others
// its index. The first cell of an array formula or data table holds it; its other cells keep their values.
export function resolveFollowing(
	sheet: XlsSheet,
	following: readonly Following[],
	blocks: ReadonlyMap<number, Block>,
	globals: XlsGlobals,
	unread: (count: number) => void
): void {
	const names = globals.namesFrom(sheet.bound)
	const groups = new Map<number, Following[]>()

	for (const cell of following) {
		const block = blocks.get(cell.key)

		// No SHRFMLA, ARRAY or TABLE record for it: the cell keeps its value.
		if (block === undefined) {
			unread(1)

			continue
		}

		if (block.kind !== "shared") {
			if (cell.key !== cell.row * globals.columns + cell.col) continue
			if (block.kind === "array") {
				if (block.text === undefined) unread(1)
				else sheet.formulas.set(cell.index, { kind: "array", text: block.text, ref: block.ref })
			} else {
				sheet.formulas.set(cell.index, block.formula)
			}

			continue
		}

		const group = groups.get(cell.key)

		if (group === undefined) groups.set(cell.key, [cell])
		else group.push(cell)
	}

	let next = 0

	for (const [key, cells] of groups) {
		const block = blocks.get(key)

		if (block?.kind !== "shared") continue

		let master = cells[0] as Following
		let range: XlsRange = { firstRow: master.row, lastRow: master.row, firstCol: master.col, lastCol: master.col }

		for (const cell of cells) {
			if (cell.row < master.row || (cell.row === master.row && cell.col < master.col)) master = cell

			range = {
				firstRow: Math.min(range.firstRow, cell.row),
				lastRow: Math.max(range.lastRow, cell.row),
				firstCol: Math.min(range.firstCol, cell.col),
				lastCol: Math.max(range.lastCol, cell.col)
			}
		}

		const text = decompileFormula(block.tokens, block.extra, names, master, globals.dialect)

		if (text === undefined) {
			unread(cells.length)

			continue
		}

		if (cells.length === 1) {
			sheet.formulas.set(master.index, { kind: "plain", text })

			continue
		}

		const si = next++

		sheet.formulas.set(master.index, { kind: "sharedMaster", text, ref: rangeText(range, cellRef), si })

		for (const cell of cells) if (cell !== master) sheet.formulas.set(cell.index, { kind: "shared", si })
	}
}
