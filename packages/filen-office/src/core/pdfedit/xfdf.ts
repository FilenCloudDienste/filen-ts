import {
	decodeBase64,
	decodeUtf8,
	encodeBase64,
	encodeUtf8,
	escapeAttribute,
	escapeText,
	NodeKind,
	parseXml,
	type XmlDocument
} from "../xml"
import {
	MAX_RICH_CHARS,
	PDF_MAX_VERTICES,
	richTagBreaks,
	richTagName,
	richTextToPlain,
	type PdfLineEnding,
	type PdfRect,
	type PdfRgb,
	type PdfTextAlign
} from "./annotations"

// Comments exchanged as XFDF (ISO 19444-1), the XML form of FDF other PDF editors import and export: one element per
// annotation under <annots>, its geometry in the page's own user space (points, origin bottom-left, before /Rotate),
// as written in the PDF. Reading and writing here are plain data; the engine maps it to and from MuPDF.

// The annotation subtypes exchanged (their XFDF element is the lowercased subtype).
export const XFDF_SUBTYPES = [
	"Text",
	"FreeText",
	"Highlight",
	"Underline",
	"StrikeOut",
	"Squiggly",
	"Square",
	"Circle",
	"Line",
	"Polygon",
	"PolyLine",
	"Ink",
	"Stamp",
	"Caret"
] as const

export type XfdfSubtype = (typeof XFDF_SUBTYPES)[number]

export const XFDF_MARKUPS: ReadonlySet<XfdfSubtype> = new Set(["Highlight", "Underline", "StrikeOut", "Squiggly"])

const LINE_ENDINGS: readonly PdfLineEnding[] = [
	"None",
	"Square",
	"Circle",
	"Diamond",
	"OpenArrow",
	"ClosedArrow",
	"Butt",
	"ROpenArrow",
	"RClosedArrow",
	"Slash"
]

// A border's style (/BS /S) by its XFDF name.
export type XfdfBorderStyle = "solid" | "dash" | "bevelled" | "inset" | "underline"

const BORDER_STYLES: readonly XfdfBorderStyle[] = ["solid", "dash", "bevelled", "inset", "underline"]

// One number format of a measurement (ISO 32000-2 §12.9.2, table 268): its unit label (/U), the factor converting
// the previous unit to it (/C), its precision (/D) and display (/F: D decimal, F fraction, R round, T truncate).
export interface XfdfNumberFormat {
	readonly unit: string
	readonly factor: number
	readonly precision: number | null
	readonly display: "D" | "F" | "R" | "T" | null
}

// A rectilinear measurement's scale (/Measure, subtype RL): its ratio text (/R) and the number formats of its x and
// y axes, distances and areas (/X, /Y, /D, /A), each a chain of formats (feet, then inches), empty when absent.
export interface XfdfMeasure {
	readonly rate: string
	readonly axis: readonly XfdfNumberFormat[]
	readonly yAxis: readonly XfdfNumberFormat[]
	readonly distance: readonly XfdfNumberFormat[]
	readonly area: readonly XfdfNumberFormat[]
}

// One annotation as XFDF carries it. Coordinates are user space (see above); dates epoch milliseconds.
export interface XfdfAnnotation {
	readonly subtype: XfdfSubtype
	// 0-based.
	readonly page: number
	readonly rect: PdfRect
	// /RD: how far inside `rect` a square, circle, caret or text box is drawn, in the order ISO 32000 gives /RD and XFDF
	// its fringe attribute: left, top, right, bottom.
	readonly fringe: readonly [number, number, number, number] | null
	// /NM: what replies name in `inReplyTo`.
	readonly name: string | null
	readonly author: string
	readonly subject: string
	readonly contents: string
	readonly created: number | null
	readonly modified: number | null
	readonly color: PdfRgb | null
	readonly interiorColor: PdfRgb | null
	readonly opacity: number | null
	readonly width: number | null
	// /F, null when not given.
	readonly flags: number | null
	readonly inReplyTo: string | null
	readonly replyType: "reply" | "group" | null
	readonly stateModel: string | null
	readonly state: string | null
	readonly icon: string | null
	// Text markups: QuadPoints, 8 numbers a quad.
	readonly quads: readonly number[]
	// Ink: each stroke's x, y pairs.
	readonly ink: readonly (readonly number[])[]
	// Polygon and PolyLine: x, y pairs.
	readonly vertices: readonly number[]
	// Line: x1, y1, x2, y2.
	readonly line: readonly [number, number, number, number] | null
	readonly lineEndings: readonly [PdfLineEnding, PdfLineEnding] | null
	// FreeText: its default appearance string (/DA) and alignment.
	readonly defaultAppearance: string | null
	readonly align: PdfTextAlign | null
	// /IT: what the annotation is for (a callout, a cloud, a measurement), a PDF name.
	readonly intent: string | null
	// /BS: the border's style and, dashed, its dash pattern.
	readonly borderStyle: XfdfBorderStyle | null
	readonly dashes: readonly number[]
	// /BE: a cloudy border's intensity (0 to 2), null for a plain one.
	readonly cloudy: number | null
	// FreeText callouts: /CL, the leader line's 2 or 3 points (x, y pairs), and its ending at the first (/LE).
	readonly callout: readonly number[]
	readonly calloutEnding: PdfLineEnding | null
	// Line: whether its contents show as a caption (/Cap).
	readonly caption: boolean | null
	// Line, Polygon and PolyLine measurements: their scale.
	readonly measure: XfdfMeasure | null
	// Image stamps: the normal appearance (/AP /N, a form XObject drawing the picture), carried as XFDF's appearance
	// element since a stamp name cannot say what it shows. Other annotations: null.
	readonly appearance: XfdfObject | null
}

// A PDF object as XFDF's appearance element carries it (base64 of an XML form of the object: one element per object,
// its kind as the tag, KEY naming a dictionary entry, VAL a value). Streams hold their data as the file has it (`raw`,
// still encoded by their /Filter) or decoded.
export type XfdfObject =
	| { readonly type: "null" }
	| { readonly type: "bool"; readonly value: boolean }
	| { readonly type: "int" | "fixed"; readonly value: number }
	| { readonly type: "name" | "string"; readonly value: string }
	| { readonly type: "array"; readonly items: readonly XfdfObject[] }
	| { readonly type: "dict"; readonly entries: readonly (readonly [string, XfdfObject])[] }
	| {
			readonly type: "stream"
			readonly entries: readonly (readonly [string, XfdfObject])[]
			readonly data: Uint8Array
			readonly raw: boolean
	  }

// The most annotations one file imports, the longest text kept, and the largest file read.
export const XFDF_MAX_ANNOTATIONS = 20_000
const MAX_TEXT = 100_000
const MAX_SHORT = 1024
export const XFDF_MAX_BYTES = 64 * 1024 * 1024
const MAX_STROKES = 1000
// The most number formats a measurement's chain keeps, and the most dash lengths.
export const XFDF_MAX_FORMATS = 8
const MAX_DASHES = 16
// How deep an appearance's objects nest, and how many it holds, at most.
export const XFDF_MAX_APPEARANCE_DEPTH = 32
export const XFDF_MAX_APPEARANCE_OBJECTS = 10_000
// A PDF name an intent may be.
const INTENT_NAME = /^[A-Za-z0-9]{1,64}$/

// Annotation flags by their XFDF names (ISO 32000-2 §12.5.3, table 167).
const FLAG_NAMES: readonly (readonly [string, number])[] = [
	["invisible", 1],
	["hidden", 2],
	["print", 4],
	["nozoom", 8],
	["norotate", 16],
	["noview", 32],
	["readonly", 64],
	["locked", 128],
	["togglenoview", 256],
	["lockedcontents", 512]
]

const ALIGN_NAMES: Readonly<Record<PdfTextAlign, string>> = { left: "left", center: "centered", right: "right" }

// --- Dates ---

function pad(value: number, width = 2): string {
	return String(value).padStart(width, "0")
}

// A PDF date string (ISO 32000-2 §7.9.4) in UTC.
export function pdfDateString(time: number): string {
	const date = new Date(time)

	return `D:${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
}

const PDF_DATE = /^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(?:([Zz+-])(?:(\d{2})'?(\d{2})?'?)?)?$/

// A PDF date string (or an ISO 8601 one, as some writers put in XFDF) as epoch milliseconds; null when unreadable.
export function parsePdfDate(value: string): number | null {
	const text = value.trim()
	const match = PDF_DATE.exec(text)

	if (match === null) {
		if (!/^\d{4}-\d{2}-\d{2}/.test(text)) return null

		const time = Date.parse(text)

		return Number.isFinite(time) ? time : null
	}

	const [
		,
		year = "",
		month = "01",
		day = "01",
		hour = "00",
		minute = "00",
		second = "00",
		sign,
		offsetHours = "00",
		offsetMinutes = "00"
	] = match
	const local = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second))
	const offset = (Number(offsetHours) * 60 + Number(offsetMinutes)) * 60_000
	const time = sign === "+" ? local - offset : sign === "-" ? local + offset : local

	return Number.isFinite(time) ? time : null
}

// --- Writing ---

function number(value: number): string {
	const rounded = Math.round(value * 1000) / 1000

	return Object.is(rounded, -0) ? "0" : String(rounded)
}

function list(values: readonly number[]): string {
	return values.map(number).join(",")
}

// x,y;x,y pairs, as XFDF writes a path.
function path(values: readonly number[]): string {
	const pairs: string[] = []

	for (let index = 0; index + 1 < values.length; index += 2) pairs.push(`${number(values[index] ?? 0)},${number(values[index + 1] ?? 0)}`)

	return pairs.join(";")
}

function colorString(rgb: PdfRgb): string {
	return `#${rgb
		.map(component =>
			Math.round(Math.min(1, Math.max(0, component)) * 255)
				.toString(16)
				.padStart(2, "0")
		)
		.join("")
		.toUpperCase()}`
}

function flagsString(flags: number): string {
	return FLAG_NAMES.filter(([, bit]) => (flags & bit) !== 0)
		.map(([name]) => name)
		.join(",")
}

function attributesOf(annotation: XfdfAnnotation): [string, string][] {
	const out: [string, string][] = [
		["page", String(annotation.page)],
		["rect", list(annotation.rect)]
	]
	const add = (name: string, value: string | null): void => {
		if (value !== null && value !== "") out.push([name, value])
	}

	add("fringe", annotation.fringe === null ? null : list(annotation.fringe))
	add("name", annotation.name)
	add("title", annotation.author)
	add("subject", annotation.subject)
	add("creationdate", annotation.created === null ? null : pdfDateString(annotation.created))
	add("date", annotation.modified === null ? null : pdfDateString(annotation.modified))
	add("color", annotation.color === null ? null : colorString(annotation.color))
	add("interior-color", annotation.interiorColor === null ? null : colorString(annotation.interiorColor))
	add("opacity", annotation.opacity === null || annotation.opacity >= 1 ? null : number(annotation.opacity))
	add("width", annotation.width === null ? null : number(annotation.width))
	add("flags", annotation.flags === null ? null : flagsString(annotation.flags))
	add("inreplyto", annotation.inReplyTo)
	add("replyType", annotation.inReplyTo === null ? null : annotation.replyType)
	add("statemodel", annotation.stateModel)
	add("state", annotation.state)
	add("icon", annotation.icon)
	add("justification", annotation.align === null ? null : ALIGN_NAMES[annotation.align])
	add("intent", annotation.intent)
	add("style", annotation.cloudy !== null ? "cloudy" : annotation.borderStyle)
	add("intensity", annotation.cloudy === null ? null : number(annotation.cloudy))
	add("dashes", annotation.borderStyle === "dash" && annotation.dashes.length > 0 ? list(annotation.dashes) : null)
	add("callout", annotation.callout.length > 0 ? list(annotation.callout) : null)
	add("caption", annotation.caption === null ? null : annotation.caption ? "yes" : "no")

	if (XFDF_MARKUPS.has(annotation.subtype) && annotation.quads.length > 0) add("coords", list(annotation.quads))

	if (annotation.line !== null) {
		add("start", `${number(annotation.line[0])},${number(annotation.line[1])}`)
		add("end", `${number(annotation.line[2])},${number(annotation.line[3])}`)
	}

	if (annotation.lineEndings !== null) {
		add("head", annotation.lineEndings[0])
		add("tail", annotation.lineEndings[1])
	} else if (annotation.calloutEnding !== null) {
		add("head", annotation.calloutEnding)
	}

	return out
}

function formatElement(tag: string, format: XfdfNumberFormat): string {
	const attributes = [`u="${escapeAttribute(format.unit)}"`, `c="${String(format.factor)}"`]

	if (format.precision !== null) attributes.push(`d="${String(format.precision)}"`)
	if (format.display !== null) attributes.push(`f="${format.display}"`)

	return `<${tag} ${attributes.join(" ")}/>`
}

// A measurement's scale as XFDF's measure element: rateValue, then one element per number format.
function measureElement(measure: XfdfMeasure): string {
	const formats = [
		...measure.axis.map(format => formatElement("axis", format)),
		...measure.yAxis.map(format => formatElement("y", format)),
		...measure.distance.map(format => formatElement("distance", format)),
		...measure.area.map(format => formatElement("area", format))
	]

	return `<measure rateValue="${escapeAttribute(measure.rate)}">${formats.join("")}</measure>`
}

function keyAttribute(key: string | null): string {
	return key === null ? "" : ` KEY="${escapeAttribute(key)}"`
}

function entriesXml(entries: readonly (readonly [string, XfdfObject])[], out: string[]): void {
	for (const [key, value] of entries) objectXml(value, key, out)
}

// One object of an appearance as its XML form, `key` naming it in the dictionary that holds it.
function objectXml(object: XfdfObject, key: string | null, out: string[]): void {
	const named = keyAttribute(key)

	switch (object.type) {
		case "null":
			out.push(`<NULL${named}/>`)

			break
		case "bool":
			out.push(`<BOOL${named} VAL="${object.value ? "true" : "false"}"/>`)

			break
		case "int":
			out.push(`<INT${named} VAL="${String(Math.trunc(object.value))}"/>`)

			break
		case "fixed":
			out.push(`<FIXED${named} VAL="${number(object.value)}"/>`)

			break
		case "name":
			out.push(`<NAME${named} VAL="${escapeAttribute(object.value)}"/>`)

			break
		case "string":
			out.push(`<STRING${named} VAL="${escapeAttribute(object.value)}"/>`)

			break
		case "array":
			out.push(`<ARRAY${named}>`)

			for (const item of object.items) objectXml(item, null, out)

			out.push("</ARRAY>")

			break
		case "dict":
			out.push(`<DICT${named}>`)
			entriesXml(object.entries, out)
			out.push("</DICT>")

			break
		case "stream":
			out.push(`<STREAM${named}>`)
			entriesXml(
				object.entries.filter(([name]) => name !== "Length"),
				out
			)
			out.push(`<INT KEY="Length" VAL="${String(object.data.length)}"/>`)
			// Base64 over hex: the appearance element, base64 again, is 1.8 times the data rather than 2.7.
			out.push(`<DATA MODE="${object.raw ? "RAW" : "FILTERED"}" ENCODING="BASE64">${encodeBase64(object.data)}</DATA>`)
			out.push("</STREAM>")
	}
}

// A normal appearance as XFDF's appearance element: base64 of its XML form under an AP dictionary.
function appearanceElement(normal: XfdfObject): string {
	const out = ['<?xml version="1.0" encoding="UTF-8" ?>', '<DICT KEY="AP">']

	objectXml(normal, "N", out)
	out.push("</DICT>")

	return `<appearance>${encodeBase64(encodeUtf8(out.join("")))}</appearance>`
}

// `appearance`: the annotation's appearance element, or null to leave it out.
function element(annotation: XfdfAnnotation, appearance: string | null): string {
	const tag = annotation.subtype.toLowerCase()
	const attributes = attributesOf(annotation)
		.map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`)
		.join("")
	const children: string[] = []

	if (annotation.contents !== "") children.push(`<contents>${escapeText(annotation.contents)}</contents>`)
	if (annotation.defaultAppearance !== null)
		children.push(`<defaultappearance>${escapeText(annotation.defaultAppearance)}</defaultappearance>`)
	if (annotation.vertices.length > 0) children.push(`<vertices>${path(annotation.vertices)}</vertices>`)
	if (annotation.ink.length > 0)
		children.push(`<inklist>${annotation.ink.map(stroke => `<gesture>${path(stroke)}</gesture>`).join("")}</inklist>`)
	if (annotation.measure !== null) children.push(measureElement(annotation.measure))
	if (appearance !== null) children.push(appearance)

	return children.length === 0 ? `<${tag}${attributes}/>` : `<${tag}${attributes}>${children.join("")}</${tag}>`
}

// The annotations as an XFDF file, naming `href` (the PDF's file name) when given. An annotation whose appearance
// would take the file past XFDF_MAX_BYTES, which no reader here takes, is left out (its replies then find no parent).
export function writeXfdf(annotations: readonly XfdfAnnotation[], href: string | null): string {
	const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">', "<annots>"]
	const tail = href !== null && href !== "" ? `<f href="${escapeAttribute(href)}"/>` : null
	// UTF-8 bytes, at most 3 per UTF-16 unit; an appearance element is ASCII, a byte per character.
	let size = (lines.join("\n").length + (tail?.length ?? 0) + 64) * 3

	for (const annotation of annotations) {
		if (annotation.appearance === null) {
			const text = element(annotation, null)

			size += (text.length + 1) * 3
			lines.push(text)

			continue
		}

		const appearance = appearanceElement(annotation.appearance)
		const rest = element(annotation, null).length + 1

		if (size + rest * 3 + appearance.length > XFDF_MAX_BYTES) continue

		size += rest * 3 + appearance.length
		lines.push(element(annotation, appearance))
	}

	lines.push("</annots>")

	if (tail !== null) lines.push(tail)

	lines.push("</xfdf>", "")

	return lines.join("\n")
}

// --- Reading ---

export class XfdfError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "XfdfError"
	}
}

// A list of numbers (none for an empty value); null when one is not a number.
function numbers(value: string | undefined): number[] | null {
	if (value === undefined) return null

	const out: number[] = []

	for (const part of value.split(/[\s,;]+/)) {
		// Only the first and the last part can be empty: some writers end a list with a separator.
		if (part === "") continue

		const parsed = Number(part)

		if (!Number.isFinite(parsed)) return null

		out.push(parsed)
	}

	return out
}

function rectOf(value: string | undefined): PdfRect | null {
	const parsed = numbers(value)

	if (parsed?.length !== 4) return null

	const [a = 0, b = 0, c = 0, d = 0] = parsed

	return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)]
}

function colorOf(value: string | undefined): PdfRgb | null {
	const digits = value === undefined ? undefined : /^#([0-9a-f]{6})$/i.exec(value.trim())?.[1]

	if (digits === undefined) return null

	const parsed = Number.parseInt(digits, 16)

	return [((parsed >> 16) & 0xff) / 255, ((parsed >> 8) & 0xff) / 255, (parsed & 0xff) / 255]
}

function flagsOf(value: string | undefined): number | null {
	if (value === undefined) return null

	let flags = 0

	for (const name of value.toLowerCase().split(/[\s,]+/)) flags |= FLAG_NAMES.find(([flag]) => flag === name)?.[1] ?? 0

	return flags
}

function short(value: string | undefined): string {
	return value === undefined ? "" : value.slice(0, MAX_SHORT)
}

function optionalShort(value: string | undefined): string | null {
	const text = short(value).trim()

	return text === "" ? null : text
}

function fraction(value: string | undefined): number | null {
	if (value === undefined) return null

	const parsed = Number(value)

	return Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : null
}

function nonNegative(value: string | undefined): number | null {
	if (value === undefined) return null

	const parsed = Number(value)

	return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

function ending(value: string | undefined): PdfLineEnding {
	return LINE_ENDINGS.find(name => name.toLowerCase() === value?.trim().toLowerCase()) ?? "None"
}

function alignOf(value: string | undefined): PdfTextAlign | null {
	switch (value?.trim().toLowerCase()) {
		case "left":
			return "left"
		case "centered":
		case "center":
			return "center"
		case "right":
			return "right"
		default:
			return null
	}
}

function intentOf(value: string | undefined): string | null {
	const text = value?.trim()

	return text !== undefined && INTENT_NAME.test(text) ? text : null
}

function borderStyleOf(value: string | undefined): XfdfBorderStyle | null {
	const text = value?.trim().toLowerCase()

	if (text === "beveled") return "bevelled"
	if (text === "dashed") return "dash"

	return BORDER_STYLES.find(style => style === text) ?? null
}

function captionOf(value: string | undefined): boolean | null {
	switch (value?.trim().toLowerCase()) {
		case "yes":
		case "true":
			return true
		case "no":
		case "false":
			return false
		default:
			return null
	}
}

function formatOf(document: XmlDocument, node: number): XfdfNumberFormat | null {
	const factor = Number(document.attribute(node, "c"))
	const precision = document.attribute(node, "d")
	const display = document.attribute(node, "f")?.trim().toUpperCase()
	let digits: number | null = null

	if (!Number.isFinite(factor)) return null

	if (precision !== undefined) {
		const parsed = Number(precision)

		// Some writers give the precision as the smallest step (0.01) rather than its denominator (100).
		if (Number.isFinite(parsed) && parsed > 0) digits = Math.min(1e9, Math.round(parsed < 1 ? 1 / parsed : parsed))
	}

	return {
		unit: short(document.attribute(node, "u")),
		factor,
		precision: digits,
		display: display === "D" || display === "F" || display === "R" || display === "T" ? display : null
	}
}

function measureOf(document: XmlDocument, node: number): XfdfMeasure | null {
	const entry = child(document, node, "measure")

	if (entry < 0) return null

	const axis: XfdfNumberFormat[] = []
	const yAxis: XfdfNumberFormat[] = []
	const distance: XfdfNumberFormat[] = []
	const area: XfdfNumberFormat[] = []

	for (const format of children(document, entry)) {
		const name = document.localName(format).toLowerCase()
		const into =
			name === "axis" || name === "x" ? axis : name === "y" ? yAxis : name === "distance" ? distance : name === "area" ? area : null
		const parsed = into === null || into.length >= XFDF_MAX_FORMATS ? null : formatOf(document, format)

		if (into !== null && parsed !== null) into.push(parsed)
	}

	if (axis.length === 0) return null

	return { rate: short(document.attribute(entry, "rateValue") ?? document.attribute(entry, "ratevalue")), axis, yAxis, distance, area }
}

function subtypeOf(tag: string): XfdfSubtype | null {
	const lower = tag.toLowerCase()

	return XFDF_SUBTYPES.find(subtype => subtype.toLowerCase() === lower) ?? null
}

function children(document: XmlDocument, node: number): number[] {
	const out: number[] = []

	for (let child = document.firstChild(node); child >= 0; child = document.nextSibling(child))
		if (document.kind(child) === NodeKind.Element) out.push(child)

	return out
}

function child(document: XmlDocument, node: number, name: string): number {
	return children(document, node).find(entry => document.localName(entry).toLowerCase() === name) ?? -1
}

// A path's numbers (x, y pairs), capped at PDF_MAX_VERTICES points; null when unreadable or odd.
function pathOf(text: string): number[] | null {
	const parsed = numbers(text)

	return parsed === null || parsed.length % 2 !== 0 || parsed.length > PDF_MAX_VERTICES * 2 ? null : parsed
}

// Hex digits as bytes (whitespace skipped, an odd last digit padded with 0, as PDF reads hex); null when not hex.
function hexBytes(text: string): Uint8Array | null {
	const out = new Uint8Array(Math.ceil(text.length / 2))
	let at = 0
	let high = -1

	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index)
		const digit =
			code >= 0x30 && code <= 0x39
				? code - 0x30
				: code >= 0x41 && code <= 0x46
					? code - 0x37
					: code >= 0x61 && code <= 0x66
						? code - 0x57
						: -1

		if (digit < 0) {
			if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) continue

			return null
		}

		if (high < 0) high = digit
		else {
			out[at++] = (high << 4) | digit
			high = -1
		}
	}

	if (high >= 0) out[at++] = high << 4

	return out.slice(0, at)
}

// A stream's DATA element as bytes, and whether they are still encoded; null when unreadable.
function streamData(document: XmlDocument, node: number): { data: Uint8Array; raw: boolean } | null {
	const mode = document.attribute(node, "MODE")?.trim().toUpperCase() ?? "RAW"
	const encoding = document.attribute(node, "ENCODING")?.trim().toUpperCase() ?? "ASCII"
	const text = document.textContent(node)

	if (mode !== "RAW" && mode !== "FILTERED") return null

	const data =
		encoding === "HEX" ? hexBytes(text) : encoding === "BASE64" ? decodeBase64(text) : encoding === "ASCII" ? encodeUtf8(text) : null

	return data === null ? null : { data, raw: mode === "RAW" }
}

// An appearance's objects from their XML form, within its depth and object caps; null past them or when malformed.
class AppearanceReader {
	private count = 0
	private readonly document: XmlDocument

	constructor(document: XmlDocument) {
		this.document = document
	}

	private entries(node: number, depth: number): [string, XfdfObject][] | null {
		const out: [string, XfdfObject][] = []

		for (const entry of children(this.document, node)) {
			if (this.document.localName(entry).toUpperCase() === "DATA") continue

			const key = this.document.attribute(entry, "KEY")
			const value = this.object(entry, depth + 1)

			if (key === undefined || value === null) return null
			if (value.type !== "null") out.push([key.slice(0, MAX_SHORT), value])
		}

		return out
	}

	object(node: number, depth: number): XfdfObject | null {
		if (depth > XFDF_MAX_APPEARANCE_DEPTH || ++this.count > XFDF_MAX_APPEARANCE_OBJECTS) return null

		const value = this.document.attribute(node, "VAL")

		switch (this.document.localName(node).toUpperCase()) {
			case "NULL":
				return { type: "null" }
			case "BOOL":
				return { type: "bool", value: value?.trim().toLowerCase() === "true" }
			case "INT":
			case "FIXED": {
				const parsed = Number(value)

				if (value === undefined || !Number.isFinite(parsed)) return null

				return Number.isInteger(parsed) && this.document.localName(node).toUpperCase() === "INT"
					? { type: "int", value: parsed }
					: { type: "fixed", value: parsed }
			}
			case "NAME":
				return value === undefined || value === "" ? null : { type: "name", value: value.slice(0, MAX_SHORT) }
			case "STRING":
				return { type: "string", value: short(value) }
			case "ARRAY": {
				const items: XfdfObject[] = []

				for (const entry of children(this.document, node)) {
					const item = this.object(entry, depth + 1)

					if (item === null) return null

					items.push(item)
				}

				return { type: "array", items }
			}
			case "DICT": {
				const entries = this.entries(node, depth)

				return entries === null ? null : { type: "dict", entries }
			}
			case "STREAM": {
				const entries = this.entries(node, depth)
				const data = child(this.document, node, "data")
				const content = data < 0 ? { data: new Uint8Array(0), raw: true } : streamData(this.document, data)

				return entries === null || content === null ? null : { type: "stream", entries, ...content }
			}
			default:
				return null
		}
	}
}

// A stamp's normal appearance from its appearance element (base64 of the XML form of an AP dictionary), or null.
function appearanceOf(document: XmlDocument, node: number): XfdfObject | null {
	const entry = child(document, node, "appearance")

	if (entry < 0) return null

	const bytes = decodeBase64(document.textContent(entry))

	if (bytes === null || bytes.length === 0) return null

	let inner: XmlDocument

	try {
		inner = parseXml(bytes)
	} catch {
		return null
	}

	const root = inner.documentElement()

	if (root < 0 || inner.localName(root).toUpperCase() !== "DICT") return null

	const normal = children(inner, root).find(
		entry => inner.attribute(entry, "KEY") === "N" && inner.localName(entry).toUpperCase() === "STREAM"
	)
	const object = normal === undefined ? null : new AppearanceReader(inner).object(normal, 0)

	return object?.type === "stream" ? object : null
}

// Elements inside a line of rich text, and "" for a comment. Every other one is a block: text around it is on a line of
// its own.
const RICH_INLINE = new Set([
	"",
	"a",
	"b",
	"big",
	"code",
	"del",
	"em",
	"font",
	"i",
	"ins",
	"s",
	"small",
	"span",
	"strike",
	"strong",
	"sub",
	"sup",
	"tt",
	"u"
])
const LINE_BREAK = /[\r\n]/

// Whitespace of the markup; a no-break space is text.
function isLayoutSpace(code: number): boolean {
	return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d
}

// Rich text without the line breaks and indentation its writer laid the markup out with. Whitespace holding a line
// break is dropped next to a block's tag, or is one line break when nothing else ends the line before it; between two
// inline tags it is one space, unless it is all an inline element holds.
function withoutLayout(rich: string): string {
	// Text at even indices, the tags around it at odd ones (a last one may be cut off).
	const parts = rich.split(/(<[^>]*(?:>|$))/)
	const tagAt = (index: number): string => parts[index]?.slice(1) ?? ""
	const isBlock = (index: number): boolean => !RICH_INLINE.has(richTagName(tagAt(index)))
	// Whether the line read so far holds text.
	let open = false

	const cleaned = (part: string, index: number): string => {
		if (!LINE_BREAK.test(part)) return part

		let from = 0
		let to = part.length

		while (from < to && isLayoutSpace(part.charCodeAt(from))) from++
		while (to > from && isLayoutSpace(part.charCodeAt(to - 1))) to--

		const before = tagAt(index - 1)
		const after = tagAt(index + 1)
		const lineEnd = richTagBreaks(after) ? "" : "\n"

		if (from === part.length) {
			if (isBlock(index - 1) || isBlock(index + 1)) return open ? lineEnd : ""

			const isOnlyContent = richTagName(before) !== "" && !before.startsWith("/") && !before.endsWith("/>") && after.startsWith("/")

			return isOnlyContent ? part : open ? " " : ""
		}

		const lead = part.slice(0, from)
		const tail = part.slice(to)

		return (
			(LINE_BREAK.test(lead) && isBlock(index - 1) ? (open ? "\n" : "") : lead) +
			part.slice(from, to) +
			(LINE_BREAK.test(tail) && isBlock(index + 1) ? lineEnd : tail)
		)
	}

	return parts
		.map((part, index) => {
			if (index % 2 === 1) {
				if (richTagBreaks(tagAt(index))) open = false

				return part
			}

			const text = cleaned(part, index)

			if (text !== "") open = !LINE_BREAK.test(text.charAt(text.length - 1))

			return text
		})
		.join("")
}

function contentsOf(document: XmlDocument, node: number): string {
	const plain = child(document, node, "contents")

	if (plain >= 0) return document.textContent(plain).replace(/\r\n?/g, "\n").slice(0, MAX_TEXT)

	const rich = child(document, node, "contents-richtext")

	if (rich < 0) return ""

	const raw = document.raw(rich)

	return richTextToPlain(withoutLayout(decodeUtf8(raw, 0, raw.length).slice(0, MAX_RICH_CHARS))).slice(0, MAX_TEXT)
}

function annotationOf(document: XmlDocument, node: number): XfdfAnnotation | null {
	const subtype = subtypeOf(document.localName(node))

	if (subtype === null || document.isMalformed(node)) return null

	const attribute = (name: string): string | undefined => document.attribute(node, name)
	const page = Number(attribute("page"))
	const rect = rectOf(attribute("rect"))

	if (!Number.isInteger(page) || page < 0 || rect === null) return null

	let quads: number[] = []
	const ink: number[][] = []
	let vertices: number[] = []
	let line: [number, number, number, number] | null = null

	if (XFDF_MARKUPS.has(subtype)) {
		const parsed = numbers(attribute("coords"))

		if (parsed === null || parsed.length === 0 || parsed.length % 8 !== 0 || parsed.length > PDF_MAX_VERTICES * 8) return null

		quads = parsed
	} else if (subtype === "Ink") {
		const list = child(document, node, "inklist")
		const strokes = list < 0 ? [] : children(document, list).filter(entry => document.localName(entry).toLowerCase() === "gesture")

		if (strokes.length === 0 || strokes.length > MAX_STROKES) return null

		for (const stroke of strokes) {
			const parsed = pathOf(document.textContent(stroke))

			if (parsed === null || parsed.length === 0) return null

			ink.push(parsed)
		}
	} else if (subtype === "Polygon" || subtype === "PolyLine") {
		const entry = child(document, node, "vertices")
		const parsed = entry < 0 ? null : pathOf(document.textContent(entry))

		if (parsed === null || parsed.length < (subtype === "Polygon" ? 6 : 4)) return null

		vertices = parsed
	} else if (subtype === "Line") {
		const start = numbers(attribute("start"))
		const end = numbers(attribute("end"))

		if (start?.length !== 2 || end?.length !== 2) return null

		line = [start[0] ?? 0, start[1] ?? 0, end[0] ?? 0, end[1] ?? 0]
	}

	const appearance = child(document, node, "defaultappearance")
	const inReplyTo = optionalShort(attribute("inreplyto"))
	const replyType = attribute("replyType") ?? attribute("replytype")
	const created = attribute("creationdate")
	const modified = attribute("date")

	const fringe = numbers(attribute("fringe"))
	const style = attribute("style")?.trim().toLowerCase()
	const intensity = Number(attribute("intensity") ?? "1")
	const borderStyle = style === "cloudy" ? null : borderStyleOf(style)
	const dashes = borderStyle === "dash" ? numbers(attribute("dashes")) : null
	const callout = subtype === "FreeText" ? numbers(attribute("callout")) : null
	const head = attribute("head")

	return {
		subtype,
		page,
		rect,
		fringe:
			fringe?.length === 4 && fringe.every(value => value >= 0)
				? [fringe[0] ?? 0, fringe[1] ?? 0, fringe[2] ?? 0, fringe[3] ?? 0]
				: null,
		name: optionalShort(attribute("name")),
		author: short(attribute("title")),
		subject: short(attribute("subject")),
		contents: contentsOf(document, node),
		created: created === undefined ? null : parsePdfDate(created),
		modified: modified === undefined ? null : parsePdfDate(modified),
		color: colorOf(attribute("color")),
		interiorColor: colorOf(attribute("interior-color")),
		opacity: fraction(attribute("opacity")),
		width: nonNegative(attribute("width")),
		flags: flagsOf(attribute("flags")),
		inReplyTo,
		replyType: inReplyTo === null ? null : replyType?.toLowerCase() === "group" ? "group" : "reply",
		stateModel: optionalShort(attribute("statemodel")),
		state: optionalShort(attribute("state")),
		icon: optionalShort(attribute("icon")),
		quads,
		ink,
		vertices,
		line,
		lineEndings: subtype === "Line" || subtype === "PolyLine" ? [ending(attribute("head")), ending(attribute("tail"))] : null,
		defaultAppearance: appearance < 0 ? null : document.textContent(appearance).slice(0, MAX_SHORT),
		align: alignOf(attribute("justification")),
		intent: intentOf(attribute("intent")),
		borderStyle,
		dashes:
			dashes !== null && dashes.length <= MAX_DASHES && dashes.every(value => value >= 0) && dashes.some(value => value > 0)
				? dashes
				: [],
		cloudy: style === "cloudy" ? (Number.isFinite(intensity) ? Math.min(2, Math.max(0, intensity)) : 1) : null,
		callout: callout !== null && (callout.length === 4 || callout.length === 6) ? callout : [],
		calloutEnding: subtype === "FreeText" && head !== undefined ? ending(head) : null,
		caption: subtype === "Line" ? captionOf(attribute("caption")) : null,
		measure: subtype === "Line" || subtype === "Polygon" || subtype === "PolyLine" ? measureOf(document, node) : null,
		appearance: subtype === "Stamp" ? appearanceOf(document, node) : null
	}
}

// The annotations of an XFDF file, in file order (at most XFDF_MAX_ANNOTATIONS); elements of other kinds, or too
// malformed to place, are left out. Throws XfdfError when the bytes are not XFDF at all.
export function parseXfdf(input: Uint8Array | string): XfdfAnnotation[] {
	const bytes = typeof input === "string" ? encodeUtf8(input) : input

	if (bytes.byteLength > XFDF_MAX_BYTES) throw new XfdfError("file too large")

	let document: XmlDocument

	try {
		document = parseXml(bytes)
	} catch (error) {
		throw new XfdfError(error instanceof Error ? error.message : "not XML")
	}

	const root = document.documentElement()

	if (root < 0 || document.localName(root).toLowerCase() !== "xfdf") throw new XfdfError("not XFDF")

	const annots = child(document, root, "annots")
	const out: XfdfAnnotation[] = []

	if (annots < 0) return out

	for (const node of children(document, annots)) {
		const annotation = annotationOf(document, node)

		if (annotation !== null) out.push(annotation)
		if (out.length >= XFDF_MAX_ANNOTATIONS) break
	}

	return out
}
