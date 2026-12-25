import type { SheetLossyReport } from "../ods/convert/report"
import type { BiffRichString } from "./biff"
import { XlsxReadError } from "../xlsx/read/errors"
import { XlsReadError } from "./errors"
import { BIFF12 } from "./formula"
import { brtColor, richString, wideString, XlsbRecords } from "./xlsbRecords"
import { XLNM, XlsGlobals, type XlsBorder, type XlsSheetKind, type XlsXf } from "./workbook"

// The workbook part of an .xlsb ([MS-XLSB] §2.1.7.61), its styles (§2.1.7.50) and shared strings (§2.1.7.45), read
// into the globals the BIFF8 reader fills: sheets, defined names, the links 3-D references go through, number
// formats, fonts, cell formats and the palette. Colors other than palette ones are extended colors of the globals.

const R = {
	name: 39,
	font: 43,
	fmt: 44,
	fill: 45,
	border: 46,
	xf: 47,
	wbProp: 153,
	bundleSh: 156,
	bookView: 158,
	supBookSrc: 355,
	supSelf: 357,
	supSame: 358,
	placeholderName: 361,
	externSheet: 362,
	indexedColor: 475,
	bookProtection: 534,
	beginCellXfs: 617,
	endCellXfs: 618,
	supAddin: 667,
	bookProtectionIso: 677,
	sstItem: 19
} as const

// BrtName flags (§2.4.718): fHidden, fFunc | fOB | fProc (a macro), fBuiltin.
const NAME_HIDDEN = 0x01
const NAME_MACRO = 0x0e
const NAME_BUILTIN = 0x20
// A font name's length in BIFF8, where it is a byte: every formatted run of a text writes its font's name.
const MAX_FONT_NAME = 255
// BrtFill fls: a gradient fill.
const GRADIENT = 0x28

// A sheet of the workbook as BrtBundleSh names it.
export interface XlsbSheetEntry {
	readonly name: string
	readonly state: "visible" | "hidden" | "veryHidden"
	// The relationship that names its part; null for a module sheet.
	readonly relationshipId: string | null
}

// The globals of a workbook.bin, with its sheets in order, and whether its protection has a password hash the copy
// cannot hold. A part that does not read as one throws an XlsReadError.
export function readXlsbWorkbook(bytes: Uint8Array): { globals: XlsGlobals; sheets: XlsbSheetEntry[]; hashedProtection: boolean } {
	const globals = new XlsGlobals(BIFF12)
	const sheets: XlsbSheetEntry[] = []
	let hashedProtection = false
	const records = new XlsbRecords(bytes)
	const data = records.bytes
	let first = true

	while (records.next()) {
		// BrtBeginBook (§2.4.10) opens every workbook part.
		if (first) {
			first = false

			if (records.id !== 131) throw new XlsReadError("malformed", "the workbook part does not open with BrtBeginBook")
		}

		switch (records.id) {
			case R.bundleSh: {
				const state = records.u32(0)
				const strings = bundleStrings(data, records.start + 8, records.end) ?? bundleStrings(data, records.start + 12, records.end)

				sheets.push({
					name: strings?.name ?? "",
					state: state === 1 ? "hidden" : state === 2 ? "veryHidden" : "visible",
					relationshipId: strings?.id ?? null
				})
				break
			}
			case R.wbProp:
				globals.date1904 = (records.u32(0) & 0x01) !== 0
				break
			case R.bookView:
				globals.activeTab = records.u32(24)
				break
			case R.bookProtection: {
				const flags = records.u16(4)

				globals.protection.structure = (flags & 0x01) !== 0
				globals.protection.windows = (flags & 0x02) !== 0
				globals.protection.password = records.u16(0)
				break
			}
			// Its hash has no place in the copy: the protection stays, without its password.
			case R.bookProtectionIso:
				if (records.u32(10) > 0) hashedProtection = true
				break
			case R.supSelf:
				globals.supBooks.push({ kind: "self", names: [] })
				break
			// A same-sheet or add-in link: the names its BrtPlaceholderName records give are taken as written.
			case R.supSame:
			case R.supAddin:
				globals.supBooks.push({ kind: "addIn", names: [] })
				break
			case R.supBookSrc:
				globals.supBooks.push({ kind: "external", names: [] })
				break
			case R.placeholderName: {
				const book = globals.supBooks.at(-1)
				const name = wideString(data, records.start, records.end)

				if (book !== undefined && name?.text !== undefined && name.text !== null) book.names.push(name.text)
				break
			}
			case R.externSheet: {
				const count = records.u32(0)

				for (let k = 0; k < count && 4 + k * 12 + 12 <= records.size; k++) {
					const at = 4 + k * 12

					globals.xtis.push({ book: records.u32(at), first: records.u32(at + 4) | 0, last: records.u32(at + 8) | 0 })
				}
				break
			}
			case R.name:
				readName(globals, records)
				break
			default:
				break
		}
	}

	if (first) throw new XlsReadError("malformed", "the workbook part is empty")

	return { globals, sheets, hashedProtection }
}

// A BrtBundleSh's relationship id and name from `at`, when the two end the record. Excel 2007's first builds wrote 4
// more bytes before them.
function bundleStrings(data: Uint8Array, at: number, end: number): { readonly id: string | null; readonly name: string } | undefined {
	const id = wideString(data, at, end)
	const name = id === undefined ? undefined : wideString(data, id.next, end)

	return name === undefined || name.next !== end || name.text === null ? undefined : { id: id?.text ?? null, name: name.text }
}

// BrtName (§2.4.718): flags, a shortcut key, the scope, the name, then its NameParsedFormula (§2.5.98.12).
function readName(globals: XlsGlobals, records: XlsbRecords): void {
	const data = records.data()
	const flags = records.u32(0)
	const itab = records.u32(5)
	const read = wideString(data, 9)

	if (read === undefined || read.text === null) return

	let name = read.text

	// A built-in name is stored without its prefix.
	if ((flags & NAME_BUILTIN) !== 0 && XLNM.has(name)) name = `_xlnm.${name}`

	// cce, the tokens, cb, the extra data.
	const at = read.next
	const size = at + 4 <= data.length ? Math.min(records.u32(at), data.length - at - 4) : 0
	const record = { id: R.name, data, breaks: [], offset: 0, end: data.length }

	globals.addRawName(
		name,
		itab === 0xffffffff ? -1 : itab,
		(flags & NAME_HIDDEN) !== 0,
		record,
		at + 4,
		(flags & NAME_MACRO) !== 0 ? 0 : size,
		Math.min(at + 4 + size + 4, data.length)
	)
}

// Each sheet's kind, from the type of the relationship that names its part.
export function sheetKindOf(relationshipKind: string | undefined): XlsSheetKind {
	switch (relationshipKind) {
		case "worksheet":
			return "worksheet"
		case "chartsheet":
			return "chart"
		case "xlMacrosheet":
		case "xlIntlMacrosheet":
			return "macro"
		default:
			return "other"
	}
}

interface Fill {
	readonly pattern: number
	readonly fore: number
	readonly back: number
}

interface Border {
	readonly left: XlsBorder
	readonly right: XlsBorder
	readonly top: XlsBorder
	readonly bottom: XlsBorder
	readonly diagonal: XlsBorder
	readonly diagonals: number
}

const NO_FILL: Fill = { pattern: 0, fore: 0x7fff, back: 0x7fff }
const NO_EDGE: XlsBorder = { style: 0, color: 0x7fff }
const NO_BORDER: Border = { left: NO_EDGE, right: NO_EDGE, top: NO_EDGE, bottom: NO_EDGE, diagonal: NO_EDGE, diagonals: 0 }

// A styles.bin's number formats, fonts, palette and cell formats into `globals`; fills and borders go into each cell
// format, as BIFF8 keeps them.
export function readXlsbStyles(bytes: Uint8Array, globals: XlsGlobals, losses: SheetLossyReport): void {
	const records = new XlsbRecords(bytes)
	const data = records.bytes
	const fills: Fill[] = []
	const borders: Border[] = []
	const xfs: Uint8Array[] = []
	let cellXfs = false
	let indexed = 0

	while (records.next()) {
		const at = records.start

		switch (records.id) {
			case R.fmt: {
				const code = wideString(data, at + 2, records.end)

				if (code?.text !== undefined && code.text !== null) globals.formats.set(records.u16(0), code.text)
				break
			}
			case R.font: {
				const name = wideString(data, at + 21, records.end)
				const grbit = records.u16(2)

				globals.fonts.push({
					height: records.u16(0),
					italic: (grbit & 0x02) !== 0,
					strike: (grbit & 0x08) !== 0,
					outline: (grbit & 0x10) !== 0,
					shadow: (grbit & 0x20) !== 0,
					color: brtColor(globals, data, at + 12),
					bold: records.u16(4) >= 700,
					script: records.u16(6),
					underline: records.u8(8),
					family: records.u8(9),
					charset: records.u8(10),
					name: name?.text?.slice(0, MAX_FONT_NAME) ?? "Calibri",
					scheme: records.u8(20)
				})
				break
			}
			case R.fill: {
				const pattern = records.u32(0)

				if (pattern === GRADIENT) {
					losses.note("cellFormat", undefined)
					fills.push(NO_FILL)
				} else {
					fills.push({ pattern, fore: brtColor(globals, data, at + 4), back: brtColor(globals, data, at + 12) })
				}
				break
			}
			case R.border: {
				const edge = (offset: number): XlsBorder => ({ style: records.u8(offset), color: brtColor(globals, data, at + offset + 2) })

				borders.push({
					top: edge(1),
					bottom: edge(11),
					left: edge(21),
					right: edge(31),
					diagonal: edge(41),
					diagonals: records.u8(0) & 0x03
				})
				break
			}
			case R.beginCellXfs:
				cellXfs = true
				break
			case R.endCellXfs:
				cellXfs = false
				break
			case R.xf:
				if (cellXfs) xfs.push(records.data())
				break
			// BrtIndexedColor (§2.4.697): the palette from icv 0 on; 0–7 are fixed.
			case R.indexedColor:
				if (indexed >= 8 && indexed < 64)
					globals.palette[indexed - 8] = (records.u8(0) << 16) | (records.u8(1) << 8) | records.u8(2)

				indexed++
				break
			default:
				break
		}
	}

	for (const xf of xfs) globals.xfs.push(cellXf(xf, fills, borders))
}

// BrtXF (§2.4.878) with its fill and border.
function cellXf(data: Uint8Array, fills: readonly Fill[], borders: readonly Border[]): XlsXf {
	const view = (offset: number): number => (data[offset] ?? 0) | ((data[offset + 1] ?? 0) << 8)
	const flags = view(12)
	const fill = fills[view(6)] ?? NO_FILL
	const border = borders[view(8)] ?? NO_BORDER

	return {
		font: view(4),
		format: view(2),
		locked: (flags & 0x1000) !== 0,
		hidden: (flags & 0x2000) !== 0,
		quotePrefix: (flags & 0x8000) !== 0,
		horizontal: flags & 0x07,
		wrap: (flags & 0x40) !== 0,
		vertical: (flags >> 3) & 0x07,
		rotation: data[10] ?? 0,
		indent: data[11] ?? 0,
		shrink: (flags & 0x100) !== 0,
		readingOrder: (flags >> 10) & 0x03,
		...border,
		pattern: fill.pattern,
		fore: fill.fore,
		back: fill.back
	}
}

// A sharedStrings.bin's strings, in order.
export function readXlsbStrings(bytes: Uint8Array, strings: BiffRichString[], max: number): void {
	const records = new XlsbRecords(bytes)

	while (records.next()) {
		if (records.id !== R.sstItem) continue
		if (strings.length >= max) throw new XlsxReadError("tooLarge", `The workbook holds more than ${String(max)} shared strings.`)

		const read = richString(records.bytes, records.start, records.end)

		strings.push(read === undefined ? { text: "", runs: null } : { text: read.text, runs: read.runs })
	}
}
