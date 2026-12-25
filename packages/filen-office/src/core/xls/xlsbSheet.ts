import { cellRef } from "../xlsx/write/text"
import { f64, i32, rkNumber, u32 } from "./biff"
import { BIFF12, decompileFormula } from "./formula"
import {
	CellKind,
	DEFAULT_ROW_TWIPS,
	newSheet,
	rangeText,
	resolveFollowing,
	XLS_PROTECTION_LOCKS,
	type Block,
	type Following,
	type XlsProtectionLock,
	type XlsRange,
	type XlsReadState,
	type XlsSheet,
	type XlsSetup
} from "./sheet"
import { brtColor, rfx, richString, wideString, XlsbRecords } from "./xlsbRecords"
import type { XlsBoundSheet } from "./workbook"

// A worksheet or macro sheet part of an .xlsb ([MS-XLSB] §2.1.7.62): its cells (values, cell formats and formulas),
// rows and columns, merged areas, hyperlinks, view, protection and page setup, into the sheet the BIFF8 reader fills.
// Its notes are in a part of their own (readXlsbComments).

const R = {
	rowHdr: 0,
	cellBlank: 1,
	cellRk: 2,
	cellError: 3,
	cellBool: 4,
	cellReal: 5,
	cellSt: 6,
	cellIsst: 7,
	fmlaString: 8,
	fmlaNum: 9,
	fmlaBool: 10,
	fmlaError: 11,
	shortBlank: 12,
	shortRk: 13,
	shortError: 14,
	shortBool: 15,
	shortReal: 16,
	shortSt: 17,
	shortIsst: 18,
	colInfo: 60,
	cellRString: 62,
	beginWsView: 137,
	wsProp: 147,
	pane: 151,
	beginAFilter: 161,
	beginFilterColumn: 163,
	mergeCell: 176,
	beginRwBrk: 392,
	beginColBrk: 394,
	brk: 396,
	beginUserShView: 423,
	endUserShView: 424,
	endUserShViews: 425,
	arrFmla: 426,
	shrFmla: 427,
	table: 428,
	beginConditionalFormatting: 461,
	margins: 476,
	printOptions: 477,
	pageSetup: 478,
	beginHeaderFooter: 479,
	wsFmtInfo: 485,
	hLink: 494,
	beginSortState: 530,
	sheetProtection: 535,
	drawing: 550,
	beginDVals: 573,
	beginOleObjects: 638,
	listPart: 661,
	sheetProtectionIso: 678,
	beginConditionalFormatting14: 1046,
	beginDVals14: 1054,
	beginSparklineGroups: 1058
} as const

const LAST_ROW = BIFF12.lastRow
const LAST_COL = BIFF12.lastCol

// The cached value and the CellParsedFormula's offset in a formula record, after its Cell.
interface FormulaCell {
	readonly index: number
	readonly row: number
	readonly col: number
	readonly at: number
}

// `bytes`, the part of `bound`; `links`: its relationship ids' external targets (hyperlinks).
export function readXlsbSheet(bytes: Uint8Array, bound: XlsBoundSheet, state: XlsReadState, links: ReadonlyMap<string, string>): XlsSheet {
	const sheet = newSheet(bound)
	const { globals, losses } = state
	const names = globals.namesFrom(bound)
	const cells = sheet.cells
	const columns = globals.columns
	const following: Following[] = []
	const blocks = new Map<number, Block>()
	const records = new XlsbRecords(bytes)
	const data = records.bytes
	// A macro sheet's cells are read as their values: its formulas are XLM commands.
	const formulas = bound.kind === "worksheet"
	let row = 0
	let lastCol = -1
	// The key the last formula's PtgExp named, which a BrtShrFmla, BrtArrFmla or BrtTable after it belongs to.
	let lastKey = -1
	let views = 0
	// In a saved custom view, whose pane, page settings and filter are not the sheet's.
	let inCustomView = false
	let breaks: number[] | null = null
	let headerMargin = 0.5
	let footerMargin = 0.5

	const add = (col: number, xf: number, kind: CellKind, value: number): number => {
		state.takeCell()

		return cells.add(row, col, xf, kind, value)
	}
	const addString = (
		col: number,
		xf: number,
		text: string | { text: string; runs: readonly { from: number; font: number }[] | null }
	): number => {
		state.extraStrings.push(text)

		return add(col, xf, CellKind.String, globals.strings.length + state.extraStrings.length - 1)
	}
	// Keeps the block of the last cell naming one, else of the first cell of its range.
	const addBlock = (range: XlsRange, block: Block): void => {
		if (lastKey < 0) state.take("blocks")

		blocks.set(lastKey >= 0 ? lastKey : range.firstRow * columns + range.firstCol, block)
	}
	// A CellParsedFormula (§2.5.98.4) at `at` in the record: cce, the tokens, cb, the extra data.
	const formula = (cell: FormulaCell): void => {
		const start = records.start + cell.at

		lastKey = -1

		if (start + 4 > records.end) return

		const size = u32(data, start)

		if (size === 0) return
		if (!formulas || start + 4 + size > records.end) {
			losses.note("formula", bound.name)

			return
		}

		const tokens = data.subarray(start + 4, start + 4 + size)
		const extraAt = start + 4 + size
		const extraSize = extraAt + 4 <= records.end ? Math.min(u32(data, extraAt), records.end - extraAt - 4) : 0
		const extra = data.subarray(Math.min(extraAt + 4, records.end), Math.min(extraAt + 4 + extraSize, records.end))

		// PtgExp (§2.5.98.40): the row of the cell holding the shared or array formula; its column is in PtgExtraCol.
		if (size === 5 && tokens[0] === 0x01) {
			lastKey = u32(tokens, 1) * columns + u32(extra, 0)
			following.push({ index: cell.index, row: cell.row, col: cell.col, key: lastKey })

			return
		}

		const text = decompileFormula(tokens, extra, names, null, BIFF12)

		if (text === undefined) losses.note("formula", bound.name)
		else sheet.formulas.set(cell.index, { kind: "plain", text })
	}
	// The SharedParsedFormula or ArrayParsedFormula at `at` in the record: its tokens and extra data.
	const parsed = (at: number): { readonly tokens: Uint8Array; readonly extra: Uint8Array } => {
		const start = Math.min(records.start + at, records.end)
		const size = start + 4 <= records.end ? Math.min(u32(data, start), records.end - start - 4) : 0
		const extraAt = start + 4 + size
		const extraSize = extraAt + 4 <= records.end ? Math.min(u32(data, extraAt), records.end - extraAt - 4) : 0

		return {
			tokens: data.subarray(start + 4, start + 4 + size),
			extra: data.subarray(Math.min(extraAt + 4, records.end), Math.min(extraAt + 4 + extraSize, records.end))
		}
	}

	while (records.next()) {
		const id = records.id
		const at = records.start

		// Cells: a Cell (§2.5.10), its column and style; a short record's column is the one after the last cell's.
		if (id <= R.shortIsst || id === R.cellRString) {
			if (id === R.rowHdr) {
				readRow(sheet, records, state)
				row = records.u32(0)
				lastCol = -1

				continue
			}

			const short = id >= R.shortBlank && id <= R.shortIsst
			const col = short ? lastCol + 1 : records.u32(0)
			const xf = Math.min(records.u32(short ? 0 : 4) & 0xffffff, 0xffff)
			const value = short ? 4 : 8

			lastCol = col

			if (col > LAST_COL || row > LAST_ROW) continue

			switch (id) {
				case R.cellBlank:
				case R.shortBlank:
					add(col, xf, CellKind.Blank, 0)
					break
				case R.cellRk:
				case R.shortRk:
					add(col, xf, CellKind.Number, rkNumber(records.u32(value)))
					break
				case R.cellError:
				case R.shortError:
					add(col, xf, CellKind.Error, records.u8(value))
					break
				case R.cellBool:
				case R.shortBool:
					add(col, xf, CellKind.Bool, records.u8(value))
					break
				case R.cellReal:
				case R.shortReal:
					add(col, xf, CellKind.Number, f64(data, at + value))
					break
				case R.cellSt:
				case R.shortSt:
					addString(col, xf, wideString(data, at + value, records.end)?.text ?? "")
					break
				case R.cellIsst:
				case R.shortIsst:
					add(col, xf, CellKind.String, records.u32(value))
					break
				case R.cellRString: {
					const read = richString(data, at + value, records.end)

					addString(col, xf, read === undefined ? "" : read.runs === null ? read.text : { text: read.text, runs: read.runs })
					break
				}
				case R.fmlaNum:
					formula({ index: add(col, xf, CellKind.Number, f64(data, at + 8)), row, col, at: 8 + 8 + 2 })
					break
				case R.fmlaBool:
					formula({ index: add(col, xf, CellKind.Bool, records.u8(8)), row, col, at: 8 + 1 + 2 })
					break
				case R.fmlaError:
					formula({ index: add(col, xf, CellKind.Error, records.u8(8)), row, col, at: 8 + 1 + 2 })
					break
				case R.fmlaString: {
					const text = wideString(data, at + 8, records.end)

					formula({ index: addString(col, xf, text?.text ?? ""), row, col, at: (text?.next ?? records.end) - at + 2 })
					break
				}
				default:
					break
			}

			continue
		}

		// The views' end closes one whose own end is missing: the sheet's records go on after it.
		if (id === R.beginUserShView || id === R.endUserShView || id === R.endUserShViews) {
			inCustomView = id === R.beginUserShView

			continue
		}

		if (inCustomView) continue

		switch (id) {
			case R.shrFmla:
				addBlock(rfx(data, at), { kind: "shared", ...parsed(16) })
				break
			case R.arrFmla: {
				const range = rfx(data, at)
				const { tokens, extra } = parsed(17)

				addBlock(range, {
					kind: "array",
					text: decompileFormula(tokens, extra, names, null, BIFF12),
					ref: rangeText(range, cellRef)
				})
				break
			}
			// BrtTable (§2.4.846): a data table, its row input cell first; a one-input table's fRow says which it is.
			case R.table: {
				const range = rfx(data, at)
				const flags = records.u8(32)
				const twoInputs = (flags & 0x02) !== 0

				addBlock(range, {
					kind: "table",
					formula: {
						kind: "dataTable",
						ref: rangeText(range, cellRef),
						r1: cellRef(records.u32(16), records.u32(20)),
						r2: twoInputs ? cellRef(records.u32(24), records.u32(28)) : undefined,
						rowInput: !twoInputs && (flags & 0x01) !== 0
					}
				})
				break
			}
			case R.colInfo: {
				const flags = records.u16(16)

				state.take("colRanges")
				sheet.cols.push({
					first: Math.min(records.u32(0), LAST_COL),
					last: Math.min(records.u32(4), LAST_COL),
					width: records.u32(8),
					xf: Math.min(records.u32(12), 0xffff),
					hidden: (flags & 0x01) !== 0,
					custom: (flags & 0x02) !== 0,
					level: (flags >> 8) & 0x07,
					collapsed: (flags & 0x1000) !== 0
				})
				break
			}
			case R.wsProp: {
				const flags = records.u8(0) | (records.u8(1) << 8) | (records.u8(2) << 16)

				sheet.summaryBelow = (flags & 0x40) !== 0
				sheet.summaryRight = (flags & 0x80) !== 0
				sheet.fitToPage = (flags & 0x100) !== 0

				if (records.u8(3) >> 1 !== 0) sheet.tabColor = brtColor(globals, data, at + 3)
				break
			}
			case R.wsFmtInfo: {
				const width = records.u32(0)
				const height = records.u16(6)

				if (width !== 0xffffffff) sheet.defaultColWidth = width / 256

				sheet.baseColWidth = records.u16(4)
				sheet.defaultRowHidden = (records.u16(8) & 0x02) !== 0

				if (height > 0) sheet.defaultRowHeight = height
				break
			}
			// The first view (workbook view 0) is the sheet's; its pane follows it.
			case R.beginWsView: {
				views++

				if (views > 1) break

				const flags = records.u16(0)
				const view = sheet.view
				const zoom = records.u16(18)

				view.formulas = (flags & 0x02) !== 0
				view.grid = (flags & 0x04) !== 0
				view.headers = (flags & 0x08) !== 0
				view.zeros = (flags & 0x10) !== 0
				view.rightToLeft = (flags & 0x20) !== 0
				view.selected = (flags & 0x40) !== 0
				view.topRow = Math.min(records.u32(6), LAST_ROW)
				view.leftCol = Math.min(records.u32(10), LAST_COL)

				if (zoom > 0) view.zoom = zoom
				break
			}
			case R.pane:
				if (views === 1 && (records.u8(28) & 0x03) !== 0) {
					sheet.view.frozen = {
						cols: Math.min(Math.max(0, Math.round(f64(data, at))), LAST_COL),
						rows: Math.min(Math.max(0, Math.round(f64(data, at + 8))), LAST_ROW),
						topRow: Math.min(records.u32(16), LAST_ROW),
						leftCol: Math.min(records.u32(20), LAST_COL)
					}
				} else if (views === 1) {
					// Not frozen: the split's position in twips.
					const x = Math.max(0, f64(data, at))
					const y = Math.max(0, f64(data, at + 8))

					if (Number.isFinite(x) && Number.isFinite(y) && (x > 0 || y > 0))
						sheet.view.split = {
							x,
							y,
							topRow: Math.min(records.u32(16), LAST_ROW),
							leftCol: Math.min(records.u32(20), LAST_COL)
						}
				}
				break
			case R.mergeCell: {
				const range = rfx(data, at)

				if (range.lastRow <= LAST_ROW && range.lastCol <= LAST_COL) {
					state.take("merges")
					sheet.merges.push(range)
				}
				break
			}
			// BrtHLink (§2.4.693): the range, the relationship of its target, the location, a tooltip, the display text.
			case R.hLink: {
				const range = rfx(data, at)
				const relationship = wideString(data, at + 16, records.end)
				const location = relationship === undefined ? undefined : wideString(data, relationship.next, records.end)
				const tooltip = location === undefined ? undefined : wideString(data, location.next, records.end)
				const display = tooltip === undefined ? undefined : wideString(data, tooltip.next, records.end)
				const target = relationship?.text === null || relationship === undefined ? undefined : links.get(relationship.text)
				const place = location?.text === null || location?.text === "" ? undefined : location?.text

				if ((target !== undefined || place !== undefined) && range.lastRow <= LAST_ROW && range.lastCol <= LAST_COL) {
					state.take("links")
					sheet.links.push({
						range,
						target,
						location: place,
						display: display?.text === null || display?.text === "" ? undefined : display?.text
					})
				}
				break
			}
			// BrtSheetProtection (§2.4.794): fObjects, fScenarios and the flags after them say what may still be done (1:
			// allowed); a flag past a short record keeps its default.
			case R.sheetProtection: {
				if (records.u32(2) !== 1) {
					sheet.protection = null
					break
				}

				const locks = { ...XLS_PROTECTION_LOCKS } as Record<XlsProtectionLock, boolean>
				let offset = 14

				for (const name of Object.keys(XLS_PROTECTION_LOCKS) as XlsProtectionLock[]) {
					if (offset + 4 <= records.size) locks[name] = records.u32(offset) === 0
					offset += 4
				}

				sheet.protection = { password: records.u16(0), objects: records.u32(6) === 0, scenarios: records.u32(10) === 0, locks }
				break
			}
			// Its hash has no place in the copy: the protection that follows stays, without its password.
			case R.sheetProtectionIso:
				if (records.u32(68) > 0) losses.note("protectionPassword", bound.name)
				break
			case R.margins:
				sheet.margins.left = f64(data, at)
				sheet.margins.right = f64(data, at + 8)
				sheet.margins.top = f64(data, at + 16)
				sheet.margins.bottom = f64(data, at + 24)
				headerMargin = f64(data, at + 32)
				footerMargin = f64(data, at + 40)
				sheet.setup = { ...(sheet.setup ?? noSetup()), headerMargin, footerMargin }
				break
			// BrtPageSetup (§2.4.722): fLandscape, fNoOrient, fUsePage.
			case R.pageSetup: {
				const flags = records.u16(32)
				const paper = records.u32(0)
				const scale = records.u32(4)

				sheet.setup = {
					paperSize: paper > 0 ? paper : undefined,
					scale: scale > 0 ? scale : undefined,
					orientation: (flags & 0x40) !== 0 ? undefined : (flags & 0x02) !== 0 ? "landscape" : "portrait",
					firstPage: (flags & 0x80) !== 0 ? i32(data, at + 20) : undefined,
					fitWidth: records.u32(24),
					fitHeight: records.u32(28),
					headerMargin,
					footerMargin
				}
				break
			}
			case R.printOptions: {
				const flags = records.u16(0)

				sheet.centerHorizontally = (flags & 0x01) !== 0
				sheet.centerVertically = (flags & 0x02) !== 0
				sheet.printHeadings = (flags & 0x04) !== 0
				sheet.printGrid = (flags & 0x08) !== 0
				break
			}
			// BrtBeginHeaderFooter (§2.4.90): the odd-page header and footer; the even- and first-page ones are not kept.
			case R.beginHeaderFooter: {
				const header = wideString(data, at + 2, records.end)
				const footer = header === undefined ? undefined : wideString(data, header.next, records.end)

				sheet.header = header?.text ?? ""
				sheet.footer = footer?.text ?? ""

				if ((records.u16(0) & 0x03) !== 0) losses.note("pageSetup", bound.name)
				break
			}
			case R.beginRwBrk:
				breaks = sheet.rowBreaks
				break
			case R.beginColBrk:
				breaks = sheet.colBreaks
				break
			// BrtBrk (§2.4.315): a manual break before row (column) unRwCol.
			case R.brk:
				if (breaks !== null && records.u32(12) !== 0) {
					state.take("breaks")
					breaks.push(records.u32(0))
				}
				break
			case R.beginAFilter:
				sheet.autoFilter = true
				break
			// AutoFilter criteria and sort state are not read; the rows they hide stay hidden.
			case R.beginFilterColumn:
			case R.beginSortState:
				losses.note("filter", bound.name)
				break
			case R.beginConditionalFormatting:
			case R.beginConditionalFormatting14:
				losses.note("conditionalFormat", bound.name)
				break
			case R.beginDVals:
			case R.beginDVals14:
				losses.note("dataValidation", bound.name)
				break
			// Pictures, charts and shapes are in the drawing part, which is not read.
			case R.drawing:
			case R.beginOleObjects:
				losses.note("picture", bound.name)
				break
			case R.listPart:
				losses.note("table", bound.name)
				break
			case R.beginSparklineGroups:
				losses.note("sparkline", bound.name)
				break
			default:
				break
		}
	}

	resolveFollowing(sheet, following, blocks, globals, (count: number) => losses.note("formula", bound.name, count))

	return sheet
}

function noSetup(): XlsSetup {
	return {
		paperSize: undefined,
		scale: undefined,
		orientation: undefined,
		fitWidth: 1,
		fitHeight: 1,
		firstPage: undefined,
		headerMargin: 0.5,
		footerMargin: 0.5
	}
}

// BrtRowHdr (§2.4.772): a row's height, style, outline level and visibility. The specification has miyRw ignored unless
// the height was set by hand (fUnsynced), but Excel stores the height it fitted to the row's content there, and nothing
// measures the rows again: one that differs from the sheet's default is kept. A row at the default height takes no entry.
function readRow(sheet: XlsSheet, records: XlsbRecords, state: XlsReadState): void {
	const index = records.u32(0)
	const flags = records.u16(10)
	const custom = (flags & 0x2000) !== 0
	const hidden = (flags & 0x1000) !== 0
	const level = (flags >> 8) & 0x07
	const collapsed = (flags & 0x0800) !== 0
	const styled = (flags & 0x4000) !== 0
	const stored = records.u16(8)
	const height = custom || (stored > 0 && stored !== (sheet.defaultRowHeight ?? DEFAULT_ROW_TWIPS)) ? stored : undefined

	if (index > LAST_ROW) return
	// Where rows without a record are hidden, the record alone shows the row.
	if (height === undefined && !(hidden || level > 0 || collapsed || styled || sheet.defaultRowHidden)) return

	state.take("rows")
	sheet.rows.set(index, {
		height,
		custom,
		hidden,
		level,
		collapsed,
		xf: styled ? Math.min(records.u32(4), 0xffff) : undefined
	})
}

// A comments part ([MS-XLSB] §2.1.7.8): its authors, then each comment's cell and text.
export function readXlsbComments(bytes: Uint8Array, sheet: XlsSheet, state: XlsReadState): void {
	const records = new XlsbRecords(bytes)
	const authors: string[] = []
	let cell: { readonly row: number; readonly col: number; readonly author: number } | null = null

	while (records.next()) {
		switch (records.id) {
			// BrtCommentAuthor
			case 632:
				state.take("notes")
				authors.push(wideString(records.bytes, records.start, records.end)?.text ?? "")
				break
			// BrtBeginComment: the author, the cell (the first of its UncheckedRfX).
			case 635:
				cell = { author: records.u32(0) | 0, row: records.u32(4), col: records.u32(12) }
				break
			// BrtCommentText
			case 637:
				if (cell !== null && cell.row <= LAST_ROW && cell.col <= LAST_COL) {
					state.take("notes")
					sheet.notes.push({
						row: cell.row,
						col: cell.col,
						author: authors[cell.author] ?? "",
						text: richString(records.bytes, records.start, records.end)?.text ?? "",
						shown: false
					})
				}

				cell = null
				break
			default:
				break
		}
	}
}
