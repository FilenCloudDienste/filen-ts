import { decodeUtf8, encodeUtf8, escapeAttribute, escapeText, NodeKind, parseXml, type XmlDocument } from "../xml"
import { PDF_MAX_VERTICES, richTextToPlain, type PdfLineEnding, type PdfRect, type PdfRgb, type PdfTextAlign } from "./annotations"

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

// One annotation as XFDF carries it. Coordinates are user space (see above); dates epoch milliseconds.
export interface XfdfAnnotation {
	readonly subtype: XfdfSubtype
	// 0-based.
	readonly page: number
	readonly rect: PdfRect
	// /RD: how far inside `rect` a square, circle, caret or text box is drawn (left, top, right, bottom).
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
}

// The most annotations one file imports, the longest text kept, and the largest file read.
export const XFDF_MAX_ANNOTATIONS = 20_000
const MAX_TEXT = 100_000
const MAX_SHORT = 1024
export const XFDF_MAX_BYTES = 64 * 1024 * 1024
const MAX_STROKES = 1000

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

	if (XFDF_MARKUPS.has(annotation.subtype) && annotation.quads.length > 0) add("coords", list(annotation.quads))

	if (annotation.line !== null) {
		add("start", `${number(annotation.line[0])},${number(annotation.line[1])}`)
		add("end", `${number(annotation.line[2])},${number(annotation.line[3])}`)
	}

	if (annotation.lineEndings !== null) {
		add("head", annotation.lineEndings[0])
		add("tail", annotation.lineEndings[1])
	}

	return out
}

function element(annotation: XfdfAnnotation): string {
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

	return children.length === 0 ? `<${tag}${attributes}/>` : `<${tag}${attributes}>${children.join("")}</${tag}>`
}

// The annotations as an XFDF file, naming `href` (the PDF's file name) when given.
export function writeXfdf(annotations: readonly XfdfAnnotation[], href: string | null): string {
	const lines = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">',
		"<annots>",
		...annotations.map(element),
		"</annots>"
	]

	if (href !== null && href !== "") lines.push(`<f href="${escapeAttribute(href)}"/>`)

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

function numbers(value: string | undefined): number[] | null {
	if (value === undefined) return null

	const parts = value.trim().split(/[\s,;]+/)

	if (parts.length === 1 && parts[0] === "") return []

	const out: number[] = []

	for (const part of parts) {
		const parsed = Number(part)

		if (part === "" || !Number.isFinite(parsed)) return null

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

function contentsOf(document: XmlDocument, node: number): string {
	const plain = child(document, node, "contents")

	if (plain >= 0) return document.textContent(plain).replace(/\r\n?/g, "\n").slice(0, MAX_TEXT)

	const rich = child(document, node, "contents-richtext")

	if (rich < 0) return ""

	const raw = document.raw(rich)

	return richTextToPlain(decodeUtf8(raw, 0, raw.length)).slice(0, MAX_TEXT)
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
		align: alignOf(attribute("justification"))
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
