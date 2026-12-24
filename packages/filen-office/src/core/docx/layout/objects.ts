import type { TextWarp } from "../../drawingml/displayList"
import { drawingReader } from "../../drawingml/reader"
import { readWarp, warpApproximated } from "../../drawingml/warp"
import type { DocxModel } from "../model/document"
import type { AnchorPosition, DrawingInfo, VmlInfo, WrapType } from "../model/drawings"
import { Item, RevisionView } from "../model/kinds"
import { Ns } from "../model/namespaces"
import type { StoryPart } from "../model/part"
import type { PictureBullet } from "../numbering/numbering"
import {
	VML_RELATIVE_FROM_H,
	VML_RELATIVE_FROM_V,
	isTrue,
	lengthPx,
	parseStyle,
	vmlFrame,
	vmlTextFlow,
	type VmlWrapSide
} from "../../vml/index"
import { ommlToMathTree, type MathElement, type OmmlRevisionView } from "../../math/index"
import { ref } from "./edits"
import { ALL_REVISION_MARKS, revisionMarked, sameRevisionMarks, type RevisionMarks } from "./styles"
import { mathBox } from "./math"
import { verticalTurn } from "./turns"
import { emu, points } from "./units"

// Everything layout places as a box: drawings, VML, equations and note separators. Drawing content is
// painted by the drawing layer; layout only needs sizes and positions, which an ObjectSizer can refine.

export const ObjectKind = {
	DRAWING: 1,
	VML: 2,
	// OMML (m:oMath, m:oMathPara), laid out as a box until the math layer measures it.
	MATH: 3,
	// The footnote separator line and the continuation separator line.
	SEPARATOR: 4,
	CONTINUATION_SEPARATOR: 5,
	// A legacy form check box (FORMCHECKBOX) as Word draws it: a square, crossed when checked (index 1).
	CHECKBOX: 6,
	// A list marker's picture (w:numPicBullet), drawn in place of its text.
	PICTURE_BULLET: 7
} as const

export type ObjectKind = (typeof ObjectKind)[keyof typeof ObjectKind]

export interface ObjectSize {
	// px; ascent is the part above the baseline for inline placement (default: all of the height).
	readonly width: number
	readonly height: number
	readonly ascent?: number
}

// What an ObjectSizer is asked about.
export interface ObjectRef {
	readonly kind: ObjectKind
	readonly part: StoryPart
	readonly item: number
	readonly drawing: DrawingInfo | undefined
	readonly vml: VmlInfo | undefined
	// The font size (px) of the run holding the object, for equations.
	readonly fontSize: number
}

// A hook for the drawing and math layers: return a size to override the model's extents, or undefined.
export interface ObjectSizer {
	size(object: ObjectRef): ObjectSize | undefined
}

// Where an anchored object goes (wp:anchor, or VML position:absolute), in px.
export interface FloatSpec {
	readonly horizontalFrom: string
	readonly horizontalAlign: string | undefined
	readonly horizontalOffset: number
	readonly verticalFrom: string
	readonly verticalAlign: string | undefined
	readonly verticalOffset: number
	readonly wrap: WrapType
	readonly wrapText: string
	readonly behindDoc: boolean
	readonly allowOverlap: boolean
	readonly layoutInCell: boolean
	readonly distTop: number
	readonly distBottom: number
	readonly distLeft: number
	readonly distRight: number
	readonly zOrder: number
	// wp:wrapPolygon of tight and through wrapping: x, y pairs as fractions of the object's size.
	readonly polygon?: readonly number[] | undefined
}

// Objects by id, one per model item.
export class ObjectTable {
	count = 0
	readonly kinds: ObjectKind[] = []
	readonly parts: number[] = []
	readonly items: number[] = []
	// Index into model.drawings or model.vml; an equation holding tracked changes, the revision view it shows; -1 otherwise.
	readonly indices: number[] = []
	readonly widths: number[] = []
	readonly heights: number[] = []
	// Part above the baseline when inline.
	readonly ascents: number[] = []
	// Present for anchored objects.
	readonly floats: (FloatSpec | undefined)[] = []
	// Text box stories inside, in order.
	readonly textboxes: (readonly number[] | undefined)[] = []
	// Insets of a text box (left, top, right, bottom px).
	readonly insets: (readonly number[] | undefined)[] = []
	// How a text box's text runs (wps:bodyPr@vert, ST_TextVerticalType), undefined for horizontal text.
	readonly verticals: (string | undefined)[] = []
	// A text box's WordArt warp (wps:bodyPr a:prstTxWarp), undefined for none.
	readonly warps: (TextWarp | undefined)[] = []
	// Equations measured while a font was still loading: measured again once fonts are in.
	readonly provisional = new Set<number>()
	// What each equation was measured with: its font size, and the width of MATH_PROBE in its font.
	private readonly measured = new Map<number, { readonly fontSize: number; readonly probe: number }>()
	private readonly byItem = new Map<number, number>()
	// Ids by part, in order, until the part is released.
	private readonly byPart = new Map<number, number[]>()

	// Equations holding tracked changes, by item and revision view: each view shows them otherwise.
	private readonly byView = new Map<number, number>()
	// The marks such an equation in the Markup view shows (absent: every change marked).
	private readonly markups = new Map<number, RevisionMarks>()
	// Such an equation's Markup view objects by item, one per set of marks met (a set met again reuses its object).
	private readonly byMarkup = new Map<number, number[]>()

	// Objects of no item (note separators, check boxes) by what they look like (`key`): one id each, whichever engine
	// lays them out (`make` adds the object when there is none yet).
	private readonly byLook = new Map<number, number>()
	// Picture bullets by definition and height (px * 8): one id each.
	private readonly byBullet = new WeakMap<PictureBullet, Map<number, number>>()
	// The picture bullet each PICTURE_BULLET object draws.
	readonly bullets = new Map<number, PictureBullet>()

	idOfLook(key: number, make: () => number): number {
		let id = this.byLook.get(key)

		if (id === undefined) {
			id = make()
			this.byLook.set(key, id)
		}

		return id
	}

	// The object drawing `bullet` `height` px tall (`width` px wide), added on first use.
	idOfBullet(bullet: PictureBullet, width: number, height: number): number {
		let sizes = this.byBullet.get(bullet)

		if (sizes === undefined) {
			sizes = new Map()
			this.byBullet.set(bullet, sizes)
		}

		const key = Math.round(height * 8)
		let id = sizes.get(key)

		if (id === undefined) {
			id = this.add(ObjectKind.PICTURE_BULLET, -1, -1, bullet.id, width, height, height, undefined, undefined, undefined)
			this.bullets.set(id, bullet)
			sizes.set(key, id)
		}

		return id
	}

	idOf(part: number, item: number): number {
		return this.byItem.get(ref(part, item)) ?? -1
	}

	// The equation at `item` as revision view `view` shows it (its index is the view), or -1.
	viewIdOf(part: number, item: number, view: RevisionView): number {
		return this.byView.get(ref(part, item) * 4 + view) ?? -1
	}

	setViewId(part: number, item: number, view: RevisionView, id: number): void {
		this.byView.set(ref(part, item) * 4 + view, id)
	}

	// The equation at `item` as the Markup view shows it with `marks`, or -1.
	markupIdOf(part: number, item: number, marks: RevisionMarks): number {
		return this.byMarkup.get(ref(part, item))?.find(id => sameRevisionMarks(this.equationMarks(id), marks)) ?? -1
	}

	// Whether equation `id` was measured in the font asked for now. While fonts load only the size is compared: the
	// widths of stand-ins say nothing.
	measuredIn(id: number, fontSize: number, probe: number): boolean {
		const measured = this.measured.get(id)

		return measured?.fontSize === fontSize && (measured.probe === probe || this.provisional.has(id))
	}

	setMeasured(id: number, fontSize: number, probe: number): void {
		this.measured.set(id, { fontSize, probe })
	}

	// The changes equation `id` marks (in the Markup view).
	equationMarks(id: number): RevisionMarks {
		return this.markups.get(id) ?? ALL_REVISION_MARKS
	}

	// Equation `id` is the Markup view of its item with `marks`, in place of the one there was.
	setEquationMarks(id: number, marks: RevisionMarks): void {
		if (sameRevisionMarks(marks, ALL_REVISION_MARKS)) this.markups.delete(id)
		else this.markups.set(id, marks)

		const key = ref(this.parts[id] ?? -1, this.items[id] ?? -1)
		const ids = this.byMarkup.get(key)

		if (ids === undefined) {
			this.byMarkup.set(key, [id])

			return
		}

		const before = ids.findIndex(other => sameRevisionMarks(this.equationMarks(other), marks))

		if (before < 0) ids.push(id)
		else ids[before] = id
	}

	add(
		kind: ObjectKind,
		part: number,
		item: number,
		index: number,
		width: number,
		height: number,
		ascent: number,
		float: FloatSpec | undefined,
		textboxes: readonly number[] | undefined,
		insets: readonly number[] | undefined,
		vertical?: string,
		warp?: TextWarp
	): number {
		const id = this.count++

		this.kinds.push(kind)
		this.parts.push(part)
		this.items.push(item)
		this.indices.push(index)
		this.widths.push(width)
		this.heights.push(height)
		this.ascents.push(ascent)
		this.floats.push(float)
		this.textboxes.push(textboxes)
		this.insets.push(insets)
		this.verticals.push(vertical)
		this.warps.push(warp)

		if (item >= 0) this.byItem.set(ref(part, item), id)

		const ids = this.byPart.get(part)

		if (ids === undefined) this.byPart.set(part, [id])
		else ids.push(id)

		return id
	}

	// Lets go of what the objects of each part `gone` tells (an overlay part dropped, which no page shows): their
	// ids stay with their kind and sizes (events and the pages number objects by id, never reusing one), the
	// lookups by item and their anchoring, text box stories and insets go.
	release(gone: (part: number) => boolean): void {
		for (const [part, ids] of this.byPart) {
			if (!gone(part)) continue

			for (const id of ids) {
				const key = ref(part, this.items[id] ?? -1)

				if (this.byItem.get(key) === id) this.byItem.delete(key)

				for (let view = 0; view < 4; view++) if (this.byView.get(key * 4 + view) === id) this.byView.delete(key * 4 + view)

				this.byMarkup.delete(key)

				this.floats[id] = undefined
				this.textboxes[id] = undefined
				this.insets[id] = undefined
				this.warps[id] = undefined
				this.provisional.delete(id)
				this.markups.delete(id)
				this.measured.delete(id)
			}

			this.byPart.delete(part)
		}
	}

	// The name text box `id`'s warp is reported under where it is drawn only approximately: sideways text (drawn
	// straight), an unknown preset, or one affine map fitted to curved or non-parallel paths; undefined for none.
	warpApproximation(id: number): string | undefined {
		const warp = this.warps[id]

		if (warp === undefined) return undefined

		const insets = this.insets[id]
		const width = (this.widths[id] ?? 0) - (insets?.[0] ?? 0) - (insets?.[2] ?? 0)
		const height = (this.heights[id] ?? 0) - (insets?.[1] ?? 0) - (insets?.[3] ?? 0)

		return verticalTurn(this.verticals[id]) !== 0 || warpApproximated(warp, width, height) ? `prstTxWarp:${warp.preset}` : undefined
	}

	// The parts holding objects not released.
	heldParts(): IterableIterator<number> {
		return this.byPart.keys()
	}
}

function position(position: AnchorPosition | undefined, horizontal: boolean): { from: string; align: string | undefined; offset: number } {
	return {
		from: position?.relativeFrom ?? (horizontal ? "column" : "paragraph"),
		align: position?.align,
		offset: emu(position?.offset ?? 0)
	}
}

// Word's wrap polygon coordinates: 21600 spans the object.
const POLYGON_UNITS = 21600

// The wrap polygon of a tight or through wrapping anchor, normalized; undefined without one.
function wrapPolygon(part: StoryPart, frame: number): number[] | undefined {
	const reader = part.reader
	const document = part.document
	const wrap = Math.max(reader.child(frame, Ns.WP, "wrapTight"), reader.child(frame, Ns.WP, "wrapThrough"))
	const polygon = wrap < 0 ? -1 : reader.child(wrap, Ns.WP, "wrapPolygon")

	if (polygon < 0) return undefined

	const points: number[] = []

	for (let child = document.firstChildElement(polygon); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "start" || local === "lineTo")
			points.push(reader.int(child, Ns.None, "x", 0) / POLYGON_UNITS, reader.int(child, Ns.None, "y", 0) / POLYGON_UNITS)
	}

	return points.length >= 6 ? points : undefined
}

function drawingFloat(drawing: DrawingInfo, part: StoryPart): FloatSpec | undefined {
	const anchor = drawing.anchor

	if (anchor === undefined) return undefined

	const polygon = anchor.wrap === "tight" || anchor.wrap === "through" ? wrapPolygon(part, drawing.frame) : undefined

	if (anchor.simplePos) {
		return {
			horizontalFrom: "page",
			horizontalAlign: undefined,
			horizontalOffset: emu(anchor.simpleX),
			verticalFrom: "page",
			verticalAlign: undefined,
			verticalOffset: emu(anchor.simpleY),
			wrap: anchor.wrap,
			wrapText: anchor.wrapText ?? "bothSides",
			behindDoc: anchor.behindDoc,
			allowOverlap: anchor.allowOverlap,
			layoutInCell: anchor.layoutInCell,
			distTop: emu(drawing.distTop),
			distBottom: emu(drawing.distBottom),
			distLeft: emu(drawing.distLeft),
			distRight: emu(drawing.distRight),
			zOrder: anchor.relativeHeight,
			polygon
		}
	}

	const h = position(anchor.horizontal, true)
	const v = position(anchor.vertical, false)

	return {
		horizontalFrom: h.from,
		horizontalAlign: h.align,
		horizontalOffset: h.offset,
		verticalFrom: v.from,
		verticalAlign: v.align,
		verticalOffset: v.offset,
		wrap: anchor.wrap,
		wrapText: anchor.wrapText ?? "bothSides",
		behindDoc: anchor.behindDoc,
		allowOverlap: anchor.allowOverlap,
		layoutInCell: anchor.layoutInCell,
		distTop: emu(drawing.distTop),
		distBottom: emu(drawing.distBottom),
		distLeft: emu(drawing.distLeft),
		distRight: emu(drawing.distRight),
		zOrder: anchor.relativeHeight,
		polygon
	}
}

const VML_WRAPS: Readonly<Record<string, WrapType>> = {
	square: "square",
	tight: "tight",
	through: "through",
	topAndBottom: "topAndBottom",
	none: "none"
}

// w10:wrap@side as wp:anchor wrapping names it.
const VML_WRAP_SIDES: ReadonlyMap<string, string> = new Map<VmlWrapSide, string>([
	["both", "bothSides"],
	["left", "left"],
	["right", "right"],
	["largest", "largest"]
])

function vmlStyle(part: StoryPart, vml: VmlInfo): ReadonlyMap<string, string> {
	return parseStyle(vml.shape < 0 ? undefined : part.reader.attr(vml.shape, Ns.None, "style"))
}

// How the text of the first text box in the VML at `item` sits in its shape: insets as ObjectTable holds them, and the
// way it runs, undefined for horizontal text.
function vmlTextbox(part: StoryPart, item: number): { readonly insets: number[]; readonly vertical: string | undefined } {
	let box = item + 1

	while (box < part.end(item) && part.kinds[box] !== Item.Textbox) box = part.end(box)

	const textbox = box < part.end(item) ? part.document.parent(part.node(box)) : -1
	const { insets, vertical } = vmlTextFlow(drawingReader(part.document, part.reader.namespaces), textbox)

	return {
		insets: [insets.left, insets.top, insets.right, insets.bottom],
		vertical: vertical === "horz" ? undefined : vertical
	}
}

export function textboxStories(model: DocxModel, part: StoryPart, item: number): number[] | undefined {
	let out: number[] | undefined

	for (let child = item + 1; child < part.end(item); child = part.end(child)) {
		if (part.kinds[child] !== Item.Textbox) continue

		const story = model.storyOf(part, child)

		if (story !== undefined) (out ??= []).push(story.index)
	}

	return out
}

// wps:bodyPr insets (EMU; defaults 0.1 in left and right, 0.05 in top and bottom).
function drawingInsets(part: StoryPart, drawing: DrawingInfo): number[] {
	const reader = part.reader
	const bodyPr = drawing.graphicData < 0 ? -1 : reader.descendant(drawing.graphicData, Ns.Wps, "bodyPr")
	const inset = (name: string, fallback: number): number => emu(bodyPr < 0 ? fallback : reader.int(bodyPr, Ns.None, name, fallback))

	return [inset("lIns", 91440), inset("tIns", 45720), inset("rIns", 91440), inset("bIns", 45720)]
}

// The text box's WordArt warp (wps:bodyPr a:prstTxWarp, ECMA-376 §20.1.9.19), undefined for none.
function drawingWarp(part: StoryPart, drawing: DrawingInfo): TextWarp | undefined {
	const bodyPr = drawing.graphicData < 0 ? -1 : part.reader.descendant(drawing.graphicData, Ns.Wps, "bodyPr")

	return bodyPr < 0 ? undefined : readWarp(drawingReader(part.document, part.reader.namespaces), bodyPr)
}

// wps:bodyPr@vert (ST_TextVerticalType, ECMA-376 §20.1.10.83): how the text box's text runs, undefined for "horz".
function drawingVertical(part: StoryPart, drawing: DrawingInfo): string | undefined {
	const reader = part.reader
	const bodyPr = drawing.graphicData < 0 ? -1 : reader.descendant(drawing.graphicData, Ns.Wps, "bodyPr")
	const value = bodyPr < 0 ? undefined : reader.attr(bodyPr, Ns.None, "vert")

	return value === undefined || value === "horz" ? undefined : value
}

const VIEW_NAMES: Readonly<Record<RevisionView, OmmlRevisionView["view"]>> = {
	[RevisionView.Markup]: "markup",
	[RevisionView.Final]: "final",
	[RevisionView.Original]: "original"
}

// How revision view `view` shows tracked changes inside equations; `marks`: those the Markup view marks.
export function equationView(view: RevisionView, marks?: RevisionMarks): OmmlRevisionView {
	return view !== RevisionView.Markup || marks === undefined || sameRevisionMarks(marks, ALL_REVISION_MARKS)
		? { view: VIEW_NAMES[view] }
		: { view: VIEW_NAMES[view], marked: name => revisionMarked(marks, name) }
}

const W_CHANGES: ReadonlySet<string> = new Set(["ins", "del", "moveFrom", "moveTo"])
const trackedEquations = new WeakMap<StoryPart, Map<number, boolean>>()

// Whether the equation at `item` holds tracked changes (w:ins / w:del anywhere in it); read once per item.
export function equationTracked(part: StoryPart, item: number): boolean {
	let known = trackedEquations.get(part)

	if (known === undefined) {
		known = new Map()
		trackedEquations.set(part, known)
	}

	let tracked = known.get(item)

	if (tracked !== undefined) return tracked

	const document = part.document
	const reader = part.reader
	// Iterative: an equation may nest deeper than the stack goes.
	const visit = (root: number): boolean => {
		const stack = [root]

		for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
			for (let child = document.firstChildElement(next); child >= 0; child = document.nextSiblingElement(child)) {
				if (reader.group(child) === Ns.W && W_CHANGES.has(document.localName(child))) return true

				stack.push(child)
			}
		}

		return false
	}

	tracked = visit(part.node(item))
	known.set(item, tracked)

	return tracked
}

const equationAuthorLists = new WeakMap<StoryPart, readonly string[]>()

// The authors of the tracked changes inside a part's equations, in document order (read once per part): reviewers
// are numbered from the model (styles.ts revisionAuthors), so the colour of one who changed only equations is the
// same wherever it is drawn.
export function equationAuthors(part: StoryPart): readonly string[] {
	let found = equationAuthorLists.get(part)

	if (found !== undefined) return found

	const out: string[] = []
	const document = part.document
	const reader = part.reader
	// In document order, iteratively: an equation may nest deeper than the stack goes.
	const visit = (root: number): void => {
		const stack = [root]

		for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
			const children: number[] = []

			for (let child = document.firstChildElement(next); child >= 0; child = document.nextSiblingElement(child)) {
				if (reader.group(child) === Ns.W && W_CHANGES.has(document.localName(child))) {
					const author = reader.attr(child, Ns.W, "author")

					if (author !== undefined) out.push(author)
				}

				children.push(child)
			}

			for (let k = children.length - 1; k >= 0; k--) stack.push(children[k] ?? -1)
		}
	}

	for (let item = 0; item < part.kinds.length; item++) {
		const kind = part.kinds[item]

		if ((kind === Item.Math || kind === Item.MathParagraph) && equationTracked(part, item)) visit(part.node(item))
	}

	found = out
	equationAuthorLists.set(part, found)

	return found
}

// An equation's size from its MathML tree, its text measured in the run's font; for a tree that cannot be
// built, its text one and a half lines high. `view`: how its tracked changes show.
function equationSize(
	part: StoryPart,
	item: number,
	display: boolean,
	fontSize: number,
	measureText: (text: string) => number,
	view: OmmlRevisionView | undefined
): ObjectSize {
	const node = part.node(item)
	let tree: MathElement | undefined

	try {
		tree = ommlToMathTree(part.document, node, {
			namespaces: part.reader.namespaces,
			...(view === undefined ? {} : { revisions: view })
		})
	} catch {
		tree = undefined
	}

	if (tree === undefined) {
		const height = fontSize * 1.5

		return { width: measureText(part.document.textContent(node)), height, ascent: height * 0.75 }
	}

	const box = mathBox(tree, fontSize, display, (text, size) => (fontSize > 0 ? (measureText(text) * size) / fontSize : 0))

	return { width: box.width, height: box.ascent + box.descent, ascent: box.ascent }
}

// The width (px) an inline drawing or VML object at `item` takes on its line, its effect extent included, as objectAt
// sizes it without a sizer; 0 for a floating, hidden or unknown one. Registers nothing.
export function inlineObjectWidth(model: DocxModel, part: StoryPart, item: number): number {
	const kind = part.kinds[item]

	if (kind === Item.Drawing) {
		const drawing = model.drawings[part.aux[item] ?? -1]

		if (drawing === undefined || drawing.hidden || drawingFloat(drawing, part) !== undefined) return 0

		return emu(drawing.width + drawing.effectLeft + drawing.effectRight)
	}

	if (kind !== Item.VmlPicture && kind !== Item.EmbeddedObject) return 0

	const vml = model.vml[part.aux[item] ?? -1]

	if (vml === undefined) return 0

	const style = vmlStyle(part, vml)

	if (style.get("visibility") === "hidden" || style.get("display") === "none" || style.get("position") === "absolute") return 0

	return vml.shape < 0 ? 0 : vmlFrame(drawingReader(part.document, part.reader.namespaces), vml.shape, style).w
}

// Text whose width tells the fonts equations are measured in apart (family, weight, scaling).
const MATH_PROBE = "Mix=0"

export interface PlacedObject {
	readonly id: number
	readonly width: number
	readonly height: number
	readonly ascent: number
	readonly anchored: boolean
}

// Registers (once) and sizes the drawing, VML or equation at `item`. `fontsMissing`: fonts are still loading,
// so an equation measured now is measured again later. An equation holding tracked changes is an object per
// revision view `view` (each shows it otherwise; the object's index is the view), and in the Markup view one per
// set of `marks` it shows (a set shown before: that set's object again). An equation whose font changed since (a style
// was modified) becomes a new object: renderers keep content by id.
export function objectAt(
	model: DocxModel,
	table: ObjectTable,
	sizer: ObjectSizer | undefined,
	part: StoryPart,
	item: number,
	fontSize: number,
	measureText: (text: string) => number,
	fontsMissing: boolean,
	view: RevisionView = RevisionView.Final,
	marks: RevisionMarks = ALL_REVISION_MARKS
): PlacedObject | undefined {
	const kind = part.kinds[item]
	const equation = kind === Item.Math || kind === Item.MathParagraph
	const tracked = equation && equationTracked(part, item)
	const markup = tracked && view === RevisionView.Markup
	const known = markup
		? table.markupIdOf(part.index, item, marks)
		: tracked
			? table.viewIdOf(part.index, item, view)
			: table.idOf(part.index, item)
	const probe = equation ? measureText(MATH_PROBE) : 0
	const existing = equation && known >= 0 && !table.measuredIn(known, fontSize, probe) ? -1 : known

	if (existing >= 0 && (fontsMissing || !table.provisional.has(existing))) {
		return {
			id: existing,
			width: table.widths[existing] ?? 0,
			height: table.heights[existing] ?? 0,
			ascent: table.ascents[existing] ?? 0,
			anchored: table.floats[existing] !== undefined
		}
	}

	if (kind === Item.Drawing) {
		const drawing = model.drawings[part.aux[item] ?? -1]

		if (drawing === undefined || drawing.hidden) return undefined

		const float = drawingFloat(drawing, part)
		const anchored = float !== undefined
		const custom = sizer?.size({ kind: ObjectKind.DRAWING, part, item, drawing, vml: undefined, fontSize })
		// Inline objects take their effect extent too (shadows and glow push the text away).
		const width = custom?.width ?? emu(drawing.width + (anchored ? 0 : drawing.effectLeft + drawing.effectRight))
		const height = custom?.height ?? emu(drawing.height + (anchored ? 0 : drawing.effectTop + drawing.effectBottom))
		const textboxes = drawing.textboxes > 0 ? textboxStories(model, part, item) : undefined
		const id = table.add(
			ObjectKind.DRAWING,
			part.index,
			item,
			drawing.index,
			width,
			height,
			custom?.ascent ?? height,
			float,
			textboxes,
			textboxes === undefined ? undefined : drawingInsets(part, drawing),
			textboxes === undefined ? undefined : drawingVertical(part, drawing),
			textboxes === undefined ? undefined : drawingWarp(part, drawing)
		)

		return { id, width, height, ascent: custom?.ascent ?? height, anchored }
	}

	if (kind === Item.VmlPicture || kind === Item.EmbeddedObject) {
		const vml = model.vml[part.aux[item] ?? -1]

		if (vml === undefined) return undefined

		const reader = part.reader
		const style = vmlStyle(part, vml)

		if (style.get("visibility") === "hidden" || style.get("display") === "none") return undefined

		const custom = sizer?.size({ kind: ObjectKind.VML, part, item, drawing: undefined, vml, fontSize })
		const frame = vml.shape < 0 ? undefined : vmlFrame(drawingReader(part.document, reader.namespaces), vml.shape, style)
		const width = custom?.width ?? frame?.w ?? 0
		const height = custom?.height ?? frame?.h ?? 0
		let float: FloatSpec | undefined

		if (style.get("position") === "absolute") {
			const wrapNode = vml.shape < 0 ? -1 : reader.child(vml.shape, Ns.W10, "wrap")
			const wrapType = wrapNode < 0 ? undefined : reader.attr(wrapNode, Ns.None, "type")
			const wrapSide = wrapNode < 0 ? undefined : reader.attr(wrapNode, Ns.None, "side")
			const z = Number(style.get("z-index") ?? "0")

			float = {
				horizontalFrom: VML_RELATIVE_FROM_H.get(style.get("mso-position-horizontal-relative") ?? "") ?? "column",
				horizontalAlign: style.get("mso-position-horizontal"),
				horizontalOffset: lengthPx(style.get("margin-left") ?? style.get("left"), 0) + (frame?.x ?? 0),
				verticalFrom: VML_RELATIVE_FROM_V.get(style.get("mso-position-vertical-relative") ?? "") ?? "paragraph",
				verticalAlign: style.get("mso-position-vertical"),
				verticalOffset: lengthPx(style.get("margin-top") ?? style.get("top"), 0) + (frame?.y ?? 0),
				wrap: wrapType === undefined ? "none" : (VML_WRAPS[wrapType] ?? "square"),
				wrapText: VML_WRAP_SIDES.get(wrapSide ?? "") ?? "bothSides",
				behindDoc: Number.isFinite(z) && z < 0,
				allowOverlap: true,
				layoutInCell: vml.shape < 0 || isTrue(reader.attr(vml.shape, Ns.O, "allowincell"), true),
				distTop: lengthPx(style.get("mso-wrap-distance-top"), 0),
				distBottom: lengthPx(style.get("mso-wrap-distance-bottom"), 0),
				distLeft: lengthPx(style.get("mso-wrap-distance-left"), points(9)),
				distRight: lengthPx(style.get("mso-wrap-distance-right"), points(9)),
				zOrder: Number.isFinite(z) ? z : 0
			}
		}

		const textboxes = vml.textboxes > 0 ? textboxStories(model, part, item) : undefined
		const text = textboxes === undefined ? undefined : vmlTextbox(part, item)
		const id = table.add(
			ObjectKind.VML,
			part.index,
			item,
			vml.index,
			width,
			height,
			custom?.ascent ?? height,
			float,
			textboxes,
			text?.insets,
			text?.vertical
		)

		return { id, width, height, ascent: custom?.ascent ?? height, anchored: float !== undefined }
	}

	if (equation) {
		const custom = sizer?.size({ kind: ObjectKind.MATH, part, item, drawing: undefined, vml: undefined, fontSize })
		const estimated =
			custom === undefined
				? equationSize(
						part,
						item,
						kind === Item.MathParagraph,
						fontSize,
						measureText,
						tracked ? equationView(view, marks) : undefined
					)
				: undefined
		const width = custom?.width ?? estimated?.width ?? 0
		const height = custom?.height ?? estimated?.height ?? 0
		const ascent = custom?.ascent ?? estimated?.ascent ?? height

		if (existing >= 0) {
			table.widths[existing] = width
			table.heights[existing] = height
			table.ascents[existing] = ascent
			table.provisional.delete(existing)
			table.setMeasured(existing, fontSize, probe)

			return { id: existing, width, height, ascent, anchored: false }
		}

		const id = table.add(ObjectKind.MATH, part.index, item, tracked ? view : -1, width, height, ascent, undefined, undefined, undefined)

		if (tracked) table.setViewId(part.index, item, view, id)
		if (markup) table.setEquationMarks(id, marks)
		if (fontsMissing) table.provisional.add(id)

		table.setMeasured(id, fontSize, probe)

		return { id, width, height, ascent, anchored: false }
	}

	return undefined
}
