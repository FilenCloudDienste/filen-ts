import type { XmlDocument } from "../xml/index"
import { inLinkColor } from "./actions"
import { resolveBackground, themeFillStyle } from "./background"
import { outlineTitleShape } from "./edit/commands/outlineText"
import { inheritedShapes, resolveShape, type ResolvedShape, type SourceDocuments } from "./inherit"
import {
	bodyHasText,
	type ColorModel,
	type Deck,
	type FillProps,
	type ShapeNode,
	type SlideNode,
	type SlideRef,
	type SourceRef,
	type StyleMatrixRef,
	type TextBody,
	type Xfrm
} from "./model"
import { outlineRole, type OutlineShape } from "./outline"
import { effectiveClrMap, resolveColor, themeOf, toRgba, type ColorContext, type PresentationTheme } from "./theme"
import { resolveBody, shapeBodyContext } from "./text/resolve"

// Check Accessibility (PowerPoint's Review ▸ Check Accessibility): per slide, objects without alternative text, a
// slide without a title, text whose colour is hard to tell from what is behind it, and a title that is not what a
// screen reader reads first (reading order: the slide's objects back to front); across the deck, slides with the same
// title. Errors keep the content from being understood; warnings make it harder. Plain data, read on demand.

export type AccessibilityIssueKind = "missingAltText" | "missingTitle" | "lowContrast" | "duplicateTitle" | "readingOrder"

export const ACCESSIBILITY_ERRORS: ReadonlySet<AccessibilityIssueKind> = new Set(["missingAltText", "missingTitle"])

export interface AccessibilityObject {
	readonly id: number
	// cNvPr name; "" when the file gives none.
	readonly name: string
	readonly role: OutlineShape["role"]
	readonly media?: "audio" | "video"
}

export interface AccessibilityIssue {
	readonly kind: AccessibilityIssueKind
	readonly slide: SlideRef
	// The slide's index in the deck.
	readonly index: number
	// The object it is about (missingAltText, lowContrast; readingOrder: the title); absent for the slide itself.
	readonly object?: AccessibilityObject
	// lowContrast: the lowest contrast ratio of the object's text against what is behind it, to two decimals.
	readonly ratio?: number
}

export interface AccessibilityReport {
	readonly issues: readonly AccessibilityIssue[]
	// More issues were found than a report holds.
	readonly capped: boolean
	// A slide could not be read, so its issues are not known.
	readonly unreadable?: true
}

// Issues a report holds.
export const MAX_ACCESSIBILITY_ISSUES = 2000
// Groups nest at most this deep (deeper members are not read).
const MAX_DEPTH = 64

// WCAG 2.x contrast minimums (success criterion 1.4.3): 4.5:1, or 3:1 for large text (18 pt, or 14 pt bold).
const MIN_CONTRAST = 4.5
const MIN_CONTRAST_LARGE = 3
// Run sizes in hundredths of a point; PowerPoint's default size.
const LARGE_SIZE = 1800
const LARGE_BOLD_SIZE = 1400
const DEFAULT_SIZE = 1800
const WHITE = "FFFFFF"
const DEFAULT_TEXT: FillProps = { kind: "solid", color: { kind: "scheme", slot: "tx1" } }
const LINK_TEXT: ColorModel = { kind: "scheme", slot: "hlink" }

// What the check reads of the package for contrast: its parsed parts (the resolver finds a shape's source fill in
// them), a source fill element read (undefined when it cannot tell, a picture fill or a group fill), and a theme by
// part. Without it no contrast is checked.
export interface AccessibilityReading extends SourceDocuments {
	sourceFill(src: SourceRef): FillProps | "none" | undefined
	theme(part: string): PresentationTheme | undefined
}

export interface SlideAccessibility {
	readonly issues: AccessibilityIssue[]
	// The title's text, its white space collapsed; undefined for a slide without one.
	readonly title: string | undefined
}

function objectOf(shape: ShapeNode): AccessibilityObject {
	return {
		id: shape.id,
		name: shape.name,
		role: outlineRole(shape),
		...(shape.media === undefined ? {} : { media: shape.media.kind })
	}
}

function hasAlt(shape: ShapeNode): boolean {
	return (shape.alt?.descr?.trim() ?? "") !== "" || (shape.alt?.title?.trim() ?? "") !== ""
}

// An object a screen reader needs alternative text for: a picture, a medium, a chart, a diagram, an embedded object,
// a group, or a shape without text; never a decorative one, a placeholder still empty, a table (its cells are read),
// a connector or ink.
function needsAlt(shape: ShapeNode): boolean {
	if (shape.alt?.decorative === true) return false

	switch (shape.kind) {
		case "pic":
		case "grpSp":
			return true
		case "frame":
			return shape.frame?.kind !== "table"
		case "sp":
			return shape.ph === undefined && shape.ink !== true && (shape.text === undefined || !bodyHasText(shape.text))
		default:
			return false
	}
}

function bodyText(body: TextBody): string {
	return body.paragraphs
		.map(paragraph => paragraph.runs.map(run => (run.kind === "br" ? " " : run.text)).join(""))
		.join(" ")
		.replace(/\s+/gu, " ")
		.trim()
}

function relativeLuminance(hex: string): number {
	const value = Number.parseInt(hex, 16)
	const channel = (byte: number): number => {
		const c = byte / 255

		return c <= 0.039_28 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
	}

	return 0.2126 * channel(value >> 16) + 0.7152 * channel((value >> 8) & 255) + 0.0722 * channel(value & 255)
}

// The WCAG contrast ratio of two colours (six hex digits each), 1 to 21.
export function contrastRatio(a: string, b: string): number {
	const la = relativeLuminance(a)
	const lb = relativeLuminance(b)

	return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

// A solid, opaque colour as six hex digits; undefined for anything else.
function opaque(color: ColorModel, context: ColorContext): string | undefined {
	const resolved = resolveColor(color, context)

	return resolved === undefined || resolved.alpha < 1 ? undefined : resolved.hex
}

// The colour of the theme fill style a reference names when it is a plain solid fill: the reference's own colour
// (`<a:schemeClr val="phClr"/>`) or an sRGB one, without modifiers; undefined for any other style.
function styleColor(theme: PresentationTheme | undefined, ref: StyleMatrixRef, context: ColorContext): string | undefined {
	if (theme === undefined) return undefined

	const document: XmlDocument = theme.document
	const style = themeFillStyle(document, ref.idx)

	if (style < 0 || document.localName(style) !== "solidFill") return undefined

	const color = document.firstChildElement(style)

	if (color < 0 || document.firstChildElement(color) >= 0) return undefined

	const local = document.localName(color)
	const value = document.attribute(color, "val")

	if (local === "srgbClr" && value !== undefined && /^[0-9A-Fa-f]{6}$/u.test(value)) return value.toUpperCase()

	return local === "schemeClr" && value === "phClr" && ref.color !== undefined ? opaque(ref.color, context) : undefined
}

type Paint = { readonly kind: "clear" } | { readonly kind: "solid"; readonly hex: string } | { readonly kind: "unknown" }

const CLEAR: Paint = { kind: "clear" }
const UNKNOWN: Paint = { kind: "unknown" }

function fillPaint(fill: FillProps | "none" | undefined, context: ColorContext): Paint {
	if (fill === "none") return CLEAR
	if (fill?.kind !== "solid") return UNKNOWN

	const hex = opaque(fill.color, context)

	return hex === undefined ? UNKNOWN : { kind: "solid", hex }
}

// What a shape paints under its text: its own fill along the placeholder chain, else its p:style fill reference.
function shapePaint(
	resolved: ResolvedShape,
	reading: AccessibilityReading,
	theme: PresentationTheme | undefined,
	context: ColorContext
): Paint {
	const fill = resolved.fill

	if (fill?.kind === "props") return fillPaint(fill.value, context)
	if (fill?.kind === "source") return fillPaint(reading.sourceFill(fill.src), context)
	// A level whose source the resolver could not read may hold a fill.
	if (resolved.levels.some(level => !sourceRead(level.shape, reading))) return UNKNOWN

	const ref = resolved.style?.fill

	if (ref === undefined || ref.idx === 0) return CLEAR

	const hex = styleColor(theme, ref, context)

	return hex === undefined ? UNKNOWN : { kind: "solid", hex }
}

// Whether the resolver saw the shape's source properties: none, or a pptx part the reading holds.
function sourceRead(shape: ShapeNode, reading: AccessibilityReading): boolean {
	const src = shape.src

	return src === undefined || shape.formatReset === true || (src.format === "pptx" && reading.document(src.part) !== undefined)
}

function backgroundPaint(deck: Deck, node: SlideNode, theme: PresentationTheme | undefined, context: ColorContext): Paint {
	const resolved = resolveBackground(deck, node)

	if (resolved === undefined) return { kind: "solid", hex: WHITE }

	const background = resolved.background

	if (background.kind === "fill") return fillPaint(background.fill, context)

	const hex = styleColor(theme, { idx: background.idx, ...(background.color === undefined ? {} : { color: background.color }) }, context)

	return hex === undefined ? UNKNOWN : { kind: "solid", hex }
}

function overlaps(a: Xfrm, b: Xfrm): boolean {
	return a.x < b.x + b.cx && b.x < a.x + a.cx && a.y < b.y + b.cy && b.y < a.y + a.cy
}

// One slide's shapes as the contrast pass reads them, each resolved and painted at most once, and the inherited
// (layout and master) shapes behind them, read on first need.
interface ContrastScene {
	readonly deck: Deck
	readonly node: SlideNode
	readonly reading: AccessibilityReading
	readonly theme: PresentationTheme | undefined
	readonly context: ColorContext
	readonly resolved: (ResolvedShape | undefined)[]
	readonly paints: (Paint | undefined)[]
	inherited: InheritedBehind[] | undefined
}

interface InheritedBehind {
	readonly box: Xfrm
	readonly node: SlideNode
	readonly shape: ShapeNode
	paints: boolean | undefined
}

function resolvedAt(scene: ContrastScene, position: number, shape: ShapeNode): ResolvedShape {
	let resolved = scene.resolved[position]

	if (resolved === undefined) {
		resolved = resolveShape(scene.deck, scene.node.ref, shape, scene.reading)
		scene.resolved[position] = resolved
	}

	return resolved
}

function paintAt(scene: ContrastScene, position: number, shape: ShapeNode): Paint {
	let paint = scene.paints[position]

	if (paint === undefined) {
		paint = shapePaint(resolvedAt(scene, position, shape), scene.reading, scene.theme, scene.context)
		scene.paints[position] = paint
	}

	return paint
}

// Whether a shape may paint under another: anything but a shape (or connector) without a fill.
function paintsUnder(shape: ShapeNode, paint: () => Paint): boolean {
	if (shape.hidden || shape.kind === "cxnSp") return false
	if (shape.kind !== "sp") return true

	return paint().kind !== "clear"
}

// The inherited shapes with a frame; whether each paints is read on first need.
function inheritedBehind(scene: ContrastScene): InheritedBehind[] {
	if (scene.inherited !== undefined) return scene.inherited

	const out: InheritedBehind[] = []

	for (const level of inheritedShapes(scene.deck, scene.node))
		if (level.shape.xfrm !== undefined) out.push({ box: level.shape.xfrm, node: level.node, shape: level.shape, paints: undefined })

	scene.inherited = out

	return out
}

function inheritedPaints(scene: ContrastScene, level: InheritedBehind): boolean {
	level.paints ??= paintsUnder(level.shape, () =>
		shapePaint(resolveShape(scene.deck, level.node.ref, level.shape, scene.reading), scene.reading, scene.theme, scene.context)
	)

	return level.paints
}

// The lowest contrast of the text of the slide's shape at `position` against what is behind it (the shapes before it,
// then the inherited ones), when every colour is known; undefined otherwise.
function textContrast(scene: ContrastScene, position: number): { readonly ratio: number; readonly fails: boolean } | undefined {
	const { deck, node, context } = scene
	const shapes = node.shapes
	const shape = shapes[position]
	const body = shape?.text

	if (shape === undefined || body === undefined || !bodyHasText(body)) return undefined

	const resolved = resolvedAt(scene, position, shape)
	let paint = paintAt(scene, position, shape)

	if (paint.kind === "clear") {
		const box = resolved.xfrm

		if (box === undefined) return undefined

		// Something drawn under a text without a fill of its own: its colours are not known.
		for (let behind = 0; behind < position; behind++) {
			const other = shapes[behind]

			if (other === undefined) continue

			const at = other.xfrm ?? (other.ph === undefined ? undefined : resolvedAt(scene, behind, other).xfrm)

			if (at !== undefined && overlaps(box, at) && paintsUnder(other, () => paintAt(scene, behind, other))) return undefined
		}

		for (const level of inheritedBehind(scene)) if (overlaps(box, level.box) && inheritedPaints(scene, level)) return undefined

		paint = backgroundPaint(deck, node, scene.theme, context)
	}

	if (paint.kind !== "solid") return undefined

	const fonts = {
		color: (color: ColorModel) => {
			const resolvedColor = resolveColor(color, context)

			return resolvedColor === undefined ? undefined : toRgba(resolvedColor)
		},
		typeface: () => undefined
	}
	const text = resolveBody(body, shapeBodyContext(deck, node, shape, fonts, resolved.bodyPr))
	let lowest: number | undefined
	let fails = false

	for (const paragraph of text.paragraphs) {
		for (const run of paragraph.runs) {
			if ((run.kind !== "r" && run.kind !== "fld") || run.text.trim() === "" || run.rPr.highlight !== undefined) continue

			const fill = run.rPr.fill ?? DEFAULT_TEXT

			if (fill === "none") continue

			// As the text is drawn: a link in the theme's link colour, whatever fill the run has.
			const link = inLinkColor(run.rPr.hlinkClick) ? resolveColor(LINK_TEXT, context)?.hex : undefined
			const hex = link ?? (fill.kind === "solid" ? opaque(fill.color, context) : undefined)

			if (hex === undefined) continue

			const ratio = contrastRatio(hex, paint.hex)
			const size = run.rPr.sz ?? DEFAULT_SIZE
			const large = size >= LARGE_SIZE || (run.rPr.b === true && size >= LARGE_BOLD_SIZE)

			if (ratio < (large ? MIN_CONTRAST_LARGE : MIN_CONTRAST)) fails = true

			lowest = lowest === undefined ? ratio : Math.min(lowest, ratio)
		}
	}

	return lowest === undefined ? undefined : { ratio: lowest, fails }
}

function altIssues(
	shapes: readonly ShapeNode[],
	at: { readonly slide: SlideRef; readonly index: number },
	depth: number,
	out: AccessibilityIssue[]
): void {
	for (const shape of shapes) {
		if (shape.hidden || shape.synthetic === true) continue

		if (needsAlt(shape) && !hasAlt(shape)) {
			out.push({ kind: "missingAltText", slide: at.slide, index: at.index, object: objectOf(shape) })
			continue
		}

		// A group described as a whole is read as one; one without alternative text is reported itself, above.
		if (shape.kind === "grpSp" && depth < MAX_DEPTH && shape.alt?.decorative !== true && !hasAlt(shape))
			altIssues(shape.children ?? [], at, depth + 1, out)
	}
}

// The slide's own issues (duplicate titles are the deck's: duplicateTitles). `reading` absent: no contrast is checked.
export function slideAccessibility(deck: Deck, node: SlideNode, index: number, reading?: AccessibilityReading): SlideAccessibility {
	const at = { slide: node.ref, index }
	const issues: AccessibilityIssue[] = []
	const titleShape = outlineTitleShape(node.shapes)
	const title = titleShape?.text === undefined || !bodyHasText(titleShape.text) ? undefined : bodyText(titleShape.text)

	if (title === undefined || title === "") issues.push({ kind: "missingTitle", slide: node.ref, index })

	altIssues(node.shapes, at, 0, issues)

	// Read back to front: the title first, unless decorative objects (which a screen reader skips) come before it.
	if (titleShape !== undefined && title !== undefined && title !== "") {
		const first = node.shapes.find(
			shape =>
				!shape.hidden &&
				shape.synthetic !== true &&
				shape.alt?.decorative !== true &&
				!(shape.ph !== undefined && shape.text !== undefined && !bodyHasText(shape.text))
		)

		if (first !== undefined && first !== titleShape)
			issues.push({ kind: "readingOrder", slide: node.ref, index, object: objectOf(titleShape) })
	}

	if (reading !== undefined) {
		const themeRef = themeOf(deck.nodes, node)
		const theme = themeRef === undefined ? undefined : reading.theme(themeRef.part)
		const context: ColorContext = { theme, clrMap: effectiveClrMap(deck.nodes, node) }

		const scene: ContrastScene = { deck, node, reading, theme, context, resolved: [], paints: [], inherited: undefined }

		node.shapes.forEach((shape, position) => {
			if (shape.hidden || shape.synthetic === true || shape.kind !== "sp") return

			const contrast = textContrast(scene, position)

			if (contrast?.fails === true)
				issues.push({
					kind: "lowContrast",
					slide: node.ref,
					index,
					object: objectOf(shape),
					ratio: Math.floor(contrast.ratio * 100) / 100
				})
		})
	}

	return { issues, title: title === "" ? undefined : title }
}

// Slides whose title another slide has too (letter case and white space aside): one issue per such slide.
export function duplicateTitles(
	titles: readonly { readonly slide: SlideRef; readonly index: number; readonly title: string }[]
): AccessibilityIssue[] {
	const counts = new Map<string, number>()
	const key = (title: string): string => title.toLocaleLowerCase()

	for (const each of titles) counts.set(key(each.title), (counts.get(key(each.title)) ?? 0) + 1)

	return titles
		.filter(each => (counts.get(key(each.title)) ?? 0) > 1)
		.map(each => ({ kind: "duplicateTitle", slide: each.slide, index: each.index }))
}
