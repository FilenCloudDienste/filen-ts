import type { PdfAnnotationInfo } from "@filen/office/core/pdfedit/annotations"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import { annotationStoreOf } from "@/features/pdf/annotations/annotationStore"
import type { PdfToolContext } from "@/features/pdf/tools/registry"

// What a selection shown at a place not in the document yet was before the first of its changes (a burst of nudges
// shows one after another before the editor answers any).
const origins = new WeakMap<PdfAnnotationInfo, PdfAnnotationInfo>()

// Runs a change to the selected annotation whose result the selection shows already; `before` is the selection it was
// made from. Refused or dropped, the selection goes back to the annotation as last read, or, with nothing read (the
// viewer's annotations, before the editor), to what it was. Only while it still shows this very change: a later one, or
// another selection, stands.
export function editShown(
	context: PdfToolContext,
	before: PdfAnnotationInfo | null,
	change: (session: PdfEditSessionModel) => Promise<unknown>
): void {
	const store = annotationStoreOf(context.swap)
	const shown = store.getState().selected

	if (before === null || shown === null || shown === before) {
		context.edit(change)

		return
	}

	const origin = origins.get(before) ?? before

	origins.set(shown, origin)

	const revert = (): void => {
		if (store.getState().selected !== shown) return

		const read = store.annotations(shown.page)

		store.select(read === null ? origin : (read.find(info => info.id === shown.id) ?? null))
	}

	context.edit(async session => {
		try {
			return await change(session)
		} catch (error) {
			revert()

			throw error
		}
	}, revert)
}
