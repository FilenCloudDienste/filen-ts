import { runEffect, runEffectCss, runEmphasis } from "../layout/effects"
import { borderWidth, darkFill } from "../layout/styles"
import { spacingTwips, twips } from "../layout/units"
import type { ResolvedBorder, ResolvedRunProps, ResolvedShading, ResolvedTextEffects, ResolvedTextFill } from "../props/index"
import type { ParagraphFormat } from "../styles/index"
import { shadingColor } from "../theme/color"

// Resolved paragraph and run properties as CSS for the reflowed view: the text's own look (fonts through their
// aliases, sizes, colours, emphasis, alignment, spacing, indents) without the page's geometry (no page widths,
// frames or exact line positions), so the text wraps to any width. Declarations only ("name: value; ..."), the
// same string for equal properties so a view can reuse it.

// The CSS font family list that draws Word's font `family` (the faces the document registered for it), or
// undefined when none is known (the family is then named as it is, with a generic fallback).
export type CssFaces = (family: string) => string | undefined

// Word's "single" line spacing as a multiple of the font size, close to what common faces draw.
const SINGLE_LINE = 1.15
// Indents never take more than this share of a narrow view's width.
const MAX_INDENT = "30%"
// Space before and after a paragraph with auto spacing (HTML's 14 pt).
const AUTO_SPACING_PX = (14 * 4) / 3
const FALLBACK = "var(--fo-reflow-font, sans-serif)"

const paragraphs = new WeakMap<ParagraphFormat, string>()
// Per run: its font families, the declarations after them (which no faces change) and its last CSS with the faces
// answers it was made with, so a faces function that answers otherwise later (its document learned a face) is heard.
interface RunEntry {
	readonly families: readonly string[]
	readonly rest: string
	readonly answers: (string | undefined)[]
	css: string | undefined
	// A filtered run's filter, and its backdrop's declarations after its font families (runFilter).
	readonly filter: string | undefined
	readonly backdrop: string | undefined
	filtered: RunFilter | undefined
}

const runs = new WeakMap<ResolvedRunProps, RunEntry>()

function px(value: number): string {
	return `${String(Math.round(value * 100) / 100)}px`
}

function pt(value: number): string {
	return `${String(Math.round(value * 100) / 100)}pt`
}

function color(hex: string | undefined): string | undefined {
	return hex !== undefined && /^[0-9A-Fa-f]{6}$/.test(hex) ? `#${hex}` : undefined
}

const BORDER_STYLES: Readonly<Record<string, string>> = {
	single: "solid",
	thick: "solid",
	double: "double",
	triple: "double",
	dotted: "dotted",
	dashed: "dashed",
	dashSmallGap: "dashed",
	dotDash: "dashed",
	dotDotDash: "dotted",
	inset: "inset",
	outset: "outset",
	threeDEmboss: "ridge",
	threeDEngrave: "groove"
}

// A border as the pages draw it (its drawn width, its line style), or undefined for none.
export function borderCss(value: ResolvedBorder | undefined): string | undefined {
	if (value === undefined || value.style === "none" || value.style === "nil") return undefined

	return `${px(Math.max(1, borderWidth(value)))} ${BORDER_STYLES[value.style] ?? "solid"} ${color(value.color) ?? "currentColor"}`
}

// The flat colour a shading paints, or undefined for none.
export function shadingCss(shading: ResolvedShading | undefined): string | undefined {
	return shading === undefined ? undefined : color(shadingColor(shading.pattern, shading.color, shading.fill))
}

// The declarations of a box painted in the flat colour `fill` (as shadingCss gives it): the colour, and the one automatic
// text is drawn in over it (docx-reflow.css).
export function fillCss(fill: string): string {
	return `background-color: ${fill}; --fo-reflow-over: ${darkFill(fill.slice(1)) ? "#fff" : "initial"}`
}

// A paragraph's declarations.
export function paragraphCss(format: ParagraphFormat): string {
	const cached = paragraphs.get(format)

	if (cached !== undefined) return cached

	const props = format.props
	const out: string[] = []
	const align = props.physicalAlignment === "distribute" ? "justify" : props.physicalAlignment

	if (props.bidi) out.push("direction: rtl")
	if (align !== "left") out.push(`text-align: ${align}`)

	const start = twips(props.indent.start)
	const end = twips(props.indent.end)
	const first = twips(props.indent.firstLine)

	// Each indent is capped (in a narrow table cell no indent pushes the text out of its box). A hanging first line
	// takes its room from the start indent, as Word draws it: never more than the start indent, so a capped first
	// line still starts in the box (the padding's share is of the cell, the hang's of the paragraph inside its
	// padding, never more), and a marker's room is the hang's share of the same box.
	const hang = first < 0 ? Math.min(-first, Math.max(0, start)) : 0
	const lead = start - hang
	const hangCss = `min(${px(hang)}, ${MAX_INDENT})`

	if (hang > 0) out.push(`padding-inline-start: ${lead > 0 ? `calc(min(${px(lead)}, ${MAX_INDENT}) + ${hangCss})` : hangCss}`)
	else if (start > 0) out.push(`padding-inline-start: min(${px(start)}, ${MAX_INDENT})`)

	if (end > 0) out.push(`padding-inline-end: min(${px(end)}, ${MAX_INDENT})`)

	if (first > 0) out.push(`text-indent: min(${px(first)}, ${MAX_INDENT})`)
	else if (hang > 0) out.push(`text-indent: calc(-1 * ${hangCss})`, `--fo-reflow-hang: ${hangCss}`)

	const spacing = props.spacing
	// Word adds the space after a paragraph to the space before the next (no collapsing): padding, not margins.
	const before = spacing.beforeAutospacing ? AUTO_SPACING_PX : twips(spacingTwips(spacing.before, spacing.beforeLines))
	const after = spacing.afterAutospacing ? AUTO_SPACING_PX : twips(spacingTwips(spacing.after, spacing.afterLines))

	if (before > 0) out.push(`padding-top: ${px(before)}`)
	if (after > 0) out.push(`padding-bottom: ${px(after)}`)

	if (spacing.lineRule === "exact") out.push(`line-height: ${px(twips(spacing.line))}`)
	else if (spacing.lineRule === "atLeast") out.push(`line-height: max(${String(SINGLE_LINE)}em, ${px(twips(spacing.line))})`)
	else if (spacing.line > 0) out.push(`line-height: ${String(Math.round((spacing.line / 240) * SINGLE_LINE * 1000) / 1000)}`)

	const fill = shadingCss(props.shading)

	if (fill !== undefined) out.push(fillCss(fill))

	const borders = props.borders

	if (borders !== undefined) {
		for (const [side, value] of [
			["top", borders.top],
			["bottom", borders.bottom],
			["inline-start", borders.start],
			["inline-end", borders.end]
		] as const) {
			const css = borderCss(value)

			if (css !== undefined) out.push(`border-${side}: ${css}`)
		}
	}

	const css = out.join("; ")

	paragraphs.set(format, css)

	return css
}

const UNDERLINES: Readonly<Record<string, string>> = {
	double: "double",
	dotted: "dotted",
	dottedHeavy: "dotted",
	dash: "dashed",
	dashedHeavy: "dashed",
	dashLong: "dashed",
	dashLongHeavy: "dashed",
	dotDash: "dashed",
	dotDotDash: "dotted",
	wave: "wavy",
	wavyHeavy: "wavy",
	wavyDouble: "wavy"
}

// The name comes from the document: a quote or backslash would end or escape the string, and a line break or
// other control character would end it as a bad string, after which the rest reads as declarations. `known`: the
// faces the document registered for it (CssFaces).
function family(name: string, known: string | undefined): string {
	if (known !== undefined) return known

	let quoted = ""

	for (const char of name) {
		const code = char.charCodeAt(0)

		if (code >= 0x20 && code !== 0x7f && char !== '"' && char !== "\\") quoted += char
	}

	return `"${quoted}"`
}

// Whether a run's CSS cases its text (caps, small caps). The pages measure that as String.prototype.toUpperCase(),
// which no language tailors, and CSS cases by the content language: an element drawing such a run gets lang="".
export function casesText(run: ResolvedRunProps): boolean {
	return run.caps || run.smallCaps
}

function entryOf(run: ResolvedRunProps): RunEntry {
	let entry = runs.get(run)

	if (entry === undefined) {
		entry = runEntry(run)
		runs.set(run, entry)
	}

	return entry
}

// A run's shadow and glow drawn by a CSS filter, which takes in everything its element draws: they go on an element
// of their own that draws the run's glyphs only (runCss and `filter`), inside one that draws the run's background and
// border (`backdrop`), so the shadow is of the glyphs, as Word draws it. An inline box's background and border cover
// the content area of its own font (CSS 2.1 10.6.1): the backdrop carries the run's font, size and vertical shift,
// which its glyphs' element then leaves out. Undefined for a run with none; `faces` as for runCss.
export interface RunFilter {
	readonly filter: string
	readonly backdrop: string | undefined
}

export function runFilter(run: ResolvedRunProps, faces?: CssFaces): RunFilter | undefined {
	const entry = entryOf(run)

	if (entry.filter === undefined) return undefined

	refresh(entry, faces)

	return entry.filtered
}

// A run's declarations within its paragraph, without its filter (runFilter); `faces` names the faces the document
// registered for its fonts.
export function runCss(run: ResolvedRunProps, faces?: CssFaces): string {
	return refresh(entryOf(run), faces)
}

function refresh(entry: RunEntry, faces: CssFaces | undefined): string {
	const { families, answers } = entry
	let same = entry.css !== undefined

	for (let k = 0; k < families.length; k++) {
		const known = faces?.(families[k] ?? "")

		if (known !== answers[k]) {
			answers[k] = known
			same = false
		}
	}

	if (same && entry.css !== undefined) return entry.css

	const font = families.length > 0 ? `font-family: ${families.map((name, k) => family(name, answers[k])).join(", ")}, ${FALLBACK}` : ""
	const css = font.length === 0 ? entry.rest : entry.rest.length === 0 ? font : `${font}; ${entry.rest}`

	entry.css = css

	if (entry.filter !== undefined) {
		const backdrop = entry.backdrop

		entry.filtered = {
			filter: entry.filter,
			backdrop: backdrop === undefined ? undefined : font.length === 0 ? backdrop : `${font}; ${backdrop}`
		}
	}

	return css
}

// 0xRRGGBBAA as a CSS colour.
function rgba(value: number): string {
	const v = value >>> 0

	return `rgba(${(v >>> 24) & 255},${(v >>> 16) & 255},${(v >>> 8) & 255},${String(Math.round(((v & 255) / 255) * 1000) / 1000)})`
}

// A fill's one colour (a gradient's first stop).
function fillColor(fill: ResolvedTextFill): string | undefined {
	if (fill.kind === "solid") return rgba(fill.color)
	if (fill.kind === "gradient") return fill.stops[0] === undefined ? undefined : rgba(fill.stops[0][1])

	return undefined
}

// A run's Word text effects (lengths in points): its fill (a gradient clipped to the glyphs), outline, shadow and glow.
// A reflection has no CSS for inline text: not drawn in the reflowed view. `background` is the run's highlight or
// shading; true when it was painted here (as a layer under a gradient fill, which clips the background colour).
// `filter` takes the filter that draws the shadow and glow, which must not take in the background.
function textEffectsCss(effects: ResolvedTextEffects, background: string | undefined, out: string[], filter: string[]): boolean {
	const fill = effects.fill
	const shadows: string[] = []
	const { shadow, glow } = effects

	if (shadow !== undefined) shadows.push(`${pt(shadow.dx)} ${pt(shadow.dy)} ${pt(shadow.blur)} ${rgba(shadow.color)}`)
	if (glow !== undefined) shadows.push(`0 0 ${pt(glow.radius)} ${rgba(glow.color)}`)

	// Glyphs with a transparent fill would show a text-shadow through them: their shadows are of the painted glyphs.
	const filtered = shadows.length > 0 && (fill?.kind === "none" || fill?.kind === "gradient")
	let painted = false

	if (fill?.kind === "none") out.push("-webkit-text-fill-color: transparent")
	else if (fill?.kind === "solid") out.push(`color: ${rgba(fill.color)}`)
	else if (fill?.kind === "gradient") {
		const stops = fill.stops.map(([position, value]) => `${rgba(value)} ${String(Math.round(position * 10000) / 100)}%`).join(", ")
		const image =
			fill.path === undefined ? `linear-gradient(${String(Math.round(fill.angle + 90))}deg, ${stops})` : `radial-gradient(${stops})`

		// A filtered run's background is drawn outside the filter (runFilter).
		if (background === undefined || filtered)
			out.push(
				`background-image: ${image}`,
				"-webkit-background-clip: text",
				"background-clip: text",
				"-webkit-text-fill-color: transparent"
			)
		else {
			out.push(
				`background-image: ${image}, linear-gradient(${background}, ${background})`,
				"-webkit-background-clip: text, border-box",
				"background-clip: text, border-box",
				"-webkit-text-fill-color: transparent"
			)
			painted = true
		}
	}

	const stroke = effects.outline === undefined ? undefined : fillColor(effects.outline.fill)

	if (effects.outline !== undefined && stroke !== undefined) out.push(`-webkit-text-stroke: ${pt(effects.outline.width)} ${stroke}`)

	if (shadows.length === 0) return painted

	if (filtered) filter.push(`filter: ${shadows.map(value => `drop-shadow(${value})`).join(" ")}`)
	else out.push(`text-shadow: ${shadows.join(", ")}`)

	return painted
}

function runEntry(run: ResolvedRunProps): RunEntry {
	const out: string[] = []
	const complex = run.rtl || run.cs
	const fonts = run.fonts
	// Characters the main font lacks (East Asian, complex script) fall back to the run's fonts for them.
	const names = complex ? [fonts.cs, fonts.ascii, fonts.eastAsia] : [fonts.ascii, fonts.eastAsia, fonts.cs]
	const families = names.filter((name, k) => name.length > 0 && names.indexOf(name) === k)

	// Half-points.
	const size = (complex ? run.sizeCs : run.size) / 2
	const script = run.vertAlign !== "baseline"
	// Superscript and subscript at two thirds of the size, as Word draws them.
	const fontSize = size > 0 ? `font-size: ${pt(script ? (size * 2) / 3 : size)}` : undefined
	const shift = script
		? `vertical-align: ${run.vertAlign === "superscript" ? "super" : "sub"}`
		: run.position !== 0
			? `vertical-align: ${pt(run.position / 2)}`
			: undefined

	if (fontSize !== undefined) out.push(fontSize)

	const shiftAt = out.length

	if (shift !== undefined) out.push(shift)

	if (complex ? run.boldCs : run.bold) out.push("font-weight: 700")
	if (complex ? run.italicCs : run.italic) out.push("font-style: italic")

	const lines: string[] = []
	let lineStyle: string | undefined

	if (run.underline !== undefined && run.underline.style !== "none") {
		lines.push("underline")
		lineStyle = UNDERLINES[run.underline.style]

		const underline = color(run.underline.color)

		if (underline !== undefined) out.push(`text-decoration-color: ${underline}`)
	}

	if (run.strike || run.doubleStrike) {
		lines.push("line-through")

		if (run.doubleStrike) lineStyle = "double"
	}

	if (lines.length > 0) out.push(`text-decoration-line: ${lines.join(" ")}`)
	if (lineStyle !== undefined) out.push(`text-decoration-style: ${lineStyle}`)

	if (casesText(run)) out.push(run.caps ? "text-transform: uppercase" : "font-variant-caps: small-caps")

	const text = color(run.color)

	if (text !== undefined) out.push(`color: ${text}`)

	const effects = runEffectCss(runEffect(run), runEmphasis(run))

	if (effects.length > 0) out.push(effects.slice(0, -1))

	const shading = run.shading
	const background =
		color(run.highlight) ?? (shading === undefined ? undefined : color(shadingColor(shading.pattern, shading.color, shading.fill)))
	const filters: string[] = []
	const painted = run.textEffects !== undefined && textEffectsCss(run.textEffects, background, out, filters)
	const filter = filters[0]
	// What the run draws around its glyphs: outside a filter (runFilter).
	const box: string[] = []

	if (background !== undefined && !painted) box.push(fillCss(background))

	const frame = borderCss(run.border)

	if (frame !== undefined) box.push(`border: ${frame}`)
	if (filter === undefined) out.push(...box)
	if (run.spacing !== 0) out.push(`letter-spacing: ${px(twips(run.spacing))}`)

	// Hidden text (w:vanish) is not shown, as Word shows it without formatting marks; with them (the view sets
	// --fo-reflow-hidden) it shows dotted underlined.
	const hidden = run.vanish && !run.specVanish
	const display = "display: var(--fo-reflow-hidden, none)"

	if (hidden) out.push(display, "text-decoration: var(--fo-reflow-hidden-line, none)")

	let backdrop: string | undefined

	if (filter !== undefined && box.length > 0) {
		// The backdrop shifts the glyphs with it (runFilter).
		if (shift !== undefined) out.splice(shiftAt, 1)

		const own: string[] = []

		if (fontSize !== undefined) own.push(fontSize)
		if (shift !== undefined) own.push(shift)

		own.push(...box)

		if (hidden) own.push(display)

		backdrop = own.join("; ")
	}

	return {
		families,
		rest: out.join("; "),
		answers: families.map(() => undefined),
		css: undefined,
		filter,
		backdrop,
		filtered: undefined
	}
}
