import type { DocxPackage } from "../../docx/package"
import { DEFAULT_COLOR_SCHEME_MAPPING, parseTheme } from "../../docx/theme/index"
import { drawingTheme, type DrawingTheme } from "../../drawingml/color"
import { isHidden } from "../../drawingml/nonVisual"
import { D, MIN_LINE_END_BASE, drawingReader } from "../../drawingml/reader"
import { scaledMember } from "../../drawingml/unturnedBox"
import { odfCustomAttributes } from "../../odf/presetShapes"
import { cmLength, ShapeStyles, ShapeWriter, type Box } from "../../ods/convert/shapes"
import { presentationChartObject } from "../../odp/write/chartObject"
import { boxAttributes } from "../../odp/write/emit/shape"
import { OpcError, ZipError, type Slicing } from "../../opc/index"
import { escapeAttribute, XmlError, type XmlDocument } from "../../xml/index"
import { customGeometry } from "../presentation/pptxServices"
import type { LoweredIds } from "./lower"

// Shapes, groups, drawing canvases, charts and SmartArt of a .docx as OpenDocument text drawing shapes (ODF 1.3 Part 3
// §10.3): each shape as the sheet converter's shape writer draws one (a draw:custom-shape of its outline, a draw:line
// for a straight line or connector, its fill and outline as a graphic style), its text written into it, a custom
// outline as its paths (§19.145 draw:enhanced-path), its line ends as markers (§16.40 draw:marker); a group or canvas
// as a draw:g of its members placed in the group's child space (pictures as draw:frame holding draw:image); a chart as
// a draw:frame holding a draw:object (§10.4.6), a chart document of its own ("Object N/"); a SmartArt diagram as a
// draw:g of the drawing Office caches beside its data (dsp:drawing). A shape anchored in the text carries its anchor,
// wrapping and position in a graphic style of its own derived from the shape's. What has no form is counted.

// What the converter writes a drawing with.
export interface DrawingHost {
	// An automatic graphic style of the stream being written.
	style(attributes: string, properties: string): string
	// A lowered w:txbxContent's blocks as paragraphs a shape holds.
	text(document: XmlDocument, content: number): string
	// The package path of a lowered picture id; undefined for none.
	picture(id: string): string | undefined
	lose(count?: number): void
}

// Where a drawing anchored in the text goes: its start tag's anchor and position attributes, its anchoring graphic
// properties (wrapping, position, distances), its box (EMU) and its title and description.
export interface DrawingPlacement {
	readonly anchor: string
	readonly position: string
	readonly graphic: ReadonlyMap<string, string>
	readonly box: Box
	readonly titled: string
}

// DrawingML line ends (ST_LineEndType) as markers, their tip at the top of the view box.
const MARKERS: Readonly<Record<string, { readonly viewBox: string; readonly d: string }>> = {
	triangle: { viewBox: "0 0 20 30", d: "M10 0l-10 30h20z" },
	stealth: { viewBox: "0 0 20 30", d: "M10 0l-10 30 10-8 10 8z" },
	diamond: { viewBox: "0 0 20 20", d: "M10 0l10 10-10 10-10-10z" },
	oval: { viewBox: "0 0 20 20", d: "M10 0c5.52 0 10 4.48 10 10s-4.48 10-10 10-10-4.48-10-10 4.48-10 10-10z" },
	arrow: { viewBox: "0 0 20 30", d: "M10 0l10 27-3 3-7-19-7 19-3-3z" }
}
// ST_LineEndWidth as multiples of the line's width.
const END_WIDTHS: Readonly<Record<string, number>> = { sm: 2, med: 3, lg: 5 }
// A shape writer's element: its name (group 1) and style (group 2).
const SHAPE_START = /^<draw:(custom-shape|line) draw:style-name="([^"]*)"/u
const ENHANCED_GEOMETRY = /<draw:enhanced-geometry[^>]*\/>/u
const MAX_DEPTH = 32
// The names the shape writer gives the common styles it writes (graphic, paragraph and text): another office:styles
// entry must not take one.
export const SHAPE_STYLE_NAME = /^Shape[PT]?\d+$/u

function markerName(type: string): string {
	return `Line_20_end_20_${type}`
}

// Graphic properties as attributes, sorted by name.
export function graphicAttributes(graphic: ReadonlyMap<string, string>): string {
	return [...graphic]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`)
		.join("")
}

function child(document: XmlDocument, node: number, local: string): number {
	for (let at = node < 0 ? -1 : document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at))
		if (document.localName(at) === local) return at

	return -1
}

function number(document: XmlDocument, node: number, name: string, fallback: number): number {
	const value = Number(node < 0 ? Number.NaN : (document.attribute(node, name) ?? Number.NaN))

	return Number.isFinite(value) ? value : fallback
}

function isTrue(value: string | undefined): boolean {
	return value === "1" || value === "true"
}

function isDocumentError(error: unknown): boolean {
	return error instanceof XmlError || error instanceof OpcError || error instanceof ZipError
}

// A member's xfrm: under its spPr or grpSpPr, else its own (a chart's or diagram's).
function memberXfrm(document: XmlDocument, node: number): number {
	const own = child(document, node, "xfrm")

	if (own >= 0) return own

	return child(document, child(document, node, document.localName(node) === "grpSp" ? "grpSpPr" : "spPr"), "xfrm")
}

// A chart part or SmartArt drawing read (undefined for one that could not be), held until the frames lowered showing
// it are written.
interface Held {
	readonly document: XmlDocument | undefined
	uses: number
}

export class OdtDrawings {
	private theme: DrawingTheme | undefined
	// The package's theme part as the converter read it, until a drawing needs its colours.
	private themeDocument: XmlDocument | undefined
	private readonly shapeStyles = new ShapeStyles()
	private readonly markers = new Set<string>()
	// Chart parts, and SmartArt drawings by data part.
	private readonly charts = new Map<string, Held>()
	private readonly diagrams = new Map<string, Held>()
	// What a chart or diagram wrote, by part and size (a story written again, such as a header each master page holds
	// a copy of, writes it again): a chart's object, a diagram's shapes, and what each lost.
	private readonly chartsWritten = new Map<string, { readonly path: string; readonly lost: boolean }>()
	private readonly diagramsWritten = new Map<string, { readonly markup: string; readonly lost: number }>()
	// Objects written (charts, and the converter's formulas): their directory, content.xml, media type and replacement
	// image (an SVG, at ObjectReplacements/ under the object's name).
	readonly objects: {
		readonly path: string
		readonly content: Uint8Array
		readonly mediaType: string
		readonly replacement?: Uint8Array
	}[] = []

	// The package's theme part, read for the drawings' colours when one is drawn.
	useTheme(document: XmlDocument | undefined): void {
		this.themeDocument = document
	}

	// The theme the drawings and text boxes take their colours from, read once.
	colors(pkg: DocxPackage): DrawingTheme {
		if (this.theme === undefined) {
			const document = this.themeDocument
			const theme = document === undefined ? undefined : parseTheme(document)
			const mapping = pkg.settings.colorSchemeMapping ?? DEFAULT_COLOR_SCHEME_MAPPING

			this.theme = drawingTheme(document, name => theme?.schemeColor(name, mapping))
			this.themeDocument = undefined
		}

		return this.theme
	}

	// Reads what the drawings lowered since the last call need: the theme (once), their charts and SmartArt drawings.
	async read(pkg: DocxPackage, ids: LoweredIds, slicing?: Slicing): Promise<void> {
		if (!ids.drawn) return

		this.colors(pkg)

		for (const [part, uses] of ids.charts) {
			const held = this.charts.get(part)

			if (held === undefined) this.charts.set(part, { document: await this.xml(pkg, part, slicing), uses })
			else held.uses += uses
		}

		ids.charts.clear()

		for (const [data, { links, uses }] of ids.diagrams) {
			const held = this.diagrams.get(data)

			if (held !== undefined) {
				held.uses += uses

				continue
			}

			const model = await this.xml(pkg, data, slicing)
			let drawing: XmlDocument | undefined

			for (let node = 0; model !== undefined && node < model.count; node++) {
				if (model.localName(node) !== "dataModelExt") continue

				const relId = model.attribute(node, "relId")
				const target = relId === undefined ? undefined : links.relationship(relId)

				if (target !== undefined && !target.external) drawing = await this.xml(pkg, target.target, slicing)

				break
			}

			this.diagrams.set(data, { document: drawing, uses })
		}

		ids.diagrams.clear()
	}

	private async xml(pkg: DocxPackage, part: string, slicing: Slicing | undefined): Promise<XmlDocument | undefined> {
		if (!pkg.has(part)) return undefined

		try {
			return await pkg.xml(part, slicing)
		} catch (error) {
			if (isDocumentError(error)) return undefined

			throw error
		} finally {
			pkg.release(part)
		}
	}

	// The common styles the drawings name, for office:styles: the shapes' graphic, paragraph and text styles, the
	// markers of their line ends.
	stylesMarkup(): string {
		let out = this.shapeStyles.styles

		for (const type of this.markers) {
			const marker = MARKERS[type]

			if (marker !== undefined)
				out += `<draw:marker draw:name="${markerName(type)}" svg:viewBox="${marker.viewBox}" svg:d="${marker.d}"/>`
		}

		return out
	}

	// A lowered drawing (a:sp, a:cxnSp, a:grpSp, a:chart or a:diagram, `node`) anchored in the text; "" (counted) when
	// nothing of it can be written.
	write(document: XmlDocument, node: number, placement: DrawingPlacement, host: DrawingHost): string {
		const theme = this.theme ?? drawingTheme(undefined, () => undefined)

		this.theme = theme

		const local = document.localName(node)
		const anchored = (): string => {
			const style = host.style("", `<style:graphic-properties${graphicAttributes(placement.graphic)}/>`)

			return ` draw:style-name="${escapeAttribute(style)}"${placement.anchor}`
		}
		let markup: string

		switch (local) {
			case "sp":
			case "cxnSp":
				markup = this.shape(document, node, placement.box, host, placement)
				break
			case "grpSp":
				markup = this.group(document, node, placement.box, host, 0)
				markup = markup === "" ? "" : `<draw:g${anchored()}>${placement.titled}${markup}</draw:g>`
				break
			case "chart":
				markup = this.chart(document, node, placement.box, host, `${anchored()}${placement.position}`, placement.titled)
				break
			case "diagram":
				markup = this.diagram(document, node, placement.box, host)
				markup = markup === "" ? "" : `<draw:g${anchored()}>${placement.titled}${markup}</draw:g>`
				break
			default:
				markup = ""
		}

		if (markup === "") host.lose()

		return markup
	}

	// A shape as the shape writer draws it in `box`, its text, custom outline and line ends written into it; with
	// `placement`, anchored in the text.
	private shape(document: XmlDocument, node: number, box: Box, host: DrawingHost, placement?: DrawingPlacement): string {
		const theme = this.theme as DrawingTheme
		const reader = drawingReader(document)
		const writer = new ShapeWriter(document, reader, theme, this.shapeStyles)
		const written = writer.shape(node, box, null, "")
		const start = SHAPE_START.exec(written)

		host.lose(writer.lost)

		if (start === null) return written

		const kind = start[1] ?? ""
		const parent = start[2] ?? ""
		const own = new Map<string, string>(placement?.graphic ?? [])
		const spPr = child(document, node, "spPr")
		const xfrm = child(document, spPr, "xfrm")
		const content = child(document, node, "txbxContent")
		let text = ""
		let textProperties = ""
		let markup = written

		if (content >= 0 && kind === "custom-shape") {
			const body = child(document, node, "bodyPr")
			const anchor = document.attribute(body, "anchor") ?? "t"
			const color = writer.fontColor(child(document, node, "style"))

			own.set("draw:textarea-vertical-align", anchor === "ctr" ? "middle" : anchor === "b" ? "bottom" : "top")
			own.set("draw:auto-grow-height", "false")
			own.set("draw:auto-grow-width", "false")
			own.set("fo:wrap-option", document.attribute(body, "wrap") === "none" ? "no-wrap" : "wrap")

			for (const [side, attribute, fallback] of [
				["left", "lIns", 91_440],
				["right", "rIns", 91_440],
				["top", "tIns", 45_720],
				["bottom", "bIns", 45_720]
			] as const)
				own.set(`fo:padding-${side}`, cmLength(number(document, body, attribute, fallback)))

			// The style's font colour (a:fontRef) is the text's own unless a run says otherwise.
			if (color !== undefined) textProperties = `<style:text-properties fo:color="${color}"/>`

			text = host.text(document, content)
		}

		// Line ends as markers, sized in multiples of the line's width (2 pt at least).
		const ends = child(document, node, "lineEnds")
		const width = Math.max(writer.lineWidth(spPr, child(document, node, "style")), MIN_LINE_END_BASE)

		for (let end = ends < 0 ? -1 : document.firstChildElement(ends); end >= 0; end = document.nextSiblingElement(end)) {
			const type = document.attribute(end, "type") ?? "none"
			const side = document.localName(end) === "headEnd" ? "start" : "end"

			if (type === "none") continue
			if (MARKERS[type] === undefined) {
				host.lose()
				continue
			}

			this.markers.add(type)
			own.set(`draw:marker-${side}`, markerName(type))
			own.set(`draw:marker-${side}-width`, cmLength(width * (END_WIDTHS[document.attribute(end, "w") ?? "med"] ?? 3)))
		}

		// A custom outline: its paths for the box, in place of the rectangle the shape writer drew.
		const custom = child(document, node, "custGeom")

		if (custom >= 0 && kind === "custom-shape") {
			const outline = customGeometry(reader, custom, box)

			if (outline.kind === "custom" && outline.paths.length > 0) {
				const attributes = odfCustomAttributes(outline.paths, outline.textRect, {
					cx: box.cx,
					cy: box.cy,
					flipH: isTrue(document.attribute(xfrm, "flipH")),
					flipV: isTrue(document.attribute(xfrm, "flipV"))
				})

				markup = markup.replace(
					ENHANCED_GEOMETRY,
					() => `<draw:enhanced-geometry${attributes.map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`).join("")}/>`
				)
			} else host.lose()
		}

		const style =
			own.size === 0 && textProperties === ""
				? parent
				: host.style(
						` style:parent-style-name="${escapeAttribute(parent)}"`,
						`<style:graphic-properties${graphicAttributes(own)}/>${textProperties}`
					)
		const head = `<draw:${kind} draw:style-name="${escapeAttribute(style)}"${placement === undefined ? "" : placement.anchor}`

		markup = `${head}${markup.slice(start[0].length)}`

		// Title and description first, the text before the outline.
		const close = markup.indexOf(">")

		if (placement !== undefined && placement.titled !== "" && close >= 0)
			markup = `${markup.slice(0, close + 1)}${placement.titled}${markup.slice(close + 1)}`

		if (text !== "") {
			const at = markup.indexOf("<draw:enhanced-geometry")

			if (at >= 0) markup = `${markup.slice(0, at)}${text}${markup.slice(at)}`
		}

		return markup
	}

	// A group's members placed in `box` through its child space (a:chOff, a:chExt; a canvas has none: its members are
	// in the box's own space). A turned or mirrored group's members are placed unturned, counted.
	private group(document: XmlDocument, node: number, box: Box, host: DrawingHost, depth: number): string {
		if (depth >= MAX_DEPTH) {
			host.lose()

			return ""
		}

		const xfrm = child(document, child(document, node, "grpSpPr"), "xfrm")
		const chOff = child(document, xfrm, "chOff")
		const chExt = child(document, xfrm, "chExt")
		const ox = number(document, chOff, "x", 0)
		const oy = number(document, chOff, "y", 0)
		const sx = chExt < 0 ? 1 : box.cx / Math.max(1, number(document, chExt, "cx", box.cx))
		const sy = chExt < 0 ? 1 : box.cy / Math.max(1, number(document, chExt, "cy", box.cy))

		if (
			number(document, xfrm, "rot", 0) !== 0 ||
			isTrue(document.attribute(xfrm, "flipH")) ||
			isTrue(document.attribute(xfrm, "flipV"))
		)
			host.lose()

		let out = ""

		for (let member = document.firstChildElement(node); member >= 0; member = document.nextSiblingElement(member)) {
			const local = document.localName(member)

			if (local === "grpSpPr") continue

			const own = memberXfrm(document, member)
			const off = child(document, own, "off")
			const ext = child(document, own, "ext")
			const scaled = scaledMember(
				number(document, off, "x", 0) - ox,
				number(document, off, "y", 0) - oy,
				number(document, ext, "cx", 0),
				number(document, ext, "cy", 0),
				number(document, own, "rot", 0) / 60_000,
				sx,
				sy
			)
			const placed: Box = { ...scaled, x: box.x + scaled.x, y: box.y + scaled.y }
			let markup: string

			switch (local) {
				case "sp":
				case "cxnSp":
					markup = this.shape(document, member, placed, host)
					break
				case "grpSp":
					markup = this.group(document, member, placed, host, depth + 1)
					markup = markup === "" ? "" : `<draw:g>${markup}</draw:g>`
					break
				case "pic":
					markup = this.picture(document, member, placed, host)
					break
				case "chart":
					markup = this.chart(document, member, placed, host, this.at(placed), "")
					break
				case "diagram":
					markup = this.diagram(document, member, placed, host)
					markup = markup === "" ? "" : `<draw:g>${markup}</draw:g>`
					break
				default:
					markup = ""
			}

			if (markup === "") host.lose()

			out += markup
		}

		return out
	}

	private at(box: Box): string {
		return ` svg:x="${cmLength(box.x)}" svg:y="${cmLength(box.y)}"`
	}

	// A picture in a group: its flips as style:mirror, its turn as its unturned box turned about its centre
	// (draw:transform).
	private picture(document: XmlDocument, node: number, box: Box, host: DrawingHost): string {
		const path = host.picture(document.attribute(child(document, node, "blip"), "r:embed") ?? "")

		if (path === undefined) return ""

		const xfrm = memberXfrm(document, node)
		const flipH = isTrue(document.attribute(xfrm, "flipH"))
		const flipV = isTrue(document.attribute(xfrm, "flipV"))
		const turn = number(document, xfrm, "rot", 0)
		let start = ""
		let place = this.at(box)
		let transform = ""

		if (flipH || flipV) {
			const mirror = flipH && flipV ? "horizontal vertical" : flipH ? "horizontal" : "vertical"

			start = ` draw:style-name="${escapeAttribute(host.style("", `<style:graphic-properties style:mirror="${mirror}"/>`))}"`
		}

		if (turn % 21_600_000 !== 0) {
			const value = boxAttributes({ ...box, rot: turn, flipH: false, flipV: false }).find(
				attribute => attribute.name === "draw:transform"
			)?.value

			if (typeof value === "string") {
				place = ""
				transform = ` draw:transform="${escapeAttribute(value)}"`
			}
		}

		return `<draw:frame${start}${place} svg:width="${cmLength(box.cx)}" svg:height="${cmLength(box.cy)}"${transform}><draw:image xlink:href="${escapeAttribute(path)}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>`
	}

	// A chart as a frame holding its object; `start` the frame's style, anchor and position attributes.
	private chart(document: XmlDocument, node: number, box: Box, host: DrawingHost, start: string, titled: string): string {
		const part = document.attribute(node, "part") ?? ""
		const width = cmLength(box.cx)
		const height = cmLength(box.cy)
		const key = `${part}\u0000${width}\u0000${height}`
		const held = this.charts.get(part)
		let written = this.chartsWritten.get(key)

		// Each frame lowered showing the part releases it once, written or not.
		if (held !== undefined && --held.uses <= 0) this.charts.delete(part)

		if (written === undefined) {
			const object =
				held?.document === undefined ? undefined : presentationChartObject(held.document, this.theme as DrawingTheme, width, height)

			if (object === undefined) return ""

			written = { path: `Object ${String(this.objects.length + 1)}`, lost: object.lost }
			this.objects.push({ path: written.path, content: object.content, mediaType: "application/vnd.oasis.opendocument.chart" })
			this.chartsWritten.set(key, written)
		}

		if (written.lost) host.lose()

		return `<draw:frame${start} svg:width="${width}" svg:height="${height}"><draw:object xlink:href="./${escapeAttribute(written.path)}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>${titled}</draw:frame>`
	}

	// A SmartArt diagram's cached drawing (dsp:spTree, in the frame's own space) placed in `box`, as the shape writer
	// draws its shapes; "" when Office cached none.
	private diagram(document: XmlDocument, node: number, box: Box, host: DrawingHost): string {
		const data = document.attribute(node, "data") ?? ""
		const key = `${data}\u0000${String(box.x)}\u0000${String(box.y)}\u0000${String(box.cx)}\u0000${String(box.cy)}`
		const held = this.diagrams.get(data)
		let written = this.diagramsWritten.get(key)

		// Each frame lowered showing the part releases it once, written or not.
		if (held !== undefined && --held.uses <= 0) this.diagrams.delete(data)

		if (written === undefined) {
			if (held?.document === undefined) return ""

			written = this.diagramShapes(held.document, box)
			this.diagramsWritten.set(key, written)
		}

		host.lose(written.lost)

		return written.markup
	}

	private diagramShapes(drawing: XmlDocument, box: Box): { readonly markup: string; readonly lost: number } {
		const reader = drawingReader(drawing)
		const root = drawing.documentElement()
		const tree = reader.is(root, D.Dsp, "drawing") ? reader.child(root, D.Dsp, "spTree") : -1
		const writer = new ShapeWriter(drawing, reader, this.theme as DrawingTheme, this.shapeStyles)
		let out = ""

		for (let member = tree < 0 ? -1 : drawing.firstChildElement(tree); member >= 0; member = drawing.nextSiblingElement(member)) {
			const local = drawing.localName(member)

			if (local !== "sp" && local !== "cxnSp" && local !== "grpSp") continue

			if (isHidden(drawing, member)) {
				writer.lost++

				continue
			}

			const xfrm = memberXfrm(drawing, member)
			const off = child(drawing, xfrm, "off")
			const ext = child(drawing, xfrm, "ext")

			out += writer.shape(
				member,
				{
					x: box.x + number(drawing, off, "x", 0),
					y: box.y + number(drawing, off, "y", 0),
					cx: number(drawing, ext, "cx", 0),
					cy: number(drawing, ext, "cy", 0)
				},
				null,
				""
			)
		}

		return { markup: out, lost: writer.lost }
	}
}
