import { columnName } from "../sheet/refs/cellRef"
import { biffFunction, USER_DEFINED } from "./ftab"
import { f64, i16, u16, u32, u8 } from "./biff"

// A BIFF8 parsed formula (Rgce, [MS-XLS] §2.5.198) as the text of an Excel formula, without the "=": its tokens are
// Reverse Polish, so each one pops its operands off a stack. Explicit parentheses are tokens of their own (PtgParen);
// any others a precedence needs are added. Undefined for what has no cell-formula text here (a reference into another
// workbook, a macro-sheet command, a token this reader does not know): the cell then keeps its cached value.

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

// BIFF8's last row and column: a range spanning all of them is a whole column or row, which stays one in a larger grid.
const LAST_ROW = 0xffff
const LAST_COL = 0xff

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

// A RgceLoc (§2.5.211) at `at`, or a RgceLocRel (§2.5.212) resolved against `base` when `base` is given.
function loc(bytes: Uint8Array, rowAt: number, colAt: number, base: FormulaBase | null): Loc {
	const rawRow = u16(bytes, rowAt)
	const colField = u16(bytes, colAt)
	const rowRel = (colField & 0x8000) !== 0
	const colRel = (colField & 0x4000) !== 0
	let row = rawRow
	let col = colField & 0x3fff

	if (base !== null) {
		if (rowRel) row = (base.row + i16(bytes, rowAt)) & LAST_ROW
		if (colRel) {
			const offset = col & 0xff

			col = (base.col + (offset >= 0x80 ? offset - 0x100 : offset)) & LAST_COL
		}
	}

	return { row, col: col & LAST_COL, rowRel, colRel }
}

function cellText(at: Loc): string {
	return colText(at.col, at.colRel) + rowText(at.row, at.rowRel)
}

function areaText(first: Loc, last: Loc): string {
	// Whole columns and rows, however their relative flags are set.
	if (first.row === 0 && last.row === LAST_ROW) return `${colText(first.col, first.colRel)}:${colText(last.col, last.colRel)}`
	if (first.col === 0 && last.col === LAST_COL) return `${rowText(first.row, first.rowRel)}:${rowText(last.row, last.rowRel)}`

	return `${cellText(first)}:${cellText(last)}`
}

function numberText(value: number): string {
	if (!Number.isFinite(value)) return "#NUM!"

	return String(value).replace("e", "E")
}

function stringText(text: string): string {
	return `"${text.replaceAll('"', '""')}"`
}

// A ShortXLUnicodeString inside the tokens (PtgStr): its text and size.
function tokenString(bytes: Uint8Array, at: number): { readonly text: string; readonly size: number } {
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

	constructor(bytes: Uint8Array) {
		this.bytes = bytes
	}

	// PtgExtraArray (§2.5.199): columns - 1, rows - 1, then each value row by row.
	array(): string | undefined {
		const bytes = this.bytes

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

	// PtgExtraMem (§2.5.200): a count and that many Ref8U, skipped.
	mem(): void {
		const count = u16(this.bytes, this.at)

		this.at += 2 + count * 8
	}
}

function wrap(operand: Operand, below: Prec, inclusive: boolean): string {
	return operand.prec < below || (inclusive && operand.prec === below) ? `(${operand.text})` : operand.text
}

// `tokens` (an Rgce) and `extra` (its RgbExtra) as formula text; `base` for a shared formula's relative references.
export function decompileFormula(
	tokens: Uint8Array,
	extra: Uint8Array,
	names: FormulaNames,
	base: FormulaBase | null = null
): string | undefined {
	const stack: Operand[] = []
	const more = new Extra(extra)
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
				const { text, size } = tokenString(tokens, at + 1)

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
				at += 8
				break
			}
			case 0x01: {
				// PtgFunc: a fixed argument count.
				const fn = biffFunction(u16(tokens, at + 1))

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
					const fn = biffFunction(tab)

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
				atom(cellText(loc(tokens, at + 1, at + 3, null)))
				at += 5
				break
			case 0x05:
				atom(areaText(loc(tokens, at + 1, at + 5, null), loc(tokens, at + 3, at + 7, null)))
				at += 9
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
				at += 5
				break
			case 0x0b:
				atom("#REF!")
				at += 9
				break
			case 0x0c:
				atom(cellText(loc(tokens, at + 1, at + 3, base ?? { row: 0, col: 0 })))
				at += 5
				break
			case 0x0d:
				atom(
					areaText(
						loc(tokens, at + 1, at + 5, base ?? { row: 0, col: 0 }),
						loc(tokens, at + 3, at + 7, base ?? { row: 0, col: 0 })
					)
				)
				at += 9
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
			case 0x1a:
			case 0x1c: {
				const sheet = names.sheet(u16(tokens, at + 1))

				if (sheet === undefined) return undefined

				atom(sheetArea(sheet, (ptg & 0x1f) === 0x1c ? null : cellText(loc(tokens, at + 3, at + 5, null))))
				at += 7
				break
			}
			case 0x1b:
			case 0x1d: {
				const sheet = names.sheet(u16(tokens, at + 1))

				if (sheet === undefined) return undefined

				atom(
					sheetArea(
						sheet,
						(ptg & 0x1f) === 0x1d ? null : areaText(loc(tokens, at + 3, at + 7, null), loc(tokens, at + 5, at + 9, null))
					)
				)
				at += 11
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
