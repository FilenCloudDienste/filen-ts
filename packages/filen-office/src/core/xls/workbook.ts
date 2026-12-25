import { BiffCursor, biffRecords, i16, richString, u16, u32, u8, type BiffRecord, type BiffRichString } from "./biff"
import { sheetNameNeedsQuotes } from "../sheet/refs/formulaRefs"
import { XlsxReadError } from "../xlsx/read/errors"
import { XlsReadError } from "./errors"
import { BIFF8 as BIFF8_DIALECT, decompileFormula, NAME_BASE, type FormulaDialect, type FormulaNames } from "./formula"

// The workbook globals substream of a BIFF8 Workbook stream ([MS-XLS] §2.1.7.20.1): sheets, shared strings, number
// formats, fonts, cell formats, the palette, defined names and the links 3-D references go through.

const BOF = 0x0809
const EOF = 0x000a
const BOUNDSHEET = 0x0085
const SST = 0x00fc
const FORMAT = 0x041e
const FONT = 0x0031
const XF = 0x00e0
const PALETTE = 0x0092
const DATEMODE = 0x0022
const WINDOW1 = 0x003d
const EXTERNSHEET = 0x0017
const SUPBOOK = 0x01ae
const EXTERNNAME = 0x0023
const NAME = 0x0018
const PROTECT = 0x0012
const PASSWORD = 0x0013
const WINDOWPROTECT = 0x0019
const BIFF8 = 0x0600

export interface XlsFont {
	// Twips (1/20 point).
	readonly height: number
	readonly italic: boolean
	readonly strike: boolean
	readonly outline: boolean
	readonly shadow: boolean
	// An icv: a palette index.
	readonly color: number
	readonly bold: boolean
	// 0 none, 1 superscript, 2 subscript.
	readonly script: number
	// 0 none, 1 single, 2 double, 0x21 single accounting, 0x22 double accounting.
	readonly underline: number
	readonly family: number
	readonly charset: number
	readonly name: string
	// A theme font's scheme: 1 major, 2 minor (BIFF12).
	readonly scheme?: number
}

export interface XlsBorder {
	readonly style: number
	readonly color: number
}

export interface XlsXf {
	readonly font: number
	readonly format: number
	readonly locked: boolean
	readonly hidden: boolean
	readonly quotePrefix: boolean
	readonly horizontal: number
	readonly wrap: boolean
	readonly vertical: number
	readonly rotation: number
	readonly indent: number
	readonly shrink: boolean
	readonly readingOrder: number
	readonly left: XlsBorder
	readonly right: XlsBorder
	readonly top: XlsBorder
	readonly bottom: XlsBorder
	readonly diagonal: XlsBorder
	// 1 down (top-left to bottom-right), 2 up, 3 both.
	readonly diagonals: number
	readonly pattern: number
	readonly fore: number
	readonly back: number
}

export type XlsSheetKind = "worksheet" | "chart" | "macro" | "other"

export interface XlsBoundSheet {
	readonly name: string
	readonly state: "visible" | "hidden" | "veryHidden"
	readonly kind: XlsSheetKind
	readonly offset: number
}

export interface XlsName {
	// Its name as SpreadsheetML writes it ("_xlnm.Print_Area" for a built-in one).
	readonly name: string
	// The sheet it is local to (0-based), or -1 for the workbook.
	readonly sheet: number
	readonly hidden: boolean
	// Its formula; undefined when it has none this reader can write (a macro, a link to another workbook).
	readonly formula: string | undefined
}

interface RawName {
	readonly name: string
	readonly sheet: number
	readonly hidden: boolean
	readonly record: BiffRecord
	// Where its tokens start in the record, and their size.
	readonly at: number
	readonly size: number
	// Where its extra data starts, when not right after the tokens.
	readonly extra?: number
}

export interface XlsSupBook {
	readonly kind: "self" | "addIn" | "external"
	readonly names: string[]
}

export interface XlsXti {
	readonly book: number
	readonly first: number
	readonly last: number
}

// Built-in names (§2.5.112 Lbl, fBuiltin): their one-character code.
const BUILTIN_NAMES = [
	"Consolidate_Area",
	"Auto_Open",
	"Auto_Close",
	"Extract",
	"Database",
	"Criteria",
	"Print_Area",
	"Print_Titles",
	"Recorder",
	"Data_Form",
	"Auto_Activate",
	"Auto_Deactivate",
	"Sheet_Title",
	"_FilterDatabase"
]

// Built-in names SpreadsheetML spells with the _xlnm prefix (ECMA-376 §18.2.6).
export const XLNM: ReadonlySet<string> = new Set([
	"Consolidate_Area",
	"Extract",
	"Database",
	"Criteria",
	"Print_Area",
	"Print_Titles",
	"Sheet_Title",
	"_FilterDatabase"
])

// The palette for icv 8–63 until a PALETTE record says otherwise (§2.5.161 IcvXF, default colors).
export const DEFAULT_PALETTE: readonly number[] = [
	0x000000, 0xffffff, 0xff0000, 0x00ff00, 0x0000ff, 0xffff00, 0xff00ff, 0x00ffff, 0x800000, 0x008000, 0x000080, 0x808000, 0x800080,
	0x008080, 0xc0c0c0, 0x808080, 0x9999ff, 0x993366, 0xffffcc, 0xccffff, 0x660066, 0xff8080, 0x0066cc, 0xccccff, 0x000080, 0xff00ff,
	0xffff00, 0x00ffff, 0x800080, 0x800000, 0x008080, 0x0000ff, 0x00ccff, 0xccffff, 0xccffcc, 0xffff99, 0x99ccff, 0xff99cc, 0xcc99ff,
	0xffcc99, 0x3366ff, 0x33cccc, 0x99cc00, 0xffcc00, 0xff9900, 0xff6600, 0x666699, 0x969696, 0x003366, 0x339966, 0x003300, 0x333300,
	0x993300, 0x993366, 0x333399, 0x333333
]

const FIXED_COLORS = [0x000000, 0xffffff, 0xff0000, 0x00ff00, 0x0000ff, 0xffff00, 0xff00ff, 0x00ffff]

// Where colors that are not a palette index (a theme color, an RGB, a tint) are numbered: EXTENDED_COLOR + their index
// in XlsGlobals.extendedColors.
export const EXTENDED_COLOR = 0x10000

// Characters the names and sheets written into the formulas of one workbook may take together: a reference to one is a
// few bytes, and BIFF12 gives a name no length limit.
const MAX_FORMULA_NAMES_TEXT = 256 * 1024 * 1024

export class XlsGlobals {
	readonly dialect: FormulaDialect
	// Columns per row in a cell key (row * columns + column).
	readonly columns: number
	readonly sheets: XlsBoundSheet[] = []
	readonly strings: BiffRichString[] = []
	readonly formats = new Map<number, string>()
	readonly fonts: XlsFont[] = []
	readonly xfs: XlsXf[] = []
	readonly palette: number[] = [...DEFAULT_PALETTE]
	readonly names: XlsName[] = []
	date1904 = false
	activeTab = 0
	// The workbook's own PROTECT, WINDOWPROTECT and PASSWORD: its sheets' order and windows locked, the password's
	// 16-bit hash (0 for none).
	readonly protection = { structure: false, windows: false, password: 0 }
	readonly supBooks: XlsSupBook[] = []
	readonly xtis: XlsXti[] = []
	// NAME records' raw definitions, decompiled once every name is known (a name may use a later one).
	private readonly rawNames: RawName[] = []
	// A <color>'s attributes for each extended color, and the index each was given.
	readonly extendedColors: string[] = []
	private readonly extendedIndex = new Map<string, number>()
	private namesText = 0

	constructor(dialect: FormulaDialect = BIFF8_DIALECT) {
		this.dialect = dialect
		this.columns = dialect.lastCol + 1
	}

	// The index of a font as SpreadsheetML lists them: BIFF8 has no font 4, so one past it is one less there.
	fontIndex(ifnt: number): number {
		return !this.dialect.biff12 && ifnt >= 4 ? ifnt - 1 : ifnt
	}

	// The color number of a <color> with these attributes (theme="1" tint="0.5", rgb="FF112233").
	extendedColor(attributes: string): number {
		let index = this.extendedIndex.get(attributes)

		if (index === undefined) {
			index = this.extendedColors.length
			this.extendedColors.push(attributes)
			this.extendedIndex.set(attributes, index)
		}

		return EXTENDED_COLOR + index
	}

	// An icv as RGB; undefined for the automatic or a system color.
	color(icv: number): number | undefined {
		if (icv < 8) return FIXED_COLORS[icv]
		if (icv < 64) return this.palette[icv - 8]

		return undefined
	}

	private sheet(ixti: number): string | undefined {
		const xti = this.xtis[ixti]
		const book = xti === undefined ? undefined : this.supBooks[xti.book]

		if (xti === undefined || book?.kind !== "self") return undefined
		if (xti.first < 0 || xti.last < 0 || xti.first >= this.sheets.length) return "#REF!"

		const first = this.sheets[xti.first]?.name ?? ""
		const last = this.sheets[xti.last]?.name ?? first

		return sheetPrefix(first, xti.first === xti.last ? first : last)
	}

	private name(index: number): string | undefined {
		return (this.rawNames[index - 1] ?? this.names[index - 1])?.name
	}

	// A name as a formula of the sheet `from` writes it: with its sheet when it is local to another one. The scope is the
	// name's own, the link's XTI may give none.
	private qualifiedName(index: number, from: XlsBoundSheet | undefined): string | undefined {
		const entry = this.rawNames[index - 1] ?? this.names[index - 1]

		if (entry === undefined) return undefined

		const sheet = this.sheets[entry.sheet]

		return sheet === undefined || sheet === from ? entry.name : sheetPrefix(sheet.name, sheet.name) + entry.name
	}

	private externName(ixti: number, index: number, from: XlsBoundSheet | undefined): string | undefined {
		const xti = this.xtis[ixti]
		const book = xti === undefined ? undefined : this.supBooks[xti.book]

		if (book === undefined) return undefined
		if (book.kind === "self") return this.qualifiedName(index, from)
		if (book.kind === "addIn") return book.names[index - 1]

		return undefined
	}

	// The names as the formulas of `sheet` write them, its own local ones without their sheet: the engine holds a
	// sheet-qualified name at its stored result.
	namesFrom(sheet: XlsBoundSheet | undefined): FormulaNames {
		return {
			sheet: ixti => this.written(this.sheet(ixti)),
			name: index => this.written(this.name(index)),
			externName: (ixti, index) => this.written(this.externName(ixti, index, sheet))
		}
	}

	private written(text: string | undefined): string | undefined {
		this.namesText += text?.length ?? 0

		if (this.namesText > MAX_FORMULA_NAMES_TEXT) throw new XlsxReadError("tooLarge", "The formulas' names take too much text")

		return text
	}

	resolveNames(): void {
		for (const raw of this.rawNames) {
			const tokens = raw.record.data.subarray(raw.at, raw.at + raw.size)
			const extra = raw.record.data.subarray(raw.extra ?? raw.at + raw.size)
			// A built-in name (a print area, a filter's range) is a fixed range, never one up or left of a cell: a BIFF8
			// writer that sets its relative flags still stores its position.
			const base = !this.dialect.biff12 && raw.name.startsWith("_xlnm.") ? null : NAME_BASE
			const names = this.namesFrom(this.sheets[raw.sheet])
			const formula = raw.size === 0 ? undefined : decompileFormula(tokens, extra, names, base, this.dialect)

			this.names.push({ name: raw.name, sheet: raw.sheet, hidden: raw.hidden, formula })
		}

		this.rawNames.length = 0
	}

	// A defined name read elsewhere (a BIFF12 BrtName): its tokens at `at` in `record`, its extra data from `extra`.
	addRawName(name: string, sheet: number, hidden: boolean, record: BiffRecord, at: number, size: number, extra: number): void {
		this.rawNames.push({ name, sheet, hidden, record, at, size, extra })
	}

	// Lbl (§2.4.150).
	readName(record: BiffRecord): void {
		const data = record.data
		const flags = u16(data, 0)
		const length = u8(data, 3)
		const size = u16(data, 4)
		const itab = u16(data, 8)
		const cursor = new BiffCursor(record, 14)
		const wide = (cursor.u8() & 1) !== 0
		let name: string

		if ((flags & 0x20) !== 0) {
			const code = wide ? cursor.u16() : cursor.u8()
			const builtin = BUILTIN_NAMES[code] ?? `Builtin_${String(code)}`

			name = XLNM.has(builtin) ? `_xlnm.${builtin}` : builtin
		} else {
			name = cursor.chars(length, wide)
		}

		// fFunc, fVbProc and fProc name macros, which have no formula of their own here.
		const macro = (flags & 0x0e) !== 0

		this.rawNames.push({
			name,
			sheet: itab === 0 ? -1 : itab - 1,
			hidden: (flags & 0x01) !== 0,
			record,
			at: cursor.at,
			size: macro ? 0 : Math.min(size, Math.max(0, data.length - cursor.at))
		})
	}
}

// A sheet, or a span of sheets, as a 3-D reference names it: quoted where either name needs it.
function sheetPrefix(first: string, last: string): string {
	const name = first === last ? first : `${first}:${last}`

	return sheetNameNeedsQuotes(first) || sheetNameNeedsQuotes(last) ? `'${name.replaceAll("'", "''")}'!` : `${name}!`
}

function readFont(record: BiffRecord): XlsFont {
	const data = record.data
	const flags = u16(data, 2)
	const cursor = new BiffCursor(record, 14)

	return {
		height: u16(data, 0),
		italic: (flags & 0x02) !== 0,
		strike: (flags & 0x08) !== 0,
		outline: (flags & 0x10) !== 0,
		shadow: (flags & 0x20) !== 0,
		color: u16(data, 4),
		bold: u16(data, 6) >= 700,
		script: u16(data, 8),
		underline: u8(data, 10),
		family: u8(data, 11),
		charset: u8(data, 12),
		name: cursor.string8()
	}
}

function readXf(data: Uint8Array): XlsXf {
	const flags = u16(data, 4)
	const align = u8(data, 6)
	const indent = u8(data, 8)
	const border1 = u32(data, 10)
	const border2 = u32(data, 14)
	const colors = u16(data, 18)

	return {
		font: u16(data, 0),
		format: u16(data, 2),
		locked: (flags & 0x01) !== 0,
		hidden: (flags & 0x02) !== 0,
		quotePrefix: (flags & 0x08) !== 0,
		horizontal: align & 0x07,
		wrap: (align & 0x08) !== 0,
		vertical: (align >> 4) & 0x07,
		rotation: u8(data, 7),
		indent: indent & 0x0f,
		shrink: (indent & 0x10) !== 0,
		readingOrder: (indent >> 6) & 0x03,
		left: { style: border1 & 0x0f, color: (border1 >>> 16) & 0x7f },
		right: { style: (border1 >>> 4) & 0x0f, color: (border1 >>> 23) & 0x7f },
		top: { style: (border1 >>> 8) & 0x0f, color: border2 & 0x7f },
		bottom: { style: (border1 >>> 12) & 0x0f, color: (border2 >>> 7) & 0x7f },
		diagonal: { style: (border2 >>> 21) & 0x0f, color: (border2 >>> 14) & 0x7f },
		diagonals: (border1 >>> 30) & 0x03,
		pattern: (border2 >>> 26) & 0x3f,
		fore: colors & 0x7f,
		back: (colors >>> 7) & 0x7f
	}
}

// BOF (§2.4.21): the BIFF version and the substream type.
export function bofOf(record: BiffRecord): { readonly version: number; readonly type: number } {
	return { version: u16(record.data, 0), type: u16(record.data, 2) }
}

// The globals of `stream`, which must open with a BIFF8 globals BOF.
export function readGlobals(stream: Uint8Array): XlsGlobals {
	const globals = new XlsGlobals()
	let first = true

	for (const record of biffRecords(stream, 0)) {
		if (first) {
			first = false

			if (record.id !== BOF) throw new XlsReadError("version", "the Workbook stream does not open with a BIFF8 BOF")

			const bof = bofOf(record)

			if (bof.version !== BIFF8) throw new XlsReadError("version", `BIFF version 0x${bof.version.toString(16)} is not BIFF8`)
			if (bof.type !== 0x0005) throw new XlsReadError("malformed", "the Workbook stream does not open with its globals")

			continue
		}

		const data = record.data

		switch (record.id) {
			case EOF:
				globals.resolveNames()

				return globals
			case BOUNDSHEET: {
				const state = u8(data, 4) & 0x03
				const type = u8(data, 5)

				globals.sheets.push({
					offset: u32(data, 0),
					state: state === 1 ? "hidden" : state === 2 ? "veryHidden" : "visible",
					kind: type === 0 ? "worksheet" : type === 2 ? "chart" : type === 1 ? "macro" : "other",
					name: new BiffCursor(record, 6).string8()
				})
				break
			}
			case SST: {
				const cursor = new BiffCursor(record, 8)
				const unique = u32(data, 4)

				for (let k = 0; k < unique && cursor.left > 0; k++) globals.strings.push(richString(cursor))
				break
			}
			case FORMAT:
				globals.formats.set(u16(data, 0), new BiffCursor(record, 2).string16())
				break
			case FONT:
				globals.fonts.push(readFont(record))
				break
			case XF:
				globals.xfs.push(readXf(data))
				break
			case PALETTE: {
				const count = Math.min(u16(data, 0), 56)

				for (let k = 0; k < count; k++) {
					const at = 2 + k * 4

					globals.palette[k] = (u8(data, at) << 16) | (u8(data, at + 1) << 8) | u8(data, at + 2)
				}
				break
			}
			case DATEMODE:
				globals.date1904 = u16(data, 0) === 1
				break
			case WINDOW1:
				globals.activeTab = u16(data, 10)
				break
			case SUPBOOK: {
				const marker = u16(data, 2)

				globals.supBooks.push({ kind: marker === 0x0401 ? "self" : marker === 0x3a01 ? "addIn" : "external", names: [] })
				break
			}
			case EXTERNNAME: {
				const book = globals.supBooks.at(-1)

				// ExternName (§2.4.105): flags, then for a function or name of an add-in or another workbook, 4 bytes and
				// a ShortXLUnicodeString.
				if (book !== undefined) book.names.push(new BiffCursor(record, 6).string8())
				break
			}
			case EXTERNSHEET: {
				const count = u16(data, 0)

				for (let k = 0; k < count; k++) {
					const at = 2 + k * 6

					globals.xtis.push({ book: u16(data, at), first: i16(data, at + 2), last: i16(data, at + 4) })
				}
				break
			}
			case NAME:
				globals.readName(record)
				break
			case PROTECT:
				globals.protection.structure = u16(data, 0) === 1
				break
			case WINDOWPROTECT:
				globals.protection.windows = u16(data, 0) === 1
				break
			case PASSWORD:
				globals.protection.password = u16(data, 0)
				break
			default:
				break
		}
	}

	throw new XlsReadError("malformed", "the workbook globals have no end")
}
