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
import { nextCluster } from "../text/layout"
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

// A body's lines, each as high as its largest run. Unmeasured: one per paragraph or line break. Measured: wrapped
// greedily at spaces to the wrap width (a word wider than its line breaks between characters), as Office wraps.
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
		const marginLeft = clamp(paragraph.marginLeft, -10_000, 10_000, 0)
		const indent = clamp(paragraph.indent, -10_000, 10_000, 0)
		const justifyAll = paragraph.align === "dist" || paragraph.align === "thaiDist"
		const justifyWrapped = justifyAll || paragraph.align === "just" || paragraph.align === "justLow"
		const bullet = bulletShown(paragraph)
		const bulletRun = bulletRunOf(paragraph)
		const bulletPx = bulletRun === undefined ? 0 : runPx(bulletRun, scale)
		const bulletWidth = bulletRun === undefined ? 0 : measure(bullet, bulletRun, bulletPx)
		let from = 0

		budget.left -= count

		for (let k = 0; k <= count && lines.length < MAX_BODY_LINES; k++) {
			if (k < count && runs[k]?.lineBreak !== true) continue

			// The runs from..k: one line, or the lines they wrap into.
			let line: { run: TextRun; r: number; px: number; text: string; width: number; space: boolean }[] = []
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
						line.push({ run, r, px: runPx(run, scale), text: runShown(run), width: Number.NaN, space: false })
				}

				push(k, false)
				from = k + 1
				continue
			}

			const items: typeof line = []

			for (let r = from; r < k; r++) {
				const run = runs[r]

				if (run === undefined || run === null) continue

				const px = runPx(run, scale)
				const shown = runShown(run)

				// An empty run still sizes its line.
				if (shown === "") items.push({ run, r, px, text: "", width: 0, space: false })
				else
					// Only spaces and tabs break a line; no-break spaces (U+00A0, U+202F, U+2007) hold their words together.
					for (const token of shown.split(/([ \t]+)/))
						if (token !== "")
							items.push({
								run,
								r,
								px,
								text: token,
								width: measure(token, run, px),
								space: token[0] === " " || token[0] === "\t"
							})
			}

			const wraps = wrap.wrap && wrap.width > 0
			const available = (): number => (!wraps ? Infinity : wrap.width - marginLeft - (first() ? indent + bulletWidth : 0))
			const add = (item: (typeof line)[number]): void => {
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

				while (end < items.length && items[end]?.space !== true) word += items[end++]?.width ?? 0

				if (lineWidth + word > available() && content) breakLine()

				if (lineWidth + word <= available()) {
					for (let j = i; j < end; j++) {
						const piece = items[j]

						if (piece !== undefined) add(piece)
					}
				} else {
					// A word wider than the line, character by character.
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
	const [insetLeft, insetTop, insetRight, insetBottom] = insetOf(body.insets, 0, 10_000)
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

	const lines = bodyLines(
		paragraphs,
		scale,
		reduction,
		budget,
		measure === undefined ? undefined : { measure, width: columnWidth, wrap: body.wrap !== false }
	)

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

		const step = line.before + line.height + line.after

		if (columns > 1 && column < columns - 1 && used > 0 && used + step > room) {
			column++
			used = 0
		}

		if (ellipsis && k > 0 && used + line.before + line.height > room + 0.01) {
			cut = k
			break
		}

		line.column = column
		used += step
		total = Math.max(total, used)
	}

	if (cut < lines.length) {
		lines.length = cut

		const last = lines[cut - 1]

		if (last !== undefined && measure !== undefined) lines[cut - 1] = withEllipsis(last, columnWidth, measure, scale)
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
function withEllipsis(line: BodyLine, columnWidth: number, measure: BodyMeasure, scale: number): BodyLine {
	const paragraph = line.paragraph
	const room =
		columnWidth - clamp(paragraph.marginLeft, -10_000, 10_000, 0) - (line.first ? clamp(paragraph.indent, -10_000, 10_000, 0) : 0)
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
	let cursor = frame.top
	let column = 0

	for (const line of frame.lines) {
		if (line.column !== column) {
			column = line.column
			cursor = frame.top
		}

		const shift = column * frame.columnStep

		cursor += line.before
		placed.push({
			line,
			baseline: lineBaseline(line, cursor),
			pieces: linePieces(line, frame.left + shift, frame.right + shift, measure, frame.scale)
		})
		cursor += line.height + line.after
	}

	return placed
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

// A measured line's text as positioned pieces between `left` and `right`: aligned, indented on its paragraph's
// first line, and spread over its spaces (or between characters, for a distributed line with none) when justified.
export interface BodyPiece {
	readonly run: TextRun
	readonly text: string
	readonly x: number
	readonly width: number
}

export function linePieces(line: BodyLine, left: number, right: number, measure: BodyMeasure, scale: number): BodyPiece[] {
	const paragraph = line.paragraph
	const marginLeft = clamp(paragraph.marginLeft, -10_000, 10_000, 0) + (line.first ? clamp(paragraph.indent, -10_000, 10_000, 0) : 0)
	const width = finite(line.width, 0)
	const pieces: BodyPiece[] = []
	const extra = right - left - marginLeft - width

	if (line.justify && extra > 0) {
		// Split at spaces (the bullet stays whole); the extra goes to each space, or else to each character gap.
		const parts: { readonly run: TextRun; readonly text: string; readonly space: boolean; readonly width: number }[] = []
		let spaces = 0

		for (const span of line.spans) {
			const px = runPx(span.run, scale)

			if (span.bullet) {
				parts.push({ run: span.run, text: span.text, space: false, width: span.width })
				continue
			}

			for (const token of span.text.split(/( +)/)) {
				if (token === "") continue

				const space = token.startsWith(" ")

				if (space) spaces += token.length

				parts.push({ run: span.run, text: token, space, width: finite(measure(token, span.run, px), 0) })
			}
		}

		let x = left + marginLeft

		if (spaces > 0) {
			const gap = extra / spaces

			for (const part of parts) {
				if (!part.space) pieces.push({ run: part.run, text: part.text, x, width: part.width })

				x += part.width + (part.space ? gap * part.text.length : 0)
			}

			return pieces
		}

		if (paragraph.align === "dist" || paragraph.align === "thaiDist") {
			let gaps = -1

			for (const part of parts) gaps += clusterCount(part.text)

			if (gaps > 0) {
				const gap = extra / gaps

				for (const part of parts)
					for (let at = 0; at < part.text.length;) {
						const next = nextCluster(part.text, at, part.text.length)
						const character = part.text.slice(at, next)

						at = next

						const step = finite(measure(character, part.run, runPx(part.run, scale)), 0)

						pieces.push({ run: part.run, text: character, x, width: step })
						x += step + gap
					}

				return pieces
			}
		}
	}

	let x = paragraph.align === "ctr" ? (left + right) / 2 - width / 2 : paragraph.align === "r" ? right - width : left + marginLeft

	for (const span of line.spans) {
		pieces.push({ run: span.run, text: span.text, x, width: span.width })
		x += span.width
	}

	return pieces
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

// The grapheme clusters in `text`.
function clusterCount(text: string): number {
	let count = 0

	for (let at = 0; at < text.length; count++) at = nextCluster(text, at, text.length)

	return count
}
