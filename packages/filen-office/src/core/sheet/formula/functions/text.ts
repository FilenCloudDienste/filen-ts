import { CellError, EmptyValue, FunctionArgumentType, SimpleRangeValue, type ImplementedFunctions } from "hyperformula"
import { foldText } from "../../find/match"
import { formatValue, type NumFmtLocale, type NumFmtOptions } from "../../numfmt"
import {
	dateBaseOf,
	engineLocale,
	MAX_TEXT,
	naError,
	rawNumber,
	SheetFunctionPlugin,
	shownLocaleOf,
	textOf,
	valueError,
	type PluginCall,
	type PluginScalar,
	type PluginState,
	type PluginValue
} from "./plugin"
import { sizeError } from "./shape"
import { flatten, rowsOf } from "./values"

// Text functions as Excel calculates them.

// Delimiters given as text or an array of texts; a number in the locale's General text (`decimal`).
function delimitersOf(value: PluginValue, decimal: string): string[] | CellError {
	const out: string[] = []

	for (const item of flatten(rowsOf(value))) {
		const text = textOf(item, decimal)

		if (text instanceof CellError) return text

		out.push(text)
	}

	return out
}

interface Occurrence {
	readonly start: number
	readonly end: number
}

// Where delimiters occur in text, without overlapping, from the start or (fromEnd) from the end; at each place the
// longest delimiter that matches. Caseless folds unit by unit (foldText), so the offsets are offsets in the text.
function occurrences(text: string, delimiters: readonly string[], caseless: boolean, fromEnd: boolean): Occurrence[] {
	const subject = caseless ? foldText(text) : text
	const needles = delimiters.map(delimiter => (caseless ? foldText(delimiter) : delimiter)).sort((a, z) => z.length - a.length)
	const found: Occurrence[] = []

	if (needles.some(needle => needle === "")) return found

	if (!fromEnd) {
		for (let index = 0; index < subject.length;) {
			const needle = needles.find(candidate => subject.startsWith(candidate, index))

			if (needle === undefined) {
				index++
				continue
			}

			found.push({ start: index, end: index + needle.length })
			index += needle.length
		}

		return found
	}

	for (let end = subject.length; end > 0;) {
		const needle = needles.find(candidate => end - candidate.length >= 0 && subject.startsWith(candidate, end - candidate.length))

		if (needle === undefined) {
			end--
			continue
		}

		found.push({ start: end - needle.length, end })
		end -= needle.length
	}

	return found
}

// The text (and each option) lifts over a range, one result a cell; the engine never lifts an ANY argument, so an array
// of delimiters stays one set.
const PIECES = {
	parameters: [
		{ argumentType: FunctionArgumentType.STRING },
		{ argumentType: FunctionArgumentType.ANY },
		{ argumentType: FunctionArgumentType.INTEGER, defaultValue: 1, emptyAsDefault: true },
		{ argumentType: FunctionArgumentType.INTEGER, defaultValue: 0, emptyAsDefault: true },
		{ argumentType: FunctionArgumentType.INTEGER, defaultValue: 0, emptyAsDefault: true },
		{ argumentType: FunctionArgumentType.SCALAR, optionalArg: true, emptyAsDefault: true }
	]
}

// One added to a string of decimal digits.
function increment(digits: string): string {
	let at = digits.length - 1

	while (at >= 0 && digits[at] === "9") at--

	return at < 0
		? `1${"0".repeat(digits.length)}`
		: `${digits.slice(0, at)}${String(Number(digits[at]) + 1)}${"0".repeat(digits.length - at - 1)}`
}

// The decimal digits of |value|, at Excel's 15 significant digits, rounded half up to `places` decimals (left of
// the point when negative): the whole part and `max(0, places)` fraction digits. Built from the digits, as toFixed
// takes at most 100 decimals, writes 1e21 and up in exponent form and rounds the binary value (2.675 to 2.67).
function decimalDigits(value: number, places: number): { readonly whole: string; readonly fraction: string } {
	const decimals = Math.max(0, places)

	if (value === 0) return { whole: "0", fraction: "0".repeat(decimals) }

	const [mantissa = "0", exponent = "0"] = Math.abs(value).toExponential(14).split("e")
	const digits = mantissa.replace(".", "")
	let point = Number(exponent) + 1
	const keep = point + places
	let kept: string

	if (keep < 0) return { whole: "0", fraction: "0".repeat(decimals) }

	if (keep >= digits.length) kept = digits + "0".repeat(keep - digits.length)
	else {
		kept = digits.slice(0, keep)

		if ((digits[keep] ?? "0") >= "5") {
			const next = increment(kept)

			if (next.length > kept.length) point++

			kept = next
		}
	}

	if (kept === "" || /^0*$/.test(kept)) return { whole: "0", fraction: "0".repeat(decimals) }
	if (point <= 0) return { whole: "0", fraction: "0".repeat(-point) + kept }
	if (kept.length <= point) return { whole: kept + "0".repeat(point - kept.length), fraction: "" }

	return { whole: kept.slice(0, point), fraction: kept.slice(point) }
}

// A number rounded to `decimals` (left of the point when negative), with its digits grouped by thousands or not, in
// the locale's separators. support.microsoft.com "FIXED function": decimals as large as 127, numbers of at most 15
// significant digits.
function fixedText(value: number, decimals: number, grouped: boolean, locale: NumFmtLocale, prefix = ""): string | CellError {
	const places = Math.trunc(decimals)

	if (places > 127) return valueError()

	const { whole, fraction } = decimalDigits(value, places)
	const integer = grouped ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, locale.group) : whole
	const text = fraction === "" ? integer : `${integer}${locale.decimal}${fraction}`
	const zero = whole === "0" && !/[1-9]/.test(fraction)

	return value < 0 && !zero ? (prefix === "" ? `-${text}` : `(${prefix}${text})`) : `${prefix}${text}`
}

type ShownOptions = NumFmtOptions & { readonly locale: NumFmtLocale }

export class TextFunctions extends SheetFunctionPlugin {
	static override implementedFunctions: ImplementedFunctions = {
		TEXT: {
			method: "text",
			parameters: [{ argumentType: FunctionArgumentType.SCALAR }, { argumentType: FunctionArgumentType.STRING }]
		},
		CONCAT: {
			method: "concat",
			parameters: [{ argumentType: FunctionArgumentType.ANY }],
			repeatLastArgs: 1,
			enableArrayArithmeticForArguments: true,
			vectorizationForbidden: true
		},
		TEXTBEFORE: { method: "textbefore", ...PIECES },
		TEXTAFTER: { method: "textafter", ...PIECES },
		TEXTSPLIT: {
			method: "textsplit",
			parameters: [
				{ argumentType: FunctionArgumentType.STRING },
				{ argumentType: FunctionArgumentType.ANY, optionalArg: true, emptyAsDefault: true },
				{ argumentType: FunctionArgumentType.ANY, optionalArg: true, emptyAsDefault: true },
				{ argumentType: FunctionArgumentType.BOOLEAN, defaultValue: false, emptyAsDefault: true },
				{ argumentType: FunctionArgumentType.INTEGER, defaultValue: 0, emptyAsDefault: true },
				{ argumentType: FunctionArgumentType.SCALAR, optionalArg: true, emptyAsDefault: true }
			],
			vectorizationForbidden: true
		},
		NUMBERVALUE: {
			method: "numbervalue",
			parameters: [
				{ argumentType: FunctionArgumentType.STRING },
				{ argumentType: FunctionArgumentType.STRING, optionalArg: true },
				{ argumentType: FunctionArgumentType.STRING, optionalArg: true }
			]
		},
		DOLLAR: {
			method: "dollar",
			parameters: [{ argumentType: FunctionArgumentType.NUMBER }, { argumentType: FunctionArgumentType.NUMBER, defaultValue: 2 }]
		},
		FIXED: {
			method: "fixed",
			parameters: [
				{ argumentType: FunctionArgumentType.NUMBER },
				{ argumentType: FunctionArgumentType.NUMBER, defaultValue: 2 },
				{ argumentType: FunctionArgumentType.BOOLEAN, defaultValue: false }
			]
		}
	}

	// The engine's config is its own for its life: built once, on first use.
	private options: ShownOptions | undefined

	// The session's locale as the cells show it (shownLocaleOf), and the workbook's date base.
	private get formatOptions(): ShownOptions {
		if (this.options === undefined) {
			const base = dateBaseOf(this.config)

			this.options = { locale: shownLocaleOf(engineLocale(this.config)), ...(base !== false && { date1904: base }) }
		}

		return this.options
	}

	// TEXT(value, format_text): the value as the number format shows it (support.microsoft.com "TEXT function"),
	// through the same format engine the cells use, in the session's locale as the cells show it, so the locale's
	// text reading reads it back (format codes stay en-US's syntax, as files store them): a number, or text that
	// reads as one, through its number section; other text through the text section. No fill: a "*" repeat shows nothing. A date the format
	// cannot show is #VALUE!.
	text(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(ast.args, state, this.metadata("TEXT"), (value: PluginScalar, code: string) => {
			if (value instanceof CellError) return value
			if (code === "") return ""
			if (typeof value === "boolean") return value ? "TRUE" : "FALSE"

			let number = value === EmptyValue ? 0 : rawNumber(value)

			if (number === undefined && typeof value === "string") {
				const read = this.arithmeticHelper.coerceToMaybeNumber(value)

				number = read === undefined ? undefined : rawNumber(read)
			}

			const shown = formatValue(number ?? (typeof value === "string" ? value : ""), code, this.formatOptions)

			return shown.text === "" && shown.repeat?.char === "#" ? valueError() : shown.text
		})
	}

	// CONCAT(text1, ...): the texts one after the other, a range's or array's cells row by row.
	concat(ast: PluginCall, state: PluginState): unknown {
		if (ast.args.length === 0) return naError()

		const decimal = engineLocale(this.config).decimal
		let out = ""

		for (const arg of ast.args) {
			for (const value of flatten(rowsOf(this.evaluateAst(arg, state)))) {
				const text = textOf(value, decimal)

				if (text instanceof CellError) return text

				out += text

				if (out.length > MAX_TEXT) return valueError()
			}
		}

		return out
	}

	// TEXTBEFORE and TEXTAFTER(text, delimiter, [instance_num], [match_mode], [match_end], [if_not_found])
	// (support.microsoft.com): the text before or after the instance_num-th delimiter (from the end when negative),
	// any of several delimiters, without regard to case for match_mode 1; match_end 1 counts the end (from the start)
	// or the start (from the end) as one more delimiter. #N/A (or if_not_found) when there is no such delimiter.
	private piece(ast: PluginCall, state: PluginState, before: boolean): unknown {
		return this.runFunction(
			ast.args,
			state,
			this.metadata(before ? "TEXTBEFORE" : "TEXTAFTER"),
			(
				text: string,
				delimiter: PluginValue,
				instance: number,
				matchMode: number,
				matchEnd: number,
				notFound: PluginScalar | undefined
			) => {
				const delimiters = delimitersOf(delimiter, engineLocale(this.config).decimal)

				if (delimiters instanceof CellError) return delimiters
				if (
					instance === 0 ||
					Math.abs(instance) > text.length + 1 ||
					(matchMode !== 0 && matchMode !== 1) ||
					(matchEnd !== 0 && matchEnd !== 1)
				)
					return valueError()

				const fromEnd = instance < 0
				const wanted = Math.abs(instance)
				let found: Occurrence | undefined

				if (delimiters.some(item => item === "")) found = fromEnd ? { start: text.length, end: text.length } : { start: 0, end: 0 }
				else {
					const all = occurrences(text, delimiters, matchMode === 1, fromEnd)

					if (matchEnd === 1) all.push(fromEnd ? { start: 0, end: 0 } : { start: text.length, end: text.length })

					found = all[wanted - 1]
				}

				if (found === undefined) return notFound ?? naError()

				return before ? text.slice(0, found.start) : text.slice(found.end)
			}
		)
	}

	textbefore(ast: PluginCall, state: PluginState): unknown {
		return this.piece(ast, state, true)
	}

	textafter(ast: PluginCall, state: PluginState): unknown {
		return this.piece(ast, state, false)
	}

	// TEXTSPLIT(text, col_delimiter, [row_delimiter], [ignore_empty], [match_mode], [pad_with]): the pieces as an
	// array, rows split by row_delimiter and each row by col_delimiter; short rows padded with pad_with (#N/A).
	textsplit(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(
			ast.args,
			state,
			this.metadata("TEXTSPLIT"),
			(
				text: string,
				columns: PluginValue | undefined,
				rows: PluginValue | undefined,
				ignoreEmpty: boolean,
				matchMode: number,
				pad: PluginScalar | undefined
			) => {
				const decimal = engineLocale(this.config).decimal
				const columnDelimiters = columns === undefined || columns === EmptyValue ? [] : delimitersOf(columns, decimal)
				const rowDelimiters = rows === undefined || rows === EmptyValue ? [] : delimitersOf(rows, decimal)

				if (columnDelimiters instanceof CellError) return columnDelimiters
				if (rowDelimiters instanceof CellError) return rowDelimiters
				if (matchMode !== 0 && matchMode !== 1) return valueError()
				if (columnDelimiters.every(item => item === "") && rowDelimiters.every(item => item === "")) return valueError()

				const split = (subject: string, delimiters: readonly string[]): string[] => {
					const live = delimiters.filter(item => item !== "")

					if (live.length === 0) return [subject]

					const pieces: string[] = []
					let start = 0

					for (const occurrence of occurrences(subject, live, matchMode === 1, false)) {
						pieces.push(subject.slice(start, occurrence.start))
						start = occurrence.end
					}

					pieces.push(subject.slice(start))

					return ignoreEmpty ? pieces.filter(piece => piece !== "") : pieces
				}
				const lines = split(text, rowDelimiters).map(line => split(line, columnDelimiters))
				let width = 1

				for (const line of lines) if (line.length > width) width = line.length

				// Bounded before padding: a 32,767-character text splits into up to 16,384 by 16,384 pieces.
				const tooLarge = sizeError(lines.length, width)

				if (tooLarge !== null) return tooLarge

				const filler: PluginScalar = pad ?? naError()
				const data: PluginScalar[][] = (lines.length === 0 ? [[""]] : lines).map(line => {
					const row: PluginScalar[] = [...line]

					while (row.length < width) row.push(filler)

					return row
				})

				return SimpleRangeValue.onlyValues(data)
			}
		)
	}

	// NUMBERVALUE(text, [decimal_separator], [group_separator]): text read as a number with the given separators (the
	// first character of each), the session locale's where left out: spaces left out, group separators before the
	// decimal one ignored, each "%" at the end a hundredth. "" is 0; anything else is #VALUE!. A decimal separator given
	// that is the locale's group separator leaves none. Without a group separator given, a "." that is neither is #VALUE!
	// ("1.234" beside "," could be either), but the decimal one where the locale's is U+066B.
	numbervalue(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(ast.args, state, this.metadata("NUMBERVALUE"), (text: string, decimalArg?: string, groupArg?: string) => {
			const locale = engineLocale(this.config)
			const decimal = (decimalArg ?? locale.decimal).charAt(0)
			let group = (groupArg ?? locale.group).charAt(0)

			if (decimalArg === "" || groupArg === "" || decimal === groupArg?.charAt(0)) return valueError()

			const strayPoint = groupArg === undefined && decimal !== "." && group !== "." && text.includes(".")

			if (strayPoint && (decimalArg !== undefined || decimal !== "\u066b")) return valueError()

			if (decimal === group) group = ""

			let body = text.replace(/\s+/g, "")
			let percent = 0

			while (body.endsWith("%")) {
				body = body.slice(0, -1)
				percent++
			}

			if (body === "") return percent > 0 ? valueError() : 0

			const point = body.indexOf(decimal)

			if (point >= 0 && body.indexOf(decimal, point + 1) >= 0) return valueError()
			if (point >= 0 && group !== "" && body.indexOf(group, point) >= 0) return valueError()

			const plain = (point < 0 ? body : body.slice(0, point)).split(group).join("") + (point < 0 ? "" : `.${body.slice(point + 1)}`)

			if (!/^[-+]?(\d+(?:\.\d*)?|\.\d+)(e[-+]?\d+)?$/i.test(plain)) return valueError()

			return Number(plain) / 100 ** percent
		})
	}

	// The session's own currency symbol (its first), else "$": what DOLLAR writes, so the locale's text reading reads it.
	private symbol: string | undefined

	// DOLLAR(number, [decimals]): the number as currency text, $#,##0.00_);($#,##0.00) rounded to decimals
	// (support.microsoft.com "DOLLAR function"), in the locale's separators and with its currency symbol, as Excel
	// writes it under the regional settings. Without a symbol for the locale, "$", which only a "." locale reads back.
	dollar(ast: PluginCall, state: PluginState): unknown {
		if (this.symbol === undefined) {
			this.symbol = engineLocale(this.config).currencies?.find(symbol => symbol !== "") ?? "$"
		}

		const symbol = this.symbol

		return this.runFunction(ast.args, state, this.metadata("DOLLAR"), (number: number, decimals: number) =>
			fixedText(number, decimals, true, this.formatOptions.locale, symbol)
		)
	}

	// FIXED(number, [decimals], [no_commas]): the number rounded to decimals as text, grouped unless no_commas, in the
	// locale's separators.
	fixed(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(ast.args, state, this.metadata("FIXED"), (number: number, decimals: number, noCommas: boolean) =>
			fixedText(number, decimals, !noCommas, this.formatOptions.locale)
		)
	}
}
