import type { PdfPoint, PdfRect } from "../../../core/pdfedit/annotations"
import type { RectSize } from "./placement"
import { RECT_TOOL_IDLE, rectToolDraft, rectToolKey, rectToolPointer, type RectPlaced, type RectToolState } from "./rectTools"
import { canMove, hitAnnotation, moveDrag, selectPointer, type SelectCommit, type SelectContext, type SelectState } from "./select"
import type { ToolKey, ToolPage, ToolPointer, ToolStep } from "./types"

// The text box tool: place a box (drag, click or keyboard), then type into the overlay editor the host shows over it.
// Done (or a press outside the box) commits the text; Escape, or no text, drops it. Editing an existing box is the
// same editing state with its ref (the engine hides that annotation while the editor stands in for it). A press on an
// existing box picks it up and moves it as the select tool does; a click on it edits it.

export const TEXT_BOX_SIZE: RectSize = { width: 200, height: 40 }

export interface TextBoxEditing {
	readonly page: number
	readonly rect: PdfRect
	readonly text: string
	// The box being edited; absent for a new one.
	readonly id?: number
}

export interface TextBoxState extends RectToolState {
	readonly editing: TextBoxEditing | null
	// An existing box picked up by the press.
	readonly move: SelectState | null
}

export interface TextBoxCommit {
	readonly page: number
	readonly rect: PdfRect
	readonly text: string
	readonly id?: number
}

export type TextBoxMove = Extract<SelectCommit, { readonly kind: "move" }>

export const TEXT_BOX_IDLE: TextBoxState = { ...RECT_TOOL_IDLE, editing: null, move: null }

function inside(rect: PdfRect, point: PdfPoint): boolean {
	return point[0] >= rect[0] && point[0] <= rect[2] && point[1] >= rect[1] && point[1] <= rect[3]
}

// Ends the edit: its text committed when there is any (an existing box also when emptied: the host deletes it), or
// dropped.
export function textBoxFinish(state: TextBoxState): ToolStep<TextBoxState, TextBoxCommit> {
	const editing = state.editing

	if (editing === null) return { state }

	const keep = editing.text.trim() !== "" || editing.id !== undefined

	return {
		state: TEXT_BOX_IDLE,
		...(keep
			? {
					commit: {
						page: editing.page,
						rect: editing.rect,
						text: editing.text,
						...(editing.id === undefined ? {} : { id: editing.id })
					}
				}
			: {})
	}
}

export function textBoxInput(state: TextBoxState, text: string): TextBoxState {
	return state.editing === null ? state : { ...state, editing: { ...state.editing, text } }
}

// Whether the step ended a new box with nothing to commit (no text, or Escape): the host ends the tool as it does
// after a placed box.
export function textBoxDropped(before: TextBoxState, step: ToolStep<TextBoxState, unknown>): boolean {
	return step.commit === undefined && step.state.editing === null && before.editing !== null && before.editing.id === undefined
}

// Starts editing an existing box (a double click on it with the select tool).
export function textBoxEdit(page: number, id: number, rect: PdfRect, text: string): TextBoxState {
	return { ...TEXT_BOX_IDLE, editing: { page, rect, text, id } }
}

// `context`: the page's annotations, for a press on an existing box.
export function textBoxPointer(
	state: TextBoxState,
	event: ToolPointer,
	context: SelectContext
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

	// Hover: nothing changes.
	if (event.type === "move" && state.drag === null) return { state }

	const step = rectToolPointer(state, event, TEXT_BOX_SIZE)

	return {
		state: {
			...step.state,
			editing: step.commit === undefined ? null : { page: step.commit.page, rect: step.commit.rect, text: "" },
			move: null
		}
	}
}

// The rect the tool shows: a box being placed or moved.
export function textBoxDraft(state: TextBoxState): RectPlaced | null {
	const move = state.move

	if (move?.drag?.moved === true && move.selected !== null) return { page: move.selected.page, rect: move.drag.rect }

	return rectToolDraft(state)
}

export function textBoxKey(state: TextBoxState, key: ToolKey, target: ToolPage, at?: PdfPoint): ToolStep<TextBoxState, TextBoxCommit> {
	if (state.editing !== null) return key.key === "Escape" ? { state: TEXT_BOX_IDLE } : { state }
	if (state.move !== null) return { state }

	const step = rectToolKey(state, key, target, TEXT_BOX_SIZE, at)

	// A key the placement does not take keeps the state as it was, so the host lets it through (the editor's shortcuts).
	if (step.state === state && step.commit === undefined) return { state }

	return {
		state: {
			...step.state,
			editing: step.commit === undefined ? null : { page: step.commit.page, rect: step.commit.rect, text: "" },
			move: null
		}
	}
}
