import { languageTag, pictureDate } from "../forms/dates"
import { numericDatePicture, shortTimePicture } from "./datePictures"
import { DEFAULT_SYMBOLS, type FormulaSymbols } from "./formula"

// Field codes (ECMA-376 Part 1 §17.16.1): the instruction parsed into its type, arguments and switches, the
// general formatting switches \* that change case (§17.16.4.3), numeric pictures \# (§17.16.4.2) and DATE/TIME results
// under a \@ date-time picture (§17.16.4.1). Shared by field updates (evaluate.ts) and layout (layout/fields.ts), which
// draws DATE and TIME from the clock as Word does on open.

// ---- field codes ------------------------------------------------------------------------------------------

export interface FieldSwitch {
	// The switch character: "*", "#", "@", "!" or a letter as written.
	readonly name: string
	readonly arg: string | undefined
}

export interface FieldCode {
	// Upper case ("PAGEREF"); "" when the instruction is empty.
	readonly type: string
	readonly args: readonly string[]
	readonly switches: readonly FieldSwitch[]
}

// Field-specific switches that take an argument, per field type (the general ones always do).
const ARGUMENT_SWITCHES: Readonly<Record<string, string>> = {
	TOC: "abcdflnopst",
	SEQ: "rs",
	REF: "d",
	HYPERLINK: "lmot",
	STYLEREF: "",
	PAGEREF: "",
	NOTEREF: "",
	DATE: "",
	TIME: "",
	XE: "frty",
	INDEX: "bcdefghklpsz",
	CITATION: "flmpsv",
	BIBLIOGRAPHY: "flm",
	MERGEFIELD: "bf"
}

// A word of a field code: quoted text (its quotes taken off), a switch (its character) or a word as written.
export interface FieldToken {
	readonly value: string
	readonly quoted: boolean
	readonly switch: boolean
}

type Token = FieldToken

// The words of `instruction` in order (IF and COMPARE read whether an operand was quoted).
export function fieldTokens(instruction: string): FieldToken[] {
	return tokenize(instruction)
}

function tokenize(instruction: string): Token[] {
	const out: Token[] = []
	const length = instruction.length
	let at = 0

	while (at < length) {
		const char = instruction[at] ?? ""

		if (/\s/.test(char)) {
			at++

			continue
		}

		if (char === '"') {
			let value = ""

			at++

			while (at < length && instruction[at] !== '"') {
				const next = instruction[at + 1]

				// Inside quotes a backslash escapes a quote or a backslash (§17.16.1).
				if (instruction[at] === "\\" && (next === '"' || next === "\\")) {
					value += next
					at += 2
				} else {
					value += instruction[at] ?? ""
					at++
				}
			}

			at++
			out.push({ value, quoted: true, switch: false })

			continue
		}

		if (char === "\\" && at + 1 < length) {
			out.push({ value: instruction[at + 1] ?? "", quoted: false, switch: true })
			at += 2

			continue
		}

		// A word ends at a switch written without a space ("REF Fig1\h"); a doubled backslash in it is an escaped one
		// and stays as written. The first word, the type, ends at any backslash and at a quote (fieldCodeType).
		const first = out.length === 0
		let end = at + 1

		while (end < length && !/\s/.test(instruction[end] ?? "")) {
			if (first && instruction[end] === '"') break

			if (instruction[end] === "\\") {
				if (first || instruction[end + 1] !== "\\") break

				end++
			}

			end++
		}

		out.push({ value: instruction.slice(at, end), quoted: false, switch: false })
		at = end
	}

	return out
}

const CODES = new Map<string, FieldCode>()

export function parseFieldCode(instruction: string): FieldCode {
	const cached = CODES.get(instruction)

	if (cached !== undefined) return cached

	const tokens = tokenize(instruction)
	const first = tokens[0]
	const type = first === undefined || first.switch ? "" : first.value.toUpperCase()
	const own = ARGUMENT_SWITCHES[type] ?? ""
	const args: string[] = []
	const switches: FieldSwitch[] = []

	for (let index = type === "" ? 0 : 1; index < tokens.length; index++) {
		const token = tokens[index] as Token

		if (!token.switch) {
			args.push(token.value)

			continue
		}

		const name = token.value
		const next = tokens[index + 1]
		const takes = name === "*" || name === "#" || name === "@" || own.includes(name.toLowerCase())

		if (takes && next !== undefined && !next.switch) {
			switches.push({ name, arg: next.value })
			index++
		} else {
			switches.push({ name, arg: undefined })
		}
	}

	const code: FieldCode = Object.freeze({ type, args: Object.freeze(args), switches: Object.freeze(switches) })

	if (CODES.size > 4096) CODES.clear()

	CODES.set(instruction, code)

	return code
}

// A switch by its character (letters match in either case).
export function switchOf(code: FieldCode, name: string): FieldSwitch | undefined {
	const lower = name.toLowerCase()

	return code.switches.find(item => item.name.toLowerCase() === lower)
}

export function hasSwitch(code: FieldCode, name: string): boolean {
	return switchOf(code, name) !== undefined
}

// The \* arguments, in order.
export function generalSwitches(code: FieldCode): string[] {
	return code.switches.filter(item => item.name === "*" && item.arg !== undefined).map(item => item.arg as string)
}

// Whether a \* MERGEFORMAT switch asks for the previous result's formatting (§17.16.4.3).
export function mergeFormat(code: FieldCode): boolean {
	return generalSwitches(code).some(name => name.toUpperCase() === "MERGEFORMAT")
}

// ---- formatting -------------------------------------------------------------------------------------------

// \* Upper, Lower, FirstCap and Caps (§17.16.4.3), applied to a result in the order written.
export function caseFormat(text: string, code: FieldCode): string {
	let out = text

	for (const name of generalSwitches(code)) {
		switch (name.toLowerCase()) {
			case "upper":
				out = out.toUpperCase()

				break
			case "lower":
				out = out.toLowerCase()

				break
			case "firstcap":
				out = out.replace(/\p{L}/u, letter => letter.toUpperCase())

				break
			case "caps":
				out = out.replace(/(^|[^\p{L}\p{N}'’])(\p{L})/gu, (_match, before: string, letter: string) => before + letter.toUpperCase())

				break
		}
	}

	return out
}

// The most decimal places Number.prototype.toFixed accepts.
const MAX_FIXED_DIGITS = 100

// What a \# picture section's "." and "," stand for: its decimal separator and the one grouping digits.
interface PictureSeparators {
	readonly decimal: string
	readonly group: string
}

const POINT_SEPARATORS: PictureSeparators = { decimal: ".", group: "," }
const COMMA_SEPARATORS: PictureSeparators = { decimal: ",", group: "." }

// The separators numbers are written with where the decimal symbol is `decimal`.
export function separatorsOf(decimal: string): PictureSeparators {
	return decimal === "," ? COMMA_SEPARATORS : POINT_SEPARATORS
}

// A picture section with the text that is no placeholder masked: quoted text, and the separators before its first
// digit place (but for one right before it) and after its last.
function maskedSection(section: string): string {
	const text = section.replace(/'[^']*'?/g, quote => "'".repeat(quote.length))
	const start = text.search(/[.,]?[0#x]/)
	const end = Math.max(text.lastIndexOf("0"), text.lastIndexOf("#"), text.lastIndexOf("x")) + 1

	if (start < 0) return text.replace(/[.,]/g, "'")

	return text.slice(0, start).replace(/[.,]/g, "'") + text.slice(start, end) + text.slice(end).replace(/[.,]/g, "'")
}

// How `section` (masked) is read where numbers are written with `separators`. In a decimal comma
// document a picture may still be one written with a decimal point: of both separators the last is the decimal
// one; a lone "." groups when three places follow it; a lone "," is the decimal one unless it groups ("#,##0", or
// the short ",##0" and ",0" before any place).
function sectionSeparators(section: string, separators: PictureSeparators): PictureSeparators {
	if (separators.decimal !== ",") return separators

	const comma = section.lastIndexOf(",")
	const point = section.lastIndexOf(".")

	if (comma >= 0 && point >= 0) return comma > point ? COMMA_SEPARATORS : POINT_SEPARATORS
	if (point >= 0) return (section.slice(point).match(/[0#x]/g)?.length ?? 0) === 3 ? COMMA_SEPARATORS : POINT_SEPARATORS

	return comma !== section.indexOf(",") || /(?:#|^[^0#x]*),##0(?![0#x])|^[^0#x]*,0(?![0#x])/.test(section)
		? POINT_SEPARATORS
		: COMMA_SEPARATORS
}

// A number under a \# numeric picture (§17.16.4.2, as Microsoft's "Format field results" describes it): 0 a
// digit (zero when none), # a digit (a space when none), x a digit that drops the digits to its left (rounding
// to its right), "." the decimal point, "," digit grouping (the other way round where `symbols` has a decimal
// comma), "-" a minus for a negative number (else a space), "+" a plus or minus (a space for zero), text in single
// quotes and any other character as written; up to three sections (positive;negative;zero).
export function numericPicture(value: number, picture: string, symbols: Pick<FormulaSymbols, "decimal"> = DEFAULT_SYMBOLS): string {
	const sections = splitUnquoted(picture, ";")
	const section =
		value < 0 && sections.length > 1
			? (sections[1] ?? "")
			: value === 0 && sections.length > 2
				? (sections[2] ?? "")
				: (sections[0] ?? "")
	const negativeSection = value < 0 && sections.length > 1
	const magnitude = Math.abs(value)
	const masked = maskedSection(section)
	const written = separatorsOf(symbols.decimal)
	const read = sectionSeparators(masked, written)
	const point = masked.indexOf(read.decimal)

	let places = 0
	let zeros = 0
	let decimals = 0
	let optional = 0
	let truncate = -1
	let grouping = false

	for (let at = 0; at < masked.length; at++) {
		const char = masked[at] ?? ""
		const place = "0#x".includes(char)

		if (point >= 0 && at > point) {
			if (place) decimals++
			if (char === "#") optional++

			continue
		}

		if (place) places++
		if (char === "0") zeros++
		if (char === "x") truncate = places
		if (char === read.group) grouping = true
	}

	const fixed = magnitude.toFixed(Math.min(decimals, MAX_FIXED_DIGITS))
	// toFixed gives numbers from 1e21 an exponent, which no places can hold: the first one writes it whole.
	const exponent = fixed.includes("e") ? fixed.replace(".", written.decimal) : undefined
	const [whole = "0", rounded = ""] = exponent === undefined ? fixed.split(".") : []
	// Places past what toFixed gives are zeros at any double's precision.
	const fraction = decimals > MAX_FIXED_DIGITS && rounded !== "" ? rounded.padEnd(decimals, "0") : rounded
	let digits = whole.replace(/^0+(?=\d)/, "")

	if (digits === "0" && zeros === 0 && decimals > 0) digits = ""

	digits = digits.padStart(zeros, "0")

	// An x keeps itself and the places after it.
	if (truncate > 0) digits = digits.slice(Math.max(0, digits.length - (places - truncate + 1)))

	// Places no digit fills show as spaces.
	const integer = digits.padStart(places, " ")
	let fractionDigits = fraction

	// Optional trailing fraction digits (#) are dropped when zero.
	for (let k = 0; k < optional && fractionDigits.endsWith("0"); k++) fractionDigits = fractionDigits.slice(0, -1)

	let out = ""
	let integerAt = 0
	let fractionAt = 0
	let signDone = false

	for (let at = 0; at < section.length; at++) {
		const char = section[at] ?? ""

		if (char === "'") {
			const close = section.indexOf("'", at + 1)

			out += section.slice(at + 1, close < 0 ? section.length : close)
			at = close < 0 ? section.length : close

			continue
		}

		if ("0#x".includes(char)) {
			if (point >= 0 && at > point) {
				out += fractionDigits[fractionAt++] ?? ""

				continue
			}

			if (exponent !== undefined) {
				if (integerAt++ === 0) out += exponent

				continue
			}

			// The first place also takes the digits there are no places for.
			const end = integerAt === 0 ? integer.length - places + 1 : integerAt + 1

			for (; integerAt < end; integerAt++) {
				const digit = integer[integerAt] ?? ""
				const after = integer.length - 1 - integerAt

				out += grouping && digit !== " " && after > 0 && after % 3 === 0 ? digit + written.group : digit
			}

			continue
		}

		if (masked[at] === read.group && (point < 0 || at < point)) continue

		if (at === point) {
			// A picture without integer places (".00") still shows the integer digits.
			if (places === 0) out += exponent ?? digits
			if (fractionDigits !== "") out += written.decimal

			continue
		}

		if (char === "-" || char === "+") {
			// A sign written in the negative section is the minus the section asks for, so it shows as written.
			if (!signDone) out += value < 0 ? "-" : char === "+" && value > 0 ? "+" : " "

			signDone = true

			continue
		}

		out += char
	}

	if (value < 0 && !signDone && !negativeSection) out = `-${out}`

	return out
}

function splitUnquoted(text: string, separator: string): string[] {
	const out: string[] = []
	let quoted = false
	let current = ""

	for (const char of text) {
		if (char === "'") quoted = !quoted

		if (char === separator && !quoted) {
			out.push(current)
			current = ""
		} else {
			current += char
		}
	}

	out.push(current)

	return out
}

// Word's defaults when no \@ is given in a field without a language: the en-US short date and time.
export const DEFAULT_DATE_PICTURE = "M/d/yyyy"
export const DEFAULT_TIME_PICTURE = "h:mm am/pm"

// The default DATE and TIME pictures of a field's language, by its w:lang: Intl reads each once (layout asks per
// field per layout).
const languagePictures = new Map<string, { readonly date: string; readonly time: string }>()

// The picture a DATE or TIME field without \@ shows in: its language's numeric short date or short time (Word takes
// them from the user's regional settings; the field's language keeps the result the same on every machine), the
// en-US defaults without a language.
function defaultPicture(type: string, language: string | undefined): string {
	const time = type === "TIME"

	if (language === undefined) return time ? DEFAULT_TIME_PICTURE : DEFAULT_DATE_PICTURE

	let pictures = languagePictures.get(language)

	if (pictures === undefined) {
		pictures = { date: numericDatePicture(language), time: shortTimePicture(language) }
		languagePictures.set(language, pictures)
	}

	return time ? pictures.time : pictures.date
}

// A date under a \@ date-time picture (§17.16.4.1), read as a date control's picture is (forms/dates.ts
// pictureDate): `date`'s local day and time, month and day names in `language` (the field's w:lang), in `calendar`
// (\h hijri, \s saka; Gregorian without), AM/PM as the user's regional settings have it. Era items (g, e, aaa) are
// the Japanese imperial calendar's in a Japanese field (`eastAsia`, its w:lang/@w:eastAsia, else `language`, is
// ja); in any other, they and B are literal characters.
export function datePicture(date: Date, picture: string, language?: string, calendar?: string, eastAsia?: string): string {
	const japanese = /^ja(?:-|$)/i.test(languageTag(eastAsia ?? language ?? "") ?? "")

	return pictureDate(
		new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())),
		{ hours: date.getHours(), minutes: date.getMinutes(), seconds: date.getSeconds() },
		picture,
		language ?? null,
		calendar ?? null,
		japanese ? "japanese" : "literal"
	)
}

// The calendar a DATE or TIME field shows its date in: \h Hijri, \s Saka (§17.16.4.1), else Gregorian.
function fieldCalendar(code: FieldCode): string | undefined {
	return hasSwitch(code, "h") ? "hijri" : hasSwitch(code, "s") ? "saka" : undefined
}

// A DATE or TIME field's result at `now` (§17.16.5.16, §17.16.5.69): its \@ picture (else its language's default), \h or
// \s calendar and \* case switches, in the field's language (`language`, `eastAsia`: its w:lang).
export function dateTimeResult(code: FieldCode, now: Date, language: string | undefined, eastAsia: string | undefined): string {
	const picture = switchOf(code, "@")?.arg ?? defaultPicture(code.type, language)

	return caseFormat(datePicture(now, picture, language, fieldCalendar(code), eastAsia), code)
}
