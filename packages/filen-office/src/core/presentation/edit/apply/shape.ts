import { refitGroups } from "../../groupBounds"
import { FULL_TURN, childInParent, fittedGroupXfrm, fromParent, holdingGroups, toParent } from "../../groupSpace"
import type { TimeNode } from "../../../anim/model"
import { holdMarkup, holdsEffects, timingTargets, withoutShapes } from "../../../anim/prune"
import { matchShapes } from "./match"
import { restoreCharts } from "./chart"
import { regluedCopies, validConnection, withGluedEnds, withoutDanglingEnds } from "./connectors"
import { applyMotionPath, lockedPathOps } from "./motionPath"
import { classifyHref } from "../../actions"
import { motionBehaviors } from "../../../anim/motionEdit"
import { inheritLevels, nearestGroup, resolveShape } from "../../inherit"
import { themeOf } from "../../theme"
import {
	BEVEL_PRESETS,
	refused,
	type Bevel,
	type ColorModel,
	type Deck,
	type EffectList,
	type FillProps,
	type Geometry,
	type LineProps,
	type Refused,
	type ShapeNode,
	type ShapePropsEdit,
	type ShapeRef,
	type SlideNode,
	type SlideRef,
	type SourceRef,
	type StyleMatrixRef,
	type Xfrm
} from "../../model"
import type { ApplyContext, ApplyFamily, ApplyResult, Inverse, Touch } from "../apply"
import { cloneModel, findShape, sameDigest } from "../changes"
import { heldBytes, type CarriedRelationship, type DeckOp, type DuplicateCarry, type OpOf, type PastedShape, type ShapeOp } from "../ops"
import { xmlCarries } from "../xmlText"
import { isRefused } from "../../refusal"
import { checkImage, namesLostImage, registerInsertedImage, reinstateInsertedImage } from "./picture"
import { withoutStyles } from "./design"
import { odpEffectsRefusal } from "../../../odp/write/styles"
import { odpHeldLine } from "../../../odp/write/resources"
import { sameBytes } from "../../../docx/write/bytes"
import { sameDocument, visitSources } from "../../../pptx/sourcePath"
import { decodeUtf8, parseXml, type XmlDocument } from "../../../xml/index"

// The shape ops on the model, in place. Inverses follow ops.ts: typed values where the prior state was an edit
// (a local xfrm, `props`), bytes where it was source. A content op on a shape backed by source is undone by
// replacing the shape with a copy of its prior typed state plus its source markup (delete, then insert with
// `raw`): the insert keeps the live source ref while it still names those bytes, and re-reads the bytes after a
// save's rebase made it stale, so the inverse survives the rebase. Group, ungroup and z-order are undone the same
// way, shape by shape at its old index.

// What the engine adds to ApplyContext: re-reading source markup an inverse holds (the deck's format reader).
export interface SourceReading extends ApplyContext {
	// `raw` (one shape element, as an inverse holds it) read as a shape of `slide`; its src names a document the
	// session keeps for it.
	readShape(slide: SlideNode, raw: Uint8Array): ShapeNode | Refused
	// Pptx: the mc:AlternateContent whose branch holds a shape and no other (undefined: it is in none).
	wrapperSource?(shape: ShapeNode): Uint8Array | undefined
	// Whether a shape locked by proof gate 1 still moves (its xfrm proves on its own).
	movable(shape: ShapeNode): boolean
	// A pptx shape's own a:ln (its spPr's) as the source holds it, read as the model's type; undefined when it has none.
	sourceLine?(src: SourceRef): LineProps | undefined | Refused
	// A pptx shape's own fill (its spPr's, a group's grpSpPr's) as the source holds it; undefined when it has none.
	sourceFill?(src: SourceRef): FillProps | "none" | undefined | Refused
	// A pptx shape's own a:effectLst (its spPr's) as the source holds it; undefined when it has none. Refused when it
	// holds what the model does not read (a list written from the model would drop it).
	sourceEffects?(src: SourceRef): EffectList | undefined | Refused
	// The effects of a theme part's effect style `idx` (1-based, a:effectStyleLst), as sourceEffects reads a list.
	styleEffects?(theme: string, idx: number): EffectList | undefined | Refused
	// The line of a theme part's line style `idx` (1-based, a:lnStyleLst), as sourceLine reads one.
	styleLine?(theme: string, idx: number): LineProps | undefined | Refused
	// Pasted markup and the relationships it names given to `slide` (pptx): each relationship under an id the slide has
	// free (its own where it is), the markup renamed to match, a part of another deck named in this one. Applied again
	// (a redo), the op as applied keeps its ids.
	carry?(
		slide: SlideNode,
		raws: readonly Uint8Array[],
		relationships: readonly CarriedRelationship[]
	): { readonly raws: readonly Uint8Array[]; readonly relationships: readonly CarriedRelationship[] } | Refused
}

function reading(context: ApplyContext): SourceReading | undefined {
	return "readShape" in context ? (context as SourceReading) : undefined
}

type At = { readonly shape: ShapeNode; readonly parent: number; readonly index: number }

function nodeOf(deck: Deck, slide: SlideRef): SlideNode | Refused {
	const node = deck.nodes.get(slide)

	return node === undefined ? refused("notFound", `slide ${String(slide)} is not parsed`) : node
}

function siblingsOf(node: SlideNode, parent: number): ShapeNode[] | undefined {
	if (parent === 0) return node.shapes

	const group = findShape(node.shapes, parent)?.shape

	return group?.kind === "grpSp" ? (group.children ??= []) : undefined
}

function eachShape(shapes: readonly ShapeNode[], visit: (shape: ShapeNode) => void): void {
	for (const shape of shapes) {
		visit(shape)
		if (shape.children !== undefined) eachShape(shape.children, visit)
	}
}

function idsOf(shapes: readonly ShapeNode[]): Set<number> {
	const ids = new Set<number>()

	eachShape(shapes, shape => ids.add(shape.id))

	return ids
}

// Content edits (anything that rewrites a shape's markup other than its xfrm) are refused on a locked shape.
function contentLock(shape: ShapeNode): Refused | undefined {
	return shape.lock === undefined ? undefined : refused("locked", shape.lock)
}

// A move rewrites only a:xfrm (in both branches of an mc:AlternateContent; p:xfrm of an unknown frame).
// Whether a locked shape (written as its source) can have its box rewritten: refused with the lock's reason if not.
export function moveLock(shape: ShapeNode, context: ApplyContext): Refused | undefined {
	switch (shape.lock) {
		case undefined:
		case "alternateContent":
		case "unknownFrame":
			return undefined
		case "proofFailed":
			return reading(context)?.movable(shape) === true ? undefined : refused("locked", "proofFailed")
		default:
			return refused("locked", shape.lock)
	}
}

// A graphic frame (a table, chart, embedded object or diagram, ODF's draw:frame) and a medium have no flip either
// format draws (ECMA-376 §19.3.1.21), and a group holding one would mirror it: a box that changes their flips is
// refused as the command. An ODF 3D scene (an unknown frame of an ODP) is written mirrored, as LibreOffice mirrors it.
function unflippable(shape: ShapeNode): boolean {
	if (shape.kind === "frame") return !(shape.frame?.kind === "unknown" && shape.src?.format === "odp")

	return shape.media !== undefined || (shape.children ?? []).some(unflippable)
}

function frameFlip(shape: ShapeNode, xfrm: Xfrm | undefined): Refused | undefined {
	if (xfrm === undefined || !unflippable(shape)) return undefined
	if (xfrm.flipH === (shape.xfrm?.flipH ?? false) && xfrm.flipV === (shape.xfrm?.flipV ?? false)) return undefined

	return refused("unsupported", "a table, chart, object, medium or diagram cannot be flipped")
}

// Delete, reorder and group keep the element's bytes; only a deck-level lock refuses them, and a master's field (the
// slide does not hold it).
function structureLock(shape: ShapeNode): Refused | undefined {
	return shape.lock === "gate" || shape.lock === "budget" || shape.lock === "master" ? refused("locked", shape.lock) : undefined
}

function bump(node: SlideNode): void {
	node.revision++
}

function nodeTouch(slide: SlideRef, shape: number): Touch {
	return { kind: "shape", slide, shape, dirt: { kind: "node" } }
}

function clone<T>(value: T): T {
	return cloneModel(value)
}

// The source markup of a shape, for an inverse; undefined when it has none (a shape an op made).
function rawOf(shape: ShapeNode, context: ApplyContext): Uint8Array | Refused | undefined {
	if (shape.src === undefined) return undefined

	return heldBytes(context, shape.src)
}

// What an inverse putting a shape back holds of it: its mc:AlternateContent whole (its other branches go back with it).
function heldSource(shape: ShapeNode, context: ApplyContext): Uint8Array | Refused | undefined {
	return reading(context)?.wrapperSource?.(shape) ?? rawOf(shape, context)
}

// The ops that put `shape` back as it is now at (parent, index): its typed state, and its source bytes when it has
// any. Applied after the shape was removed. A group an op made has no bytes to hold its members' sources: it goes back
// first, then each member into it with its own; a member whose source no longer reads goes back with the group, typed.
function reinsert(slide: SlideRef, shape: ShapeNode, parent: number, index: number, context: ApplyContext): DeckOp[] | Refused {
	const raw = heldSource(shape, context)

	if (isRefused(raw)) return raw

	const typed: ShapeNode[] = []
	const members: DeckOp[] = []

	if (raw === undefined && shape.kind === "grpSp")
		for (const [k, member] of (shape.children ?? []).entries()) {
			const put = reinsert(slide, member, shape.id, k, context)

			if (isRefused(put)) typed.push(member)
			else for (const op of put) members.push(op)
		}

	return [
		{
			family: "shape",
			kind: "insert",
			slide,
			shape: clone(members.length === 0 ? shape : { ...shape, children: typed }),
			index,
			...(parent === 0 ? {} : { parent }),
			...(raw === undefined ? {} : { raw })
		},
		...members
	]
}

// The delete an inverse makes to put shapes back as they were (a delete, then an insert of the same ids): it leaves the
// slide's timing as it is, since the insert after it brings back what the timing animates. Known by the op object:
// an inverse is the worker's own (the history holds it as made), and an op the page sends is never one of these.
const REPLACING = new WeakSet<object>()

export function replacingDelete(slide: SlideRef, shapes: readonly number[]): DeckOp {
	const op: DeckOp = { family: "shape", kind: "delete", slide, shapes }

	REPLACING.add(op)

	return op
}

function inverseOf(ops: readonly DeckOp[]): Inverse {
	let bytes = 0

	for (const op of ops) {
		if (op.family === "shape" && (op.kind === "insert" || op.kind === "restore") && op.raw !== undefined) bytes += op.raw.length
	}

	return { ops, bytes }
}

// The inverse of a content op on one shape: replace it by its prior state.
function replaceInverse(slide: SlideRef, at: At, context: ApplyContext): Inverse | Refused {
	const back = reinsert(slide, at.shape, at.parent, at.index, context)

	if (isRefused(back)) return back

	return inverseOf([replacingDelete(slide, [at.shape.id]), ...back])
}

// The inverse of an image put in place of an ODP picture's: the frame's own markup, which names every image it offers
// (LibreOffice writes an SVG with a PNG beside it; the fill names one). Undefined for any other shape.
export function imageInverse(
	format: Deck["format"],
	node: SlideNode,
	shape: ShapeNode,
	context: ApplyContext
): Inverse | Refused | undefined {
	const at = format === "odp" && shape.kind === "pic" && shape.src !== undefined ? findShape(node.shapes, shape.id) : undefined

	return at === undefined ? undefined : replaceInverse(node.ref, at, context)
}

// The shape of a re-read `read` that a shape under `typed` was read as: `read` is the same markup, so an element is as
// far below its shape's as it was. Undefined for one read from other markup.
function rereadOf(typed: ShapeNode, read: ShapeNode): (shape: ShapeNode) => ShapeNode | undefined {
	const from = typed.src
	const to = read.src

	if (from === undefined || to === undefined) return () => undefined

	const byNode = new Map<number, ShapeNode>()

	eachShape([read], shape => {
		if (shape.src !== undefined) byNode.set(shape.src.node - to.node, shape)
	})

	return ({ kind, src }) => {
		if (src === undefined || !sameDocument(src, from)) return undefined

		const found = byNode.get(src.node - from.node)

		return found?.kind === kind ? found : undefined
	}
}

// Members a group holds now, each over the shape the group's bytes read it as: found by its element wherever in the
// group it was (grouped or ungrouped there since), else among `read` by matchShapes.
function overlayMembers(
	typed: readonly ShapeNode[],
	read: readonly ShapeNode[],
	reread: (shape: ShapeNode) => ShapeNode | undefined
): ShapeNode[] {
	const exact = typed.map(reread)
	const taken = new Set(exact)
	const matches = matchShapes(typed, read)

	return typed.map((child, k) => {
		const matched = matches[k]
		const match = exact[k] ?? (taken.has(matched) ? undefined : matched)

		if (match !== undefined) return overlay(child, match, reread)

		return child.children === undefined ? child : { ...child, children: overlayMembers(child.children, [], reread) }
	})
}

// A re-read shape takes the typed state it had; the source backing comes from the bytes. Text and frames equal to what
// the bytes read keep the fresh read (its source refs are live), others name the same elements in the bytes.
function overlay(typed: ShapeNode, read: ShapeNode, reread = rereadOf(typed, read)): ShapeNode {
	const out: ShapeNode = { ...typed }

	if (read.src === undefined) delete out.src
	else out.src = read.src

	const from = typed.src
	const to = reread(typed) === read ? read.src : undefined

	if (from !== undefined && to !== undefined)
		visitSources([typed.text, typed.frame], src => (sameDocument(src, from) ? { ...to, node: to.node + src.node - from.node } : src))

	if (typed.text !== undefined && read.text !== undefined && sameDigest(typed.text, read.text)) out.text = read.text
	if (typed.frame !== undefined && read.frame !== undefined && sameDigest(typed.frame, read.frame)) out.frame = read.frame

	if (typed.children !== undefined) out.children = overlayMembers(typed.children, read.children ?? [], reread)

	return out
}

// The shape an insert puts in: a copy of the op's, its source backing checked against `raw`.
function insertedShape(node: SlideNode, op: OpOf<"shape"> & { kind: "insert" }, context: ApplyContext): ShapeNode | Refused {
	const shape = clone(op.shape)

	if (op.raw === undefined) {
		// A shape the page made names no source; one that does must still be live.
		if (op.shape.src !== undefined) {
			const live = context.sourceBytes(op.shape.src)

			if (isRefused(live)) return live
		}

		return shape
	}

	const live = heldSource(op.shape, context)

	if (live !== undefined && !isRefused(live) && sameBytes(live, op.raw)) return shape

	const reader = reading(context)

	if (reader === undefined) return refused("stale", "source markup cannot be read back here")

	const read = reader.readShape(node, op.raw)

	if (isRefused(read)) return read

	return overlay(shape, read)
}

function rotatedBounds(xfrm: Xfrm): { x: number; y: number; cx: number; cy: number } {
	const angle = (((xfrm.rot / 60000) % 360) + 360) % 360

	// A shape turned by 45°–135° or 225°–315° is bounded by its swapped box (PowerPoint's selection bounds).
	if ((angle >= 45 && angle < 135) || (angle >= 225 && angle < 315)) {
		return { x: xfrm.x + (xfrm.cx - xfrm.cy) / 2, y: xfrm.y + (xfrm.cy - xfrm.cx) / 2, cx: xfrm.cy, cy: xfrm.cx }
	}

	return { x: xfrm.x, y: xfrm.y, cx: xfrm.cx, cy: xfrm.cy }
}

function boxOf(deck: Deck, slide: SlideRef, shape: ShapeNode): Xfrm | undefined {
	return shape.xfrm ?? resolveShape(deck, slide, shape).xfrm
}

interface Placed extends At {
	readonly xfrm: Xfrm
}

// Shapes by id that share one parent, each with its box; refused when one is missing, locked or has no box.
function placedSiblings(
	deck: Deck,
	node: SlideNode,
	ids: readonly number[],
	lock: (shape: ShapeNode) => Refused | undefined
): Placed[] | Refused {
	const out: Placed[] = []
	let parent: number | undefined

	if (ids.length === 0) return refused("malformed", "no shapes")

	for (const id of new Set(ids)) {
		const at = findShape(node.shapes, id)

		if (at === undefined) return refused("notFound", `shape ${String(id)}`)

		const locked = lock(at.shape)

		if (locked !== undefined) return locked
		if (parent !== undefined && at.parent !== parent) return refused("unsupported", "shapes of different groups")

		parent = at.parent

		const xfrm = boxOf(deck, node.ref, at.shape)

		if (xfrm === undefined) return refused("unsupported", `shape ${String(id)} has no box`)

		out.push({ ...at, xfrm })
	}

	return out
}

// Moves to new boxes in place; the inverse sets each prior xfrm back (undefined for an inherited box).
function moveAll(node: SlideNode, moves: readonly { shape: ShapeNode; xfrm: Xfrm }[]): Inverse {
	const ops: DeckOp[] = []

	for (const { shape, xfrm } of moves) {
		ops.push({
			family: "shape",
			kind: "setXfrm",
			target: { slide: node.ref, id: shape.id },
			xfrm: shape.xfrm === undefined ? undefined : { ...shape.xfrm }
		})
		shape.xfrm = { ...xfrm }
	}

	bump(node)

	return { ops: ops.reverse(), bytes: 0 }
}

const NOTHING: Inverse = { ops: [], bytes: 0 }

// The slide's rectangle in the child space of group `parent` (0: the slide itself), where Align and Distribute to the
// slide place a group's members; undefined when a group on the way is turned (the slide's edges are not along the
// members' axes there). Mirrors and scales keep them along.
function slideIn(deck: Deck, node: SlideNode, parent: number): { x: number; y: number; r: number; b: number } | undefined {
	let corners = [
		{ x: 0, y: 0 },
		{ x: deck.size.cx, y: deck.size.cy }
	]

	if (parent !== 0) {
		const holder = findShape(node.shapes, parent)

		if (holder === undefined) return undefined

		// Innermost first; the slide's corners go in through the outermost first.
		const groups = [holder.shape, ...holdingGroups(node.shapes, new Set([parent]))]

		for (let k = groups.length - 1; k >= 0; k--) {
			const group = (groups[k] as ShapeNode).xfrm

			if (group === undefined) continue
			if (group.rot % FULL_TURN !== 0) return undefined

			corners = corners.map(point => fromParent(group, point.x, point.y))
		}
	}

	const [a, b] = corners as [{ x: number; y: number }, { x: number; y: number }]

	return {
		x: Math.round(Math.min(a.x, b.x)),
		y: Math.round(Math.min(a.y, b.y)),
		r: Math.round(Math.max(a.x, b.x)),
		b: Math.round(Math.max(a.y, b.y))
	}
}

function align(deck: Deck, node: SlideNode, op: OpOf<"shape"> & { kind: "align" }, context: ApplyContext): ApplyResult<typeof op> {
	const placed = placedSiblings(deck, node, op.shapes, shape => moveLock(shape, context))

	if (isRefused(placed)) return placed
	if (placed.length === 0 || (op.relativeTo === "selection" && placed.length < 2)) return { kind: "applied", inverse: NOTHING, op }
	const slideFrame = op.relativeTo === "slide" ? slideIn(deck, node, placed[0]?.parent ?? 0) : undefined

	if (op.relativeTo === "slide" && slideFrame === undefined) return refused("unsupported", "align a turned group's shapes to the slide")

	const bounds = placed.map(item => rotatedBounds(item.xfrm))
	const frame =
		slideFrame !== undefined
			? slideFrame
			: {
					x: Math.min(...bounds.map(box => box.x)),
					y: Math.min(...bounds.map(box => box.y)),
					r: Math.max(...bounds.map(box => box.x + box.cx)),
					b: Math.max(...bounds.map(box => box.y + box.cy))
				}
	const moves = placed.map((item, index) => {
		const box = bounds[index] as (typeof bounds)[number]
		let dx = 0
		let dy = 0

		switch (op.edge) {
			case "left":
				dx = frame.x - box.x
				break
			case "center":
				dx = Math.round((frame.x + frame.r) / 2 - (box.x + box.cx / 2))
				break
			case "right":
				dx = frame.r - (box.x + box.cx)
				break
			case "top":
				dy = frame.y - box.y
				break
			case "middle":
				dy = Math.round((frame.y + frame.b) / 2 - (box.y + box.cy / 2))
				break
			case "bottom":
				dy = frame.b - (box.y + box.cy)
				break
		}

		return { shape: item.shape, xfrm: { ...item.xfrm, x: Math.round(item.xfrm.x + dx), y: Math.round(item.xfrm.y + dy) } }
	})

	return { kind: "applied", inverse: moveAll(node, moves), op }
}

// Equal gaps between the shapes along an axis: within the selection's span (the outer two stay; three or more), or
// across the slide (one shape is centred).
function distribute(
	deck: Deck,
	node: SlideNode,
	op: OpOf<"shape"> & { kind: "distribute" },
	context: ApplyContext
): ApplyResult<typeof op> {
	const placed = placedSiblings(deck, node, op.shapes, shape => moveLock(shape, context))

	if (isRefused(placed)) return placed
	if (placed.length === 0 || (op.relativeTo === "selection" && placed.length < 3)) return { kind: "applied", inverse: NOTHING, op }
	const slideFrame = op.relativeTo === "slide" ? slideIn(deck, node, placed[0]?.parent ?? 0) : undefined

	if (op.relativeTo === "slide" && slideFrame === undefined)
		return refused("unsupported", "distribute a turned group's shapes on the slide")

	const horizontal = op.axis === "horizontal"
	const items = placed.map(item => {
		const box = rotatedBounds(item.xfrm)

		return { item, start: horizontal ? box.x : box.y, size: horizontal ? box.cx : box.cy }
	})

	items.sort((a, b) => a.start - b.start || a.item.index - b.item.index)

	const first = items[0] as (typeof items)[number]
	const last = items[items.length - 1] as (typeof items)[number]
	const spanStart = slideFrame !== undefined ? (horizontal ? slideFrame.x : slideFrame.y) : first.start
	const spanEnd = slideFrame !== undefined ? (horizontal ? slideFrame.r : slideFrame.b) : last.start + last.size
	const total = items.reduce((sum, entry) => sum + entry.size, 0)
	const shifted = (entry: (typeof items)[number], delta: number): Xfrm =>
		horizontal ? { ...entry.item.xfrm, x: entry.item.xfrm.x + delta } : { ...entry.item.xfrm, y: entry.item.xfrm.y + delta }
	const moves: { shape: ShapeNode; xfrm: Xfrm }[] = []

	if (items.length === 1) {
		moves.push({
			shape: first.item.shape,
			xfrm: shifted(first, Math.round(spanStart + (spanEnd - spanStart - first.size) / 2 - first.start))
		})
	} else {
		const gap = (spanEnd - spanStart - total) / (items.length - 1)
		let cursor = spanStart

		for (const entry of items) {
			moves.push({ shape: entry.item.shape, xfrm: shifted(entry, Math.round(cursor - entry.start)) })
			cursor += entry.size + gap
		}
	}

	return { kind: "applied", inverse: moveAll(node, moves), op }
}

// A group of sibling shapes: a grpSp at the first one's place whose child space is its own box (chOff/chExt equal
// to off/ext), so the children keep their coordinates.
function group(deck: Deck, node: SlideNode, op: OpOf<"shape"> & { kind: "group" }, context: ApplyContext): ApplyResult<typeof op> {
	if (new Set(op.shapes).size < 2) return refused("unsupported", "a group needs two shapes")

	const placed = placedSiblings(deck, node, op.shapes, structureLock)

	if (isRefused(placed)) return placed
	// PowerPoint groups no placeholders; ODF presentation objects (presentation:class) may sit in a draw:g (ODF 1.3
	// Part 3 §10.3.14 allows any shape there), as LibreOffice groups them.
	if (deck.format !== "odp" && placed.some(item => item.shape.ph !== undefined))
		return refused("unsupported", "placeholders cannot be grouped")
	if (placed.some(item => item.shape.xfrm === undefined)) return refused("unsupported", "a shape without its own box")

	const parent = placed[0]?.parent ?? 0
	const siblings = siblingsOf(node, parent)

	if (siblings === undefined) return refused("notFound", `group ${String(parent)}`)

	const used = idsOf(node.shapes)
	const id = op.id !== undefined && op.id > 0 && !used.has(op.id) ? op.id : context.newShapeId(node.ref)
	const ordered = [...placed].sort((a, b) => a.index - b.index)
	const bounds = ordered.map(item => rotatedBounds(item.xfrm))
	const x = Math.round(Math.min(...bounds.map(box => box.x)))
	const y = Math.round(Math.min(...bounds.map(box => box.y)))
	const cx = Math.round(Math.max(...bounds.map(box => box.x + box.cx))) - x
	const cy = Math.round(Math.max(...bounds.map(box => box.y + box.cy))) - y
	const back: DeckOp[] = [replacingDelete(node.ref, [id])]

	for (const item of ordered) {
		const put = reinsert(node.ref, item.shape, item.parent, item.index, context)

		if (isRefused(put)) return put

		for (const each of put) back.push(each)
	}

	const at = (ordered[0] as Placed).index
	const children = ordered.map(item => item.shape)
	const grouped = new Set(children)

	for (let index = siblings.length - 1; index >= 0; index--) if (grouped.has(siblings[index] as ShapeNode)) siblings.splice(index, 1)

	const name = op.name ?? `Group ${String(id - 1)}`

	siblings.splice(at, 0, {
		id,
		name,
		hidden: false,
		kind: "grpSp",
		xfrm: { x, y, cx, cy, rot: 0, flipH: false, flipV: false, chX: x, chY: y, chCx: cx, chCy: cy },
		children
	})
	bump(node)

	return { kind: "applied", inverse: inverseOf(back), op: { ...op, id, name } }
}

const GROUP_FILL = new TextEncoder().encode("grpFill")

function contains(bytes: Uint8Array, needle: Uint8Array): boolean {
	const first = needle[0]

	for (let i = bytes.indexOf(first ?? 0); i >= 0 && i + needle.length <= bytes.length; i = bytes.indexOf(first ?? 0, i + 1)) {
		let match = true

		for (let j = 1; j < needle.length && match; j++) match = bytes[i + j] === needle[j]

		if (match) return true
	}

	return false
}

// Where a pptx shape's own markup takes its group's fill (a:grpFill, §20.1.8.35): its spPr's (grpSpPr's) fill, its
// outline's, a member's of its own (a group's), or elsewhere (its text).
interface GroupFillUses {
	readonly fill: boolean
	readonly line: boolean
	readonly members: boolean
	readonly other: boolean
}

const NO_GROUP_FILL: GroupFillUses = { fill: false, line: false, members: false, other: false }
const PROPERTIES: ReadonlySet<string> = new Set(["spPr", "grpSpPr"])
const MEMBERS: ReadonlySet<string> = new Set(["sp", "grpSp", "pic", "cxnSp", "graphicFrame", "contentPart", "AlternateContent"])

function groupFillUses(shape: ShapeNode, context: ApplyContext): GroupFillUses | Refused {
	if (shape.src?.format !== "pptx") return NO_GROUP_FILL

	const raw = context.sourceBytes(shape.src)

	if (isRefused(raw)) return raw
	// Most markup names no group fill: only that which does is parsed.
	if (!contains(raw, GROUP_FILL)) return NO_GROUP_FILL

	let document: XmlDocument

	try {
		document = parseXml(raw)
	} catch {
		return refused("malformed", `shape ${String(shape.id)} does not read back`)
	}

	const holds = (node: number): boolean => {
		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
			if (document.localName(child) === "grpFill" || holds(child)) return true

		return false
	}
	const root = document.documentElement()
	const group = document.localName(root) === "grpSp"
	const uses = { fill: false, line: false, members: false, other: false }

	for (let part = document.firstChildElement(root); part >= 0; part = document.nextSiblingElement(part)) {
		const local = document.localName(part)

		if (!PROPERTIES.has(local)) {
			if (!holds(part)) continue
			if (group && MEMBERS.has(local)) uses.members = true
			else uses.other = true

			continue
		}

		for (let child = document.firstChildElement(part); child >= 0; child = document.nextSiblingElement(child)) {
			const name = document.localName(child)

			if (name === "grpFill") uses.fill = true
			else if (name === "ln") {
				for (let fill = document.firstChildElement(child); fill >= 0; fill = document.nextSiblingElement(fill))
					if (document.localName(fill) === "grpFill") uses.line = true
			} else if (holds(child)) uses.other = true
		}
	}

	return uses
}

function isGroupFill(fill: FillProps | "none" | undefined): boolean {
	return fill !== undefined && fill !== "none" && fill.kind === "group"
}

// The fill a group's members take with a:grpFill: its own; undefined when it has none of its own or takes its own
// group's (its members then take what that passes on, as they do once ungrouped there).
function passedFill(shape: ShapeNode, context: ApplyContext): FillProps | "none" | undefined | Refused {
	let fill: FillProps | "none" | undefined | Refused = shape.props?.fill

	if (fill === undefined && shape.src?.format === "pptx" && shape.formatReset !== true) {
		const source = reading(context)

		fill = source?.sourceFill === undefined ? refused("notImplemented", "a source fill") : source.sourceFill(shape.src)
	}

	return fill === undefined || isRefused(fill) || !isGroupFill(fill) ? fill : undefined
}

// The props a group member takes so it draws as it did once out of its group (`passed`, the group's fill, which its
// own a:grpFill no longer names): that fill set where its fill, its outline or (a member group's) its own members took
// it. Undefined when nothing of it takes the group's fill.
function ungroupedProps(
	child: ShapeNode,
	uses: GroupFillUses,
	passed: FillProps | "none",
	context: ApplyContext
): ShapePropsEdit | undefined | Refused {
	const props = child.props
	const source = child.formatReset !== true
	// A picture's fill in the model is its p:blipFill; its spPr's fill (behind the picture) has no place there.
	const picture = child.kind === "pic"
	const takesFill = picture ? false : props?.fill !== undefined ? isGroupFill(props.fill) : source && uses.fill
	const takesLine = props?.ln !== undefined ? props.ln !== "none" && isGroupFill(props.ln.fill) : source && uses.line
	const out: ShapePropsEdit = {}

	if (uses.other) return refused("unsupported", "a child's text takes the group's fill")
	if (picture && uses.fill) return refused("unsupported", "a picture's background takes the group's fill")
	if (takesFill) out.fill = passed
	else if (uses.members) {
		// A member group passing its group's fill on to its own members holds it instead.
		const own = passedFill(child, context)

		if (isRefused(own)) return own
		if (own === undefined) out.fill = passed
	}

	if (takesLine) {
		// CT_LineProperties holds no picture fill.
		if (passed !== "none" && passed.kind === "picture")
			return refused("unsupported", "a child's outline takes the group's picture fill")

		let base: LineProps | "none" | undefined = props?.ln

		if (base === undefined && child.src?.format === "pptx") {
			const reader = reading(context)
			const line = reader?.sourceLine === undefined ? refused("notImplemented", "a source line") : reader.sourceLine(child.src)

			if (isRefused(line)) return line

			base = line
		}

		out.ln = { ...(base === undefined || base === "none" ? {} : base), fill: passed }
	}

	return out.fill === undefined && out.ln === undefined ? undefined : out
}

function ungroup(node: SlideNode, op: OpOf<"shape"> & { kind: "ungroup" }, context: ApplyContext): ApplyResult<typeof op> {
	const at = findShape(node.shapes, op.group)

	if (at === undefined) return refused("notFound", `group ${String(op.group)}`)
	if (at.shape.kind !== "grpSp") return refused("unsupported", "not a group")

	// A pptx group the proof could not write again comes apart all the same while its box reads back: its own markup
	// goes, each child keeps its own (a locked child is written as its source, its box rewritten). Its children were
	// proved one by one; an ODP group's were not, so a failed draw:g stays whole.
	const locked = at.shape.lock === "proofFailed" && at.shape.src?.format === "pptx" ? moveLock(at.shape, context) : contentLock(at.shape)

	if (locked !== undefined) return locked

	const xfrm = at.shape.xfrm
	const children = at.shape.children ?? []

	if (xfrm === undefined) return refused("unsupported", "a group without its own box")

	let passed: FillProps | "none" | undefined | Refused | null = null
	const takes: { readonly child: ShapeNode; readonly props: ShapePropsEdit }[] = []

	for (const child of children) {
		const childLocked = moveLock(child, context)

		if (childLocked !== undefined) return childLocked
		if (child.xfrm === undefined) return refused("unsupported", "a group child without its own box")

		const props = child.props
		const uses = groupFillUses(child, context)

		if (isRefused(uses)) return uses
		if (
			!isGroupFill(props?.fill) &&
			!(props?.ln !== undefined && props.ln !== "none" && isGroupFill(props.ln.fill)) &&
			!uses.fill &&
			!uses.line &&
			!uses.members &&
			!uses.other
		)
			continue

		// A child taking the group's fill takes it as its own (PowerPoint's ungroup), read once for the group.
		if (passed === null) passed = passedFill(at.shape, context)
		if (isRefused(passed)) return passed
		if (passed === undefined) continue

		const own = ungroupedProps(child, uses, passed, context)

		if (isRefused(own)) return own
		if (own === undefined) continue

		// Taking the group's fill rewrites the child's spPr, which a locked child (written as its source) cannot have.
		const ownLocked = contentLock(child)

		if (ownLocked !== undefined) return ownLocked

		takes.push({ child, props: own })
	}

	const siblings = siblingsOf(node, at.parent)

	if (siblings === undefined) return refused("notFound", `group ${String(at.parent)}`)

	const back: DeckOp[] = children.map(child => replacingDelete(node.ref, [child.id]))
	const put = reinsert(node.ref, at.shape, at.parent, at.index, context)

	if (isRefused(put)) return put

	for (const each of put) back.push(each)
	for (const { child, props } of takes) child.props = { ...child.props, ...props }

	// A child group without a child space keeps the one its own children were placed in (its box) as it scales.
	for (const child of children) {
		const own = child.xfrm as Xfrm

		child.xfrm = childInParent(xfrm, child.kind === "grpSp" ? withChildSpace(own, own) : own)
	}

	siblings.splice(at.index, 1, ...children)

	// The group's own effects go with it, as in PowerPoint; its members keep theirs.
	const effects = withoutEffects(node, new Set([at.shape.id]), context)

	if (effects !== undefined) back.unshift(effects.back)

	bump(node)

	const inverse = inverseOf(back)

	return { kind: "applied", inverse: { ops: inverse.ops, bytes: inverse.bytes + (effects?.bytes ?? 0) }, op }
}

function zOrder(node: SlideNode, op: OpOf<"shape"> & { kind: "zOrder" }, context: ApplyContext): ApplyResult<typeof op> {
	const ids = new Set(op.shapes)
	const placed: At[] = []

	if (ids.size === 0) return refused("malformed", "no shapes")

	for (const id of ids) {
		const at = findShape(node.shapes, id)

		if (at === undefined) return refused("notFound", `shape ${String(id)}`)

		const locked = structureLock(at.shape)

		if (locked !== undefined) return locked

		placed.push(at)
	}

	const parent = placed[0]?.parent ?? 0

	if (placed.some(item => item.parent !== parent)) return refused("unsupported", "shapes of different groups")

	const siblings = siblingsOf(node, parent)

	if (siblings === undefined || placed.length === 0) return { kind: "applied", inverse: NOTHING, op }

	let order: ShapeNode[]

	if (typeof op.to === "number") {
		if (!Number.isInteger(op.to)) return refused("malformed", "z-order index")

		const kept = siblings.filter(shape => !ids.has(shape.id))
		const moved = siblings.filter(shape => ids.has(shape.id))
		const at = Math.max(0, Math.min(op.to, kept.length))

		order = [...kept.slice(0, at), ...moved, ...kept.slice(at)]

		// Already in place: nothing to do or undo.
		if (order.every((shape, index) => shape === siblings[index])) return { kind: "applied", inverse: NOTHING, op }
	} else if (op.to === "front") order = [...siblings.filter(shape => !ids.has(shape.id)), ...siblings.filter(shape => ids.has(shape.id))]
	else if (op.to === "back") order = [...siblings.filter(shape => ids.has(shape.id)), ...siblings.filter(shape => !ids.has(shape.id))]
	else {
		// One place past the nearest sibling not moving; moved shapes keep their order among themselves.
		const step = op.to === "forward" ? 1 : -1

		order = [...siblings]

		const indices = order.map((shape, index) => (ids.has(shape.id) ? index : -1)).filter(index => index >= 0)

		if (step === 1) indices.reverse()

		for (const index of indices) {
			const target = index + step
			const neighbour = order[target]

			if (neighbour === undefined || ids.has(neighbour.id)) continue

			order[target] = order[index] as ShapeNode
			order[index] = neighbour
		}
	}

	// The inverse takes the moved shapes out and puts each back at its index, lowest first.
	const ascending = [...placed].sort((a, b) => a.index - b.index)
	const back: DeckOp[] = ascending.map(item => replacingDelete(node.ref, [item.shape.id]))

	for (const item of ascending) {
		const put = reinsert(node.ref, item.shape, item.parent, item.index, context)

		if (isRefused(put)) return put

		for (const each of put) back.push(each)
	}

	siblings.splice(0, siblings.length, ...order)
	bump(node)

	return { kind: "applied", inverse: inverseOf(back), op }
}

function setProps(
	node: SlideNode,
	op: OpOf<"shape"> & { kind: "setProps" },
	context: ApplyContext,
	format: Deck["format"]
): ApplyResult<typeof op> {
	const at = findShape(node.shapes, op.target.id)

	if (at === undefined) return refused("notFound", `shape ${String(op.target.id)}`)

	const locked = contentLock(at.shape)

	if (locked !== undefined) return locked

	const groups = Object.keys(op.props) as (keyof ShapePropsEdit)[]

	// A graphic frame (a chart, table, diagram or object) has no shape properties to hold them (p:graphicFrame,
	// §19.3.1.21; draw:frame of an object).
	if (at.shape.kind === "frame" && groups.length > 0) return refused("unsupported", `a graphic frame cannot hold ${groups.join(", ")}`)
	// A group's properties have no a:sp3d (CT_GroupShapeProperties, §20.1.2.2.22).
	if (at.shape.kind === "grpSp" && op.props.bevel !== undefined) return refused("unsupported", "a group cannot hold a bevel")
	// An ODP page thumbnail (draw:page-thumbnail, §10.3.6) shows its page; its own graphic style is never read.
	if (format === "odp" && at.shape.ph?.type === "sldImg" && groups.length > 0)
		return refused("unsupported", `a page thumbnail cannot hold ${groups.join(", ")}`)
	// Prior groups that were edits (or a shape with no source) are put back as values; a source group by bytes.
	const typed = at.shape.src === undefined || groups.every(group => at.shape.props?.[group] !== undefined)
	const fill = op.props.fill
	const image = fill !== undefined && fill !== "none" && fill.kind === "picture" && fill.inserted !== undefined && !RESTORING.has(op)
	let back = image ? imageInverse(format, node, at.shape, context) : undefined

	if (back === undefined && typed) {
		const prior: Record<string, unknown> = {}

		for (const group of groups) prior[group] = at.shape.props?.[group] === undefined ? undefined : clone(at.shape.props[group])

		back = { ops: [restoringProps(op.target, prior as ShapePropsEdit)], bytes: 0 }
	}

	back ??= replaceInverse(node.ref, at, context)

	if (isRefused(back)) return back

	const props: Record<string, unknown> = { ...at.shape.props }

	for (const group of groups) {
		const value = op.props[group]

		if (value === undefined) delete props[group]
		else props[group] = clone(value)
	}

	if (Object.keys(props).length === 0) delete at.shape.props
	else at.shape.props = props as ShapePropsEdit

	bump(node)

	return { kind: "applied", inverse: back, op }
}

const BLACK_COLOR: ColorModel = { kind: "srgb", rgb: "000000" }
const BLACK: FillProps = { kind: "solid", color: BLACK_COLOR }

// The line as drawn now with the op's fields replaced, set as one setProps: the nearest level's line (an edit's value,
// else its pptx source a:ln, stopping at a level with its own p:style, which then gives the rest). A line turned on
// over none (a "none" line, a line with no fill as PowerPoint writes No Outline, or no line at any level and no
// p:style) without a colour is drawn solid black.
function patchLine(deck: Deck, node: SlideNode, op: OpOf<"shape"> & { kind: "patchLine" }, context: ApplyContext): ApplyResult<typeof op> {
	const at = findShape(node.shapes, op.target.id)

	if (at === undefined) return refused("notFound", `shape ${String(op.target.id)}`)

	const { levels } = inheritLevels(deck, node, at.shape)
	const source = reading(context)
	const current = nearestGroup<(typeof levels)[number], LineProps | "none" | Refused>(levels, true, level => {
		const own = level.shape.props?.ln

		if (own !== undefined) return own

		const src = level.shape.src

		// A placeholder Reset Slide put back to its layout's formatting draws no source line of its own.
		if (src?.format !== "pptx" || level.shape.formatReset === true) return undefined

		return source?.sourceLine === undefined ? refused("notImplemented", "a source line") : source.sourceLine(src)
	})

	if (current !== undefined && isRefused(current)) return current

	const base: LineProps = current === undefined || current === "none" ? {} : current
	// A preset dash and a custom one are one choice (CT_LineProperties): either given replaces both.
	const { dash: _dash, custDash: _custDash, ...undashed } = base
	const line: LineProps = { ...(op.line.dash !== undefined || op.line.custDash !== undefined ? undashed : base), ...op.line }
	const off =
		current === "none" || current?.fill === "none" || (current === undefined && !levels.some(level => level.shape.style !== undefined))
	const filled = op.line.fill === undefined && off ? { ...line, fill: BLACK } : line
	const drawn = op.alpha === undefined || op.line.fill !== undefined ? filled : alphaLine(deck, node, levels, filled, op.alpha, source)

	if (isRefused(drawn)) return drawn

	// An ODF line as its style holds it (a preset dash as lengths, ends as long as wide).
	const ln = deck.format === "odp" ? odpHeldLine(drawn) : drawn
	const result = setProps(node, { family: "shape", kind: "setProps", target: op.target, props: { ln } }, context, deck.format)

	return isRefused(result) ? result : { kind: "applied", inverse: result.inverse, op }
}

// The shape's effects with those of the op's kinds replaced, set as one setProps: the nearest level's list (an edit's
// value, else its pptx source a:effectLst), else the theme effect style of the nearest level's own p:style (an
// a:effectLst written on the shape replaces that style's effects, §20.1.4.2.8), as patchLine resolves a line.
function patchEffects(
	deck: Deck,
	node: SlideNode,
	op: OpOf<"shape"> & { kind: "patchEffects" },
	context: ApplyContext
): ApplyResult<typeof op> {
	const at = findShape(node.shapes, op.target.id)

	if (at === undefined) return refused("notFound", `shape ${String(op.target.id)}`)
	if (op.effects.some(effect => !op.kinds.includes(effect.kind)))
		return refused("malformed", "an effect of a kind the op does not replace")

	const { levels } = inheritLevels(deck, node, at.shape)
	const source = reading(context)
	let current: EffectList | Refused | undefined

	for (const level of levels) {
		const own = level.shape.props?.effects
		const src = level.shape.src

		if (own !== undefined) current = own
		else if (src?.format === "pptx" && level.shape.formatReset !== true)
			current = source?.sourceEffects === undefined ? refused("notImplemented", "a source effect list") : source.sourceEffects(src)

		if (current !== undefined) break

		const style = level.shape.style

		if (style !== undefined) {
			current = styleEffects(deck, node, style.effect, source)

			break
		}
	}

	if (current !== undefined && isRefused(current)) return current

	// CT_EffectList holds each kind once.
	const kept = (current?.effects ?? []).filter(effect => !op.kinds.includes(effect.kind))
	const effects: EffectList = { effects: [...kept, ...op.effects.map(effect => cloneModel(effect))] }
	const held = deck.format === "odp" ? odpEffects(effects) : effects

	if (isRefused(held)) return held

	const result = setProps(node, { family: "shape", kind: "setProps", target: op.target, props: { effects: held } }, context, deck.format)

	return isRefused(result) ? result : { kind: "applied", inverse: result.inverse, op }
}

// The effects of a theme effect style a p:style a:effectRef names (§20.1.4.2.8), its phClr as the reference's colour.
function styleEffects(
	deck: Deck,
	node: SlideNode,
	ref: StyleMatrixRef,
	source: SourceReading | undefined
): EffectList | Refused | undefined {
	if (ref.idx <= 0) return undefined

	const theme = themeOf(deck.nodes, node)

	if (theme === undefined) return undefined
	if (source?.styleEffects === undefined) return refused("notImplemented", "a theme effect style")

	const list = source.styleEffects(theme.part, ref.idx)

	if (list === undefined || isRefused(list)) return list

	return { effects: list.effects.map(effect => ("color" in effect ? { ...effect, color: placed(ref, effect.color) } : effect)) }
}

// A theme style's colour with its phClr as the style reference's colour (§20.1.4.2).
function placed(ref: StyleMatrixRef, color: ColorModel): ColorModel {
	if (color.kind !== "scheme" || color.slot !== "phClr") return color

	const base = ref.color ?? BLACK_COLOR
	const mods = [...(base.mods ?? []), ...(color.mods ?? [])]

	return { ...base, ...(mods.length === 0 ? {} : { mods }) }
}

// The fill of a theme line style a p:style a:lnRef names (§20.1.4.2.19), its phClr as the reference's colour.
function styleLineFill(
	deck: Deck,
	node: SlideNode,
	ref: StyleMatrixRef,
	source: SourceReading | undefined
): FillProps | "none" | Refused | undefined {
	if (ref.idx <= 0) return undefined

	const theme = themeOf(deck.nodes, node)

	if (theme === undefined) return undefined
	if (source?.styleLine === undefined) return refused("notImplemented", "a theme line style")

	const line = source.styleLine(theme.part, ref.idx)

	if (line === undefined || isRefused(line)) return line

	return line.fill === undefined || line.fill === "none" ? line.fill : mappedFill(line.fill, color => placed(ref, color))
}

// A fill with each colour mapped; a picture holds none.
function mappedFill(fill: FillProps, map: (color: ColorModel) => ColorModel): FillProps {
	switch (fill.kind) {
		case "solid":
			return { ...fill, color: map(fill.color) }
		case "gradient":
			return { ...fill, stops: fill.stops.map(stop => ({ ...stop, color: map(stop.color) })) }
		case "pattern":
			return { ...fill, fg: map(fill.fg), bg: map(fill.bg) }
		default:
			return fill
	}
}

// A colour with its a:alpha replaced; opaque takes it off.
function withAlpha(color: ColorModel, alpha: number): ColorModel {
	const kept = (color.mods ?? []).filter(mod => mod.name !== "alpha")
	const mods = alpha >= 100_000 ? kept : [...kept, { name: "alpha", value: alpha }]
	const { mods: _mods, ...bare } = color

	return mods.length === 0 ? bare : { ...bare, mods }
}

// The line with its colours' alpha replaced: its own fill, else the theme line of the nearest level's p:style. A line
// that draws no fill stays as it is.
function alphaLine(
	deck: Deck,
	node: SlideNode,
	levels: readonly { readonly shape: ShapeNode }[],
	line: LineProps,
	alpha: number,
	source: SourceReading | undefined
): LineProps | Refused {
	if (!Number.isFinite(alpha)) return refused("malformed", "a line alpha")

	const style = levels.find(level => level.shape.style !== undefined)?.shape.style
	const fill = line.fill ?? (style === undefined ? undefined : styleLineFill(deck, node, style.ln, source))

	if (fill !== undefined && fill !== "none" && isRefused(fill)) return fill
	if (fill === undefined || fill === "none") return line

	const value = Math.min(100_000, Math.max(0, Math.round(alpha)))

	return { ...line, fill: mappedFill(fill, color => withAlpha(color, value)) }
}

// An effect list as an ODF graphic style holds it (§20.299 draw:shadow: one outer shadow, which keeps no alignment
// and never turns with its shape, as its reader takes it), else refused.
function odpEffects(effects: EffectList): EffectList | Refused {
	const unheld = odpEffectsRefusal(effects)

	if (unheld !== undefined) return unheld

	return {
		...effects,
		effects: effects.effects.map(effect => (effect.kind === "outerShdw" ? { ...effect, algn: "tl", rotWithShape: false } : effect))
	}
}

const BEVELS: ReadonlySet<string> = new Set(BEVEL_PRESETS)

// A top bevel as the shape writes it: its preset checked, its size whole EMU.
function heldBevel(bevel: Bevel | "none"): Bevel | "none" | Refused {
	if (bevel === "none") return bevel

	const size = (value: number): number | undefined =>
		Number.isFinite(value) && value >= 0 && value <= MAX_COORDINATE ? Math.round(value) : undefined
	const w = size(bevel.w)
	const h = size(bevel.h)

	if (!BEVELS.has(bevel.prst) || w === undefined || h === undefined) return refused("malformed", "a bevel")

	return { prst: bevel.prst, w, h }
}

// The setProps an inverse makes to put property groups back as they were (and the setName putting a name back): applied as
// given, since what the shape held is what its file holds (a fill or line setPropsOf would refuse or rewrite as new).
// Known by the op object, as replacingDelete.
const RESTORING = new WeakSet<object>()

export function restoringProps(target: ShapeRef, props: ShapePropsEdit): OpOf<"shape"> & { kind: "setProps" } {
	const op = { family: "shape", kind: "setProps", target, props } as const

	RESTORING.add(op)

	return op
}

// A setProps whose picture fill brings its image: the image registered, the fill naming it by its registry id (the
// op as applied keeps the id, so a redo names the same). In an ODP deck a new fill, line or effect list as an ODF
// graphic style holds it, else refused: a fill held as a drawing resource needs styles.xml.
function setPropsOf(
	deck: Deck,
	node: SlideNode,
	op: OpOf<"shape"> & { kind: "setProps" },
	context: ApplyContext
): (OpOf<"shape"> & { kind: "setProps" }) | Refused {
	if (RESTORING.has(op)) return op

	const fill = op.props.fill
	const picture = fill !== undefined && fill !== "none" && fill.kind === "picture" ? fill : undefined
	const ln = op.props.ln
	const effects = op.props.effects
	const bevel = op.props.bevel

	if (bevel !== undefined) {
		// ODF draws 3D only in a dr3d:scene, which a drawing shape's graphic style cannot give it.
		if (deck.format === "odp") return refused("unsupported", "a bevel on an ODF shape")

		const held = heldBevel(bevel)

		if (isRefused(held)) return held
		if (!sameDigest(held, bevel)) return setPropsOf(deck, node, { ...op, props: { ...op.props, bevel: held } }, context)
	}

	if (deck.format === "odp") {
		// An ODF picture is a draw:frame, which has no outline but its box.
		if (op.props.geometry !== undefined && findShape(node.shapes, op.target.id)?.shape.kind === "pic")
			return refused("unsupported", "an outline for an ODF picture")

		// An ODF line as its style holds it (a preset dash as lengths, ends as long as wide).
		if (ln !== undefined && ln !== "none") {
			const held = odpHeldLine(ln)

			if (!sameDigest(held, ln)) return setPropsOf(deck, node, { ...op, props: { ...op.props, ln: held } }, context)
		}

		if (effects !== undefined) {
			const held = odpEffects(effects)

			if (isRefused(held)) return held
			if (!sameDigest(held, effects)) return setPropsOf(deck, node, { ...op, props: { ...op.props, effects: held } }, context)
		}

		// A picture's fill is its image, not a drawing resource of its style.
		const resource =
			fill !== undefined && fill !== "none" && fill.kind !== "solid" && findShape(node.shapes, op.target.id)?.shape.kind !== "pic"

		if (resource) {
			// ODF writes a pattern as a bitmap tile (draw:fill-image), which reads back as a picture, not the pattern.
			if (fill.kind === "pattern") return refused("unsupported", "a pattern fill on an ODF shape")

			const stylesless = withoutStyles(deck, context)

			if (stylesless !== undefined) return stylesless
			// An ODF gradient turns with its shape (as its reader takes it).
			if (fill.kind === "gradient" && fill.rotWithShape !== true)
				return setPropsOf(deck, node, { ...op, props: { ...op.props, fill: { ...fill, rotWithShape: true } } }, context)
		}
	}

	if (op.image === undefined) {
		if (picture !== undefined && picture.part === undefined && picture.inserted === undefined)
			return refused("malformed", "a picture fill without its image")

		return op
	}

	if (picture === undefined) return refused("malformed", "an image without a picture fill")

	const checked = checkImage(op.image)

	if (checked !== undefined) return checked

	const { part: _part, ...rest } = picture

	return { ...op, props: { ...op.props, fill: { ...rest, inserted: registerInsertedImage(deck, op.image, picture.inserted) } } }
}

// setStyle, setAlt and setAction: a typed inverse for a shape an op made, a replacement for one backed by source.
// `typed`: the field's prior value is the whole of what the op changes (alt text, one action), so its typed value
// puts the shape back as it was even when it is backed by source (it fingerprints equal, so it is not re-written),
// without holding a copy of the shape and its markup.
function setField(
	node: SlideNode,
	target: ShapeRef,
	context: ApplyContext,
	typedBack: (shape: ShapeNode) => DeckOp,
	write: (shape: ShapeNode) => void,
	typed = false
): Inverse | Refused {
	const at = findShape(node.shapes, target.id)

	if (at === undefined) return refused("notFound", `shape ${String(target.id)}`)

	const locked = contentLock(at.shape)

	if (locked !== undefined) return locked

	const back = typed || at.shape.src === undefined ? { ops: [typedBack(at.shape)], bytes: 0 } : replaceInverse(node.ref, at, context)

	if (isRefused(back)) return back

	write(at.shape)
	bump(node)

	return back
}

// Hide or show shapes: the inverse sets each back to what it was (one op per prior value). A shape already as asked is
// left alone; none changing is no step.
function setHidden(node: SlideNode, op: OpOf<"shape"> & { kind: "setHidden" }): ApplyResult<typeof op> {
	if (op.shapes.length === 0) return refused("malformed", "no shapes")

	const changing: ShapeNode[] = []

	for (const id of new Set(op.shapes)) {
		const at = findShape(node.shapes, id)

		if (at === undefined) return refused("notFound", `shape ${String(id)}`)

		const locked = contentLock(at.shape)

		if (locked !== undefined) return locked
		if (at.shape.synthetic === true) return refused("unsupported", "a master's field shown on the slide")

		if (at.shape.hidden !== op.hidden) changing.push(at.shape)
	}

	if (changing.length === 0) return { kind: "applied", inverse: NOTHING, op }

	for (const shape of changing) shape.hidden = op.hidden

	bump(node)

	return {
		kind: "applied",
		inverse: {
			ops: [{ family: "shape", kind: "setHidden", slide: node.ref, shapes: changing.map(shape => shape.id), hidden: !op.hidden }],
			bytes: 0
		},
		op
	}
}

function insert(deck: Deck, node: SlideNode, op: OpOf<"shape"> & { kind: "insert" }, context: ApplyContext): ApplyResult<typeof op> {
	const siblings = siblingsOf(node, op.parent ?? 0)

	if (siblings === undefined) return refused("notFound", `group ${String(op.parent)}`)

	const shape = insertedShape(node, op, context)

	if (isRefused(shape)) return shape

	const used = idsOf(node.shapes)
	// newShapeId reads the slide as it is (the new shape not in it yet): ids handed out here skip those already taken.
	let next = context.newShapeId(node.ref)
	const fresh = (): number => {
		while (used.has(next)) next++

		return next
	}

	if (shape.id <= 0 || used.has(shape.id)) shape.id = fresh()

	used.add(shape.id)

	// An inserted group's children keep ids unique on the slide.
	if (shape.children !== undefined) {
		eachShape(shape.children, child => {
			if (child.id <= 0 || used.has(child.id)) child.id = fresh()

			used.add(child.id)
		})
	}

	restoreCharts(deck, [shape])
	siblings.splice(Math.max(0, Math.min(op.index ?? siblings.length, siblings.length)), 0, shape)
	bump(node)

	const applied = shape.id === op.shape.id ? op : { ...op, shape: { ...op.shape, id: shape.id } }

	return {
		kind: "applied",
		inverse: { ops: [{ family: "shape", kind: "delete", slide: node.ref, shapes: [shape.id] }], bytes: 0 },
		op: applied
	}
}

// What a copy of the shape's own state cannot be: one with a part it would share with its original (a chart, diagram,
// embedded object, medium or ink), markup kept whole, or a locked element. Such a shape duplicates from a copy of it
// (the op's `carried`, as a paste of it would be); a synthetic one never does. A placeholder's copy is a placeholder
// of the same slide, as a paste of it is.
export function duplicateRefusal(shape: ShapeNode): Refused | undefined {
	if (shape.lock !== undefined) return refused("locked", shape.lock)
	if (shape.synthetic === true || shape.kind === "opaque" || shape.kind === "ink" || shape.ink === true || shape.media !== undefined)
		return refused("unsupported", "this object is not duplicated")
	if (shape.kind === "frame" && shape.frame?.kind !== "table") return refused("unsupported", "this object is not duplicated")

	for (const child of shape.children ?? []) {
		const inner = duplicateRefusal(child)

		if (inner !== undefined) return inner
	}

	return undefined
}

function synthetic(shape: ShapeNode): boolean {
	return shape.synthetic === true || (shape.children ?? []).some(synthetic)
}

// The box a copy of `shape` takes, moved by (dx, dy): its own, else (a placeholder in its layout's place) the box it
// inherits, which the copy then holds as its own.
function movedBox(deck: Deck, node: SlideNode, shape: ShapeNode, dx: number, dy: number): Xfrm | undefined {
	const box = shape.xfrm ?? inheritLevels(deck, node, shape).levels.find(level => level.shape.xfrm !== undefined)?.shape.xfrm

	return box === undefined ? undefined : { ...box, x: Math.round(box.x + dx), y: Math.round(box.y + dy) }
}

// The markup of a group's members read from another place than the group (PastedShape members), outer ones first; one
// whose source no longer reads has none.
export function memberSources(
	group: ShapeNode,
	sourceBytes: (src: SourceRef) => Uint8Array | Refused,
	within: SourceRef | undefined = group.src
): NonNullable<PastedShape["members"]> {
	return (group.children ?? []).flatMap((member, k) => {
		const own = member.src !== undefined && (within === undefined || !sameDocument(member.src, within)) ? member.src : undefined
		const raw = own === undefined ? undefined : sourceBytes(own)
		const inner = memberSources(member, sourceBytes, own ?? within).map(({ at, raw }) => ({ at: [k, ...at], raw }))

		return raw === undefined || isRefused(raw) ? inner : [{ at: [k], raw }, ...inner]
	})
}

// A shape's typed state over its markup read again (`raw`: undefined for one without), and each of its `members` over
// theirs.
function readCopy(
	node: SlideNode,
	typed: ShapeNode,
	raw: Uint8Array | undefined,
	members: PastedShape["members"],
	context: ApplyContext
): ShapeNode | Refused {
	if (raw === undefined && (members ?? []).length === 0) return typed

	const reader = reading(context)

	if (reader === undefined) return refused("unsupported", "source markup cannot be read here")

	const read = raw === undefined ? undefined : reader.readShape(node, raw)

	if (isRefused(read)) return read

	const copy = read === undefined ? clone(typed) : overlay(typed, read)

	for (const { at, raw } of members ?? []) {
		const read = reader.readShape(node, raw)

		if (isRefused(read)) return read

		let from: ShapeNode | undefined = typed
		let to: ShapeNode[] | undefined = copy.children

		for (const [depth, k] of at.entries()) {
			from = from?.children?.[k]
			if (depth < at.length - 1) to = to?.[k]?.children
		}

		const last = at.at(-1) ?? -1

		if (from === undefined || to?.[last] === undefined) return refused("malformed", "a pasted group's member")

		to[last] = overlay(from, read)
	}

	return copy
}

function withoutSourceIds(shape: ShapeNode): void {
	delete shape.sourceId

	for (const child of shape.children ?? []) withoutSourceIds(child)
}

// The copy of a shape: its typed state over its source markup read again as a new element of the slide (a source
// of its own, so the original's stays the original's). A group an op made has none: each member's is read.
function copyOf(node: SlideNode, shape: ShapeNode, context: ApplyContext): ShapeNode | Refused {
	const raw = rawOf(shape, context)

	if (isRefused(raw)) return raw

	const copy = readCopy(
		node,
		clone(shape),
		raw,
		memberSources(shape, src => heldBytes(context, src)),
		context
	)

	if (isRefused(copy)) return copy

	withoutSourceIds(copy)

	return copy
}

function duplicate(deck: Deck, node: SlideNode, op: OpOf<"shape"> & { kind: "duplicate" }, context: ApplyContext): ApplyResult<typeof op> {
	if (
		op.shapes.length === 0 ||
		new Set(op.shapes).size !== op.shapes.length ||
		(op.ids !== undefined && op.ids.length !== op.shapes.length)
	)
		return refused("malformed", "duplicate")
	if (!Number.isFinite(op.dx) || !Number.isFinite(op.dy)) return refused("malformed", "offset")
	if (op.carried !== undefined && op.carried.shapes.length !== op.shapes.length) return refused("malformed", "duplicate")

	const found: { readonly at: At; readonly siblings: ShapeNode[] }[] = []

	for (const id of op.shapes) {
		const at = findShape(node.shapes, id)

		if (at === undefined) return refused("notFound", `shape ${String(id)}`)

		const blocked =
			op.carried === undefined
				? duplicateRefusal(at.shape)
				: synthetic(at.shape)
					? refused("unsupported", "this object is not duplicated")
					: undefined

		if (blocked !== undefined) return blocked

		const siblings = siblingsOf(node, at.parent)

		if (siblings === undefined) return refused("notFound", `group ${String(at.parent)}`)

		found.push({ at, siblings })
	}

	// Copies read from what the copy carried (their relationships given to the slide), else from each shape's own state.
	const read = op.carried === undefined ? undefined : readCopies(deck, node, op.carried, context)

	if (read !== undefined && isRefused(read)) return read

	const copies: { readonly copy: ShapeNode; readonly siblings: ShapeNode[] }[] = []

	for (const [k, { at, siblings }] of found.entries()) {
		const copy = read === undefined ? copyOf(node, at.shape, context) : read.copies[k]

		if (copy === undefined) return refused("malformed", "duplicate")
		if (isRefused(copy)) return copy

		// In its original's space (a copy carried for a group's member holds the box it shows on the slide).
		const box = movedBox(deck, node, at.shape, op.dx, op.dy)

		if (box === undefined) delete copy.xfrm
		else copy.xfrm = box

		copies.push({ copy, siblings })
	}

	const used = idsOf(node.shapes)
	let next = context.newShapeId(node.ref)
	const fresh = (): number => {
		while (used.has(next)) next++

		return next
	}
	const ids: number[] = []
	const renamed = new Map<number, number>()

	copies.forEach(({ copy, siblings }, k) => {
		const wanted = op.ids?.[k]

		copy.id = wanted !== undefined && wanted > 0 && !used.has(wanted) ? wanted : fresh()
		renamed.set(op.shapes[k] ?? 0, copy.id)
		used.add(copy.id)
		ids.push(copy.id)

		if (copy.children !== undefined) {
			eachShape(copy.children, child => {
				const was = child.id

				child.id = fresh()
				renamed.set(was, child.id)
				used.add(child.id)
			})
		}

		siblings.push(copy)
	})
	regluedCopies(
		copies.map(({ copy }) => copy),
		renamed
	)

	if (deck.format === "odp") refitGroups(node.shapes, new Set(ids))

	bump(node)

	return {
		kind: "applied",
		inverse: { ops: [{ family: "shape", kind: "delete", slide: node.ref, shapes: ids }], bytes: 0 },
		op:
			op.carried === undefined || read === undefined
				? { ...op, ids }
				: {
						...op,
						carried: carriedAsApplied(op.carried, read.raws, read.relationships),
						ids
					}
	}
}

// A carry as its slide took it: the markup renamed, the relationships under the slide's ids (a redo gives the same).
function carriedAsApplied(
	carry: DuplicateCarry,
	raws: readonly Uint8Array[],
	relationships: readonly CarriedRelationship[]
): DuplicateCarry {
	const { relationships: _relationships, ...rest } = carry

	return {
		...rest,
		shapes: carry.shapes.map((shape, k) => (shape.raw === undefined ? shape : { ...shape, raw: raws[k] ?? shape.raw })),
		...(relationships.length === 0 ? {} : { relationships })
	}
}

// Copied elements read as new elements of the slide: their relationships given to it first (the markup renamed to
// match), each read from its markup with its typed state over it where it has one, the images the copy took along
// back under their own ids (the registry, or a later save, let go of them).
function readCopies(
	deck: Deck,
	node: SlideNode,
	carry: DuplicateCarry,
	context: ApplyContext
):
	| { readonly copies: ShapeNode[]; readonly raws: readonly Uint8Array[]; readonly relationships: readonly CarriedRelationship[] }
	| Refused {
	const reader = reading(context)

	if (reader === undefined) return refused("unsupported", "pasted markup cannot be read here")

	if (carry.shapes.some(shape => shape.raw === undefined && shape.shape === undefined))
		return refused("malformed", "an empty pasted shape")

	// The markup of each element (empty for one with typed state only), renamed together.
	const empty = new Uint8Array(0)
	let raws: readonly Uint8Array[] = carry.shapes.map(shape => shape.raw ?? empty)
	let relationships: readonly CarriedRelationship[] = carry.relationships ?? []

	if (relationships.length > 0) {
		if (reader.carry === undefined) return refused("unsupported", "relationships of pasted markup")

		const carried = reader.carry(
			node,
			raws.filter(raw => raw.length > 0),
			relationships
		)

		if (isRefused(carried)) return carried

		let at = 0

		raws = raws.map(raw => (raw.length > 0 ? (carried.raws[at++] ?? raw) : raw))
		relationships = carried.relationships
	}

	const copies: ShapeNode[] = []

	for (const [k, raw] of raws.entries()) {
		const typed = carry.shapes[k]?.shape
		const copy =
			typed === undefined
				? reader.readShape(node, raw)
				: readCopy(node, clone(typed), raw.length === 0 ? undefined : raw, carry.shapes[k]?.members, context)

		if (isRefused(copy)) return copy

		withoutSourceIds(copy)
		copies.push(copy)
	}

	const images = carry.images === undefined ? undefined : new Set(carry.images.map(image => image.id))

	if (namesLostImage(deck, copies, images)) return refused("notFound", "an image no longer held")

	for (const { id, image } of carry.images ?? []) reinstateInsertedImage(deck, id, image)

	return { copies, raws, relationships }
}

// Paste: each element read from its markup as a new element of the slide (with its relationships given to the slide
// first), its typed state over it where the op holds one, moved by (dx, dy) and put on top. Ids as duplicate gives them.
function paste(deck: Deck, node: SlideNode, op: OpOf<"shape"> & { kind: "paste" }, context: ApplyContext): ApplyResult<typeof op> {
	if (op.shapes.length === 0 || (op.ids !== undefined && op.ids.length !== op.shapes.length)) return refused("malformed", "paste")
	if (!Number.isFinite(op.dx) || !Number.isFinite(op.dy)) return refused("malformed", "offset")

	const read = readCopies(deck, node, op, context)

	if (isRefused(read)) return read

	const { copies, raws, relationships } = read

	for (const copy of copies)
		if (copy.xfrm !== undefined) copy.xfrm = { ...copy.xfrm, x: Math.round(copy.xfrm.x + op.dx), y: Math.round(copy.xfrm.y + op.dy) }

	const used = idsOf(node.shapes)
	let next = context.newShapeId(node.ref)
	const fresh = (): number => {
		while (used.has(next)) next++

		return next
	}
	const ids: number[] = []
	// The ids the copies were read with (their markup's, as copied) to the ones they are given.
	const renamed = new Map<number, number>()

	copies.forEach((copy, k) => {
		const wanted = op.ids?.[k]
		const was = copy.id

		copy.id = wanted !== undefined && wanted > 0 && !used.has(wanted) ? wanted : fresh()
		if (!renamed.has(was)) renamed.set(was, copy.id)
		used.add(copy.id)
		ids.push(copy.id)

		if (copy.children !== undefined) {
			eachShape(copy.children, child => {
				const before = child.id

				if (child.id <= 0 || used.has(child.id)) child.id = fresh()
				if (!renamed.has(before)) renamed.set(before, child.id)

				used.add(child.id)
			})
		}

		node.shapes.push(copy)
	})
	regluedCopies(copies, renamed)

	if (deck.format === "odp") refitGroups(node.shapes, new Set(ids))

	bump(node)

	return {
		kind: "applied",
		inverse: { ops: [{ family: "shape", kind: "delete", slide: node.ref, shapes: ids }], bytes: 0 },
		op: {
			...op,
			shapes: op.shapes.map((shape, k) => (shape.raw === undefined ? shape : { ...shape, raw: raws[k] ?? shape.raw })),
			...(relationships.length === 0 ? {} : { relationships }),
			ids
		}
	}
}

function remove(node: SlideNode, op: OpOf<"shape"> & { kind: "delete" }, context: ApplyContext): ApplyResult<typeof op> {
	const found: At[] = []

	if (op.shapes.length === 0) return refused("malformed", "no shapes")

	for (const id of new Set(op.shapes)) {
		const at = findShape(node.shapes, id)

		if (at === undefined) return refused("notFound", `shape ${String(id)}`)

		const locked = structureLock(at.shape)

		if (locked !== undefined) return locked

		found.push(at)
	}

	// A shape inside a group also deleted goes with its group.
	const removed = found.filter(
		item =>
			!found.some(
				other =>
					other !== item && other.shape.children !== undefined && findShape(other.shape.children, item.shape.id) !== undefined
			)
	)
	const back: DeckOp[] = []

	for (const item of [...removed].sort((a, b) => a.index - b.index)) {
		const put = reinsert(node.ref, item.shape, item.parent, item.index, context)

		if (isRefused(put)) return put

		for (const each of put) back.push(each)
	}

	// The effects that animate the removed shapes (or that a click on one of them triggers) go with them, as in
	// PowerPoint; the inverse puts the slide's timing back first, so a refusal there leaves nothing half undone.
	const gone = new Set<number>()

	for (const item of removed) collectIds(item.shape, gone)

	// An inverse's delete the same inverse puts the shapes back after keeps their effects.
	const effects = REPLACING.has(op) ? undefined : withoutEffects(node, gone, context)

	if (effects !== undefined) back.unshift(effects.back)

	for (const item of removed) {
		const siblings = siblingsOf(node, item.parent)
		const index = siblings?.indexOf(item.shape) ?? -1

		if (siblings !== undefined && index >= 0) siblings.splice(index, 1)
	}

	bump(node)

	const inverse = inverseOf(back)

	return { kind: "applied", inverse: { ops: inverse.ops, bytes: inverse.bytes + (effects?.bytes ?? 0) }, op }
}

// The slide's timing without what animates the shapes `gone`, or is triggered by one; the op that puts it back and the
// bytes that holds. Undefined when nothing names them.
function withoutEffects(
	node: SlideNode,
	gone: ReadonlySet<number>,
	context: ApplyContext
): { readonly back: DeckOp; readonly bytes: number } | undefined {
	const timing = node.timing

	if (timing === undefined || !timingTargets(timing, gone)) return undefined

	const roots: TimeNode[] = []
	const pruned = withoutShapes(timing, gone, roots)
	// The inverse keeps a copy of its own (the live tree shares the nodes the pruning kept). In it, each removed subtree is
	// marked (ctn.raw: its source markup, empty where that is not what it holds) as what the undo puts back into the
	// slide's timing as it then is, written as it was even once a save took its source out.
	const prior = cloneModel(timing)
	const removedRoots = new Set(roots)
	let bytes = 0
	// `covered`: under a container held whole. Its effects are held by themselves too: an effect an earlier undo puts back
	// beside them is not in the container's markup.
	const mark = (live: TimeNode, held: TimeNode, depth: number, removed: boolean, covered: boolean): void => {
		const gone = removed || removedRoots.has(live)
		const container = holdsEffects(live, depth)
		let under = covered

		delete held.ctn.raw

		if (gone && !(covered && container)) {
			const source = live.ctn.src === undefined ? undefined : heldBytes(context, live.ctn.src)
			const raw = source instanceof Uint8Array ? source : live.ctn.raw

			if (raw !== undefined && (!container || live.ctn.src === undefined || holdsJustItsEffects(raw, live, depth, context))) {
				holdMarkup(held.ctn, raw)
				bytes += raw.length
				under = true
			} else if (!removed) holdMarkup(held.ctn, new Uint8Array(0))

			if (!container) return
		}

		live.ctn.children.forEach((child, k) => {
			const copy = held.ctn.children[k]

			if (copy !== undefined) mark(child, copy, depth + 1, gone, under)
		})
	}

	mark(timing.root, prior.root, 0, false, false)

	if (pruned === undefined) delete node.timing
	else node.timing = pruned

	return { back: { family: "timing", kind: "setTiming", slide: node.ref, timing: prior }, bytes }
}

// Whether the source markup of a node that holds effects holds the ones it has now and no others: a step not saved yet may
// have taken one out, added one or moved others into it.
function holdsJustItsEffects(markup: Uint8Array, container: TimeNode, depth: number, context: ApplyContext): boolean {
	// Without the declarations an element is given to be read on its own.
	const textOf = (bytes: Uint8Array): string => decodeUtf8(bytes).replace(/\sxmlns(?::[\w.-]+)?="[^"]*"/gu, "")
	const text = textOf(markup)
	let containers = 0
	let rest = ""
	let at = 0
	const visit = (node: TimeNode, depth: number): boolean => {
		if (node.ctn.src === undefined) return false

		if (holdsEffects(node, depth)) {
			containers++

			return node.ctn.children.every(child => visit(child, depth + 1))
		}

		const bytes = context.sourceBytes(node.ctn.src)
		const own = bytes instanceof Uint8Array ? textOf(bytes) : undefined
		const found = own === undefined ? -1 : text.indexOf(own, at)

		if (own === undefined || found < 0) return false

		rest += text.slice(at, found)
		at = found + own.length

		return true
	}

	if (!visit(container, depth)) return false

	rest += text.slice(at)

	return [...rest.matchAll(container.ctn.src?.format === "odp" ? /<anim:/gu : /<(?:[\w.-]+:)?cTn[\s/>]/gu)].length === containers
}

function collectIds(shape: ShapeNode, into: Set<number>): void {
	into.add(shape.id)

	for (const child of shape.children ?? []) collectIds(child, into)
}

// The element replaced by `raw` exactly (no typed overlay): the shape as that markup reads.
function restore(node: SlideNode, op: OpOf<"shape"> & { kind: "restore" }, context: ApplyContext): ApplyResult<typeof op> {
	const at = findShape(node.shapes, op.target.id)

	if (at === undefined) return refused("notFound", `shape ${String(op.target.id)}`)

	const reader = reading(context)

	if (reader === undefined) return refused("stale", "source markup cannot be read back here")

	const read = reader.readShape(node, op.raw)

	if (isRefused(read)) return read

	const back = replaceInverse(node.ref, at, context)

	if (isRefused(back)) return back

	const siblings = siblingsOf(node, at.parent)

	if (siblings === undefined) return refused("notFound", `group ${String(at.parent)}`)

	read.id = at.shape.id
	siblings[at.index] = read
	bump(node)

	return { kind: "applied", inverse: back, op }
}

// A group's box without a child space (no a:chOff/a:chExt) maps its children one to one (ECMA-376 §20.1.7.5): a new
// box takes the child space the children were placed in, the old box (or the new one when it had none), so they
// move and scale with the group.
function withChildSpace(xfrm: Xfrm, prior: Xfrm | undefined): Xfrm {
	if (xfrm.chX !== undefined || xfrm.chY !== undefined || xfrm.chCx !== undefined || xfrm.chCy !== undefined) return { ...xfrm }

	const space = prior ?? xfrm

	return {
		...xfrm,
		chX: space.chX ?? space.x,
		chY: space.chY ?? space.y,
		chCx: space.chCx ?? space.cx,
		chCy: space.chCy ?? space.cy
	}
}

// ST_Coordinate's range (§20.1.10.16); a size is ST_PositiveCoordinate (§20.1.10.42).
const MAX_COORDINATE = 27_273_042_316_900

// Whether a box an op sets is whole: every field present, finite and in range (a partial one would reach the writer and
// fail every later save).
function wellFormedXfrm(xfrm: Xfrm): boolean {
	const coordinate = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_COORDINATE
	const size = (value: unknown): boolean => coordinate(value) && (value as number) >= 0
	const child = xfrm as Partial<Record<"chX" | "chY" | "chCx" | "chCy", unknown>>

	return (
		coordinate(xfrm.x) &&
		coordinate(xfrm.y) &&
		size(xfrm.cx) &&
		size(xfrm.cy) &&
		typeof xfrm.rot === "number" &&
		Number.isFinite(xfrm.rot) &&
		typeof xfrm.flipH === "boolean" &&
		typeof xfrm.flipV === "boolean" &&
		(child.chX === undefined || coordinate(child.chX)) &&
		(child.chY === undefined || coordinate(child.chY)) &&
		(child.chCx === undefined || size(child.chCx)) &&
		(child.chCy === undefined || size(child.chCy))
	)
}

function setXfrm(node: SlideNode, op: OpOf<"shape"> & { kind: "setXfrm" }, context: ApplyContext): ApplyResult<typeof op> {
	if (op.xfrm !== undefined && !wellFormedXfrm(op.xfrm)) return refused("malformed", "a box without all its fields in range")

	const at = findShape(node.shapes, op.target.id)

	if (at === undefined) return refused("notFound", `shape ${String(op.target.id)}`)

	const locked = moveLock(at.shape, context)

	if (locked !== undefined) return locked

	const flip = frameFlip(at.shape, op.xfrm)

	if (flip !== undefined) return flip

	const prior = at.shape.xfrm

	if (op.xfrm === undefined) delete at.shape.xfrm
	else at.shape.xfrm = at.shape.kind === "grpSp" ? withChildSpace(op.xfrm, prior) : { ...op.xfrm }

	bump(node)

	return {
		kind: "applied",
		inverse: {
			ops: [{ family: "shape", kind: "setXfrm", target: op.target, xfrm: prior === undefined ? undefined : { ...prior } }],
			bytes: 0
		},
		op
	}
}

// The shapes of a tree by id, groups' children included; the first of an id in document order.
function shapeIndex(shapes: readonly ShapeNode[]): Map<number, ShapeNode> {
	const out = new Map<number, ShapeNode>()
	const stack = [...shapes].reverse()

	for (let shape = stack.pop(); shape !== undefined; shape = stack.pop()) {
		if (!out.has(shape.id)) out.set(shape.id, shape)
		if (shape.children !== undefined) for (let k = shape.children.length - 1; k >= 0; k--) stack.push(shape.children[k] as ShapeNode)
	}

	return out
}

// setXfrm for several shapes as one step; refused whole when one is missing, named twice or cannot move.
function setXfrms(node: SlideNode, op: OpOf<"shape"> & { kind: "setXfrms" }, context: ApplyContext): ApplyResult<typeof op> {
	if (op.xfrms.length === 0) return refused("malformed", "no shapes")
	if (op.xfrms.some(({ xfrm }) => xfrm !== undefined && !wellFormedXfrm(xfrm)))
		return refused("malformed", "a box without all its fields in range")

	const shapes: ShapeNode[] = []
	const seen = new Set<number>()
	// Each shape of the slide by id, found in one walk (the first in document order, as findShape finds it).
	const byId = shapeIndex(node.shapes)

	for (const { id, xfrm } of op.xfrms) {
		if (seen.has(id)) return refused("malformed", `shape ${String(id)} twice`)

		seen.add(id)

		const shape = byId.get(id)

		if (shape === undefined) return refused("notFound", `shape ${String(id)}`)

		const locked = moveLock(shape, context)

		if (locked !== undefined) return locked

		const flip = frameFlip(shape, xfrm)

		if (flip !== undefined) return flip

		shapes.push(shape)
	}

	const back: { id: number; xfrm: Xfrm | undefined; geometry?: Geometry }[] = []

	op.xfrms.forEach(({ xfrm, geometry }, index) => {
		const shape = shapes[index] as ShapeNode
		const prior = shape.xfrm
		// A connector's route is set with its box only in place of a route it has.
		const held = shape.props?.geometry
		const route = geometry?.kind === "custom" && shape.kind === "cxnSp" && held?.kind === "custom" ? held : undefined

		back.push({
			id: shape.id,
			xfrm: prior === undefined ? undefined : { ...prior },
			...(route === undefined ? {} : { geometry: route })
		})

		if (xfrm === undefined) delete shape.xfrm
		else shape.xfrm = shape.kind === "grpSp" ? withChildSpace(xfrm, prior) : { ...xfrm }

		// A connector's route set with its box (an end dragged, a re-route undone).
		if (route !== undefined && geometry !== undefined) shape.props = { ...shape.props, geometry }
	})
	bump(node)

	return { kind: "applied", inverse: { ops: [{ family: "shape", kind: "setXfrms", slide: node.ref, xfrms: back }], bytes: 0 }, op }
}

function carries(text: string | undefined): boolean {
	return text === undefined || xmlCarries(text)
}

// The slide-space centres (EMU) of the shapes in `ids`: each one's box (a placeholder without its own takes the one
// it inherits, a box no level gives is the zero box at the origin, MS-OI29500 §2.1.1284) through its groups' boxes.
function slideCentres(deck: Deck, node: SlideNode, ids: ReadonlySet<number>): Map<number, { x: number; y: number }> {
	const out = new Map<number, { x: number; y: number }>()
	const walk = (shapes: readonly ShapeNode[], groups: readonly Xfrm[]): void => {
		for (const shape of shapes) {
			if (out.size === ids.size) return

			if (ids.has(shape.id)) {
				const box = shape.xfrm ?? inheritLevels(deck, node, shape).levels.find(level => level.shape.xfrm !== undefined)?.shape.xfrm
				let centre = box === undefined ? { x: 0, y: 0 } : { x: box.x + box.cx / 2, y: box.y + box.cy / 2 }

				for (let k = groups.length - 1; k >= 0; k--) centre = toParent(groups[k] as Xfrm, centre.x, centre.y)

				out.set(shape.id, centre)
			}

			if (shape.children !== undefined && shape.xfrm !== undefined) walk(shape.children, [...groups, shape.xfrm])
			else if (shape.children !== undefined) walk(shape.children, groups)
		}
	}

	walk(node.shapes, [])

	return out
}

// A move of shapes with locked motion paths shifts those paths back by how far their shapes' centres moved on the
// slide (a shape inside a moved or resized group included), in the same step. The inverse puts the boxes back first
// (which shifts the paths back by the same rule), then the paths as they were.
function withLockedPaths(deck: Deck, node: SlideNode, move: () => ApplyResult<ShapeOp>, context: ApplyContext): ApplyResult<ShapeOp> {
	const locked = new Set(
		motionBehaviors(node.timing)
			.filter(motion => motion.pathEditMode === "fixed")
			.map(motion => motion.shape)
	)

	if (locked.size === 0) return move()

	const before = slideCentres(deck, node, locked)
	const result = move()

	if (isRefused(result)) return result

	const after = slideCentres(deck, node, locked)
	const moves: { id: number; dx: number; dy: number }[] = []

	for (const [id, prior] of before) {
		const now = after.get(id)

		if (now !== undefined) moves.push({ id, dx: now.x - prior.x, dy: now.y - prior.y })
	}

	const inverses: DeckOp[] = []
	let bytes = result.inverse.bytes

	for (const op of lockedPathOps(node, moves, deck.size)) {
		const applied = applyMotionPath.apply(deck, op, context)

		// A path that cannot be shifted (refused) moves with its shape, as an unlocked one does.
		if (isRefused(applied)) continue

		inverses.unshift(...applied.inverse.ops)
		bytes += applied.inverse.bytes
	}

	return inverses.length === 0 ? result : { ...result, inverse: { ops: [...result.inverse.ops, ...inverses], bytes } }
}

// An ODP deck's groups that hold moved shapes take their members' bounds again (an ODP group's box is where its members
// are, as the reader reads it); an undo moves the members back and refits them the same way.
function refitted<R>(deck: Deck, node: SlideNode, ids: readonly number[], result: R): R {
	if (deck.format === "odp" && !isRefused(result as unknown)) refitGroups(node.shapes, new Set(ids))

	return result
}

// A pptx group whose members moved, were copied in or deleted takes their bounds again, as PowerPoint keeps a group's
// box: the fit keeps the mapping, so nothing moves on the slide. Groups the file locks against moving keep theirs.
// The inverse sets every fitted group's box back exactly, after the members (an ODP deck refits through refitted).
function fitted<O extends ShapeOp>(
	deck: Deck,
	node: SlideNode,
	ids: readonly number[],
	context: ApplyContext,
	run: () => ApplyResult<O>
): ApplyResult<O> {
	if (deck.format === "odp") return run()

	const holders = holdingGroups(node.shapes, new Set(ids))

	if (holders.length === 0) return run()

	const result = run()

	if (isRefused(result)) return result

	const priors: { id: number; xfrm: Xfrm }[] = []

	for (const group of holders) {
		const prior = group.xfrm

		if (prior === undefined || moveLock(group, context) !== undefined || findShape(node.shapes, group.id)?.shape !== group) continue

		const next = fittedGroupXfrm(group)

		if (next === undefined) continue

		priors.push({ id: group.id, xfrm: { ...prior } })
		group.xfrm = next
	}

	if (priors.length === 0) return result

	bump(node)

	return {
		...result,
		inverse: {
			ops: [...result.inverse.ops, { family: "shape", kind: "setXfrms", slide: node.ref, xfrms: priors, exact: true }],
			bytes: result.inverse.bytes
		}
	}
}

// A move that carries the connectors glued to what it moves along (connectors.ts).
function glued<O extends ShapeOp>(deck: Deck, node: SlideNode, context: ApplyContext, run: () => ApplyResult<O>): ApplyResult<O> {
	return withGluedEnds(deck, node, context, (shape, at) => moveLock(shape, at) === undefined, run)
}

// A connector's glued ends. Ends the slide cannot hold (validConnection) are dropped; the op as applied carries what
// was set.
function setConnection(node: SlideNode, op: OpOf<"shape"> & { kind: "setConnection" }): ApplyResult<typeof op> {
	const at = findShape(node.shapes, op.target.id)

	if (at === undefined) return refused("notFound", `shape ${String(op.target.id)}`)
	if (at.shape.kind !== "cxnSp") return refused("malformed", "not a connector")

	const locked = contentLock(at.shape)

	if (locked !== undefined) return locked

	const prior = at.shape.connection
	const next = validConnection(node.shapes, at.shape, op.connection)

	if (next === undefined) delete at.shape.connection
	else at.shape.connection = next

	bump(node)

	return {
		kind: "applied",
		inverse: { ops: [{ family: "shape", kind: "setConnection", target: op.target, connection: prior }], bytes: 0 },
		op: { ...op, connection: next }
	}
}

function applied<O extends ShapeOp>(back: Inverse | Refused, op: O): ApplyResult<O> {
	return isRefused(back) ? back : { kind: "applied", inverse: back, op }
}

function applyOne(deck: Deck, op: ShapeOp, context: ApplyContext): ApplyResult<ShapeOp> {
	if (deck.gate.length > 0) return refused("viewOnly", deck.gate.join(","))

	const node = nodeOf(deck, "slide" in op ? op.slide : op.target.slide)

	if (isRefused(node)) return node

	switch (op.kind) {
		case "insert":
			return namesLostImage(deck, op.shape) ? refused("notFound", "an image no longer held") : insert(deck, node, op, context)
		case "delete": {
			const run = (): ApplyResult<ShapeOp> => remove(node, op, context)

			// An inverse's delete is followed by the insert of the same ids: the ends glued to them stay, and so do the boxes
			// of the groups holding them (fitted to what is left meanwhile, a group would come back smaller than it was).
			return REPLACING.has(op) ? run() : withoutDanglingEnds(node, () => fitted(deck, node, op.shapes, context, run))
		}
		case "setXfrm":
			return refitted(
				deck,
				node,
				[op.target.id],
				glued(deck, node, context, () =>
					fitted(deck, node, [op.target.id], context, () =>
						withLockedPaths(deck, node, () => setXfrm(node, op, context), context)
					)
				)
			)
		case "setXfrms": {
			const ids = op.xfrms.map(each => each.id)
			const move = (): ApplyResult<ShapeOp> => withLockedPaths(deck, node, () => setXfrms(node, op, context), context)

			return refitted(
				deck,
				node,
				ids,
				op.exact === true ? move() : glued(deck, node, context, () => fitted(deck, node, ids, context, move))
			)
		}
		case "setConnection":
			return setConnection(node, op)
		case "restore":
			return restore(node, op, context)
		case "setProps": {
			const given = setPropsOf(deck, node, op, context)

			if (isRefused(given)) return given

			// A fill or line the page held (a picture fill naming an image the registry let go of) no save could write.
			return namesLostImage(deck, given.props)
				? refused("notFound", "an image no longer held")
				: setProps(node, given, context, deck.format)
		}
		case "patchLine":
			return patchLine(deck, node, op, context)
		case "patchEffects":
			return patchEffects(deck, node, op, context)
		case "setStyle":
			return applied(
				setField(
					node,
					op.target,
					context,
					shape => ({
						family: "shape",
						kind: "setStyle",
						target: op.target,
						style: shape.style === undefined ? undefined : clone(shape.style)
					}),
					shape => {
						if (op.style === undefined) delete shape.style
						else shape.style = clone(op.style)
					}
				),
				op
			)
		case "setAlt":
			// Text the writer could not carry would read back as another value and refuse the save.
			if (op.alt !== undefined && (!carries(op.alt.descr) || !carries(op.alt.title)))
				return refused("malformed", "alt text holds characters XML cannot carry")

			return applied(
				setField(
					node,
					op.target,
					context,
					shape => ({
						family: "shape",
						kind: "setAlt",
						target: op.target,
						alt: shape.alt === undefined ? undefined : { ...shape.alt }
					}),
					shape => {
						if (op.alt === undefined) delete shape.alt
						else shape.alt = { ...op.alt }
					},
					true
				),
				op
			)
		case "setAction":
			// A url the reader would not read back as one (a space, a control character) would refuse every save.
			if (op.action?.kind === "url" && classifyHref(op.action.href).kind !== "url")
				return refused("malformed", "not a link the deck can carry")

			return applied(
				setField(
					node,
					op.target,
					context,
					shape => {
						const prior = shape.actions?.[op.trigger]

						return {
							family: "shape",
							kind: "setAction",
							target: op.target,
							trigger: op.trigger,
							action: prior === undefined ? undefined : clone(prior)
						}
					},
					shape => {
						const actions = { ...shape.actions }

						if (op.action === undefined) delete actions[op.trigger]
						else actions[op.trigger] = clone(op.action)

						if (actions.click === undefined && actions.hover === undefined) delete shape.actions
						else shape.actions = actions
					},
					true
				),
				op
			)
		case "zOrder":
			return zOrder(node, op, context)
		case "setHidden":
			return setHidden(node, op)
		case "setName": {
			// A name the writer could not carry would read back as another and refuse the save; an empty one is no name (an
			// inverse gives back the one the file has, or none).
			if (!RESTORING.has(op) && (op.name.trim() === "" || !carries(op.name)))
				return refused("malformed", "not a name the deck can carry")

			const synthetic = findShape(node.shapes, op.target.id)?.shape.synthetic === true

			if (synthetic) return refused("unsupported", "a master's field shown on the slide")

			return applied(
				setField(
					node,
					op.target,
					context,
					shape => {
						const back: DeckOp = { family: "shape", kind: "setName", target: op.target, name: shape.name }

						RESTORING.add(back)

						return back
					},
					shape => {
						shape.name = op.name
					},
					true
				),
				op
			)
		}
		case "group":
			return group(deck, node, op, context)
		case "ungroup":
			return ungroup(node, op, context)
		case "duplicate":
			// The copies join their originals' groups.
			return fitted(deck, node, op.shapes, context, () => duplicate(deck, node, op, context))
		case "paste":
			return paste(deck, node, op, context)
		case "align":
			return glued(deck, node, context, () => fitted(deck, node, op.shapes, context, () => align(deck, node, op, context)))
		case "distribute":
			return glued(deck, node, context, () => fitted(deck, node, op.shapes, context, () => distribute(deck, node, op, context)))
	}
}

// What a shape op names. Ops that move shapes between groups (group, ungroup) also touch what their inverse names,
// which the history adds (engine: touches of the op as applied and of its inverse).
function shapeTouches(op: ShapeOp): readonly Touch[] {
	switch (op.kind) {
		case "insert":
			return [nodeTouch(op.slide, op.shape.id)]
		// A delete that takes effects out of the slide's timing names it through its inverse (timing.setTiming).
		case "delete":
		case "zOrder":
		case "setHidden":
			return op.shapes.map(id => nodeTouch(op.slide, id))
		case "setXfrm":
			return [{ kind: "shape", slide: op.target.slide, shape: op.target.id, dirt: { kind: "xfrm" } }]
		case "restore":
		case "setName":
		case "setAlt":
		case "setAction":
		case "setConnection":
			return [nodeTouch(op.target.slide, op.target.id)]
		case "setProps":
			return (Object.keys(op.props) as (keyof ShapePropsEdit)[]).map(group => ({
				kind: "shape",
				slide: op.target.slide,
				shape: op.target.id,
				dirt: { kind: "props", group }
			}))
		case "patchLine":
			return [{ kind: "shape", slide: op.target.slide, shape: op.target.id, dirt: { kind: "props", group: "ln" } }]
		case "patchEffects":
			return [{ kind: "shape", slide: op.target.slide, shape: op.target.id, dirt: { kind: "props", group: "effects" } }]
		case "setStyle":
			return [{ kind: "shape", slide: op.target.slide, shape: op.target.id, dirt: { kind: "props", group: "style" } }]
		case "group":
			return [...(op.id === undefined ? [] : [nodeTouch(op.slide, op.id)]), ...op.shapes.map(id => nodeTouch(op.slide, id))]
		case "ungroup":
			return [nodeTouch(op.slide, op.group)]
		case "duplicate":
		case "paste":
			return (op.ids ?? []).map(id => nodeTouch(op.slide, id))
		case "align":
		case "distribute":
			return op.shapes.map(id => ({ kind: "shape", slide: op.slide, shape: id, dirt: { kind: "xfrm" } }) as const)
		case "setXfrms":
			return op.xfrms.map(({ id }) => ({ kind: "shape", slide: op.slide, shape: id, dirt: { kind: "xfrm" } }) as const)
	}
}

export const applyShape: ApplyFamily<ShapeOp> = {
	apply: applyOne,
	touches: shapeTouches
}
