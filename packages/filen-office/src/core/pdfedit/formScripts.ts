// The standard AF form helpers (AFSimple_Calculate, AFNumber_*, AFPercent_*, AFDate_*, AFSpecial_*,
// AFRange_Validate) read as data, never run: a field's JavaScript action is recognised only when it is exactly one call
// of one of them with literal arguments, and what that call does is done here. Anything else is left unrun.

export type PdfCalculateOp = "SUM" | "AVG" | "PRD" | "MIN" | "MAX"

// The field action that runs it (ISO 32000-1 Table 196): calculate, format, keystroke, validate.
export type PdfScriptTrigger = "C" | "F" | "K" | "V"

// Separator styles (AFNumber_Format sepStyle): 0 "1,234.56", 1 "1234.56", 2 "1.234,56", 3 "1234,56", 4 "1'234.56".
// Negative styles: 0 minus, 1 red (no colour in an appearance written here: a minus instead), 2 parentheses, 3 red
// parentheses (parentheses).
export type PdfFieldScript =
	| { readonly kind: "calculate"; readonly op: PdfCalculateOp; readonly fields: readonly string[] }
	| {
			readonly kind: "number"
			readonly decimals: number
			readonly separators: number
			readonly negative: number
			readonly currency: string
			readonly prepend: boolean
	  }
	| { readonly kind: "percent"; readonly decimals: number; readonly separators: number; readonly prepend: boolean }
	| { readonly kind: "date"; readonly format: string }
	// 0 ZIP code, 1 ZIP+4, 2 phone number, 3 social security number.
	| { readonly kind: "special"; readonly style: number }
	| { readonly kind: "range"; readonly min: number | null; readonly max: number | null }

// Longer scripts are never one helper call.
const MAX_SCRIPT = 4096
const MAX_LIST = 1000
const MAX_DECIMALS = 10

// AFDate_Format / AFDate_Keystroke indices.
const DATE_FORMATS = [
	"m/d",
	"m/d/yy",
	"mm/dd/yy",
	"mm/yy",
	"d-mmm",
	"d-mmm-yy",
	"dd-mmm-yy",
	"yy-mm-dd",
	"mmm-yy",
	"mmmm-yy",
	"mmm d, yyyy",
	"mmmm d, yyyy",
	"m/d/yy h:MM tt",
	"m/d/yy HH:MM"
] as const

type Argument = number | string | boolean | readonly string[]

interface Call {
	readonly name: string
	readonly args: readonly Argument[]
}

// One `Name(arg, ...)` statement, optionally ending in a semicolon. Arguments: numbers, string literals, booleans, and
// lists of strings (`new Array("a", "b")` or `["a", "b"]`).
class Reader {
	private index = 0

	private readonly source: string

	constructor(source: string) {
		this.source = source
	}

	private space(): void {
		while (this.index < this.source.length && /\s/u.test(this.source[this.index] ?? "")) this.index++
	}

	private take(char: string): boolean {
		this.space()

		if (this.source[this.index] !== char) return false

		this.index++

		return true
	}

	private identifier(): string | null {
		this.space()

		const match = /^[A-Za-z_$][\w$]*/u.exec(this.source.slice(this.index, this.index + 64))

		if (match === null) return null

		this.index += match[0].length

		return match[0]
	}

	private string(): string | null {
		this.space()

		const quote = this.source[this.index]

		if (quote !== '"' && quote !== "'") return null

		let out = ""

		for (this.index++; this.index < this.source.length; this.index++) {
			const char = this.source[this.index] ?? ""

			if (char === quote) {
				this.index++

				return out
			}

			if (char === "\n" || char === "\r") return null
			if (char !== "\\") {
				out += char

				continue
			}

			const next = this.source[++this.index] ?? ""

			if (next === "u" || next === "x") {
				const length = next === "u" ? 4 : 2
				const hex = this.source.slice(this.index + 1, this.index + 1 + length)

				if (!new RegExp(`^[0-9A-Fa-f]{${length}}$`, "u").test(hex)) return null

				out += String.fromCharCode(Number.parseInt(hex, 16))
				this.index += length
			} else out += next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next
		}

		return null
	}

	private number(): number | null {
		this.space()

		const match = /^[+-]?(\d+(\.\d*)?|\.\d+)/u.exec(this.source.slice(this.index, this.index + 64))

		if (match === null) return null

		this.index += match[0].length

		const value = Number(match[0])

		return Number.isFinite(value) ? value : null
	}

	private list(close: string): string[] | null {
		const items: string[] = []

		if (this.take(close)) return items

		do {
			const item = this.string()

			if (item === null || items.length >= MAX_LIST) return null

			items.push(item)
		} while (this.take(","))

		return this.take(close) ? items : null
	}

	private argument(): Argument | null {
		this.space()

		const char = this.source[this.index] ?? ""

		if (char === '"' || char === "'") return this.string()
		if (char === "[") {
			this.index++

			return this.list("]")
		}

		if (/[A-Za-z_$]/u.test(char)) {
			const word = this.identifier()

			if (word === "true") return true
			if (word === "false") return false
			if (word === "new" && this.identifier() === "Array" && this.take("(")) return this.list(")")

			return null
		}

		return this.number()
	}

	call(): Call | null {
		const name = this.identifier()

		if (name === null || !this.take("(")) return null

		const args: Argument[] = []

		if (!this.take(")")) {
			do {
				const argument = this.argument()

				if (argument === null || args.length >= 8) return null

				args.push(argument)
			} while (this.take(","))

			if (!this.take(")")) return null
		}

		this.take(";")
		this.space()

		return this.index === this.source.length ? { name, args } : null
	}
}

function int(value: Argument | undefined, max: number): number | null {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max ? value : null
}

function bool(value: Argument | undefined, fallback: boolean): boolean | null {
	if (value === undefined) return fallback
	if (typeof value === "boolean") return value
	if (typeof value === "number") return value !== 0

	return null
}

function numberScript(args: readonly Argument[]): PdfFieldScript | null {
	const decimals = int(args[0], 100)
	const separators = int(args[1], 4)
	const negative = int(args[2], 3)
	const currency = args[4] ?? ""
	const prepend = bool(args[5], true)

	if (
		args.length < 4 ||
		decimals === null ||
		separators === null ||
		negative === null ||
		typeof currency !== "string" ||
		prepend === null
	)
		return null

	return { kind: "number", decimals: Math.min(decimals, MAX_DECIMALS), separators, negative, currency, prepend }
}

function percentScript(args: readonly Argument[]): PdfFieldScript | null {
	const decimals = int(args[0], 100)
	const separators = int(args[1], 4)
	const prepend = bool(args[2], false)

	if (args.length < 2 || decimals === null || separators === null || prepend === null) return null

	return { kind: "percent", decimals: Math.min(decimals, MAX_DECIMALS), separators, prepend }
}

function dateScript(name: string, args: readonly Argument[]): PdfFieldScript | null {
	const format = name.endsWith("Ex") ? args[0] : DATE_FORMATS[int(args[0], DATE_FORMATS.length - 1) ?? -1]

	return typeof format === "string" && format.length > 0 && format.length <= 256 ? { kind: "date", format } : null
}

function calculateScript(args: readonly Argument[]): PdfFieldScript | null {
	const [op, list] = args
	const fields = typeof list === "string" ? list.split(",") : list

	if (args.length !== 2 || typeof op !== "string" || !Array.isArray(fields)) return null

	const upper = op.toUpperCase()

	if (upper !== "SUM" && upper !== "AVG" && upper !== "PRD" && upper !== "MIN" && upper !== "MAX") return null

	return { kind: "calculate", op: upper, fields: fields.map(field => field.trim()).filter(field => field.length > 0) }
}

function rangeScript(args: readonly Argument[]): PdfFieldScript | null {
	const [hasMin, min, hasMax, max] = args
	const low = bool(hasMin, false)
	const high = bool(hasMax, false)

	if (args.length !== 4 || low === null || high === null || typeof min !== "number" || typeof max !== "number") return null

	return { kind: "range", min: low ? min : null, max: high ? max : null }
}

// The helper call a field action's script is, for the trigger it is under; null when it is anything else.
export function parseFieldScript(source: string, trigger: PdfScriptTrigger): PdfFieldScript | null {
	if (source.length > MAX_SCRIPT) return null

	const call = new Reader(source).call()

	if (call === null) return null

	const { name, args } = call

	switch (trigger) {
		case "C":
			return name === "AFSimple_Calculate" ? calculateScript(args) : null
		case "V":
			return name === "AFRange_Validate" ? rangeScript(args) : null
		case "F":
		case "K": {
			const suffix = trigger === "F" ? "_Format" : "_Keystroke"

			if (name === `AFNumber${suffix}`) return numberScript(args)
			if (name === `AFPercent${suffix}`) return percentScript(args)
			if (name === `AFDate${suffix}` || name === `AFDate${suffix}Ex`) return dateScript(name, args)
			if (name === `AFSpecial${suffix}`) {
				const style = int(args[0], 3)

				return args.length === 1 && style !== null ? { kind: "special", style } : null
			}

			return null
		}
	}
}

// A field's value as a number: digits with an optional sign and one decimal point or comma; null for anything else
// (an empty field included).
export function makeNumber(value: string): number | null {
	const trimmed = value.trim()

	if (!/^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/u.test(trimmed)) return null

	const number = Number(trimmed.replace(",", "."))

	return Number.isFinite(number) ? number : null
}

// AFSimple_Calculate over the source fields' values (a value that is not a number counts as 0), rounded to six
// decimals as the helper's reference implementation does.
export function calculateValues(op: PdfCalculateOp, values: readonly string[]): string {
	const numbers = values.map(value => makeNumber(value) ?? 0)

	if (numbers.length === 0) return op === "PRD" ? "1" : "0"

	let result: number

	switch (op) {
		case "SUM":
			result = numbers.reduce((sum, value) => sum + value, 0)
			break
		case "AVG":
			result = numbers.reduce((sum, value) => sum + value, 0) / numbers.length
			break
		case "PRD":
			result = numbers.reduce((product, value) => product * value, 1)
			break
		case "MIN":
			result = numbers.reduce((min, value) => Math.min(min, value))
			break
		case "MAX":
			result = numbers.reduce((max, value) => Math.max(max, value))
			break
	}

	const rounded = Math.round(result * 1e6) / 1e6

	if (!Number.isFinite(rounded)) return ""

	return String(rounded === 0 ? 0 : rounded)
}

const SEPARATORS: readonly (readonly [group: string, decimal: string])[] = [
	[",", "."],
	["", "."],
	[".", ","],
	["", ","],
	["'", "."]
]

function grouped(value: number, decimals: number, style: number): string {
	const [group, decimal] = SEPARATORS[style] ?? [",", "."]
	const [whole = "0", fraction] = value.toFixed(decimals).split(".")
	const digits = group === "" ? whole : whole.replace(/\B(?=(\d{3})+(?!\d))/gu, group)

	return fraction === undefined ? digits : `${digits}${decimal}${fraction}`
}

const MONTHS = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December"
] as const
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const

export interface PdfDateParts {
	readonly year: number
	// 1-12.
	readonly month: number
	readonly day: number
	readonly hour: number
	readonly minute: number
	readonly second: number
}

type DateToken = "y" | "m" | "d"

// The date parts a format names, in its order (util.printd letters; a backslash escapes the next character).
function formatOrder(format: string): DateToken[] {
	const order: DateToken[] = []

	for (let index = 0; index < format.length; index++) {
		const char = format[index] ?? ""

		if (char === "\\") {
			index++

			continue
		}

		let run = 1

		while (format[index + run] === char) run++

		if ((char === "y" || char === "m" || (char === "d" && run <= 2)) && !order.includes(char)) order.push(char)

		index += run - 1
	}

	return order
}

function daysIn(year: number, month: number): number {
	return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

// What the user typed, read as a date in `format`'s order (AFParseDateEx): numbers fill the format's day, month and
// year in the order it names them (else month-day-year, else day-month-year), a month may be written as a name, a four-digit first number starts year-month-day,
// a missing year is `year`, a two-digit year is 1950-2049; numbers past the date are the time. Null when it is no date.
export function parseDate(input: string, format: string, year: number = new Date().getFullYear()): PdfDateParts | null {
	const tokens = input.trim().match(/\d+|[A-Za-z]+/gu)

	if (tokens === null || tokens.length > 12) return null

	const numbers: string[] = []
	let monthName: number | null = null
	let pm: boolean | null = null

	for (const token of tokens) {
		if (/^\d+$/u.test(token)) {
			numbers.push(token)

			continue
		}

		const lower = token.toLowerCase()

		if (lower === "am" || lower === "a") pm = false
		else if (lower === "pm" || lower === "p") pm = true
		else if (lower.length >= 3 && MONTHS.some(month => month.toLowerCase().startsWith(lower))) {
			monthName = MONTHS.findIndex(month => month.toLowerCase().startsWith(lower)) + 1
		} else if (!(lower.length >= 3 && DAYS.some(day => day.toLowerCase().startsWith(lower)))) return null
	}

	const order = formatOrder(format)
	// The format's order first; a date it cannot read is tried month-day-year, then day-month-year.
	const orders: DateToken[][] = [order, ["m", "d", "y"], ["d", "m", "y"]]

	for (const [index, candidate] of orders.entries()) {
		if (index > 0 && candidate.join() === order.join()) continue

		const date = assembleDate(numbers, monthName, pm, candidate, order, year)

		if (date !== null) return date
	}

	return null
}

// The date `numbers` make in `order` (the format's own `required` parts must be there), with the time after it.
function assembleDate(
	numbers: readonly string[],
	monthName: number | null,
	pm: boolean | null,
	order: readonly DateToken[],
	required: readonly DateToken[],
	year: number
): PdfDateParts | null {
	const parts = new Map<DateToken, number>()
	let rest: readonly string[]

	if (numbers.length >= 3 && numbers[0]?.length === 4 && monthName === null) {
		parts.set("y", Number(numbers[0]))
		parts.set("m", Number(numbers[1]))
		parts.set("d", Number(numbers[2]))
		rest = numbers.slice(3)
	} else {
		const keys = order.filter(key => key !== "m" || monthName === null)
		let used = 0

		for (const key of keys) {
			const value = numbers[used]

			if (value === undefined) break

			const number = Number(value)

			parts.set(key, key === "y" && value.length <= 2 ? number + (number < 50 ? 2000 : 1900) : number)
			used++
		}

		rest = numbers.slice(used)
	}

	if (monthName !== null) parts.set("m", monthName)
	if (rest.length > 3) return null
	if ((!parts.has("m") && required.includes("m")) || (!parts.has("d") && required.includes("d"))) return null

	const date = { year: parts.get("y") ?? year, month: parts.get("m") ?? 1, day: parts.get("d") ?? 1 }
	let hour = Number(rest[0] ?? 0)
	const minute = Number(rest[1] ?? 0)
	const second = Number(rest[2] ?? 0)

	if (pm !== null) {
		if (hour < 1 || hour > 12) return null

		hour = (hour % 12) + (pm ? 12 : 0)
	}

	if (date.month < 1 || date.month > 12 || date.day < 1 || date.day > daysIn(date.year, date.month)) return null
	if (hour > 23 || minute > 59 || second > 59) return null

	return { ...date, hour, minute, second }
}

const pad = (value: number, length = 2): string => String(value).padStart(length, "0")

// util.printd: the date written in `format`.
export function formatDate(date: PdfDateParts, format: string): string {
	let out = ""

	for (let index = 0; index < format.length; index++) {
		const char = format[index] ?? ""

		if (char === "\\") {
			out += format[++index] ?? ""

			continue
		}

		let run = 1

		while (format[index + run] === char) run++

		const take = (max: number): number => {
			const used = Math.min(run, max)

			index += used - 1

			return used
		}

		switch (char) {
			case "y": {
				if (run < 2) {
					out += char

					break
				}

				out += take(4) === 4 ? pad(date.year, 4) : pad(date.year % 100)

				break
			}
			case "m": {
				const used = take(4)
				const month = MONTHS[date.month - 1] ?? ""

				out += used === 4 ? month : used === 3 ? month.slice(0, 3) : used === 2 ? pad(date.month) : String(date.month)

				break
			}
			case "d": {
				const used = take(4)
				const day = DAYS[new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay()] ?? ""

				out += used === 4 ? day : used === 3 ? day.slice(0, 3) : used === 2 ? pad(date.day) : String(date.day)

				break
			}
			case "H":
				out += take(2) === 2 ? pad(date.hour) : String(date.hour)
				break
			case "h": {
				const twelve = date.hour % 12 === 0 ? 12 : date.hour % 12

				out += take(2) === 2 ? pad(twelve) : String(twelve)

				break
			}
			case "M":
				out += take(2) === 2 ? pad(date.minute) : String(date.minute)
				break
			case "s":
				out += take(2) === 2 ? pad(date.second) : String(date.second)
				break
			case "t": {
				const half = date.hour < 12 ? "am" : "pm"

				out += take(2) === 2 ? half : half.slice(0, 1)

				break
			}
			default:
				out += char
		}
	}

	return out
}

const SPECIAL_MASKS = ["99999", "99999-9999", "999-9999", "999-99-9999"] as const
const SPECIAL_LENGTHS: readonly (readonly number[])[] = [[5], [9], [7, 10], [9]]

// The digits of a value a special format is for; null for any other, such as a number with a country code.
function specialDigits(style: number, value: string): string | null {
	const digits = value.replace(/[\s().-]/gu, "")

	return /^\d+$/u.test(digits) && (SPECIAL_LENGTHS[style] ?? []).includes(digits.length) ? digits : null
}

function specialMask(style: number, digits: number): string {
	return style === 2 ? (digits >= 10 ? "(999) 999-9999" : "999-9999") : (SPECIAL_MASKS[style] ?? "99999")
}

// util.printx for digit masks: each 9 takes the value's next digit, other characters are written as they are.
function printDigits(mask: string, digits: string): string {
	let used = 0

	return mask.replace(/9/gu, () => digits[used++] ?? "")
}

// The text a format action shows for a field's value; a value it cannot read is shown as it is.
export function formatFieldValue(script: PdfFieldScript, value: string): string {
	if (value.trim() === "") return value

	switch (script.kind) {
		case "number": {
			const number = makeNumber(value)

			if (number === null) return value

			const body = grouped(Math.abs(number), script.decimals, script.separators)
			const money = script.currency === "" ? body : script.prepend ? `${script.currency}${body}` : `${body}${script.currency}`

			if (number >= 0) return money

			return script.negative >= 2 ? `(${money})` : `-${money}`
		}
		case "percent": {
			const number = makeNumber(value)

			if (number === null) return value

			const body = grouped(number * 100, script.decimals, script.separators)

			return script.prepend ? `%${body}` : `${body}%`
		}
		case "date": {
			const date = parseDate(value, script.format)

			return date === null ? value : formatDate(date, script.format)
		}
		case "special": {
			const digits = specialDigits(script.style, value)

			return digits === null ? value : printDigits(specialMask(script.style, digits.length), digits)
		}
		default:
			return value
	}
}

// A number of one point and three digits after it, as a style with "." between thousands writes 1234.
const POINT_GROUPED = /^[+-]?[1-9]\d{0,2}\.\d{3}$/u

// What a committed value becomes under the field's keystroke and validate actions: the value to store (a number
// typed with a decimal comma is stored with a point, as AFNumber_Keystroke does), or null when it is refused. A comma
// style takes the point too (a field shows its stored value while it is edited), but where it could group thousands.
export function commitFieldValue(keystroke: PdfFieldScript | null, validate: PdfFieldScript | null, value: string): string | null {
	const trimmed = value.trim()
	let committed = value

	if (trimmed !== "" && keystroke !== null) {
		switch (keystroke.kind) {
			case "number":
			case "percent": {
				const comma = keystroke.separators > 1
				const pattern = comma ? /^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/u : /^[+-]?(\d+(\.\d*)?|\.\d+)$/u

				if (!pattern.test(trimmed)) return null
				if (SEPARATORS[keystroke.separators]?.[0] === "." && POINT_GROUPED.test(trimmed)) return null

				committed = comma ? String(Number(trimmed.replace(",", "."))) : trimmed

				break
			}
			case "date":
				if (parseDate(trimmed, keystroke.format) === null) return null

				break
			case "special":
				if (specialDigits(keystroke.style, trimmed) === null) return null

				break
			default:
				break
		}
	}

	if (validate?.kind === "range") {
		const number = makeNumber(committed)

		if (number !== null && ((validate.min !== null && number < validate.min) || (validate.max !== null && number > validate.max)))
			return null
	}

	return committed
}
