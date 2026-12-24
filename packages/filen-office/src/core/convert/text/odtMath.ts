import { mathInk, mathLayout } from "../../docx/layout/math"
import { MathFrame, isTokenTag, type MathAttributes, type MathElement } from "../../math/index"
import { escapeAttribute, escapeText } from "../../xml/index"

// Office Math as an ODF formula object (ODF 1.3 Part 3 §16: a MathML 2.0 document of its own, "Object N/content.xml",
// shown by a draw:frame's draw:object): the MathML tree the editor lays out (core/math/omml.ts) written as MathML 2,
// and the box it takes, estimated by the editor's equation layout with average glyph widths (an ODF consumer
// formats the formula itself and sizes the frame to it).

export const FORMULA_MEDIA_TYPE = "application/vnd.oasis.opendocument.formula"

const MATHML = "http://www.w3.org/1998/Math/MathML"
const EMU_PER_POINT = 12_700
// An average glyph advance of a math font, in em.
const AVERAGE_ADVANCE = 0.55
// Word's body text size, for an equation whose runs state none.
const DEFAULT_SIZE = 11

// menclose notations (MathML 2 §3.3.9) by m:borderBox flag.
const NOTATIONS: readonly (readonly [number, string])[] = [
	[MathFrame.TOP, "top"],
	[MathFrame.BOTTOM, "bottom"],
	[MathFrame.LEFT, "left"],
	[MathFrame.RIGHT, "right"],
	[MathFrame.STRIKE_HORIZONTAL, "horizontalstrike"],
	[MathFrame.STRIKE_VERTICAL, "verticalstrike"],
	[MathFrame.STRIKE_UP, "updiagonalstrike"],
	[MathFrame.STRIKE_DOWN, "downdiagonalstrike"]
]

function em(value: number): string {
	return `${String(Math.round(value * 1000) / 1000)}em`
}

function attributesOf(attributes: MathAttributes | undefined): string {
	if (attributes === undefined) return ""

	let out = ""

	for (const [key, value] of Object.entries(attributes) as [keyof MathAttributes, MathAttributes[keyof MathAttributes]][]) {
		if (value === undefined) continue

		switch (key) {
			// Not MathML: the frame is written as menclose around the element, a display equation's alignment as its
			// paragraph's; revision marks have no form.
			case "frame":
			case "align":
			case "revision":
				break
			case "color":
				out += ` mathcolor="#${String(value)}"`
				break
			case "scriptlevel":
				out += ` scriptlevel="${typeof value === "number" && value > 0 ? "+" : ""}${String(value)}"`
				break
			case "linethickness":
				out += ` linethickness="${String(value)}"`
				break
			case "lspace":
			case "rspace":
			case "minsize":
			case "maxsize":
			case "width":
			case "height":
			case "depth":
				out += ` ${key}="${em(value as number)}"`
				break
			default:
				out += ` ${key}="${escapeAttribute(String(value))}"`
		}
	}

	return out
}

function elementMarkup(node: MathElement): string {
	const attributes = attributesOf(node.attributes)
	let inner = ""

	if (isTokenTag(node.tag)) inner = escapeText(typeof node.children[0] === "string" ? node.children[0] : "")
	else for (const child of node.children) if (typeof child !== "string") inner += elementMarkup(child)

	const markup =
		inner === "" && !isTokenTag(node.tag) ? `<${node.tag}${attributes}/>` : `<${node.tag}${attributes}>${inner}</${node.tag}>`
	const frame = node.attributes?.frame ?? 0

	if (frame === 0) return markup

	const notation = NOTATIONS.filter(([bit]) => (frame & bit) !== 0)
		.map(([, name]) => name)
		.join(" ")

	return `<menclose notation="${notation}">${markup}</menclose>`
}

// The equation as a MathML 2 math element; `size` (points) when its runs state one.
export function mathMarkup(tree: MathElement, size: number | undefined): string {
	const display = tree.attributes?.display === "block" ? ' display="block"' : ""
	let inner = ""

	for (const child of tree.children) if (typeof child !== "string") inner += elementMarkup(child)

	if (size !== undefined) inner = `<mstyle mathsize="${String(size)}pt">${inner}</mstyle>`

	return `<math xmlns="${MATHML}"${display}><semantics><mrow>${inner}</mrow></semantics></math>`
}

// Where an object's replacement image is (the directory LibreOffice keeps them in).
export function replacementPath(object: string): string {
	return `ObjectReplacements/${object}`
}

// The formula object's content.xml.
export function formulaContent(mathml: string): string {
	return `<?xml version="1.0" encoding="UTF-8"?>${mathml}`
}

export interface FormulaDrawing {
	// The box the equation takes, in EMU.
	readonly cx: number
	readonly cy: number
	// The equation drawn in that box: the object's replacement image (ODF 1.3 Part 3 §10.4.6.3), shown by readers
	// that do not format formulas.
	readonly svg: string
}

function number(value: number): string {
	return String(Math.round(value * 100) / 100)
}

// The box the equation takes at `size` points (Word's body size when undefined), and its drawing as SVG in points.
export function formulaDrawing(tree: MathElement, size: number | undefined): FormulaDrawing {
	const points = size ?? DEFAULT_SIZE
	const layout = mathLayout(tree, points, tree.attributes?.display === "block", (text, at) => [...text].length * at * AVERAGE_ADVANCE)
	// The frame covers all that is drawn: a reader shows no more of the replacement than its box.
	const box = mathInk(layout)
	const width = Number.isFinite(box.width) && box.width > 0 ? box.width : points
	const measured = Number.isFinite(box.ascent + box.descent)
	const natural = measured ? box.ascent + box.descent : points * 1.5
	const height = Math.max(natural, points)
	// The baseline: the box's ascent down from its top, the drawing centred in a box taller than it.
	const baseline = (measured ? box.ascent : points) + (height - natural) / 2
	let items = ""

	for (const item of layout.items) {
		const fill = item.color === undefined ? "" : ` fill="#${item.color}"`

		if (item.kind === "text") {
			const style = item.italic ? ' font-style="italic"' : ""
			const fit = item.width > 0 ? ` textLength="${number(item.width)}" lengthAdjust="spacingAndGlyphs"` : ""
			const scaled = (item.scaleX ?? 1) !== 1 || (item.scaleY ?? 1) !== 1
			const at = scaled
				? ` transform="translate(${number(item.x)} ${number(baseline + item.y)}) scale(${number(item.scaleX ?? 1)} ${number(item.scaleY ?? 1)})"`
				: ` x="${number(item.x)}" y="${number(baseline + item.y)}"`

			items += `<text${at} font-size="${number(item.size)}"${style}${fit}${fill}>${escapeText(item.text)}</text>`
		} else if (item.kind === "rule") {
			items += `<rect x="${number(item.x)}" y="${number(baseline + item.y)}" width="${number(item.width)}" height="${number(item.height)}"${fill}/>`
		} else {
			let path = ""

			for (let k = 0; k + 1 < item.points.length; k += 2)
				path += `${k === 0 ? "" : " "}${number(item.points[k] ?? 0)},${number(baseline + (item.points[k + 1] ?? 0))}`

			items += `<polyline points="${path}" fill="none" stroke="#${item.color ?? "000"}" stroke-width="${number(item.width)}"/>`
		}
	}

	return {
		cx: Math.max(1, Math.round(width * EMU_PER_POINT)),
		cy: Math.max(1, Math.round(height * EMU_PER_POINT)),
		svg:
			`<svg xmlns="http://www.w3.org/2000/svg" width="${number(width)}pt" height="${number(height)}pt" viewBox="0 0 ${number(width)} ${number(height)}">` +
			`<g font-family="Cambria Math, STIX Two Math, Latin Modern Math, serif" fill="#000">${items}</g></svg>`
	}
}

// Invisible operators (function application, invisible times, separator, plus): nothing to read in text.
const INVISIBLE = /[\u2061-\u2064]/gu

// The equation's text, as the tree shows it (a deleted tracked change is not in it).
export function formulaText(tree: MathElement): string {
	let out = ""
	const visit = (node: MathElement): void => {
		for (const child of node.children) {
			if (typeof child === "string") out += child
			else visit(child)
		}
	}

	visit(tree)

	return out.replace(INVISIBLE, "")
}
