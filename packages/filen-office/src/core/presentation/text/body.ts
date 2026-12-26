import { DecorationTable } from "../../docx/layout/styles"
import { cssFont, glyphWidthScale, symbolTable, symbolText, verticalMetrics, type FontRequest, type ResolvedFont } from "../../fonts/index"
import { forEachDrawingSlotRun, type DrawingSlot } from "../../fonts/drawingSlots"
import { rgba, rgbaAlpha, rgbaHex, type Paint, type Rgba, type Stroke } from "../../drawingml/index"
import type { DocxLinkTarget, DocxTextStyle } from "../../docx/layout/index"
import {
	Alignment,
	Caps,
	FRAGMENT_FLOATS,
	FRAGMENT_INTS,
	FragmentFloat,
	FragmentInt,
	LINE_FLOATS,
	LINE_INTS,
	LineFloat,
	LineInt,
	LayoutCursor,
	LayoutStatus,
	MeasureCache,
	ParagraphBuilder,
	ParagraphLayouter,
	StyleTable,
	Strike,
	TabAlignment,
	TabLeader,
	TabStops,
	TextLayout,
	clusterCount,
	kinsokuLists,
	kinsokuOf,
	type Kinsoku,
	type ParagraphGeometry,
	type TabStop,
	type TextStyle
} from "../../text/index"
import { DECORATION_FLOATS, DecorationFloat, FRAGMENT_KIND_MASK, FragmentKind } from "../../text/displayList"
import { inLinkColor } from "../actions"
import { PresentationError, type Action, type ParaProps, type RunProps } from "../model"
import type { RenderEffects, TextMath, TextPage } from "../output"
import { AutonumberCounters, autonumberText } from "./autonum"
import { resolveTextEffects, resolveTextFill, resolveTextLine } from "./color"
import { fieldText, type FieldContext } from "./fields"
import { mathBox } from "../../docx/layout/math"
import { isDisplayOmml, ommlMathTree } from "../math"
import { ellipsized, linesShown } from "./ellipsis"
import { assemblePage, MATH_OBJECT, PICTURE_BULLET_OBJECT, type PageObjects } from "./page"
import type { ResolvedBody, ResolvedParagraph, TextFonts } from "./resolve"
import { lineSpacing, paragraphSpace, PT_PX } from "./spacing"
import {
	StackedStyles,
	columnLength,
	filled,
	isStacked,
	longestWord,
	mirrorLines,
	splitUpright,
	stackUpright,
	turnOf,
	type StackedExtent
} from "./vertical"

// Lays out one DrawingML text body (resolved along its inheritance chain) into a TextPage the docx painters draw:
// paragraphs through core/text's ParagraphBuilder and ParagraphLayouter, runs as TextStyles (the font of each
// character's DrawingML slot, size, bold/italic, the 17 underline kinds, strike, baseline, caps, spacing,
// kerning, highlight), bullets as a synthetic marker plus a hanging tab to marL, columns by resuming the cursor in
// the next column, anchoring, autofit as the file stores it, and vertical text in a turned box.

export interface TextEnvironment {
	// Fonts prepared beforehand (fontRequests): resolve() is synchronous.
	readonly fonts: { resolve(request: FontRequest): ResolvedFont }
	readonly cache: MeasureCache
}

export interface LayoutOptions {
	readonly fields?: FieldContext
	// The theme's hyperlink colour slot drawn for linked runs (PowerPoint draws hyperlinks in hlink, underlined).
	readonly hyperlinks?: boolean
	// "face": lines take the face's own hhea ascent and descent rather than the font-independent single line, as
	// LibreOffice 7.5 lays out table cell text (measured; ECMA and MS-OI29500 are silent).
	readonly lineMetrics?: "fontIndependent" | "face"
	// An autofit "normal" body's scale is found as it is laid out: the largest its text fits the box at (ODF
	// style:shrink-to-fit names none, LibreOffice finds it so), not the fontScale it carries.
	readonly shrinkOnLayout?: boolean
	// false: a vertOverflow ellipsis body lays every line out uncut (the editor's caret moves through every line; a
	// WordArt warp fits every line to the shape).
	readonly ellipsis?: false
	// The columns of a stacked shape sized to its text take its longest line, not only its longest word (columnLength).
	readonly columnsGrow?: boolean
}

// Text runs one body may hold: larger bodies are refused before any layout.
export const MAX_BODY_RUNS = 100_000

export interface BodyLayout {
	readonly page: TextPage
	// The laid-out lines in page px (for hit testing; the page carries copies).
	readonly layout: TextLayout
	readonly styles: StyleTable
	// The height the text needs (spAutoFit grows the shape to it, insets excluded), px.
	readonly height: number
	// Whether the text runs past the box (it is drawn anyway).
	readonly overflow: boolean
	// The scale sizes and point spacing were laid out at (an autofit "normal" body's).
	readonly scale: number
	// How the page is turned onto the box (turnOf): 90 (vert, eaVert, mongolianVert), 270 (vert270) or 0. The page's
	// width and height are the turned box's.
	readonly turn: 0 | 90 | 270
	// Per paragraph, the length of the generated marker (bullet or number and its tab) its text starts with.
	readonly prefixes: Int32Array
	// Per paragraph p, its model runs' end offsets in its text are runEnds[runStarts[p] .. runStarts[p + 1]).
	readonly runStarts: Int32Array
	readonly runEnds: Int32Array
}

const ALIGNMENT: Readonly<Record<string, number>> = {
	l: Alignment.START,
	ctr: Alignment.CENTER,
	r: Alignment.END,
	just: Alignment.BOTH,
	justLow: Alignment.BOTH,
	dist: Alignment.DISTRIBUTE,
	thaiDist: Alignment.DISTRIBUTE
}

const TAB_ALIGNMENT: Readonly<Record<string, number>> = {
	l: TabAlignment.START,
	ctr: TabAlignment.CENTER,
	r: TabAlignment.END,
	dec: TabAlignment.DECIMAL
}

// DrawingML underline kinds (ST_TextUnderlineType) as the painters name them (ST_Underline, WordprocessingML).
const UNDERLINE_STYLE: Readonly<Record<string, string>> = {
	sng: "single",
	words: "single",
	dbl: "double",
	heavy: "thick",
	dotted: "dotted",
	dottedHeavy: "dottedHeavy",
	dash: "dash",
	dashHeavy: "dashedHeavy",
	dashLong: "dashLong",
	dashLongHeavy: "dashLongHeavy",
	dotDash: "dotDash",
	dotDashHeavy: "dashDotHeavy",
	dotDotDash: "dotDotDash",
	dotDotDashHeavy: "dashDotDotHeavy",
	wavy: "wave",
	wavyHeavy: "wavyHeavy",
	wavyDbl: "wavyDouble"
}

const EMU_PX = 9525
// The face drawn when neither the run, the theme nor the fallbacks name one.
const DEFAULT_TYPEFACE = "Arial"
// a:rPr@sz default (ECMA-376 §21.1.2.3.9): 18 pt.
const DEFAULT_SIZE = 1800
// Superscript and subscript size: LibreOffice's DFLT_ESC_PROP (58%), which it applies to a:rPr@baseline (PowerPoint
// documents none).
const ESCAPEMENT_SIZE = 0.58
// a:pPr@defTabSz default: one inch.
const DEFAULT_TAB = 96
const BLACK = rgba("000000")

// What one run looks like, resolved: the interned TextStyle plus the page table entries it draws with.
interface RunLook {
	readonly style: TextStyle
	readonly text: DocxTextStyle
	readonly slot: DrawingSlot
}

// A single line of DrawingML text depends on the point size only, whatever the face: ECMA-376 §21.1.2.2.5 (lnSpc)
// determines the spacing "by the point size of the largest piece of text within a line". Neither ECMA nor
// MS-OI29500 gives the factor, so it is LibreOffice 7.5's, as measured (the fallback RULES allow where PowerPoint
// documents nothing): its EditEngine lays presentation text out font-independently (ImpEditEngine, FixedCellHeight:
// ImplCalculateFontIndependentLineSpacing) at 1.2 times the size with the baseline at the size, which its PDFs show
// on every corpus face (line pitch 1.200, first baseline 1.000 of the size).
const SINGLE_LINE = verticalMetrics(1000, 1000, -200, 0, 1000, -200, 0, 1000, 200, false)
const lineFonts = new WeakMap<ResolvedFont, Map<number, ResolvedFont>>()

// `lineScale` scales the single line against the drawn size: a paragraph's marker (bullet or number) drawn at
// `factor` times the text's size takes 1 / factor, so its line is the text's. LibreOffice's EditEngine draws the
// marker outside the text's lines, so a larger bullet never makes the first line taller (measured, LibreOffice 7.5;
// ECMA and MS-OI29500 are silent). With `face`, the face's own metrics are kept (scaled the same way).
function withSingleLine(font: ResolvedFont, lineScale: number, face: boolean): ResolvedFont {
	if (face) return lineScale === 1 || font.metrics === null ? font : { ...font, metrics: scaledMetrics(font.metrics, lineScale) }

	let scales = lineFonts.get(font)

	if (scales === undefined) {
		scales = new Map()
		lineFonts.set(font, scales)
	}

	let out = scales.get(lineScale)

	if (out === undefined) {
		const metrics =
			lineScale === 1
				? SINGLE_LINE
				: verticalMetrics(
						1000,
						1000 * lineScale,
						-200 * lineScale,
						0,
						1000 * lineScale,
						-200 * lineScale,
						0,
						1000 * lineScale,
						200 * lineScale,
						false
					)

		// Published metrics of the nominal size ("original"), so a substitute's size correction does not change it.
		out = { ...font, metrics, metricsBasis: "original" }
		scales.set(lineScale, out)
	}

	return out
}

function scaledMetrics(metrics: NonNullable<ResolvedFont["metrics"]>, scale: number): NonNullable<ResolvedFont["metrics"]> {
	return verticalMetrics(
		metrics.unitsPerEm,
		metrics.hheaAscender * scale,
		metrics.hheaDescender * scale,
		metrics.hheaLineGap * scale,
		metrics.typoAscender * scale,
		metrics.typoDescender * scale,
		metrics.typoLineGap * scale,
		metrics.winAscent * scale,
		metrics.winDescent * scale,
		metrics.useTypoMetrics
	)
}

interface SessionMath extends TextMath {
	readonly paragraph: number
	readonly width: number
	readonly ascent: number
	readonly descent: number
}

// Per layout call: the style table, the page tables and the interning of both.
class Session {
	readonly styles: StyleTable
	// What lines are laid out by, `styles` but for stacked text; the same ids.
	readonly lines: StyleTable
	readonly stacked: boolean
	readonly decorations = new DecorationTable()
	readonly docxStyles: DocxTextStyle[] = []
	readonly paints: Paint[] = []
	readonly strokes: Stroke[] = []
	readonly effects: RenderEffects[] = []
	readonly links: DocxLinkTarget[] = []
	readonly linkInts: number[] = []
	// Picture bullets: the paragraph, its marker's style and the image part (drawn over the marker's place).
	readonly pictureBullets: { readonly paragraph: number; readonly style: number; readonly part: string }[] = []
	// Equations laid out as inline boxes (the box's object id indexes this): drawn over their boxes.
	readonly maths: SessionMath[] = []
	// Per style id, the run's font size as drawn before any superscript or subscript reduction (px): percentage
	// paragraph spacing is taken from it.
	readonly sizes: number[] = []
	private readonly looks = new Map<string, number>()
	private readonly paintKeys = new Map<string, number>()
	private readonly strokeKeys = new Map<string, number>()
	private readonly effectKeys = new Map<string, number>()
	private readonly linkKeys = new Map<string, number>()

	readonly env: TextEnvironment
	readonly body: ResolvedBody
	readonly scale: number
	// The single line against the drawn size: 1, or (spacing scale / scale) where lines keep their pitch while the
	// glyphs shrink.
	readonly lineFactor: number
	readonly options: LayoutOptions

	// The paragraph being built lays its lines out at its faces' own ascent and descent (fontIndependentOff).
	faceLines = false

	constructor(env: TextEnvironment, body: ResolvedBody, scale: number, options: LayoutOptions, lineFactor = 1) {
		this.env = env
		this.body = body
		this.scale = scale
		this.lineFactor = lineFactor
		this.options = options
		// Face metrics measure ascent plus descent without the line gap ("hhea"); the font-independent single line
		// measures the same under either rule.
		this.styles = new StyleTable(
			env.cache,
			options.lineMetrics === "face" || body.paragraphs.some(paragraph => fontIndependentOff(paragraph.pPr)) ? "hhea" : "gdi"
		)
		this.stacked = isStacked(body.bodyPr.vertical)
		this.lines = this.stacked ? new StackedStyles(this.styles) : this.styles
	}

	paint(paint: Paint): number {
		const key = paintKey(paint)
		let index = this.paintKeys.get(key)

		if (index === undefined) {
			index = this.paints.length
			this.paints.push(paint)
			this.paintKeys.set(key, index)
		}

		return index
	}

	stroke(stroke: Stroke): number {
		const key = JSON.stringify({ ...stroke, customDash: stroke.customDash === null ? null : Array.from(stroke.customDash) })
		let index = this.strokeKeys.get(key)

		if (index === undefined) {
			index = this.strokes.length
			this.strokes.push(stroke)
			this.strokeKeys.set(key, index)
		}

		return index
	}

	effect(effects: RenderEffects): number {
		const key = JSON.stringify(effects)
		let index = this.effectKeys.get(key)

		if (index === undefined) {
			index = this.effects.length
			this.effects.push(effects)
			this.effectKeys.set(key, index)
		}

		return index
	}

	link(action: Action): number {
		const target: DocxLinkTarget | undefined = linkTarget(action)

		if (target === undefined) return -1

		const key = target.kind === "external" ? `e${target.href}` : `i${target.anchor}`
		let index = this.linkKeys.get(key)

		if (index === undefined) {
			index = this.links.length
			this.links.push(target)
			this.linkKeys.set(key, index)
		}

		return index
	}

	// The style id of a run's look in `slot`.
	// `marker`: the paragraph's bullet or number, whose size does not set the line's height.
	look(props: RunProps, slot: DrawingSlot, sizeFactor = 1, colorOverride?: Rgba, fontOverride?: string, marker = false): number {
		const key = lookKey(props, slot, sizeFactor, colorOverride, fontOverride, marker, this.faceLines)
		const known = this.looks.get(key)

		if (known !== undefined) return known

		const look = this.build(props, slot, sizeFactor, colorOverride, fontOverride, marker)
		const id = this.styles.add(look.style)

		if (this.stacked) this.lines.add(look.style)

		this.looks.set(key, id)
		this.docxStyles[id] = look.text
		this.sizes[id] = ((props.sz ?? DEFAULT_SIZE) / 100) * PT_PX * this.scale * sizeFactor

		return id
	}

	private build(
		props: RunProps,
		slot: DrawingSlot,
		sizeFactor: number,
		colorOverride: Rgba | undefined,
		fontOverride: string | undefined,
		marker: boolean
	): RunLook {
		const fonts = this.body.fonts
		const colorOf = fonts.color
		const baseSize = ((props.sz ?? DEFAULT_SIZE) / 100) * PT_PX * this.scale * sizeFactor
		const escaped = (props.baseline ?? 0) !== 0
		const size = escaped ? baseSize * ESCAPEMENT_SIZE : baseSize
		const shift = ((props.baseline ?? 0) / 100000) * baseSize
		const drawn = this.env.fonts.resolve(fontRequest(props, slot, fonts, fontOverride))
		const font = withSingleLine(
			drawn,
			(marker && sizeFactor > 0 ? 1 / sizeFactor : 1) * this.lineFactor,
			this.options.lineMetrics === "face" || this.faceLines
		)
		const sizePt = (props.sz ?? DEFAULT_SIZE) / 100
		const kerning = props.kern === undefined || props.kern === 0 || sizePt * 100 >= props.kern
		const letterSpacing = ((props.spc ?? 0) / 100) * PT_PX
		const linked = this.options.hyperlinks !== false && props.hlinkClick !== undefined && linkTarget(props.hlinkClick) !== undefined
		// A recoloured hyperlink (color "tx") keeps the run's own colour; the underline below applies either way.
		const hlink = linked && inLinkColor(props.hlinkClick) ? colorOf({ kind: "scheme", slot: "hlink" }) : undefined
		const fill =
			colorOverride !== undefined
				? { kind: "color" as const, color: colorOverride }
				: resolveTextFill(props.fill ?? solidText, colorOf, BLACK)
		const color = hlink ?? (fill.kind === "color" ? fill.color : fill.kind === "paint" ? averagePaint(fill.paint) : BLACK)
		// Hyperlinked text is underlined whatever its style says (an inherited or written u="none" included):
		// PowerPoint draws every hyperlink underlined, as LibreOffice 7.5 does (measured; ECMA is silent).
		const underline = linked && (props.u === undefined || props.u === "none") ? "sng" : (props.u ?? "none")
		const underlineColor =
			props.uFill !== undefined && props.uFill !== "text"
				? (() => {
						const resolved = resolveTextFill(props.uFill, colorOf, color)

						return resolved.kind === "color" ? resolved.color : undefined
					})()
				: undefined
		const highlight = props.highlight === undefined ? undefined : colorOf(props.highlight)
		const outline =
			props.ln === undefined || props.ln === "none" ? undefined : resolveTextLine(props.ln, colorOf, paint => this.paint(paint))
		const alpha = hlink === undefined && fill.kind === "color" ? rgbaAlpha(fill.color) : 1
		const textColor = fill.kind === "none" && outline === undefined ? "" : rgbaHex(color)
		// What strikes, and underlines without a fill of their own, are drawn in.
		const ink = `${textColor}|${alpha}`
		const style: TextStyle = {
			font,
			size,
			kerning,
			letterSpacing,
			...(props.cap === "all" ? { caps: Caps.CAPS } : props.cap === "small" ? { caps: Caps.SMALL_CAPS } : {}),
			...(shift !== 0 ? { baselineShift: shift } : {}),
			...(underline !== "none"
				? { underline: this.decorations.underline(UNDERLINE_STYLE[underline] ?? "single", hexOf(underlineColor), ink) }
				: {}),
			...(underline === "words" ? { underlineWords: true } : {}),
			...(props.strike === "sngStrike" ? { strike: Strike.SINGLE } : props.strike === "dblStrike" ? { strike: Strike.DOUBLE } : {}),
			ink,
			...(highlight !== undefined ? { highlight: this.decorations.color(rgbaHex(highlight)) } : {})
		}
		const css = cssFont(drawn, size)
		const extents = this.env.cache.measurer.fontExtents(css)
		const effects = props.effects === undefined ? [] : resolveTextEffects(props.effects, colorOf)
		const text: DocxTextStyle = {
			font: css,
			smallCapsFont: cssFont(drawn, size * 0.7),
			color: textColor,
			kerning,
			// As the style table stores them.
			letterSpacing: letterSpacing / glyphWidthScale(drawn),
			scaleX: glyphWidthScale(drawn),
			shift,
			ascent: extents.ascent,
			descent: extents.descent,
			revision: 0,
			...(hlink === undefined && fill.kind === "paint" ? { paint: this.paint(fill.paint) } : {}),
			...(fill.kind === "none" ? { alpha: 0 } : alpha < 1 ? { alpha } : {}),
			...(outline === undefined ? {} : { outline: this.stroke(outline) }),
			...(effects.length === 0 ? {} : { effects: this.effect(effects) })
		}

		return { style, text, slot }
	}
}

const solidText = { kind: "solid" as const, color: { kind: "scheme" as const, slot: "tx1" as const } }

function hexOf(color: Rgba | undefined): string | undefined {
	return color === undefined ? undefined : rgbaHex(color)
}

function averagePaint(paint: Paint): Rgba {
	if (paint.kind === "solid") return paint.color
	if (paint.kind === "pattern") return paint.foreground
	if (paint.kind === "linear" || paint.kind === "path" || paint.kind === "gradient") return paint.stops.colors[0] ?? BLACK

	return BLACK
}

function paintKey(paint: Paint): string {
	if (paint.kind === "linear" || paint.kind === "path" || paint.kind === "gradient") {
		return JSON.stringify({ ...paint, stops: { offsets: Array.from(paint.stops.offsets), colors: Array.from(paint.stops.colors) } })
	}

	return JSON.stringify(paint)
}

function linkTarget(action: Action): DocxLinkTarget | undefined {
	switch (action.kind) {
		case "url":
			return { kind: "external", href: action.href, tooltip: undefined }
		case "slide":
			return { kind: "internal", anchor: `slide:${action.slide}`, tooltip: undefined }
		case "internal":
			return { kind: "internal", anchor: `jump:${action.jump}`, tooltip: undefined }
		case "customShow":
			return { kind: "internal", anchor: `show:${action.id}:${action.returnAfter ? 1 : 0}`, tooltip: undefined }
		// Playing the shape's media navigates nowhere: the show runs it on click, the text carries no link.
		case "media":
		case "refused":
			return undefined
	}
}

function lookKey(
	props: RunProps,
	slot: DrawingSlot,
	sizeFactor: number,
	colorOverride: Rgba | undefined,
	fontOverride: string | undefined,
	marker: boolean,
	faceLines: boolean
): string {
	return JSON.stringify(
		[props, slot, sizeFactor, colorOverride ?? null, fontOverride ?? null, marker, faceLines],
		(_key, value: unknown) => (value instanceof Float64Array ? Array.from(value) : value)
	)
}

// The font a run draws `slot` characters with: the slot's own typeface, theme references resolved, else the latin
// one (PowerPoint falls back to it), else the theme's minor font.
function fontRequest(props: RunProps, slot: DrawingSlot, fonts: TextFonts, fontOverride: string | undefined): FontRequest {
	const lang = slot === "ea" || slot === "cs" ? (props.altLang ?? props.lang) : props.lang
	// An empty typeface, written or resolved through the theme, is no typeface (LibreOffice 7.5 draws such text in
	// its default, Arial-metric face; ECMA and MS-OI29500 are silent).
	const typeface = (value: string | undefined): string | undefined => {
		const resolved = value === undefined || value === "" ? undefined : fonts.typeface(value, lang)

		return resolved === "" ? undefined : resolved
	}
	const own = slot === "ea" ? props.ea : slot === "cs" ? props.cs : slot === "sym" ? props.sym : props.latin
	const family =
		fontOverride ??
		typeface(own?.typeface) ??
		typeface(props.latin?.typeface) ??
		typeface(slot === "ea" ? "+mn-ea" : slot === "cs" ? "+mn-cs" : "+mn-lt") ??
		typeface("+mn-lt") ??
		DEFAULT_TYPEFACE

	return {
		family,
		bold: props.b === true,
		italic: props.i === true,
		slot: slot === "ea" ? "eastAsia" : slot === "cs" ? "cs" : "ascii"
	}
}

// Every font a body draws with, for FontManager.prepare before layoutBody.
export function fontRequests(body: ResolvedBody): FontRequest[] {
	const out = new Map<string, FontRequest>()
	const add = (props: RunProps): void => {
		for (const slot of ["latin", "ea", "cs", "sym"] as const) {
			const request = fontRequest(props, slot, body.fonts, undefined)

			out.set(`${request.family}\u0000${request.bold ? 1 : 0}${request.italic ? 1 : 0}${request.slot}`, request)
		}
	}

	for (const paragraph of body.paragraphs) {
		add(paragraph.endRPr)

		for (const run of paragraph.runs) if (run.kind !== "opaque") add(run.rPr)

		const bullet = paragraph.pPr.buFont

		if (bullet !== undefined && bullet !== "text" && bullet.typeface !== "") {
			out.set(`${bullet.typeface}\u0000000ascii`, {
				family: body.fonts.typeface(bullet.typeface, undefined) ?? bullet.typeface,
				bold: false,
				italic: false,
				slot: "ascii"
			})
		}
	}

	return [...out.values()]
}

// The compiled lists a run's language breaks with. Cached per shared list object (kinsokuOf), never per language tag:
// the tag comes from the file, so a per-tag cache would grow with every distinct rPr@lang a document carries.
export function kinsokuFor(lang: string | undefined): Kinsoku | null {
	const lists = kinsokuLists(lang, false)

	return lists === null ? null : kinsokuOf(lists)
}

// The first run's properties: the colour and font of the bullet, the first guess of the size spacing is taken from.
function firstRunProps(paragraph: ResolvedParagraph): RunProps {
	for (const run of paragraph.runs) if (run.kind !== "opaque") return run.rPr

	return paragraph.endRPr
}

function hasText(paragraph: ResolvedParagraph): boolean {
	for (const run of paragraph.runs) {
		if (run.kind === "br") return true
		if (run.text.length > 0) return true
	}

	return false
}

// Appends a paragraph's marker (bullet character, number or picture stand-in) and its tab when it leaves room for
// one; returns its length.
function appendBullet(
	session: Session,
	builder: ParagraphBuilder,
	paragraph: ResolvedParagraph,
	counters: AutonumberCounters,
	index: number
): number {
	const pPr = paragraph.pPr
	const bullet = pPr.bullet

	if (bullet === undefined || bullet.kind === "none" || !hasText(paragraph)) {
		if (bullet?.kind !== "autoNum") counters.skip(paragraph.level)

		return 0
	}

	// The marker is no part of a hyperlink its first run carries: drawn without the link's colour and underline.
	const { hlinkClick: _link, ...first } = firstRunProps(paragraph)
	let text: string
	let font: string | undefined

	if (bullet.kind === "autoNum") {
		text = autonumberText(bullet.scheme, counters.next(paragraph.level, bullet.scheme, bullet.startAt ?? 1))
	} else {
		counters.skip(paragraph.level)
		// A picture bullet keeps a bullet character's place, drawn transparent: the picture is drawn over it.
		text = bullet.kind === "char" ? bullet.char : "•"
	}

	if (text.length === 0) return 0

	const buFont = pPr.buFont

	// An empty bullet typeface is none: the bullet takes the text's font.
	if (bullet.kind === "char" && buFont !== undefined && buFont !== "text" && buFont.typeface !== "") {
		const family = session.body.fonts.typeface(buFont.typeface, undefined) ?? buFont.typeface
		const table = symbolTable(family)

		// Symbol fonts draw their characters as the Unicode ones they show, in the text's font.
		if (table === undefined) font = family
		else text = symbolText(table, text)
	}

	const size = pPr.buSz
	const factor = size === undefined || size === "text" ? 1 : "pct" in size ? size.pct / 100000 : size.pts / (first.sz ?? DEFAULT_SIZE)
	const colorModel = pPr.buClr
	const color = colorModel === undefined || colorModel === "text" ? undefined : session.body.fonts.color(colorModel)
	// A picture bullet's place: the marker drawn transparent, without outline or effects.
	const { effects: _effects, ...plain } = first
	const props: RunProps = {
		...(bullet.kind === "blip" ? plain : first),
		u: "none",
		strike: "noStrike",
		baseline: 0,
		...(bullet.kind === "autoNum" ? {} : { b: false, i: false }),
		...(bullet.kind === "blip" ? { fill: "none" as const, ln: "none" as const } : {})
	}
	const style = session.look(props, "latin", Math.max(0.05, Math.min(4, factor)), bullet.kind === "blip" ? undefined : color, font, true)
	const before = builder.length

	if (bullet.kind === "blip") session.pictureBullets.push({ paragraph: index, style, part: bullet.part })

	builder.append(text, style)

	// The marker sits at marL + indent and a hanging tab takes the text to marL. When the marker reaches marL or
	// beyond, the text follows it directly rather than going to the next default tab stop (LibreOffice 7.5, measured;
	// ECMA and MS-OI29500 are silent).
	const room = -firstLineIndent(pPr) / EMU_PX
	const width = session.stacked
		? clusterCount(text, 0, text.length) * (session.styles.em[style] ?? 0)
		: session.env.cache.width(session.styles.fontKey[style] ?? 0, text, 0, text.length)

	if (width < room) builder.tab(style)

	return builder.length - before
}

// Appends the paragraph's runs, recording where each model run ends in the paragraph text (one entry per run).
function appendRuns(
	session: Session,
	builder: ParagraphBuilder,
	paragraph: ResolvedParagraph,
	source: number,
	fields: FieldContext,
	runEnds: number[]
): void {
	for (const run of paragraph.runs) {
		if (run.kind === "br") {
			builder.lineBreak(session.look(run.rPr, "latin"))
			runEnds.push(builder.length)
			continue
		}

		if (run.kind === "math" && appendMath(session, builder, run.omml, run.rPr, source)) {
			runEnds.push(builder.length)
			continue
		}

		const props = run.kind === "opaque" ? paragraph.defRPr : run.rPr
		// A field's names in its run's language (a:rPr@lang, the paragraph's and the chain's merged in).
		const text = run.kind === "fld" ? fieldText(run.type, run.text, fields, props.lang) : run.text

		if (text.length === 0) {
			runEnds.push(builder.length)
			continue
		}

		const symbol =
			props.sym === undefined
				? undefined
				: symbolTable(session.body.fonts.typeface(props.sym.typeface, undefined) ?? props.sym.typeface)
		const start = builder.length

		forEachDrawingSlotRun(text, props.sym !== undefined, "latin", (from, to, slot) => {
			let piece = text.slice(from, to)

			if (slot === "sym" && symbol !== undefined) piece = symbolText(symbol, piece)

			builder.append(piece, session.look(props, slot))
		})

		if (run.kind !== "opaque" && props.hlinkClick !== undefined) {
			const link = session.link(props.hlinkClick)

			if (link >= 0) appendLink(session.linkInts, source, start, builder.length, link)
		}

		runEnds.push(builder.length)
	}
}

// Adds the link range of a run's text; a run going on with the link before it (a link split by formatting) extends that
// link's range.
function appendLink(linkInts: number[], source: number, start: number, end: number, link: number): void {
	const last = linkInts.length - 4

	if (last >= 0 && linkInts[last] === source && linkInts[last + 2] === start && linkInts[last + 3] === link) linkInts[last + 2] = end
	else linkInts.push(source, start, end, link)
}

// An equation as an inline box of its laid-out size, in its run's font and colour; false when it has no tree (its
// text is laid out instead).
function appendMath(session: Session, builder: ParagraphBuilder, omml: string, rPr: RunProps, source: number): boolean {
	const tree = ommlMathTree(omml)

	if (tree === undefined) return false

	const style = session.look(rPr, "latin")
	const size = session.sizes[style] ?? 0
	const font = session.styles.fontKey[style] ?? 0
	const cache = session.env.cache
	const display = isDisplayOmml(omml)
	const box = mathBox(tree, size, display, (text, at) => (size > 0 ? (cache.width(font, text, 0, text.length) * at) / size : 0))
	const id = session.maths.length

	session.maths.push({
		tree,
		size,
		color: session.docxStyles[style]?.color ?? "",
		display,
		paragraph: source,
		width: box.width,
		ascent: box.ascent,
		descent: box.descent
	})
	// Stacked text is laid out along its columns, where an upright equation takes its height.
	builder.object(style, session.stacked ? box.ascent + box.descent : box.width, box.ascent, box.descent, id)

	return true
}

// m:oMathParaPr's m:jc: a paragraph that is one equation on its own line is aligned as the equation says (centred
// unless it says otherwise), whatever a:pPr@algn says, as PowerPoint draws it.
function equationAlignment(paragraph: ResolvedParagraph): number | undefined {
	let align: string | undefined

	for (const run of paragraph.runs) {
		if (run.kind === "r" && run.text === "") continue
		if (run.kind !== "math" || align !== undefined || !isDisplayOmml(run.omml)) return undefined

		align = ommlMathTree(run.omml)?.attributes?.align ?? "centerGroup"
	}

	return align === undefined ? undefined : align === "left" ? Alignment.START : align === "right" ? Alignment.END : Alignment.CENTER
}

function geometryOf(
	paragraph: ResolvedParagraph,
	left: number,
	width: number,
	spacing: ReturnType<typeof lineSpacing>,
	wrap: boolean,
	rtl: boolean,
	stacked: boolean
): ParagraphGeometry {
	const pPr: ParaProps = paragraph.pPr
	let alignment = equationAlignment(paragraph) ?? ALIGNMENT[pPr.algn ?? "l"] ?? Alignment.START

	// a:pPr@algn names physical sides; core/text's START is the right edge of a right-to-left paragraph.
	if (rtl && alignment === Alignment.START) alignment = Alignment.END
	else if (rtl && alignment === Alignment.END) alignment = Alignment.START
	// Stacked characters keep their pitch: the justify family leaves them at the column's top.
	else if (stacked && alignment >= Alignment.BOTH) alignment = Alignment.START

	const stops: TabStop[] = (pPr.tabs ?? []).map(tab => ({
		position: tab.pos / EMU_PX,
		alignment: (TAB_ALIGNMENT[tab.algn] ?? TabAlignment.START) as TabStop["alignment"],
		leader: TabLeader.NONE
	}))

	return {
		// An unwrapped right-to-left line starts at the column's own right edge: near zero, where the layout's 32 bit
		// floats keep fractions of a px.
		left: rtl && !wrap ? left + width - UNWRAPPED : left,
		width: wrap ? width : UNWRAPPED,
		startIndent: (pPr.marL ?? 0) / EMU_PX,
		endIndent: wrap ? (pPr.marR ?? 0) / EMU_PX : 0,
		firstLineIndent: firstLineIndent(pPr) / EMU_PX,
		rtl,
		alignment: (wrap ? alignment : Alignment.START) as ParagraphGeometry["alignment"],
		tabs: stops.length === 0 ? null : new TabStops(stops),
		defaultTabStop: pPr.defTabSz === undefined || pPr.defTabSz <= 0 ? DEFAULT_TAB : pPr.defTabSz / EMU_PX,
		lineRule: spacing.rule,
		lineSpacing: spacing.value,
		editEngineSpacing: true
	}
}

// a:pPr@indent (EMU), the first line's offset from marL, kept from reaching before the text box's start edge: a
// hanging indent wider than marL starts the first line at the edge, as LibreOffice 7.5 lays it out (measured;
// ECMA-376 §21.1.2.2.7 and MS-OI29500 are silent on an indent past the edge).
function firstLineIndent(pPr: ParaProps): number {
	return Math.max(pPr.indent ?? 0, -Math.max(0, pPr.marL ?? 0))
}

// ODF style:font-independent-line-spacing="false" (ODF 1.3 Part 3 §20.297): the paragraph's lines take the height of
// its faces' ascent and descent, as LibreOffice 7.5 lays them out without external leading (measured), instead of
// the font-independent single line.
function fontIndependentOff(pPr: ParaProps): boolean {
	return pPr.fontIndependentLineSpacing === false
}

// Takes the sum of two 32 bit floats to no less than the lengths they were rounded from.
const FLOAT_CEIL = 1 + 2 ** -23

// The width an unwrapped paragraph (wrap="none") is laid out in: one line per paragraph and line break.
const UNWRAPPED = 1e7

export function layoutBody(
	resolved: ResolvedBody,
	// The text box (px): the text rectangle minus the insets, turned (width and height swapped) when turnOf(vert)
	// turns the body, as the renderer places it.
	textBox: { readonly width: number; readonly height: number },
	env: TextEnvironment,
	options: LayoutOptions = {}
): BodyLayout {
	let runCount = 0

	for (const paragraph of resolved.paragraphs) runCount += paragraph.runs.length

	if (runCount > MAX_BODY_RUNS) throw new PresentationError("tooLarge", `${runCount} text runs in one body`)

	const bodyPr = resolved.bodyPr
	const normal = bodyPr.autofit === "normal"
	const reduction = normal ? Math.max(0, bodyPr.lineSpacingReduction) : 0
	const box = sizedColumns(bodyPr) ? stackedBox(resolved, textBox, env, options) : textBox
	const given = layoutAt(resolved, box, env, options, normal ? Math.max(0.01, bodyPr.fontScale) : 1, reduction)

	if (!normal || options.shrinkOnLayout !== true || !given.overflow) return given

	// What must fit: the body without its trailing empty paragraphs (LibreOffice 7.5 leaves them out of the fit).
	const fitted = withoutTrailingEmpty(resolved)
	const stacked = isStacked(bodyPr.vertical)
	const room = (stacked ? box.width : box.height) * FIT_ALLOWANCE
	const fitsAt = (scale: number, spacing: number): boolean =>
		layoutAt(fitted, box, env, options, scale, reduction, spacing).height <= room

	if (fitsAt(given.scale, given.scale)) return given

	// LibreOffice 7.5 shrinks the glyphs first, its lines keeping their pitch and the paragraphs their spacing (measured:
	// tika__testODP_NPE slide 11, TextFitToSizeScale 92%, its line pitch the unscaled 1.2 times the size); a body its
	// glyphs cannot fit shrinks whole (lo__trailing-paragraphs: one 40 pt line in a 1 cm box).
	const glyphs = largestFit(scale => fitsAt(scale, given.scale), MIN_GLYPH_SCALE, given.scale)

	if (glyphs !== undefined) return layoutAt(resolved, box, env, options, glyphs, reduction, given.scale)

	const whole = largestFit(scale => fitsAt(scale, scale), MIN_SCALE, given.scale) ?? MIN_SCALE

	return layoutAt(resolved, box, env, options, whole, reduction)
}

// Whether a body's text is stacked in columns its shape is sized to.
function sizedColumns(bodyPr: ResolvedBody["bodyPr"]): boolean {
	return isStacked(bodyPr.vertical) && bodyPr.wrap && bodyPr.autofit === "shape"
}

// Whether a stacked shape sized to its text is just as high as its longest line: text typed on makes its columns longer
// (LayoutOptions.columnsGrow), where a shape given another height wraps it.
export function fillsColumns(
	resolved: ResolvedBody,
	box: { readonly width: number; readonly height: number },
	env: TextEnvironment,
	options: LayoutOptions
): boolean {
	const bodyPr = resolved.bodyPr

	if (!sizedColumns(bodyPr)) return false

	return filled(stackedExtent(resolved, box, env, options), box.height, columnsOf(bodyPr), Math.max(0, bodyPr.columnSpacing))
}

function stackedExtent(
	resolved: ResolvedBody,
	box: { readonly width: number; readonly height: number },
	env: TextEnvironment,
	options: LayoutOptions
): StackedExtent {
	const extent: StackedExtent = { word: 0, line: 0, cell: Infinity }

	layoutAt({ ...resolved, bodyPr: { ...resolved.bodyPr, wrap: false, columns: 1 } }, box, env, options, 1, 0, 1, extent)

	return extent
}

// The text box of a stacked body whose shape is sized to its text, as high as its columns are long (columnLength).
function stackedBox(
	resolved: ResolvedBody,
	box: { readonly width: number; readonly height: number },
	env: TextEnvironment,
	options: LayoutOptions
): { readonly width: number; readonly height: number } {
	const extent = stackedExtent(resolved, box, env, options)
	const columns = columnsOf(resolved.bodyPr)
	const gap = Math.max(0, resolved.bodyPr.columnSpacing)

	return { width: box.width, height: columnLength(extent, box.height, box.width, columns, gap, options.columnsGrow === true) }
}

function columnsOf(bodyPr: ResolvedBody["bodyPr"]): number {
	return Math.max(1, Math.min(16, Math.trunc(bodyPr.columns)))
}

// The largest scale in [from, to] `fits` holds at, to within SHRINK_STEPS halvings; undefined when `from` does not fit.
function largestFit(fits: (scale: number) => boolean, from: number, to: number): number | undefined {
	if (!fits(from)) return undefined

	let low = from
	let high = to

	for (let step = 0; step < SHRINK_STEPS; step++) {
		const scale = (low + high) / 2

		if (fits(scale)) low = scale
		else high = scale
	}

	return low
}

// A body without the empty paragraphs it ends with (its first paragraph always kept); the body itself when it ends with
// text.
function withoutTrailingEmpty(resolved: ResolvedBody): ResolvedBody {
	const paragraphs = resolved.paragraphs
	let end = paragraphs.length

	while (end > 1 && paragraphs[end - 1]?.runs.every(run => run.kind === "r" && run.text === "") === true) end--

	return end === paragraphs.length ? resolved : { ...resolved, paragraphs: paragraphs.slice(0, end) }
}

// How far past its box (as we lay it out) a body may run and count as fitting, measured against LibreOffice 7.5's own
// TextFitToSizeScale on tika__testODP_NPE: slide 11 at its 92%, wrapped into the same 14 lines LibreOffice draws with
// the pitch kept, runs 4.4% past the box and fits; slide 20, 3.1% past at 100%, is left; slide 26, 6.2% past, is
// shrunk. Our line pitch is LibreOffice's (1.2 times the size, a probe of five 28 pt lines: 5.926 cm in both), so the
// remainder lies in what its fit measures, which LibreOffice exposes no further (7.5 has no font or spacing scale
// properties beside TextFitToSizeScale).
const FIT_ALLOWANCE = 1.045

// The least the glyphs alone shrink to before the lines shrink too (LibreOffice's glyph shrinks on the corpus stay
// above 90%; a body needing less than half shrinks whole).
const MIN_GLYPH_SCALE = 0.5

// The least scale a body shrinks to, and the halvings that find its scale (1/128 of the range).
const MIN_SCALE = 0.01
const SHRINK_STEPS = 7

// One layout at `scale` (sizes and point spacing) with `reduction` off proportional line spacing.
function layoutAt(
	resolved: ResolvedBody,
	box: { readonly width: number; readonly height: number },
	env: TextEnvironment,
	options: LayoutOptions,
	scale: number,
	reduction: number,
	// The scale lines and paragraph spacing are laid out at: `scale`, or another where the glyphs alone shrink.
	spacingScale = scale,
	// Takes what a stacked body's columns are measured by (laid out unwrapped).
	extent?: StackedExtent
): BodyLayout {
	const bodyPr = resolved.bodyPr
	const vertical = bodyPr.vertical
	const turn = turnOf(vertical)
	const stacked = isStacked(vertical)
	const sideways = vertical === "eaVert" || vertical === "mongolianVert"
	// Stacked columns are laid out horizontally across the column's length (the box's height) first.
	const frameWidth = Math.max(0, stacked ? box.height : box.width)
	const frameHeight = Math.max(0, stacked ? box.width : box.height)
	const session = new Session(env, resolved, scale, options, spacingScale / scale)
	const layouter = new ParagraphLayouter(session.lines)
	const builder = new ParagraphBuilder()
	const out = new TextLayout()
	const cursor = new LayoutCursor()
	const counters = new AutonumberCounters()
	const fields = options.fields ?? {}
	const texts: string[] = []
	const prefixes = new Int32Array(resolved.paragraphs.length)
	// The style of each paragraph's mark.
	const marks = new Int32Array(resolved.paragraphs.length)
	const runStarts = new Int32Array(resolved.paragraphs.length + 1)
	const runEnds: number[] = []
	const kept: number[] = []
	const groups: number[] = []
	const columns = columnsOf(bodyPr)
	const gap = Math.max(0, bodyPr.columnSpacing)
	const columnWidth = columns > 1 ? Math.max(1, (frameWidth - (columns - 1) * gap) / columns) : frameWidth
	const wrap = bodyPr.wrap
	// Per body column, its first line.
	const columnLines = [0]
	let column = 0
	let y = 0
	let previousAfter = 0
	let bottom = 0

	resolved.paragraphs.forEach((paragraph, index) => {
		const first = firstRunProps(paragraph)
		const fontPx = ((first.sz ?? DEFAULT_SIZE) / 100) * PT_PX * scale
		const spcBef = index === 0 ? undefined : paragraph.pPr.spcBef
		// The first run's size is the guess; a larger run on the first line lays the paragraph out again.
		let before = paragraphSpace(spcBef, fontPx * (spacingScale / scale), spacingScale)
		// LibreOffice's EditEngine leaves proportional spacing (and the autofit reduction) off the very first line of
		// the text when its paragraph is empty (ImpEditEngine::CreateAndInsertEmptyLine, measured; ECMA is silent).
		const lnSpc = paragraph.pPr.lnSpc
		const spacing =
			index === 0 && !hasText(paragraph) && (lnSpc === undefined || "pct" in lnSpc)
				? lineSpacing(undefined, 0, spacingScale)
				: lineSpacing(lnSpc, reduction, spacingScale)
		session.faceLines = fontIndependentOff(paragraph.pPr)

		const markStyle = session.look(paragraph.endRPr, "latin")

		marks[index] = markStyle
		builder.reset(markStyle)
		prefixes[index] = appendBullet(session, builder, paragraph, counters, index)

		const linksFrom = session.linkInts.length

		runStarts[index] = runEnds.length
		appendRuns(session, builder, paragraph, index, fields, runEnds)

		const text = builder.finish()

		texts.push(text.text)

		const lang = first.lang
		// Upright stacked text has no right-to-left order (CSS Writing Modes 4 §5.1): every column starts at its top.
		const rtl = paragraph.pPr.rtl === true && !stacked
		const keepTogether = keptRanges(kept, text.text, session.linkInts, linksFrom, prefixes[index] ?? 0)
		const breakBefore = linkGroups(groups, session.linkInts, linksFrom)
		const prepared = layouter.prepare(text, {
			rtl,
			source: index,
			// Office's defaults ([MS-OE376] §5.1.5.4.13): kinsoku on, no line ending inside a word.
			kinsoku: paragraph.pPr.eaLnBrk === false ? null : kinsokuFor(lang),
			wordWrap: paragraph.pPr.latinLnBrk !== true,
			hangingPunctuation: paragraph.pPr.hangingPunct === true,
			...(keepTogether === undefined ? {} : { keepTogether }),
			...(breakBefore === undefined ? {} : { breakBefore })
		})

		const startLine = out.lineCount
		const startColumn = column
		const startY = y + previousAfter

		y = startY + before
		cursor.reset()

		for (;;) {
			const left = column * (columnWidth + gap)
			const last = column >= columns - 1
			// Only a column's first line is placed when it does not fit: later ones move to the next column.
			const status = layouter.layout(
				prepared,
				geometryOf(paragraph, left, columnWidth, spacing, wrap, rtl, stacked),
				out,
				cursor,
				y,
				last ? Infinity : frameHeight,
				last || y <= 0
			)

			y = cursor.y

			if (status === LayoutStatus.OVERFLOW || status === LayoutStatus.NO_ROOM) {
				columnLines[++column] = out.lineCount
				y = 0
				continue
			}

			// Done (page and column breaks never occur in DrawingML text).
			if (spcBef === undefined || !("pct" in spcBef) || out.lineCount === startLine) break

			const exact = paragraphSpace(
				spcBef,
				largestSize(session, out, startLine, prefixes[index] ?? 0, fontPx) * (spacingScale / scale),
				spacingScale
			)

			if (Math.abs(exact - before) < 0.001) break

			before = exact
			out.truncate(startLine)
			column = startColumn
			columnLines.length = column + 1
			y = startY + before
			cursor.reset()
		}

		const lastLine = out.lineCount - 1
		const after = paragraphSpace(
			paragraph.pPr.spcAft,
			(lastLine >= startLine ? largestSize(session, out, lastLine, prefixes[index] ?? 0, fontPx) : fontPx) * (spacingScale / scale),
			spacingScale
		)

		previousAfter = after
		bottom = Math.max(bottom, y)

		if (extent !== undefined) {
			const { marL = 0, marR = 0 } = paragraph.pPr
			const word = longestWord(prepared, firstLineIndent(paragraph.pPr) / EMU_PX)

			extent.word = Math.max(extent.word, (marL + marR) / EMU_PX + word)

			for (let line = startLine; line < out.lineCount; line++) {
				const at = line * LINE_FLOATS
				const end = (out.lineFloats[at + LineFloat.X] ?? 0) + (out.lineFloats[at + LineFloat.WIDTH] ?? 0)

				// The layout's floats round down too: a column a rounding shorter would wrap the line.
				extent.line = Math.max(extent.line, end * FLOAT_CEIL + marR / EMU_PX)
				extent.cell = Math.min(extent.cell, largestSize(session, out, line, prefixes[index] ?? 0, Infinity))
			}
		}
	})

	const height = bottom
	const overflow = height > frameHeight + 0.5 || column >= columns
	// vertOverflow ellipsis: the lines that fit are shown and anchored, the last ending in an ellipsis (stacked text
	// runs its lines across the box: it is clipped instead).
	const shown =
		bodyPr.verticalOverflow === "ellipsis" && !stacked && options.ellipsis !== false ? linesShown(out, frameHeight) : out.lineCount
	const shownHeight = shown < out.lineCount ? out.lineTop(shown - 1) + out.lineHeight(shown - 1) : height

	if (!wrap) alignUnwrapped(out, resolved, columnLines, columnWidth, gap, stacked)

	const dx = anchor(out, bodyPr.anchor, bodyPr.anchorCenter, frameWidth, frameHeight, columns > 1 ? frameHeight : shownHeight, shown)

	if (vertical === "mongolianVert") mirrorLines(out, frameHeight)

	const laid = sideways ? splitUpright(out, texts, session) : out
	const drawn =
		shown < laid.lineCount
			? ellipsized(laid, shown, texts, session.styles, line => {
					const pPr = resolved.paragraphs[laid.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? 0]?.pPr
					const end = wrap ? Math.max(0, (pPr?.marR ?? 0) / EMU_PX) : 0
					const x = laid.lineFloats[line * LINE_FLOATS + LineFloat.X] ?? 0
					const at = columns > 1 ? Math.max(0, Math.min(columns - 1, Math.floor((x - dx) / (columnWidth + gap)))) : 0
					const left = dx + at * (columnWidth + gap)

					return pPr?.rtl === true ? { left: left + end, right: left + columnWidth } : { left, right: left + columnWidth - end }
				})
			: undefined
	const assembled = stacked
		? stackUpright(out, texts, marks, session, frameWidth, frameHeight, vertical === "wordArtVert", layout =>
				equationObjects(layout, session)
			)
		: drawn === undefined
			? assemblePage(laid, texts, session, frameWidth, frameHeight, pageObjects(laid, session))
			: assemblePage(drawn.layout, drawn.texts, session, frameWidth, frameHeight, pageObjects(drawn.layout, session))
	const page = prefixes.some(length => length > 0) ? { ...assembled, markers: prefixes.slice() } : assembled

	runStarts[resolved.paragraphs.length] = runEnds.length

	return {
		page,
		layout: laid,
		styles: session.styles,
		height,
		overflow,
		scale,
		turn,
		prefixes,
		runStarts,
		runEnds: Int32Array.from(runEnds)
	}
}

export type { Session as BodySession }

// A picture bullet's side against its bullet size, and how far its bottom sits above the baseline (of its side), as
// LibreOffice 7.5 draws a:buBlip (measured on poi customGeo, 22 px for 24 pt text at 1280 px; ECMA and MS-OI29500 are
// silent on the picture's size).
const PICTURE_BULLET_SCALE = 0.7
const PICTURE_BULLET_RISE = 0.22

// The objects of a laid-out body: its picture bullets, then its equations.
function pageObjects(out: TextLayout, session: Session): PageObjects | undefined {
	const floats: number[] = []
	const ints: number[] = []
	const images = pictureBullets(out, session, floats, ints)
	const bullets = floats.length / 4
	const maths = mathObjects(out, session, floats, ints)

	if (floats.length === 0) return undefined

	const kinds = new Uint8Array(floats.length / 4).fill(MATH_OBJECT)

	kinds.fill(PICTURE_BULLET_OBJECT, 0, bullets)

	return {
		floats: Float32Array.from(floats),
		ints: Int32Array.from(ints),
		kinds,
		images,
		...(maths.length === 0 ? {} : { maths })
	}
}

// The equations of a laid-out body as its page objects (stacked text draws no picture bullet).
function equationObjects(out: TextLayout, session: Session): PageObjects | undefined {
	const floats: number[] = []
	const ints: number[] = []
	const maths = mathObjects(out, session, floats, ints)

	return maths.length === 0
		? undefined
		: {
				floats: Float32Array.from(floats),
				ints: Int32Array.from(ints),
				kinds: new Uint8Array(maths.length).fill(MATH_OBJECT),
				images: [],
				maths
			}
}

// The equations of a laid-out body as page objects (MATH_OBJECT, id = index into the page's maths): each over its
// inline box on its line.
function mathObjects(out: TextLayout, session: Session, floats: number[], ints: number[]): TextMath[] {
	const maths: TextMath[] = []

	if (session.maths.length === 0) return maths

	for (let line = 0; line < out.lineCount; line++) {
		const first = out.lineInts[line * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0
		const count = out.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0
		const baseline = out.lineFloats[line * LINE_FLOATS + LineFloat.BASELINE] ?? 0

		for (let k = first; k < first + count; k++) {
			if (((out.fragmentInts[k * FRAGMENT_INTS + FragmentInt.INFO] ?? 0) & FRAGMENT_KIND_MASK) !== FragmentKind.OBJECT) continue

			const math = session.maths[out.fragmentInts[k * FRAGMENT_INTS + FragmentInt.AUX] ?? -1]

			if (math === undefined) continue

			const x = out.fragmentFloats[k * FRAGMENT_FLOATS + FragmentFloat.X] ?? 0

			floats.push(x, baseline - math.ascent, math.width, math.ascent + math.descent)
			// Layer 1: the page's text layer.
			ints.push(maths.length, 1, math.paragraph)
			maths.push({ tree: math.tree, size: math.size, color: math.color, display: math.display })
		}
	}

	return maths
}

// The picture bullets of a laid-out body as page objects (PICTURE_BULLET_OBJECT, id = index into the page's
// images, returned): each square over its marker's place on its paragraph's first line.
function pictureBullets(out: TextLayout, session: Session, floats: number[], ints: number[]): string[] {
	const bullets = session.pictureBullets
	const images: string[] = []

	if (bullets.length === 0) return images

	const parts = new Map<string, number>()

	// Each paragraph's first line, found in one pass: the lines need not ascend by paragraph (sideways text is split
	// upright and mirrored), and a body may hold a picture bullet on every one of its paragraphs.
	let span = 0

	for (let line = 0; line < out.lineCount; line++) span = Math.max(span, (out.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1) + 1)

	const firstLine = new Int32Array(span).fill(-1)

	for (let line = 0; line < out.lineCount; line++) {
		const source = out.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1

		if (source >= 0 && firstLine[source] === -1) firstLine[source] = line
	}

	for (const bullet of bullets) {
		const line = bullet.paragraph >= 0 && bullet.paragraph < span ? (firstLine[bullet.paragraph] ?? -1) : -1

		if (line >= 0) {
			const first = out.lineInts[line * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0
			const count = out.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0
			let fragment = -1

			for (let k = first; k < first + count && fragment < 0; k++)
				if (out.fragmentInts[k * FRAGMENT_INTS + FragmentInt.STYLE] === bullet.style) fragment = k

			if (fragment >= 0) {
				const size = (session.sizes[bullet.style] ?? 0) * PICTURE_BULLET_SCALE
				const baseline = out.lineFloats[line * LINE_FLOATS + LineFloat.BASELINE] ?? 0
				const x = out.fragmentFloats[fragment * FRAGMENT_FLOATS + FragmentFloat.X] ?? 0
				let image = parts.get(bullet.part)

				if (image === undefined) {
					image = images.push(bullet.part) - 1
					parts.set(bullet.part, image)
				}

				floats.push(x, baseline - size * PICTURE_BULLET_RISE - size, size, size)
				// Layer 1: the page's text layer.
				ints.push(image, 1, bullet.paragraph)
			}
		}
	}

	return images
}

// What a paragraph keeps on one line, as [start, end) pairs into `out` (reused): its marker (`prefix` long) with the
// text after it, as LibreOffice 7.5 draws a marker outside the text's lines; and each space-free stretch of its
// hyperlinked text, adjacent runs of links joined. LibreOffice imports a hyperlinked run as a URL text field, which its
// EditEngine breaks only where the field alone overflows a line, so a URL moves to a line of its own instead of
// breaking at its slashes and hyphens (measured; ECMA, MS-OI29500 and PowerPoint's documentation are silent on breaking
// inside hyperlinks). Linked prose still wraps at its spaces, never inside a word: see linkGroups.
function keptRanges(out: number[], text: string, linkInts: readonly number[], from: number, prefix: number): number[] | undefined {
	out.length = 0

	if (prefix > 0) out.push(0, prefix + 1)

	for (let at = from; at < linkInts.length; at += 4) {
		const end = linkInts[at + 2] ?? 0
		let stretch = -1

		for (let i = linkInts[at + 1] ?? 0; i <= end; i++) {
			if (i < end && !breakingSpace(text.charCodeAt(i))) {
				if (stretch < 0) stretch = i

				continue
			}

			if (stretch >= 0) join(out, stretch, i)

			stretch = -1
		}
	}

	return out.length === 0 ? undefined : out
}

// A paragraph's hyperlinks as [start, end) pairs into `out` (reused), adjacent runs of a link joined: each starts the
// next line when it does not fit the rest of this one, as LibreOffice moves a URL field (measured), and one longer
// than a line then wraps at its spaces.
function linkGroups(out: number[], linkInts: readonly number[], from: number): number[] | undefined {
	out.length = 0

	for (let at = from; at < linkInts.length; at += 4) join(out, linkInts[at + 1] ?? 0, linkInts[at + 2] ?? 0)

	return out.length === 0 ? undefined : out
}

function join(out: number[], start: number, end: number): void {
	if (out.length > 0 && out[out.length - 1] === start) out[out.length - 1] = end
	else out.push(start, end)
}

// A space after which a line may break (UAX #14 classes SP and BA spaces, ZW): a kept stretch of a link ends there.
function breakingSpace(code: number): boolean {
	return (
		code === 0x20 ||
		code === 0x09 ||
		code === 0x1680 ||
		(code >= 0x2000 && code <= 0x200b && code !== 0x2007) ||
		code === 0x205f ||
		code === 0x3000
	)
}

// The largest font size of the text on one line (the paragraph's marker excluded), px; `fallback` for a line
// without text (ECMA-376 §21.1.2.2.11: percentage spacing is taken from the largest text on the line).
function largestSize(session: Session, out: TextLayout, line: number, prefix: number, fallback: number): number {
	const first = out.lineInts[line * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0
	const count = out.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0
	let size = 0

	for (let k = first; k < first + count; k++) {
		const at = k * FRAGMENT_INTS

		if ((out.fragmentInts[at + FragmentInt.TEXT_END] ?? 0) <= prefix) continue

		size = Math.max(size, session.sizes[out.fragmentInts[at + FragmentInt.STYLE] ?? -1] ?? 0)
	}

	return size > 0 ? size : fallback
}

// wrap="none": each line placed by its paragraph's alignment against its body column (`columnLines` holds each one's
// first line), the box when there is one (a centred line overhangs both sides).
// Lines come laid out at the column's start edge, the right one of a right-to-left paragraph. The side starting there
// and the justify family (a single line is a last line) leave them, their start indent kept as when wrapped and as
// LibreOffice draws them; the opposite side puts them at its edge. Stacked lines have no right-to-left order.
function alignUnwrapped(
	out: TextLayout,
	resolved: ResolvedBody,
	columnLines: readonly number[],
	columnWidth: number,
	gap: number,
	stacked: boolean
): void {
	let column = 0

	for (let line = 0; line < out.lineCount; line++) {
		while (line >= (columnLines[column + 1] ?? Infinity)) column++

		const left = column * (columnWidth + gap)
		const source = out.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? 0
		const pPr = resolved.paragraphs[source]?.pPr
		const algn = pPr?.algn ?? "l"
		const width = out.lineFloats[line * LINE_FLOATS + LineFloat.WIDTH] ?? 0
		const x = out.lineFloats[line * LINE_FLOATS + LineFloat.X] ?? 0
		const rtl = pPr?.rtl === true && !stacked
		const dx =
			algn === "ctr"
				? left + (columnWidth - width) / 2 - x
				: algn !== (rtl ? "l" : "r")
					? 0
					: rtl
						? left - x
						: left + columnWidth - width - x

		if (dx !== 0) shiftLine(out, line, dx)
	}
}

function shiftLine(out: TextLayout, line: number, dx: number): void {
	const lineX = line * LINE_FLOATS + LineFloat.X

	out.lineFloats[lineX] = (out.lineFloats[lineX] ?? 0) + dx

	const first = out.lineInts[line * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0
	const count = out.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0

	for (let k = first; k < first + count; k++) {
		const at = k * FRAGMENT_FLOATS + FragmentFloat.X

		out.fragmentFloats[at] = (out.fragmentFloats[at] ?? 0) + dx
	}

	const firstDecoration = out.lineInts[line * LINE_INTS + LineInt.FIRST_DECORATION] ?? 0
	const endDecoration =
		line + 1 < out.lineCount ? (out.lineInts[(line + 1) * LINE_INTS + LineInt.FIRST_DECORATION] ?? 0) : out.decorationCount

	for (let d = firstDecoration; d < endDecoration; d++) {
		const at = d * DECORATION_FLOATS + DecorationFloat.X

		out.decorationFloats[at] = (out.decorationFloats[at] ?? 0) + dx
	}
}

// a:bodyPr@anchor (t, ctr, b; just and dist as t, as PowerPoint draws horizontal text) and anchorCtr (the text
// block centred horizontally as a whole).
// Anchors the lines in the box, the first `shown` of them centred across it with anchorCtr; returns how far that moved
// them along the line.
function anchor(
	out: TextLayout,
	kind: string,
	center: boolean,
	frameWidth: number,
	frameHeight: number,
	height: number,
	shown: number = out.lineCount
): number {
	const dy = kind === "ctr" ? (frameHeight - height) / 2 : kind === "b" ? frameHeight - height : 0

	if (dy !== 0 && out.lineCount > 0) out.offset(0, dy)

	if (!center || shown === 0) return 0

	let left = Infinity
	let right = -Infinity

	for (let line = 0; line < shown; line++) {
		const x = out.lineFloats[line * LINE_FLOATS + LineFloat.X] ?? 0

		left = Math.min(left, x)
		right = Math.max(right, x + (out.lineFloats[line * LINE_FLOATS + LineFloat.WIDTH] ?? 0))
	}

	const dx = (frameWidth - (right - left)) / 2 - left

	if (dx !== 0) for (let line = 0; line < out.lineCount; line++) shiftLine(out, line, dx)

	return dx
}
