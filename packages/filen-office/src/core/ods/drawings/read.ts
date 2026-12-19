import { basicTriggerTarget } from "../../macros/basic/odf"
import type { OdfStyleResolver } from "../../odf/resolve"
import { childNamed, type OdfElement } from "../../odf/tree"
import { decompose, transformMatrix } from "../../odf/transform"
import { parseLength } from "../../odf/units"
import { presetOfOdfType } from "../../odf/presetShapes"
import { CONTENT_TYPES } from "../../xlsx/drawings/mediaTypes"
import { escapeAttribute, escapeText } from "../../xml/index"
import { EMU_PER_PT } from "../convert/shapes"
import { spaceCount } from "../read/captured"

// Pictures, text boxes and shapes of a sheet (ODF 1.3 Part 3 §10.4.4 draw:image in a draw:frame, §10.4.5
// draw:text-box, §10.3 draw:rect, draw:ellipse, draw:line, §10.6.1 draw:custom-shape) as the objects of its DrawingML
// drawing (ECMA-376 Part 1 §20.5.2.25 pic, §20.5.2.29 sp, §20.5.2.13 cxnSp), so the sheet draws, moves and converts
// them as it does a workbook's: a picture names the package's file (read when drawn), a shape its preset outline,
// its fill and outline from its graphic style and its paragraphs' text. What has no such form (groups, paths,
// polygons, controls, a picture outside the package) is named instead.
//
// A click binding to a LibreOffice Basic procedure of this document (a dom:click script:event-listener) is carried as
// the object's macro attribute, its target as written, so the view can offer it as a trigger; a form push button
// bound to one (form:performaction) is drawn as a button face carrying it the same way. Whether a binding runs is
// decided by the view against the document's inspected macros, never here.

// The box an object takes, EMU: its offset (on the page, or into its cell), its size, and its turn and mirrors.
export interface OdsDrawingBox {
	readonly x: number
	readonly y: number
	readonly cx: number
	readonly cy: number
	// Clockwise, 60,000ths of a degree.
	readonly rot: number
	readonly flipH: boolean
	readonly flipV: boolean
}

export type OdsDrawingTranslation =
	| {
			readonly kind: "picture"
			readonly box: OdsDrawingBox
			// The package path of the picture (Pictures/...), its extension and content type.
			readonly path: string
			readonly extension: string
			readonly mediaType: string
			// Cut to part of the picture (fo:clip), which the drawing shows whole.
			readonly cropped: boolean
			markup(id: number, relationship: string): string
	  }
	| { readonly kind: "shape"; readonly box: OdsDrawingBox; markup(id: number): string }
	| { readonly kind: "none"; readonly why: string }

// LibreOffice's defaults for a shape whose graphic style says nothing (its default graphic style).
const SHAPE_FILL = "729fcf"
const SHAPE_LINE = "3465a4"
// A hairline when a stroke names no width.
const HAIRLINE = 9525
const TEXT_ALIGN: Readonly<Record<string, string>> = { center: "ctr", end: "r", right: "r", justify: "just" }
const VERTICAL_ALIGN: Readonly<Record<string, string>> = { top: "t", middle: "ctr", bottom: "b", justify: "just" }
// Formats a sheet draws from the package's pictures (the extensions of CONTENT_TYPES).
const PICTURE = /\.([A-Za-z0-9]+)$/

function emu(points: number | undefined): number {
	return points === undefined || !Number.isFinite(points) ? 0 : Math.round(points * EMU_PER_PT)
}

function length(element: OdfElement, name: string): number | undefined {
	const points = parseLength(element.attributes.get(name))

	return points === undefined || !Number.isFinite(points) ? undefined : points
}

// The box of an element with svg:x, svg:y, svg:width and svg:height (or a draw:transform placing it); null without a
// size or with a transform that is no turn, scale and move.
function boxOf(element: OdfElement, flipH = false, flipV = false): OdsDrawingBox | null {
	const w = length(element, "svg:width")
	const h = length(element, "svg:height")

	if (w === undefined || h === undefined || w < 0 || h < 0) return null

	const x = length(element, "svg:x") ?? 0
	const y = length(element, "svg:y") ?? 0
	const transform = element.attributes.get("draw:transform")

	if (transform === undefined) return { x: Math.max(0, emu(x)), y: Math.max(0, emu(y)), cx: emu(w), cy: emu(h), rot: 0, flipH, flipV }

	const matrix = transformMatrix(transform)

	if (matrix === undefined) return null

	const parts = decompose({ x, y, w, h }, matrix)

	if (!parts.exact) return null

	return {
		x: Math.max(0, emu(parts.x)),
		y: Math.max(0, emu(parts.y)),
		cx: emu(Math.max(0, parts.w)),
		cy: emu(Math.max(0, parts.h)),
		rot: Math.round(parts.degrees * 60_000) % 21_600_000,
		flipH,
		flipV: parts.mirrored !== flipV
	}
}

// A draw:line's box (svg:x1 to svg:x2, §19.572), its direction as mirrors.
function lineBox(element: OdfElement): OdsDrawingBox | null {
	const x1 = length(element, "svg:x1")
	const y1 = length(element, "svg:y1")
	const x2 = length(element, "svg:x2")
	const y2 = length(element, "svg:y2")

	if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined || element.attributes.has("draw:transform"))
		return null

	return {
		x: Math.max(0, emu(Math.min(x1, x2))),
		y: Math.max(0, emu(Math.min(y1, y2))),
		cx: emu(Math.abs(x2 - x1)),
		cy: emu(Math.abs(y2 - y1)),
		rot: 0,
		flipH: x2 < x1,
		flipV: y2 < y1
	}
}

function xfrm(box: OdsDrawingBox): string {
	const attributes =
		(box.rot === 0 ? "" : ` rot="${String(box.rot)}"`) + (box.flipH ? ' flipH="1"' : "") + (box.flipV ? ' flipV="1"' : "")

	return `<a:xfrm${attributes}><a:off x="0" y="0"/><a:ext cx="${String(box.cx)}" cy="${String(box.cy)}"/></a:xfrm>`
}

// An object's alternative text: its svg:desc, else its svg:title (§10.3.18, §10.3.17).
export function altOf(element: OdfElement): string {
	return ["svg:desc", "svg:title"].map(tag => childNamed(element, tag)?.text.trim() ?? "").find(text => text !== "") ?? ""
}

// What names the object: draw:name, and its alternative text.
function properties(element: OdfElement, id: number, fallback: string): string {
	const name = element.attributes.get("draw:name") ?? `${fallback} ${String(id - 1)}`
	const alt = altOf(element)

	return `<xdr:cNvPr id="${String(id)}" name="${escapeAttribute(name)}"${alt === "" ? "" : ` descr="${escapeAttribute(alt)}"`}/>`
}

function color(value: string | undefined): string | undefined {
	return value !== undefined && /^#[0-9a-fA-F]{6}$/.test(value) ? value.slice(1).toLowerCase() : undefined
}

// An opacity (draw:opacity, §20.124) as an a:alpha, nothing when opaque.
function alpha(value: string | undefined): string {
	const match = value === undefined ? null : /^(\d+(?:\.\d+)?)%$/.exec(value.trim())
	const percent = match === null ? 100 : Math.min(100, Number(match[1]))

	return percent >= 100 ? "" : `<a:alpha val="${String(Math.round(percent * 1000))}"/>`
}

function solid(hex: string, opacity = ""): string {
	return `<a:solidFill><a:srgbClr val="${hex}">${opacity}</a:srgbClr></a:solidFill>`
}

// The graphic properties an object's style resolves to (its family's default style first).
type Graphic = (attribute: string) => string | undefined

function graphicOf(resolver: OdfStyleResolver | undefined, element: OdfElement): { graphic: Graphic; text: Graphic } {
	const name = element.attributes.get("draw:style-name")

	if (resolver === undefined) return { graphic: () => undefined, text: () => undefined }

	const resolved = resolver.resolve("graphic", name, "content")

	return { graphic: attribute => resolved.get("graphic", attribute), text: attribute => resolved.get("text", attribute) }
}

// A shape's fill (draw:fill, §20.97; draw:fill-color, §20.99): a gradient, hatch or bitmap shown as its colour.
function fillOf(graphic: Graphic, fallback: string | undefined): string {
	const kind = graphic("draw:fill") ?? (fallback === undefined ? "none" : "solid")

	if (kind === "none") return "<a:noFill/>"

	const hex = color(graphic("draw:fill-color")) ?? fallback ?? SHAPE_FILL

	return solid(hex, alpha(graphic("draw:opacity")))
}

// A shape's outline (draw:stroke, §20.166; svg:stroke-color, svg:stroke-width).
function lineOf(graphic: Graphic, fallback: string | undefined): string {
	const kind = graphic("draw:stroke") ?? (fallback === undefined ? "none" : "solid")

	if (kind === "none") return "<a:ln><a:noFill/></a:ln>"

	const width = parseLength(graphic("svg:stroke-width"))
	const w = width === undefined || width <= 0 ? HAIRLINE : Math.round(width * EMU_PER_PT)
	const hex = color(graphic("svg:stroke-color")) ?? fallback ?? SHAPE_LINE
	const dash = kind === "dash" ? '<a:prstDash val="dash"/>' : ""

	return `<a:ln w="${String(w)}">${solid(hex, alpha(graphic("svg:stroke-opacity")))}${dash}</a:ln>`
}

// A paragraph's text: text:s and text:tab as themselves, a line break as one.
function paragraphText(paragraph: OdfElement): string {
	const parts: string[] = []
	const walk = (node: OdfElement): void => {
		parts.push(node.text)

		for (const inner of node.children) {
			if (inner.name === "text:s") parts.push(" ".repeat(spaceCount(inner.attributes.get("text:c"), 1024)))
			else if (inner.name === "text:tab") parts.push("\t")
			else if (inner.name === "text:line-break") parts.push("\n")
			else walk(inner)
		}
	}

	walk(paragraph)

	return parts.join("")
}

// Containers of paragraphs a text box or shape holds them in (§5.3 text:list and its items, nested; §5.4
// text:section), walked through. The tree is bounded in depth (readElement), so the walk is too.
const PARAGRAPH_CONTAINERS: ReadonlySet<string> = new Set(["text:list", "text:list-item", "text:list-header", "text:section"])

function paragraphsOf(element: OdfElement, out: OdfElement[] = []): OdfElement[] {
	for (const inner of element.children) {
		if (inner.name === "text:p" || inner.name === "text:h") out.push(inner)
		else if (PARAGRAPH_CONTAINERS.has(inner.name)) paragraphsOf(inner, out)
	}

	return out
}

// An object's paragraphs as a txBody (§21.1.2.1.1); "" when it holds none.
function textBody(element: OdfElement, resolver: OdfStyleResolver | undefined, text: Graphic, align: string, anchor: string): string {
	const paragraphs = paragraphsOf(element)

	if (paragraphs.length === 0 || paragraphs.every(paragraph => paragraphText(paragraph) === "")) return ""

	const size = parseLength(text("fo:font-size"))
	const fill = color(text("fo:color"))
	const bold = text("fo:font-weight") === "bold" ? ' b="1"' : ""
	const italic = text("fo:font-style") === "italic" ? ' i="1"' : ""
	const run =
		`<a:rPr lang="en-US"${size === undefined ? "" : ` sz="${String(Math.round(size * 100))}"`}${bold}${italic}>` +
		`${fill === undefined ? "" : solid(fill)}</a:rPr>`
	const body = paragraphs
		.map(paragraph => {
			const own = resolver
				?.resolve("paragraph", paragraph.attributes.get("text:style-name"), "content")
				.get("paragraph", "fo:text-align")
			const algn = (own === undefined ? undefined : TEXT_ALIGN[own]) ?? (own === undefined ? align : "l")
			const value = paragraphText(paragraph)

			return `<a:p><a:pPr algn="${algn}"/>${value === "" ? "" : `<a:r>${run}<a:t>${escapeText(value)}</a:t></a:r>`}</a:p>`
		})
		.join("")

	return `<xdr:txBody><a:bodyPr wrap="square" rtlCol="0" anchor="${anchor}"/><a:lstStyle/>${body}</xdr:txBody>`
}

// The target of a binding of `element` to a Basic procedure of this document for `event` (its office:event-listeners'
// script:event-listener, by event name with its prefix resolved: the tree is read with canonical event names), as
// written; "" for none.
export function basicBinding(element: OdfElement, event: "dom:click" | "form:performaction"): string {
	const listeners = childNamed(element, "office:event-listeners")

	for (const listener of listeners?.children ?? []) {
		if (listener.name !== "script:event-listener" || listener.attributes.get("script:event-name") !== event) continue

		const target = listener.attributes.get("xlink:href") ?? listener.attributes.get("script:macro-name") ?? ""

		return basicTriggerTarget(target) === undefined ? "" : target
	}

	return ""
}

function macroAttribute(element: OdfElement): string {
	return escapeAttribute(basicBinding(element, "dom:click"))
}

// A picture's macro attribute, left out without a binding.
function pictureMacro(element: OdfElement): string {
	const macro = macroAttribute(element)

	return macro === "" ? "" : ` macro="${macro}"`
}

function shapeMarkup(
	element: OdfElement,
	id: number,
	box: OdsDrawingBox,
	geometry: string,
	spPr: string,
	txBody: string,
	textBox: boolean,
	macro: string = macroAttribute(element)
): string {
	return (
		`<xdr:sp macro="${macro}" textlink=""><xdr:nvSpPr>${properties(element, id, textBox ? "Text Box" : "Shape")}<xdr:cNvSpPr${textBox ? ' txBox="1"' : ""}/></xdr:nvSpPr>` +
		`<xdr:spPr>${xfrm(box)}${geometry}${spPr}</xdr:spPr>${txBody}</xdr:sp>`
	)
}

function preset(name: string, guides: readonly { readonly name: string; readonly formula: string }[] = []): string {
	return `<a:prstGeom prst="${name}"><a:avLst>${guides.map(guide => `<a:gd name="${guide.name}" fmla="${guide.formula}"/>`).join("")}</a:avLst></a:prstGeom>`
}

// A frame holding a picture of the package (draw:image, the first whose format draws; LibreOffice puts an SVG's PNG
// after it) or a text box.
function frame(element: OdfElement, resolver: OdfStyleResolver | undefined, has: (path: string) => boolean): OdsDrawingTranslation {
	const images = element.children.filter(candidate => candidate.name === "draw:image")

	if (images.length > 0) {
		const found = images
			.map(image => {
				const href = image.attributes.get("xlink:href")

				if (href === undefined || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("/")) return null

				const path = href.replace(/^\.\//, "")
				const extension = PICTURE.exec(path)?.[1]?.toLowerCase()
				const mediaType = extension === undefined ? undefined : CONTENT_TYPES[extension]

				return mediaType === undefined || extension === undefined || !has(path) ? null : { path, extension, mediaType }
			})
			.filter(candidate => candidate !== null)
		const picture = found.find(candidate => candidate.extension !== "svg") ?? found[0]

		if (picture === undefined) return { kind: "none", why: "picture outside the package" }

		const box = boxOf(element)

		if (box === null) return { kind: "none", why: "picture without a size" }

		const { graphic } = graphicOf(resolver, element)
		const clip = graphic("fo:clip")
		const cropped = clip !== undefined && clip !== "auto" && !/^rect\(\s*0\w*[\s,]+0\w*[\s,]+0\w*[\s,]+0\w*\s*\)$/.test(clip)

		return {
			kind: "picture",
			box,
			...picture,
			markup: (id, relationship) =>
				`<xdr:pic${pictureMacro(element)}><xdr:nvPicPr>${properties(element, id, "Image")}<xdr:cNvPicPr/></xdr:nvPicPr>` +
				`<xdr:blipFill><a:blip r:embed="${escapeAttribute(relationship)}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>` +
				`<xdr:spPr>${xfrm(box)}${preset("rect")}${graphic("draw:stroke") === undefined || graphic("draw:stroke") === "none" ? "" : lineOf(graphic, undefined)}</xdr:spPr></xdr:pic>`,
			cropped
		}
	}

	const textBox = childNamed(element, "draw:text-box")

	if (textBox === undefined) return { kind: "none", why: "frame" }

	const box = boxOf(element)

	if (box === null) return { kind: "none", why: "text box without a size" }

	const { graphic, text } = graphicOf(resolver, element)
	const anchor = VERTICAL_ALIGN[graphic("draw:textarea-vertical-align") ?? "top"] ?? "t"

	return {
		kind: "shape",
		box,
		markup: id =>
			shapeMarkup(
				element,
				id,
				box,
				preset("rect"),
				`${fillOf(graphic, undefined)}${lineOf(graphic, undefined)}`,
				textBody(textBox, resolver, text, "l", anchor) || "<xdr:txBody><a:bodyPr/><a:lstStyle/><a:p/></xdr:txBody>",
				true
			)
	}
}

function modifiersOf(geometry: OdfElement): number[] {
	return (geometry.attributes.get("draw:modifiers") ?? "")
		.trim()
		.split(/[\s,]+/u)
		.filter(item => item !== "")
		.map(Number)
}

// A shape (draw:custom-shape of a type DrawingML has, draw:rect, draw:ellipse, draw:circle) as an sp of that preset.
function shape(element: OdfElement, resolver: OdfStyleResolver | undefined): OdsDrawingTranslation {
	let name = "rect"
	let guides: readonly { readonly name: string; readonly formula: string }[] = []
	let flipH = false
	let flipV = false

	if (element.name === "draw:ellipse" || element.name === "draw:circle") {
		if (element.attributes.has("draw:kind") && element.attributes.get("draw:kind") !== "full") return { kind: "none", why: "arc" }

		name = "ellipse"
	} else if (element.name === "draw:rect") {
		name = element.attributes.has("draw:corner-radius") ? "roundRect" : "rect"
	} else {
		const geometry = childNamed(element, "draw:enhanced-geometry")
		const type = geometry?.attributes.get("draw:type")
		const w = length(element, "svg:width") ?? 0
		const h = length(element, "svg:height") ?? 0
		const found = geometry === undefined || type === undefined ? undefined : presetOfOdfType(type, modifiersOf(geometry), w, h)

		if (found === undefined || geometry === undefined) return { kind: "none", why: `shape ${type ?? "outline"}` }

		name = found.preset
		guides = found.guides
		flipH = geometry.attributes.get("draw:mirror-horizontal") === "true"
		flipV = (geometry.attributes.get("draw:mirror-vertical") === "true") !== found.invertsV
	}

	const box = boxOf(element, flipH, flipV)

	if (box === null) return { kind: "none", why: "shape without a size" }

	const { graphic, text } = graphicOf(resolver, element)
	const anchor = VERTICAL_ALIGN[graphic("draw:textarea-vertical-align") ?? "middle"] ?? "ctr"

	return {
		kind: "shape",
		box,
		markup: id =>
			shapeMarkup(
				element,
				id,
				box,
				preset(name, guides),
				`${fillOf(graphic, SHAPE_FILL)}${lineOf(graphic, SHAPE_LINE)}`,
				textBody(element, resolver, text, "ctr", anchor),
				false
			)
	}
}

function line(element: OdfElement, resolver: OdfStyleResolver | undefined): OdsDrawingTranslation {
	const box = lineBox(element)

	if (box === null) return { kind: "none", why: "line without a place" }

	const { graphic } = graphicOf(resolver, element)

	return {
		kind: "shape",
		box,
		markup: id =>
			`<xdr:cxnSp macro="${macroAttribute(element)}"><xdr:nvCxnSpPr>${properties(element, id, "Line")}<xdr:cNvCxnSpPr/></xdr:nvCxnSpPr>` +
			`<xdr:spPr>${xfrm(box)}${preset("line")}${lineOf(graphic, SHAPE_LINE)}</xdr:spPr></xdr:cxnSp>`
	}
}

// A push button of a sheet's form (form:button) bound to a Basic procedure of this document by its action.
export interface OdsFormButton {
	readonly label: string
	// The form:performaction binding's target, as written.
	readonly macro: string
}

// A push button's face as LibreOffice draws one by default: a light grey face, a grey edge and its label in black.
const BUTTON_FACE = "e6e6e6"
const BUTTON_EDGE = "808080"
const BUTTON_TEXT = "000000"

// The push buttons of a sheet's office:forms bound to a Basic procedure of this document (form:performaction), by the
// id a draw:control names them by (xml:id, and form:id that older files write). Nested forms are walked; the tree is
// bounded in depth (readElement), so the walk is too.
export function formButtons(forms: OdfElement): Map<string, OdsFormButton> {
	const out = new Map<string, OdsFormButton>()
	const walk = (element: OdfElement): void => {
		for (const child of element.children) {
			if (child.name === "form:form") {
				walk(child)

				continue
			}

			if (child.name !== "form:button") continue

			const macro = basicBinding(child, "form:performaction")

			if (macro === "") continue

			const button = { label: child.attributes.get("form:label") ?? "", macro }

			for (const id of [child.attributes.get("xml:id"), child.attributes.get("form:id")]) {
				if (id !== undefined && id !== "" && !out.has(id)) out.set(id, button)
			}
		}
	}

	walk(forms)

	return out
}

// A draw:control showing one of `buttons` as a button face carrying its binding; any other control is named.
function control(element: OdfElement, buttons: ReadonlyMap<string, OdsFormButton> | undefined): OdsDrawingTranslation {
	const id = element.attributes.get("draw:control")
	const button = id === undefined ? undefined : buttons?.get(id)

	if (button === undefined) return { kind: "none", why: "control" }

	const box = boxOf(element)

	if (box === null) return { kind: "none", why: "control without a size" }

	const label =
		button.label === "" ? "" : `<a:r><a:rPr lang="en-US">${solid(BUTTON_TEXT)}</a:rPr><a:t>${escapeText(button.label)}</a:t></a:r>`

	return {
		kind: "shape",
		box,
		markup: objectId =>
			shapeMarkup(
				element,
				objectId,
				box,
				preset("rect"),
				`${solid(BUTTON_FACE)}<a:ln w="${String(HAIRLINE)}">${solid(BUTTON_EDGE)}</a:ln>`,
				`<xdr:txBody><a:bodyPr wrap="square" rtlCol="0" anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/>${label}</a:p></xdr:txBody>`,
				false,
				escapeAttribute(button.macro)
			)
	}
}

// One object of a sheet as a DrawingML object; `has` tells whether the package holds a path, `buttons` the sheet's
// form buttons a draw:control may show.
export function translateDrawing(
	element: OdfElement,
	resolver: OdfStyleResolver | undefined,
	has: (path: string) => boolean,
	buttons?: ReadonlyMap<string, OdsFormButton>
): OdsDrawingTranslation {
	switch (element.name) {
		case "draw:control":
			return control(element, buttons)
		case "draw:frame":
			return frame(element, resolver, has)
		case "draw:custom-shape":
		case "draw:rect":
		case "draw:ellipse":
		case "draw:circle":
			return shape(element, resolver)
		case "draw:line":
			return line(element, resolver)
		default:
			return { kind: "none", why: element.name.replace(/^draw:/, "") }
	}
}
