import { SHEET_MAX_COLS, SHEET_MAX_FORMULA_TEXT, SHEET_MAX_ROWS, type SheetId, type SheetRange } from "../../sheet/protocol"
import { parseCellInput } from "../../sheet/input/cellInput"
import { EN_US_LOCALE } from "../../sheet/input/locale"
import { sheetPrefix, type SheetSpanReference, sheetSpanReferences } from "../../sheet/refs/formulaRefs"
import type { MacroBridgeClient, MacroCellView } from "../bridge/client"
import { MACRO_CELL, MACRO_DOCX_READ_CHARS, type MacroRunInit } from "../bridge/protocol"
import type { MacroRefusalKind } from "../lang/bytecode"
import { bindArgs, chargeBuilt, longArg, numberArg, required, TextBuilder, textArg } from "../lang/builtins/convert"
import { macroDialectOf } from "../lang/dialects"
import { notSupported, raise } from "../lang/errors"
import { checkStringChars, type MacroLedger, objectCost, stringCost } from "../lang/ledger"
import { formulaRefusals } from "../lang/resolve"
import {
	EMPTY,
	EMPTY_STRING,
	type MacroArgNames,
	type MacroNativeContext,
	type MacroNativeResult,
	type MacroValue,
	numberValue,
	stringValue
} from "../lang/variant"
import type { MacroNative } from "../lang/vm"
import { createMacroCommonNatives, HOST_REFUSAL_ERROR, hostError, hostProtocolError, MacroHostObject, noArgs, refuseMember } from "./common"

// The UNO subset LibreOffice Basic code uses, in the sandbox, over the same
// bridge as the Office models: ThisComponent, its Sheets (getByName, getByIndex), a sheet's and a range's
// getCellByPosition and getCellRangeByName, a cell's Value, String and Formula (each as a property and as
// get…/set…), and a text document's Text (getString, setString). Anything else is error 438. The names follow the
// UNO API, matched lower-case with a switch (never as JS property keys).
//
// What LibreOffice does, recorded headless (tests/macros/uno/uno.json), and followed here:
// - A UNO exception is Basic error 1 ("An exception occurred"): a sheet name that is not there, an index or position
//   outside the container, a range name that does not parse or lies outside the range it is asked of, a missing
//   argument. Extra arguments of a method are ignored. Indices and positions round half away from zero.
// - Sheet names match without regard to case. getCellRangeByName of one cell is a cell (it has Value, String and
//   Formula); of more cells a range, which has only the range members.
// - getValue: a number, a date's serial, 1 or 0 for a boolean, 0 for text, an error and an empty cell. getString:
//   the cell as shown. getFormula: a formula in LibreOffice's API syntax ("=SUM(A1;B1)", "=Sheet2.A1", "{1;2|3;4}");
//   a constant as its input text, text that would be read as a number (or starts with an apostrophe) after an
//   apostrophe, a boolean as 1 or 0 (LibreOffice has no boolean cells).
// - setValue writes a number; setString text, never parsed ("" empties the cell); setFormula an entry: a formula
//   when it starts with "=", turned into the file's (en-US) syntax, text after an apostrophe, TRUE and FALSE as 1 and
//   0, text for one that starts with "#"; anything else as the page reads an entry (a number, a date). The page checks
//   every formula with writtenFormulaProblem; the refused functions, LibreOffice's DDE and a reference
//   into another document are refused here first and counted for the post-run notice.
// - Text.getString: the main story with every paragraph mark and line break as LF, no LF at the end. setString:
//   replaces the story's text; CR is a paragraph mark, LF a line break (so CR LF is both), tab is kept.
// - TypeName of every UNO object is "Object". RGB in a module of the StarBasic dialect puts red in the high byte and
//   keeps the low byte of each part (LibreOffice's RGB); in a module with `Option VBASupport 1` it is VBA's.
//
// Documented deviations (Filen's result differs; the recorded ones are pinned in uno.json's deviations):
// - A member outside the subset is error 438 (LibreOffice: 423), Sheets(i) and a document's other members too.
// - setValue of text that is not a number is error 13 (LibreOffice writes 0); a control character other than CR, LF
//   and tab in Text.setString is error 438 (LibreOffice leaves the document empty).
// - setFormula: the file syntax has no absolute sheet, so `$Sheet2.A1` reads back as `Sheet2.A1`; both ends of a
//   range on one sheet name it once (`Sheet2.A1:B2`), those of a range over sheets each their own; the union operator
//   "~" is error 438; a "," outside a string separates arguments (in LibreOffice it makes a #NAME? error); a formula's
//   booleans read back as TRUE and FALSE.
// - getFormula leaves the quotes the file has around one sheet's name (`'Q1'.A1`; LibreOffice: `Q1.A1`), and quotes
//   the names of a 3-D reference that start with a digit.
// - getFormula puts the apostrophe before text the page would read as something else (its entry rules, not
//   LibreOffice's: "12a" is a time and "1-2" a date there).
// - Defined names in getCellRangeByName are error 1.
// - Positions are those of the page's text projection: an inline object is one character.
// - The sheet list is read once per run, and again after an Office-model module added or renamed a sheet. A Sheets
//   object keeps the list it first used in a run, so such a sheet is not in one used before; kept in a module variable,
//   it takes the list again in each later run.

// ---------------------------------------------------------------------------------------------------------------
// Constants

const LAST_ROW = SHEET_MAX_ROWS - 1
const LAST_COL = SHEET_MAX_COLS - 1

// The year a day and month without one are read in when only whether they are a date matters: a leap year, for 2/29.
const ANY_LEAP_YEAR = 2000

// LibreOffice's error for a UNO exception.
const UNO_EXCEPTION = 1

// The longest range name getCellRangeByName parses; a longer one is no range (error 1).
const RANGE_NAME_CHARS = 1024
// Sheets in a list from the page, and a sheet name's length (longer is a protocol violation).
const MAX_SHEETS = 65_536
const SHEET_NAME_CHARS = 255
// The longest story the model works on (positions stay Longs), and the most read per docx.read.
const MAX_STORY = 2_147_483_647
const READ_CHARS = MACRO_DOCX_READ_CHARS

const CR = 13
const LF = 10
const TAB = 9
const VT = 11
const SPACE = 32
const DEL = 0x7f

const STORY = "main"

// Members of a document refused: saving, printing and closing (counted for the post-run notice).
const REFUSED_DOCUMENT_MEMBERS: ReadonlyMap<string, MacroRefusalKind> = new Map<string, MacroRefusalKind>([
	["store", "lifecycle"],
	["storeasurl", "files"],
	["storetourl", "files"],
	["print", "lifecycle"],
	["dispose", "lifecycle"]
])

// Formula functions refused here beyond the shared ones: LibreOffice's DDE link.
const REFUSED_UNO_FUNCTIONS: ReadonlyMap<string, MacroRefusalKind> = new Map<string, MacroRefusalKind>([["DDE", "links"]])

// ---------------------------------------------------------------------------------------------------------------
// Errors and arguments

function unoException(type: string): never {
	return raise(UNO_EXCEPTION, `An exception occurred Type: com.sun.star.${type}`)
}

// A method's arguments: positional only (446 for a named one); a missing one is LibreOffice's exception, extra ones
// are ignored.
function methodArgs(args: readonly MacroValue[], names: MacroArgNames, count: number): readonly MacroValue[] {
	if (names !== undefined && names.some(name => name !== undefined)) {
		return raise(446)
	}

	for (let i = 0; i < count; i++) {
		const arg = args[i]

		if (arg === undefined || arg.type === "missing") {
			return unoException("lang.IllegalArgumentException")
		}
	}

	return args
}

// An index or position as LibreOffice converts it: rounded half away from zero, outside the Long range an
// out-of-bounds index.
function indexArg(ctx: MacroNativeContext, value: MacroValue): number {
	const number = numberArg(ctx, value)
	const rounded = Math.sign(number) * Math.floor(Math.abs(number) + 0.5)

	return Number.isSafeInteger(rounded) ? rounded + 0 : unoException("lang.IndexOutOfBoundsException")
}

function sameSheetName(a: string, b: string): boolean {
	return a === b || a.toUpperCase() === b.toUpperCase()
}

interface SheetEntry {
	readonly id: SheetId
	readonly name: string
}

// The sheet named name, without regard to case. A name longer than any sheet's is none, before any work.
function findSheet(ctx: MacroNativeContext, sheets: readonly SheetEntry[], name: string): SheetEntry | undefined {
	if (name.length > SHEET_NAME_CHARS) {
		return undefined
	}

	const key = name.toUpperCase()
	let chars = name.length

	for (const sheet of sheets) {
		chars += sheet.name.length
	}

	ctx.chargeSteps(chars)

	return sheets.find(sheet => sheet.name === name || sheet.name.toUpperCase() === key)
}

// ---------------------------------------------------------------------------------------------------------------
// Range names (getCellRangeByName)

interface RangeName {
	// The sheet the name gives, unquoted; undefined for none.
	readonly sheet: string | undefined
	readonly area: SheetRange
}

function isLetter(c: number): boolean {
	return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)
}

function isDigit(c: number): boolean {
	return c >= 0x30 && c <= 0x39
}

// A word character of a formula or range name: ASCII letters, digits, "_", "." and "$", and every non-ASCII unit (a
// sheet name's letters).
function isWordUnit(c: number): boolean {
	return isLetter(c) || isDigit(c) || c === 0x5f || c === 0x2e || c === 0x24 || c >= 0x80
}

interface Part {
	// -1 for a whole row.
	readonly col: number
	// -1 for a whole column.
	readonly row: number
	readonly end: number
}

// One end of a range at text[at…end): `$A$1`, `A` (a column), `$3` (a row). undefined when it is none, or lies outside
// the sheet; `end` is where it stops.
function rangePart(text: string, at: number, end: number): Part | undefined {
	let i = at

	if (text.charCodeAt(i) === 0x24) {
		i++
	}

	const letters = i

	while (i < end && isLetter(text.charCodeAt(i)) && i - letters < 3) {
		i++
	}

	let col = -1

	if (i > letters) {
		col = -1

		for (let k = letters; k < i; k++) {
			col = (col + 1) * 26 + ((text.charCodeAt(k) & 0xdf) - 64) - 1
		}

		if (text.charCodeAt(i) === 0x24 && i + 1 < end) {
			i++
		}
	}

	const digits = i

	while (i < end && isDigit(text.charCodeAt(i)) && i - digits < 8) {
		i++
	}

	const row = i > digits ? Number(text.slice(digits, i)) - 1 : -1

	if ((i === digits && col < 0) || (i > digits && row < 0) || col > LAST_COL || row > LAST_ROW) {
		return undefined
	}

	return { col, row, end: i }
}

// The sheet part of a range name ending at its ".": `Sheet1`, `$Sheet1`, `'My sheet'`, `$'It''s'`. undefined when
// text[at…] has none.
function sheetPart(text: string, at: number, end: number): { readonly name: string; readonly end: number } | undefined {
	let i = at

	if (text.charCodeAt(i) === 0x24) {
		i++
	}

	if (text.charCodeAt(i) === 0x27) {
		const builder = new TextBuilder()

		for (i++; i < end; i++) {
			const c = text.charCodeAt(i)

			if (c === 0x27) {
				if (text.charCodeAt(i + 1) !== 0x27) {
					break
				}

				i++
			}

			builder.code(c)
		}

		if (i >= end || text.charCodeAt(i + 1) !== 0x2e) {
			return undefined
		}

		return { name: builder.finish(), end: i + 2 }
	}

	const dot = text.indexOf(".", i)

	if (dot <= i || dot >= end) {
		return undefined
	}

	for (let k = i; k < dot; k++) {
		const c = text.charCodeAt(k)

		if (!isWordUnit(c) || c === 0x24) {
			return undefined
		}
	}

	return { name: text.slice(i, dot), end: dot + 1 }
}

// `A1`, `A1:B2`, `A:B`, `1:3`, each end optionally after a sheet (`Sheet1.A1`, `$'My sheet'.$A$1:$B$2`). Both ends
// name the same sheet, or the second none. undefined for anything else (a defined name included).
function parseRangeName(text: string): RangeName | undefined {
	const length = text.length

	if (length === 0 || length > RANGE_NAME_CHARS) {
		return undefined
	}

	const colon = text.indexOf(":")
	const firstEnd = colon < 0 ? length : colon
	const firstSheet = sheetPart(text, 0, firstEnd)
	const first = rangePart(text, firstSheet?.end ?? 0, firstEnd)

	if (first === undefined || first.end !== firstEnd) {
		return undefined
	}

	let second = first

	if (colon >= 0) {
		const secondSheet = sheetPart(text, colon + 1, length)

		if (secondSheet !== undefined && (firstSheet === undefined || !sameSheetName(firstSheet.name, secondSheet.name))) {
			return undefined
		}

		const part = rangePart(text, secondSheet?.end ?? colon + 1, length)

		if (part === undefined || part.end !== length) {
			return undefined
		}

		second = part
	}

	// A whole column pairs with a column, a whole row with a row; a single part is a cell.
	const wholeCols = first.row < 0
	const wholeRows = first.col < 0

	if (wholeCols !== second.row < 0 || wholeRows !== second.col < 0 || (colon < 0 && (wholeCols || wholeRows))) {
		return undefined
	}

	const area: SheetRange = {
		startRow: wholeCols ? 0 : Math.min(first.row, second.row),
		endRow: wholeCols ? LAST_ROW : Math.max(first.row, second.row),
		startCol: wholeRows ? 0 : Math.min(first.col, second.col),
		endCol: wholeRows ? LAST_COL : Math.max(first.col, second.col)
	}

	return { sheet: firstSheet?.name, area }
}

// ---------------------------------------------------------------------------------------------------------------
// Formulas: LibreOffice's API syntax and the file's (en-US) one

// The index after the string literal starting at at (a `""` inside is a quote), or text.length when it is open.
function stringEnd(text: string, at: number): number {
	let i = at + 1

	while (i < text.length) {
		if (text.charCodeAt(i) === 0x22) {
			if (text.charCodeAt(i + 1) !== 0x22) {
				return i + 1
			}

			i++
		}

		i++
	}

	return text.length
}

// The index after the error literal starting at at (`#REF!`, `#DIV/0!`, `#NAME?`: "#", a letter, letters, digits, "_"
// or "/", then "!" or "?"), or at when there is none. Both syntaxes write it the same, so it is copied as it is.
function errorLiteralEnd(text: string, at: number): number {
	if (text.charCodeAt(at) !== 0x23 || !isLetter(text.charCodeAt(at + 1))) {
		return at
	}

	let i = at + 2

	while (i < text.length) {
		const c = text.charCodeAt(i)

		if (c === 0x21 || c === 0x3f) {
			return i + 1
		}

		if (!isLetter(c) && !isDigit(c) && c !== 0x5f && c !== 0x2f) {
			return at
		}

		i++
	}

	return at
}

// The index after the quoted name starting at at (`''` inside is a quote), or text.length when it is open.
function quotedEnd(text: string, at: number): number {
	let i = at + 1

	while (i < text.length) {
		if (text.charCodeAt(i) === 0x27) {
			if (text.charCodeAt(i + 1) !== 0x27) {
				return i + 1
			}

			i++
		}

		i++
	}

	return text.length
}

function nextNonSpace(text: string, at: number): number {
	let i = at

	while (text.charCodeAt(i) === SPACE) {
		i++
	}

	return text.charCodeAt(i)
}

// The sheet name text[start…end) writes, unquoted.
function sheetNameAt(text: string, start: number, end: number): string {
	return text.charCodeAt(start) === 0x27 ? text.slice(start + 1, end - 1).replaceAll("''", "'") : text.slice(start, end)
}

// One end of a range in a formula: a cell, a whole column or a whole row, after a sheet or not.
interface RangeEnd {
	readonly kind: "cell" | "column" | "row"
	// The sheet's name, its quotes included (sheetStart === sheetEnd for none).
	readonly sheetStart: number
	readonly sheetEnd: number
	readonly partStart: number
	readonly end: number
}

// The range end at text[at…]: `A1`, `Sheet2.A1`, `$'My sheet'.$A`, `Sheet2.3`. undefined for anything else, a call
// included. Reads no further than the word or quoted name there and the word after it.
function rangeEndAt(text: string, at: number): RangeEnd | undefined {
	const start = text.charCodeAt(at) === 0x24 ? at + 1 : at
	let sheetStart = at
	let sheetEnd = at
	let partStart = at
	let end = at

	if (text.charCodeAt(start) === 0x27) {
		sheetStart = start
		sheetEnd = quotedEnd(text, start)

		if (text.charCodeAt(sheetEnd) !== 0x2e) {
			return undefined
		}

		partStart = sheetEnd + 1
		end = partStart

		while (isWordUnit(text.charCodeAt(end)) && text.charCodeAt(end) !== 0x2e) {
			end++
		}
	} else {
		let dot = -1
		let dollar = false

		for (; isWordUnit(text.charCodeAt(end)); end++) {
			const unit = text.charCodeAt(end)

			if (unit === 0x2e) {
				// Before the dot, a plain name only.
				if (dot >= 0 || dollar) {
					return undefined
				}

				dot = end
			}

			dollar ||= unit === 0x24 && end >= start
		}

		if (dot >= 0) {
			if (dot <= start || isDigit(text.charCodeAt(at))) {
				return undefined
			}

			sheetStart = start
			sheetEnd = dot
			partStart = dot + 1
		}
	}

	const part = nextNonSpace(text, end) === 0x28 ? undefined : rangePart(text, partStart, end)

	if (part === undefined || part.end !== end) {
		return undefined
	}

	return { kind: part.row < 0 ? "column" : part.col < 0 ? "row" : "cell", sheetStart, sheetEnd, partStart, end }
}

// A formula from setFormula (LibreOffice's API syntax, "=" first) in the file's en-US syntax: ";" separates
// arguments and array columns, "|" array rows, and `Sheet2.A1` (or `$'My sheet'.$A$1`) is `Sheet2!A1`; the second
// end of `Sheet2.A1:Sheet2.B2` loses its sheet, and `Sheet1.A1:Sheet3.B2` is the 3-D `Sheet1:Sheet3!A1:B2`. A whole
// column or row takes a sheet only as an end of a range (`Sheet2.A:B`); alone, `Tax.A` is a name. One linear pass that
// looks ahead one range end; strings are kept as they are. A reference into another document
// (`'file:///x.ods'#$Sheet1.A1`) and DDE are refused (counted), the union operator "~" is not supported.
export function unoFormulaToFile(ctx: MacroNativeContext, text: string): string {
	const length = text.length
	const out = new TextBuilder()
	let braces = 0
	// The sheet of a reference just emitted, and the one a ":" follows: the second end of a range on it drops it.
	let lastSheet: string | undefined
	let rangeSheet: string | undefined

	chargeBuilt(ctx, length)

	for (let i = 0; i < length;) {
		const c = text.charCodeAt(i)
		const sheetBefore = lastSheet

		lastSheet = undefined

		if (c === 0x3a) {
			rangeSheet = sheetBefore
			out.code(c)
			i++
			continue
		}

		const colonSheet = rangeSheet

		rangeSheet = undefined

		if (c === 0x22) {
			const end = stringEnd(text, i)

			out.range(text, i, end)
			i = end
			continue
		}

		const first = c === 0x27 || isWordUnit(c) ? rangeEndAt(text, i) : undefined

		if (first !== undefined && first.sheetEnd > first.sheetStart) {
			const sheet = sheetNameAt(text, first.sheetStart, first.sheetEnd)
			const key = sheet.toUpperCase()
			const drops = colonSheet === key
			const next = !drops && text.charCodeAt(first.end) === 0x3a ? rangeEndAt(text, first.end + 1) : undefined
			const second = next?.kind === first.kind ? next : undefined

			if (second !== undefined && second.sheetEnd > second.sheetStart && text.charCodeAt(i - 1) !== 0x3a) {
				const lastName = sheetNameAt(text, second.sheetStart, second.sheetEnd)

				if (lastName.toUpperCase() !== key) {
					const prefix = sheetPrefix(sheet, lastName)
					const firstPart = text.slice(first.partStart, first.end)
					const secondPart = text.slice(second.partStart, second.end)

					// Quotes can make it longer than what it replaces.
					chargeBuilt(ctx, prefix.length)
					out.text(prefix)
					out.text(firstPart)

					if (first.kind !== "cell" || firstPart !== secondPart) {
						out.code(0x3a)
						out.text(secondPart)
					}

					i = second.end
					continue
				}
			}

			if (first.kind === "cell" || second !== undefined || drops) {
				if (!drops) {
					out.range(text, first.sheetStart, first.sheetEnd)
					out.code(0x21)
				}

				out.range(text, first.partStart, first.end)
				lastSheet = key
				i = first.end
				continue
			}
		}

		if (c === 0x27 || (c === 0x24 && text.charCodeAt(i + 1) === 0x27)) {
			const start = c === 0x24 ? i + 1 : i
			const end = quotedEnd(text, start)
			const after = text.charCodeAt(end)

			if (after === 0x23) {
				return ctx.refuse("links", "setFormula reference to another document", HOST_REFUSAL_ERROR)
			}

			const errorEnd = after === 0x2e ? errorLiteralEnd(text, end + 1) : end + 1

			if (errorEnd > end + 1) {
				// `'My sheet'.#REF!`: a reference into the sheet that lost its cell.
				out.range(text, start, end)
				out.code(0x21)
				out.range(text, end + 1, errorEnd)
				i = errorEnd
				continue
			}

			out.range(text, i, end)
			i = end
			continue
		}

		if (isWordUnit(c)) {
			let end = i

			while (end < length && isWordUnit(text.charCodeAt(end))) {
				end++
			}

			if (nextNonSpace(text, end) === 0x28) {
				const name = text.slice(i, end).toUpperCase()
				const refused = REFUSED_UNO_FUNCTIONS.get(name)

				if (refused !== undefined) {
					return ctx.refuse(refused, `setFormula ${name}`, HOST_REFUSAL_ERROR)
				}

				// A function's name in upper case, as LibreOffice and Excel store it.
				for (let k = i; k < end; k++) {
					const unit = text.charCodeAt(k)

					out.code(unit >= 0x61 && unit <= 0x7a ? unit - 32 : unit)
				}

				i = end
				continue
			}

			// `Sheet2.#REF!` keeps its error literal after the sheet.
			const sheetStart = c === 0x24 ? i + 1 : i
			const dot = end - 1
			const errorEnd = text.charCodeAt(dot) === 0x2e ? errorLiteralEnd(text, end) : end

			if (!isDigit(c) && c !== 0x2e && dot > sheetStart && errorEnd > end) {
				let plain = true

				for (let k = sheetStart; k < dot; k++) {
					const unit = text.charCodeAt(k)

					if (unit === 0x24 || unit === 0x2e) {
						plain = false
						break
					}
				}

				if (plain) {
					out.range(text, sheetStart, dot)
					out.code(0x21)
					out.range(text, end, errorEnd)
					i = errorEnd
					continue
				}
			}

			out.range(text, i, end)
			i = end
			continue
		}

		switch (c) {
			case 0x3b:
				out.code(0x2c)
				break
			case 0x7c:
				// An array's row separator; outside an array it stays, and the checks refuse it (DDE).
				out.code(braces > 0 ? 0x3b : c)
				break
			case 0x7e:
				return notSupported("the union operator ~ in a formula")
			case 0x7b:
				braces++
				out.code(c)
				break
			case 0x7d:
				braces = Math.max(0, braces - 1)
				out.code(c)
				break
			default:
				out.code(c)
				break
		}

		i++
	}

	return out.finish()
}

// A sheet name LibreOffice's syntax takes without quotes: letters, digits and "_", also one that looks like a column or a
// cell (`Jan.A1`, `Q1.A1`), which the file's syntax quotes. One that starts with a digit is read back only in quotes.
const PLAIN_UNO_SHEET = /^[\p{L}_][\p{L}\p{N}_]*$/u

function unoSheetName(name: string): string {
	return PLAIN_UNO_SHEET.test(name) ? name : `'${name.replaceAll("'", "''")}'`
}

// A 3-D reference of the file's syntax (`Sheet1:Sheet3!A1`, `Sheet1:Sheet3!A1:B2`) as LibreOffice writes it: a range
// whose ends each name their sheet.
function unoSpan(text: string, span: SheetSpanReference): string {
	const area = text.slice(text.lastIndexOf("!", span.end - 1) + 1, span.end)
	const colon = area.indexOf(":")
	const first = colon < 0 ? area : area.slice(0, colon)
	const second = colon < 0 ? area : area.slice(colon + 1)

	return `${unoSheetName(span.sheet ?? "")}.${first}:${unoSheetName(span.lastSheet ?? "")}.${second}`
}

// A formula the page read (en-US, "=" first) in LibreOffice's API syntax for getFormula: the inverse of
// unoFormulaToFile. A "," separates a function's arguments (";"), an array's columns (";"), or is the union
// operator ("~") inside parentheses that call nothing; an array's ";" separates rows ("|"); `Sheet2!A1` is
// `Sheet2.A1`, and the 3-D `Sheet1:Sheet3!A1` `Sheet1.A1:Sheet3.A1`.
export function fileFormulaToUno(ctx: MacroNativeContext, text: string): string {
	const length = text.length
	const out = new TextBuilder()
	// Per open parenthesis: 1 when it calls a function.
	const calls = new Uint8Array(length + 1)
	let depth = 0
	let braces = 0
	let afterName = false

	chargeBuilt(ctx, length)
	ctx.ledger.charge(objectCost(0) + length)

	// A span behind a "!" is none: `Data!Start:Data!A10` runs from a name of the sheet Data to its cell.
	const spans =
		text.includes("!") && text.includes(":")
			? sheetSpanReferences(text).filter(span => span.lastSheet !== null && text.charCodeAt(span.start - 1) !== 0x21)
			: []
	let spanIndex = 0

	for (let i = 0; i < length;) {
		const c = text.charCodeAt(i)
		const name = afterName

		afterName = false

		while ((spans[spanIndex]?.start ?? length) < i) {
			spanIndex++
		}

		const span = spans[spanIndex]

		if (span?.start === i) {
			const reference = unoSpan(text, span)

			// Longer than what it replaces: both ends name their sheet.
			chargeBuilt(ctx, reference.length)
			out.text(reference)
			i = span.end
			continue
		}

		if (c === 0x22) {
			const end = stringEnd(text, i)

			out.range(text, i, end)
			i = end
			continue
		}

		if (c === 0x27) {
			const end = quotedEnd(text, i)

			out.range(text, i, end)

			if (text.charCodeAt(end) === 0x21) {
				out.code(0x2e)
				i = end + 1
			} else {
				i = end
			}

			continue
		}

		if (c === 0x23) {
			// An error literal keeps its "!": it names no sheet.
			const end = errorLiteralEnd(text, i)

			if (end > i) {
				out.range(text, i, end)
				i = end
				continue
			}
		}

		if (isWordUnit(c)) {
			let end = i

			while (end < length && isWordUnit(text.charCodeAt(end))) {
				end++
			}

			const names = text.charCodeAt(end) === 0x21
			const word = names ? text.slice(i, end) : ""

			if (word.includes(".")) {
				// The file writes a sheet's name with a dot bare; here the dot would end it.
				const sheet = unoSheetName(word)

				chargeBuilt(ctx, sheet.length)
				out.text(sheet)
			} else {
				out.range(text, i, end)
			}

			if (names) {
				out.code(0x2e)
				i = end + 1
			} else {
				afterName = !isDigit(c) && c !== 0x2e
				i = end
			}

			continue
		}

		switch (c) {
			case 0x28:
				calls[depth++] = name ? 1 : 0
				out.code(c)
				break
			case 0x29:
				depth = Math.max(0, depth - 1)
				out.code(c)
				break
			case 0x7b:
				braces++
				out.code(c)
				break
			case 0x7d:
				braces = Math.max(0, braces - 1)
				out.code(c)
				break
			case 0x2c:
				out.code(braces > 0 || (depth > 0 && calls[depth - 1] === 1) ? 0x3b : 0x7e)
				break
			case 0x3b:
				out.code(braces > 0 ? 0x7c : c)
				break
			default:
				out.code(c)
				break
		}

		i++
	}

	return out.finish()
}

// Whether text in a cell would be read as something else if entered (a number, a date, a boolean), or starts with
// an apostrophe: getFormula shows it after an apostrophe, as LibreOffice does.
function needsApostrophe(ctx: MacroNativeContext, text: string): boolean {
	if (text.startsWith("'")) {
		return true
	}

	if (text.length === 0 || text.startsWith("=")) {
		return false
	}

	ctx.chargeSteps(text.length)

	const parsed = parseCellInput(text, EN_US_LOCALE, ANY_LEAP_YEAR)

	return parsed.type === "value" && typeof parsed.value !== "string"
}

// ---------------------------------------------------------------------------------------------------------------
// The host

function validSheets(result: unknown): readonly SheetEntry[] {
	const list = (result as { sheets?: unknown } | null)?.sheets

	if (!Array.isArray(list) || list.length > MAX_SHEETS) {
		return hostProtocolError("Invalid sheet list")
	}

	return (list as readonly unknown[]).map(item => {
		const info = item as { id?: unknown; name?: unknown } | null

		if (
			info === null ||
			typeof info !== "object" ||
			typeof info.id !== "number" ||
			!Number.isInteger(info.id) ||
			info.id < 0 ||
			typeof info.name !== "string" ||
			info.name.length > SHEET_NAME_CHARS
		) {
			return hostProtocolError("Invalid sheet list")
		}

		return { id: info.id, name: info.name }
	})
}

// A docx.read reply: its text (exactly to - from characters) and the story's length.
function validRead(result: unknown, from: number, to: number): { readonly text: string; readonly length: number } {
	const reply = result as { text?: unknown; length?: unknown } | null
	const text = reply?.text
	const length = reply?.length

	if (
		typeof text !== "string" ||
		text.length !== to - from ||
		typeof length !== "number" ||
		!Number.isInteger(length) ||
		length < 1 ||
		length > MAX_STORY ||
		to > length
	) {
		return hostProtocolError("Invalid document read")
	}

	return { text, length }
}

// Ledger bytes of a sheet list: an entry and a name per sheet.
function sheetListBytes(sheets: readonly SheetEntry[]): number {
	let bytes = objectCost(sheets.length)

	for (const sheet of sheets) {
		bytes += stringCost(sheet.name.length)
	}

	return bytes
}

class UnoHost {
	readonly client: MacroBridgeClient
	readonly document: UnoDocument
	// The run's host, from its init; undefined before the first run.
	kind: MacroRunInit["host"] | undefined
	// Counts runs: a sheet list kept from an earlier run is read again (the sheets may have changed between runs).
	epoch = 0
	// The run's sheet list, replaced and never changed in place (Sheets objects keep the array), the client's
	// sheetRevision it was read at, and the ledger that holds its bytes.
	private sheets: readonly SheetEntry[] | undefined
	private sheetsRevision = 0
	private held = 0
	private ledger: MacroLedger | undefined

	constructor(client: MacroBridgeClient) {
		this.client = client
		this.document = new UnoDocument(this)
	}

	beginRun(init: MacroRunInit): void {
		this.ledger?.drop(this.held)
		this.held = 0
		this.sheets = undefined
		this.kind = init.host
		this.epoch++
	}

	// fn over the sheet list: at once when the run has read it and no sheet was added or renamed since, else after one
	// sheet.list.
	sheetList(ctx: MacroNativeContext, fn: (sheets: readonly SheetEntry[]) => MacroNativeResult): MacroNativeResult {
		const known = this.sheets

		if (known !== undefined && this.sheetsRevision === this.client.sheetRevision) {
			return fn(known)
		}

		return this.client.call(ctx, { op: "sheet.list" }, result => {
			const sheets = validSheets(result)
			let chars = 0

			for (const sheet of sheets) {
				chars += sheet.name.length
			}

			ctx.chargeSteps(chars)

			// The list before may live on in Sheets objects: a plain charge until the next recount, which asks them.
			ctx.ledger.drop(this.held)
			ctx.ledger.charge(this.held)
			this.sheets = undefined
			this.held = 0

			const bytes = sheetListBytes(sheets)

			ctx.ledger.hold(bytes)
			this.ledger = ctx.ledger
			this.held = bytes
			this.sheets = sheets
			this.sheetsRevision = this.client.sheetRevision

			return fn(sheets)
		})
	}

	// Whether sheets is the list held on the ledger here.
	holds(sheets: readonly SheetEntry[]): boolean {
		return this.sheets === sheets
	}

	range(ctx: MacroNativeContext, sheet: SheetId, area: SheetRange): UnoRange {
		ctx.ledger.charge(objectCost(1))

		return new UnoRange(this, sheet, area)
	}

	// The main story's length (its final paragraph mark included).
	storyLength(ctx: MacroNativeContext, fn: (length: number) => MacroNativeResult): MacroNativeResult {
		return this.client.call(ctx, { op: "docx.read", story: STORY, from: 0, to: 0 }, result => fn(validRead(result, 0, 0).length))
	}

	// The main story's text without its final paragraph mark, as LibreOffice's getString gives it: paragraph marks and
	// line breaks as LF.
	storyText(ctx: MacroNativeContext): MacroNativeResult {
		return this.storyLength(ctx, length => {
			const end = length - 1

			if (end === 0) {
				return EMPTY_STRING
			}

			checkStringChars(end)

			const chunks: string[] = []
			const next = (from: number): MacroNativeResult => {
				const to = Math.min(end, from + READ_CHARS)

				return this.client.call(ctx, { op: "docx.read", story: STORY, from, to }, result => {
					const read = validRead(result, from, to)

					if (read.length !== length) {
						return hostProtocolError("The document changed while it was read")
					}

					chunks.push(read.text)

					return to < end ? next(to) : storyString(ctx, chunks, end)
				})
			}

			return next(0)
		})
	}

	// Replaces the main story's text (its final paragraph mark stays) with text as LibreOffice's setString takes it.
	setStoryText(ctx: MacroNativeContext, text: string): MacroNativeResult {
		const story = storyInput(ctx, text)

		return this.storyLength(ctx, length =>
			this.client.call(ctx, { op: "docx.replace", story: STORY, from: 0, to: length - 1, text: story }, result =>
				typeof result === "object" && result !== null ? EMPTY : hostProtocolError("Invalid replace reply")
			)
		)
	}
}

// The story's chunks joined, paragraph marks and line breaks as LF; charged before it is built.
function storyString(ctx: MacroNativeContext, chunks: readonly string[], length: number): MacroValue {
	chargeBuilt(ctx, length)

	const builder = new TextBuilder()

	for (const chunk of chunks) {
		for (let i = 0; i < chunk.length; i++) {
			const c = chunk.charCodeAt(i)

			builder.code(c === CR || c === VT ? LF : c)
		}
	}

	return stringValue(builder.finish())
}

// Text for setString as the story takes it: CR a paragraph mark, LF a line break (VT in the story), tab as is; any
// other control character is not supported.
function storyInput(ctx: MacroNativeContext, text: string): string {
	const length = text.length
	let plain = true

	ctx.chargeSteps(length)

	for (let i = 0; i < length; i++) {
		const c = text.charCodeAt(i)

		if (c < SPACE || c === DEL) {
			if (c === LF) {
				plain = false
			} else if (c !== CR && c !== TAB) {
				return notSupported("control characters in document text")
			}
		}
	}

	if (plain) {
		return text
	}

	chargeBuilt(ctx, length)

	const builder = new TextBuilder()

	for (let i = 0; i < length; i++) {
		const c = text.charCodeAt(i)

		builder.code(c === LF ? VT : c)
	}

	return builder.finish()
}

// ---------------------------------------------------------------------------------------------------------------
// Proxies

abstract class UnoObject extends MacroHostObject {
	// LibreOffice's TypeName of every UNO object.
	readonly className = "Object"
	protected readonly library = "uno"
	protected readonly host: UnoHost
	// The service, for the post-run notice of a refused member.
	protected abstract service(): string

	constructor(host: UnoHost) {
		super()
		this.host = host
	}

	override member(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		refuseMember(ctx, this.service(), name)

		return this.get(ctx, name, args, names)
	}

	override assign(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		names: MacroArgNames,
		value: MacroValue,
		set: boolean
	): MacroNativeResult {
		refuseMember(ctx, this.service(), name)

		if (set) {
			return raise(438)
		}

		return this.put(ctx, name, args, names, value)
	}
}

// ThisComponent: a spreadsheet's Sheets or a text document's Text, by the run's host.
class UnoDocument extends UnoObject {
	protected service(): string {
		switch (this.host.kind) {
			case "sheet":
				return "SpreadsheetDocument"
			case "docx":
				return "TextDocument"
			default:
				return "OfficeDocument"
		}
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const kind = this.host.kind ?? hostError("No document")
		const refused = REFUSED_DOCUMENT_MEMBERS.get(name)

		if (refused !== undefined) {
			return ctx.refuse(refused, `${this.service()}.${name}`, HOST_REFUSAL_ERROR)
		}

		switch (name) {
			case "sheets":
			case "getsheets":
				if (kind !== "sheet") {
					return raise(438)
				}

				if (name === "sheets" && args.length > 0) {
					return notSupported("Sheets(index)")
				}

				methodArgs(args, names, 0)
				ctx.ledger.charge(objectCost(1))

				return new UnoSheets(this.host)
			case "text":
			case "gettext":
				if (kind !== "docx") {
					return raise(438)
				}

				if (name === "text") {
					noArgs(args)
				}

				methodArgs(args, names, 0)
				ctx.ledger.charge(objectCost(0))

				return new UnoText(this.host)
			default:
				return raise(438)
		}
	}
}

// ThisComponent.Sheets: the run's sheet list as it was when the object was first used in the run.
class UnoSheets extends UnoObject {
	private sheets: readonly SheetEntry[] | undefined
	// The run the kept list is of.
	private epoch = -1

	private withSheets(ctx: MacroNativeContext, fn: (sheets: readonly SheetEntry[]) => MacroNativeResult): MacroNativeResult {
		const known = this.sheets

		if (known !== undefined && this.epoch === this.host.epoch) {
			return fn(known)
		}

		// One kept from an earlier run is dropped.
		this.sheets = undefined

		return this.host.sheetList(ctx, sheets => {
			this.sheets = sheets
			this.epoch = this.host.epoch

			return fn(sheets)
		})
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "getbyname": {
				const wanted = textArg(ctx, methodArgs(args, names, 1)[0]!)

				return this.withSheets(ctx, sheets => {
					const found = findSheet(ctx, sheets, wanted)

					return found === undefined
						? unoException("container.NoSuchElementException")
						: this.host.range(ctx, found.id, WHOLE_SHEET)
				})
			}
			case "getbyindex": {
				const index = indexArg(ctx, methodArgs(args, names, 1)[0]!)

				return this.withSheets(ctx, sheets => {
					const found = index >= 0 ? sheets[index] : undefined

					return found === undefined
						? unoException("lang.IndexOutOfBoundsException")
						: this.host.range(ctx, found.id, WHOLE_SHEET)
				})
			}
			default:
				return raise(438)
		}
	}

	protected service(): string {
		return "Spreadsheets"
	}

	// The host holds the run's current list; one it replaced is counted here.
	override bytes(): number {
		const sheets = this.sheets

		return objectCost(0) + (sheets === undefined || this.host.holds(sheets) ? 0 : sheetListBytes(sheets))
	}
}

const WHOLE_SHEET: SheetRange = Object.freeze({ startRow: 0, startCol: 0, endRow: LAST_ROW, endCol: LAST_COL })

// A sheet, a cell range or a cell (one cell: Value, String and Formula). Holds only a sheet id and an area.
class UnoRange extends UnoObject {
	readonly sheet: SheetId
	readonly area: SheetRange
	private readonly whole: boolean

	constructor(host: UnoHost, sheet: SheetId, area: SheetRange) {
		super(host)
		this.sheet = sheet
		this.area = area
		this.whole = area === WHOLE_SHEET
	}

	protected service(): string {
		return this.isCell() ? "SheetCell" : this.whole ? "Spreadsheet" : "SheetCellRange"
	}

	private isCell(): boolean {
		return this.area.startRow === this.area.endRow && this.area.startCol === this.area.endCol
	}

	private cell(): SheetRange {
		return this.isCell() ? this.area : raise(438)
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "getcellbyposition": {
				const bound = methodArgs(args, names, 2)
				const col = indexArg(ctx, bound[0]!)
				const row = indexArg(ctx, bound[1]!)
				const area = this.area

				if (col < 0 || row < 0 || col > area.endCol - area.startCol || row > area.endRow - area.startRow) {
					return unoException("lang.IndexOutOfBoundsException")
				}

				const at = {
					startRow: area.startRow + row,
					endRow: area.startRow + row,
					startCol: area.startCol + col,
					endCol: area.startCol + col
				}

				return this.host.range(ctx, this.sheet, at)
			}
			case "getcellrangebyname":
				return this.rangeByName(ctx, textArg(ctx, methodArgs(args, names, 1)[0]!))
			case "value":
				noArgs(args)

				return this.value(ctx, this.cell())
			case "getvalue":
				methodArgs(args, names, 0)

				return this.value(ctx, this.cell())
			case "string":
				noArgs(args)

				return this.text(ctx, this.cell())
			case "getstring":
				methodArgs(args, names, 0)

				return this.text(ctx, this.cell())
			case "formula":
				noArgs(args)

				return this.formula(ctx, this.cell())
			case "getformula":
				methodArgs(args, names, 0)

				return this.formula(ctx, this.cell())
			case "setvalue":
				return this.setValue(ctx, this.cell(), methodArgs(args, names, 1)[0]!)
			case "setstring":
				return this.setString(ctx, this.cell(), methodArgs(args, names, 1)[0]!)
			case "setformula":
				return this.setFormula(ctx, this.cell(), methodArgs(args, names, 1)[0]!)
			default:
				return raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		switch (name) {
			case "value":
				noArgs(args)

				return this.setValue(ctx, this.cell(), value)
			case "string":
				noArgs(args)

				return this.setString(ctx, this.cell(), value)
			case "formula":
				noArgs(args)

				return this.setFormula(ctx, this.cell(), value)
			default:
				return raise(438)
		}
	}

	// getCellRangeByName: a range of this sheet inside this range; a name with a sheet names this one.
	private rangeByName(ctx: MacroNativeContext, text: string): MacroNativeResult {
		ctx.chargeSteps(Math.min(text.length, RANGE_NAME_CHARS + 1))

		const parsed = parseRangeName(text)
		const area = this.area

		if (
			parsed === undefined ||
			parsed.area.startRow < area.startRow ||
			parsed.area.endRow > area.endRow ||
			parsed.area.startCol < area.startCol ||
			parsed.area.endCol > area.endCol
		) {
			return unoException("uno.RuntimeException")
		}

		const sheet = parsed.sheet
		const build = (): MacroNativeResult => this.host.range(ctx, this.sheet, parsed.area)

		if (sheet === undefined) {
			return build()
		}

		return this.host.sheetList(ctx, sheets => {
			const found = findSheet(ctx, sheets, sheet)

			return found?.id === this.sheet ? build() : unoException("uno.RuntimeException")
		})
	}

	private read(
		ctx: MacroNativeContext,
		at: SheetRange,
		what: "values" | "formulas" | "text",
		decode: (view: MacroCellView) => MacroNativeResult
	): MacroNativeResult {
		return this.host.client.read(ctx, this.sheet, at, what, decode)
	}

	private value(ctx: MacroNativeContext, at: SheetRange): MacroNativeResult {
		return this.read(ctx, at, "values", view => {
			switch (view.kind(0, 0)) {
				case MACRO_CELL.NUMBER:
				case MACRO_CELL.DATE:
				case MACRO_CELL.BOOLEAN:
					return numberValue(view.number(0, 0), "double")
				default:
					return numberValue(0, "double")
			}
		})
	}

	private text(ctx: MacroNativeContext, at: SheetRange): MacroNativeResult {
		return this.read(ctx, at, "text", view => stringValue(view.text(0, 0)))
	}

	private formula(ctx: MacroNativeContext, at: SheetRange): MacroNativeResult {
		return this.read(ctx, at, "formulas", formulas => {
			const text = formulas.text(0, 0)

			if (text.length === 0) {
				return EMPTY_STRING
			}

			if (text.startsWith("=")) {
				return stringValue(fileFormulaToUno(ctx, text))
			}

			return this.read(ctx, at, "values", values => {
				switch (values.kind(0, 0)) {
					case MACRO_CELL.BOOLEAN:
						return stringValue(values.number(0, 0) === 0 ? "0" : "1")
					case MACRO_CELL.STRING: {
						const value = values.text(0, 0)

						if (!needsApostrophe(ctx, value)) {
							return stringValue(value)
						}

						chargeBuilt(ctx, value.length + 1)

						return stringValue(`'${value}`)
					}
					default:
						return stringValue(text)
				}
			})
		})
	}

	private setValue(ctx: MacroNativeContext, at: SheetRange, value: MacroValue): MacroNativeResult {
		const number = numberArg(ctx, value)
		const client = this.host.client

		client.put(this.sheet, at.startRow, at.startCol, MACRO_CELL.NUMBER, number + 0)

		return client.endWrite(ctx)
	}

	private setString(ctx: MacroNativeContext, at: SheetRange, value: MacroValue): MacroNativeResult {
		const text = textArg(ctx, value)
		const client = this.host.client

		if (text.length === 0) {
			client.put(this.sheet, at.startRow, at.startCol, MACRO_CELL.EMPTY, 0)
		} else {
			client.put(this.sheet, at.startRow, at.startCol, MACRO_CELL.STRING, 0, text)
		}

		return client.endWrite(ctx)
	}

	private setFormula(ctx: MacroNativeContext, at: SheetRange, value: MacroValue): MacroNativeResult {
		const text = textArg(ctx, value)
		const client = this.host.client
		const row = at.startRow
		const col = at.startCol

		if (text.length === 0) {
			client.put(this.sheet, row, col, MACRO_CELL.EMPTY, 0)
		} else if (text.startsWith("=")) {
			if (text.length > SHEET_MAX_FORMULA_TEXT + 1) {
				return hostError("Formula too long")
			}

			const formula = unoFormulaToFile(ctx, text)
			let refusal: { readonly kind: MacroRefusalKind; readonly name: string } | undefined

			formulaRefusals(formula, (kind, name) => {
				refusal ??= { kind, name }
			})

			if (refusal !== undefined) {
				return ctx.refuse(refusal.kind, `setFormula ${refusal.name}`, HOST_REFUSAL_ERROR)
			}

			client.put(this.sheet, row, col, MACRO_CELL.ENTRY, 0, formula)
		} else if (text.startsWith("'")) {
			const rest = text.slice(1)

			if (rest.length === 0) {
				client.put(this.sheet, row, col, MACRO_CELL.EMPTY, 0)
			} else {
				chargeBuilt(ctx, rest.length)
				client.put(this.sheet, row, col, MACRO_CELL.STRING, 0, rest)
			}
		} else if (text.startsWith("#")) {
			client.put(this.sheet, row, col, MACRO_CELL.STRING, 0, text)
		} else {
			const upper = text.length <= 5 ? text.trim().toUpperCase() : ""

			if (upper === "TRUE" || upper === "FALSE") {
				client.put(this.sheet, row, col, MACRO_CELL.NUMBER, upper === "TRUE" ? 1 : 0)
			} else {
				client.put(this.sheet, row, col, MACRO_CELL.ENTRY, 0, text)
			}
		}

		return client.endWrite(ctx)
	}
}

// ThisComponent.Text: the main story's text.
class UnoText extends UnoObject {
	protected service(): string {
		return "Text"
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "string":
				noArgs(args)

				return this.host.storyText(ctx)
			case "getstring":
				methodArgs(args, names, 0)

				return this.host.storyText(ctx)
			case "setstring":
				return this.host.setStoryText(ctx, textArg(ctx, methodArgs(args, names, 1)[0]!))
			default:
				return raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		if (name !== "string") {
			return raise(438)
		}

		noArgs(args)

		return this.host.setStoryText(ctx, textArg(ctx, value))
	}
}

// ---------------------------------------------------------------------------------------------------------------
// The model

export interface MacroUnoModel {
	// The UNO group of a StarBasic project's natives (MacroDialectNatives.uno): ThisComponent, and the dialog and colour
	// functions a StarBasic module calls.
	readonly natives: ReadonlyMap<string, MacroNative>
	// Before each run, after the client's beginRun: the run's host.
	beginRun(init: MacroRunInit): void
}

const RGB_PARAMS: readonly string[] = ["red", "green", "blue"]

export function createMacroUnoModel(client: MacroBridgeClient): MacroUnoModel {
	const host = new UnoHost(client)
	const natives = createMacroCommonNatives(client)
	const vbaRgb = natives.get("rgb")

	// LibreOffice's RGB: red in the high byte, each part's low byte. A module with Option VBASupport 1 has VBA's.
	natives.set("rgb", {
		call: (ctx, args, names) => {
			const module = ctx.module

			if (vbaRgb !== undefined && module !== undefined && macroDialectOf("basic", module).id === "vba") {
				return vbaRgb.call(ctx, args, names)
			}

			const bound = bindArgs(args, names, RGB_PARAMS)
			const part = (index: number): number => longArg(ctx, required(bound, index)) & 0xff

			return numberValue(part(0) * 65_536 + part(1) * 256 + part(2), "long")
		}
	})

	natives.set("thiscomponent", {
		call: (_ctx, args) => {
			if (args.length > 0) {
				return raise(438)
			}

			return host.document
		}
	})

	return {
		natives,
		beginRun: init => {
			host.beginRun(init)
		}
	}
}
