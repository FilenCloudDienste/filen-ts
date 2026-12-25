import { AutonumberCounters, autonumberText } from "../presentation/text/autonum"
import { readColorIn, type DrawingTheme } from "./color"
import {
	isTextAlign,
	isTextAnchor,
	isTextHorizontalOverflow,
	isTextUnderline,
	isTextVertical,
	isTextVerticalOverflow,
	rgba,
	type Inset,
	type Rgba,
	type TextAlign,
	type TextBodyProps,
	type TextParagraph,
	type TextOutline,
	type TextRun,
	type TextUnderline
} from "./displayList"
import { D, EMU_PER_PT, EMU_PER_PX, type DrawingReader } from "./reader"

// DrawingML text (a:txBody, §21.1.2) as input descriptions for text layout. Nothing is measured here.

// The run properties text falls back to (a style's font reference, a chart's text properties).
export interface TextDefaults {
	readonly size: number
	readonly color: Rgba
	readonly font: string
	readonly bold: boolean
	readonly italic: boolean
}

export const DEFAULT_TEXT: TextDefaults = { size: 18, color: rgba("000000"), font: "", bold: false, italic: false }

// a:bodyPr insets default to 0.1in left/right and 0.05in top/bottom.
const DEFAULT_INSETS: Inset = { left: 96 / 10, top: 96 / 20, right: 96 / 10, bottom: 96 / 20 }

export function readBodyProps(reader: DrawingReader, bodyPr: number, defaults: Partial<TextBodyProps> = {}): TextBodyProps {
	const insets = defaults.insets ?? DEFAULT_INSETS
	const anchor = reader.attr(bodyPr, "anchor")
	const vertical = reader.attr(bodyPr, "vert")
	const verticalOverflow = reader.attr(bodyPr, "vertOverflow")
	const horizontalOverflow = reader.attr(bodyPr, "horzOverflow")
	const normal = reader.child(bodyPr, D.A, "normAutofit")
	const autofit =
		reader.child(bodyPr, D.A, "spAutoFit") >= 0
			? "shape"
			: normal >= 0
				? "normal"
				: reader.child(bodyPr, D.A, "noAutofit") >= 0
					? "none"
					: (defaults.autofit ?? "none")

	return {
		insets: {
			left: reader.attr(bodyPr, "lIns") === undefined ? insets.left : reader.emu(bodyPr, "lIns", 0) / EMU_PER_PX,
			top: reader.attr(bodyPr, "tIns") === undefined ? insets.top : reader.emu(bodyPr, "tIns", 0) / EMU_PER_PX,
			right: reader.attr(bodyPr, "rIns") === undefined ? insets.right : reader.emu(bodyPr, "rIns", 0) / EMU_PER_PX,
			bottom: reader.attr(bodyPr, "bIns") === undefined ? insets.bottom : reader.emu(bodyPr, "bIns", 0) / EMU_PER_PX
		},
		anchor: isTextAnchor(anchor) ? anchor : (defaults.anchor ?? "t"),
		anchorCenter: reader.bool(bodyPr, "anchorCtr", defaults.anchorCenter ?? false),
		vertical: isTextVertical(vertical) ? vertical : (defaults.vertical ?? "horz"),
		wrap: reader.attr(bodyPr, "wrap") === undefined ? (defaults.wrap ?? true) : reader.attr(bodyPr, "wrap") !== "none",
		rotation: reader.angle(bodyPr, "rot", defaults.rotation ?? 0),
		upright: reader.bool(bodyPr, "upright", defaults.upright ?? false),
		columns: Math.max(1, reader.number(bodyPr, "numCol", defaults.columns ?? 1)),
		columnSpacing: reader.emu(bodyPr, "spcCol", 0) / EMU_PER_PX,
		autofit,
		fontScale: normal < 0 ? 1 : reader.fraction(normal, "fontScale", 1),
		lineSpacingReduction: normal < 0 ? 0 : reader.fraction(normal, "lnSpcReduction", 0),
		verticalOverflow: isTextVerticalOverflow(verticalOverflow) ? verticalOverflow : (defaults.verticalOverflow ?? "overflow"),
		horizontalOverflow: isTextHorizontalOverflow(horizontalOverflow) ? horizontalOverflow : (defaults.horizontalOverflow ?? "overflow")
	}
}

// A typeface attribute with theme references ("+mn-lt", "+mj-ea") resolved.
export function resolveTypeface(theme: DrawingTheme, typeface: string | undefined): string | undefined {
	if (typeface === undefined || typeface === "") return undefined
	if (!typeface.startsWith("+")) return typeface

	const fonts = typeface.startsWith("+mj") ? theme.majorFont : theme.minorFont
	const slot = typeface.slice(4)
	const resolved = slot === "ea" ? fonts.eastAsia : slot === "cs" ? fonts.complex : fonts.latin

	return resolved === "" ? undefined : resolved
}

interface RunProps {
	size: number
	bold: boolean
	italic: boolean
	underline: TextUnderline
	strike: TextRun["strike"]
	color: Rgba
	font: string
	baseline: number
	caps: TextRun["caps"]
	spacing: number
	outline?: TextOutline
}

// A text outline without a width is drawn 0.75pt wide, as an a:ln without w strokes a shape.
const DEFAULT_OUTLINE_WIDTH = 9525

// The colour a run fill element (a:solidFill, a:gradFill) paints, or undefined when it names none. A gradient is
// drawn as its stops' average: a run carries one colour (the painters fill glyphs with it).
function runFillColor(reader: DrawingReader, theme: DrawingTheme, container: number): Rgba | undefined {
	const solid = readColorIn(reader, reader.child(container, D.A, "solidFill"), theme)

	if (solid !== undefined) return solid

	const gradient = reader.child(container, D.A, "gradFill")

	if (gradient < 0) return undefined

	let r = 0
	let g = 0
	let b = 0
	let a = 0
	let count = 0

	for (const gs of reader.children(reader.child(gradient, D.A, "gsLst"), D.A, "gs")) {
		const color = readColorIn(reader, gs, theme)

		if (color === undefined) continue

		r += (color >>> 24) & 255
		g += (color >>> 16) & 255
		b += (color >>> 8) & 255
		a += color & 255
		count++
	}

	if (count === 0) return undefined

	return ((Math.round(r / count) << 24) | (Math.round(g / count) << 16) | (Math.round(b / count) << 8) | Math.round(a / count)) >>> 0
}

function applyRunProps(reader: DrawingReader, theme: DrawingTheme, node: number, into: RunProps): void {
	if (node < 0) return

	const size = reader.number(node, "sz", Number.NaN)

	if (!Number.isNaN(size) && size > 0) into.size = size / 100
	if (reader.attr(node, "b") !== undefined) into.bold = reader.bool(node, "b", false)
	if (reader.attr(node, "i") !== undefined) into.italic = reader.bool(node, "i", false)

	const underline = reader.attr(node, "u")

	if (underline !== undefined) into.underline = isTextUnderline(underline) ? underline : "none"

	const strike = reader.attr(node, "strike")

	if (strike === "noStrike" || strike === "sngStrike" || strike === "dblStrike") into.strike = strike

	const baseline = reader.attr(node, "baseline")

	if (baseline !== undefined) into.baseline = reader.fraction(node, "baseline", 0)

	const caps = reader.attr(node, "cap")

	if (caps === "none" || caps === "small" || caps === "all") into.caps = caps

	const spacing = reader.number(node, "spc", Number.NaN)

	if (!Number.isNaN(spacing)) into.spacing = spacing / 100

	// A run's a:noFill keeps the colour it inherits: not every painter strokes glyph outlines, and hollow text a
	// painter cannot outline would not show at all.
	const color = runFillColor(reader, theme, node)

	if (color !== undefined) into.color = color

	// The glyph outline (a:ln, §21.1.2.3.5): a fill draws it, a:noFill removes an inherited one.
	const line = reader.child(node, D.A, "ln")

	if (line >= 0) {
		const outline = reader.child(line, D.A, "noFill") >= 0 ? 0 : runFillColor(reader, theme, line)

		if (outline !== undefined) {
			if ((outline & 255) === 0) delete into.outline
			else
				into.outline = {
					color: outline,
					width:
						reader.emu(line, "w", into.outline === undefined ? DEFAULT_OUTLINE_WIDTH : into.outline.width * EMU_PER_PT) /
						EMU_PER_PT
				}
		} else if (into.outline !== undefined && reader.attr(line, "w") !== undefined)
			into.outline = { color: into.outline.color, width: reader.emu(line, "w", 0) / EMU_PER_PT }
	}

	const font =
		resolveTypeface(theme, reader.attr(reader.child(node, D.A, "latin"), "typeface")) ??
		resolveTypeface(theme, reader.attr(reader.child(node, D.A, "ea"), "typeface"))

	if (font !== undefined) into.font = font
}

function levelProps(reader: DrawingReader, lstStyle: number, level: number): number {
	return reader.child(lstStyle, D.A, `lvl${level + 1}pPr`)
}

// The first of a paragraph's property containers (its a:pPr, then its list style level) holding one of `locals`:
// that element, or -1. Each bullet and spacing property is inherited on its own (§21.1.2.2.7).
function pickChild(reader: DrawingReader, containers: readonly number[], locals: ReadonlySet<string>): number {
	for (const container of containers) {
		const found = container < 0 ? -1 : reader.childOf(container, D.A, locals)

		if (found >= 0) return found
	}

	return -1
}

const BULLET_TYPE: ReadonlySet<string> = new Set(["buNone", "buAutoNum", "buChar", "buBlip"])
const BULLET_FONT: ReadonlySet<string> = new Set(["buFontTx", "buFont"])
const BULLET_COLOR: ReadonlySet<string> = new Set(["buClrTx", "buClr"])
const BULLET_SIZE: ReadonlySet<string> = new Set(["buSzTx", "buSzPct", "buSzPts"])
const LINE_SPACING: ReadonlySet<string> = new Set(["lnSpc"])
const SPACE_BEFORE: ReadonlySet<string> = new Set(["spcBef"])
const SPACE_AFTER: ReadonlySet<string> = new Set(["spcAft"])

// a:lnSpc, a:spcBef or a:spcAft: a positive fraction (a:spcPct) or negated points (a:spcPts); 0 for none.
function spacingOf(reader: DrawingReader, container: number): number {
	if (container < 0) return 0

	const points = reader.child(container, D.A, "spcPts")

	if (points >= 0) {
		const value = reader.number(points, "val", 0)

		return value > 0 ? -value / 100 : 0
	}

	const percent = reader.child(container, D.A, "spcPct")

	return percent < 0 ? 0 : Math.max(0, reader.fraction(percent, "val", 0))
}

// Reads one a:txBody (or any element holding a:bodyPr, a:lstStyle and a:p children: dsp:txBody, c:rich,
// c:txPr). `extraStyles` are outer list styles, outermost first (a chart's c:txPr under the element's own).
// `fieldText` gives the text of an a:fld in place of its cached one.
export function readTextBody(
	reader: DrawingReader,
	theme: DrawingTheme,
	body: number,
	defaults: TextDefaults = DEFAULT_TEXT,
	bodyDefaults: Partial<TextBodyProps> = {},
	extraStyles: readonly { readonly reader: DrawingReader; readonly lstStyle: number; readonly defRPr: number }[] = [],
	fieldText?: (field: number, cached: string) => string
): { readonly body: TextBodyProps; readonly paragraphs: TextParagraph[] } {
	const lstStyle = reader.child(body, D.A, "lstStyle")
	const paragraphs: TextParagraph[] = []
	const counters = new AutonumberCounters()

	for (const p of reader.children(body, D.A, "p")) {
		const pPr = reader.child(p, D.A, "pPr")
		const level = Math.max(0, Math.min(8, reader.number(pPr, "lvl", 0)))
		const levelNode = levelProps(reader, lstStyle, level)
		const base: RunProps = {
			size: defaults.size,
			bold: defaults.bold,
			italic: defaults.italic,
			underline: "none",
			strike: "noStrike",
			color: defaults.color,
			font: defaults.font,
			baseline: 0,
			caps: "none",
			spacing: 0
		}

		for (const style of extraStyles) {
			applyRunProps(style.reader, theme, style.defRPr, base)
			applyRunProps(style.reader, theme, style.reader.child(levelProps(style.reader, style.lstStyle, level), D.A, "defRPr"), base)
		}

		applyRunProps(reader, theme, reader.child(levelNode, D.A, "defRPr"), base)
		applyRunProps(reader, theme, reader.child(pPr, D.A, "defRPr"), base)

		const runs: TextRun[] = []
		const document = reader.document

		for (let child = document.firstChildElement(p); child >= 0; child = document.nextSiblingElement(child)) {
			if (reader.group(child) !== D.A) continue

			const local = document.localName(child)

			if (local !== "r" && local !== "br" && local !== "fld") continue

			const props = { ...base }

			applyRunProps(reader, theme, reader.child(child, D.A, "rPr"), props)

			const text = local === "br" ? "" : reader.text(reader.child(child, D.A, "t"))

			runs.push({
				...props,
				text: local === "fld" && fieldText !== undefined ? fieldText(child, text) : text,
				lineBreak: local === "br"
			})
		}

		const endProps = { ...base }

		applyRunProps(reader, theme, reader.child(p, D.A, "endParaRPr"), endProps)

		const marginRight = reader.emu(pPr, "marR", reader.emu(levelNode, "marR", 0)) / EMU_PER_PX
		const align = reader.attr(pPr, "algn") ?? reader.attr(levelNode, "algn")
		const containers = [pPr, levelNode]
		const lineSpacingNode = pickChild(reader, containers, LINE_SPACING)
		const bulletNode = pickChild(reader, containers, BULLET_TYPE)
		const bulletType = bulletNode < 0 ? "" : reader.document.localName(bulletNode)
		const fontNode = pickChild(reader, containers, BULLET_FONT)
		const colorNode = pickChild(reader, containers, BULLET_COLOR)
		const sizeNode = pickChild(reader, containers, BULLET_SIZE)
		// A line break counts as text, as presentation text counts it.
		const hasText = runs.some(run => run.lineBreak || run.text !== "")
		let bullet = ""

		// An automatic number counts only paragraphs with text; any other paragraph ends its level's run.
		if (bulletType === "buAutoNum") {
			if (hasText) {
				const scheme = reader.attr(bulletNode, "type") ?? "arabicPeriod"

				bullet = autonumberText(scheme, counters.next(level, scheme, reader.number(bulletNode, "startAt", 1)))
			}
		} else {
			counters.skip(level)

			// A paragraph without text shows no bullet.
			if (bulletType === "buChar" && hasText) bullet = (reader.attr(bulletNode, "char") ?? "").slice(0, 2)
		}

		const bulletColor =
			bullet === "" || colorNode < 0 || reader.document.localName(colorNode) !== "buClr"
				? undefined
				: readColorIn(reader, colorNode, theme)
		const sizeKind = sizeNode < 0 ? "" : reader.document.localName(sizeNode)
		const bulletSize =
			bullet === "" || sizeKind === "" || sizeKind === "buSzTx"
				? undefined
				: sizeKind === "buSzPct"
					? Math.max(0.25, Math.min(4, reader.fraction(sizeNode, "val", 1)))
					: -Math.max(0, Math.min(4000, reader.number(sizeNode, "val", 0) / 100))

		paragraphs.push({
			align: isTextAlign(align) ? align : "l",
			level,
			marginLeft: reader.emu(pPr, "marL", reader.emu(levelNode, "marL", 0)) / EMU_PER_PX,
			...(marginRight === 0 ? {} : { marginRight }),
			indent: reader.emu(pPr, "indent", reader.emu(levelNode, "indent", 0)) / EMU_PER_PX,
			lineSpacing: spacingOf(reader, lineSpacingNode),
			spaceBefore: spacingOf(reader, pickChild(reader, containers, SPACE_BEFORE)),
			spaceAfter: spacingOf(reader, pickChild(reader, containers, SPACE_AFTER)),
			rtl: reader.bool(pPr, "rtl", false),
			bullet,
			// A bullet typeface applies to a bullet character only; a number takes the text's font.
			bulletFont:
				bulletType !== "buChar" || fontNode < 0 || reader.document.localName(fontNode) !== "buFont"
					? ""
					: (resolveTypeface(theme, reader.attr(fontNode, "typeface")) ?? ""),
			...(bulletColor === undefined ? {} : { bulletColor }),
			...(bulletSize === undefined || bulletSize === 0 ? {} : { bulletSize }),
			runs,
			endSize: endProps.size
		})
	}

	return { body: readBodyProps(reader, reader.child(body, D.A, "bodyPr"), bodyDefaults), paragraphs }
}

// A single line of plain text with the given run properties (chart labels).
export function plainParagraph(text: string, props: TextDefaults, align: TextAlign = "ctr"): TextParagraph {
	const lines = text.split("\n")
	const runs: TextRun[] = []

	lines.forEach((line, index) => {
		if (index > 0) runs.push(plainRun("", props, true))

		runs.push(plainRun(line, props, false))
	})

	return {
		align,
		level: 0,
		marginLeft: 0,
		indent: 0,
		lineSpacing: 0,
		spaceBefore: 0,
		spaceAfter: 0,
		rtl: false,
		bullet: "",
		bulletFont: "",
		runs,
		endSize: props.size
	}
}

export function plainRun(text: string, props: TextDefaults, lineBreak: boolean): TextRun {
	return {
		text,
		size: props.size,
		bold: props.bold,
		italic: props.italic,
		underline: "none",
		strike: "noStrike",
		color: props.color,
		font: props.font,
		baseline: 0,
		caps: "none",
		spacing: 0,
		lineBreak
	}
}
