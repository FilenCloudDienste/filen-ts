import { effectContents, isOuterEffect, type EffectsBox } from "../../../core/drawingml/canvasEffects"
import type { DrawingData } from "../../../core/drawingml/data"
import type { ShapeEffect } from "../../../core/drawingml/fill"
import { clamp, MAX_COORD } from "../../../core/drawingml/paintShared"

// DrawingML effects (ECMA-376 §20.1.8) as SVG filters, for every painter that draws them: an inner shadow, soft edge and
// blur on the content, outer shadows and a glow behind it, and a reflection as a mirrored, faded copy below it, all in
// the content's user space so they scale with it. Values arrive from another realm: anything not finite or out of
// range is skipped.

const SVG_NS = "http://www.w3.org/2000/svg"
// Largest radius, blur or offset drawn, in px of the drawing.
const MAX_EXTENT = 1024
// Glows and outer shadows drawn at most (each adds a few filter primitives); Office keeps one of each per shape.
const MAX_LAYERS = 8
// Entries read at most; a shape's list holds one of each kind.
const MAX_EFFECTS = 32

function length(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_EXTENT ? value : undefined
}

function round(value: number): string {
	return String(Math.round(value * 1000) / 1000)
}

// An Rgba (0xRRGGBBAA) as flood colour and opacity; undefined for an invalid or fully transparent one.
export function filterColor(color: unknown): FilterColor | undefined {
	if (typeof color !== "number" || !Number.isInteger(color)) return undefined

	const value = color >>> 0
	const alpha = value & 255

	if (alpha === 0) return undefined

	return {
		color: `rgb(${String(value >>> 24)},${String((value >>> 16) & 255)},${String((value >>> 8) & 255)})`,
		opacity: round(alpha / 255)
	}
}

// An SVG element `tag` with `attributes`, appended to `parent`.
export function svgChild(parent: Element, tag: string, attributes: Readonly<Record<string, string>>): SVGElement {
	const created = parent.ownerDocument.createElementNS(SVG_NS, tag) as SVGElement

	for (const [name, value] of Object.entries(attributes)) created.setAttribute(name, value)

	parent.appendChild(created)

	return created
}

export interface FilterColor {
	readonly color: string
	readonly opacity: string
}

// `result` filled with `color` where `alpha` (a filter result) is.
function colored(filter: Element, alpha: string, color: FilterColor, result: string): void {
	svgChild(filter, "feFlood", { "flood-color": color.color, "flood-opacity": color.opacity, result: `${result}c` })
	svgChild(filter, "feComposite", { in: `${result}c`, in2: alpha, operator: "in", result })
}

// Blur conventions, as CSS filter functions draw them: blur(r) is a Gaussian of deviation r, drop-shadow(... r) of
// deviation r / 2.

// An inner shadow (§20.1.8.40) over `input` in `filter`: the source alpha offset and blurred, inverted (blurring
// first keeps the region edge out of it), coloured and kept inside the source alpha, merged over `input`. Returns
// the result's name ("inner").
export function innerShadowFilter(
	filter: Element,
	input: string,
	shadow: { readonly color: FilterColor; readonly dx: number; readonly dy: number; readonly blur: number }
): string {
	svgChild(filter, "feOffset", { in: "SourceAlpha", dx: round(shadow.dx), dy: round(shadow.dy), result: "io" })
	svgChild(filter, "feGaussianBlur", { in: "io", stdDeviation: round(Math.max(0, shadow.blur) / 2), result: "ib" })
	svgChild(svgChild(filter, "feComponentTransfer", { in: "ib", result: "ii" }), "feFuncA", { type: "table", tableValues: "1 0" })
	colored(filter, "ii", shadow.color, "is")
	svgChild(filter, "feComposite", { in: "is", in2: "SourceAlpha", operator: "in", result: "it" })

	const merge = svgChild(filter, "feMerge", { result: "inner" })

	svgChild(merge, "feMergeNode", { in: input })
	svgChild(merge, "feMergeNode", { in: "it" })

	return "inner"
}

// A soft edge (§20.1.8.53) on `input` in `filter`: the source alpha eroded by half the radius and blurred, so the
// edge fades out over the radius. Returns the result's name ("soft").
export function softEdgeFilter(filter: Element, input: string, radius: number): string {
	svgChild(filter, "feMorphology", { in: "SourceAlpha", operator: "erode", radius: round(radius / 2), result: "se" })
	svgChild(filter, "feGaussianBlur", { in: "se", stdDeviation: round(radius / 4), result: "sb" })
	svgChild(filter, "feComposite", { in: input, in2: "sb", operator: "in", result: "soft" })

	return "soft"
}

function clampedBox(box: EffectsBox): EffectsBox {
	return {
		x: clamp(box.x, -MAX_COORD, MAX_COORD, 0),
		y: clamp(box.y, -MAX_COORD, MAX_COORD, 0),
		width: clamp(box.width, 0, MAX_COORD, 0),
		height: clamp(box.height, 0, MAX_COORD, 0)
	}
}

// `box` and `other` in one, within the coordinates drawn.
function covering(box: EffectsBox, other: EffectsBox): EffectsBox {
	const x = Math.max(-MAX_COORD, Math.min(box.x, other.x))
	const y = Math.max(-MAX_COORD, Math.min(box.y, other.y))

	return {
		x,
		y,
		width: Math.min(MAX_COORD, Math.max(box.x + box.width, other.x + other.width)) - x,
		height: Math.min(MAX_COORD, Math.max(box.y + box.height, other.y + other.height)) - y
	}
}

// Draws `effects` on the drawing `svg` (paintDrawing's root, `width` x `height` in its user space): everything painted
// moves into one group they apply to. `idPrefix` keeps the ids unique in the page. No-op for no drawable effect. `data`,
// what `svg` was painted from, places the effects of a turned element and of what is painted past the frame.
export function paintDrawingEffects(
	svg: SVGSVGElement,
	effects: readonly ShapeEffect[] | undefined,
	drawingWidth: number,
	drawingHeight: number,
	idPrefix: string,
	data?: DrawingData
): void {
	// As paintDrawing clamps the drawing's frame.
	const width = clamp(drawingWidth, 0, MAX_COORD, 0)
	const height = clamp(drawingHeight, 0, MAX_COORD, 0)

	if (width <= 0 || height <= 0 || !Array.isArray(effects) || effects.length === 0) return

	const document = svg.ownerDocument
	const content = document.createElementNS(SVG_NS, "g")
	const found = svg.querySelector(":scope > defs")
	const defs = found ?? document.createElementNS(SVG_NS, "defs")
	const frame = { x: 0, y: 0, width, height }
	const box = data?.elementBounds === undefined ? frame : clampedBox(data.elementBounds)
	const painted = data === undefined ? frame : effectContents(data).drawing
	const drawn = drawEffects(content, effects, box, covering(box, painted), idPrefix, defs)

	if (drawn === undefined) return

	for (const child of [...svg.childNodes]) if (child !== found) content.appendChild(child)

	if (found === null) svg.appendChild(defs)

	svg.appendChild(content)

	if (drawn.mirror !== undefined) svg.appendChild(drawn.mirror)
}

// Draws `effects` on `content`, an element already in its parent, its frame `box` in its user space (a reflection mirrors
// below it) and what it paints `painted`; filters, masks and gradients go into `defs`. `idPrefix` keeps the ids unique in
// the page. No-op for no drawable effect. With `outerOnly`, only the outer effects (shadows, glows, reflection) show:
// `content` itself, never.
export function paintElementEffects(
	content: SVGElement,
	effects: readonly ShapeEffect[] | undefined,
	box: EffectsBox,
	idPrefix: string,
	defs: Element,
	outerOnly = false,
	painted: EffectsBox = box
): void {
	const frame = clampedBox(box)

	if (frame.width <= 0 && frame.height <= 0) return

	const extent = covering(frame, clampedBox(painted))

	if (outerOnly) {
		// The content goes into a holder that shows only what the filter casts from it (nothing without one); the
		// reflection mirrors the content itself.
		const holder = content.ownerDocument.createElementNS(SVG_NS, "g")

		content.parentNode?.replaceChild(holder, content)
		holder.appendChild(content)

		const drawn = drawEffects(content, effects, frame, extent, idPrefix, defs, holder)

		if (!holder.hasAttribute("filter")) holder.setAttribute("opacity", "0")
		if (drawn?.mirror !== undefined) holder.parentNode?.insertBefore(drawn.mirror, holder.nextSibling)

		return
	}

	const drawn = drawEffects(content, effects, frame, extent, idPrefix, defs)

	if (drawn?.mirror !== undefined) content.parentNode?.insertBefore(drawn.mirror, content.nextSibling)
}

// The filter and reflection of `effects` on `content` (given the id `${idPrefix}fx-content`), its frame `box` and what it
// paints `painted`; `mirror` is the reflection's group, for the caller to place right after the content. Undefined when
// nothing is drawable. With `castOn`, only the shadows and glows are filtered, onto it (the content's holder), without the
// content.
function drawEffects(
	content: SVGElement,
	effects: readonly ShapeEffect[] | undefined,
	box: EffectsBox,
	painted: EffectsBox,
	idPrefix: string,
	defs: Element,
	castOn?: SVGElement
): { readonly mirror: SVGElement | undefined } | undefined {
	if (!Array.isArray(effects) || effects.length === 0) return undefined

	const document = content.ownerDocument
	const filter = document.createElementNS(SVG_NS, "filter")
	// Results drawn under the content: outer shadows, then glows above them.
	const shadows: string[] = []
	const glows: string[] = []
	let current = "SourceGraphic"
	let margin = 16
	let steps = 0
	let layers = 0
	let inner = false
	let soft = false
	let blurred = false
	let reflection: Extract<ShapeEffect, { kind: "reflection" }> | undefined

	for (const [k, effect] of effects.entries()) {
		if (k >= MAX_EFFECTS) break

		if (typeof effect !== "object" || effect === null || (castOn !== undefined && !isOuterEffect(effect))) continue

		switch (effect.kind) {
			case "innerShadow": {
				const color = filterColor(effect.color)
				const dx = length(effect.dx)
				const dy = length(effect.dy)
				const blur = length(effect.blur)

				if (inner || color === undefined || dx === undefined || dy === undefined || blur === undefined || blur < 0) break

				inner = true
				current = innerShadowFilter(filter, current, { color, dx, dy, blur })
				steps++
				break
			}
			case "softEdge": {
				const radius = length(effect.radius)

				if (soft || radius === undefined || radius <= 0) break

				soft = true
				current = softEdgeFilter(filter, current, radius)
				steps++
				break
			}
			case "blur": {
				const radius = length(effect.radius)

				if (blurred || radius === undefined || radius <= 0) break

				blurred = true
				// As CSS blur(radius).
				svgChild(filter, "feGaussianBlur", { in: current, stdDeviation: round(radius), result: "blurred" })
				current = "blurred"
				margin = Math.max(margin, radius * 3)
				steps++
				break
			}
			case "glow": {
				const color = filterColor(effect.color)
				const radius = length(effect.radius)

				if (layers >= MAX_LAYERS || color === undefined || radius === undefined || radius <= 0) break

				layers++

				// As CSS drop-shadow(0 0 radius): the content's alpha blurred by half the radius, coloured.
				svgChild(filter, "feGaussianBlur", { in: "SourceAlpha", stdDeviation: round(radius / 2), result: `g${k}b` })
				colored(filter, `g${k}b`, color, `g${k}`)
				glows.push(`g${k}`)
				margin = Math.max(margin, radius * 2)
				steps++
				break
			}
			case "outerShadow": {
				const color = filterColor(effect.color)
				const dx = length(effect.dx)
				const dy = length(effect.dy)
				const blur = length(effect.blur)

				if (layers >= MAX_LAYERS || color === undefined || dx === undefined || dy === undefined || blur === undefined || blur < 0)
					break

				layers++
				svgChild(filter, "feOffset", { in: "SourceAlpha", dx: round(dx), dy: round(dy), result: `o${k}o` })
				svgChild(filter, "feGaussianBlur", { in: `o${k}o`, stdDeviation: round(blur / 2), result: `o${k}b` })
				colored(filter, `o${k}b`, color, `o${k}`)
				shadows.push(`o${k}`)
				margin = Math.max(margin, Math.abs(dx) + Math.abs(dy) + blur * 3)
				steps++
				break
			}
			case "reflection":
				reflection ??= effect
				break
			default:
				break
		}
	}

	if (steps === 0 && reflection === undefined) return undefined

	content.setAttribute("id", `${idPrefix}fx-content`)

	// What the content and its effects cover.
	const region = {
		x: painted.x - margin,
		y: painted.y - margin,
		width: painted.width + margin * 2,
		height: painted.height + margin * 2
	}

	if (steps > 0) {
		if (shadows.length > 0 || glows.length > 0) {
			const merge = svgChild(filter, "feMerge", { result: "all" })

			for (const result of [...shadows, ...glows]) svgChild(merge, "feMergeNode", { in: result })

			if (castOn === undefined) svgChild(merge, "feMergeNode", { in: current })
		}

		// A user-space region: a bounding-box region is empty for straight lines and would hide them.
		filter.setAttribute("id", `${idPrefix}fx`)
		filter.setAttribute("filterUnits", "userSpaceOnUse")
		filter.setAttribute("color-interpolation-filters", "sRGB")
		filter.setAttribute("x", round(region.x))
		filter.setAttribute("y", round(region.y))
		filter.setAttribute("width", round(region.width))
		filter.setAttribute("height", round(region.height))
		defs.appendChild(filter)
		;(castOn ?? content).setAttribute("filter", `url(#${idPrefix}fx)`)
	}

	return { mirror: reflection === undefined ? undefined : reflect(content, reflection, box, region, idPrefix, defs) }
}

// A copy of `content` mirrored below its frame, `distance` under its bottom, faded from startAlpha at its top to
// endAlpha at endPos of its height (§20.1.8.50), blurred by its blur; undefined when it shows nothing. `region` is what
// the content and its other effects cover.
function reflect(
	content: SVGElement,
	effect: Extract<ShapeEffect, { kind: "reflection" }>,
	box: EffectsBox,
	region: EffectsBox,
	idPrefix: string,
	defs: Element
): SVGElement | undefined {
	const distance = length(effect.distance) ?? 0
	const blur = length(effect.blur) ?? 0
	const start = Math.max(0, Math.min(1, Number.isFinite(effect.startAlpha) ? effect.startAlpha : 0))
	const end = Math.max(0, Math.min(1, Number.isFinite(effect.endAlpha) ? effect.endAlpha : 0))
	const reach = Math.max(0, Math.min(1, Number.isFinite(effect.endPos) ? effect.endPos : 0))

	if (reach === 0 || (start === 0 && end === 0)) return undefined

	const { width, height } = box
	const bottom = box.y + height
	const top = bottom + distance
	// Wide enough for anything the content paints past its sides (shadows, glows, text overflow).
	const from = Math.min(box.x - width, region.x - blur * 3)
	const to = Math.max(box.x + width * 2, region.x + region.width + blur * 3)
	const left = round(from)
	const across = round(to - from)
	const gradient = svgChild(defs, "linearGradient", {
		id: `${idPrefix}rx-fade`,
		gradientUnits: "userSpaceOnUse",
		x1: "0",
		y1: round(top),
		x2: "0",
		y2: round(top + height * reach)
	})

	svgChild(gradient, "stop", { offset: "0", "stop-color": "#fff", "stop-opacity": round(start) })
	svgChild(gradient, "stop", { offset: "1", "stop-color": "#fff", "stop-opacity": round(end) })

	const mask = svgChild(defs, "mask", {
		id: `${idPrefix}rx-mask`,
		maskUnits: "userSpaceOnUse",
		x: left,
		y: round(top - blur * 2),
		width: across,
		height: round(height * reach + blur * 4)
	})

	svgChild(mask, "rect", {
		x: left,
		y: round(top - blur * 2),
		width: across,
		height: round(height * reach + blur * 4),
		fill: `url(#${idPrefix}rx-fade)`
	})

	const group = content.ownerDocument.createElementNS(SVG_NS, "g")

	group.setAttribute("mask", `url(#${idPrefix}rx-mask)`)
	group.setAttribute("aria-hidden", "true")

	if (blur > 0) {
		const filter = svgChild(defs, "filter", {
			id: `${idPrefix}rx-blur`,
			filterUnits: "userSpaceOnUse",
			x: left,
			// In the copy's own space, which its transform mirrors with it.
			y: round(region.y - blur * 3),
			width: across,
			height: round(region.height + blur * 6)
		})

		svgChild(filter, "feGaussianBlur", { stdDeviation: round(blur / 2) })
	}

	const use = svgChild(group, "use", {
		href: `#${idPrefix}fx-content`,
		// Mirrored about the line `distance / 2` below the bottom: the copy's top sits `distance` under the frame.
		transform: `translate(0 ${round(2 * bottom + distance)}) scale(1 -1)`
	})

	if (blur > 0) use.setAttribute("filter", `url(#${idPrefix}rx-blur)`)

	return group
}
