import { readSvgProlog } from "./svgProlog"

// Readies an untrusted SVG document for rasterising into a thumbnail. The security boundary is not
// here: the markup is only ever loaded as an <img>, where the SVG spec's secure mode runs no script,
// fires no event handler and fetches no external resource. This module only refuses what that mode
// does not cover (an entity-expansion bomb in the DOCTYPE, which the XML parser would expand before
// rendering starts) and stamps a thumbnail-sized width and height on the root, which every engine
// needs to draw the image crisply and Firefox needs to draw it at all.
//
// Only the prolog and the root start tag are read, and the rest only searched for entity references when
// the DOCTYPE declares any: the browser parses the document once, for the <img>, and a second DOM parse
// here would double the main-thread cost for nothing.

export type SvgThumbSource =
	| { type: "ok"; markup: string; width: number; height: number }
	| { type: "rejected"; reason: "unsupported" | "corrupt" }

const SVG_NS = "http://www.w3.org/2000/svg"

const WHITESPACE = /\s/

// Leads the markup, as it overrides an encoding the document declares: the browser would otherwise decode
// the markup by that one, and could read a DOCTYPE or an entity where the checks here saw none.
const BYTE_ORDER_MARK = "\uFEFF"

// End of a start tag: the first ">" outside a quoted attribute value.
function startTagEnd(text: string, from: number): number {
	let quote: string | null = null

	for (let index = from; index < text.length; index++) {
		const char = text.charAt(index)

		if (quote !== null) {
			if (char === quote) {
				quote = null
			}
		} else if (char === '"' || char === "'") {
			quote = char
		} else if (char === ">") {
			return index
		}
	}

	return -1
}

function attribute(attributes: string, name: string): string | undefined {
	const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attributes)

	return match === null ? undefined : (match[1] ?? match[2])
}

// A plain or px length; percentages and relative units say nothing about the drawing's own extent.
export function absoluteLength(value: string | undefined): number | undefined {
	if (value === undefined) {
		return undefined
	}

	const match = /^\s*(\d*\.?\d+(?:e[+-]?\d+)?)\s*(?:px)?\s*$/i.exec(value)
	const length = match?.[1] === undefined ? Number.NaN : Number(match[1])

	return Number.isFinite(length) && length > 0 ? length : undefined
}

export function viewBoxSize(value: string | undefined): { width: number; height: number } | undefined {
	const parts = value
		?.trim()
		.split(/[\s,]+/)
		.map(Number)

	if (parts?.length !== 4) {
		return undefined
	}

	const [, , width = Number.NaN, height = Number.NaN] = parts

	return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : undefined
}

// What the entities a document declares may add to it: as much as the largest source thumbnails accept.
const MAX_ENTITY_EXPANSION = 4 * 1024 * 1024

// Whether the references from `from` on could expand past the budget. Each counts as the longest entity, which
// none exceeds: one that nests is refused with the prolog. Character references and the predefined entities
// expand to a single character.
function expandsTooFar(text: string, from: number, maxEntityLength: number): boolean {
	if (maxEntityLength === 0) {
		return false
	}

	const reference = /&(?!#|(?:amp|lt|gt|quot|apos);)/g
	let expansion = 0

	reference.lastIndex = from

	while (expansion <= MAX_ENTITY_EXPANSION && reference.test(text)) {
		expansion += maxEntityLength
	}

	return expansion > MAX_ENTITY_EXPANSION
}

// `maxDim` is the long side of the result: a vector scales up losslessly, so a 16px icon renders at
// thumbnail size rather than as a speck.
export function prepareSvgThumb(text: string, maxDim: number): SvgThumbSource {
	const prolog = readSvgProlog(text)

	if (prolog === "unsafe") {
		return { type: "rejected", reason: "unsupported" }
	}

	if (prolog === "corrupt") {
		return { type: "rejected", reason: "corrupt" }
	}

	const { rootStart, maxEntityLength } = prolog

	if (expandsTooFar(text, rootStart, maxEntityLength)) {
		return { type: "rejected", reason: "unsupported" }
	}

	const afterName = text.charAt(rootStart + 4)

	if (!text.startsWith("<svg", rootStart) || !(afterName === ">" || afterName === "/" || WHITESPACE.test(afterName))) {
		return { type: "rejected", reason: "unsupported" }
	}

	const tagEnd = startTagEnd(text, rootStart + 4)

	if (tagEnd === -1) {
		return { type: "rejected", reason: "corrupt" }
	}

	const selfClosing = text.charAt(tagEnd - 1) === "/"
	const attributes = text.slice(rootStart + 4, selfClosing ? tagEnd - 1 : tagEnd)
	const viewBox = viewBoxSize(attribute(attributes, "viewBox"))
	const declaredWidth = absoluteLength(attribute(attributes, "width"))
	const declaredHeight = absoluteLength(attribute(attributes, "height"))
	// Without a viewBox, a changed width and height would only resize the viewport around a drawing
	// that stays at its own scale; one derived from the declared size scales the drawing with it.
	const derivedViewBox =
		viewBox === undefined && declaredWidth !== undefined && declaredHeight !== undefined
			? { width: declaredWidth, height: declaredHeight }
			: undefined
	const extent = viewBox ?? derivedViewBox
	const aspect = extent === undefined ? 1 : extent.width / extent.height
	const width = Math.max(1, Math.round(aspect >= 1 ? maxDim : maxDim * aspect))
	const height = Math.max(1, Math.round(aspect >= 1 ? maxDim / aspect : maxDim))

	// A derived viewBox replaces an unusable one: a second viewBox attribute would make the document malformed.
	const replaced =
		derivedViewBox === undefined
			? /(^|\s)(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*')/g
			: /(^|\s)(?:width|height|viewBox)\s*=\s*(?:"[^"]*"|'[^']*')/g
	let rootAttributes = attributes.replace(replaced, "$1").trimEnd()

	rootAttributes += ` width="${String(width)}" height="${String(height)}"`

	if (derivedViewBox !== undefined) {
		rootAttributes += ` viewBox="0 0 ${String(derivedViewBox.width)} ${String(derivedViewBox.height)}"`
	}

	// Loaded as image/svg+xml, a root outside the SVG namespace renders as bare XML, which is nothing.
	if (attribute(attributes, "xmlns") === undefined) {
		rootAttributes += ` xmlns="${SVG_NS}"`
	}

	const mark = text.startsWith(BYTE_ORDER_MARK) ? "" : BYTE_ORDER_MARK

	return {
		type: "ok",
		markup: `${mark}${text.slice(0, rootStart)}<svg${rootAttributes.startsWith(" ") ? "" : " "}${rootAttributes}${selfClosing ? "/" : ""}${text.slice(tagEnd)}`,
		width,
		height
	}
}
