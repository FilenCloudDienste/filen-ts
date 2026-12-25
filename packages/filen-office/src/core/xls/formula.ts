import { SHEET_MAX_COLS, SHEET_MAX_ROWS } from "../sheet/protocol"
import { columnName } from "../sheet/refs/cellRef"
import { biffFunction, USER_DEFINED } from "./ftab"
import { f64, i16, i32, u16, u32, u8 } from "./biff"

// A BIFF8 parsed formula (Rgce, [MS-XLS] §2.5.198) or a BIFF12 one ([MS-XLSB] §2.5.98.88) as the text of an Excel
// formula, without the "=": its tokens are Reverse Polish, so each one pops its operands off a stack. Explicit
// parentheses are tokens of their own (PtgParen); any others a precedence needs are added. Undefined for what has no
// cell-formula text here (a reference into another workbook, a table reference, a macro-sheet command, a token this
// reader does not know): the cell then keeps its cached value.

// The token layout: BIFF12 has 4-byte rows (RgceLoc, §2.5.98.91), 14-bit columns, UTF-16 string tokens and wider
// array constants; its other tokens are laid out as BIFF8's.
export interface FormulaDialect {
	readonly biff12: boolean
	// The grid's last row and column: a range spanning all of them is a whole column or row.
	readonly lastRow: number
	readonly lastCol: number
}

export const BIFF8: FormulaDialect = { biff12: false, lastRow: 0xffff, lastCol: 0xff }
export const BIFF12: FormulaDialect = { biff12: true, lastRow: 0xfffff, lastCol: 0x3fff }

export interface FormulaNames {
	// The "Sheet1!" (or "'Sheet 1:Sheet 3'!") an XTI (an EXTERNSHEET entry) stands for; "#REF!" for a deleted sheet;
	// undefined for one in another workbook.
	sheet(ixti: number): string | undefined
	// A defined name by its 1-based index in the NAME records.
	name(index: number): string | undefined
	// The name a PtgNameX points to: an add-in function, or a defined name of this workbook.
	externName(ixti: number, index: number): string | undefined
}

// Where relative references of a shared formula (PtgRefN, PtgAreaN) are measured from: the cell holding it.
export interface FormulaBase {
	readonly row: number
	readonly col: number
}

// A defined name's: SpreadsheetML writes them as read from A1, wrapped at the edges of its own grid.
export const NAME_BASE = "name"
const A1: FormulaBase = { row: 0, col: 0 }

const ERRORS: Readonly<Record<number, string>> = {
	0x00: "#NULL!",
	0x07: "#DIV/0!",
	0x0f: "#VALUE!",
	0x17: "#REF!",
	0x1d: "#NAME?",
	0x24: "#NUM!",
	0x2a: "#N/A",
	0x2b: "#GETTING_DATA"
}

export function biffError(code: number): string {
	return ERRORS[code] ?? "#N/A"
}

const Prec = {
	Compare: 1,
	Concat: 2,
	Add: 3,
	Mul: 4,
	Pow: 5,
	Percent: 6,
	Negate: 7,
	Union: 8,
	Isect: 9,
	Range: 10,
	Atom: 11
} as const

type Prec = (typeof Prec)[keyof typeof Prec]

interface Operand {
	readonly text: string
	readonly prec: Prec
}

const BINARY: Readonly<Record<number, readonly [string, Prec]>> = {
	0x03: ["+", Prec.Add],
	0x04: ["-", Prec.Add],
	0x05: ["*", Prec.Mul],
	0x06: ["/", Prec.Mul],
	0x07: ["^", Prec.Pow],
	0x08: ["&", Prec.Concat],
	0x09: ["<", Prec.Compare],
	0x0a: ["<=", Prec.Compare],
	0x0b: ["=", Prec.Compare],
	0x0c: [">=", Prec.Compare],
	0x0d: [">", Prec.Compare],
	0x0e: ["<>", Prec.Compare],
	0x0f: [" ", Prec.Isect],
	0x10: [",", Prec.Union],
	0x11: [":", Prec.Range]
}

function colText(col: number, relative: boolean): string {
	return (relative ? "" : "$") + columnName(col)
}

function rowText(row: number, relative: boolean): string {
	return (relative ? "" : "$") + String(row + 1)
}

interface Loc {
	readonly row: number
	readonly col: number
	readonly rowRel: boolean
	readonly colRel: boolean
}

// A RgceLoc (§2.5.211) at `at`, or a RgceLocRel (§2.5.212) resolved against `base` when `base` is given; a relative
// offset past either edge wraps around the grid.
function loc(bytes: Uint8Array, rowAt: number, colAt: number, base: FormulaBase | null, dialect: FormulaDialect): Loc {
	const wide = dialect.biff12
	const colField = u16(bytes, colAt)
	const rowRel = (colField & 0x8000) !== 0
	const colRel = (colField & 0x4000) !== 0
	let row = wide ? u32(bytes, rowAt) : u16(bytes, rowAt)
	let col = colField & 0x3fff

	if (base !== null) {
		if (rowRel) {
			row = wide
				? (((base.row + i32(bytes, rowAt)) % (dialect.lastRow + 1)) + dialect.lastRow + 1) % (dialect.lastRow + 1)
				: (base.row + i16(bytes, rowAt)) & dialect.lastRow
		}

		if (colRel) {
			const span = wide ? 0x4000 : 0x100
			const offset = col & (span - 1)

			col = (base.col + (offset >= span >> 1 ? offset - span : offset)) & dialect.lastCol
		}
	}

	return { row: Math.min(row, dialect.lastRow), col: col & dialect.lastCol, rowRel, colRel }
}

function cellText(at: Loc): string {
	return colText(at.col, at.colRel) + rowText(at.row, at.rowRel)
}

// A relative offset of a name, wrapped at `span`, wrapped at `size` instead: its upper half points up or left.
function widen(offset: number, relative: boolean, span: number, size: number): number {
	return relative && offset >= span / 2 ? size - span + offset : offset
}

// A name's reference resolved against A1, in SpreadsheetML's grid.
function nameLoc(at: Loc, dialect: FormulaDialect): Loc {
	return {
		...at,
		row: widen(at.row, at.rowRel, dialect.lastRow + 1, SHEET_MAX_ROWS),
		col: widen(at.col, at.colRel, dialect.lastCol + 1, SHEET_MAX_COLS)
	}
}

// A name's area. One from the first row down to a relative row (A$1 to the cell above) is no whole column.
function nameAreaText(first: Loc, last: Loc, dialect: FormulaDialect): string {
	const from = nameLoc(first, dialect)
	const to = nameLoc(last, dialect)

	if (first.row === 0 && last.row === dialect.lastRow && first.rowRel === last.rowRel) return columnsText(from, to)
	if (first.col === 0 && last.col === dialect.lastCol && first.colRel === last.colRel) return rowsText(from, to)

	return `${cellText(from)}:${cellText(to)}`
}

function columnsText(first: Loc, last: Loc): string {
	return `${colText(first.col, first.colRel)}:${colText(last.col, last.colRel)}`
}

function rowsText(first: Loc, last: Loc): string {
	return `${rowText(first.row, first.rowRel)}:${rowText(last.row, last.rowRel)}`
}

function areaText(first: Loc, last: Loc, dialect: FormulaDialect): string {
	// Whole columns and rows, however their relative flags are set; either stays one in a larger grid.
	if (first.row === 0 && last.row === dialect.lastRow) return columnsText(first, last)
	if (first.col === 0 && last.col === dialect.lastCol) return rowsText(first, last)

	return `${cellText(first)}:${cellText(last)}`
}

function numberText(value: number): string {
	if (!Number.isFinite(value)) return "#NUM!"

	return String(value).replace("e", "E")
}

function stringText(text: string): string {
	return `"${text.replaceAll('"', '""')}"`
}

// Characters of UTF-16 at `at`.
function utf16Text(bytes: Uint8Array, at: number, count: number): string {
	let text = ""

	for (let k = 0; k < count; k++) text += String.fromCharCode(u16(bytes, at + k * 2))

	return text
}

// The string of a PtgStr: a ShortXLUnicodeString (BIFF8), or a 2-byte count and UTF-16 (BIFF12, §2.5.98.74); its text
// and size.
function tokenString(bytes: Uint8Array, at: number, dialect: FormulaDialect): { readonly text: string; readonly size: number } {
	if (dialect.biff12) {
		const count = u16(bytes, at)

		return { text: utf16Text(bytes, at + 2, count), size: 2 + count * 2 }
	}

	const count = u8(bytes, at)
	const wide = (u8(bytes, at + 1) & 1) !== 0
	let text = ""

	for (let k = 0; k < count; k++) text += String.fromCharCode(wide ? u16(bytes, at + 2 + k * 2) : u8(bytes, at + 2 + k))

	return { text, size: 2 + count * (wide ? 2 : 1) }
}

// The extra data after the tokens (RgbExtra, §2.5.197), read in token order.
class Extra {
	private at = 0
	private readonly bytes: Uint8Array
	private readonly dialect: FormulaDialect

	constructor(bytes: Uint8Array, dialect: FormulaDialect) {
		this.bytes = bytes
		this.dialect = dialect
	}

	// PtgExtraArray (§2.5.199): columns - 1, rows - 1, then each value row by row.
	array(): string | undefined {
		const bytes = this.bytes

		if (this.dialect.biff12) return this.array12()

		if (this.at + 3 > bytes.length) return undefined

		const cols = u8(bytes, this.at) + 1
		const rows = u16(bytes, this.at + 1) + 1

		this.at += 3

		const lines: string[] = []

		for (let r = 0; r < rows; r++) {
			const values: string[] = []

			for (let c = 0; c < cols; c++) {
				if (this.at >= bytes.length) return undefined

				const type = u8(bytes, this.at++)

				switch (type) {
					case 0x01:
						values.push(numberText(f64(bytes, this.at)))
						this.at += 8
						break
					case 0x02: {
						const count = u16(bytes, this.at)
						const wide = (u8(bytes, this.at + 2) & 1) !== 0
						let text = ""

						for (let k = 0; k < count; k++)
							text += String.fromCharCode(wide ? u16(bytes, this.at + 3 + k * 2) : u8(bytes, this.at + 3 + k))

						values.push(stringText(text))
						this.at += 3 + count * (wide ? 2 : 1)
						break
					}
					case 0x04:
						values.push(u8(bytes, this.at) !== 0 ? "TRUE" : "FALSE")
						this.at += 8
						break
					case 0x10:
						values.push(biffError(u8(bytes, this.at)))
						this.at += 8
						break
					// SerNil (0x00) has no array-constant form: the formula is not read, its cell keeps its value.
					default:
						return undefined
				}
			}

			lines.push(values.join(","))
		}

		return `{${lines.join(";")}}`
	}

	// A BIFF12 PtgExtraArray ([MS-XLSB] §2.5.98.41): rows and columns, then each SerAr (§2.5.98.93) row by row.
	private array12(): string | undefined {
		const bytes = this.bytes

		if (this.at + 8 > bytes.length) return undefined

		const rows = u32(bytes, this.at)
		const cols = u32(bytes, this.at + 4)

		this.at += 8

		// Each value takes 2 bytes at least: a count past what is left is damage.
		if (rows === 0 || cols === 0 || rows * cols * 2 > bytes.length - this.at) return undefined

		const lines: string[] = []

		for (let r = 0; r < rows; r++) {
			const values: string[] = []

			for (let c = 0; c < cols; c++) {
				if (this.at >= bytes.length) return undefined

				const type = u8(bytes, this.at++)

				switch (type) {
					case 0x00:
						values.push(numberText(f64(bytes, this.at)))
						this.at += 8
						break
					case 0x01: {
						const count = u16(bytes, this.at)

						values.push(stringText(utf16Text(bytes, this.at + 2, count)))
						this.at += 2 + count * 2
						break
					}
					case 0x02:
						values.push(u8(bytes, this.at) !== 0 ? "TRUE" : "FALSE")
						this.at += 1
						break
					case 0x04:
						values.push(biffError(u8(bytes, this.at)))
						this.at += 4
						break
					default:
						return undefined
				}
			}

			lines.push(values.join(","))
		}

		return `{${lines.join(";")}}`
	}

	// PtgExtraMem (§2.5.200): a count and that many Ref8U (BIFF12: UncheckedRfX), skipped.
	mem(): void {
		if (this.dialect.biff12) this.at += 4 + u32(this.bytes, this.at) * 16
		else this.at += 2 + u16(this.bytes, this.at) * 8
	}
}

function wrap(operand: Operand, below: Prec, inclusive: boolean): string {
	return operand.prec < below || (inclusive && operand.prec === below) ? `(${operand.text})` : operand.text
}

// `tokens` (an Rgce) and `extra` (its RgbExtra) as formula text; `base` for the relative references of a shared formula
// or a defined name (NAME_BASE).
export function decompileFormula(
	tokens: Uint8Array,
	extra: Uint8Array,
	names: FormulaNames,
	base: FormulaBase | typeof NAME_BASE | null = null,
	dialect: FormulaDialect = BIFF8
): string | undefined {
	const stack: Operand[] = []
	const more = new Extra(extra, dialect)
	// A RgceLoc's size, and where its column is after its row.
	const locSize = dialect.biff12 ? 6 : 4
	const rowSize = dialect.biff12 ? 4 : 2
	const inName = base === NAME_BASE
	const origin = inName ? A1 : base
	const cell = (at: number, from: FormulaBase | null): string => {
		const read = loc(tokens, at, at + rowSize, from, dialect)

		return cellText(inName && from !== null ? nameLoc(read, dialect) : read)
	}
	// A RgceArea: both rows, then both columns.
	const area = (at: number, from: FormulaBase | null): string => {
		const first = loc(tokens, at, at + 2 * rowSize, from, dialect)
		const last = loc(tokens, at + rowSize, at + 2 * rowSize + 2, from, dialect)

		return inName && from !== null ? nameAreaText(first, last, dialect) : areaText(first, last, dialect)
	}
	const atom = (text: string): void => {
		stack.push({ text, prec: Prec.Atom })
	}
	let at = 0

	while (at < tokens.length) {
		const ptg = u8(tokens, at)
		const binary = BINARY[ptg]

		if (binary !== undefined) {
			const right = stack.pop()
			const left = stack.pop()

			if (left === undefined || right === undefined) return undefined

			const [op, prec] = binary

			stack.push({ text: wrap(left, prec, false) + op + wrap(right, prec, true), prec })
			at += 1

			continue
		}

		switch (ptg) {
			case 0x12:
			case 0x13: {
				const operand = stack.pop()

				if (operand === undefined) return undefined

				stack.push({ text: (ptg === 0x12 ? "+" : "-") + wrap(operand, Prec.Negate, false), prec: Prec.Negate })
				at += 1

				continue
			}
			case 0x14: {
				const operand = stack.pop()

				if (operand === undefined) return undefined

				stack.push({ text: `${wrap(operand, Prec.Percent, false)}%`, prec: Prec.Percent })
				at += 1

				continue
			}
			case 0x15: {
				const operand = stack.pop()

				if (operand === undefined) return undefined

				atom(`(${operand.text})`)
				at += 1

				continue
			}
			case 0x16:
				atom("")
				at += 1

				continue
			case 0x17: {
				const { text, size } = tokenString(tokens, at + 1, dialect)

				atom(stringText(text))
				at += 1 + size

				continue
			}
			case 0x19: {
				const kind = u8(tokens, at + 1)

				if ((kind & 0x04) !== 0) {
					// tAttrChoose: a jump table of (cases + 1) offsets follows.
					at += 4 + (u16(tokens, at + 2) + 1) * 2
				} else {
					if ((kind & 0x10) !== 0) {
						// tAttrSum: SUM of the one operand.
						const operand = stack.pop()

						if (operand === undefined) return undefined

						atom(call("SUM", [operand]))
					}

					at += 4
				}

				continue
			}
			case 0x1c:
				atom(biffError(u8(tokens, at + 1)))
				at += 2

				continue
			case 0x1d:
				atom(u8(tokens, at + 1) !== 0 ? "TRUE" : "FALSE")
				at += 2

				continue
			case 0x1e:
				atom(String(u16(tokens, at + 1)))
				at += 3

				continue
			case 0x1f:
				atom(numberText(f64(tokens, at + 1)))
				at += 9

				continue
			default:
				break
		}

		if (ptg < 0x20 || ptg > 0x7f) return undefined

		// Operand and function tokens: the base type in the low 5 bits, its class (reference, value, array) above.
		switch (ptg & 0x1f) {
			case 0x00: {
				// PtgArray: its values are in the extra data.
				const text = more.array()

				if (text === undefined) return undefined

				atom(text)
				at += dialect.biff12 ? 15 : 8
				break
			}
			case 0x01: {
				// PtgFunc: a fixed argument count.
				const fn = biffFunction(u16(tokens, at + 1), dialect.biff12)

				if (fn === undefined || fn.argc < 0 || stack.length < fn.argc) return undefined

				atom(call(fn.name, stack.splice(stack.length - fn.argc)))
				at += 3
				break
			}
			case 0x02: {
				// PtgFuncVar: its own argument count; fCeFunc (a macro command) has no cell-formula form.
				const argc = u8(tokens, at + 1) & 0x7f
				const tab = u16(tokens, at + 2)

				if ((tab & 0x8000) !== 0 || stack.length < argc) return undefined

				const args = stack.splice(stack.length - argc)

				if (tab === USER_DEFINED) {
					const fn = args.shift()

					if (fn === undefined) return undefined

					atom(call(fn.text, args))
				} else {
					const fn = biffFunction(tab, dialect.biff12)

					if (fn === undefined) return undefined

					atom(call(fn.name, args))
				}

				at += 4
				break
			}
			case 0x03: {
				const name = names.name(u32(tokens, at + 1))

				if (name === undefined) return undefined

				atom(name)
				at += 5
				break
			}
			case 0x04:
				atom(cell(at + 1, null))
				at += 1 + locSize
				break
			case 0x05:
				atom(area(at + 1, null))
				at += 1 + 2 * locSize
				break
			case 0x06:
				// PtgMemArea: what follows computes the reference; its extra data lists the areas, unused here.
				more.mem()
				at += 7
				break
			case 0x07:
			case 0x08:
				at += 7
				break
			case 0x09:
				at += 3
				break
			case 0x0a:
				atom("#REF!")
				at += 1 + locSize
				break
			case 0x0b:
				atom("#REF!")
				at += 1 + 2 * locSize
				break
			case 0x0c:
				atom(cell(at + 1, origin ?? A1))
				at += 1 + locSize
				break
			case 0x0d:
				atom(area(at + 1, origin ?? A1))
				at += 1 + 2 * locSize
				break
			case 0x0e:
			case 0x0f:
				at += 3
				break
			case 0x19: {
				const name = names.externName(u16(tokens, at + 1), u32(tokens, at + 3))

				if (name === undefined) return undefined

				atom(name)
				at += 7
				break
			}
			// PtgRef3d, PtgArea3d: `base` is given only for a shared formula or a name. The specifications name a
			// RgceLocRel only inside a NameParsedFormula, but a shared formula's 3-D reference is filled down like its
			// PtgRefN, its relative parts offsets from the shared formula's first cell (as LibreOffice and Apache POI read
			// them), else every cell sharing it would name the same cell. A plain cell formula passes no base: a RgceLoc.
			case 0x1a:
			case 0x1c: {
				const sheet = names.sheet(u16(tokens, at + 1))

				if (sheet === undefined) return undefined

				atom(sheetArea(sheet, (ptg & 0x1f) === 0x1c ? null : cell(at + 3, origin)))
				at += 3 + locSize
				break
			}
			case 0x1b:
			case 0x1d: {
				const sheet = names.sheet(u16(tokens, at + 1))

				if (sheet === undefined) return undefined

				atom(sheetArea(sheet, (ptg & 0x1f) === 0x1d ? null : area(at + 3, origin)))
				at += 3 + 2 * locSize
				break
			}
			default:
				// PtgExp, PtgTbl or another token with no text of its own here.
				return undefined
		}
	}

	const result = stack.pop()

	return stack.length === 0 && result !== undefined ? result.text : undefined
}

// A 3-D reference: its sheet prefix and area, "#REF!" for a deleted sheet or area (null).
function sheetArea(sheet: string, area: string | null): string {
	if (sheet === "#REF!") return sheet

	return sheet + (area ?? "#REF!")
}

function call(name: string, args: readonly Operand[]): string {
	return `${name}(${args.map(arg => (arg.prec === Prec.Union ? `(${arg.text})` : arg.text)).join(",")})`
}
