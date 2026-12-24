import {
	ItemFlag,
	type DrawingImage,
	type GradientStops,
	type Inset,
	type DrawingText,
	type Rgba,
	type TextBodyProps,
	type TextParagraph,
	type TextRun,
	type TextWarp
} from "./displayList"
import { applyL1, BIDI_REMOVED, BidiResolver, hasRightToLeft, reorder } from "../text/bidi"
import { nextCluster } from "../text/layout"
import { BREAK_ALLOWED, BREAK_NONE, BreakFinder } from "../text/lineBreak"
import { lumTransfer } from "./lum"
import { fitWarp, warpFits } from "./warp"

// What the canvas, PDF and SVG painters read from a display list the same way: number guards, colour maths, dash
// presets, matrices, picture recolouring and the frame and line-height maths of a text body. Each painter measures
// and draws its text itself; only where lines go is shared.

export const PX_PER_PT = 96 / 72
export const MAX_COORD = 2 ** 31
const MAX_STOPS = 64

export type Matrix = readonly [number, number, number, number, number, number]

export function finite(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isFinite(value) ? value : fallback
}

export function clamp(value: number | undefined, min: number, max: number, fallback: number = min): number {
	return value !== undefined && Number.isFinite(value) ? (value < min ? min : value > max ? max : value) : fallback
}

export function index(value: number | undefined): number {
	return value !== undefined && Number.isInteger(value) && value >= 0 ? value : -1
}

export const mod = (value: number, by: number): number => ((value % by) + by) % by

export function channel(value: number): number {
	return Math.min(255, Math.max(0, Math.round(value)))
}

export function rgbaFrom(r: number, g: number, b: number, a: number): number {
	return ((channel(r) << 24) | (channel(g) << 16) | (channel(b) << 8) | channel(a)) >>> 0
}

export function rgbaOf(value: Rgba | undefined): number {
	return value !== undefined && Number.isFinite(value) ? value >>> 0 : 0
}

export function mixRgba(c1: number, c2: number, t: number): number {
	const u = 1 - t

	return rgbaFrom(
		((c1 >>> 24) & 255) * u + ((c2 >>> 24) & 255) * t,
		((c1 >>> 16) & 255) * u + ((c2 >>> 16) & 255) * t,
		((c1 >>> 8) & 255) * u + ((c2 >>> 8) & 255) * t,
		(c1 & 255) * u + (c2 & 255) * t
	)
}

// ST_PathFillMode as a blend toward white or black.
export function modify(color: number, modifier: number): number {
	switch (modifier) {
		case ItemFlag.LIGHTEN:
			return mixRgba(color, 0xffffff00 | (color & 255), 0.4)
		case ItemFlag.LIGHTEN_LESS:
			return mixRgba(color, 0xffffff00 | (color & 255), 0.2)
		case ItemFlag.DARKEN:
			return mixRgba(color, color & 255, 0.4)
		case ItemFlag.DARKEN_LESS:
			return mixRgba(color, color & 255, 0.2)
		default:
			return color
	}
}

export function stopCount(stops: GradientStops): number {
	return Math.min(stops.offsets.length, stops.colors.length, MAX_STOPS)
}

export function averageColor(stops: GradientStops): number {
	const count = stopCount(stops)
	let r = 0
	let g = 0
	let b = 0
	let a = 0

	for (let k = 0; k < count; k++) {
		const color = rgbaOf(stops.colors[k])

		r += (color >>> 24) & 255
		g += (color >>> 16) & 255
		b += (color >>> 8) & 255
		a += color & 255
	}

	return count === 0 ? 0 : rgbaFrom(r / count, g / count, b / count, a / count)
}

// The share of the foreground a preset pattern covers (its pctN; half for the line and shape presets): what a
// pattern is drawn as where it is drawn as one blended colour.
export function patternCoverage(pattern: string): number {
	const percent = /^pct(\d+)$/u.exec(pattern)

	return percent === null ? 0.5 : clamp(Number(percent[1]) / 100, 0, 1, 0.5)
}

// A linear paint's gradient line in pixels (x0, y0, x1, y1): through the box's centre, as long as the box's
// projection onto it. Unscaled (lin@scaled false), the angle holds in pixels; scaled, it is the unit-square angle
// stretched with the box, whose pixel normal is (h cos, w sin), as the SVG painter's objectBoundingBox gradient.
export function linearGradientLine(
	angle: number | undefined,
	scaled: boolean | undefined,
	x: number,
	y: number,
	width: number,
	height: number
): [number, number, number, number] {
	const degrees = mod(finite(angle, 0), 360)
	const radians = (degrees * Math.PI) / 180
	// Exact on the axes, so a vertical or horizontal line carries no trig residue.
	let dx = degrees === 90 || degrees === 270 ? 0 : Math.cos(radians)
	let dy = degrees === 0 || degrees === 180 ? 0 : Math.sin(radians)

	if (scaled === true) {
		const sx = height * dx
		const sy = width * dy
		const length = Math.hypot(sx, sy)

		dx = length > 0 ? sx / length : 1
		dy = length > 0 ? sy / length : 0
	}

	const half = (width * Math.abs(dx) + height * Math.abs(dy)) / 2
	const cx = x + width / 2
	const cy = y + height / 2

	return [cx - dx * half, cy - dy * half, cx + dx * half, cy + dy * half]
}

// Dash, gap lengths in multiples of the line width (ST_PresetLineDashVal).
export function presetDashes(dash: string): readonly number[] | undefined {
	switch (dash) {
		case "dot":
			return [1, 3]
		case "dash":
			return [4, 3]
		case "lgDash":
			return [8, 3]
		case "dashDot":
			return [4, 3, 1, 3]
		case "lgDashDot":
			return [8, 3, 1, 3]
		case "lgDashDotDot":
			return [8, 3, 1, 3, 1, 3]
		case "sysDash":
			return [3, 1]
		case "sysDot":
			return [1, 1]
		case "sysDashDot":
			return [3, 1, 1, 1]
		case "sysDashDotDot":
			return [3, 1, 1, 1, 1, 1]
		default:
			return undefined
	}
}

export function insetOf(inset: Inset | undefined, min: number, max: number): [number, number, number, number] {
	if (inset === undefined || inset === null) return [0, 0, 0, 0]

	return [
		clamp(inset.left, min, max, 0),
		clamp(inset.top, min, max, 0),
		clamp(inset.right, min, max, 0),
		clamp(inset.bottom, min, max, 0)
	]
}

// --- Matrices ---

export function matrixOf(values: ArrayLike<number>, at: number = 0): Matrix {
	return [
		finite(values[at], 1),
		finite(values[at + 1], 0),
		finite(values[at + 2], 0),
		finite(values[at + 3], 1),
		clamp(values[at + 4], -MAX_COORD, MAX_COORD, 0),
		clamp(values[at + 5], -MAX_COORD, MAX_COORD, 0)
	]
}

export function invert(m: Matrix): Matrix | null {
	const det = m[0] * m[3] - m[1] * m[2]

	if (!(Math.abs(det) > 1e-12)) return null

	return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det]
}

// The box (x, y, width, height) seen through `m`'s inverse: min x, min y, max x, max y.
export function boundsThrough(m: Matrix, x: number, y: number, width: number, height: number): [number, number, number, number] {
	const inverse = invert(m)

	if (inverse === null) return [0, 0, 1, 1]

	let minX = Infinity
	let minY = Infinity
	let maxX = -Infinity
	let maxY = -Infinity

	for (const [px, py] of [
		[x, y],
		[x + width, y],
		[x, y + height],
		[x + width, y + height]
	] as const) {
		const tx = inverse[0] * px + inverse[2] * py + inverse[4]
		const ty = inverse[1] * px + inverse[3] * py + inverse[5]

		minX = Math.min(minX, tx)
		minY = Math.min(minY, ty)
		maxX = Math.max(maxX, tx)
		maxY = Math.max(maxY, ty)
	}

	return [minX, minY, maxX, maxY]
}

// --- Text ---

export function genericFamily(font: string): string {
	const name = typeof font === "string" ? font.toLowerCase() : ""

	if (name.includes("mono") || name.includes("courier") || name.includes("consol")) return "monospace"
	if (name.includes("sans")) return "sans-serif"
	if (
		name.includes("times") ||
		name.includes("cambria") ||
		name.includes("georgia") ||
		name.includes("garamond") ||
		name.includes("serif")
	)
		return "serif"

	return "sans-serif"
}

// A family list a painter draws text in: an internal alias or a font installed by name, quoted, then a generic family.
// Anything else is never put into a CSS font.
export const FONT_FAMILY = /^(?:"[\p{L}\p{N} ._-]{1,128}", )?(?:serif|sans-serif|monospace)$/u

// A typeface name that can be quoted into a CSS font as it is.
const PLAIN_TYPEFACE = /^[\p{L}\p{N} ._-]{1,128}$/u

// The family list to draw `font` in: the host's resolution of the typeface (DrawingData.runFonts), else its generic
// family.
export function fontFamilyOf(runFonts: ReadonlyMap<string, string> | undefined, font: string): string {
	const resolved = runFonts instanceof Map && typeof font === "string" ? runFonts.get(font) : undefined

	return typeof resolved === "string" && FONT_FAMILY.test(resolved) ? resolved : genericFamily(font)
}

// A typeface a drawing's text is drawn in, in one of the styles it is drawn in.
export interface TextFace {
	readonly font: string
	readonly bold: boolean
	readonly italic: boolean
}

// Every typeface and style a drawing's text draws in (body runs, bullet characters, positioned and block text), once
// each, so a host can load and resolve them before painting.
export function textFaces(texts: readonly DrawingText[]): TextFace[] {
	const seen = new Set<string>()
	const out: TextFace[] = []
	const add = (run: TextRun | undefined | null): void => {
		if (run === undefined || run === null || typeof run.font !== "string" || run.font === "") return

		const bold = run.bold === true
		const italic = run.italic === true
		const key = `${bold ? 1 : 0}${italic ? 1 : 0}${run.font}`

		if (seen.has(key)) return

		seen.add(key)
		out.push({ font: run.font, bold, italic })
	}

	if (!Array.isArray(texts)) return out

	for (const text of texts) {
		if (text === undefined || text === null) continue

		if (text.kind === "glyphs" || text.kind === "block") {
			add(text.run)
			continue
		}

		if (text.kind !== "body" || !Array.isArray(text.paragraphs)) continue

		for (const paragraph of text.paragraphs) {
			if (paragraph === undefined || paragraph === null || !Array.isArray(paragraph.runs)) continue

			add(bulletRunOf(paragraph))

			for (const run of paragraph.runs) add(run)
		}
	}

	return out
}

// Each typeface a drawing's text draws in as a font installed by that name (a host without its own font loading),
// with its generic family after it; typefaces CSS cannot carry quoted as they are keep the generic family alone.
export function installedRunFonts(texts: readonly DrawingText[]): Map<string, string> | undefined {
	const out = new Map<string, string>()

	for (const face of textFaces(texts))
		if (!out.has(face.font) && PLAIN_TYPEFACE.test(face.font)) out.set(face.font, `"${face.font}", ${genericFamily(face.font)}`)

	return out.size === 0 ? undefined : out
}

export function verticalRotation(vertical: string): number {
	switch (vertical) {
		case "vert":
		case "eaVert":
		case "wordArtVert":
		case "mongolianVert":
			return 90
		case "vert270":
		case "wordArtVertRtl":
			return 270
		default:
			return 0
	}
}

export function runPx(run: TextRun, scale: number): number {
	const px = clamp(run.size, 1, 1000, 11) * PX_PER_PT * scale

	return finite(run.baseline, 0) !== 0 ? (px * 2) / 3 : px
}

// Symbol-font bullets (Wingdings 1-3, Webdings, Symbol and its variants such as Symbol MT) map their glyphs onto
// letters and private-use code points, and the bullet is drawn in its paragraph's first run's face: a plain bullet
// reads better.
export function symbolBullet(font: string): boolean {
	const name = typeof font === "string" ? font.toLowerCase() : ""

	return name.includes("wingdings") || name.includes("symbol") || name.includes("webdings")
}

// A text block's first line (its top, before the ascent) within a box `height` tall, by its lineAlign; with no
// height, around the anchor point.
export function blockTop(lineAlign: "start" | "middle" | "end", height: number, total: number): number {
	if (height <= 0) return lineAlign === "middle" ? -total / 2 : lineAlign === "end" ? -total : 0

	return lineAlign === "middle" ? (height - total) / 2 : lineAlign === "end" ? height - total : 0
}

// One line of a text body: a paragraph's runs from..to (exclusive), split at line breaks and, when the painter
// measures, wrapped. `spans` is what the line shows (the bullet first, all-caps applied, a run split by wrapping),
// each with its measured width (NaN when the painter did not measure).
export interface BodySpan {
	readonly run: TextRun
	readonly text: string
	readonly width: number
	readonly bullet: boolean
}

export interface BodyLine {
	readonly paragraph: TextParagraph
	readonly from: number
	readonly to: number
	readonly first: boolean
	readonly size: number
	readonly height: number
	readonly spans: readonly BodySpan[]
	// The spans' total width (NaN when unmeasured).
	readonly width: number
	// Spread to the full line width (a:pPr algn just or dist).
	readonly justify: boolean
	before: number
	after: number
	// The column (a:bodyPr numCol) the line is in.
	column: number
}

// The runs a painter still draws (a hostile list cannot make it draw without bound); the text body takes its runs
// from it.
export interface RunBudget {
	left: number
}

// A painter's width of `text` set in `run` at `px` (the run's size after autofit), px.
export type BodyMeasure = (text: string, run: TextRun, px: number) => number

// Where a measured body wraps: its lines' width (the text rectangle, or one column of it) and whether it wraps.
interface BodyWrap {
	readonly measure: BodyMeasure
	readonly width: number
	readonly wrap: boolean
}

// More lines than any box shows (a long word broken between characters cannot run on without bound).
const MAX_BODY_LINES = 10_000

// The text a run shows: all caps upper-cased.
export function runShown(run: TextRun): string {
	const text = typeof run.text === "string" ? run.text : ""

	return run.caps === "all" ? text.toUpperCase() : text
}

// A paragraph's bullet as drawn (symbol-font bullets as a plain bullet), with its trailing space; empty for none.
export function bulletShown(paragraph: TextParagraph): string {
	if (typeof paragraph.bullet !== "string" || paragraph.bullet === "") return ""

	return `${symbolBullet(paragraph.bulletFont) ? "•" : paragraph.bullet} `
}

// The run a paragraph's bullet is drawn in: its first run's face, unraised, in the bullet's own colour, size and (a
// bullet character's) typeface; undefined when it shows none.
export function bulletRunOf(paragraph: TextParagraph): TextRun | undefined {
	const head = Array.isArray(paragraph.runs) ? paragraph.runs[0] : undefined

	if (bulletShown(paragraph) === "" || head === undefined || head === null) return undefined

	const size = finite(paragraph.bulletSize, 0)
	const font =
		typeof paragraph.bulletFont === "string" && paragraph.bulletFont !== "" && !symbolBullet(paragraph.bulletFont)
			? paragraph.bulletFont
			: head.font
	const { outline: _outline, ...plain } = head

	return {
		...plain,
		baseline: 0,
		underline: "none",
		strike: "noStrike",
		font,
		size: size > 0 ? clamp(head.size, 1, 1000, 11) * Math.min(size, 4) : size < 0 ? Math.min(-size, 4000) : head.size,
		color: typeof paragraph.bulletColor === "number" ? paragraph.bulletColor : head.color
	}
}

// A line's margins, px. `start` is measured from the edge its paragraph starts at (the right one for a right-to-left
// paragraph): a:pPr marL, plus indent on the first line, which starts no further out than that edge (as presentation
// text). `end` is marR from the other edge; a body that does not wrap has none.
function lineMargins(paragraph: TextParagraph, first: boolean, wraps: boolean): { readonly start: number; readonly end: number } {
	const margin = clamp(paragraph.marginLeft, -10_000, 10_000, 0)
	const indent = first ? Math.max(clamp(paragraph.indent, -10_000, 10_000, 0), -Math.max(0, margin)) : 0

	return { start: margin + indent, end: wraps ? clamp(paragraph.marginRight, 0, 10_000, 0) : 0 }
}

// Letters, digits and punctuation with no break opportunity among them (UAX #14).
const UNBROKEN = /^[\w\t &'",.:;\u00c0-\u024f]*$/

let breakFinder: BreakFinder | undefined

// Where a line of `text` may break other than at its spaces and tabs (BREAK_ALLOWED before a code unit); undefined for
// nowhere. Korean breaks at spaces only. No break at a soft hyphen: nothing here draws its hyphen.
function lineBreaks(text: string): Uint8Array | undefined {
	if (UNBROKEN.test(text)) return undefined

	const breaks = new Uint8Array(text.length + 1)

	breakFinder ??= new BreakFinder()
	breakFinder.find(text, 0, text.length, breaks, { strict: false, kinsoku: null, keepHangul: true })

	for (let k = text.indexOf("\u00ad"); k >= 0; k = text.indexOf("\u00ad", k + 1)) breaks[k + 1] = BREAK_NONE

	return breaks
}

// The first break after `from`, at most `end`.
function nextBreak(breaks: Uint8Array | undefined, from: number, end: number): number {
	if (breaks === undefined) return end

	let k = from + 1

	while (k < end && breaks[k] !== BREAK_ALLOWED) k++

	return k
}

// Space before or after a paragraph, px: a fraction of `px` (the largest size on the line next to it, already
// scaled) or points, scaled by the autofit font scale as PowerPoint scales a:spcPts.
function paragraphSpace(value: number, px: number, scale: number): number {
	const spacing = finite(value, 0)

	return spacing > 0 ? Math.min(spacing, 100) * px : spacing < 0 ? Math.min(-spacing, 1000) * PX_PER_PT * scale : 0
}

// A line's height, px: `size` is already scaled; exact points are scaled by the autofit font scale as well.
function lineHeightOf(paragraph: TextParagraph, size: number, reduction: number, scale: number): number {
	const spacing = finite(paragraph.lineSpacing, 0)
	const single = size * 1.2

	return (
		(spacing > 0 ? single * Math.min(spacing, 10) : spacing < 0 ? Math.min(-spacing, 1000) * PX_PER_PT * scale : single) *
		(1 - reduction)
	)
}

// What a body line is filled with: a run's text up to the next space or break opportunity, or its spaces.
interface LineItem {
	readonly run: TextRun
	readonly r: number
	readonly px: number
	readonly text: string
	readonly width: number
	readonly space: boolean
	// A line may break before it.
	readonly breakable: boolean
}

// A body's lines, each as high as its largest run. Unmeasured: one per paragraph or line break. Measured: wrapped
// greedily at spaces and line break opportunities to the wrap width (a part wider than its line breaks between
// characters), as Office wraps.
export function bodyLines(
	paragraphs: readonly TextParagraph[],
	scale: number,
	reduction: number,
	budget: RunBudget,
	wrap?: BodyWrap
): BodyLine[] {
	const lines: BodyLine[] = []
	const widths = new Map<TextRun, Map<string, number>>()
	const measure = (text: string, run: TextRun, px: number): number => {
		if (wrap === undefined || text === "") return wrap === undefined ? Number.NaN : 0

		let known = widths.get(run)

		if (known === undefined) {
			known = new Map()
			widths.set(run, known)
		}

		let width = known.get(text)

		if (width === undefined) {
			width = finite(wrap.measure(text, run, px), 0)
			known.set(text, width)
		}

		return width
	}

	for (let p = 0; p < paragraphs.length && budget.left > 0 && lines.length < MAX_BODY_LINES; p++) {
		const paragraph = paragraphs[p]

		if (paragraph === undefined || paragraph === null || !Array.isArray(paragraph.runs)) continue

		const runs = paragraph.runs
		const count = Math.min(runs.length, budget.left)
		const firstLine = lines.length
		const wraps = wrap !== undefined && wrap.wrap && wrap.width > 0
		const margins = lineMargins(paragraph, false, wraps)
		const firstMargins = lineMargins(paragraph, true, wraps)
		const justifyAll = paragraph.align === "dist" || paragraph.align === "thaiDist"
		const justifyWrapped = justifyAll || paragraph.align === "just" || paragraph.align === "justLow"
		const bullet = bulletShown(paragraph)
		const bulletRun = bulletRunOf(paragraph)
		const bulletPx = bulletRun === undefined ? 0 : runPx(bulletRun, scale)
		// A marker narrower than its hanging indent takes all of it, so the text starts at marL; the text follows a wider
		// one directly.
		const hang = margins.start - firstMargins.start
		const bulletWidth =
			bulletRun === undefined
				? 0
				: hang > 0 && measure(bullet.slice(0, -1), bulletRun, bulletPx) < hang
					? hang
					: measure(bullet, bulletRun, bulletPx)
		let from = 0

		budget.left -= count

		for (let k = 0; k <= count && lines.length < MAX_BODY_LINES; k++) {
			if (k < count && runs[k]?.lineBreak !== true) continue

			// The runs from..k: one line, or the lines they wrap into.
			let line: LineItem[] = []
			let lineWidth = 0
			let lineFrom = from
			// The line holds text other than spaces.
			let content = false
			const first = (): boolean => lines.length === firstLine
			const push = (end: number, wrapped: boolean): void => {
				// Past the cap nothing more is laid out or drawn.
				if (lines.length >= MAX_BODY_LINES) {
					line = []
					lineWidth = 0
					content = false
					return
				}

				while (line.length > 0 && line[line.length - 1]?.space === true) lineWidth -= line.pop()?.width ?? 0

				let size = 0
				const spans: BodySpan[] = []
				const isFirst = first()

				// The bullet counts in the first line's size, as presentation text counts it (appendBullet), so a
				// larger bullet raises the line rather than overlapping the one above.
				if (isFirst && bulletRun !== undefined) {
					spans.push({ run: bulletRun, text: bullet, width: bulletWidth, bullet: true })

					if (bullet !== "") size = bulletPx
				}

				for (const item of line) {
					size = Math.max(size, item.px)

					if (item.text === "") continue

					const last = spans[spans.length - 1]

					if (last !== undefined && !last.bullet && last.run === item.run)
						spans[spans.length - 1] = { ...last, text: last.text + item.text, width: last.width + item.width }
					else spans.push({ run: item.run, text: item.text, width: item.width, bullet: false })
				}

				if (size === 0) size = clamp(paragraph.endSize, 1, 1000, 11) * PX_PER_PT * scale

				let width = 0

				for (const span of spans) width += span.width

				lines.push({
					paragraph,
					from: lineFrom,
					to: end,
					first: isFirst,
					size,
					height: lineHeightOf(paragraph, size, reduction, scale),
					spans,
					width,
					justify: wrap !== undefined && (justifyAll || (wrapped && justifyWrapped)),
					before: 0,
					after: 0,
					column: 0
				})
				line = []
				lineWidth = 0
				content = false
			}

			if (wrap === undefined) {
				for (let r = from; r < k; r++) {
					const run = runs[r]

					if (run !== undefined && run !== null)
						line.push({
							run,
							r,
							px: runPx(run, scale),
							text: runShown(run),
							width: Number.NaN,
							space: false,
							breakable: false
						})
				}

				push(k, false)
				from = k + 1
				continue
			}

			const items: LineItem[] = []
			let segment = ""

			// Over all the runs, so a word split across them stays whole.
			if (wraps)
				for (let r = from; r < k; r++) {
					const run = runs[r]

					if (run !== undefined && run !== null) segment += runShown(run)
				}

			const breaks = lineBreaks(segment)
			// Where in `segment` the next item starts.
			let at = 0

			for (let r = from; r < k; r++) {
				const run = runs[r]

				if (run === undefined || run === null) continue

				const px = runPx(run, scale)
				const shown = runShown(run)

				// An empty run still sizes its line.
				if (shown === "") items.push({ run, r, px, text: "", width: 0, space: false, breakable: false })
				else
					for (const token of shown.split(/([ \t]+)/)) {
						const space = token[0] === " " || token[0] === "\t"
						const tokenEnd = at + token.length

						for (let from = at; from < tokenEnd;) {
							const to = space ? tokenEnd : nextBreak(breaks, from, tokenEnd)
							const text = token.slice(from - at, to - at)

							items.push({
								run,
								r,
								px,
								text,
								width: measure(text, run, px),
								space,
								breakable: breaks?.[from] === BREAK_ALLOWED
							})
							from = to
						}

						at = tokenEnd
					}
			}

			const available = (): number =>
				!wraps ? Infinity : wrap.width - margins.end - (first() ? firstMargins.start + bulletWidth : margins.start)
			const add = (item: LineItem): void => {
				if (!item.space && item.text !== "") {
					if (!content) lineFrom = item.r

					content = true
				}

				line.push(item)
				lineWidth += item.width
			}
			const breakLine = (): void => push((line[line.length - 1]?.r ?? lineFrom) + 1, true)
			// Spaces after the segment's last word hang past the edge (they never start a line of their own).
			let lastWord = items.length - 1

			while (lastWord >= 0 && (items[lastWord]?.space !== false || items[lastWord]?.text === "")) lastWord--

			for (let i = 0; i < items.length && lines.length < MAX_BODY_LINES;) {
				const item = items[i]

				if (item === undefined) break

				if (item.space) {
					// Spaces at a break vanish.
					if (lineWidth + item.width <= available()) add(item)
					else if (content && i < lastWord) breakLine()

					i++
					continue
				}

				let end = i
				let word = 0
				let filled = false

				for (; end < items.length; end++) {
					const next = items[end]

					// An empty run goes with the text after it.
					if (next === undefined || next.space || (filled && next.breakable)) break

					word += next.width
					filled ||= next.text !== ""
				}

				if (lineWidth + word > available() && content) breakLine()

				if (lineWidth + word <= available()) {
					for (let j = i; j < end; j++) {
						const piece = items[j]

						if (piece !== undefined) add(piece)
					}
				} else {
					// A part wider than the line, character by character.
					for (let j = i; j < end && lines.length < MAX_BODY_LINES; j++) {
						const piece = items[j]

						if (piece === undefined) continue
						if (piece.text === "") {
							add(piece)
							continue
						}

						// By grapheme cluster: a combining mark or a joined emoji stays with its base.
						for (let at = 0; at < piece.text.length && lines.length < MAX_BODY_LINES;) {
							const next = nextCluster(piece.text, at, piece.text.length)
							const character = piece.text.slice(at, next)

							at = next

							const step = measure(character, piece.run, piece.px)

							if (content && lineWidth + step > available()) breakLine()

							const last = line[line.length - 1]

							if (last !== undefined && last.run === piece.run && !last.space && last.text !== "") {
								line[line.length - 1] = { ...last, text: last.text + character, width: last.width + step }
								lineWidth += step
							} else add({ ...piece, text: character, width: step })
						}
					}
				}

				i = end
			}

			if (lines.length < MAX_BODY_LINES) push(k, false)

			from = k + 1
		}

		const first = lines[firstLine]
		const last = lines[lines.length - 1]

		if (first !== undefined && p > 0) first.before = paragraphSpace(paragraph.spaceBefore, first.size, scale)
		if (last !== undefined && lines.length > firstLine) last.after = paragraphSpace(paragraph.spaceAfter, last.size, scale)
	}

	return lines
}

// Where a text body's lines go in its box (x, y, width, height): turned with its vertical direction, inset,
// anchored, and shrunk by normal autofit.
export interface BodyFrame {
	readonly lines: readonly BodyLine[]
	// The first column's left and right edges.
	readonly left: number
	readonly right: number
	// The first line's top; each line adds its before, height and after. A line in a new column starts there again.
	readonly top: number
	// From one column's left edge to the next.
	readonly columnStep: number
	// Degrees about (cx, cy).
	readonly rotation: number
	readonly cx: number
	readonly cy: number
	// The autofit font scale.
	readonly scale: number
	// The text rectangle's left, top, right and bottom (in the frame's unrotated space) its drawing is clipped to, on the
	// sides a:bodyPr vertOverflow or horzOverflow keeps the text in.
	readonly clip?: readonly [number, number, number, number]
	// Its lines wrap: only then do marR, and marL on a centred or right-aligned line, count.
	readonly wrap: boolean
	// The x its lines are centred on as one block (a:bodyPr anchorCtr).
	readonly center?: number
}

// How far past the box an unclipped side of a clip rectangle reaches.
export const UNCLIPPED = 100_000

export const ELLIPSIS = "\u2026"

// Null when the body has no line to draw. With `measure`, lines wrap at the text rectangle's width (or a column's,
// a:bodyPr numCol) unless the body does not wrap, and flow from column to column.
export function bodyFrame(
	body: TextBodyProps,
	paragraphs: readonly TextParagraph[],
	box: readonly [number, number, number, number],
	budget: RunBudget,
	measure?: BodyMeasure,
	// Every line laid out, vertOverflow ellipsis cutting none (a warp fits them all to the shape).
	whole = false
): BodyFrame | null {
	const [x, y, width, height] = box
	const turn = verticalRotation(body.vertical)
	const rotation = mod(finite(body.rotation, 0) + turn, 360)
	const swap = turn !== 0
	const cx = x + width / 2
	const cy = y + height / 2
	const boxWidth = swap ? height : width
	const boxHeight = swap ? width : height
	const insets = insetOf(body.insets, 0, 10_000)
	// The insets are off the shape's own sides: turned by 90 the frame's left is the shape's top, by 270 its bottom.
	const [insetLeft, insetTop, insetRight, insetBottom] =
		turn === 90 ? [insets[1], insets[2], insets[3], insets[0]] : turn === 270 ? [insets[3], insets[0], insets[1], insets[2]] : insets
	const left = cx - boxWidth / 2 + insetLeft
	const right = cx + boxWidth / 2 - insetRight
	const top = cy - boxHeight / 2 + insetTop
	const bottom = cy + boxHeight / 2 - insetBottom
	const normal = body.autofit === "normal"
	const scale = normal ? clamp(body.fontScale, 0.01, 1, 1) : 1
	const reduction = normal ? clamp(body.lineSpacingReduction, 0, 0.9, 0) : 0
	const spacing = clamp(body.columnSpacing, 0, 10_000, 0)
	let columns = measure === undefined ? 1 : Math.floor(clamp(body.columns, 1, 16, 1))
	let columnWidth = right - left

	if (columns > 1) {
		columnWidth = (right - left - spacing * (columns - 1)) / columns

		if (!(columnWidth > 0)) {
			columns = 1
			columnWidth = right - left
		}
	}

	const wrap = body.wrap !== false
	const lines = bodyLines(paragraphs, scale, reduction, budget, measure === undefined ? undefined : { measure, width: columnWidth, wrap })

	if (lines.length === 0) return null

	// Lines fill a column to the bottom of the text rectangle, then go on in the next; the last takes the rest, or with
	// vertOverflow ellipsis ends at the last line that fits (the first line always shows).
	const room = bottom - top
	const ellipsis = body.verticalOverflow === "ellipsis" && measure !== undefined && !whole
	let total = 0
	let column = 0
	let used = 0
	let cut = lines.length

	for (let k = 0; k < lines.length; k++) {
		const line = lines[k]

		if (line === undefined) break

		// The space after a line counts only before another one: neither in the text's height nor against the column.
		const extent = line.before + line.height

		if (columns > 1 && column < columns - 1 && used > 0 && used + extent > room) {
			column++
			used = 0
		}

		if (ellipsis && k > 0 && used + extent > room + 0.01) {
			cut = k
			break
		}

		line.column = column
		total = Math.max(total, used + extent)
		used += extent + line.after
	}

	if (cut < lines.length) {
		lines.length = cut

		const last = lines[cut - 1]

		if (last !== undefined && measure !== undefined) lines[cut - 1] = withEllipsis(last, columnWidth, measure, scale, wrap)
	}

	const vertical = body.verticalOverflow === "clip" || body.verticalOverflow === "ellipsis"
	const horizontal = body.horizontalOverflow === "clip"
	const textRight = left + (columns > 1 ? columnWidth * columns + spacing * (columns - 1) : columnWidth)

	return {
		lines,
		left,
		right: columns > 1 ? left + columnWidth : right,
		top: body.anchor === "ctr" ? top + (bottom - top - total) / 2 : body.anchor === "b" ? bottom - total : top,
		columnStep: columnWidth + spacing,
		rotation,
		cx,
		cy,
		scale,
		wrap,
		...(body.anchorCenter === true ? { center: (left + textRight) / 2 } : {}),
		...(vertical || horizontal
			? {
					clip: [
						horizontal ? left : left - UNCLIPPED,
						vertical ? top : top - UNCLIPPED,
						horizontal ? textRight : textRight + UNCLIPPED,
						vertical ? bottom : bottom + UNCLIPPED
					] as const
				}
			: {})
	}
}

// The last line shown of a body cut short: its trailing characters dropped until an ellipsis fits in the column, the
// ellipsis set in its last run.
function withEllipsis(line: BodyLine, columnWidth: number, measure: BodyMeasure, scale: number, wrap: boolean): BodyLine {
	const margins = lineMargins(line.paragraph, line.first, wrap)
	const room = columnWidth - margins.start - margins.end
	const spans = [...line.spans]
	let at = spans.length - 1

	while (at >= 0 && spans[at]?.bullet === true) at--

	const target = spans[at] ?? spans[spans.length - 1]

	if (target === undefined) return line

	let width = 0

	for (const span of spans) width += finite(span.width, 0)

	// Spans come off the end until one keeps a prefix that fits with the ellipsis appended; the longest such prefix is
	// binary-searched over its cluster boundaries (each probe measured with the ellipsis, so kerning counts), and
	// trailing spaces go too.
	while (at >= 0) {
		const span = spans[at]

		if (span === undefined || span.bullet) break

		const px = runPx(span.run, scale)
		const before = width - finite(span.width, 0)
		const boundaries = [0]

		for (let k = 0; k < span.text.length;) {
			k = nextCluster(span.text, k, span.text.length)
			boundaries.push(k)
		}

		let lo = 0
		let hi = boundaries.length - 1
		let fitWidth = 0

		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1
			const probe = finite(measure(span.text.slice(0, boundaries[mid] ?? 0) + ELLIPSIS, span.run, px), 0)

			if (before + probe <= room) {
				lo = mid
				fitWidth = probe
			} else hi = mid - 1
		}

		const kept = span.text.slice(0, boundaries[lo] ?? 0)
		const text = kept.replace(/\s+$/u, "")

		if (text !== "") {
			spans[at] = {
				...span,
				text: text + ELLIPSIS,
				width: text === kept ? fitWidth : finite(measure(text + ELLIPSIS, span.run, px), 0)
			}
			spans.length = at + 1

			let total = 0

			for (const piece of spans) total += finite(piece.width, 0)

			return { ...line, spans, width: total, justify: false }
		}

		spans.length = at
		width = before
		at--
	}

	spans.push({
		run: target.run,
		text: ELLIPSIS,
		width: finite(measure(ELLIPSIS, target.run, runPx(target.run, scale)), 0),
		bullet: false
	})

	return { ...line, spans, width: width + finite(spans[spans.length - 1]?.width, 0), justify: false }
}

// A body line's baseline from its top: centred in its height as a 1.2 em line, 0.95 em below that line's top.
export function lineBaseline(line: BodyLine, top: number): number {
	return top + (line.height - line.size * 1.2) / 2 + line.size * 0.95
}

// A body line where it is drawn: its baseline and its positioned pieces (each column's lines from the frame's top).
export interface PlacedLine {
	readonly line: BodyLine
	readonly baseline: number
	readonly pieces: readonly BodyPiece[]
}

// The frame's lines placed once, for a warp's fit and the painter's glyphs alike.
export function placeLines(frame: BodyFrame, measure: BodyMeasure): PlacedLine[] {
	const placed: PlacedLine[] = []
	let blockLeft = Infinity
	let blockRight = -Infinity
	let cursor = frame.top
	let column = 0

	for (const line of frame.lines) {
		if (line.column !== column) {
			column = line.column
			cursor = frame.top
		}

		const shift = column * frame.columnStep
		const pieces = linePieces(line, frame.left + shift, frame.right + shift, measure, frame.scale, frame.wrap)

		for (const piece of pieces) {
			blockLeft = Math.min(blockLeft, piece.x)
			blockRight = Math.max(blockRight, piece.x + piece.width)
		}

		cursor += line.before
		placed.push({ line, baseline: lineBaseline(line, cursor), pieces })
		cursor += line.height + line.after
	}

	if (frame.center === undefined || !(blockRight > blockLeft)) return placed

	const dx = frame.center - (blockLeft + blockRight) / 2

	return placed.map(({ line, baseline, pieces }) => ({
		line,
		baseline,
		pieces: pieces.map(piece => ({ ...piece, x: piece.x + dx }))
	}))
}

export interface WarpedBody {
	readonly frame: BodyFrame
	readonly lines: readonly PlacedLine[]
	// The warp's map (bodyWarp); undefined when the body is drawn unwarped.
	readonly warp: Matrix | undefined
}

// A body's frame, its placed lines and its warp's map. A warp fits every line to the shape, so a warped body is laid
// out whole (vertOverflow ellipsis cuts nothing); one whose warp does not apply is cut after all.
export function warpedBody(
	body: TextBodyProps,
	paragraphs: readonly TextParagraph[],
	textWarp: TextWarp | undefined,
	box: readonly [number, number, number, number],
	budget: RunBudget,
	measure: BodyMeasure
): WarpedBody | null {
	// Only a warp that can fit (a known preset that does not collapse in this box) lays the body out whole, so an unknown
	// or collapsing one never takes the second layout below.
	const whole =
		typeof textWarp === "object" &&
		textWarp !== null &&
		verticalRotation(body.vertical) === 0 &&
		body.verticalOverflow === "ellipsis" &&
		warpFits(textWarp, box[2], box[3])
	// The runs the whole layout spends are handed back when it is dropped for the cut one.
	const left = budget.left
	const frame = bodyFrame(body, paragraphs, box, budget, measure, whole)

	if (frame === null) return null

	const lines = placeLines(frame, measure)
	const warp = bodyWarp(textWarp, lines, box, body.vertical)

	if (warp !== undefined || !whole) return { frame, lines, warp }

	budget.left = left

	const cut = bodyFrame(body, paragraphs, box, budget, measure)

	return cut === null ? null : { frame: cut, lines: placeLines(cut, measure), warp: undefined }
}

// The map (box px → box px) drawing a body's placed lines through its WordArt warp (warp.ts), fitted to the lines'
// extent (each line's em box: 0.95 em above its baseline, 0.25 em below) in its text rectangle `box`; undefined for no
// warp, an unknown one, sideways text (laid out across the box), an empty text rectangle or no text.
export function bodyWarp(
	warp: TextWarp | undefined,
	lines: readonly PlacedLine[],
	box: readonly [number, number, number, number],
	vertical: string
): Matrix | undefined {
	if (typeof warp !== "object" || warp === null || verticalRotation(vertical) !== 0) return undefined

	const [x, y, width, height] = box
	let x0 = Infinity
	let y0 = Infinity
	let x1 = -Infinity
	let y1 = -Infinity

	for (const { line, baseline, pieces } of lines) {
		for (const piece of pieces) {
			if (!(piece.width > 0)) continue

			x0 = Math.min(x0, piece.x)
			x1 = Math.max(x1, piece.x + piece.width)
			y0 = Math.min(y0, baseline - line.size * 0.95)
			y1 = Math.max(y1, baseline + line.size * 0.25)
		}
	}

	if (!(x1 > x0) || !(y1 > y0)) return undefined

	const fit = fitWarp(warp, [x0 - x, y0 - y, x1 - x, y1 - y], width, height)

	if (fit === undefined) return undefined

	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = fit.matrix

	return [a, b, c, d, e + x - (a * x + c * y), f + y - (b * x + d * y)]
}

// A measured line's text as positioned pieces between `left` and `right`, in visual order: aligned, indented from the
// side its paragraph starts at, and spread over its spaces (or between characters, for a distributed line with none)
// when justified.
export interface BodyPiece {
	readonly run: TextRun
	readonly text: string
	// Its left edge, whichever way it reads.
	readonly x: number
	readonly width: number
	// Reads right to left; absent for left to right.
	readonly rtl?: boolean
}

// A stretch of a line in one run and one direction.
interface LinePart {
	readonly run: TextRun
	readonly text: string
	readonly width: number
	readonly space: boolean
	readonly bullet: boolean
	// Its bidirectional level (UAX #9): odd reads right to left.
	readonly level: number
}

let bidiResolver: BidiResolver | undefined

// The bidirectional levels of a line's text without its bullet, per code unit; undefined when all of it reads left to
// right. Resolved line by line, as an approximation of the paragraph's.
function lineLevels(line: BodyLine, base: number): Uint8Array | undefined {
	if (base === 0 && !line.spans.some(span => !span.bullet && hasRightToLeft(span.text, 0, span.text.length))) return undefined

	let text = ""

	for (const span of line.spans) if (!span.bullet) text += span.text

	const levels = new Uint8Array(text.length)

	bidiResolver ??= new BidiResolver()
	bidiResolver.resolve(text, 0, text.length, base === 1 ? "rtl" : "ltr", levels)
	applyL1(text, 0, levels, 0, text.length, base)

	// Formatting characters go with the text before them.
	let previous = base

	for (let k = 0; k < levels.length; k++) {
		const level = levels[k] ?? base

		if (level === BIDI_REMOVED) levels[k] = previous
		else previous = level
	}

	return levels
}

// Joined scripts (Arabic, Syriac, N'Ko, Mandaic): a word's letters are never set apart.
const JOINED_SCRIPT = /[\u0600-\u077f\u07c0-\u07ff\u0840-\u08ff\ufb50-\ufdff\ufe70-\ufefc]/

function clusterParts(part: LinePart, measure: BodyMeasure, scale: number): LinePart[] {
	if (part.bullet || JOINED_SCRIPT.test(part.text)) return [part]

	const px = runPx(part.run, scale)
	const clusters: LinePart[] = []

	for (let at = 0; at < part.text.length;) {
		const next = nextCluster(part.text, at, part.text.length)
		const text = part.text.slice(at, next)

		clusters.push({ ...part, text, width: finite(measure(text, part.run, px), 0) })
		at = next
	}

	return clusters
}

export function linePieces(line: BodyLine, left: number, right: number, measure: BodyMeasure, scale: number, wrap: boolean): BodyPiece[] {
	const paragraph = line.paragraph
	const align = paragraph.align
	const base = paragraph.rtl === true ? 1 : 0
	const width = finite(line.width, 0)
	const margins = lineMargins(paragraph, line.first, wrap)
	// A centred or right-aligned line of an unwrapped body is placed against the text rectangle itself, as presentation
	// text is.
	const inset = wrap || (align !== "ctr" && align !== "r")
	const from = inset ? left + (base === 1 ? margins.end : margins.start) : left
	const to = inset ? right - (base === 1 ? margins.start : margins.end) : right
	const extra = to - from - width
	const spread = line.justify && extra > 0
	const levels = lineLevels(line, base)
	let spaces = 0

	if (spread) for (const span of line.spans) if (!span.bullet) for (const character of span.text) if (character === " ") spaces++

	// In logical order, split where the direction changes and, on a line spread over its spaces, around them.
	let parts: LinePart[] = []
	let offset = 0

	for (const span of line.spans) {
		if (span.bullet) {
			parts.push({ run: span.run, text: span.text, width: span.width, space: false, bullet: true, level: base })
			continue
		}

		const px = runPx(span.run, scale)

		for (const token of spaces > 0 ? span.text.split(/( +)/) : [span.text]) {
			for (let at = 0; at < token.length;) {
				const level = levels?.[offset + at] ?? base
				let end = levels === undefined ? token.length : at + 1

				while (end < token.length && levels?.[offset + end] === level) end++

				const text = token.slice(at, end)

				parts.push({
					run: span.run,
					text,
					width: spaces === 0 && text === span.text ? span.width : finite(measure(text, span.run, px), 0),
					space: spaces > 0 && text.startsWith(" "),
					bullet: false,
					level
				})
				at = end
			}

			offset += token.length
		}
	}

	// Without spaces a distributed line's extra goes between its characters.
	let gap = spaces > 0 ? extra / spaces : 0

	if (spread && spaces === 0 && (align === "dist" || align === "thaiDist")) {
		const clusters = parts.flatMap(part => clusterParts(part, measure, scale))
		const gaps = clusters.length - 1 - (clusters[0]?.bullet === true ? 1 : 0)

		if (gaps > 0) {
			parts = clusters
			gap = extra / gaps
		}
	}

	if (levels !== undefined) parts = visualOrder(parts)

	const pieces: BodyPiece[] = []
	let x =
		gap > 0 ? from : align === "ctr" ? (from + to) / 2 - width / 2 : align === "r" || (base === 1 && align !== "l") ? to - width : from

	parts.forEach((part, k) => {
		const next = parts[k + 1]

		if (part.bullet && base === 1) {
			// The marker is at the right of its hanging indent.
			const natural = finite(measure(part.text, part.run, runPx(part.run, scale)), 0)

			pieces.push({ run: part.run, text: part.text, x: x + part.width - natural, width: natural, rtl: true })
		} else if (!part.space)
			pieces.push({ run: part.run, text: part.text, x, width: part.width, ...((part.level & 1) === 1 ? { rtl: true } : {}) })

		if (spaces > 0) x += part.width + (part.space ? gap * part.text.length : 0)
		else x += part.width + (part.bullet || next === undefined || next.bullet ? 0 : gap)
	})

	return pieces
}

function visualOrder(parts: readonly LinePart[]): LinePart[] {
	const levels = Uint8Array.from(parts, part => part.level)
	const order = new Int32Array(parts.length)

	reorder(levels, 0, parts.length, order)

	return Array.from(order, k => parts[k]).filter(part => part !== undefined)
}

// --- Pictures recoloured (grayscale, brightness/contrast, bi-level, duotone, colour change) ---

export function recolors(image: DrawingImage): boolean {
	return (
		image.grayscale === true ||
		clamp(image.biLevel, -1, 1, -1) >= 0 ||
		(Array.isArray(image.duotone) && image.duotone.length === 2) ||
		clamp(image.brightness, -1, 1, 0) !== 0 ||
		clamp(image.contrast, -0.99, 0.99, 0) !== 0 ||
		(Array.isArray(image.colorChange) && image.colorChange.length === 2)
	)
}

// The SVG painter's filter chain on RGBA pixels (sRGB): colour change first (a:clrChange, exact match), then grey
// (saturate 0), brightness and contrast as one linear transfer, the bi-level threshold, and the duotone ramp.
export function recolorPixels(pixels: Uint8ClampedArray, image: DrawingImage): void {
	const biLevel = clamp(image.biLevel, -1, 1, -1)
	const brightness = clamp(image.brightness, -1, 1, 0)
	const contrast = clamp(image.contrast, -0.99, 0.99, 0)
	const duotone = Array.isArray(image.duotone) && image.duotone.length === 2 ? image.duotone : undefined
	const change = Array.isArray(image.colorChange) && image.colorChange.length === 2 ? image.colorChange : undefined
	const gray = image.grayscale === true || biLevel >= 0 || duotone !== undefined
	const [slope, intercept] = lumTransfer(brightness, contrast)
	const linear = brightness !== 0 || contrast !== 0
	const from = change === undefined ? 0 : rgbaOf(change[0]) >>> 8
	const to = change === undefined ? 0 : rgbaOf(change[1])
	const dark = duotone === undefined ? 0 : rgbaOf(duotone[0])
	const light = duotone === undefined ? 0 : rgbaOf(duotone[1])

	for (let at = 0; at + 3 < pixels.length; at += 4) {
		let r = pixels[at] ?? 0
		let g = pixels[at + 1] ?? 0
		let b = pixels[at + 2] ?? 0

		if (change !== undefined && ((r << 16) | (g << 8) | b) === from) {
			r = to >>> 24
			g = (to >>> 16) & 255
			b = (to >>> 8) & 255
			pixels[at + 3] = Math.round(((pixels[at + 3] ?? 0) * (to & 255)) / 255)
		}

		if (gray) {
			const y = 0.213 * r + 0.715 * g + 0.072 * b

			r = y
			g = y
			b = y
		}

		if (linear) {
			r = (slope * (r / 255) + intercept) * 255
			g = (slope * (g / 255) + intercept) * 255
			b = (slope * (b / 255) + intercept) * 255
		}

		if (biLevel >= 0) {
			// feFuncX type="discrete" with 16 steps (the SVG painter's table).
			r = Math.floor(clamp(r / 255, 0, 0.9999) * 16) / 16 < biLevel ? 0 : 255
			g = Math.floor(clamp(g / 255, 0, 0.9999) * 16) / 16 < biLevel ? 0 : 255
			b = Math.floor(clamp(b / 255, 0, 0.9999) * 16) / 16 < biLevel ? 0 : 255
		}

		if (duotone !== undefined) {
			const t = clamp(r / 255, 0, 1)
			const color = mixRgba(dark, light, t)

			r = color >>> 24
			g = (color >>> 16) & 255
			b = (color >>> 8) & 255
		}

		pixels[at] = channel(r)
		pixels[at + 1] = channel(g)
		pixels[at + 2] = channel(b)
	}
}
