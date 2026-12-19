import { SHAPE_GALLERY, galleryLineEnds, galleryPresetOf, type GalleryPreset } from "../../presentation/edit/commands/insert"
import type { SheetId, SheetRefusal } from "../../sheet/protocol"
import type { SheetChangeSink, SheetHandled } from "../../sheet/registry"
import { NodeKind, XmlEditor, decodeUtf8, escapeAttribute, escapeText, type XmlDocument } from "../../xml/index"
import type { XlsxDocument } from "../edit/document"
import { childByLocal } from "../refs/markup"
import type { DrawingMarker } from "./anchor"
import { appendDrawingObject, objectTarget } from "./edit"
import { coveringAnchor } from "./media"
import { DRAWING_TYPE } from "./store"
import { DrawingWrites } from "./writes"

// Shapes, lines, text boxes and WordArt inserted as Excel's Insert > Shapes, Text Box and WordArt write them: an xdr:sp (an
// xdr:cxnSp for a line) on a two-cell anchor that moves and sizes with its cells, its look from the theme through the
// default shape style (xdr:style: line accent1 shaded, fill accent1, font lt1; a line's accent1; a text box filled
// lt1 with dark text), and a shape's text set as plain paragraphs.

// What Excel's Shapes gallery offers: PowerPoint's gallery without its action buttons (ECMA-376 Part 1 §20.1.10.56
// ST_ShapeType, the lines with arrowheads by their own names), and a text box.
export const SHEET_SHAPE_GALLERY = {
	lines: SHAPE_GALLERY.lines,
	rectangles: SHAPE_GALLERY.rectangles,
	basic: SHAPE_GALLERY.basic,
	arrows: SHAPE_GALLERY.arrows,
	equation: SHAPE_GALLERY.equation,
	flowchart: SHAPE_GALLERY.flowchart,
	stars: SHAPE_GALLERY.stars,
	callouts: SHAPE_GALLERY.callouts
} as const

export type SheetShapeGalleryGroup = keyof typeof SHEET_SHAPE_GALLERY

// Insert > WordArt's looks: large text in a box with no fill or line, the text's fill, outline and shadow from the theme.
export const SHEET_WORDART_STYLES = ["dark", "accent1", "accent2Outline", "accent4", "gradient", "accent5Outline"] as const

export type SheetWordArtStyle = (typeof SHEET_WORDART_STYLES)[number]
export type SheetShapePreset = (typeof SHEET_SHAPE_GALLERY)[SheetShapeGalleryGroup][number] | "textBox" | `wordArt:${SheetWordArtStyle}`

const PRESETS: ReadonlySet<string> = new Set<string>(Object.values(SHEET_SHAPE_GALLERY).flat())
const LINES: ReadonlySet<string> = new Set<string>(SHEET_SHAPE_GALLERY.lines)

// Excel's size for a shape inserted with a click (no drag): 1 in square; a text box 2 in by a line and a half; a
// line 1 in across.
const INCH = 914_400
// WordArt 4 in by a line of its 54 pt text (1.2 em, 64.8 pt) and the box's 3.6 pt top and bottom insets: 72 pt.
const DEFAULT_SIZE: Readonly<Record<"shape" | "textBox" | "wordArt" | "line", { readonly cx: number; readonly cy: number }>> = {
	shape: { cx: INCH, cy: INCH },
	textBox: { cx: 2 * INCH, cy: 274_320 },
	wordArt: { cx: 4 * INCH, cy: INCH },
	line: { cx: INCH, cy: 0 }
}

// The longest text a shape takes here (a cell's limit).
export const MAX_SHAPE_TEXT = 32_767

export interface ShapePlacement {
	readonly from: DrawingMarker
	// EMU; the gallery's default size when absent.
	readonly cx?: number
	readonly cy?: number
}

const MAIN_URI = {
	transitional: "http://schemas.openxmlformats.org/drawingml/2006/main",
	strict: "http://purl.oclc.org/ooxml/drawingml/main"
}

function refused(refusal: SheetRefusal): { readonly refused: SheetRefusal } {
	return { refused: refusal }
}

const WORDART_STYLES: ReadonlySet<string> = new Set<string>(SHEET_WORDART_STYLES)

// The WordArt look a preset names, null for another preset.
function wordArtStyle(preset: string): SheetWordArtStyle | null {
	const style = preset.startsWith("wordArt:") ? preset.slice("wordArt:".length) : ""

	return WORDART_STYLES.has(style) ? (style as SheetWordArtStyle) : null
}

function isWordArt(preset: SheetShapePreset): preset is `wordArt:${SheetWordArtStyle}` {
	return wordArtStyle(preset) !== null
}

export function isSheetShapePreset(value: string): value is SheetShapePreset {
	return value === "textBox" || PRESETS.has(value) || wordArtStyle(value) !== null
}

// Text as DrawingML paragraphs (one per line), each run with `rPr` (a:rPr markup, "" for none), the paragraphs with
// `pPr`; an empty text keeps one paragraph ending in `end`.
function paragraphs(text: string, a: string, pPr: string, rPr: string, end: string): string {
	return text
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map(line => `<${a}p>${pPr}${line === "" ? "" : `<${a}r>${rPr}<${a}t>${escapeText(line)}</${a}t></${a}r>`}${end}</${a}p>`)
		.join("")
}

const SHAPE_STYLE =
	'<xdr:style><a:lnRef idx="2"><a:schemeClr val="accent1"><a:shade val="50000"/></a:schemeClr></a:lnRef>' +
	'<a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef><a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef>' +
	'<a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef></xdr:style>'
const TEXT_BOX_STYLE =
	'<xdr:style><a:lnRef idx="0"><a:scrgbClr r="0" g="0" b="0"/></a:lnRef><a:fillRef idx="0"><a:scrgbClr r="0" g="0" b="0"/></a:fillRef>' +
	'<a:effectRef idx="0"><a:scrgbClr r="0" g="0" b="0"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="dk1"/></a:fontRef></xdr:style>'
const LINE_STYLE =
	'<xdr:style><a:lnRef idx="1"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="0"><a:schemeClr val="accent1"/></a:fillRef>' +
	'<a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="tx1"/></a:fontRef></xdr:style>'
const RUN = '<a:rPr lang="en-US" sz="1100"/>'
const END = '<a:endParaRPr lang="en-US" sz="1100"/>'

const scheme = (name: string): string => `<a:solidFill><a:schemeClr val="${name}"/></a:solidFill>`
const SHADOW =
	'<a:effectLst><a:outerShdw blurRad="38100" dist="19050" dir="2700000" algn="tl" rotWithShape="0"><a:schemeClr val="dk1">' +
	'<a:alpha val="40000"/></a:schemeClr></a:outerShdw></a:effectLst>'
const NO_LINE = '<a:ln w="0"><a:noFill/></a:ln>'
const outline = (name: string): string => `<a:ln w="12700">${scheme(name)}</a:ln>`

// Each WordArt look's run properties (CT_TextCharacterProperties: outline, fill, effects).
const WORDART_RUNS: Readonly<Record<SheetWordArtStyle, string>> = {
	dark: NO_LINE + scheme("tx1") + SHADOW,
	accent1: NO_LINE + scheme("accent1") + SHADOW,
	accent2Outline: outline("accent2") + scheme("bg1"),
	accent4: NO_LINE + scheme("accent4") + SHADOW,
	gradient:
		NO_LINE +
		'<a:gradFill><a:gsLst><a:gs pos="0"><a:schemeClr val="accent1"/></a:gs><a:gs pos="100000"><a:schemeClr val="accent5"/></a:gs>' +
		'</a:gsLst><a:lin ang="5400000" scaled="0"/></a:gradFill>',
	accent5Outline: outline("accent5") + scheme("bg1")
}

function wordArtMarkup(style: SheetWordArtStyle, id: number, xfrm: string, number: string, text: string): string {
	const properties = `lang="en-US" sz="5400" b="0" cap="none" spc="0">${WORDART_RUNS[style]}`

	return (
		`<xdr:sp macro="" textlink=""><xdr:nvSpPr><xdr:cNvPr id="${String(id)}" name="Rectangle ${number}"/><xdr:cNvSpPr/></xdr:nvSpPr>` +
		`<xdr:spPr>${xfrm}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></xdr:spPr>` +
		'<xdr:txBody><a:bodyPr wrap="none" lIns="91440" tIns="45720" rIns="91440" bIns="45720"><a:spAutoFit/></a:bodyPr><a:lstStyle/>' +
		`${paragraphs(text, "a:", '<a:pPr algn="ctr"/>', `<a:rPr ${properties}</a:rPr>`, `<a:endParaRPr ${properties}</a:endParaRPr>`)}` +
		"</xdr:txBody></xdr:sp>"
	)
}

function shapeMarkup(preset: SheetShapePreset, id: number, cx: number, cy: number, text: string): string {
	const xfrm = `<a:xfrm><a:off x="0" y="0"/><a:ext cx="${String(cx)}" cy="${String(cy)}"/></a:xfrm>`
	// Excel numbers a new object's name after its id.
	const number = String(Math.max(1, id - 1))
	if (isWordArt(preset)) return wordArtMarkup(wordArtStyle(preset) ?? "dark", id, xfrm, number, text)

	if (preset === "textBox")
		return (
			`<xdr:sp macro="" textlink=""><xdr:nvSpPr><xdr:cNvPr id="${String(id)}" name="TextBox ${number}"/><xdr:cNvSpPr txBox="1"/></xdr:nvSpPr>` +
			`<xdr:spPr>${xfrm}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="lt1"/></a:solidFill>` +
			'<a:ln w="9525" cmpd="sng"><a:solidFill><a:schemeClr val="lt1"><a:shade val="50000"/></a:schemeClr></a:solidFill></a:ln></xdr:spPr>' +
			`${TEXT_BOX_STYLE}<xdr:txBody><a:bodyPr vertOverflow="clip" horzOverflow="clip" wrap="square" rtlCol="0" anchor="t"/><a:lstStyle/>` +
			`${paragraphs(text, "a:", "", RUN, END)}</xdr:txBody></xdr:sp>`
		)

	const geometry = `<a:prstGeom prst="${escapeAttribute(galleryPresetOf(preset, "pptx"))}"><a:avLst/></a:prstGeom>`

	if (LINES.has(preset)) {
		const ends = galleryLineEnds(preset as GalleryPreset)
		const head = ends.head ? '<a:headEnd type="triangle"/>' : ""
		const tail = ends.tail ? '<a:tailEnd type="triangle"/>' : ""
		const line = head === "" && tail === "" ? "" : `<a:ln>${head}${tail}</a:ln>`
		const name = ends.tail ? "Straight Arrow Connector" : "Straight Connector"

		return (
			`<xdr:cxnSp macro=""><xdr:nvCxnSpPr><xdr:cNvPr id="${String(id)}" name="${name} ${number}"/><xdr:cNvCxnSpPr/></xdr:nvCxnSpPr>` +
			`<xdr:spPr>${xfrm}${geometry}${line}</xdr:spPr>${LINE_STYLE}</xdr:cxnSp>`
		)
	}

	return (
		`<xdr:sp macro="" textlink=""><xdr:nvSpPr><xdr:cNvPr id="${String(id)}" name="Shape ${number}"/><xdr:cNvSpPr/></xdr:nvSpPr>` +
		`<xdr:spPr>${xfrm}${geometry}</xdr:spPr>${SHAPE_STYLE}` +
		'<xdr:txBody><a:bodyPr vertOverflow="clip" horzOverflow="clip" rtlCol="0" anchor="ctr"/><a:lstStyle/>' +
		`${paragraphs(text, "a:", '<a:pPr algn="ctr"/>', RUN, END)}</xdr:txBody></xdr:sp>`
	)
}

function report(sheet: SheetId): (changes: SheetChangeSink) => void {
	return changes => {
		changes.layout(sheet)
	}
}

// A shape, line or text box inserted at `placement`, on top of the sheet's other objects, holding `text`.
export async function insertShape(
	document: XlsxDocument,
	sheet: SheetId,
	placement: ShapePlacement,
	preset: string,
	text: string,
	changes: SheetChangeSink
): Promise<SheetHandled> {
	if (!isSheetShapePreset(preset)) return refused({ reason: "unsupported", detail: "shape" })
	if (text.length > MAX_SHAPE_TEXT) return refused({ reason: "tooLarge", detail: "text" })

	const line = LINES.has(preset)

	if (line && text !== "") return refused({ reason: "unsupported", detail: "text" })

	const size = DEFAULT_SIZE[preset === "textBox" ? "textBox" : isWordArt(preset) ? "wordArt" : line ? "line" : "shape"]
	const cx = placement.cx ?? size.cx
	const cy = placement.cy ?? size.cy

	if (!Number.isSafeInteger(cx) || !Number.isSafeInteger(cy) || cx < 0 || cy < 0)
		return refused({ reason: "unsupported", detail: "anchor" })

	// Moves and sizes with its cells, as Excel places a shape.
	const anchor = { ...coveringAnchor(document, sheet, placement.from, cx, cy), editAs: "twoCell" as const }
	const writes = new DrawingWrites(document.workbook)
	const result = await appendDrawingObject(document, sheet, writes, anchor, (_relate, id) => shapeMarkup(preset, id, cx, cy, text))

	if ("refused" in result) {
		writes.undo()

		return result
	}

	const tell = report(sheet)

	tell(changes)

	return writes.step(tell)
}

function elementsOf(document: XmlDocument, node: number): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) out.push(child)

	return out
}

// A paragraph's text: its runs' and fields' a:t, a line break as "\n".
function paragraphText(document: XmlDocument, paragraph: number): string {
	let text = ""

	for (const child of elementsOf(document, paragraph)) {
		const local = document.localName(child)

		if (local === "br") text += "\n"
		else if (local === "r" || local === "fld") {
			const t = childByLocal(document, child, "t")

			if (t >= 0) text += document.textContent(t)
		}
	}

	return text
}

// The text body of a shape the session can edit: a plain xdr:sp (not in alternate content), or null.
function editableShape(document: XmlDocument, object: { kind: string; content: number; node: number; anchorNode: number }): number {
	if (object.kind !== "shape" || object.content < 0 || object.node !== object.anchorNode) return -1

	return document.localName(object.content) === "sp" ? object.content : -1
}

// A shape's text, its paragraphs one per line; null when the object is not a shape whose text is edited here.
export async function shapeText(document: XlsxDocument, sheet: SheetId, key: number, stamp: string): Promise<string | null> {
	const found = await objectTarget(document, sheet, key, stamp)

	if ("refused" in found) return null

	const xml = found.document
	const shape = editableShape(xml, found.object)

	if (shape < 0) return null

	const body = childByLocal(xml, shape, "txBody")

	if (body < 0) return ""

	return elementsOf(xml, body)
		.filter(node => xml.localName(node) === "p")
		.map(node => paragraphText(xml, node))
		.join("\n")
}

function prefixOf(document: XmlDocument, node: number): string {
	const prefix = document.prefix(node)

	return prefix === "" ? "" : `${prefix}:`
}

function rawText(document: XmlDocument, node: number): string {
	return node < 0 ? "" : decodeUtf8(document.raw(node))
}

// A shape's text set: its paragraphs written again, each taking the first paragraph's properties and the first run's
// (else its end's) character properties; the body's own properties and list styles are kept. A shape without a text
// body is given one.
export async function setShapeText(
	document: XlsxDocument,
	sheet: SheetId,
	key: number,
	stamp: string,
	text: string,
	changes: SheetChangeSink
): Promise<SheetHandled> {
	if (text.length > MAX_SHAPE_TEXT) return refused({ reason: "tooLarge", detail: "text" })

	const found = await objectTarget(document, sheet, key, stamp)

	if ("refused" in found) return found

	const xml = found.document
	const shape = editableShape(xml, found.object)

	if (shape < 0) return refused({ reason: "unsupported", detail: "object" })

	const editor = new XmlEditor(xml)
	const body = childByLocal(xml, shape, "txBody")

	if (body < 0) {
		const strict = xml.attribute(xml.documentElement(), "xmlns:a") === MAIN_URI.strict || document.workbook.strict
		const p = prefixOf(xml, shape)
		const markup =
			`<${p}txBody xmlns:a="${strict ? MAIN_URI.strict : MAIN_URI.transitional}"><a:bodyPr rtlCol="0" anchor="ctr"/><a:lstStyle/>` +
			`${paragraphs(text, "a:", '<a:pPr algn="ctr"/>', RUN, END)}</${p}txBody>`
		// After the shape's style, else its properties (CT_Shape's sequence).
		const style = childByLocal(xml, shape, "style")
		const properties = childByLocal(xml, shape, "spPr")
		const before = style >= 0 ? style : properties

		if (before < 0) return refused({ reason: "unsupported", detail: "object" })

		editor.insertAfter(before, markup)
	} else {
		const children = elementsOf(xml, body)
		const bodyPr = children.find(node => xml.localName(node) === "bodyPr") ?? -1
		const first = children.find(node => xml.localName(node) === "p") ?? -1

		if (first < 0 && bodyPr < 0) return refused({ reason: "unsupported", detail: "object" })

		const a = prefixOf(xml, bodyPr >= 0 ? bodyPr : first)
		const firstChildren = first < 0 ? [] : elementsOf(xml, first)
		const pPr = rawText(xml, firstChildren.find(node => xml.localName(node) === "pPr") ?? -1)
		const run = firstChildren.find(node => xml.localName(node) === "r") ?? -1
		const runPr = run < 0 ? -1 : childByLocal(xml, run, "rPr")
		const endPr = firstChildren.find(node => xml.localName(node) === "endParaRPr") ?? -1
		const end = rawText(xml, endPr)
		// The end's properties as a run's: the same element renamed.
		const rPr = runPr >= 0 ? rawText(xml, runPr) : end.replace(/endParaRPr\b/g, "rPr")
		const kept = children.filter(node => {
			const local = xml.localName(node)

			return local === "bodyPr" || local === "lstStyle"
		})
		const content = kept.map(node => rawText(xml, node)).join("") + paragraphs(text, a, pPr, rPr, end)

		if (paragraphsEqual(xml, children, text)) return null

		editor.setContent(body, content)
	}

	const writes = new DrawingWrites(document.workbook)

	writes.setPart(found.target.part, DRAWING_TYPE, editor.serialize())

	const tell = report(sheet)

	tell(changes)

	return writes.step(tell)
}

// Whether a body already holds exactly `text` as plain paragraphs.
function paragraphsEqual(document: XmlDocument, children: readonly number[], text: string): boolean {
	const shown = children
		.filter(node => document.kind(node) === NodeKind.Element && document.localName(node) === "p")
		.map(node => paragraphText(document, node))
		.join("\n")

	return shown === text.replace(/\r\n?/g, "\n")
}
