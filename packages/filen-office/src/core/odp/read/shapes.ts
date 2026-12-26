import { groupBounds } from "../../presentation/groupBounds"
import { connectorEnds, nearestSite, odfGluePoint, shownShapes } from "../../presentation/connectors"
import {
	NO_PROPERTIES,
	parseAngle,
	parseLength,
	parsePercent,
	type OdfListStyle,
	type OdfProperties,
	type StyleScope
} from "../../odf/index"
import {
	ELLIPSE_VIEW_BOX,
	GeometryError,
	HMM_PER_PT,
	drawingPath,
	enhancedOutline,
	partialEllipse,
	pointsPath,
	svgPath,
	viewBoxOf,
	type Evaluator,
	type SubPath,
	type ViewBox
} from "../../odt/geometry"
import type { PictureAdjust } from "../../presentation/edit/ops"
import { tooDeep, tooLarge } from "../../presentation/refusal"
import {
	PATH_CLOSE,
	PATH_CUBIC,
	PATH_LINE,
	PATH_MOVE,
	type Action,
	type ConnectionEnd,
	type CustomPath,
	type FillProps,
	type FrameRef,
	type Geometry,
	type LineProps,
	type ListStyle,
	type MediaRef,
	type PlaceholderType,
	type ShapeLocks,
	type ShapeNode,
	type ShapePropsEdit,
	type TableCell,
	type TableCellProps,
	type TableModel,
	type TableRow,
	type Xfrm
} from "../../presentation/model"
import { NodeKind } from "../../xml/index"
import { equationText } from "../../presentation/math"
import { cornerRadiusGuides, presetOfOdfType } from "../../odf/presetShapes"
import { canonicalEventName } from "../../odf/tree"
import { decompose, transformMatrix, type Matrix } from "../../odf/transform"
import { readScene } from "../../metafile/dr3d"
import { own } from "../../tables"
import { overlay, type Fragment, type OdpContext } from "./context"
import { EMU_PER_PT, bodyPrOf, effectsOf, fillOf, lineOf, packagePart, srgb } from "./fills"
import { asianSizeOf, embeddedListStyle, levelStyle, hrefAction, listStyleOf, readTextBody, type TextScope } from "./text"

// The shapes of a drawing page, master page or notes page (ODF 1.3 Part 3 §10.3 frames, §10.4 shapes, §10.5
// custom shapes, §10.9 groups) as the model's shape nodes, back to front. Positions and sizes become EMU boxes:
// svg:x/y/width/height, then draw:transform (§19.229: its transforms are applied in the order written, LibreOffice's
// "rotate (a) translate (x y)" turns the box about its corner, then places it) taken apart into DrawingML's offset,
// extent and clockwise rotation about the centre. Custom geometry (enhanced paths, SVG paths, points) is evaluated
// by the ODT engine's geometry (core/odt/geometry.ts) into custom paths.
//
// Placeholder boxes (§19.431 presentation:user-transformed): "false" takes the master's presentation shape of the
// same class (where ODF is explicit, ODF wins); absent, the shape's own box when it writes one, else the master's.
// Measured over UNO on the frozen corpus: of 108 presentation shapes without the attribute whose own box differs from
// their master's, LibreOffice 7.5 places 102 at their own box; the 6 others (one deck's titles, own width wider than
// the slide) keep the master's width. No corpus file writes "false".

export const CLASS_TYPES: Readonly<Record<string, PlaceholderType>> = {
	title: "title",
	outline: "body",
	subtitle: "subTitle",
	graphic: "pic",
	object: "obj",
	chart: "chart",
	table: "tbl",
	orgchart: "dgm",
	page: "sldImg",
	notes: "body",
	header: "hdr",
	footer: "ftr",
	"date-time": "dt",
	"page-number": "sldNum",
	handout: "sldImg"
}

const MAX_GROUP_DEPTH = 128

// What the shapes of one page are read with.
export interface ShapeScope {
	readonly fragment: Fragment
	readonly text: Omit<TextScope, "fragment" | "listStyle">
	// The master's presentation shapes by class (their boxes, for placeholders that do not place themselves).
	readonly masterBoxes: ReadonlyMap<string, Xfrm>
	// Allocates the page's shape ids (unique per page).
	nextId(): number
	// Pictures and objects the shapes name, read ahead before the page renders.
	readonly images: Set<string>
	readonly charts: Set<string>
	// Pictures cut by fo:clip (§20.180: top, right, bottom, left of the picture's own size), made fractions once the
	// picture's size is read.
	readonly clips: { readonly shape: ShapeNode; readonly part: string; readonly clip: readonly [number, number, number, number] }[]
	// A shape kept in the source the reader did not model (a form control); counted for the report.
	unread: number
	// The master page whose presentation styles the page's presentation objects use (its style:name).
	readonly masterName?: string
}

interface Box {
	x: number
	y: number
	w: number
	h: number
}

export { transformCalls, transformMatrix } from "../../odf/transform"

// LibreOffice mirrors a custom shape (draw:mirror-*) after its draw:transform turns it, DrawingML before: under one
// mirror the box's turn reads the other way (LibreOffice's pptx import writes a flipped group's members so).
function turnedBack(xfrm: Xfrm, oneMirror: boolean): Xfrm {
	return oneMirror && xfrm.rot !== 0 ? { ...xfrm, rot: (21_600_000 - xfrm.rot) % 21_600_000 } : xfrm
}

// An EMU box from a box in points and an optional transform: DrawingML's offset and extent of the unrotated box and
// its clockwise rotation about the centre.
export function xfrmOf(box: Box, matrix: Matrix | undefined, flipH = false, flipV = false): Xfrm {
	if (matrix === undefined) {
		return {
			x: Math.round(box.x * EMU_PER_PT),
			y: Math.round(box.y * EMU_PER_PT),
			cx: Math.round(Math.max(0, box.w) * EMU_PER_PT),
			cy: Math.round(Math.max(0, box.h) * EMU_PER_PT),
			rot: 0,
			flipH,
			flipV
		}
	}

	const parts = decompose(box, matrix)

	return {
		x: Math.round(parts.x * EMU_PER_PT),
		y: Math.round(parts.y * EMU_PER_PT),
		cx: Math.round(Math.max(0, parts.w) * EMU_PER_PT),
		cy: Math.round(Math.max(0, parts.h) * EMU_PER_PT),
		rot: Math.round(parts.degrees * 60_000) % 21_600_000,
		flipH,
		flipV: parts.mirrored !== flipV
	}
}

function boxOf(attributes: ReadonlyMap<string, string>): Box {
	return {
		x: parseLength(attributes.get("svg:x")) ?? 0,
		y: parseLength(attributes.get("svg:y")) ?? 0,
		w: parseLength(attributes.get("svg:width")) ?? 0,
		h: parseLength(attributes.get("svg:height")) ?? 0
	}
}

// Evaluated sub-paths in a view box as the model's custom paths (integer path spaces of at most 100,000).
function customPaths(context: OdpContext, paths: readonly SubPath[], viewBox: ViewBox): CustomPath[] {
	const scale = 100_000 / Math.max(viewBox.width, viewBox.height, 1e-9)
	const w = Math.max(1, Math.round(viewBox.width * scale))
	const h = Math.max(1, Math.round(viewBox.height * scale))
	const out: CustomPath[] = []
	let total = 0

	for (const path of paths) {
		if (path.segments.length === 0) continue

		const commands: number[] = []
		const coords: number[] = []
		const point = (x: number, y: number): void => {
			const px = (x - viewBox.left) * scale
			const py = (y - viewBox.top) * scale

			coords.push(Number.isFinite(px) ? px : 0, Number.isFinite(py) ? py : 0)
		}

		for (const segment of path.segments) {
			switch (segment.kind) {
				case "M":
					commands.push(PATH_MOVE)
					point(segment.x, segment.y)
					break
				case "L":
					commands.push(PATH_LINE)
					point(segment.x, segment.y)
					break
				case "C":
					commands.push(PATH_CUBIC)
					point(segment.x1, segment.y1)
					point(segment.x2, segment.y2)
					point(segment.x, segment.y)
					break
				case "Z":
					commands.push(PATH_CLOSE)
			}
		}

		total += commands.length

		if (total > context.budgets.pathCommandsPerShape) tooLarge("path commands in a shape", context.budgets.pathCommandsPerShape)

		out.push({
			w,
			h,
			fill: path.fill ? "norm" : "none",
			stroke: path.stroke,
			extrusionOk: false,
			commands: Uint8Array.from(commands),
			coords: Float64Array.from(coords)
		})
	}

	return out
}

// The bounds of sub-paths' points (control points too) united with a rectangle.
function pathBounds(
	paths: readonly SubPath[],
	start: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }
): ViewBox {
	let { left, top, right, bottom } = start
	const add = (x: number, y: number): void => {
		if (!Number.isFinite(x) || !Number.isFinite(y)) return
		if (x < left) left = x
		if (x > right) right = x
		if (y < top) top = y
		if (y > bottom) bottom = y
	}

	for (const path of paths) {
		for (const segment of path.segments) {
			if (segment.kind === "Z") continue
			if (segment.kind === "C") {
				add(segment.x1, segment.y1)
				add(segment.x2, segment.y2)
			}

			add(segment.x, segment.y)
		}
	}

	return { left, top, width: right - left, height: bottom - top }
}

// Custom paths mirrored within their own spaces (a box's flips mirror them back).
function mirroredPaths(paths: CustomPath[], flipH: boolean, flipV: boolean): CustomPath[] {
	if (!flipH && !flipV) return paths

	return paths.map(path => {
		const coords = Float64Array.from(path.coords)

		for (let k = 0; k + 1 < coords.length; k += 2) {
			if (flipH) coords[k] = path.w - (coords[k] ?? 0)
			if (flipV) coords[k + 1] = path.h - (coords[k + 1] ?? 0)
		}

		return { ...path, coords }
	})
}

const MAX_POLYGON_CORNERS = 1000

// draw:regular-polygon (ODF 1.3 Part 3): draw:corners vertices evenly round a centre, the first straight up, the
// outline's bounds filling the shape's box. Concave (draw:concave), a star: an inner vertex between each two, its
// radius shortened by draw:sharpness (absent, half the radius).
function regularPolygon(corners: number, concave: boolean, sharpness: number | undefined): { path: SubPath; bounds: ViewBox } {
	const n = Number.isFinite(corners) ? Math.min(MAX_POLYGON_CORNERS, Math.max(3, Math.round(corners))) : 5
	const inner = 1 - Math.min(100, Math.max(0, sharpness ?? 50)) / 100
	const count = concave ? 2 * n : n
	const segments: SubPath["segments"] = []

	for (let k = 0; k < count; k++) {
		const angle = (k * 2 * Math.PI) / count
		const radius = concave && k % 2 === 1 ? inner : 1

		segments.push({ kind: k === 0 ? "M" : "L", x: radius * Math.sin(angle), y: -radius * Math.cos(angle) })
	}

	segments.push({ kind: "Z" })

	const path: SubPath = { segments, fill: true, stroke: true }

	return { path, bounds: pathBounds([path], { left: 0, top: -1, right: 0, bottom: -1 }) }
}

const RECT: Geometry = { kind: "preset", preset: "rect", guides: [] }

interface ShapeStyle {
	readonly graphic: OdfProperties
	readonly paragraph: OdfProperties
	readonly text: OdfProperties
}

// The master's presentation style a class of presentation object uses ("<master>-title", "-subtitle", "-outline1",
// "-notes"; LibreOffice's names, §16.4).
const CLASS_STYLES: Readonly<Record<string, string>> = { title: "title", subtitle: "subtitle", outline: "outline1", notes: "notes" }

export function masterStyleOf(context: OdpContext, master: string | undefined, presentationClass: string | undefined): string | undefined {
	const suffix = presentationClass === undefined ? undefined : own(CLASS_STYLES, presentationClass)

	if (suffix === undefined) return undefined

	// A master without styles of its own (a file that names styles it does not write) takes LibreOffice's default
	// master's, else the first master's that has them.
	const candidates = [
		...(master === undefined ? [] : [`${master}-${suffix}`]),
		`Default-${suffix}`,
		...context.sheet.masterOrder.map(name => `${name}-${suffix}`)
	]

	return candidates.find(name => context.hasPresentationStyle(name))
}

// The master whose style sheet a presentation object uses: the one whose class style ("<master>-title"…) its
// presentation style derives from, else its page's. LibreOffice reads an object whose style derives from another
// master's class style (a page moved onto another master without its objects restyled) with that style alone: the
// page master's class style adds nothing under it.
function objectMaster(
	context: OdpContext,
	presentation: string | undefined,
	scope: Fragment["scope"],
	presentationClass: string | undefined,
	page: string | undefined
): string | undefined {
	const suffix = presentationClass === undefined ? undefined : own(CLASS_STYLES, presentationClass)

	if (suffix === undefined || presentation === undefined) return page

	for (const style of context.resolver.resolve("presentation", presentation, scope).chain) {
		if (style.automatic || style.isDefault || !style.name.endsWith(`-${suffix}`)) continue

		const master = style.name.slice(0, -suffix.length - 1)

		if (master !== page && context.sheet.masterPages.has(master)) return master
	}

	return page
}

function styleOf(context: OdpContext, fragment: Fragment, attributes: ReadonlyMap<string, string>, base: string | undefined): ShapeStyle {
	const graphic = attributes.get("draw:style-name")
	const presentation = attributes.get("presentation:style-name")
	const scope = fragment.scope
	const presentationClass = attributes.get("presentation:class")
	const classObject =
		presentationClass !== undefined && own(CLASS_STYLES, presentationClass) !== undefined ? presentationClass : undefined

	return {
		graphic: overlay(
			context.shapeProperties(graphic, presentation, scope, "graphic", base, classObject),
			context.shapeProperties(graphic, presentation, scope, "loext:graphic", base)
		),
		paragraph: context.shapeProperties(graphic, presentation, scope, "paragraph", base),
		text: context.shapeProperties(graphic, presentation, scope, "text", base)
	}
}

// Whether the style of a presentation object read as a prompt holds a fill and a line (graphicProps), which show once the
// object is one no more.
export function heldUndrawn(
	context: OdpContext,
	fragment: Fragment,
	attributes: ReadonlyMap<string, string>,
	page: string | undefined
): { readonly fill: boolean; readonly ln: boolean } {
	const presentationClass = attributes.get("presentation:class")
	const master = objectMaster(context, attributes.get("presentation:style-name"), fragment.scope, presentationClass, page)
	const style = styleOf(context, fragment, attributes, masterStyleOf(context, master, presentationClass))
	const { fill, ln } = graphicProps(context, style, false, undefined, false)

	return { fill: fill !== "none", ln: ln !== "none" }
}

// The text area of a notes frame styled by `presentation` (a style of styles.xml; none: a style that says nothing) on a
// page of the master `page`.
export function notesTextArea(
	context: OdpContext,
	presentation: string | undefined,
	page: string | undefined
): ReturnType<typeof bodyPrOf> {
	const master = objectMaster(context, presentation, "styles", "notes", page)
	const base = masterStyleOf(context, master, "notes")
	const graphic = context.shapeProperties(undefined, presentation, "styles", "graphic", base, "notes")

	return bodyPrOf(
		graphic,
		context.shapeProperties(undefined, presentation, "styles", "paragraph", base),
		graphic.attributes.get("draw:auto-grow-width") !== "true"
	)
}

// Whether a shape's text wraps, as LibreOffice 7.5 lays it out (measured, each case as a page its PDF export counts
// lines of): a text frame (draw:frame, a presentation object or not) wraps whatever fo:wrap-option (§20.395) says,
// unless it grows with its text (draw:auto-grow-width, §20.118); a custom shape takes the option from its own styles,
// never from the graphic default style (LibreOffice writes no-wrap there and wraps them); other drawing shapes take
// the option as their whole chain says (undefined).
function wrapOf(
	context: OdpContext,
	fragment: Fragment,
	attributes: ReadonlyMap<string, string>,
	name: string,
	style: ShapeStyle,
	base: string | undefined
): boolean | undefined {
	if (name === "draw:frame") return style.graphic.attributes.get("draw:auto-grow-width") !== "true"
	if (name !== "draw:custom-shape") return undefined

	const own = (family: string, styleName: string | undefined, scope: StyleScope): string | undefined =>
		styleName === undefined ? undefined : context.ownProperties(family, styleName, scope, "graphic").attributes.get("fo:wrap-option")
	const option =
		own("presentation", attributes.get("presentation:style-name"), fragment.scope) ??
		own("graphic", attributes.get("draw:style-name"), fragment.scope) ??
		own("presentation", base, "styles")

	return option !== "no-wrap"
}

// style:protect (ODF 1.3 §20.351, a space-separated list of content, position and size, or none) as the shape's locks:
// a protected position also stops turning (LibreOffice offers no rotation for it), a protected size stops resizing.
function protectionOf(value: string | undefined): ShapeLocks | undefined {
	if (value === undefined) return undefined

	const tokens = value.trim().split(/\s+/u)
	const position = tokens.includes("position")
	const size = tokens.includes("size")

	if (!position && !size) return undefined

	return Object.freeze({
		...(position ? { noMove: true as const, noRot: true as const } : {}),
		...(size ? { noResize: true as const } : {})
	})
}

// An empty presentation object (presentation:placeholder="true", §19.418) is a prompt, drawn by neither LibreOffice
// nor PowerPoint outside editing: its fill, line and shadow stay in the source and are not painted.
function graphicProps(
	context: OdpContext,
	style: ShapeStyle,
	empty: boolean,
	geometry: Geometry | undefined,
	picture: boolean
): ShapePropsEdit {
	if (empty) return { ...(geometry === undefined ? {} : { geometry }), fill: "none", ln: "none" }

	const resources = context.sheet.drawResources
	const fill = picture ? undefined : fillOf(style.graphic, resources, context.pictureSizes)
	const ln = lineOf(style.graphic, resources)
	const effects = effectsOf(style.graphic)

	return {
		...(geometry === undefined ? {} : { geometry }),
		...(fill === undefined ? {} : { fill }),
		...(ln === undefined ? {} : { ln }),
		...(effects === undefined ? {} : { effects })
	}
}

// The levels of a shape's text: outline objects from their master's outline styles ("-outline1"…"-outline9"),
// their own automatic style's attributes over each, every other shape from its own style at every level.
function textLevels(
	context: OdpContext,
	fragment: Fragment,
	attributes: ReadonlyMap<string, string>,
	style: ShapeStyle,
	outline: string | undefined
): { readonly lstStyle: ListStyle; readonly listStyle: OdfListStyle | undefined } {
	const presentation = attributes.get("presentation:style-name")
	const listOf = (graphic: OdfProperties): OdfListStyle | undefined =>
		embeddedListStyle(graphic.children.find(child => child.name === "text:list-style"))
	const chain = presentation === undefined ? [] : context.resolver.resolve("presentation", presentation, fragment.scope).chain
	const inherited = [...chain].reverse().find(item => !item.isDefault && !item.automatic && /outline1$/u.test(item.name))?.name
	const first = outline ?? inherited

	if (first !== undefined) {
		const prefix = first.slice(0, -1)
		const own = chain[chain.length - 1]
		const automatic = own?.automatic === true && presentation !== undefined ? presentation : undefined
		const graphic = attributes.get("draw:style-name")
		const levels = Array.from({ length: 9 }, (_, at) => {
			const name = `${prefix}${String(at + 1)}`
			const base = context.hasPresentationStyle(name) ? name : first
			const paragraph = overlay(
				context.shapeProperties(graphic, undefined, fragment.scope, "paragraph", base),
				automatic === undefined ? NO_PROPERTIES : context.ownOnly(automatic, fragment.scope, "paragraph")
			)
			const text = overlay(
				context.shapeProperties(graphic, undefined, fragment.scope, "text", base),
				automatic === undefined ? NO_PROPERTIES : context.ownOnly(automatic, fragment.scope, "text")
			)

			return levelStyle(paragraph, text, context)
		})

		return {
			lstStyle: listStyleOf(levels),
			listStyle: listOf(style.graphic) ?? listOf(context.shapeProperties(undefined, undefined, fragment.scope, "graphic", first))
		}
	}

	return { lstStyle: listStyleOf([levelStyle(style.paragraph, style.text, context)]), listStyle: listOf(style.graphic) }
}

function eventAction(context: OdpContext, fragment: Fragment, node: number): Action | undefined {
	const document = fragment.document

	for (let listeners = document.firstChildElement(node); listeners >= 0; listeners = document.nextSiblingElement(listeners)) {
		if (fragment.name(listeners) !== "office:event-listeners") continue

		for (let listener = document.firstChildElement(listeners); listener >= 0; listener = document.nextSiblingElement(listener)) {
			const name = fragment.name(listener)
			const attributes = fragment.attributes(listener)
			const event = canonicalEventName(fragment.namespaces, listener, attributes.get("script:event-name") ?? "")

			if (!/click$/u.test(event)) continue

			if (name === "script:event-listener") {
				// Only a click names the script it runs (macroActionTrigger reads it); a double click or another event
				// ending in "click" stays a refused script that names nothing.
				return {
					kind: "refused",
					what: "script",
					raw:
						event === "dom:click" ? (attributes.get("xlink:href") ?? attributes.get("script:macro-name") ?? "script") : "script"
				}
			}

			if (name !== "presentation:event-listener") continue

			const href = attributes.get("xlink:href")

			switch (attributes.get("presentation:action")) {
				case "previous-page":
					return { kind: "internal", jump: "previous" }
				case "next-page":
					return { kind: "internal", jump: "next" }
				case "first-page":
					return { kind: "internal", jump: "first" }
				case "last-page":
					return { kind: "internal", jump: "last" }
				case "stop":
					return { kind: "internal", jump: "end" }
				case "last-visited-page":
					return { kind: "internal", jump: "lastViewed" }
				case "execute":
					return { kind: "refused", what: "execute", raw: href ?? "execute" }
				case "verb":
					return { kind: "refused", what: "ole", raw: attributes.get("presentation:verb") ?? "verb" }
				case "show":
					return href === undefined ? undefined : hrefAction(context, href)
				default:
					return undefined
			}
		}
	}

	return undefined
}

// The graphic properties that mark a style's shapes as decorative: LibreOffice's (it reads and writes no other, and none
// on the shape's own element), and PowerPoint's.
export const DECORATIVE = ["loext:decorative", "draw:decorative"] as const

function altOf(fragment: Fragment, node: number, graphic: OdfProperties): ShapeNode["alt"] {
	const document = fragment.document
	let title: string | undefined
	let descr: string | undefined

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		const name = fragment.name(child)

		if (name === "svg:title") title = document.textContent(child)
		else if (name === "svg:desc") descr = document.textContent(child)
	}

	const decorative = DECORATIVE.some(name => graphic.attributes.get(name) === "true")

	return title === undefined && descr === undefined && !decorative
		? undefined
		: { ...(title ? { title } : {}), ...(descr ? { descr } : {}), ...(decorative ? { decorative } : {}) }
}

function first(fragment: Fragment, node: number, names: ReadonlySet<string>): number[] {
	const out: number[] = []
	const document = fragment.document

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (names.has(fragment.name(child))) out.push(child)

	return out
}

const IMAGE_TYPES = /\.(png|jpe?g|gif|bmp|webp)$/iu

// The picture of a frame: a raster one when the frame offers several (LibreOffice writes an SVG with a PNG beside it).
export function pictureOf(fragment: Fragment, images: readonly number[]): string | undefined {
	const parts = images.map(image => packagePart(fragment.attributes(image).get("xlink:href"))).filter(part => part !== undefined)

	return parts.find(part => IMAGE_TYPES.test(part)) ?? parts[0]
}

// table:number-columns-repeated of a column or a cell.
function columnsRepeated(context: OdpContext, attributes: ReadonlyMap<string, string>): number {
	return Math.min(context.budgets.gridColumns, Math.max(1, Number(attributes.get("table:number-columns-repeated") ?? "1") || 1))
}

// A table's column and row elements in order, those in its groups and headers too.
function tableLines(fragment: Fragment, table: number): { readonly columns: number[]; readonly rows: number[] } {
	const document = fragment.document
	const columns: number[] = []
	const rows: number[] = []
	const collect = (container: number, depth: number): void => {
		if (depth > 4) return

		for (let child = document.firstChildElement(container); child >= 0; child = document.nextSiblingElement(child)) {
			const name = fragment.name(child)

			if (name === "table:table-column") columns.push(child)
			else if (name === "table:table-row") rows.push(child)
			else if (name.startsWith("table:table-") && name !== "table:table-cell") collect(child, depth + 1)
		}
	}

	collect(table, 0)

	return { columns, rows }
}

// The width a table's column states (EMU), 0 for none.
function columnWidth(context: OdpContext, fragment: Fragment, attributes: ReadonlyMap<string, string>): number {
	const style = attributes.get("table:style-name")
	const width =
		style === undefined
			? undefined
			: parseLength(context.ownProperties("table-column", style, fragment.scope, "table-column").attributes.get("style:column-width"))

	return Math.round((width ?? 0) * EMU_PER_PT)
}

// Columns without a width share what the frame (its width in EMU) leaves.
function fitColumns(grid: number[], frameWidth: number): void {
	const known = grid.reduce((sum, width) => sum + width, 0)
	const unknown = grid.filter(width => width === 0).length

	if (unknown > 0) {
		const share = Math.max(0, frameWidth - known) / unknown

		for (let k = 0; k < grid.length; k++) if (grid[k] === 0) grid[k] = Math.round(share)
	}

	if (grid.length === 0) grid.push(frameWidth)
}

// The column widths the table element `table` reads with in a frame `frameWidth` EMU wide.
export function tableGrid(context: OdpContext, fragment: Fragment, table: number, frameWidth: number): readonly number[] {
	const grid = tableLines(fragment, table).columns.flatMap(column => {
		const attributes = fragment.attributes(column)

		return Array.from({ length: columnsRepeated(context, attributes) }, () => columnWidth(context, fragment, attributes))
	})

	fitColumns(grid, frameWidth)

	return grid
}

// The cell style each cell element of a table takes: its own, else its row's default, else its column's
// (table:default-cell-style-name, §19.615), one for each column a repeated cell stands in.
export function tableCellStyles(
	context: OdpContext,
	fragment: Fragment,
	table: number
): ReadonlyMap<number, readonly (string | undefined)[]> {
	const document = fragment.document
	const { columns, rows } = tableLines(fragment, table)
	const byColumn = columns.flatMap(column => {
		const attributes = fragment.attributes(column)

		return new Array<string | undefined>(columnsRepeated(context, attributes)).fill(attributes.get("table:default-cell-style-name"))
	})
	const out = new Map<number, readonly (string | undefined)[]>()

	for (const row of rows) {
		const byRow = fragment.attributes(row).get("table:default-cell-style-name")
		let column = 0

		for (let cell = document.firstChildElement(row); cell >= 0; cell = document.nextSiblingElement(cell)) {
			const name = fragment.name(cell)

			if (name !== "table:table-cell" && name !== "table:covered-table-cell") continue

			const attributes = fragment.attributes(cell)
			const style = attributes.get("table:style-name") ?? byRow

			out.set(
				cell,
				Array.from({ length: columnsRepeated(context, attributes) }, () => {
					const inColumn = byColumn[column++]

					return style ?? inColumn
				})
			)
		}
	}

	return out
}

// The text defaults a cell's style gives its text (its paragraph and text properties) over its template role's.
export function cellTextDefaults(
	context: OdpContext,
	fragment: Fragment,
	role: string | undefined,
	styleName: string | undefined
): ListStyle | undefined {
	if (role === undefined && styleName === undefined) return undefined

	const own = (name: string | undefined, kind: string): OdfProperties =>
		name === undefined ? NO_PROPERTIES : context.ownProperties("table-cell", name, fragment.scope, kind)

	return listStyleOf([
		levelStyle(
			overlay(own(role, "paragraph"), own(styleName, "paragraph")),
			overlay(own(role, "text"), own(styleName, "text")),
			context
		)
	])
}

function tableOf(context: OdpContext, scope: ShapeScope, node: number, box: Box): TableModel {
	const fragment = scope.fragment
	const document = fragment.document
	const attributes = fragment.attributes(node)
	const template = context.template(attributes.get("table:template-name"))
	const flags = {
		firstRow: attributes.get("table:use-first-row-styles") === "true",
		lastRow: attributes.get("table:use-last-row-styles") === "true",
		firstCol: attributes.get("table:use-first-column-styles") === "true",
		lastCol: attributes.get("table:use-last-column-styles") === "true",
		bandRow: attributes.get("table:use-banding-rows-styles") === "true",
		bandCol: attributes.get("table:use-banding-columns-styles") === "true"
	}
	const grid: number[] = []
	// table:default-cell-style-name of each grid column (§19.615), the cell style of cells that name none.
	const columnStyles: (string | undefined)[] = []
	const rows: TableRow[] = []
	const budgets = context.budgets
	let cells = 0

	const column = (child: number): void => {
		const columnAttributes = fragment.attributes(child)
		const repeat = columnsRepeated(context, columnAttributes)
		const width = columnWidth(context, fragment, columnAttributes)
		const cellStyle = columnAttributes.get("table:default-cell-style-name")

		for (let k = 0; k < repeat; k++) {
			if (grid.length >= budgets.gridColumns) tooLarge("table grid columns", budgets.gridColumns)
			grid.push(width)
			columnStyles.push(cellStyle)
		}
	}

	const row = (child: number, rowIndex: number, rowCount: number): void => {
		const rowAttributes = fragment.attributes(child)
		const style = rowAttributes.get("table:style-name")
		const rowProperties = style === undefined ? NO_PROPERTIES : context.ownProperties("table-row", style, fragment.scope, "table-row")
		const height =
			parseLength(rowProperties.attributes.get("style:row-height")) ??
			parseLength(rowProperties.attributes.get("style:min-row-height")) ??
			0
		const out: TableCell[] = []
		let columnIndex = 0

		for (let cell = document.firstChildElement(child); cell >= 0; cell = document.nextSiblingElement(cell)) {
			const name = fragment.name(cell)

			if (name !== "table:table-cell" && name !== "table:covered-table-cell") continue

			const cellAttributes = fragment.attributes(cell)
			const repeat = columnsRepeated(context, cellAttributes)

			for (let k = 0; k < repeat; k++) {
				if (++cells > budgets.cellsPerTable) tooLarge("table cells", budgets.cellsPerTable)

				context.tally.cells++
				context.tally.partCells++

				if (context.tally.partCells > budgets.cellsPerSlide) tooLarge("table cells on a slide", budgets.cellsPerSlide)
				if (context.tally.cells > budgets.cellsPerDeck) tooLarge("table cells in the deck", budgets.cellsPerDeck)

				const role = template?.(rowIndex, rowCount, columnIndex, grid.length, flags)
				// A cell's own style, else its row's or column's default cell style, over its template role's style.
				const styleName =
					cellAttributes.get("table:style-name") ??
					rowAttributes.get("table:default-cell-style-name") ??
					columnStyles[columnIndex]
				const roleProps = role === undefined ? undefined : cellProps(context, fragment, role)
				const ownProps = styleName === undefined ? undefined : cellProps(context, fragment, styleName)
				const props =
					roleProps === undefined
						? ownProps
						: ownProps === undefined
							? roleProps
							: {
									...roleProps,
									...ownProps,
									...(roleProps.borders === undefined || ownProps.borders === undefined
										? {}
										: { borders: { ...roleProps.borders, ...ownProps.borders } })
								}
				const covered = name === "table:covered-table-cell"
				// A cell without text has its style's defaults too: they are what text it is given takes.
				const lstStyle = cellTextDefaults(context, fragment, role, styleName)
				const text = covered ? undefined : readTextBody(context, { ...scope.text, fragment, listStyle: undefined }, cell, lstStyle)
				const span = Number(cellAttributes.get("table:number-columns-spanned") ?? "1")
				const rowSpan = Number(cellAttributes.get("table:number-rows-spanned") ?? "1")

				out.push({
					text: text ?? {
						bodyPr: {},
						...(lstStyle === undefined ? {} : { lstStyle }),
						paragraphs: [{ pPr: {}, runs: [] }]
					},
					...(Number.isInteger(span) && span > 1 ? { gridSpan: span } : {}),
					...(Number.isInteger(rowSpan) && rowSpan > 1 ? { rowSpan } : {}),
					...(covered ? { hMerge: true } : {}),
					...(props === undefined ? {} : { props }),
					src: fragment.src(cell)
				})
				columnIndex++
			}
		}

		rows.push({ h: Math.round(height * EMU_PER_PT), cells: out })
	}

	const lines = tableLines(fragment, node)

	lines.columns.forEach(column)
	lines.rows.forEach((child, index) => row(child, index, lines.rows.length))

	// A covered cell below a row span continues it vertically, not horizontally.
	for (let r = 0; r < rows.length; r++) {
		for (let c = 0; c < (rows[r]?.cells.length ?? 0); c++) {
			const cell = rows[r]?.cells[c]

			if (cell?.rowSpan === undefined) continue

			for (let below = 1; below < cell.rowSpan && r + below < rows.length; below++) {
				const covered = rows[r + below]?.cells[c]

				if (covered?.hMerge === true) {
					delete covered.hMerge
					covered.vMerge = true
				}
			}
		}
	}

	fitColumns(grid, Math.round(box.w * EMU_PER_PT))

	return { grid, rows, flags, src: fragment.src(node) }
}

// The cell properties a table-cell style gives, its parents' included.
export function cellProps(context: OdpContext, fragment: Fragment, styleName: string): TableCellProps | undefined {
	// LibreOffice writes a cell's fill and anchor as loext:graphic-properties and its borders in the paragraph
	// properties; ODF's own places are graphic and table-cell properties (§17.18).
	const graphic = overlay(
		context.ownProperties("table-cell", styleName, fragment.scope, "graphic"),
		context.ownProperties("table-cell", styleName, fragment.scope, "loext:graphic")
	)
	const cell = overlay(
		context.ownProperties("table-cell", styleName, fragment.scope, "paragraph"),
		context.ownProperties("table-cell", styleName, fragment.scope, "table-cell")
	)
	const fillFromGraphic = fillOf(graphic, context.sheet.drawResources, context.pictureSizes)
	const background = cell.attributes.get("fo:background-color")
	const fill: FillProps | "none" | undefined =
		fillFromGraphic ??
		(background === undefined
			? undefined
			: background === "transparent"
				? "none"
				: (() => {
						const color = srgb(background)

						return color === undefined ? undefined : { kind: "solid" as const, color }
					})())
	const borders: { [side in "l" | "r" | "t" | "b" | "tl2br" | "bl2tr"]?: LineProps | "none" } = {}

	for (const [side, name] of [
		["l", "fo:border-left"],
		["r", "fo:border-right"],
		["t", "fo:border-top"],
		["b", "fo:border-bottom"],
		["tl2br", "style:diagonal-tl-br"],
		["bl2tr", "style:diagonal-bl-tr"]
	] as const) {
		const value = cell.attributes.get(name)

		if (value === undefined) continue
		if (value === "none" || parseLength(value.trim().split(/\s+/u)[0]) === 0) {
			borders[side] = "none"

			continue
		}

		const width = parseLength(value.split(/\s+/u)[0]) ?? 0.75
		const color = srgb(/#[0-9a-fA-F]{6}/u.exec(value)?.[0])

		borders[side] = { w: Math.round(width * EMU_PER_PT), ...(color === undefined ? {} : { fill: { kind: "solid", color } }) }
	}

	const padding = (side: string): number | undefined => {
		const value = parseLength(cell.attributes.get(`fo:padding-${side}`) ?? graphic.attributes.get(`fo:padding-${side}`))

		return value === undefined ? undefined : Math.round(value * EMU_PER_PT)
	}
	const vertical = cell.attributes.get("style:vertical-align") ?? graphic.attributes.get("draw:textarea-vertical-align")
	const out: { -readonly [K in keyof TableCellProps]: TableCellProps[K] } = {}
	const marL = padding("left")
	const marR = padding("right")
	const marT = padding("top")
	const marB = padding("bottom")

	if (fill !== undefined) out.fill = fill
	if (Object.keys(borders).length > 0) out.borders = borders
	if (marL !== undefined) out.marL = marL
	if (marR !== undefined) out.marR = marR
	if (marT !== undefined) out.marT = marT
	if (marB !== undefined) out.marB = marB
	if (vertical === "middle") out.anchor = "ctr"
	else if (vertical === "bottom") out.anchor = "b"
	else if (vertical === "top") out.anchor = "t"

	// §20.339 style:rotation-angle, counter-clockwise: 270 turns the text to run top to bottom (tcPr@vert "vert").
	const angle = parseAngle(cell.attributes.get("style:rotation-angle"))
	const turned = angle === undefined ? undefined : ((Math.round(angle) % 360) + 360) % 360

	if (turned === 270) out.vert = "vert"
	else if (turned === 90) out.vert = "vert270"

	return Object.keys(out).length === 0 ? undefined : out
}

function mediaOf(fragment: Fragment, plugin: number, poster: string | undefined): MediaRef {
	const attributes = fragment.attributes(plugin)
	const href = attributes.get("xlink:href") ?? ""
	const part = packagePart(href)
	const mime = attributes.get("draw:mime-type") ?? ""
	const audio = mime.startsWith("audio/") || /\.(mp3|wav|ogg|oga|m4a|aac|flac|wma|aiff?)$/iu.test(href)
	const contentType = mime !== "" && mime !== "application/vnd.sun.star.media" ? mime : audio ? "audio/mpeg" : "video/mp4"

	return {
		kind: audio ? "audio" : "video",
		...(part === undefined ? (href === "" ? {} : { external: href }) : { part }),
		contentType,
		...(poster === undefined ? {} : { poster })
	}
}

const FRAME_CONTENT: ReadonlySet<string> = new Set([
	"draw:text-box",
	"draw:image",
	"draw:object",
	"draw:object-ole",
	"draw:plugin",
	"draw:applet",
	"draw:floating-frame",
	"table:table"
])

// One shape element; undefined for elements that are no shape (event listeners, animations, layers…).
function readShape(context: OdpContext, scope: ShapeScope, node: number, depth: number, link: Action | undefined): ShapeNode | undefined {
	const fragment = scope.fragment
	const name = fragment.name(node)
	const document = fragment.document

	if (depth > MAX_GROUP_DEPTH) tooDeep("shape groups", MAX_GROUP_DEPTH)

	if (name === "draw:a") {
		// A hyperlinked shape: its first shape child, clicked to the link.
		const href = fragment.attributes(node).get("xlink:href")
		const action = href === undefined ? undefined : hrefAction(context, href)

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const shape = readShape(context, scope, child, depth + 1, action)

			if (shape !== undefined) return shape
		}

		return undefined
	}

	if (!name.startsWith("draw:") && name !== "dr3d:scene") return undefined
	if (name === "draw:layer-set" || name === "draw:glue-point" || name === "draw:layer") return undefined

	const attributes = fragment.attributes(node)
	const id = scope.nextId()

	// Every shape a page holds, its groups' members too, against the per-slide budget (ids count them).
	if (id > context.budgets.shapesPerSlide + 1) tooLarge("shapes on a slide", context.budgets.shapesPerSlide)
	const hidden = attributes.get("draw:display") === "none" || attributes.get("draw:display") === "printer"
	const presentationClass = attributes.get("presentation:class")
	const phType = presentationClass === undefined ? undefined : own(CLASS_TYPES, presentationClass)
	const empty = attributes.get("presentation:placeholder") === "true"
	const objectMasterName = objectMaster(
		context,
		attributes.get("presentation:style-name"),
		fragment.scope,
		presentationClass,
		scope.masterName
	)
	const masterStyle = masterStyleOf(context, objectMasterName, presentationClass)
	const style = styleOf(context, fragment, attributes, masterStyle)
	const wrap = wrapOf(context, fragment, attributes, name, style, masterStyle)
	const alt = altOf(fragment, node, style.graphic)
	const action = eventAction(context, fragment, node) ?? link
	const locks = protectionOf(style.graphic.attributes.get("style:protect"))
	const base = {
		id,
		name: attributes.get("draw:name") ?? "",
		hidden,
		...(alt === undefined ? {} : { alt }),
		...(locks === undefined ? {} : { locks }),
		// The notes text is the notes page's body placeholder, idx 1 as a session's own notes and PowerPoint number it.
		...(phType === undefined ? {} : { ph: { type: phType, idx: presentationClass === "notes" ? 1 : 0 } }),
		...(action === undefined ? {} : { actions: { click: action } }),
		src: fragment.src(node)
	}
	const box = boxOf(attributes)
	const transform = attributes.get("draw:transform")
	const matrix = transform === undefined ? undefined : transformMatrix(transform)
	const placed = (): Xfrm => {
		const userTransformed = attributes.get("presentation:user-transformed")
		const master = presentationClass === undefined ? undefined : scope.masterBoxes.get(presentationClass)
		const own = attributes.has("svg:x") || attributes.has("svg:width") || matrix !== undefined

		if (master !== undefined && (userTransformed === "false" || !own)) return master

		return xfrmOf(box, matrix)
	}
	const textOf = (container: number, outline: boolean): ShapeNode["text"] => {
		const levels = textLevels(
			context,
			fragment,
			attributes,
			style,
			outline ? masterStyleOf(context, objectMasterName, "outline") : undefined
		)
		const asianSize = asianSizeOf(style.text)
		const body = readTextBody(
			context,
			{ ...scope.text, fragment, listStyle: levels.listStyle, ...(asianSize === undefined ? {} : { asianSize }) },
			container,
			levels.lstStyle
		)

		// An empty presentation object (no paragraph yet) keeps its levels: what is typed into it, and the editor's prompt,
		// take the frame's presentation style as its paragraphs would.
		if (body === undefined)
			return presentationClass === undefined
				? undefined
				: { bodyPr: bodyPrOf(style.graphic, style.paragraph, wrap), lstStyle: levels.lstStyle, paragraphs: [] }

		return { ...body, bodyPr: bodyPrOf(style.graphic, style.paragraph, wrap) }
	}

	switch (name) {
		case "draw:frame": {
			const contents = first(fragment, node, FRAME_CONTENT)
			const kinds = contents.map(child => fragment.name(child))
			const xfrm = placed()
			const images = contents.filter(child => fragment.name(child) === "draw:image")
			const object = contents.find(child => fragment.name(child) === "draw:object" || fragment.name(child) === "draw:object-ole")
			const plugin = contents.find(child => fragment.name(child) === "draw:plugin")
			const table = contents.find(child => fragment.name(child) === "table:table")
			const textBox = contents.find(child => fragment.name(child) === "draw:text-box")
			const named = pictureOf(fragment, images)
			// A picture the package does not hold (a link, a lost replacement) is none: never fetched.
			const picture = named !== undefined && context.hasPart(named) ? named : undefined

			if (picture !== undefined) scope.images.add(picture)

			if (table !== undefined) {
				return { ...base, kind: "frame", xfrm, frame: { kind: "table", table: tableOf(context, scope, table, box) } }
			}

			if (plugin !== undefined) {
				const media = mediaOf(fragment, plugin, picture)

				return { ...base, kind: "frame", xfrm, media, frame: { kind: "media", media } }
			}

			if (object !== undefined) {
				const path = packagePart(fragment.attributes(object).get("xlink:href"))
				const chart = path !== undefined && context.isChart(path)

				if (chart && path !== undefined) {
					scope.charts.add(path)

					return {
						...base,
						kind: "frame",
						xfrm,
						frame: { kind: "chart", part: `${path}/chart.xml`, workbook: { part: `${path}/content.xml`, kind: "odfTable" } }
					}
				}

				// A formula object (ODF 1.3 Part 3 §16) is a text box holding its equation on a line of its own, centred.
				const formula = path === undefined ? undefined : context.formula(path)

				if (formula !== undefined) {
					const props = graphicProps(context, style, empty, RECT, false)
					const bodyPr = bodyPrOf(style.graphic, style.paragraph, wrap)
					const rPr = formula.size === undefined ? {} : { sz: formula.size }
					const text = equationText(formula.omml)

					context.countRuns(1, text.length)

					return {
						...base,
						kind: "sp",
						xfrm,
						props: { ...props, bodyPr },
						text: {
							bodyPr,
							paragraphs: [{ pPr: { algn: "ctr" }, runs: [{ kind: "math", omml: formula.omml, text, rPr }] }]
						},
						...(presentationClass === undefined ? { txBox: true as const } : {})
					}
				}

				const frame: FrameRef = {
					kind: "ole",
					progId: context.mediaType(path) ?? "",
					...(path === undefined ? {} : { part: path }),
					...(picture === undefined ? {} : { preview: picture })
				}

				return { ...base, kind: "frame", xfrm, frame }
			}

			if (picture !== undefined && textBox === undefined) {
				const props = graphicProps(context, style, empty, RECT, true)
				const adjust = pictureAdjust(style.graphic.attributes)
				const fill =
					adjust === undefined ? { kind: "picture" as const, part: picture } : { kind: "picture" as const, part: picture, adjust }
				// A picture's style:mirror (ODF 1.3 Part 3 §20.355) is its flips: vertical, and horizontal (on every page).
				const mirror = (style.graphic.attributes.get("style:mirror") ?? "").split(/\s+/u)
				const flipH = mirror.some(token => token === "horizontal" || token.startsWith("horizontal-on"))
				const flipV = mirror.includes("vertical")
				const flipped =
					xfrm === undefined || (!flipH && !flipV) ? xfrm : { ...xfrm, flipH: xfrm.flipH !== flipH, flipV: xfrm.flipV !== flipV }
				const shape: ShapeNode = {
					...base,
					kind: "pic",
					...(flipped === undefined ? {} : { xfrm: flipped }),
					props: { ...props, fill }
				}
				const clip = clipOf(style.graphic.attributes.get("fo:clip"))

				if (clip !== undefined) scope.clips.push({ shape, part: picture, clip })

				return shape
			}

			if (textBox !== undefined || kinds.length === 0) {
				const text = textBox === undefined ? undefined : textOf(textBox, presentationClass === "outline")
				const props = graphicProps(context, style, empty, RECT, false)

				return {
					...base,
					kind: "sp",
					xfrm,
					props: { ...props, bodyPr: bodyPrOf(style.graphic, style.paragraph, wrap) },
					...(text === undefined ? {} : { text }),
					...(presentationClass === undefined && attributes.get("draw:text-style-name") === undefined
						? { txBox: true as const }
						: {})
				}
			}

			scope.unread++

			return { ...base, kind: "frame", xfrm, frame: { kind: "unknown", src: fragment.src(node) } }
		}
		case "draw:g": {
			const children: ShapeNode[] = []

			for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
				const shape = readShape(context, scope, child, depth + 1, undefined)

				if (shape !== undefined) children.push(shape)
			}

			const bounds = groupBounds(children)

			return { ...base, kind: "grpSp", xfrm: { ...bounds, chX: bounds.x, chY: bounds.y, chCx: bounds.cx, chCy: bounds.cy }, children }
		}
		case "dr3d:scene": {
			scope.unread++

			// Members take the scene's graphic properties unless their own style element sets them (dr3d.ts).
			const scene = readScene(
				{
					name: member => fragment.name(member),
					attributes: member => fragment.attributes(member),
					firstChild: member => document.firstChildElement(member),
					nextSibling: member => document.nextSiblingElement(member),
					style: styleName => ({
						resolved: context.shapeProperties(styleName, undefined, fragment.scope, "graphic").attributes,
						own:
							(styleName === undefined
								? undefined
								: context.sheet.style("graphic", styleName, fragment.scope)
							)?.properties.get("graphic")?.attributes ?? NO_PROPERTIES.attributes
					})
				},
				node
			)

			return {
				...base,
				kind: "frame",
				xfrm: xfrmOf(box, matrix),
				frame: { kind: "unknown", src: fragment.src(node), ...(scene === undefined ? {} : { scene }) }
			}
		}
		case "draw:page-thumbnail":
			return {
				...base,
				kind: "sp",
				xfrm: placed(),
				...(phType === undefined ? { ph: { type: "sldImg" as const, idx: 0 } } : {}),
				props: { geometry: RECT }
			}
		default:
			break
	}

	// Drawing shapes: their geometry, then the text they hold.
	let geometry: Geometry = RECT
	let xfrm = xfrmOf(box, matrix)
	let kind: ShapeNode["kind"] = "sp"

	try {
		switch (name) {
			case "draw:custom-shape": {
				const enhanced = first(fragment, node, new Set(["draw:enhanced-geometry"]))[0]

				if (enhanced === undefined) break

				const geometryAttributes = fragment.attributes(enhanced)
				const mirrorX = geometryAttributes.get("draw:mirror-horizontal") === "true"
				const mirrorY = geometryAttributes.get("draw:mirror-vertical") === "true"
				const path = geometryAttributes.get("draw:enhanced-path") ?? geometryAttributes.get("drawooo:enhanced-path")
				const type = geometryAttributes.get("draw:type") ?? ""
				const modifiers = (geometryAttributes.get("draw:modifiers") ?? "")
					.trim()
					.split(/\s+/u)
					.filter(item => item !== "")
					.map(item => Number(item) || 0)
				// A preset outline the type draws (§19.145 leaves it to the type when there is no path), or a DrawingML
				// preset LibreOffice names ooxml-<preset> whatever path it carries.
				const typeOnly = path === undefined || (geometryAttributes.get("draw:text-path") === "true" && path === "")
				const preset = typeOnly || type.startsWith("ooxml-") ? presetOfOdfType(type, modifiers, box.w, box.h) : undefined

				if (typeOnly || preset !== undefined) {
					geometry = { kind: "preset", preset: preset?.preset ?? "rect", guides: preset?.guides ?? [] }
					xfrm = turnedBack(xfrmOf(box, matrix, mirrorX, preset?.invertsV === true ? !mirrorY : mirrorY), mirrorX !== mirrorY)

					break
				}

				const equations = new Map<string, string>()

				for (let child = document.firstChildElement(enhanced); child >= 0; child = document.nextSiblingElement(child)) {
					if (fragment.name(child) !== "draw:equation") continue

					const equation = fragment.attributes(child)
					const equationName = equation.get("draw:name")
					const formula = equation.get("draw:formula")

					if (equationName !== undefined && formula !== undefined) equations.set(equationName, formula)
				}

				const { paths, viewBox, evaluator } = enhancedOutline(geometryAttributes, equations, box.w, box.h)
				const textRect = textAreaOf(geometryAttributes.get("draw:text-areas"), evaluator, viewBox, box)

				// The outline as drawn unmirrored, its mirrors the box's flips (as a DrawingML shape holds them), so a flip
				// edited later turns the mirror the file writes.
				geometry = {
					kind: "custom",
					guides: [],
					paths: customPaths(context, paths, viewBox),
					...(textRect === undefined ? {} : { textRect })
				}
				xfrm = turnedBack(xfrmOf(box, matrix, mirrorX, mirrorY), mirrorX !== mirrorY)
				break
			}
			case "draw:rect": {
				const radius = parseLength(attributes.get("draw:corner-radius"))

				if (radius !== undefined && radius > 0)
					geometry = { kind: "preset", preset: "roundRect", guides: cornerRadiusGuides(radius, box.w, box.h) }

				break
			}
			case "draw:ellipse":
			case "draw:circle": {
				const part = attributes.get("draw:kind")

				geometry =
					part === "arc" || part === "cut" || part === "section"
						? {
								kind: "custom",
								guides: [],
								paths: customPaths(
									context,
									partialEllipse(
										part,
										parseAngle(attributes.get("draw:start-angle")),
										parseAngle(attributes.get("draw:end-angle"))
									),
									ELLIPSE_VIEW_BOX
								)
							}
						: { kind: "preset", preset: "ellipse", guides: [] }
				break
			}
			case "draw:regular-polygon": {
				const polygon = regularPolygon(
					Number(attributes.get("draw:corners") ?? "5"),
					attributes.get("draw:concave") === "true",
					parsePercent(attributes.get("draw:sharpness"))
				)

				geometry = { kind: "custom", guides: [], paths: customPaths(context, [polygon.path], polygon.bounds) }
				break
			}
			case "draw:line":
			case "draw:connector":
			case "draw:measure": {
				kind = "cxnSp"

				const d = attributes.get("svg:d")
				const x1 = parseLength(attributes.get("svg:x1")) ?? 0
				const y1 = parseLength(attributes.get("svg:y1")) ?? 0
				const x2 = parseLength(attributes.get("svg:x2")) ?? 0
				const y2 = parseLength(attributes.get("svg:y2")) ?? 0
				const lineBox = { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) }

				// A routed connector's svg:d is in page space (1/100 mm, as LibreOffice writes it; its svg:viewBox only
				// sizes it): the bends, boxed on the path's bounds with its ends. A path of one straight segment is the line.
				// The box is flipped so its start corner is the end svg:x1 svg:y1 names (the path mirrored to match), as a
				// glued end follows its shape from there.
				if (name === "draw:connector" && d !== undefined) {
					const paths = svgPath(d)
					const bends =
						paths.reduce((count, path) => count + path.segments.length, 0) > 2 ||
						paths.some(path => path.segments.some(segment => segment.kind === "C"))

					if (bends) {
						for (const path of paths) path.fill = false

						const toPage = 2540 / 72
						const bounds = pathBounds(paths, {
							left: lineBox.x * toPage,
							top: lineBox.y * toPage,
							right: (lineBox.x + lineBox.w) * toPage,
							bottom: (lineBox.y + lineBox.h) * toPage
						})

						const flipH = x2 < x1
						const flipV = y2 < y1

						geometry = { kind: "custom", guides: [], paths: mirroredPaths(customPaths(context, paths, bounds), flipH, flipV) }
						xfrm = xfrmOf(
							{ x: bounds.left / toPage, y: bounds.top / toPage, w: bounds.width / toPage, h: bounds.height / toPage },
							matrix,
							flipH,
							flipV
						)
						break
					}
				}

				geometry = { kind: "preset", preset: "line", guides: [] }
				xfrm = xfrmOf(lineBox, matrix, x2 < x1, y2 < y1)
				break
			}
			case "draw:polyline":
			case "draw:polygon":
			case "draw:path": {
				const viewBox = viewBoxOf(attributes.get("svg:viewBox"), box.w * HMM_PER_PT, box.h * HMM_PER_PT, true)
				const paths =
					name === "draw:path"
						? drawingPath(attributes.get("svg:d") ?? "")
						: pointsPath(attributes.get("draw:points") ?? "", name === "draw:polygon")

				geometry = { kind: "custom", guides: [], paths: customPaths(context, paths, viewBox) }
				break
			}
			case "draw:caption":
			case "draw:control":
				break
			default:
				scope.unread++

				return undefined
		}
	} catch (error) {
		if (!(error instanceof GeometryError)) throw error

		geometry = RECT
	}

	const text = name === "draw:control" ? undefined : textOf(node, presentationClass === "outline")
	const props = graphicProps(context, style, empty, geometry, false)

	return {
		...base,
		kind,
		xfrm: phType === undefined ? xfrm : placed(),
		props: { ...props, bodyPr: bodyPrOf(style.graphic, style.paragraph, wrap) },
		...(text === undefined ? {} : { text })
	}
}

// A picture's adjustments in its graphic style (draw:luminance §20.123, draw:contrast §20.120, draw:color-mode §20.121,
// draw:image-opacity §20.125) as the model's (edit/ops.ts PictureAdjust); undefined when every one is the default.
// "mono" is a bi-level picture at the middle threshold (LibreOffice draws it so).
export function pictureAdjust(attributes: ReadonlyMap<string, string>): PictureAdjust | undefined {
	const percent = (name: string): number | undefined => {
		const match = /^(-?\d+(?:\.\d+)?)%$/u.exec(attributes.get(name)?.trim() ?? "")
		const value = match === null ? undefined : Number(match[1])

		return value === undefined || !Number.isFinite(value) ? undefined : Math.round(Math.max(-100, Math.min(100, value)) * 1000)
	}
	const brightness = percent("draw:luminance")
	const contrast = percent("draw:contrast")
	const opacity = percent("draw:image-opacity")
	const mode = attributes.get("draw:color-mode")
	const adjust: { -readonly [K in keyof PictureAdjust]: PictureAdjust[K] } = {}

	if (brightness !== undefined && brightness !== 0) adjust.brightness = brightness
	if (contrast !== undefined && contrast !== 0) adjust.contrast = contrast
	if (mode === "greyscale") adjust.grayscale = true
	if (mode === "mono") adjust.biLevel = 50_000
	if (opacity !== undefined && opacity < 100_000) adjust.alpha = 100_000 - Math.max(0, opacity)

	return Object.keys(adjust).length === 0 ? undefined : adjust
}

// The crop of a picture cut by fo:clip, as fractions of its image's own size; none where that is not known.
export function cropToClip(
	{ shape, clip }: ShapeScope["clips"][number],
	size: { readonly width: number; readonly height: number } | undefined
): void {
	const fill = shape.props?.fill

	if (size === undefined || size.width <= 0 || size.height <= 0 || fill === undefined || fill === "none" || fill.kind !== "picture")
		return

	const [top, right, bottom, left] = clip
	const fraction = (value: number, whole: number): number => Math.round(Math.min(1, Math.max(-1, value / whole)) * 100_000)

	shape.props = {
		...shape.props,
		fill: {
			...fill,
			crop: {
				l: fraction(left, size.width),
				t: fraction(top, size.height),
				r: fraction(right, size.width),
				b: fraction(bottom, size.height)
			}
		}
	}
}

// fo:clip="rect(top, right, bottom, left)" (§20.180) in points; undefined for none, "auto" sides or all zero.
function clipOf(value: string | undefined): [number, number, number, number] | undefined {
	const match = /^\s*rect\s*\(([^)]*)\)\s*$/u.exec(value ?? "")

	if (match === null) return undefined

	const sides = (match[1] ?? "")
		.split(/[\s,]+/u)
		.filter(side => side !== "")
		.map(side => (side === "auto" ? 0 : (parseLength(side) ?? Number.NaN)))

	if (sides.length !== 4 || sides.some(side => !Number.isFinite(side)) || sides.every(side => side === 0)) return undefined

	return [sides[0] ?? 0, sides[1] ?? 0, sides[2] ?? 0, sides[3] ?? 0]
}

// draw:text-areas (§19.147): the first text rectangle, in the shape's EMU box, as a:rect values.
function textAreaOf(
	areas: string | undefined,
	evaluator: Evaluator,
	viewBox: ViewBox,
	box: Box
): { l: string; t: string; r: string; b: string } | undefined {
	if (areas === undefined) return undefined

	const parameters = areas.trim().split(/\s+/u).slice(0, 4)

	if (parameters.length < 4) return undefined

	try {
		const [left, top, right, bottom] = parameters.map(parameter => evaluator.value(parameter))
		const x = (value: number | undefined): string =>
			String(Math.round((((value ?? 0) - viewBox.left) / viewBox.width) * box.w * EMU_PER_PT))
		const y = (value: number | undefined): string =>
			String(Math.round((((value ?? 0) - viewBox.top) / viewBox.height) * box.h * EMU_PER_PT))

		return { l: x(left), t: y(top), r: x(right), b: y(bottom) }
	} catch (error) {
		if (error instanceof GeometryError) return undefined

		throw error
	}
}

// The shapes of a page's (or master page's) element, back to front.
export function readShapes(context: OdpContext, scope: ShapeScope, container: number): ShapeNode[] {
	const fragment = scope.fragment
	const document = fragment.document
	const out: ShapeNode[] = []

	for (let child = document.firstChild(container); child >= 0; child = document.nextSibling(child)) {
		if (document.kind(child) !== NodeKind.Element) continue

		const name = fragment.name(child)

		if (
			name === "presentation:notes" ||
			name === "office:forms" ||
			name.startsWith("anim:") ||
			name === "office:annotation" ||
			name === "officeooo:annotation"
		)
			continue

		const shape = readShape(context, scope, child, 0, undefined)

		if (shape === undefined) continue
		out.push(shape)
	}

	readGlue(fragment, out)

	return out
}

// The glued ends of a page's connectors (draw:start-shape, draw:end-shape: the xml:id or draw:id of a shape of the same
// page; draw:start-glue-point, draw:end-glue-point: one of its glue points), each at the connection site of that shape
// nearest where it is glued: one of the four glue points every shape has, else the end where the file puts it.
function readGlue(fragment: Fragment, shapes: readonly ShapeNode[]): void {
	const connectors: ShapeNode[] = []
	const all: ShapeNode[] = []
	const walk = (list: readonly ShapeNode[]): void => {
		for (const shape of list) {
			const src = shape.src

			if (src?.format === "odp" && src.node > 0) {
				all.push(shape)

				if (shape.kind === "cxnSp" && fragment.name(src.node) === "draw:connector") connectors.push(shape)
			}

			if (shape.children !== undefined) walk(shape.children)
		}
	}

	walk(shapes)

	if (connectors.length === 0) return

	const named = new Map<string, number>()

	for (const shape of all) {
		const attributes = fragment.attributes(shape.src?.node ?? 0)

		for (const key of ["xml:id", "draw:id"]) {
			const id = attributes.get(key)

			if (id !== undefined && !named.has(id)) named.set(id, shape.id)
		}
	}

	const shown = shownShapes(shapes)

	for (const connector of connectors) {
		const attributes = fragment.attributes(connector.src?.node ?? 0)
		const own = shown.get(connector.id)?.box
		const ends = own === undefined ? undefined : connectorEnds(connector, own)
		const end = (which: "start" | "end"): ConnectionEnd | undefined => {
			const ref = attributes.get(`draw:${which}-shape`)
			const id = ref === undefined ? undefined : named.get(ref)
			const target = id === undefined || id === connector.id ? undefined : shown.get(id)

			if (id === undefined || target?.box === undefined) return undefined

			const glue = attributes.get(`draw:${which}-glue-point`)
			const index = glue === undefined || glue.trim() === "" ? Number.NaN : Number(glue)
			const point = (Number.isInteger(index) ? odfGluePoint(target.box, index) : undefined) ?? ends?.[which]

			return point === undefined ? undefined : { id, idx: nearestSite(target.shape, target.box, point) }
		}
		const start = end("start")
		const finish = end("end")

		if (start !== undefined || finish !== undefined)
			connector.connection = { ...(start === undefined ? {} : { start }), ...(finish === undefined ? {} : { end: finish }) }
	}
}

// Given elements of a fragment as shapes (a master's footer frame read again for one slide).
export function readShapeElements(context: OdpContext, scope: ShapeScope, nodes: readonly number[]): ShapeNode[] {
	const out: ShapeNode[] = []

	for (const node of nodes) {
		const shape = readShape(context, scope, node, 0, undefined)

		if (shape !== undefined) out.push(shape)
	}

	return out
}
