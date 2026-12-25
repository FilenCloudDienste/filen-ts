import type { Node } from "prosemirror-model"
import { drawingState, selectedDrawing, type DrawingKind } from "../../objects/edit"
import { DrawingsSelection } from "../../objects/group"
import type { DocxCrop, DocxWrapMode } from "../commands/drawings"
import type { DocxEditorSession } from "../session"
import type { SnapshotInput } from "./index"

// The object the selection is (a picture, shape, chart or text box), as it is now (its source with what
// commands changed). The same object while the selected drawing node is the same.

export interface DocxDrawingContext {
	readonly kind: DrawingKind
	readonly anchored: boolean
	readonly wrap: DocxWrapMode
	// EMUs.
	readonly cx: number
	readonly cy: number
	// A floating drawing's offsets (EMUs) from relH / relV; null while it is inline or aligned.
	readonly x: number | null
	readonly y: number | null
	readonly relH: string
	readonly relV: string
	// Degrees, clockwise; mirrored (applied before the rotation).
	readonly rotation: number
	readonly flipH: boolean
	readonly flipV: boolean
	// A picture's crop (drawing.crop), what each side of the picture has cut off (negative: padded).
	readonly crop: DocxCrop
	readonly altText: string
	// What drawing commands can change (drawing.resize; drawing.rotate; drawing.wrap, .position, .altText;
	// drawing.crop).
	readonly resizable: boolean
	readonly rotatable: boolean
	readonly placeable: boolean
	readonly croppable: boolean
	// drawing.fill; drawing.outline; drawing.order (a floating drawing).
	readonly fillable: boolean
	readonly outlinable: boolean
	readonly orderable: boolean
	// The fill and outline commands set ("none" or RRGGBB; null: as the file has them) and the outline's width (EMUs).
	readonly fill: string | null
	readonly line: string | null
	readonly lineWidth: number | null
	// The text of a text box this editor inserted, or the outline of a SmartArt graphic it inserted (drawing.text);
	// null for any other drawing.
	readonly text: string | null
	// Resizing keeps the proportions unless asked otherwise (Word's lock for pictures).
	readonly lockAspect: boolean
	// The drawing's position in the story's document.
	readonly pos: number
}

const previous = new WeakMap<
	DocxEditorSession,
	{ readonly node: Node; readonly pos: number; readonly readOnly: boolean; readonly value: DocxDrawingContext }
>()

export function drawingOf(input: SnapshotInput): DocxDrawingContext | null {
	const found = selectedDrawing(input.state)

	if (found === undefined) return null

	const cached = previous.get(input.session)

	if (cached?.node === found.node && cached.pos === found.pos && cached.readOnly === input.readOnly) return cached.value

	const state = drawingState(input.context, found.node)
	const writable = !input.readOnly
	const value: DocxDrawingContext = Object.freeze({
		kind: state.kind,
		anchored: state.wrap !== "inline",
		wrap: state.wrap,
		cx: state.cx,
		cy: state.cy,
		x: state.posX ?? null,
		y: state.posY ?? null,
		relH: state.relH,
		relV: state.relV,
		rotation: state.rot,
		flipH: state.flipH,
		flipV: state.flipV,
		crop: state.crop,
		altText: state.descr,
		resizable: writable && state.resizable,
		rotatable: writable && state.rotatable && !state.fixed,
		placeable: writable && state.placeable && state.held !== true,
		croppable: writable && state.croppable && !state.fixed,
		fillable: writable && state.fillable,
		outlinable: writable && state.outlinable,
		orderable: writable && state.placeable && state.wrap !== "inline",
		fill: state.fill ?? null,
		line: state.line ?? null,
		lineWidth: state.lineWidth ?? null,
		text: state.text ?? null,
		lockAspect: state.lockAspect,
		pos: found.pos
	})

	previous.set(input.session, { node: found.node, pos: found.pos, readOnly: input.readOnly, value })

	return value
}

// The drawings a selection of several is (their positions, in document order); null for any other selection.
const previousSet = new WeakMap<DocxEditorSession, readonly number[]>()

export function drawingsOf(input: SnapshotInput): readonly number[] | null {
	const selection = input.state.selection

	if (!(selection instanceof DrawingsSelection)) return null

	const cached = previousSet.get(input.session)

	if (cached !== undefined && cached.length === selection.positions.length && cached.every((pos, k) => pos === selection.positions[k]))
		return cached

	const value = Object.freeze([...selection.positions])

	previousSet.set(input.session, value)

	return value
}
