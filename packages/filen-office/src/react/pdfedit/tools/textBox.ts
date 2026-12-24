import { calloutEnd, type PdfPoint, type PdfRect } from "../../../core/pdfedit/annotations"
import type { RectSize } from "./placement"
import { RECT_TOOL_IDLE, rectToolDraft, rectToolKey, rectToolPointer, type RectPlaced, type RectToolState } from "./rectTools"
import { canMove, hitAnnotation, moveDrag, selectPointer, type SelectCommit, type SelectContext, type SelectState } from "./select"
import { clampPoint, clampRect, distance, TOOL_CLICK_SLOP, type ToolKey, type ToolPage, type ToolPointer, type ToolStep } from "./types"

// The text box tool: place a box (drag, click or keyboard), then type into the overlay editor the host shows over it.
// Done (or a press outside the box) commits the text; Escape, or no text, drops it. The box grows with the text typed.
// Editing an existing box is the same editing state with its ref (the editor covers that annotation, still drawn under
// it). A press on an existing box picks it up and moves it as the select tool does; a click on it edits it.
// A callout is a text box with a leader line: the press is the spot it points at, and the box follows the pointer to
// where the release puts it (a click puts it up and to the right). Placed from the keyboard, its leader points at the
// first free corner diagonally out from the box, lower left first.

export const TEXT_BOX_SIZE: RectSize = { width: 200, height: 40 }

export interface TextBoxEditing {
	readonly page: number
	// The box as it stands, grown with its text.
	readonly rect: PdfRect
	// The box as it was placed or opened, once it has grown.
	readonly placed?: PdfRect
	readonly text: string
	// The box being edited; absent for a new one.
	readonly id?: number
	// The text an existing box opened with.
	readonly opened?: string
	// A new callout's anchor (the spot its leader points at).
	readonly anchor?: PdfPoint
}

// A callout being placed: its anchor, and the box following the pointer.
export interface CalloutDrag {
	readonly page: number
	readonly anchor: PdfPoint
	readonly rect: PdfRect
	readonly dragged: boolean
}

export interface TextBoxState extends RectToolState {
	readonly editing: TextBoxEditing | null
	// An existing box picked up by the press.
	readonly move: SelectState | null
	readonly callout: CalloutDrag | null
}

export interface TextBoxCommit {
	readonly page: number
	readonly rect: PdfRect
	readonly text: string
	readonly id?: number
	readonly anchor?: PdfPoint
}

export type TextBoxMove = Extract<SelectCommit, { readonly kind: "move" }>

export const TEXT_BOX_IDLE: TextBoxState = { ...RECT_TOOL_IDLE, editing: null, move: null, callout: null }

// How far (points) a clicked callout's box sits from its anchor, and its keyboard-placed anchor from the box.
export const CALLOUT_OFFSET = 40

// A callout box of TEXT_BOX_SIZE beside `point`: its near side's middle there, on the side away from `anchor`. Where
// the page's edge pushes that box back over the anchor, it goes CALLOUT_OFFSET beside the anchor instead (right, left,
// below, above: the first the page has room for), so the box never covers the spot it points at.
export function calloutRect(anchor: PdfPoint, point: PdfPoint, box: PdfRect): PdfRect {
	const { width, height } = TEXT_BOX_SIZE
	const x = point[0] >= anchor[0] ? point[0] : point[0] - width
	const rect = clampRect([x, point[1] - height / 2, x + width, point[1] + height / 2], box)

	if (!inside(rect, anchor)) return rect

	const [ax, ay] = anchor
	const candidates: readonly PdfRect[] = [
		[ax + CALLOUT_OFFSET, rect[1], ax + CALLOUT_OFFSET + width, rect[3]],
		[ax - CALLOUT_OFFSET - width, rect[1], ax - CALLOUT_OFFSET, rect[3]],
		[rect[0], ay + CALLOUT_OFFSET, rect[2], ay + CALLOUT_OFFSET + height],
		[rect[0], ay - CALLOUT_OFFSET - height, rect[2], ay - CALLOUT_OFFSET]
	]

	for (const candidate of candidates) {
		const placed = clampRect(candidate, box)

		if (!inside(placed, anchor)) return placed
	}

	return rect
}

// A keyboard-placed callout's anchor: CALLOUT_OFFSET diagonally out from a corner of `rect` (lower left first), the
// first such spot the page has room for outside the box.
export function calloutAnchor(rect: PdfRect, box: PdfRect): PdfPoint {
	const [x0, y0, x1, y1] = rect
	const candidates: readonly PdfPoint[] = [
		[x0 - CALLOUT_OFFSET, y1 + CALLOUT_OFFSET],
		[x1 + CALLOUT_OFFSET, y1 + CALLOUT_OFFSET],
		[x0 - CALLOUT_OFFSET, y0 - CALLOUT_OFFSET],
		[x1 + CALLOUT_OFFSET, y0 - CALLOUT_OFFSET]
	]

	for (const candidate of candidates) {
		const point = clampPoint(candidate, box)

		if (!inside(rect, point)) return point
	}

	return clampPoint(candidates[0] ?? [x0, y1], box)
}

// A callout's leader as drawn: from its anchor to the middle of the box's side facing it.
export function calloutLeader(rect: PdfRect, anchor: PdfPoint): { readonly from: PdfPoint; readonly to: PdfPoint } {
	return { from: anchor, to: calloutEnd(rect, anchor) }
}

function inside(rect: PdfRect, point: PdfPoint): boolean {
	return point[0] >= rect[0] && point[0] <= rect[2] && point[1] >= rect[1] && point[1] <= rect[3]
}

// The text box editor hands back "\n" for any line ending.
function sameText(a: string, b: string): boolean {
	return a === b || a.replace(/\r\n?/gu, "\n") === b.replace(/\r\n?/gu, "\n")
}

// Ends the edit: its text committed when there is any, or dropped. An existing box is committed when its text changed,
// also when emptied (the host deletes it); one left as it opened, or that opened blank and still is, stays as it is.
export function textBoxFinish(state: TextBoxState): ToolStep<TextBoxState, TextBoxCommit> {
	const editing = state.editing

	if (editing === null) return { state }

	const { text, opened } = editing
	const keep = opened === undefined ? text.trim() !== "" : !sameText(text, opened) && (text.trim() !== "" || opened.trim() !== "")

	return {
		state: TEXT_BOX_IDLE,
		...(keep
			? {
					commit: {
						page: editing.page,
						rect: editing.rect,
						text,
						...(editing.id === undefined ? {} : { id: editing.id }),
						...(editing.anchor === undefined ? {} : { anchor: editing.anchor })
					}
				}
			: {})
	}
}

// Text typed. `grow` answers the rect the text needs, from the box as it was placed or opened (that rect itself where the
// text fits): the box never gets smaller than that, and one whose text is as it opened stays as it was.
export function textBoxInput(state: TextBoxState, text: string, grow: (rect: PdfRect) => PdfRect = rect => rect): TextBoxState {
	if (state.editing === null) return state

	const { placed: before, ...editing } = state.editing
	const placed = before ?? editing.rect
	const rect = editing.opened !== undefined && sameText(text, editing.opened) ? placed : grow(placed)

	return { ...state, editing: { ...editing, text, rect, ...(rect === placed ? {} : { placed }) } }
}

// Whether the step ended a new box with nothing to commit (no text, or Escape): the host ends the tool as it does
// after a placed box.
export function textBoxDropped(before: TextBoxState, step: ToolStep<TextBoxState, unknown>): boolean {
	return step.commit === undefined && step.state.editing === null && before.editing !== null && before.editing.id === undefined
}

// Starts editing an existing box (a double click on it with the select tool).
export function textBoxEdit(page: number, id: number, rect: PdfRect, text: string): TextBoxState {
	return { ...TEXT_BOX_IDLE, editing: { page, rect, text, id, opened: text } }
}

// One pointer event of a callout's placement (nothing picked up, nothing being edited).
function calloutPointer(state: TextBoxState, event: ToolPointer): ToolStep<TextBoxState, TextBoxCommit | TextBoxMove> {
	const point = clampPoint(event.point, event.box)
	const drag = state.callout

	switch (event.type) {
		case "down":
			return {
				state: {
					...TEXT_BOX_IDLE,
					callout: {
						page: event.page,
						anchor: point,
						rect: calloutRect(point, [point[0] + CALLOUT_OFFSET, point[1] - CALLOUT_OFFSET], event.box),
						dragged: false
					}
				}
			}
		case "move": {
			if (drag === null || drag.page !== event.page) return { state }

			const dragged = drag.dragged || distance(drag.anchor, point) > TOOL_CLICK_SLOP

			return dragged
				? { state: { ...state, callout: { ...drag, dragged, rect: calloutRect(drag.anchor, point, event.box) } } }
				: { state }
		}
		case "up":
			return drag === null
				? { state }
				: { state: { ...TEXT_BOX_IDLE, editing: { page: drag.page, rect: drag.rect, text: "", anchor: drag.anchor } } }
		case "cancel":
			return { state: TEXT_BOX_IDLE }
	}
}

// `context`: the page's annotations, for a press on an existing box. `callout`: a new box is a callout.
export function textBoxPointer(
	state: TextBoxState,
	event: ToolPointer,
	context: SelectContext,
	callout = false
): ToolStep<TextBoxState, TextBoxCommit | TextBoxMove> {
	if (state.editing !== null) {
		// A press inside belongs to the editor; one outside finishes the edit.
		return event.type === "down" && (event.page !== state.editing.page || !inside(state.editing.rect, event.point))
			? textBoxFinish(state)
			: { state }
	}

	if (event.type === "down") {
		const hit = hitAnnotation(context.annotations, event.point, context.tolerance)

		if (hit !== null && hit.type === "FreeText" && canMove(hit))
			return { state: { ...TEXT_BOX_IDLE, move: { selected: hit, drag: moveDrag(hit, event.point) } } }
	}

	const move = state.move

	if (move !== null && event.type !== "down") {
		const step = selectPointer(move, event, context)

		if (event.type === "move") return step.state === move ? { state } : { state: { ...state, move: step.state } }
		if (event.type === "cancel" || move.selected === null) return { state: TEXT_BOX_IDLE }
		if (move.drag?.moved !== true)
			return { state: textBoxEdit(move.selected.page, move.selected.id, move.selected.rect, move.selected.text) }

		return { state: TEXT_BOX_IDLE, ...(step.commit?.kind === "move" ? { commit: step.commit } : {}) }
	}

	if (callout) return calloutPointer(state, event)

	// Hover: nothing changes.
	if (event.type === "move" && state.drag === null) return { state }

	const step = rectToolPointer(state, event, TEXT_BOX_SIZE)

	return {
		state: {
			...step.state,
			editing: step.commit === undefined ? null : { page: step.commit.page, rect: step.commit.rect, text: "" },
			move: null,
			callout: null
		}
	}
}

// The rect the tool shows: a box being placed or moved.
export function textBoxDraft(state: TextBoxState): RectPlaced | null {
	const move = state.move

	if (move?.drag?.moved === true && move.selected !== null) return { page: move.selected.page, rect: move.drag.rect }
	if (state.callout !== null) return { page: state.callout.page, rect: state.callout.rect }

	return rectToolDraft(state)
}

// The callout's anchor shown while it is placed or typed into, with its page.
export function textBoxAnchor(state: TextBoxState): { readonly page: number; readonly rect: PdfRect; readonly anchor: PdfPoint } | null {
	if (state.callout !== null) return { page: state.callout.page, rect: state.callout.rect, anchor: state.callout.anchor }

	const editing = state.editing

	return editing?.anchor === undefined ? null : { page: editing.page, rect: editing.rect, anchor: editing.anchor }
}

// `callout`: a box placed from the keyboard is a callout, its anchor beside it (calloutAnchor).
export function textBoxKey(
	state: TextBoxState,
	key: ToolKey,
	target: ToolPage,
	at?: PdfPoint,
	callout = false
): ToolStep<TextBoxState, TextBoxCommit> {
	if (state.editing !== null) return key.key === "Escape" ? { state: TEXT_BOX_IDLE } : { state }
	if (state.move !== null || state.callout !== null) return { state }

	const step = rectToolKey(state, key, target, TEXT_BOX_SIZE, at)

	// A key the placement does not take keeps the state as it was, so the host lets it through (the editor's shortcuts).
	if (step.state === state && step.commit === undefined) return { state }

	const placed = step.commit

	return {
		state: {
			...step.state,
			editing:
				placed === undefined
					? null
					: {
							page: placed.page,
							rect: placed.rect,
							text: "",
							...(callout ? { anchor: calloutAnchor(placed.rect, target.box) } : {})
						},
			move: null,
			callout: null
		}
	}
}
