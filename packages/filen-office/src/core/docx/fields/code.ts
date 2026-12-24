import { languageTag, pictureDate } from "../forms/dates"
import { numericDatePicture, shortTimePicture } from "./datePictures"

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

		let end = at

		while (end < length && !/\s/.test(instruction[end] ?? "")) end++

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

// Digits with a comma before every group of three from the right.
function groupThousands(digits: string): string {
	let out = digits.slice(0, digits.length % 3 || 3)

	for (let at = out.length; at < digits.length; at += 3) out += `,${digits.slice(at, at + 3)}`

	return out
}

// A number under a \# numeric picture (§17.16.4.2, as Microsoft's "Format field results" describes it): 0 a
// digit (zero when none), # a digit (a space when none), x a digit that drops the digits to its left (rounding
// to its right), "." the decimal point, "," digit grouping, "-" a minus for a negative number (else a space),
// "+" a plus or minus (a space for zero), text in single quotes and any other character as written; up to three
// sections (positive;negative;zero).
export function numericPicture(value: number, picture: string): string {
	const sections = splitUnquoted(picture, ";")
	const section =
		value < 0 && sections.length > 1
			? (sections[1] ?? "")
			: value === 0 && sections.length > 2
				? (sections[2] ?? "")
				: (sections[0] ?? "")
	const negativeSection = value < 0 && sections.length > 1
	const magnitude = Math.abs(value)
	// The section's characters outside quotes (quoted text is no placeholder), and its decimal point there.
	const quoted: boolean[] = []

	for (let at = 0, inside = false; at < section.length; at++) {
		if (section[at] === "'") inside = !inside

		quoted.push(inside || section[at] === "'")
	}

	const isCode = (at: number, chars: string): boolean => quoted[at] !== true && chars.includes(section[at] ?? "")
	let point = -1

	for (let at = 0; at < section.length && point < 0; at++) if (isCode(at, ".")) point = at

	let places = 0
	let zeros = 0
	let decimals = 0
	let optional = 0
	let truncate = -1
	let grouping = false

	for (let at = 0; at < section.length; at++) {
		if (point >= 0 && at > point) {
			if (isCode(at, "0#x")) decimals++
			if (isCode(at, "#")) optional++

			continue
		}

		if (isCode(at, "0#x")) places++
		if (isCode(at, "0")) zeros++
		if (isCode(at, "x")) truncate = places
		if (isCode(at, ",")) grouping = true
	}

	const [whole = "0", fixed = ""] = magnitude.toFixed(Math.min(decimals, MAX_FIXED_DIGITS)).split(".")
	// Places past what toFixed gives are zeros at any double's precision.
	const fraction = decimals > MAX_FIXED_DIGITS && fixed !== "" ? fixed.padEnd(decimals, "0") : fixed
	let digits = whole.replace(/^0+(?=\d)/, "")

	if (digits === "0" && zeros === 0 && decimals > 0) digits = ""

	digits = digits.padStart(zeros, "0")

	// An x keeps itself and the places after it.
	if (truncate > 0) digits = digits.slice(Math.max(0, digits.length - (places - truncate + 1)))
	if (grouping) digits = digits.replace(/\d+/g, groupThousands)

	// Places no digit fills show as spaces.
	const integer = " ".repeat(Math.max(0, places - digits.replace(/,/g, "").length)) + digits
	let fractionDigits = fraction

	// Optional trailing fraction digits (#) are dropped when zero.
	for (let k = 0; k < optional && fractionDigits.endsWith("0"); k++) fractionDigits = fractionDigits.slice(0, -1)

	let out = ""
	let integerDone = false
	let fractionDone = false
	let signDone = false

	for (let at = 0; at < section.length; at++) {
		const char = section[at] ?? ""

		if (char === "'") {
			const close = section.indexOf("'", at + 1)

			out += section.slice(at + 1, close < 0 ? section.length : close)
			at = close < 0 ? section.length : close

			continue
		}

		if ("0#x,".includes(char) && (point < 0 || at < point)) {
			if (!integerDone) {
				out += integer
				integerDone = true
			}

			continue
		}

		if (at === point) {
			if (fractionDigits !== "") out += "."

			continue
		}

		if ("0#x".includes(char)) {
			if (!fractionDone) {
				out += fractionDigits
				fractionDone = true
			}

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
