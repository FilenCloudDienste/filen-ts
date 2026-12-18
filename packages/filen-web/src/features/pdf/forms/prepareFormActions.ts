import type { PdfAnnotationInfo, PdfRect } from "@filen/office/core/pdfedit/annotations"
import { PDF_FIELD_SIZES, type PdfDesignFieldKind, type PdfWidgetSummary } from "@filen/office/core/pdfedit"
import { centredRect, selectKey } from "@filen/office/react/pdfedit/tools"
import { prepareFormStore, type PrepareFormStore } from "@/features/pdf/forms/prepareForm.logic"
import type { PdfToolContext, PdfToolKeyEvent } from "@/features/pdf/tools/registry"

// Prepare form's changes, each one command (one undo step): a field placed, a widget moved, resized or deleted; and
// its keys on the page surface.

// Places a field of `kind` at `rect` (page space) on `page`, then selects it. A radio button placed while a radio
// button is selected joins that one's group; after one, Radio button stays chosen for the group's next button.
export function placeField(
	context: PdfToolContext,
	store: PrepareFormStore,
	page: number,
	kind: PdfDesignFieldKind,
	rect: PdfRect,
	selected: PdfWidgetSummary | null
): void {
	if (!context.editable) return

	const group = kind === "radio" && selected?.type === "radio" ? selected.field : null

	context.edit(session =>
		session.dispatch("forms.addField", { page, kind, rect, name: null, group, tooltip: "" }).then(result => {
			if (result.created !== undefined) store.set({ kind: kind === "radio" ? "radio" : null, selected: result.created })
		})
	)
}

export function moveField(context: PdfToolContext, page: number, widget: number, rect: PdfRect): void {
	if (!context.editable) return

	context.edit(session => session.dispatch("forms.moveField", { page, widget, rect }))
}

export function deleteField(context: PdfToolContext, store: PrepareFormStore, page: number, widget: number): void {
	if (!context.editable) return

	const state = store.get()

	if (state.selected?.page === page && state.selected.id === widget) store.set({ ...state, selected: null })

	context.edit(session => session.dispatch("forms.deleteField", { page, widget }))
}

// The keys while Prepare form is in effect. With a field selected: arrows nudge it (Shift ×10), Alt+arrows resize it,
// Delete removes it, Escape drops the selection. Without: Enter places the chosen kind of field at the centre of the
// page in view, Escape drops the chosen kind, then ends the tool.
export function prepareFormKey(event: PdfToolKeyEvent, context: PdfToolContext): boolean {
	if (event.kind !== "down" || event.key === "Space") return false

	const store = prepareFormStore(context.swap)
	const state = store.get()

	if (state.selected === null) {
		if (event.key === "Escape") {
			if (state.kind === null) context.finish()
			else store.set({ ...state, kind: null })

			return true
		}

		if (event.key !== "Enter" || state.kind === null) return false

		const box = store.boxes.get(event.page)

		if (box !== undefined) {
			const size = PDF_FIELD_SIZES[state.kind]

			placeField(
				context,
				store,
				event.page,
				state.kind,
				centredRect([(box[0] + box[2]) / 2, (box[1] + box[3]) / 2], size.width, size.height, box),
				null
			)
		}

		return true
	}

	const selected = state.selected
	const shown: PdfAnnotationInfo | undefined = store.shown.get(selected.page)
	const box = store.boxes.get(selected.page)

	if (shown?.id !== selected.id || box === undefined) {
		if (event.key !== "Escape") return false

		store.set({ ...state, selected: null })

		return true
	}

	const step = selectKey({ selected: shown, drag: null }, { key: event.key, shift: event.shift, alt: event.alt }, box)
	const commit = step.commit

	if (step.state.selected === null) store.set({ ...state, selected: null })

	if (commit === undefined) return step.state.selected !== shown || (event.key.startsWith("Arrow") && !shown.locked)
	if (commit.kind === "delete") deleteField(context, store, commit.ref.page, commit.ref.id)
	else if (commit.kind !== "select" && step.state.selected !== null)
		moveField(context, commit.ref.page, commit.ref.id, step.state.selected.rect)

	return true
}
