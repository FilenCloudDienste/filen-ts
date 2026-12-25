import type { Node } from "prosemirror-model"
import { NodeSelection } from "prosemirror-state"
import { LINE_FLOATS, LineFloat } from "../../text/index"
import { docxSchema } from "../edit/schema"
import { Layer, OBJECT_FLOATS, OBJECT_INTS, ObjectKind, type ObjectTable, type PageDisplayList } from "../layout/index"
import { pageObjects } from "../layout/turns"
import { Item, type StoryPart } from "../model/index"
import type { PagedEditor } from "../paged/editor"
import type { StoryEdits } from "../paged/edits"
import type { ObjectHit, ObjectHitProvider } from "../paged/objects"
import { drawingState, type DrawingState } from "./edit"

// Pictures, shapes, charts and text boxes under a page point, front to back: the drawing (its position in the
// story being edited, or in the body when the story being edited is a text box of it), the bounds it is drawn in
// on the page, and, on the drawing the selection is, the resize handle the point is on ("handle:nw" ...
// "handle:w"). A press counts where the drawing is drawn, not in the empty corners a floating one's turn leaves in
// those bounds. A shape holding a text box is hit on its edge only (inside, a press goes to its text, as in Word);
// a drawing behind the text only where no line of text is; one thinner than a pointer can hit, such as a flat
// line, a little beside it too, where no other drawing of its layer is.

const nodes = docxSchema.nodes
// How far from a handle's centre, or a text box's edge, a press still counts (screen px).
export const HANDLE_GRAB = 10
export const DRAWING_HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const

export type DrawingHandle = (typeof DRAWING_HANDLES)[number]

// A handle's place on a box, as fractions of its width and height.
export const HANDLE_PLACES: Readonly<Record<DrawingHandle, readonly [number, number]>> = {
	nw: [0, 0],
	n: [0.5, 0],
	ne: [1, 0],
	e: [1, 0.5],
	se: [1, 1],
	s: [0.5, 1],
	sw: [0, 1],
	w: [0, 0.5]
}

export interface PageBox {
	readonly x: number
	readonly y: number
	readonly width: number
	readonly height: number
}

// The paragraph item holding item `item` of `part`, or -1.
function paragraphOf(part: StoryPart, item: number): number {
	for (let at = item; at >= 0; at = part.parent(at)) if (part.kinds[at] === Item.Paragraph) return at

	return -1
}

// The drawing nodes of a paragraph with their offsets in it, in order.
function drawingsIn(paragraph: Node): { node: Node; offset: number }[] {
	const out: { node: Node; offset: number }[] = []

	paragraph.forEach((child, offset) => {
		if (child.type === nodes.drawing) out.push({ node: child, offset })
	})

	return out
}

// Where item `item` of `part` (a laid-out drawing) stands in a story's editing document, or undefined.
export function positionIn(story: StoryEdits, part: StoryPart, item: number): number | undefined {
	const paragraph = paragraphOf(part, item)

	if (paragraph < 0) return undefined

	const found = story.paragraphOf(part.index, paragraph)

	if (found === undefined) return undefined

	// The paragraph as laid out (`shadow`, built from the part laid out) and as edited have their drawings in
	// the same order.
	const laid = drawingsIn(found.shadow)
	const edited = drawingsIn(found.node)
	const index = laid.findIndex(entry => {
		const own = entry.node.attrs["src"] as number

		return own >= 0 && own <= item && item < part.end(own)
	})
	const match = edited[index]

	return index < 0 || match === undefined || laid.length !== edited.length ? undefined : found.pos + 1 + match.offset
}

export function onText(page: PageDisplayList, x: number, y: number): boolean {
	const text = page.text

	for (let line = 0; line < text.lineCount; line++) {
		const f = line * LINE_FLOATS
		const left = text.lineFloats[f + LineFloat.X] ?? 0
		const top = text.lineFloats[f + LineFloat.TOP] ?? 0

		if (
			x >= left &&
			x <= left + (text.lineFloats[f + LineFloat.WIDTH] ?? 0) &&
			y >= top &&
			y <= top + (text.lineFloats[f + LineFloat.HEIGHT] ?? 0)
		)
			return true
	}

	return false
}

export interface Placed {
	readonly id: number
	readonly layer: number
	// As placed: a floating drawing's extent before its turn (floatTurn).
	readonly box: PageBox
}

// The objects on a page: those placed apart (floating), then those on its lines (inline: object fragments, the
// object's ascent above the baseline; upright on a section's sideways page), in drawing order.
export function placedObjects(page: PageDisplayList, objects: ObjectTable): Placed[] {
	const { count, floats, ints } = pageObjects(page, objects)
	const out: Placed[] = []

	for (let o = 0; o < count; o++) {
		const f = o * OBJECT_FLOATS

		out.push({
			id: ints[o * OBJECT_INTS] ?? -1,
			layer: ints[o * OBJECT_INTS + 1] ?? Layer.TEXT,
			box: { x: floats[f] ?? 0, y: floats[f + 1] ?? 0, width: floats[f + 2] ?? 0, height: floats[f + 3] ?? 0 }
		})
	}

	return out
}

// Whether `box` has no width or no height (a straight line across or down): nothing to scale, so no handles.
export function flatBox(box: PageBox): boolean {
	return box.width <= 0 || box.height <= 0
}

// The drawing node laid out as object `id`, in the story being edited or, while that is a text box, in the body.
export interface PlacedDrawing {
	readonly story: StoryEdits
	readonly pos: number
	readonly node: Node
}

export function placedDrawing(editor: PagedEditor, id: number): PlacedDrawing | undefined {
	const objects = editor.layout.objects
	const part = editor.edits.model.parts[objects.parts[id] ?? -1]
	const item = objects.items[id] ?? -1

	if (part === undefined || item < 0) return undefined

	for (const session of editor.story === editor.body.edits ? [editor.session] : [editor.session, editor.body.session]) {
		const story = session === editor.session ? editor.story : editor.body.edits
		const pos = positionIn(story, part, item)
		const node = pos === undefined ? undefined : session.state.doc.nodeAt(pos)

		if (pos !== undefined && node !== undefined && node !== null) return { story, pos, node }
	}

	return undefined
}

// How far a drawing laid out as object `id` is turned in the box it is placed in (degrees, clockwise): a floating one
// is placed by its extent and turned about its middle, an inline one's box already takes in its turn (its effect
// extent).
export function floatTurn(objects: ObjectTable, id: number, state: DrawingState): number {
	return objects.floats[id] === undefined ? 0 : state.rot
}

// The cosine and sine of a turn, exact at quarter turns.
function turnParts(rotation: number): readonly [number, number] {
	const angle = (rotation * Math.PI) / 180
	const cos = Math.cos(angle)
	const sin = Math.sin(angle)

	return rotation % 90 === 0 ? [Math.round(cos), Math.round(sin)] : [cos, sin]
}

// The bounds of `box` turned about its middle by `rotation` (floatTurn).
export function turnedBounds(box: PageBox, rotation: number): PageBox {
	if (rotation % 180 === 0) return box

	const [cos, sin] = turnParts(rotation)
	const width = box.width * Math.abs(cos) + box.height * Math.abs(sin)
	const height = box.width * Math.abs(sin) + box.height * Math.abs(cos)

	return { x: box.x + (box.width - width) / 2, y: box.y + (box.height - height) / 2, width, height }
}

// The point of `box` that is drawn at (x, y) once the box is turned about its middle by `rotation` (floatTurn).
export function turnedBack(box: PageBox, rotation: number, x: number, y: number): readonly [number, number] {
	if (rotation === 0) return [x, y]

	const [cos, sin] = turnParts(rotation)
	const middleX = box.x + box.width / 2
	const middleY = box.y + box.height / 2
	const dx = x - middleX
	const dy = y - middleY

	return [middleX + dx * cos + dy * sin, middleY - dx * sin + dy * cos]
}

// Whether (x, y) can be within `grab` of object `id` placed in `box`, however a floating one is turned: rules most
// objects out before their nodes are looked for.
export function mayReach(objects: ObjectTable, id: number, box: PageBox, x: number, y: number, grab: number): boolean {
	const turned = objects.floats[id] === undefined ? undefined : Math.hypot(box.width, box.height) / 2

	return (
		Math.abs(x - (box.x + box.width / 2)) <= (turned ?? box.width / 2) + grab &&
		Math.abs(y - (box.y + box.height / 2)) <= (turned ?? box.height / 2) + grab
	)
}

// The handle of a box at (x, y) within `grab` (page px), or undefined.
export function handleAt(box: PageBox, x: number, y: number, grab: number): DrawingHandle | undefined {
	if (flatBox(box)) return undefined

	for (const handle of DRAWING_HANDLES) {
		const [fx, fy] = HANDLE_PLACES[handle]

		if (Math.abs(box.x + box.width * fx - x) <= grab && Math.abs(box.y + box.height * fy - y) <= grab) return handle
	}

	return undefined
}

function drawingHit(editor: PagedEditor, pageIndex: number, x: number, y: number, zoom = 1): ObjectHit | undefined {
	const page = editor.page(pageIndex)

	if (page === undefined) return undefined

	const objects = editor.layout.objects
	const grab = HANDLE_GRAB / Math.max(zoom, 0.01)
	// How far beside a side thinner than this a press still counts.
	const slack = grab / 2
	const selection = editor.session.state.selection
	const selected = selection instanceof NodeSelection && selection.node.type === nodes.drawing ? selection.from : -1
	let best: { hit: ObjectHit; rank: number; exact: boolean } | undefined

	const placed = placedObjects(page, objects)

	for (let o = 0; o < placed.length; o++) {
		const { id, layer, box: at } = placed[o] as Placed
		const kind = objects.kinds[id]

		if (kind !== ObjectKind.DRAWING && kind !== ObjectKind.VML) continue
		// Without an extent nothing of it is drawn.
		if (at.width <= 0 && at.height <= 0) continue
		if (!mayReach(objects, id, at, x, y, grab)) continue

		const found = placedDrawing(editor, id)

		if (found === undefined) continue

		const { story, pos, node } = found
		const state = drawingState(editor.session.context, node)
		const turn = floatTurn(objects, id, state)
		const box = turnedBounds(at, turn)
		const handle = story === editor.story && pos === selected && state.resizable ? handleAt(box, x, y, grab) : undefined
		// How far inside the drawing's own sides the point is, across and down it (negative: beside them).
		const [ownX, ownY] = turnedBack(at, turn, x, y)
		const insideX = Math.min(ownX - at.x, at.x + at.width - ownX)
		const insideY = Math.min(ownY - at.y, at.y + at.height - ownY)
		const exact = insideX >= 0 && insideY >= 0

		if (handle === undefined) {
			if (insideX < (at.width < slack ? -slack : 0) || insideY < (at.height < slack ? -slack : 0)) continue

			// A text box is entered inside, grabbed on its edge.
			const boxed = (objects.textboxes[id]?.length ?? 0) > 0
			const edge = Math.min(insideX, insideY) <= grab

			if (boxed && !edge) continue
			if (layer === Layer.BEHIND && onText(page, x, y)) continue
		}

		const hit: ObjectHit = {
			kind: "drawing",
			story: story.story.story.index,
			pos,
			box,
			...(handle === undefined ? {} : { part: `handle:${handle}` })
		}
		// Front objects first, on the same layer those the point is in over thin ones beside it, then later ones over
		// earlier ones; a handle over everything.
		const rank = handle !== undefined ? Number.MAX_SAFE_INTEGER : layer

		if (best === undefined || rank > best.rank || (rank === best.rank && (exact || !best.exact))) best = { hit, rank, exact }
	}

	return best?.hit
}

export const DRAWING_HITS: readonly ObjectHitProvider[] = [{ kind: "drawing", hit: drawingHit }]

export interface DrawingPlace {
	readonly page: number
	readonly box: PageBox
	readonly placed: PageBox
	readonly id: number
}

// The bounds on the page (turnedBounds) of the floating drawings at `positions` of the story being edited, the boxes
// they are placed in and their layout objects' ids, looked for on the page each anchor is on and the pages beside it; a
// drawing not laid out is missing. With `onPage` that page alone is looked at (a drawing in a header is on every page
// showing it), for VML shapes too.
export function drawingPageBoxes(editor: PagedEditor, positions: readonly number[], onPage?: number): Map<number, DrawingPlace> {
	const out = new Map<number, DrawingPlace>()
	const wanted = new Set(positions)
	const pages = new Set<number>(onPage === undefined ? [] : [onPage])
	const story = editor.story
	const parts = editor.edits.model.parts
	const objects = editor.layout.objects

	if (onPage === undefined)
		for (const pos of positions) {
			const page = editor.geometry.locate(pos)?.page

			if (page !== undefined) for (const near of [page, page - 1, page + 1]) if (near >= 0) pages.add(near)
		}

	for (const index of [...pages].sort((a, b) => a - b)) {
		const page = editor.page(index)

		if (page === undefined) continue

		for (const { id, box } of placedObjects(page, objects)) {
			const kind = objects.kinds[id]

			if (kind !== ObjectKind.DRAWING && (onPage === undefined || kind !== ObjectKind.VML)) continue

			const part = parts[objects.parts[id] ?? -1]
			const item = objects.items[id] ?? -1
			const pos = part === undefined || item < 0 ? undefined : positionIn(story, part, item)
			const node = pos === undefined || !wanted.has(pos) || out.has(pos) ? undefined : editor.session.state.doc.nodeAt(pos)

			if (pos === undefined || node === undefined || node === null) continue

			const turn = floatTurn(objects, id, drawingState(editor.session.context, node))

			out.set(pos, { page: index, box: turnedBounds(box, turn), placed: box, id })
		}

		if (out.size === wanted.size) break
	}

	return out
}
