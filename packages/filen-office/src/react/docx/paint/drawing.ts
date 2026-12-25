import {
	ITEM_FILL_MODIFIER_MASK,
	ITEM_FLOATS,
	ITEM_INTS,
	ItemFlag,
	ItemFloat,
	ItemInt,
	ItemKind,
	PATH_COMMAND_COORDS,
	PathCommand,
	averageShade,
	shadeBounds,
	type DrawingClip,
	type DrawingImage,
	type DrawingText,
	type GradientStops,
	type ImageTile,
	type Paint,
	type Shadow,
	type TextRun
} from "../../../core/drawingml/index"
import { patternMask } from "../../../core/drawingml/canvas"
import { effectContents } from "../../../core/drawingml/canvasEffects"
import { compoundBands, compoundMask, openLineSide, type MaskStroke } from "../../../core/drawingml/compoundLine"
import { multiply, pathGradientCircle, type Stroke } from "../../../core/drawingml/displayList"
import { lumTransfer } from "../../../core/drawingml/lum"
import {
	averageColor,
	blockTop,
	clamp,
	finite,
	fontFamilyOf,
	FONT_FAMILY,
	index,
	insetOf,
	invert,
	matrixOf,
	MAX_COORD,
	mixRgba,
	mod,
	modify,
	presetDashes,
	PX_PER_PT,
	rgbaOf,
	runPx,
	stopCount,
	type RunBudget,
	warpedBody
} from "../../../core/drawingml/paintShared"
import { layoutBlock } from "../../../core/drawingml/textBlock"
import type { DrawingData } from "../../../dom/docx/protocol"
import { paintElementEffects } from "./effects"

// Paints a drawing's display list as one SVG element. The data crossed a thread boundary, so every number is
// checked before it is formatted into an attribute and every enum is mapped through a switch onto this
// module's own strings; the only document text that reaches the DOM is run text, through textContent.

export interface DrawingPaintContext {
	readonly document: Document
	// A safe id token, unique per painted drawing on the page.
	readonly idPrefix: string
	// A blob: URL of the image's loaded media, or undefined when it cannot be shown.
	imageUrl(image: DrawingImage): string | undefined
	// Gives `image` the raster of a shaded paint for the resolution it is drawn at (`localScale`: drawing
	// units per local unit of the paint), now and when the zoom changes; the paint draws its mean colour
	// without it.
	shade?(image: SVGImageElement, paint: Extract<Paint, { kind: "shaded" }>, localScale: number): void
	// The advance width (px) of `text` in a CSS font shorthand, for text the renderer wraps (NaN: estimated);
	// a canvas of `document` without it.
	measureText?(text: string, font: string): number
	// Only the outer effects (shadows, glows, reflections) of the drawing's outermost nested elements are drawn, never
	// its items: a slide layer cast across a cut (SlideLayer.effectsOnly).
	readonly elementEffectsOnly?: boolean
	// A CSS colour drawn instead of opaque black in rich text (a drawing without a fill over a themed page); the file's
	// black without it.
	readonly ink?: string
}

// One measuring context per document, made when first asked for (null: the document has none); a document gone takes
// its context with it.
const measureContexts = new WeakMap<Document, CanvasRenderingContext2D | null>()

function measureContext(document: Document): CanvasRenderingContext2D | null {
	let context = measureContexts.get(document)

	if (context === undefined) {
		try {
			context = document.createElement("canvas").getContext("2d")
		} catch {
			context = null
		}

		measureContexts.set(document, context)
	}

	return context
}

// Advance widths through a canvas of the document; NaN without one (the painter then estimates). Every painter of a
// document shares one context: the font is set on each call.
export function textMeasurer(document: Document): (text: string, font: string) => number {
	let context: CanvasRenderingContext2D | null | undefined

	return (text, font) => {
		if (context === undefined) context = measureContext(document)
		if (context === null) return Number.NaN

		context.font = font

		return context.measureText(text).width
	}
}

const SVG_NS = "http://www.w3.org/2000/svg"
const XML_NS = "http://www.w3.org/XML/1998/namespace"
const MAX_ITEMS = 200_000
const MAX_DASHES = 32
const MAX_RUNS = 50_000
const MAX_CLIPS = 100_000
const MAX_CLIP_CHAIN = 1024
const MAX_CLIP_SHAPES = 4096
// Clip groups made over one drawing (items and mask contents).
const MAX_CLIP_ELEMENTS = 200_000
const EMPTY_CHAIN: readonly number[] = []
// Nesting of element effects followed, and groups drawn with them over one drawing.
const MAX_EFFECT_CHAIN = 1024
const MAX_EFFECT_GROUPS = 4096
// Characters of positioned text, and of the coordinate list positioning it.
const MAX_GLYPHS = 20_000

type PaintSlot = "fill" | "stroke"

// Finite, clamped, three decimals: short attribute strings that can never read NaN or Infinity.
function fmt(value: number): string {
	const v = Number.isFinite(value) ? (value > MAX_COORD ? MAX_COORD : value < -MAX_COORD ? -MAX_COORD : value) : 0
	const rounded = Math.round(v * 1000) / 1000

	return rounded === 0 ? "0" : String(rounded)
}

// As fmt, for what multiplies a coordinate (a matrix's scales and skews, a crop of the unit image): single precision's
// seven significant digits, the noise of a turn as 0.
function fmtFactor(value: number): string {
	const v = clamp(value, -MAX_COORD, MAX_COORD, 0)

	return Math.abs(v) < 1e-9 ? "0" : String(Number(v.toPrecision(7)))
}

function hex(color: number): string {
	return `#${((color >>> 8) & 0xffffff).toString(16).padStart(6, "0")}`
}

function alphaOf(color: number): number {
	return (color & 255) / 255
}

function dashArray(dashes: ArrayLike<number>, width: number): string {
	const count = Math.min(dashes.length, MAX_DASHES)
	let out = ""
	let total = 0

	for (let k = 0; k < count; k++) {
		const length = clamp(dashes[k] ?? 0, 0, 1000, 0) * width

		total += length
		out += k === 0 ? fmt(length) : ` ${fmt(length)}`
	}

	return total > 0 ? out : ""
}

// Whether every subpath of path data is closed.
function closedPath(d: string): boolean {
	if (!d.endsWith("Z")) return false

	for (let k = d.indexOf("M", 1); k > 0; k = d.indexOf("M", k + 1)) if (d[k - 1] !== "Z") return false

	return true
}

// Whether a stroke draws other than one pen centred on the path: compound lines, or an inset pen on a closed path.
function layered(stroke: Stroke, d: string): boolean {
	return compoundBands(stroke.compound).length > 1 || (stroke.inset === true && closedPath(d))
}

// The foreground of a preset as path data in an 8x8 tile, built once per preset.
const patternPaths = new Map<string, string>()

function patternPath(preset: string): string | undefined {
	const cached = patternPaths.get(preset)

	if (cached !== undefined) return cached

	const mask = patternMask(preset)

	if (mask === undefined) return undefined

	let d = ""

	for (let y = 0; y < 8; y++) {
		let x = 0

		while (x < 8) {
			if (mask[y * 8 + x] !== 1) {
				x++
				continue
			}

			const start = x

			while (x < 8 && mask[y * 8 + x] === 1) x++

			d += `M${start} ${y}h${x - start}v1h${start - x}z`
		}
	}

	patternPaths.set(preset, d)

	return d
}

class Painter {
	readonly root: SVGSVGElement
	private defsElement: SVGDefsElement | undefined = undefined
	private counter = 0
	private readonly paintIds = new Map<string, string>()
	private readonly shadowIds = new Map<string, string>()
	private readonly filterIds = new Map<number, string>()
	private readonly urls = new Map<number, string | undefined>()
	private readonly clipIds = new Map<number, string | undefined>()
	private readonly chains = new Map<number, readonly number[] | undefined>()
	private readonly effectChains = new Map<number, readonly number[]>()
	private clipElementsLeft = MAX_CLIP_ELEMENTS
	private readonly runs: RunBudget = { left: MAX_RUNS }
	// The opacity of the last paint value resolved.
	private opacity = 1
	private readonly data: DrawingData
	private readonly context: DrawingPaintContext
	private readonly measureText: (text: string, font: string) => number

	constructor(data: DrawingData, context: DrawingPaintContext) {
		this.data = data
		this.context = context
		this.measureText = context.measureText ?? textMeasurer(context.document)
		this.root = this.el("svg")
	}

	private el<K extends keyof SVGElementTagNameMap>(tag: K): SVGElementTagNameMap[K] {
		return this.context.document.createElementNS(SVG_NS, tag)
	}

	private id(kind: string): string {
		return `${this.context.idPrefix}-${kind}${this.counter++}`
	}

	private defs(): SVGDefsElement {
		if (this.defsElement === undefined) {
			this.defsElement = this.el("defs")
			this.root.insertBefore(this.defsElement, this.root.firstChild)
		}

		return this.defsElement
	}

	paint(): void {
		const data = this.data
		const root = this.root
		const width = clamp(data.width, 0, MAX_COORD, 0)
		const height = clamp(data.height, 0, MAX_COORD, 0)

		// A flat drawing (a straight line) gets no viewBox, so nothing scales, and a side of 1px: an svg without area is not
		// drawn.
		if (width > 0 && height > 0) root.setAttribute("viewBox", `0 0 ${fmt(width)} ${fmt(height)}`)
		else if (width > 0) root.style.setProperty("min-height", "1px")
		else if (height > 0) root.style.setProperty("min-width", "1px")

		root.setAttribute("preserveAspectRatio", "none")
		root.setAttribute("overflow", "visible")
		root.setAttribute("width", "100%")
		root.setAttribute("height", "100%")
		root.setAttribute("aria-hidden", "true")
		// Blended items (metafile raster operations) composite with the picture drawn so far, never the page.
		root.style.setProperty("isolation", "isolate")

		// The surface the drawing starts on (white under a metafile's raster operations).
		const background = typeof data.background === "number" ? rgbaOf(data.background) : undefined

		const effectsOnly = this.context.elementEffectsOnly === true

		if (!effectsOnly && background !== undefined && width > 0 && height > 0) {
			const surface = this.el("rect")

			surface.setAttribute("width", fmt(width))
			surface.setAttribute("height", fmt(height))
			setColor(surface, "fill", background)
			root.appendChild(surface)
		}

		const floats = data.itemFloats
		const ints = data.itemInts
		const count = Math.min(
			index(data.itemCount) < 0 ? 0 : data.itemCount,
			MAX_ITEMS,
			Math.floor(floats.length / ITEM_FLOATS),
			Math.floor(ints.length / ITEM_INTS)
		)

		const itemClips = data.itemClips instanceof Int32Array ? data.itemClips : null
		const itemEffects = data.itemEffects instanceof Int32Array ? data.itemEffects : null
		// The open clip groups, outermost first: consecutive items share the groups of their common clips.
		const open: { clip: number; group: Element }[] = []
		// The open groups of nested elements' effects, outermost first (each element's items are consecutive), and every
		// such group made; clip groups open inside the innermost.
		const effectGroups: { entry: number; group: SVGGElement }[] = []
		const effected: { entry: number; group: SVGGElement; outermost: boolean }[] = []

		for (let item = 0; item < count; item++) {
			const i = item * ITEM_INTS
			const flags = ints[i + ItemInt.FLAGS] ?? 0

			if ((flags & ItemFlag.HIDDEN) !== 0) continue

			const f = item * ITEM_FLOATS
			let element: SVGElement | undefined

			switch (ints[i + ItemInt.KIND]) {
				case ItemKind.PATH:
					element = this.pathItem(i, f, flags)
					break
				case ItemKind.IMAGE:
					element = this.imageItem(i, f)
					break
				case ItemKind.TEXT:
					element = this.textItem(i, f)
					break
				default:
					break
			}

			if (element === undefined) continue

			const chain = this.clipChain(itemClips === null ? -1 : index(itemClips[item]))

			// A malformed clip hides the item rather than showing what it would have clipped away.
			if (chain === undefined) continue

			const effectChain = itemEffects === null ? EMPTY_CHAIN : this.effectChain(index(itemEffects[item]))

			// Effects alone: an item no element holds draws nothing.
			if (effectsOnly && effectChain.length === 0) continue

			let sharedEffects = 0

			while (
				sharedEffects < effectGroups.length &&
				sharedEffects < effectChain.length &&
				effectGroups[sharedEffects]?.entry === effectChain[sharedEffects]
			)
				sharedEffects++

			if (sharedEffects !== effectGroups.length || sharedEffects !== effectChain.length) {
				effectGroups.length = sharedEffects

				for (let k = sharedEffects; k < effectChain.length && effected.length < MAX_EFFECT_GROUPS; k++) {
					const opened = { entry: effectChain[k] ?? -1, group: this.el("g") }

					;(effectGroups[k - 1]?.group ?? root).appendChild(opened.group)
					effectGroups.push(opened)
					effected.push({ ...opened, outermost: k === 0 })
				}

				open.length = 0
			}

			const base: Element = effectGroups[effectGroups.length - 1]?.group ?? root
			const blend = blendMode(flags)
			const shadowIndex = index(ints[i + ItemInt.SHADOW])
			const kind = ints[i + ItemInt.KIND]
			const cast = kind === ItemKind.PATH || kind === ItemKind.IMAGE ? this.castShadow(shadowIndex, f, element) : undefined
			const shadow = cast === undefined ? this.shadow(shadowIndex) : undefined
			let content: SVGElement = element

			if (cast !== undefined) {
				content = this.el("g")
				content.appendChild(cast)
				content.appendChild(element)
			} else if (shadow !== undefined) {
				// Wrapped so the offset applies in drawing space, not scaled or rotated by the item's matrix.
				content = this.el("g")
				content.setAttribute("filter", `url(#${shadow})`)
				content.appendChild(element)
			}

			if (blend !== undefined) {
				// A blended item gets its own clip groups as a child of the root, blending from the outermost:
				// a blend inside a clip or mask group would composite against that group alone.
				open.length = 0

				let outer: SVGElement = content
				let wrapped = 0

				for (let k = chain.length - 1; k >= 0; k--) {
					const group = this.clipGroup(chain[k] ?? -1)

					if (group === undefined) break

					group.appendChild(outer)
					outer = group
					wrapped++
				}

				if (wrapped !== chain.length) continue

				outer.style.setProperty("mix-blend-mode", blend)
				base.appendChild(outer)
				continue
			}

			let shared = 0

			while (shared < open.length && shared < chain.length && open[shared]?.clip === chain[shared]) shared++

			open.length = shared

			for (let k = shared; k < chain.length; k++) {
				const clip = chain[k] ?? -1
				const group = this.clipGroup(clip)

				if (group === undefined) break

				;(open[k - 1]?.group ?? base).appendChild(group)
				open.push({ clip, group })
			}

			if (open.length !== chain.length) {
				open.length = 0
				continue
			}

			;(open[open.length - 1]?.group ?? base).appendChild(content)
		}

		const entries = Array.isArray(data.elementEffects) ? data.elementEffects : []
		const contents = effected.length === 0 ? undefined : effectContents(data)

		for (const { entry, group, outermost } of effected) {
			const effects = entries[entry]

			// Effects alone: an inner element's lie within its outermost element's items, which are not drawn.
			if (effectsOnly && !outermost) continue

			if (effects !== undefined && effects !== null && typeof effects === "object")
				paintElementEffects(
					group,
					effects.effects,
					effects,
					`${this.id("e")}-`,
					this.defs(),
					effectsOnly,
					contents?.elements.get(entry)
				)
		}
	}

	// An element's effects and the enclosing elements', outermost first; [] for none or a malformed chain (the items
	// then draw without them).
	private effectChain(entryIndex: number): readonly number[] {
		if (entryIndex < 0) return EMPTY_CHAIN

		const cached = this.effectChains.get(entryIndex)

		if (cached !== undefined) return cached

		const entries = Array.isArray(this.data.elementEffects) ? this.data.elementEffects : []
		let chain: number[] = []

		for (let at = entryIndex; at >= 0;) {
			const entry = entries[at]

			if (entry === undefined || entry === null || typeof entry !== "object" || chain.length >= MAX_EFFECT_CHAIN) {
				chain = []
				break
			}

			chain.push(at)

			const parent = index(entry.parent)

			// Parents come first: anything else is a cycle.
			if (parent >= at) {
				chain = []
				break
			}

			at = parent
		}

		chain.reverse()
		this.effectChains.set(entryIndex, chain)

		return chain
	}

	private clips(): readonly DrawingClip[] {
		return Array.isArray(this.data.clips) ? this.data.clips : []
	}

	// A clip and its parents, outermost first; [] for none, undefined when malformed.
	private clipChain(clipIndex: number): readonly number[] | undefined {
		if (clipIndex < 0) return EMPTY_CHAIN

		const cached = this.chains.get(clipIndex)

		if (cached !== undefined || this.chains.has(clipIndex)) return cached

		const clips = this.clips()
		const chain: number[] = []

		for (let at = clipIndex; at >= 0;) {
			const clip = clips[at]

			if (clip === undefined || clip === null || at >= MAX_CLIPS || chain.length >= MAX_CLIP_CHAIN) {
				this.chains.set(clipIndex, undefined)

				return undefined
			}

			chain.push(at)

			const parent = index(clip.parent)

			// Parents precede their children; anything else ends the chain.
			at = parent < at ? parent : -1
		}

		chain.reverse()
		this.chains.set(clipIndex, chain)

		return chain
	}

	// A fresh group applying one clip level: a clip path for shapes, a mask for a boolean region, with the
	// clip's group opacity. Undefined when the clip is malformed or the budget is spent.
	private clipGroup(clipIndex: number): SVGGElement | undefined {
		const clip = this.clips()[clipIndex]

		if (clip === undefined || clip === null || this.clipElementsLeft-- <= 0) return undefined

		const group = this.el("g")
		const isBoolean = Array.isArray(clip.add)
		const id = isBoolean ? this.clipMask(clipIndex) : this.clipPath(clipIndex)

		if (id === undefined) return undefined

		group.setAttribute(isBoolean ? "mask" : "clip-path", `url(#${id})`)

		const opacity = clamp(clip.opacity ?? 1, 0, 1, 1)

		if (opacity < 1) group.setAttribute("opacity", fmt(opacity))

		return group
	}

	// A <clipPath> uniting a clip's shapes, each with its own placement and fill rule (no shapes: hides all).
	private clipPath(clipIndex: number): string | undefined {
		const done = this.clipIds.get(clipIndex)

		if (done !== undefined || this.clipIds.has(clipIndex)) return done

		const clip = this.clips()[clipIndex]

		if (clip === undefined || clip === null) return undefined

		const id = this.id("k")
		const element = this.el("clipPath")
		const shapes = [clip, ...(Array.isArray(clip.shapes) ? clip.shapes.slice(0, MAX_CLIP_SHAPES) : [])]

		element.setAttribute("id", id)
		element.setAttribute("clipPathUnits", "userSpaceOnUse")

		for (const shape of shapes) {
			if (shape === undefined || shape === null) continue

			const d = this.pathRange(index(shape.firstCommand), index(shape.commandCount), index(shape.firstCoord))

			if (d === "") continue

			const path = this.el("path")
			const transform = this.matrixAttribute(Array.isArray(shape.matrix) ? shape.matrix : [])

			path.setAttribute("d", d)

			if (transform !== "") path.setAttribute("transform", transform)
			if (shape.evenOdd === true) path.setAttribute("clip-rule", "evenodd")

			element.appendChild(path)
		}

		this.defs().appendChild(element)
		this.clipIds.set(clipIndex, id)

		return id
	}

	// A <mask> showing the union of the `add` clips' areas minus the `subtract` clips' areas.
	private clipMask(clipIndex: number): string | undefined {
		const done = this.clipIds.get(clipIndex)

		if (done !== undefined || this.clipIds.has(clipIndex)) return done

		const clip = this.clips()[clipIndex]

		if (clip === undefined || clip === null || !Array.isArray(clip.add)) return undefined

		// Members are earlier clips; marking this one first keeps a malformed cycle from recursing.
		this.clipIds.set(clipIndex, undefined)

		const id = this.id("m")
		const mask = this.el("mask")
		const [x, y, width, height] = this.plane()

		mask.setAttribute("id", id)
		mask.setAttribute("maskUnits", "userSpaceOnUse")
		mask.setAttribute("maskContentUnits", "userSpaceOnUse")
		mask.setAttribute("x", fmt(x))
		mask.setAttribute("y", fmt(y))
		mask.setAttribute("width", fmt(width))
		mask.setAttribute("height", fmt(height))

		const members: [readonly unknown[], string][] = [
			[clip.add.slice(0, MAX_CLIP_SHAPES), "#fff"],
			[Array.isArray(clip.subtract) ? clip.subtract.slice(0, MAX_CLIP_SHAPES) : [], "#000"]
		]

		for (const [list, color] of members) {
			for (const member of list) {
				const memberIndex = typeof member === "number" ? index(member) : -1

				if (memberIndex < 0 || memberIndex >= clipIndex) continue

				const area = this.clipArea(memberIndex, color)

				if (area !== undefined) mask.appendChild(area)
			}
		}

		this.defs().appendChild(mask)
		this.clipIds.set(clipIndex, id)

		return id
	}

	// The area of a clip painted in `color`: a plane-sized rectangle inside the clip's groups.
	private clipArea(clipIndex: number, color: string): SVGElement | undefined {
		const chain = this.clipChain(clipIndex)

		if (chain === undefined) return undefined

		const [x, y, width, height] = this.plane()
		const rect = this.el("rect")

		rect.setAttribute("x", fmt(x))
		rect.setAttribute("y", fmt(y))
		rect.setAttribute("width", fmt(width))
		rect.setAttribute("height", fmt(height))
		rect.setAttribute("fill", color)

		let inner: SVGElement = rect

		for (let k = chain.length - 1; k >= 0; k--) {
			const group = this.clipGroup(chain[k] ?? -1)

			if (group === undefined) return undefined

			// Opacity belongs to drawing, not to the area a region covers.
			group.removeAttribute("opacity")
			group.appendChild(inner)
			inner = group
		}

		return inner
	}

	// A rectangle far beyond the drawing, standing for the whole plane in masks.
	private plane(): [number, number, number, number] {
		const size = Math.max(clamp(this.data.width, 0, MAX_COORD, 0), clamp(this.data.height, 0, MAX_COORD, 0), 1) * 64

		return [-size, -size, size * 2, size * 2]
	}

	private matrixAttribute(m: ArrayLike<number>): string {
		const a = finite(m[0] ?? 1, 1)
		const b = finite(m[1] ?? 0, 0)
		const c = finite(m[2] ?? 0, 0)
		const d = finite(m[3] ?? 1, 1)
		const e = finite(m[4] ?? 0, 0)
		const f = finite(m[5] ?? 0, 0)

		if (a === 1 && b === 0 && c === 0 && d === 1 && e === 0 && f === 0) return ""

		return `matrix(${fmtFactor(a)} ${fmtFactor(b)} ${fmtFactor(c)} ${fmtFactor(d)} ${fmt(e)} ${fmt(f)})`
	}

	private transform(f: number): string {
		return this.matrixAttribute(this.data.itemFloats.subarray(f, f + 6))
	}

	private box(f: number): [number, number, number, number] {
		const m = this.data.itemFloats

		return [
			clamp(m[f + ItemFloat.X] ?? 0, -MAX_COORD, MAX_COORD, 0),
			clamp(m[f + ItemFloat.Y] ?? 0, -MAX_COORD, MAX_COORD, 0),
			clamp(m[f + ItemFloat.WIDTH] ?? 0, 0, MAX_COORD, 0),
			clamp(m[f + ItemFloat.HEIGHT] ?? 0, 0, MAX_COORD, 0)
		]
	}

	private pathData(i: number): string {
		const ints = this.data.itemInts

		return this.pathRange(
			index(ints[i + ItemInt.FIRST_COMMAND]),
			index(ints[i + ItemInt.COMMAND_COUNT]),
			index(ints[i + ItemInt.FIRST_COORD])
		)
	}

	private pathRange(first: number, count: number, firstCoord: number): string {
		const commands = this.data.commands
		const coords = this.data.coords
		let at = firstCoord

		if (first < 0 || count <= 0 || at < 0) return ""

		const end = Math.min(commands.length, first + count)
		let d = ""

		for (let k = first; k < end; k++) {
			const command = commands[k] ?? -1
			const needed = PATH_COMMAND_COORDS[command] ?? -1

			if (needed < 0 || at + needed > coords.length) break

			switch (command) {
				case PathCommand.MOVE:
					d += `M${fmt(coords[at] ?? 0)} ${fmt(coords[at + 1] ?? 0)}`
					break
				case PathCommand.LINE:
					d += `L${fmt(coords[at] ?? 0)} ${fmt(coords[at + 1] ?? 0)}`
					break
				case PathCommand.CUBIC:
					d += `C${fmt(coords[at] ?? 0)} ${fmt(coords[at + 1] ?? 0)} ${fmt(coords[at + 2] ?? 0)} ${fmt(coords[at + 3] ?? 0)} ${fmt(coords[at + 4] ?? 0)} ${fmt(coords[at + 5] ?? 0)}`
					break
				case PathCommand.QUAD:
					d += `Q${fmt(coords[at] ?? 0)} ${fmt(coords[at + 1] ?? 0)} ${fmt(coords[at + 2] ?? 0)} ${fmt(coords[at + 3] ?? 0)}`
					break
				default:
					d += "Z"
					break
			}

			at += needed
		}

		return d
	}

	// What a clamped tile or a shaded paint draws: one image in the item's local space (placed by the tile's
	// matrix), clipped by the item's own outline: crisp at any scale, unlike a pattern cell spanning the plane.
	// A shaded paint's raster comes from the context at the resolution it is drawn at (`localScale`: drawing
	// units per local unit); `boxWidth` x `boxHeight` is the item's box. Undefined when the paint is neither, or
	// cannot be drawn so.
	private imageFill(
		paintIndex: number,
		localScale: number,
		boxWidth: number,
		boxHeight: number
	): { content: SVGElement; placement: string } | undefined {
		const paint: Paint | undefined = this.data.paints[paintIndex]

		if (paint === undefined || paint === null) return undefined

		if (paint.kind === "shaded") {
			const bounds =
				paint.points instanceof Float32Array && paint.colors instanceof Uint32Array ? shadeBounds(paint.points) : undefined

			if (bounds === undefined || this.context.shade === undefined) return undefined

			const image = this.el("image")

			image.setAttribute("x", fmt(bounds[0]))
			image.setAttribute("y", fmt(bounds[1]))
			image.setAttribute("width", fmt(bounds[2]))
			image.setAttribute("height", fmt(bounds[3]))
			image.setAttribute("preserveAspectRatio", "none")
			this.context.shade(image, paint, finite(localScale, 1))

			return { content: image, placement: "" }
		}

		const tile = paint.kind === "image" ? explicitTile(paint, boxWidth, boxHeight) : undefined

		if (paint.kind !== "image" || tile === undefined || tile.clamp !== true || tile.width === undefined) return undefined

		const width = clamp(tile.width, 0, MAX_COORD, 0)
		const height = clamp(tile.height ?? 0, 0, MAX_COORD, 0)
		const content = width > 0 && height > 0 ? this.imageContent(index(paint.image), 0, 0, width, height) : undefined

		return content === undefined
			? undefined
			: { content, placement: this.matrixAttribute(Array.isArray(tile.matrix) ? tile.matrix : []) }
	}

	// `fill` drawn inside `shape` (a path or text, with its own transform) as its clip; `transform` is the
	// shape's local space.
	private clippedFill(shape: SVGElement, transform: string, fill: { content: SVGElement; placement: string }): SVGGElement {
		const id = this.id("c")
		const clipPath = this.el("clipPath")
		const group = this.el("g")
		const inner = this.el("g")

		clipPath.setAttribute("id", id)
		clipPath.setAttribute("clipPathUnits", "userSpaceOnUse")
		clipPath.appendChild(shape)
		this.defs().appendChild(clipPath)
		group.setAttribute("clip-path", `url(#${id})`)

		const local = [transform, fill.placement].filter(part => part !== "").join(" ")

		if (local !== "") inner.setAttribute("transform", local)

		inner.appendChild(fill.content)
		group.appendChild(inner)

		return group
	}

	// The scale of an item's matrix (drawing units per local unit).
	private localScale(f: number): number {
		const m = this.data.itemFloats

		return Math.sqrt(Math.abs((m[f] ?? 1) * (m[f + 3] ?? 1) - (m[f + 1] ?? 0) * (m[f + 2] ?? 0)))
	}

	private pathItem(i: number, f: number, flags: number): SVGElement | undefined {
		const d = this.pathData(i)

		if (d === "") return undefined

		const ints = this.data.itemInts
		const path = this.el("path")
		const transform = this.transform(f)
		const [, , width, height] = this.box(f)
		const image = this.imageFill(index(ints[i + ItemInt.FILL]), this.localScale(f), width, height)

		if (image !== undefined) {
			const shape = this.el("path")

			shape.setAttribute("d", d)

			if (transform !== "") shape.setAttribute("transform", transform)
			if ((flags & ItemFlag.EVEN_ODD) !== 0) shape.setAttribute("clip-rule", "evenodd")

			const clipped = this.clippedFill(shape, transform, image)
			const stroke = index(ints[i + ItemInt.STROKE])

			if (stroke < 0) return clipped

			// The outline stays outside the fill's clip.
			const both = this.el("g")

			both.appendChild(clipped)
			both.appendChild(this.outline(d, transform, stroke, i, f, (flags & ItemFlag.EVEN_ODD) !== 0))

			return both
		}

		path.setAttribute("d", d)

		if (transform !== "") path.setAttribute("transform", transform)

		this.applyPaint(path, "fill", index(ints[i + ItemInt.FILL]), width, height, flags & ITEM_FILL_MODIFIER_MASK)

		if ((flags & ItemFlag.EVEN_ODD) !== 0) path.setAttribute("fill-rule", "evenodd")

		const strokeIndex = index(ints[i + ItemInt.STROKE])
		const line = strokeIndex < 0 ? undefined : this.data.strokes[strokeIndex]

		if (line === undefined || line === null || !layered(line, d)) {
			this.applyStroke(path, strokeIndex, width, height)

			return path
		}

		// A masked outline would mask the fill with it: the two are drawn apart.
		const outline = this.outline(d, transform, strokeIndex, i, f, (flags & ItemFlag.EVEN_ODD) !== 0)

		if (path.getAttribute("fill") === "none") return outline

		const both = this.el("g")

		both.appendChild(path)
		both.appendChild(outline)

		return both
	}

	// A path's outline alone. Compound lines and an inset pen stroke the full pen width under a mask that keeps
	// only the bands of core/drawingml/compoundLine: a centred band is a white stroke as wide as its outer
	// edge less a black one as wide as its inner; a band on one side of the path only is drawn twice, outside
	// unclipped, then inside over a black fill clipped to the path's interior (a straight line's openLineSide).
	private outline(d: string, transform: string, strokeIndex: number, i: number, f: number, evenOdd: boolean): SVGPathElement {
		const path = this.el("path")
		const [x, y, width, height] = this.box(f)
		const stroke = strokeIndex < 0 ? undefined : this.data.strokes[strokeIndex]

		path.setAttribute("d", d)

		if (transform !== "") path.setAttribute("transform", transform)

		path.setAttribute("fill", "none")
		this.applyStroke(path, strokeIndex, width, height)

		if (stroke === undefined || stroke === null || !path.hasAttribute("stroke")) return path

		const lineWidth = clamp(stroke.width, 0, 10_000, 1) || 1
		const radii = compoundMask(stroke.compound, lineWidth, stroke.inset === true && closedPath(d))

		if (radii === undefined) return path

		if (radii.pen !== lineWidth) path.setAttribute("stroke-width", fmt(radii.pen))

		const id = this.id("m")
		const mask = this.el("mask")
		// Joins reach out to the miter limit; the box may be flat (a straight line).
		const margin = radii.pen * clamp(stroke.miterLimit, 1, 100, 8) + 16
		const band = (target: SVGElement, diameter: number, color: string): void => {
			const copy = this.el("path")

			copy.setAttribute("d", d)
			copy.setAttribute("fill", "none")
			copy.setAttribute("stroke", color)
			copy.setAttribute("stroke-width", fmt(diameter))

			for (const name of ["stroke-linecap", "stroke-linejoin", "stroke-miterlimit"]) {
				const value = path.getAttribute(name)

				if (value !== null) copy.setAttribute(name, value)
			}

			target.appendChild(copy)
		}
		const bands = (target: SVGElement, strokes: readonly MaskStroke[]): void => {
			for (const step of strokes) band(target, step.width, step.keep ? "#fff" : "#000")
		}

		mask.setAttribute("id", id)
		mask.setAttribute("maskUnits", "userSpaceOnUse")
		mask.setAttribute("x", fmt(x - width - margin))
		mask.setAttribute("y", fmt(y - height - margin))
		mask.setAttribute("width", fmt(width * 3 + margin * 2))
		mask.setAttribute("height", fmt(height * 3 + margin * 2))
		bands(mask, radii.outer)

		if (radii.inner !== null) {
			const interior = this.lineSide(i, radii.pen) ?? d
			const clipId = this.id("c")
			const clipPath = this.el("clipPath")
			const area = this.el("path")
			const inside = this.el("g")
			const black = this.el("path")

			area.setAttribute("d", interior)

			if (evenOdd) area.setAttribute("clip-rule", "evenodd")

			clipPath.setAttribute("id", clipId)
			clipPath.setAttribute("clipPathUnits", "userSpaceOnUse")
			clipPath.appendChild(area)
			this.defs().appendChild(clipPath)
			inside.setAttribute("clip-path", `url(#${clipId})`)
			black.setAttribute("d", interior)
			black.setAttribute("fill", "#000")
			inside.appendChild(black)
			bands(inside, radii.inner)
			mask.appendChild(inside)
		}

		this.defs().appendChild(mask)
		path.setAttribute("mask", `url(#${id})`)

		return path
	}

	// The side of an item that is one straight line its inner bands are drawn on (openLineSide), as path data.
	private lineSide(i: number, pen: number): string | undefined {
		const { commands, coords, itemInts: ints } = this.data
		const side = openLineSide(
			commands,
			coords,
			index(ints[i + ItemInt.FIRST_COMMAND]),
			index(ints[i + ItemInt.COMMAND_COUNT]),
			index(ints[i + ItemInt.FIRST_COORD]),
			pen
		)

		if (side === undefined) return undefined

		const [x0 = 0, y0 = 0, x1 = 0, y1 = 0, x2 = 0, y2 = 0, x3 = 0, y3 = 0] = side

		return `M${fmt(x0)} ${fmt(y0)}L${fmt(x1)} ${fmt(y1)}L${fmt(x2)} ${fmt(y2)}L${fmt(x3)} ${fmt(y3)}Z`
	}

	private applyPaint(element: SVGElement, slot: PaintSlot, paintIndex: number, width: number, height: number, modifier: number): boolean {
		const value = paintIndex < 0 ? "none" : this.paintValue(paintIndex, width, height, modifier)

		if (value === "") {
			placeholderStyle(element, slot === "fill")

			return true
		}

		// Unpainted strokes are SVG's default.
		if (value === "none" && slot === "stroke") return false

		element.setAttribute(slot, value)

		if (value !== "none" && this.opacity < 1) element.setAttribute(`${slot}-opacity`, fmt(this.opacity))

		return value !== "none"
	}

	private applyStroke(element: SVGElement, strokeIndex: number, width: number, height: number): void {
		const stroke = strokeIndex < 0 ? undefined : this.data.strokes[strokeIndex]

		if (stroke === undefined || !this.applyPaint(element, "stroke", index(stroke.paint), width, height, 0)) return

		const strokeWidth = clamp(stroke.width, 0, 10_000, 1) || 1

		if (strokeWidth !== 1) element.setAttribute("stroke-width", fmt(strokeWidth))

		switch (stroke.cap) {
			case "round":
				element.setAttribute("stroke-linecap", "round")
				break
			case "square":
				element.setAttribute("stroke-linecap", "square")
				break
			default:
				break
		}

		switch (stroke.join) {
			case "round":
				element.setAttribute("stroke-linejoin", "round")
				break
			case "bevel":
				element.setAttribute("stroke-linejoin", "bevel")
				break
			default:
				element.setAttribute("stroke-miterlimit", fmt(clamp(stroke.miterLimit, 1, 100, 8)))
				break
		}

		const custom = stroke.customDash
		const dashes = custom !== null && custom !== undefined && custom.length > 0 ? custom : presetDashes(stroke.dash)

		if (dashes !== undefined) {
			const array = dashArray(dashes, strokeWidth)

			if (array !== "") element.setAttribute("stroke-dasharray", array)
		}
	}

	// A fill or stroke value: "none", a colour (opacity in this.opacity), url(#id) of a def, or "" for an
	// image that cannot be shown.
	private paintValue(paintIndex: number, width: number, height: number, modifier: number): string {
		const paint: Paint | undefined = this.data.paints[paintIndex]

		this.opacity = 1

		if (paint === undefined || paint === null) return "none"

		// Bounding-box defs vanish on a flat box (a straight line): show their average colour instead.
		const flat = !(width > 0 && height > 0)

		switch (paint.kind) {
			case "solid":
				return this.color(modify(rgbaOf(paint.color), modifier))
			case "linear":
				if (flat || stopCount(paint.stops) === 0) return this.color(averageColor(paint.stops))

				return this.linear(paintIndex, paint, width, height)
			case "path":
				if (flat || stopCount(paint.stops) === 0) return this.color(averageColor(paint.stops))

				return this.radial(paintIndex, paint, width, height)
			case "pattern":
				if (flat) return this.color(mixRgba(rgbaOf(paint.foreground), rgbaOf(paint.background), 0.5))

				return this.pattern(paintIndex, paint)
			case "image": {
				const tile = explicitTile(paint, width, height)

				return tile === undefined ? this.imagePaint(paintIndex, paint) : this.tilePaint(paintIndex, paint, tile)
			}
			case "gradient":
				if (stopCount(paint.stops) === 0) return "none"

				return this.gradient(paintIndex, paint)
			case "shaded":
				// Where it cannot be drawn as an image (an outline, no rasteriser): its mean colour.
				return paint.colors instanceof Uint32Array ? this.color(averageShade(paint.colors)) : "none"
			default:
				return "none"
		}
	}

	// A gradient in user space (the item's local coordinates).
	private gradient(paintIndex: number, paint: Extract<Paint, { kind: "gradient" }>): string {
		const key = `g${paintIndex}`
		const cached = this.paintIds.get(key)

		if (cached !== undefined) return `url(#${cached})`

		const id = this.id("g")
		const radial = paint.type === "radial"
		const gradient = radial ? this.el("radialGradient") : this.el("linearGradient")
		const transform = this.matrixAttribute(Array.isArray(paint.matrix) ? paint.matrix : [])

		gradient.setAttribute("id", id)
		gradient.setAttribute("gradientUnits", "userSpaceOnUse")

		if (transform !== "") gradient.setAttribute("gradientTransform", transform)

		if (radial) {
			const focus = Array.isArray(paint.focus) ? paint.focus : [0, 0]

			gradient.setAttribute("cx", "0")
			gradient.setAttribute("cy", "0")
			gradient.setAttribute("r", "1")
			gradient.setAttribute("fx", fmt(clamp(focus[0] ?? 0, -1, 1, 0)))
			gradient.setAttribute("fy", fmt(clamp(focus[1] ?? 0, -1, 1, 0)))
		} else {
			gradient.setAttribute("x1", "0")
			gradient.setAttribute("y1", "0")
			gradient.setAttribute("x2", "1")
			gradient.setAttribute("y2", "0")
		}

		gradient.setAttribute("spreadMethod", paint.spread === "reflect" ? "reflect" : paint.spread === "repeat" ? "repeat" : "pad")
		this.stops(gradient, paint.stops, 0)
		this.defs().appendChild(gradient)
		this.paintIds.set(key, id)

		return `url(#${id})`
	}

	// An image tile of explicit size placed by its matrix, mirrored per flip, repeated unless clamped.
	private tilePaint(paintIndex: number, paint: Extract<Paint, { kind: "image" }>, tile: ImageTile): string {
		const key = `t${paintIndex}`
		const cached = this.paintIds.get(key)

		if (cached !== undefined) return `url(#${cached})`

		const width = clamp(tile.width ?? 0, 0, MAX_COORD, 0)
		const height = clamp(tile.height ?? 0, 0, MAX_COORD, 0)
		const flipX = tile.flip === "x" || tile.flip === "xy"
		const flipY = tile.flip === "y" || tile.flip === "xy"

		if (!(width > 0 && height > 0)) return ""

		const id = this.id("t")
		const pattern = this.el("pattern")
		const transform = this.matrixAttribute(Array.isArray(tile.matrix) ? tile.matrix : [])
		const clamped = tile.clamp === true
		const [planeX, , planeWidth] = this.plane()
		// A clamped tile repeats only beyond the plane, so it draws once.
		const cellWidth = clamped ? planeWidth : width * (flipX ? 2 : 1)
		const cellHeight = clamped ? planeWidth : height * (flipY ? 2 : 1)

		pattern.setAttribute("id", id)
		pattern.setAttribute("patternUnits", "userSpaceOnUse")
		pattern.setAttribute("x", clamped ? fmt(planeX) : "0")
		pattern.setAttribute("y", clamped ? fmt(planeX) : "0")
		pattern.setAttribute("width", fmt(cellWidth))
		pattern.setAttribute("height", fmt(cellHeight))

		if (transform !== "") pattern.setAttribute("patternTransform", transform)

		const copies = clamped
			? [[1, 1]]
			: [[1, 1], ...(flipX ? [[-1, 1]] : []), ...(flipY ? [[1, -1]] : []), ...(flipX && flipY ? [[-1, -1]] : [])]

		for (const [sx = 1, sy = 1] of copies) {
			const content = this.imageContent(index(paint.image), 0, 0, width, height)

			if (content === undefined) return ""

			// Mirrored copies sit in the cell's second column or row, flipped about their own edge.
			if (sx < 0 || sy < 0 || clamped) {
				const group = this.el("g")
				const ox = clamped ? -planeX : sx < 0 ? width * 2 : 0
				const oy = clamped ? -planeX : sy < 0 ? height * 2 : 0

				group.setAttribute("transform", `matrix(${sx} 0 0 ${sy} ${fmt(ox)} ${fmt(oy)})`)
				group.appendChild(content)
				pattern.appendChild(group)
			} else {
				pattern.appendChild(content)
			}
		}

		this.defs().appendChild(pattern)
		this.paintIds.set(key, id)

		return `url(#${id})`
	}

	private color(color: number): string {
		const alpha = alphaOf(color)

		if (alpha === 0) return "none"

		this.opacity = alpha

		return hex(color)
	}

	private stops(gradient: SVGElement, stops: GradientStops, inner: number): void {
		const count = stopCount(stops)
		let previous = 0

		for (let k = 0; k < count; k++) {
			const offset = Math.max(previous, clamp(stops.offsets[k] ?? 0, 0, 1, 0))
			const color = rgbaOf(stops.colors[k] ?? 0)
			const stop = this.el("stop")
			const alpha = alphaOf(color)

			previous = offset
			stop.setAttribute("offset", fmt(inner + offset * (1 - inner)))
			stop.setAttribute("stop-color", hex(color))

			if (alpha < 1) stop.setAttribute("stop-opacity", fmt(alpha))

			gradient.appendChild(stop)
		}
	}

	private linear(paintIndex: number, paint: Extract<Paint, { kind: "linear" }>, width: number, height: number): string {
		const angle = mod(finite(paint.angle, 0), 360)
		const radians = (angle * Math.PI) / 180
		let dx = Math.cos(radians)
		let dy = Math.sin(radians)
		// The gradient is drawn in the unit box: an unscaled angle is kept true by stretching its direction
		// with the box (the gradient's normal transforms with the inverse of the box scale).
		const aspect = paint.scaled === true || angle % 90 === 0 ? "" : fmt(width / height)

		if (aspect !== "") {
			dx *= width
			dy *= height

			const length = Math.hypot(dx, dy)

			dx = length > 0 ? dx / length : 1
			dy = length > 0 ? dy / length : 0
		}

		const key = `l${paintIndex}:${aspect}`
		const cached = this.paintIds.get(key)

		if (cached !== undefined) return `url(#${cached})`

		const id = this.id("l")
		const gradient = this.el("linearGradient")
		// Spans the box: the first and last stops sit on the corners' projections.
		const half = (Math.abs(dx) + Math.abs(dy)) / 2

		gradient.setAttribute("id", id)
		gradient.setAttribute("x1", fmt(0.5 - dx * half))
		gradient.setAttribute("y1", fmt(0.5 - dy * half))
		gradient.setAttribute("x2", fmt(0.5 + dx * half))
		gradient.setAttribute("y2", fmt(0.5 + dy * half))
		this.stops(gradient, paint.stops, 0)
		this.defs().appendChild(gradient)
		this.paintIds.set(key, id)

		return `url(#${id})`
	}

	// a:path gradients as a radial gradient centred on the focus rectangle, which the first stop fills.
	private radial(paintIndex: number, paint: Extract<Paint, { kind: "path" }>, width: number, height: number): string {
		const { cx, cy, rx, ry, inner } = pathGradientCircle(paint, width, height)
		// A circle's ellipse in the box's fractions depends on the box's proportions.
		const key = `p${paintIndex}|${fmt(rx)}|${fmt(ry)}`
		const cached = this.paintIds.get(key)

		if (cached !== undefined) return `url(#${cached})`

		const id = this.id("r")
		const gradient = this.el("radialGradient")

		gradient.setAttribute("id", id)
		gradient.setAttribute("cx", "0")
		gradient.setAttribute("cy", "0")
		gradient.setAttribute("r", "1")
		gradient.setAttribute("gradientTransform", `matrix(${fmt(rx)} 0 0 ${fmt(ry)} ${fmt(cx)} ${fmt(cy)})`)
		this.stops(gradient, paint.stops, inner)
		this.defs().appendChild(gradient)
		this.paintIds.set(key, id)

		return `url(#${id})`
	}

	private pattern(paintIndex: number, paint: Extract<Paint, { kind: "pattern" }>): string {
		const foreground = rgbaOf(paint.foreground)
		const background = rgbaOf(paint.background)
		const d = typeof paint.pattern === "string" ? patternPath(paint.pattern) : undefined

		if (d === undefined) return this.color(mixRgba(foreground, background, 0.5))

		const key = `t${paintIndex}`
		const cached = this.paintIds.get(key)

		if (cached !== undefined) return `url(#${cached})`

		const id = this.id("t")
		const pattern = this.el("pattern")

		pattern.setAttribute("id", id)
		pattern.setAttribute("patternUnits", "userSpaceOnUse")
		pattern.setAttribute("width", "8")
		pattern.setAttribute("height", "8")

		if (alphaOf(background) > 0) {
			const rect = this.el("rect")

			rect.setAttribute("width", "8")
			rect.setAttribute("height", "8")
			setColor(rect, "fill", background)
			pattern.appendChild(rect)
		}

		if (d !== "" && alphaOf(foreground) > 0) {
			const path = this.el("path")

			path.setAttribute("d", d)
			setColor(path, "fill", foreground)
			pattern.appendChild(path)
		}

		this.defs().appendChild(pattern)
		this.paintIds.set(key, id)

		return `url(#${id})`
	}

	// Picture fills stretch the image over the box (minus a:fillRect); tiles are approximated the same way.
	private imagePaint(paintIndex: number, paint: Extract<Paint, { kind: "image" }>): string {
		const key = `i${paintIndex}`
		const cached = this.paintIds.get(key)

		if (cached !== undefined) return `url(#${cached})`

		const [left, top, right, bottom] = insetOf(paint.stretch, -10, 1)
		const content = this.imageContent(index(paint.image), left, top, 1 - left - right, 1 - top - bottom)

		if (content === undefined) return ""

		const id = this.id("i")
		const pattern = this.el("pattern")

		pattern.setAttribute("id", id)
		pattern.setAttribute("width", "1")
		pattern.setAttribute("height", "1")
		pattern.setAttribute("patternContentUnits", "objectBoundingBox")
		pattern.appendChild(content)
		this.defs().appendChild(pattern)
		this.paintIds.set(key, id)

		return `url(#${id})`
	}

	private url(imageIndex: number, image: DrawingImage): string | undefined {
		if (this.urls.has(imageIndex)) return this.urls.get(imageIndex)

		const url = this.context.imageUrl(image)
		// Only object URLs of media the caller loaded; anything else stays a placeholder.
		const safe = typeof url === "string" && url.startsWith("blob:") ? url : undefined

		this.urls.set(imageIndex, safe)

		return safe
	}

	// The image drawn into (x, y, width, height) with its crop and effects, or undefined when it cannot be.
	private imageContent(imageIndex: number, x: number, y: number, width: number, height: number): SVGElement | undefined {
		const image = imageIndex < 0 ? undefined : this.data.images[imageIndex]

		if (image === undefined || image === null || !(width > 0 && height > 0)) return undefined

		const url = this.url(imageIndex, image)

		if (url === undefined) return undefined

		const [left, top, right, bottom] = insetOf(image.crop, -10, 1)
		const cropWidth = 1 - left - right
		const cropHeight = 1 - top - bottom

		if (!(cropWidth > 0.0001 && cropHeight > 0.0001)) return undefined

		const element = this.el("image")
		const alpha = clamp(image.alpha, 0, 1, 1)
		const filter = this.imageFilter(imageIndex, image)

		element.setAttribute("href", url)
		element.setAttribute("preserveAspectRatio", "none")

		if (alpha < 1) element.setAttribute("opacity", fmt(alpha))
		if (filter !== undefined) element.setAttribute("filter", `url(#${filter})`)

		if (left === 0 && top === 0 && right === 0 && bottom === 0) {
			element.setAttribute("x", fmt(x))
			element.setAttribute("y", fmt(y))
			element.setAttribute("width", fmt(width))
			element.setAttribute("height", fmt(height))

			return element
		}

		// a:srcRect as a viewBox over the unit image: it clips a crop and pads a negative one.
		const viewport = this.el("svg")

		viewport.setAttribute("x", fmt(x))
		viewport.setAttribute("y", fmt(y))
		viewport.setAttribute("width", fmt(width))
		viewport.setAttribute("height", fmt(height))
		viewport.setAttribute("viewBox", [left, top, cropWidth, cropHeight].map(fmtFactor).join(" "))
		viewport.setAttribute("preserveAspectRatio", "none")
		element.setAttribute("width", "1")
		element.setAttribute("height", "1")
		viewport.appendChild(element)

		return viewport
	}

	// Colour change, grayscale, brightness/contrast, bi-level and duotone as one filter per image, in the order
	// of recolorPixels (core/drawingml/canvas), which the canvas painter applies to the pixels.
	private imageFilter(imageIndex: number, image: DrawingImage): string | undefined {
		if (this.filterIds.has(imageIndex)) return this.filterIds.get(imageIndex)

		const biLevel = clamp(image.biLevel, -1, 1, -1)
		const brightness = clamp(image.brightness, -1, 1, 0)
		const contrast = clamp(image.contrast, -0.99, 0.99, 0)
		const duotone = Array.isArray(image.duotone) && image.duotone.length === 2 ? image.duotone : undefined
		const change = Array.isArray(image.colorChange) && image.colorChange.length === 2 ? image.colorChange : undefined
		const gray = image.grayscale === true || biLevel >= 0 || duotone !== undefined

		if (!gray && brightness === 0 && contrast === 0 && change === undefined) return undefined

		const id = this.id("f")
		const filter = this.el("filter")

		filter.setAttribute("id", id)
		filter.setAttribute("color-interpolation-filters", "sRGB")

		if (change !== undefined) this.colorChange(filter, rgbaOf(change[0]), rgbaOf(change[1]))

		if (gray) {
			const matrix = this.el("feColorMatrix")

			matrix.setAttribute("type", "saturate")
			matrix.setAttribute("values", "0")
			filter.appendChild(matrix)
		}

		if (brightness !== 0 || contrast !== 0) {
			this.transfer(filter, "linear", lumTransfer(brightness, contrast), undefined)
		}

		if (biLevel >= 0) {
			const steps = 16
			const table: number[] = []

			for (let k = 0; k < steps; k++) table.push(k / steps < biLevel ? 0 : 1)

			this.transfer(filter, "discrete", table, undefined)
		}

		if (duotone !== undefined) this.transfer(filter, "table", [], [rgbaOf(duotone[0]), rgbaOf(duotone[1])])

		this.defs().appendChild(filter)
		this.filterIds.set(imageIndex, id)

		return id
	}

	// a:clrChange (§20.1.8.16) as recolorPixels draws it: pixels whose RGB is exactly `from` take `to`'s RGB and
	// their alpha times `to`'s. A discrete 256-entry table maps channel value c (c / 255 in [c / 256, (c + 1) / 256))
	// to 1 only at the `from` channel; their sum less 2 in alpha is the exact-match mask.
	private colorChange(filter: SVGFilterElement, from: number, to: number): void {
		const match = this.el("feComponentTransfer")
		const mask = this.el("feColorMatrix")
		const flood = this.el("feFlood")
		const toAlpha = this.el("feComposite")
		const replaced = this.el("feComposite")
		const kept = this.el("feComposite")
		const merge = this.el("feMerge")
		const funcs = [this.el("feFuncR"), this.el("feFuncG"), this.el("feFuncB")]
		const maskId = this.id("k")

		match.setAttribute("in", "SourceGraphic")

		for (let channel = 0; channel < 3; channel++) {
			const func = funcs[channel]

			if (func === undefined) continue

			const table: string[] = new Array<string>(256).fill("0")

			table[(from >>> (24 - channel * 8)) & 255] = "1"
			func.setAttribute("type", "discrete")
			func.setAttribute("tableValues", table.join(" "))
			match.appendChild(func)
		}

		mask.setAttribute("type", "matrix")
		mask.setAttribute("values", "0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 1 1 0 -2")
		mask.setAttribute("result", maskId)
		flood.setAttribute("flood-color", hex(to))
		flood.setAttribute("flood-opacity", fmt(alphaOf(to)))
		toAlpha.setAttribute("in2", "SourceGraphic")
		toAlpha.setAttribute("operator", "in")
		replaced.setAttribute("in2", maskId)
		replaced.setAttribute("operator", "in")
		replaced.setAttribute("result", `${maskId}r`)
		kept.setAttribute("in", "SourceGraphic")
		kept.setAttribute("in2", maskId)
		kept.setAttribute("operator", "out")
		kept.setAttribute("result", `${maskId}o`)

		const keptNode = this.el("feMergeNode")
		const replacedNode = this.el("feMergeNode")

		keptNode.setAttribute("in", `${maskId}o`)
		replacedNode.setAttribute("in", `${maskId}r`)
		merge.appendChild(keptNode)
		merge.appendChild(replacedNode)
		filter.append(match, mask, flood, toAlpha, replaced, kept, merge)
	}

	// feComponentTransfer over R, G and B: linear [slope, intercept], a shared table, or a two-colour ramp.
	private transfer(
		filter: SVGFilterElement,
		type: "linear" | "discrete" | "table",
		values: readonly number[],
		ramp: readonly [number, number] | undefined
	): void {
		const transfer = this.el("feComponentTransfer")
		const funcs = [this.el("feFuncR"), this.el("feFuncG"), this.el("feFuncB")]

		for (let channel = 0; channel < 3; channel++) {
			const func = funcs[channel]

			if (func === undefined) continue

			func.setAttribute("type", type)

			if (type === "linear") {
				func.setAttribute("slope", fmt(values[0] ?? 1))
				func.setAttribute("intercept", fmt(values[1] ?? 0))
			} else if (ramp !== undefined) {
				const shift = 24 - channel * 8

				func.setAttribute("tableValues", `${fmt(((ramp[0] >>> shift) & 255) / 255)} ${fmt(((ramp[1] >>> shift) & 255) / 255)}`)
			} else {
				func.setAttribute("tableValues", values.map(fmt).join(" "))
			}

			transfer.appendChild(func)
		}

		filter.appendChild(transfer)
	}

	private imageItem(i: number, f: number): SVGElement | undefined {
		const [x, y, width, height] = this.box(f)

		if (!(width > 0 && height > 0)) return undefined

		const group = this.el("g")
		const transform = this.transform(f)
		const content = this.imageContent(index(this.data.itemInts[i + ItemInt.REF]), x, y, width, height)
		const clip = this.pathData(i)

		if (transform !== "") group.setAttribute("transform", transform)

		if (clip !== "") {
			const id = this.id("c")
			const clipPath = this.el("clipPath")
			const path = this.el("path")

			path.setAttribute("d", clip)
			clipPath.setAttribute("id", id)
			clipPath.appendChild(path)
			this.defs().appendChild(clipPath)
			group.setAttribute("clip-path", `url(#${id})`)
		}

		if (content !== undefined) {
			group.appendChild(content)
		} else {
			const rect = this.el("rect")

			rect.setAttribute("x", fmt(x))
			rect.setAttribute("y", fmt(y))
			rect.setAttribute("width", fmt(width))
			rect.setAttribute("height", fmt(height))
			placeholderStyle(rect, true)
			group.appendChild(rect)
		}

		return group
	}

	// The item's shadow when it can be drawn: finite, bounded and not fully transparent.
	private shadowAt(shadowIndex: number): Shadow | undefined {
		const shadow: Shadow | undefined = shadowIndex < 0 ? undefined : this.data.shadows[shadowIndex]

		if (shadow === undefined || shadow === null) return undefined

		const { dx, dy, blur } = shadow

		if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(blur)) return undefined
		if (Math.abs(dx) > 4096 || Math.abs(dy) > 4096 || blur < 0 || blur > 1024 || alphaOf(rgbaOf(shadow.color)) === 0) return undefined

		return shadow
	}

	// The user-space filter region around the drawing, wide enough for an offset and blurred copy.
	private shadowRegion(filter: SVGFilterElement, dx: number, dy: number, blur: number): void {
		const width = clamp(this.data.width, 0, MAX_COORD, 0)
		const height = clamp(this.data.height, 0, MAX_COORD, 0)
		// A user-space region: a bounding-box region is empty for straight lines and would hide them.
		const margin = Math.abs(dx) + Math.abs(dy) + blur * 3 + 16

		filter.setAttribute("filterUnits", "userSpaceOnUse")
		filter.setAttribute("x", fmt(-width - margin))
		filter.setAttribute("y", fmt(-height - margin))
		filter.setAttribute("width", fmt(width * 3 + margin * 2))
		filter.setAttribute("height", fmt(height * 3 + margin * 2))
	}

	// A shadow with its own shape (scaled or skewed, Shadow.matrix) under a path or picture item: the item drawn
	// again through that transform, offset in drawing space and filled with the blurred shadow colour, under the
	// item. Undefined when the shadow is a plain offset copy (or its transform cannot be applied).
	private castShadow(shadowIndex: number, f: number, element: SVGElement): SVGElement | undefined {
		const shadow = this.shadowAt(shadowIndex)
		const transform = shadow?.matrix

		if (shadow === undefined || !Array.isArray(transform) || transform.length < 6) return undefined

		for (let k = 0; k < 6; k++) if (!Number.isFinite(transform[k])) return undefined

		const item = matrixOf(this.data.itemFloats, f)
		const inverse = invert(item)

		if (inverse === null) return undefined

		// The element is already placed by the item's matrix: item * shadow * item^-1 turns that into item * shadow.
		const through = multiply(multiply(item, transform), inverse)

		if (!through.every(value => Number.isFinite(value) && Math.abs(value) <= MAX_COORD)) return undefined

		const color = rgbaOf(shadow.color)
		const blur = shadow.blur
		const key = `c${color},${fmt(blur)}`
		let filterId = this.shadowIds.get(key)

		if (filterId === undefined) {
			filterId = this.id("s")

			const filter = this.el("filter")
			const flood = this.el("feFlood")
			const composite = this.el("feComposite")
			const blurred = this.el("feGaussianBlur")

			filter.setAttribute("id", filterId)
			this.shadowRegion(filter, 0, 0, blur)
			flood.setAttribute("flood-color", hex(color))
			flood.setAttribute("flood-opacity", fmt(alphaOf(color)))
			composite.setAttribute("in2", "SourceAlpha")
			composite.setAttribute("operator", "in")
			blurred.setAttribute("stdDeviation", fmt(blur / 2))
			filter.appendChild(flood)
			filter.appendChild(composite)
			filter.appendChild(blurred)
			this.defs().appendChild(filter)
			this.shadowIds.set(key, filterId)
		}

		if (element.id === "") element.setAttribute("id", this.id("o"))

		const group = this.el("g")
		const use = this.el("use")
		const placed = this.matrixAttribute(through)

		// The filter works in the group's space: the offset is in drawing space, the blur unscaled.
		if (shadow.dx !== 0 || shadow.dy !== 0) group.setAttribute("transform", `translate(${fmt(shadow.dx)} ${fmt(shadow.dy)})`)

		group.setAttribute("filter", `url(#${filterId})`)
		use.setAttribute("href", `#${element.id}`)

		if (placed !== "") use.setAttribute("transform", placed)

		group.appendChild(use)

		return group
	}

	private shadow(shadowIndex: number): string | undefined {
		const shadow = this.shadowAt(shadowIndex)

		if (shadow === undefined) return undefined

		const color = rgbaOf(shadow.color)
		const dx = shadow.dx
		const dy = shadow.dy
		const blur = shadow.blur
		const key = `${color},${fmt(dx)},${fmt(dy)},${fmt(blur)}`
		const cached = this.shadowIds.get(key)

		if (cached !== undefined) return cached

		const id = this.id("s")
		const filter = this.el("filter")
		const drop = this.el("feDropShadow")

		filter.setAttribute("id", id)
		this.shadowRegion(filter, dx, dy, blur)
		drop.setAttribute("dx", fmt(dx))
		drop.setAttribute("dy", fmt(dy))
		drop.setAttribute("stdDeviation", fmt(blur / 2))
		drop.setAttribute("flood-color", hex(color))
		drop.setAttribute("flood-opacity", fmt(alphaOf(color)))
		filter.appendChild(drop)
		this.defs().appendChild(filter)
		this.shadowIds.set(key, id)

		return id
	}

	// Positioned text: one run on the item's baseline, each character anchored at its offset when positions
	// are given.
	private glyphItem(text: Extract<DrawingText, { kind: "glyphs" }>, textIndex: number, f: number): SVGElement | undefined {
		const run = text.run

		if (typeof run !== "object" || run === null || typeof run.text !== "string" || run.text === "" || this.runs.left <= 0)
			return undefined

		this.runs.left--

		const element = this.el("text")
		const transform = this.transform(f)
		const characters = Array.from(run.text.slice(0, MAX_GLYPHS * 2)).slice(0, MAX_GLYPHS)
		const positions = text.positions instanceof Float32Array ? text.positions : null

		if (positions !== null && positions.length > 0) {
			let x = ""

			for (let k = 0; k < Math.min(characters.length, positions.length); k++)
				x += k === 0 ? fmt(positions[k] ?? 0) : ` ${fmt(positions[k] ?? 0)}`

			element.setAttribute("x", x)
		} else {
			element.setAttribute("x", "0")
		}

		// Absolutely positioned characters each start a text chunk, so the anchor applies to each of them.
		if (text.anchor === "middle" || text.anchor === "end") element.setAttribute("text-anchor", text.anchor)

		element.setAttribute("y", "0")
		element.setAttributeNS(XML_NS, "xml:space", "preserve")

		if (transform !== "") element.setAttribute("transform", transform)

		element.textContent = characters.join("")
		this.runStyle(element, run, 1, this.family(textIndex, run.font))

		return this.textFill(element, text.fill, f)
	}

	// A text's paint instead of its colour, laid over the item's box; a clamped tile or shaded paint is drawn
	// as an image clipped by the text's own outline. The element to place.
	private textFill(element: SVGElement, fill: number | undefined, f: number): SVGElement {
		const paintIndex = index(fill)

		if (paintIndex < 0) return element

		const [, , width, height] = this.box(f)
		const image = this.imageFill(paintIndex, this.localScale(f), width, height)

		if (image !== undefined) {
			element.removeAttribute("fill-opacity")

			return this.clippedFill(element, element.getAttribute("transform") ?? "", image)
		}

		element.removeAttribute("fill-opacity")
		this.applyPaint(element, "fill", paintIndex, width, height, 0)

		return element
	}

	// The family list to draw a text in: the alias the engine registered for it, else a generic family.
	private family(textIndex: number, font: string): string {
		const resolved = Array.isArray(this.data.textFonts) ? this.data.textFonts[textIndex] : undefined

		return typeof resolved === "string" && FONT_FAMILY.test(resolved) ? resolved : fontFamilyOf(this.data.runFonts, font)
	}

	// Text the renderer lays out in its rectangle: measured greedy wrapping, cut to the height, trimmed,
	// aligned and clipped.
	private blockItem(text: Extract<DrawingText, { kind: "block" }>, textIndex: number, f: number): SVGElement | undefined {
		const run = text.run

		if (typeof run !== "object" || run === null || typeof run.text !== "string" || run.text === "" || this.runs.left <= 0)
			return undefined

		this.runs.left--

		const size = runPx(run, 1)
		const family = this.family(textIndex, run.font)
		const font = `${run.italic === true ? "italic " : ""}${run.bold === true ? 700 : 400} ${fmt(size)}px ${family}`
		const measure = (value: string): number => {
			const measured = this.measureText(value, font)

			return typeof measured === "number" && Number.isFinite(measured) && measured >= 0 ? measured : value.length * size * 0.55
		}
		const width = clamp(text.width, 0, MAX_COORD, 0)
		const height = clamp(text.height, 0, MAX_COORD, 0)
		const lineHeight = clamp(text.lineHeight, 0.01, MAX_COORD, size * 1.2)
		const trimming = typeof text.trimming === "string" ? text.trimming : "none"
		const lines = layoutBlock(
			run.text.slice(0, MAX_GLYPHS),
			width,
			height,
			lineHeight,
			text.wrap === true,
			text.lineLimit === true,
			trimming,
			measure
		)

		if (lines.length === 0) return undefined

		const total = lines.length * lineHeight
		const top = blockTop(text.lineAlign, height, total)
		const anchor = text.align === "middle" ? "middle" : text.align === "end" ? "end" : "start"
		const x = anchor === "middle" ? width / 2 : anchor === "end" ? width : 0
		const rtl = text.rtl === true
		const ascent = clamp(text.ascent, 0, 3, 0.9) * size
		const group = this.el("g")
		const transform = this.transform(f)

		if (transform !== "") group.setAttribute("transform", transform)

		if (text.clip === true && width > 0 && height > 0) {
			const id = this.id("b")
			const clipPath = this.el("clipPath")
			const rect = this.el("rect")

			rect.setAttribute("width", fmt(width))
			rect.setAttribute("height", fmt(height))
			clipPath.setAttribute("id", id)
			clipPath.appendChild(rect)
			this.defs().appendChild(clipPath)
			group.setAttribute("clip-path", `url(#${id})`)
		}

		// Stretched glyphs: each line's natural width scaled so the widest spans the rectangle. The paint stays
		// in the item's box (textLength stretches the glyphs, not the user space).
		const widths = text.stretch === true && width > 0 ? lines.map(measure) : undefined
		const widest = widths === undefined ? 0 : widths.reduce((max, value) => Math.max(max, value), 0)

		for (let k = 0; k < lines.length; k++) {
			const line = this.el("text")
			const natural = widths?.[k] ?? 0

			line.setAttribute("x", fmt(x))
			line.setAttribute("y", fmt(top + k * lineHeight + ascent))
			line.setAttributeNS(XML_NS, "xml:space", "preserve")

			// `align` is a side of the rectangle, text-anchor an end of the text in its direction.
			if (anchor !== (rtl ? "end" : "start")) line.setAttribute("text-anchor", rtl && anchor === "start" ? "end" : anchor)
			if (rtl) line.setAttribute("direction", "rtl")

			if (widest > 0 && natural > 0) {
				line.setAttribute("textLength", fmt((natural * width) / widest))
				line.setAttribute("lengthAdjust", "spacingAndGlyphs")
			}

			line.textContent = lines[k] ?? ""
			this.runStyle(line, run, 1, family)
			group.appendChild(this.textFill(line, text.fill, f))
		}

		return group
	}

	// Rich text wrapped at the text rectangle's width (or a column's), anchored in the box (rotated with the body and
	// its vertical direction).
	private textItem(i: number, f: number): SVGElement | undefined {
		const textIndex = index(this.data.itemInts[i + ItemInt.REF])
		const text: DrawingText | undefined = this.data.texts[textIndex]

		if (text !== undefined && text !== null && text.kind === "glyphs") return this.glyphItem(text, textIndex, f)
		if (text !== undefined && text !== null && text.kind === "block") return this.blockItem(text, textIndex, f)

		// A story is a text box the page layout draws itself.
		if (text === undefined || text === null || text.kind !== "body" || !Array.isArray(text.paragraphs)) return undefined

		const body = text.body

		if (typeof body !== "object" || body === null) return undefined

		const measure = (value: string, run: TextRun, px: number): number => {
			const letter = clamp(run.spacing, -100, 100, 0) * PX_PER_PT * value.length
			const font = `${run.italic === true ? "italic " : ""}${run.caps === "small" ? "small-caps " : ""}${
				run.bold === true ? 700 : 400
			} ${fmt(px)}px ${fontFamilyOf(this.data.runFonts, run.font)}`
			const measured = this.measureText(value, font)

			return (Number.isFinite(measured) && measured >= 0 ? measured : value.length * px * 0.55) + letter
		}
		const box = this.box(f)
		const warped = warpedBody(body, text.paragraphs, text.warp, box, this.runs, measure)

		if (warped === null) return undefined

		const { frame, lines, warp } = warped
		const { rotation, cx, cy, scale } = frame
		const group = this.el("g")
		let transform = this.transform(f)

		if (rotation !== 0) transform += `${transform === "" ? "" : " "}rotate(${fmt(rotation)} ${fmt(cx)} ${fmt(cy)})`
		// The warp's fit is applied to the text first, then the body's rotation and the item's transform.
		if (warp !== undefined) transform += `${transform === "" ? "" : " "}matrix(${warp.map(fmt).join(" ")})`
		if (transform !== "") group.setAttribute("transform", transform)

		// A warped body is fitted to its shape; vertOverflow and horzOverflow clip the unwarped text rectangle.
		const clip = warp === undefined ? frame.clip : undefined
		let holder: SVGGElement | undefined

		for (const { baseline, pieces } of lines) {
			if (pieces.length === 0) continue

			holder ??= clip === undefined ? group : this.clippedText(group, clip)

			// Each piece at its measured place, so the browser's own layout cannot move the wrap.
			const element = this.el("text")

			element.setAttributeNS(XML_NS, "xml:space", "preserve")

			for (const piece of pieces) {
				const run = piece.run
				const span = pieces.length === 1 ? element : this.el("tspan")
				const raise = clamp(run.baseline, -1, 1, 0) * clamp(run.size, 1, 1000, 11) * PX_PER_PT * scale

				span.setAttribute("x", fmt(piece.x))
				span.setAttribute("y", fmt(baseline - raise))

				// An end anchor of right-to-left text is its left edge, where the piece is placed.
				if (piece.rtl === true) {
					span.setAttribute("direction", "rtl")
					span.setAttribute("unicode-bidi", "embed")
					span.setAttribute("text-anchor", "end")
				}

				span.textContent = piece.text
				this.runStyle(span, run, scale)

				if (this.context.ink !== undefined && rgbaOf(run.color) === 0x000000ff) span.style.setProperty("fill", this.context.ink)

				this.runOutline(span, run, scale)

				if (span !== element) element.appendChild(span)
			}

			holder.appendChild(element)
		}

		return holder === undefined ? undefined : group
	}

	// An inner group of `group` clipped to [left, top, right, bottom] in its local space (a body's text clip).
	private clippedText(group: SVGGElement, [left, top, right, bottom]: readonly [number, number, number, number]): SVGGElement {
		const id = this.id("t")
		const clipPath = this.el("clipPath")
		const rect = this.el("rect")
		const inner = this.el("g")

		rect.setAttribute("x", fmt(left))
		rect.setAttribute("y", fmt(top))
		rect.setAttribute("width", fmt(Math.max(0, right - left)))
		rect.setAttribute("height", fmt(Math.max(0, bottom - top)))
		clipPath.setAttribute("id", id)
		clipPath.setAttribute("clipPathUnits", "userSpaceOnUse")
		clipPath.appendChild(rect)
		this.defs().appendChild(clipPath)
		inner.setAttribute("clip-path", `url(#${id})`)
		group.appendChild(inner)

		return inner
	}

	private runStyle(element: SVGElement, run: TextRun, scale: number, family: string = fontFamilyOf(this.data.runFonts, run.font)): void {
		const color = rgbaOf(run.color)
		const alpha = alphaOf(color)
		const spacing = clamp(run.spacing, -100, 100, 0) * PX_PER_PT
		const underline = typeof run.underline === "string" && run.underline !== "none"
		const strike = run.strike === "sngStrike" || run.strike === "dblStrike"

		element.setAttribute("font-size", fmt(runPx(run, scale)))
		element.setAttribute("font-family", family)

		// A transparent run (an outline-only one) fills nothing.
		if (alpha === 0) element.setAttribute("fill", "none")
		else element.setAttribute("fill", hex(color))

		if (alpha > 0 && alpha < 1) element.setAttribute("fill-opacity", fmt(alpha))
		if (run.bold === true) element.setAttribute("font-weight", "bold")
		if (run.italic === true) element.setAttribute("font-style", "italic")
		if (run.caps === "small") element.setAttribute("font-variant", "small-caps")
		if (spacing !== 0) element.setAttribute("letter-spacing", fmt(spacing))
		if (underline || strike)
			element.setAttribute(
				"text-decoration",
				underline && strike ? "underline line-through" : underline ? "underline" : "line-through"
			)
	}

	// A run's glyph outline (a:rPr a:ln) stroked over its fill, as the canvas and PDF painters draw it; `scale` is the
	// autofit scale.
	private runOutline(element: SVGElement, run: TextRun, scale: number): void {
		const outline = run.outline

		if (typeof outline !== "object" || outline === null) return

		const color = rgbaOf(outline.color)

		if ((color & 255) === 0) return

		setColor(element, "stroke", color)
		element.setAttribute("stroke-width", fmt(Math.max(0.1, clamp(outline.width, 0, 100, 0.75) * PX_PER_PT * scale)))
		element.setAttribute("stroke-linejoin", "round")
	}
}

// The compositing of an item drawn with a raster operation (metafile blits).
function blendMode(flags: number): "multiply" | "lighten" | "difference" | undefined {
	switch (flags & ItemFlag.BLEND_MASK) {
		case ItemFlag.BLEND_MULTIPLY:
			return "multiply"
		case ItemFlag.BLEND_LIGHTEN:
			return "lighten"
		case ItemFlag.BLEND_DIFFERENCE:
			return "difference"
		default:
			return undefined
	}
}

function setColor(element: SVGElement, slot: PaintSlot, color: number): void {
	const alpha = alphaOf(color)

	element.setAttribute(slot, hex(color))

	if (alpha < 1) element.setAttribute(`${slot}-opacity`, fmt(alpha))
}

// Themeable through CSS custom properties on the page.
function placeholderStyle(element: SVGElement, filled: boolean): void {
	if (filled) element.style.setProperty("fill", "var(--fo-placeholder-fill, #f1f1f1)")

	element.style.setProperty("stroke", "var(--fo-placeholder-stroke, #c8c8c8)")
	element.setAttribute("stroke-width", "1")
	element.setAttribute("vector-effect", "non-scaling-stroke")
}

// The explicit tile a picture fill draws: its own, or an implicit tile placed in a plane (its matrix) stretched once
// over the `width` x `height` box there, as the canvas and PDF painters draw it. Undefined when the picture is drawn stretched.
function explicitTile(paint: Extract<Paint, { kind: "image" }>, width: number, height: number): ImageTile | undefined {
	const tile = paint.tile

	if (tile === undefined || tile === null) return undefined
	if (tile.width !== undefined) return tile
	if (!Array.isArray(tile.matrix)) return undefined

	const [left, top, right, bottom] = insetOf(paint.stretch, -10, 1)
	const tileWidth = width * (1 - left - right)
	const tileHeight = height * (1 - top - bottom)

	if (!(tileWidth > 0 && tileHeight > 0)) return undefined

	return {
		...tile,
		flip: "none",
		width: tileWidth,
		height: tileHeight,
		matrix: multiply(tile.matrix, [1, 0, 0, 1, width * left, height * top]),
		clamp: true
	}
}

export function paintDrawing(data: DrawingData, context: DrawingPaintContext): SVGSVGElement {
	const painter = new Painter(data, context)

	painter.paint()

	return painter.root
}

// Every image the drawing shows (picture fills and image items, hidden items skipped), once per part, so the
// caller can load media before painting.
export function drawingImages(data: DrawingData): DrawingImage[] {
	const ints = data.itemInts
	const count = Math.min(index(data.itemCount) < 0 ? 0 : data.itemCount, MAX_ITEMS, Math.floor(ints.length / ITEM_INTS))
	const seen = new Set<string>()
	const out: DrawingImage[] = []
	const add = (imageIndex: number): void => {
		const image = imageIndex < 0 ? undefined : data.images[imageIndex]

		if (image === undefined || image === null) return

		const key = image.svgPartName ?? image.partName

		if (typeof key !== "string" || seen.has(key)) return

		seen.add(key)
		out.push(image)
	}
	const addPaint = (paintIndex: number): void => {
		const paint = paintIndex < 0 ? undefined : data.paints[paintIndex]

		if (paint !== undefined && paint !== null && paint.kind === "image") add(index(paint.image))
	}

	for (let item = 0; item < count; item++) {
		const i = item * ITEM_INTS

		if (((ints[i + ItemInt.FLAGS] ?? 0) & ItemFlag.HIDDEN) !== 0) continue

		switch (ints[i + ItemInt.KIND]) {
			case ItemKind.PATH: {
				addPaint(index(ints[i + ItemInt.FILL]))

				const stroke = data.strokes[index(ints[i + ItemInt.STROKE])]

				if (stroke !== undefined && stroke !== null) addPaint(index(stroke.paint))

				break
			}
			case ItemKind.IMAGE:
				add(index(ints[i + ItemInt.REF]))
				break
			case ItemKind.TEXT: {
				// A text's own paint (a picture or texture fill: VML word art) is drawn instead of its colour.
				const textIndex = index(ints[i + ItemInt.REF])
				const text = textIndex < 0 || !Array.isArray(data.texts) ? undefined : data.texts[textIndex]

				if (text !== undefined && text !== null && (text.kind === "glyphs" || text.kind === "block")) addPaint(index(text.fill))

				break
			}
			default:
				break
		}
	}

	return out
}

// The MIME type an image is shown as through <image>/<img> (an SVG there runs no script), or "" when it
// cannot be shown natively. An SVG rendition, when there is one, is what the caller loads.
// Raster formats a drawing may carry inline (bitmaps of a metafile); anything else is not shown.
export function inlineImageMime(image: DrawingImage): string | undefined {
	if (!(image.bytes instanceof Uint8Array) || image.partName !== undefined) return undefined

	switch (image.format) {
		case "png":
		case "jpeg":
		case "gif":
		case "bmp":
			return imageMime(image)
		default:
			return undefined
	}
}

// Object URLs for the bitmaps a drawing carries inline (a metafile's), by image: one per encoded bitmap, so entries
// that differ only in crop or effects share their bytes. `create` makes one (undefined: that bitmap shows nothing).
export function inlineImageUrls(
	data: DrawingData,
	create: (bytes: Uint8Array, type: string) => string | undefined
): Map<DrawingImage, string> {
	const inline = new Map<DrawingImage, string>()
	const byBytes = new Map<Uint8Array, string>()

	for (const image of Array.isArray(data.images) ? data.images : []) {
		const type = image === null || typeof image !== "object" ? undefined : inlineImageMime(image)

		if (type === undefined || image.bytes === undefined || inline.has(image)) continue

		let url = byBytes.get(image.bytes)

		if (url === undefined) {
			url = create(image.bytes, type)

			if (url === undefined) continue

			byBytes.set(image.bytes, url)
		}

		inline.set(image, url)
	}

	return inline
}

export function imageMime(image: DrawingImage): string {
	if (typeof image.svgPartName === "string") return "image/svg+xml"

	switch (image.format) {
		case "png":
			return "image/png"
		case "jpeg":
			return "image/jpeg"
		case "gif":
			return "image/gif"
		case "bmp":
			return "image/bmp"
		case "webp":
			return "image/webp"
		case "svg":
			return "image/svg+xml"
		default:
			return ""
	}
}
