import {
	caseFormat,
	dateTimeResult,
	generalSwitches,
	hasSwitch,
	numericPicture,
	parseFieldCode,
	switchOf,
	type FieldCode
} from "../fields/code"
import { Item } from "../model/kinds"
import { canonicalStyleName } from "../styles/styles"
import { Ns } from "../model/namespaces"
import type { StoryPart } from "../model/part"
import { macroButtonHidden, macroButtonName, macroButtonText, macroButtonTextShown } from "../model/macroButton"
import { englishCardinal, englishLanguage, englishOrdinal, formatNumber } from "../numbering/formats"
import type { ResolvedLanguage } from "../props/types"

// Fields whose result layout computes instead of showing the cached result Word stored: page numbers per page,
// legacy check boxes and drop-down lists, which Word draws from their w:ffData (ECMA-376 Part 1 §17.16.17), and
// DATE and TIME, which Word shows as of the time the document is opened or printed unless the field is locked
// (w:fldLock). CREATEDATE, SAVEDATE, PRINTDATE and EDITTIME keep their stored results. STYLEREF in a header or
// footer shows the text of the page's paragraph in its style (§17.16.5.59), as Word recomputes it per page.
export const FieldKind = {
	OTHER: 0,
	PAGE: 1,
	NUMPAGES: 2,
	SECTIONPAGES: 3,
	CHECKBOX: 4,
	DROPDOWN: 5,
	DATE: 6,
	TIME: 7,
	STYLEREF: 8
} as const

export type FieldKind = (typeof FieldKind)[keyof typeof FieldKind]

export interface FieldInfo {
	readonly kind: FieldKind
	// The ST_NumberFormat a \* switch asks for, or undefined to use the section's (PAGE) or decimal.
	readonly format: string | undefined
	// The code of a page field with a \# picture or a \* case switch, which its number is shown under (codedNumber).
	readonly code?: FieldCode
	// What a STYLEREF looks for, and the text it shows on the page being laid out.
	readonly styleRef?: StyleRefCode
	readonly shown?: string
}

// A STYLEREF field (§17.16.5.59): the style it names (a style name, or 1-9 for Heading 1-9), from the bottom of
// the page up (\l), and the paragraph's list number in place of its text (\n, \r, \w; \t without its words; \s, which
// Word writes for the chapter number of a caption, the number alone).
export interface StyleRefCode {
	readonly style: string
	readonly last: boolean
	readonly number: boolean
	readonly plain: boolean
	readonly code: FieldCode
}

const OTHER: FieldInfo = { kind: FieldKind.OTHER, format: undefined }
const CHECKBOX: FieldInfo = { kind: FieldKind.CHECKBOX, format: undefined }
const DROPDOWN: FieldInfo = { kind: FieldKind.DROPDOWN, format: undefined }
const DATE: FieldInfo = { kind: FieldKind.DATE, format: undefined }
const TIME: FieldInfo = { kind: FieldKind.TIME, format: undefined }

// \* general formatting switches that format numbers (ECMA-376 §17.16.4.3, Microsoft's "Format field results"),
// as ST_NumberFormat values, or the switch's own name for text a field writes lower case (cardText, ordText,
// dollarText: the formats of lists and sections capitalize). Roman and Alphabetic give their case by their
// own (\* roman lower case, \* ROMAN or \* Roman upper case); the others match in any case (\* Hex upper case
// digits whichever).
const CASED_SWITCHES: Readonly<Record<string, string>> = {
	roman: "lowerRoman",
	Roman: "upperRoman",
	ROMAN: "upperRoman",
	alphabetic: "lowerLetter",
	ALPHABETIC: "upperLetter",
	Alphabetic: "upperLetter"
}
const NUMBER_SWITCHES: Readonly<Record<string, string>> = {
	arabic: "decimal",
	arabicdash: "numberInDash",
	ordinal: "ordinal",
	cardtext: "cardText",
	ordtext: "ordText",
	dollartext: "dollarText",
	hex: "hex"
}

// The ST_NumberFormat a \* switch argument asks for, or undefined for one that formats no number.
export function numberSwitchFormat(name: string): string | undefined {
	return CASED_SWITCHES[name] ?? (/^(roman|alphabetic)$/i.test(name) ? undefined : NUMBER_SWITCHES[name.toLowerCase()])
}

// The ST_NumberFormat of the last \* switch that formats numbers, if any.
export function numberFormatOf(code: FieldCode): string | undefined {
	let format: string | undefined

	for (const name of generalSwitches(code)) format = numberSwitchFormat(name) ?? format

	return format
}

const FIELD = /^\s*([A-Za-z]+)/
const SWITCH = /\\\*\s*"?([A-Za-z]+)/g
const CASE_SWITCH = /^(upper|lower|firstcap|caps)$/i

// What layout computes for a field with instruction `instruction`, whose begin w:fldChar (or w:fldSimple) is
// `item` of `part`: a locked one (w:fldLock) keeps its stored date or time, as Word updates no locked field.
export function fieldInfo(instruction: string, part?: StoryPart, item = -1): FieldInfo {
	const type = FIELD.exec(instruction)?.[1]?.toUpperCase()

	if (type === "DATE" || type === "TIME")
		return part !== undefined && item >= 0 && fieldLocked(part, item) ? OTHER : type === "DATE" ? DATE : TIME

	if (type === "STYLEREF") {
		if (part !== undefined && item >= 0 && fieldLocked(part, item)) return OTHER

		const code = parseFieldCode(instruction)
		const style = code.args[0]?.trim()

		// \p shows where the paragraph is: its stored result.
		if (style === undefined || style === "" || hasSwitch(code, "p")) return OTHER

		const alone = hasSwitch(code, "s")

		return {
			kind: FieldKind.STYLEREF,
			format: undefined,
			styleRef: {
				style,
				last: hasSwitch(code, "l"),
				number: alone || hasSwitch(code, "n") || hasSwitch(code, "r") || hasSwitch(code, "w"),
				plain: alone || hasSwitch(code, "t"),
				code
			}
		}
	}

	const kind =
		type === "PAGE"
			? FieldKind.PAGE
			: type === "NUMPAGES"
				? FieldKind.NUMPAGES
				: type === "SECTIONPAGES"
					? FieldKind.SECTIONPAGES
					: type === "FORMCHECKBOX"
						? FieldKind.CHECKBOX
						: type === "FORMDROPDOWN"
							? FieldKind.DROPDOWN
							: FieldKind.OTHER

	if (kind === FieldKind.OTHER) return OTHER
	if (kind === FieldKind.CHECKBOX || kind === FieldKind.DROPDOWN) return kind === FieldKind.CHECKBOX ? CHECKBOX : DROPDOWN

	let format: string | undefined
	let coded = instruction.includes("\\#")

	for (const match of instruction.matchAll(SWITCH)) {
		const name = match[1] ?? ""

		format = numberSwitchFormat(name) ?? format
		coded ||= CASE_SWITCH.test(name)
	}

	return coded ? { kind, format, code: parseFieldCode(instruction) } : { kind, format }
}

export { macroButtonHidden, macroButtonName, macroButtonText, macroButtonTextShown }

// The key a STYLEREF's style is looked up by: 1-9 stand for Heading 1-9, names match in any case and spacing.
export function styleRefKey(style: string): string {
	return /^[1-9]$/.test(style) ? `heading ${style}` : canonicalStyleName(style)
}

// What a STYLEREF shows of the paragraph it found: its text (tabs and line breaks as spaces), or its list number
// as shown without the trailing period and space (\t: without the level text's words around the numbers; \s:
// without the delimiters around them either), then its \* case.
export function styleRefText(code: StyleRefCode, hit: StyleRefHit): string | undefined {
	if (code.number) {
		if (hit.number === undefined) return undefined

		const number = code.plain && hit.levelText !== undefined ? plainListNumber(hit.levelText, hit.number) : hit.number

		const trimmed = hasSwitch(code.code, "s")
			? number.replace(/^[^\p{L}\p{M}\p{N}]+/u, "").replace(/[^\p{L}\p{M}\p{N}]+$/u, "")
			: number.replace(/[.\s]+$/u, "")

		return caseFormat(trimmed, code.code)
	}

	return caseFormat(hit.text.replace(/[\t\n]/g, " ").trim(), code.code)
}

// A paragraph (or the run of text in a character style) STYLEREF found: its text, and its list number as its
// marker shows it ("" without one, undefined when not counted yet) with the w:lvlText it expands.
export interface StyleRefHit {
	readonly text: string
	readonly number: string | undefined
	readonly levelText: string | undefined
}

// A list number `text`, expanded from w:lvlText `template`, keeping the numbers and only the delimiters of the
// template's literal text ("Chapter %1." shown as "Chapter iv." gives "iv."); `text` as is where it does not
// follow the template.
function plainListNumber(template: string, text: string): string {
	const literals = template.split(/%[1-9]/u)
	const lead = literals[0] ?? ""

	if (!text.startsWith(lead)) return text

	let out = delimiters(lead)
	let cursor = lead.length

	for (let index = 1; index < literals.length; index++) {
		const literal = literals[index] ?? ""
		const end = index === literals.length - 1 ? text.length - literal.length : literal === "" ? cursor : text.indexOf(literal, cursor)

		if (end < cursor || (index === literals.length - 1 && !text.endsWith(literal))) return text

		out += text.slice(cursor, end) + delimiters(literal)
		cursor = end + literal.length
	}

	return out
}

// What delimits numbers in `text`: what is neither a letter nor a space (\t).
export function delimiters(text: string): string {
	return text.replace(/[\p{L}\s]/gu, "")
}

// Whether the field whose begin w:fldChar (or w:fldSimple) is `item` is locked (w:fldLock, §17.16.18, §17.16.19).
export function fieldLocked(part: StoryPart, item: number): boolean {
	return part.kinds[item] === Item.FieldChar ? part.fieldCharLocked(item) : part.reader.flag(part.node(item), Ns.W, "fldLock")
}

// What a DATE or TIME field with instruction `instruction` shows at `now` in language `lang` (its run's w:lang),
// as an update computes it (fields/code.ts dateTimeResult).
export function dateTimeText(instruction: string, now: Date, lang: ResolvedLanguage): string {
	return dateTimeResult(parseFieldCode(instruction), now, lang.latin, lang.eastAsia)
}

// The text a field with result text `result` and instruction `instruction` shows: its result, else a
// MACROBUTTON's display text.
export function shownFieldText(result: string, instruction: string): string {
	return result !== "" ? result : (macroButtonText(instruction) ?? "")
}

// A page number as a field shows it: the switch's format, else (PAGE) the section's w:pgNumType format.
// `language`: the field's w:lang; the English word formats are decimal in another language (formatNumber).
export function numberText(value: number, format: string | undefined, language?: string): string {
	if (!englishLanguage(language) && (format === "cardText" || format === "ordText" || format === "dollarText")) return String(value)

	switch (format) {
		case "cardText":
			return englishCardinal(value)
		case "ordText":
			return englishOrdinal(value)
		case "dollarText": {
			const cents = Math.round(Math.abs(value) * 100)

			return `${englishCardinal(Math.trunc(cents / 100) * Math.sign(value))} and ${String(cents % 100).padStart(2, "0")}/100`
		}
		default:
			return formatNumber(value, format ?? "decimal", undefined, language)
	}
}

// A number `value` as a field with code `code` shows it: under its \# picture, else as `text` (in the format of its
// \* switch, else its default one); then in the case its \* switches ask for. `decimal`: the document's decimal symbol.
export function codedNumber(value: number, code: FieldCode, text: string, decimal = "."): string {
	const picture = switchOf(code, "#")?.arg

	return caseFormat(picture === undefined ? text : numericPicture(value, picture, { decimal }), code)
}

export interface FormFieldLook {
	// A drop-down list's entry shown ("" for a check box).
	readonly text: string
	// Whether a check box is checked.
	readonly checked: boolean
	// The check box's own size (w:size, half-points), undefined when it takes its run's (w:sizeAuto).
	readonly size: number | undefined
}

// What a legacy check box or drop-down list whose begin w:fldChar is `item` shows: the box (layout draws it as
// Word does, see ObjectKind.CHECKBOX), checked as w:checked (else w:default) says, or the list entry w:result
// (else w:default, else the first) names.
export function formFieldLook(part: StoryPart, item: number, kind: FieldKind): FormFieldLook | undefined {
	if (part.kinds[item] !== Item.FieldChar) return undefined

	const reader = part.reader
	const ffData = reader.child(part.node(item), Ns.W, "ffData")

	if (ffData < 0) return undefined

	const child = (node: number, local: string): number => (node < 0 ? -1 : reader.child(node, Ns.W, local))
	const number = (node: number): number | undefined => {
		const value = node < 0 ? undefined : Number.parseInt(reader.attr(node, Ns.W, "val") ?? "", 10)

		return value !== undefined && Number.isInteger(value) && value >= 0 ? value : undefined
	}

	if (kind === FieldKind.CHECKBOX) {
		const box = child(ffData, "checkBox")

		if (box < 0) return undefined

		const checked = child(box, "checked")
		const fallback = child(box, "default")
		const on = checked >= 0 ? reader.onOff(checked) : fallback >= 0 && reader.onOff(fallback)
		const size = child(box, "sizeAuto") >= 0 ? undefined : number(child(box, "size"))

		return { text: "", checked: on, size: size === undefined || size < 2 ? undefined : size }
	}

	const list = child(ffData, "ddList")

	if (list < 0) return undefined

	const document = part.document
	const entries: string[] = []

	for (let entry = document.firstChildElement(list); entry >= 0; entry = document.nextSiblingElement(entry))
		if (reader.is(entry, Ns.W, "listEntry")) entries.push(reader.attr(entry, Ns.W, "val") ?? "")

	const chosen = number(child(list, "result")) ?? number(child(list, "default")) ?? 0

	return { text: entries[chosen] ?? entries[0] ?? "", checked: false, size: undefined }
}

// Which fields show their codes instead of their results: all of them (Word's "Field codes" view, Alt+F9) or
// none, except those `toggled` says were switched the other way one by one (Shift+F9), a field named by its
// part and its begin w:fldChar (or w:fldSimple) item. A view of the document, never saved.
export interface FieldCodes {
	readonly all: boolean
	readonly toggled: ((part: StoryPart, item: number) => boolean) | undefined
	// Whether paragraph `item` of `part`, laid out from an edit (a part of its own), lies inside a field spanning
	// paragraphs shown as its code that does not end in it: its mark is hidden as the source's are there.
	readonly within?: (part: StoryPart, item: number) => boolean
}
