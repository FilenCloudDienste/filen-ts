import { opaqueFieldName, type FormWidgetScope } from "@filen/shared/dom/formFieldNames"

/**
 * What pdf.js needs to keep one form field consistent across the pages of a document: the value drawn
 * when a page is rendered again, and the widgets of the field on pages that are not rendered.
 *
 * Kept free of pdfjs imports, and out of the viewer component, so it is testable against the real
 * annotation layer.
 */

/** The part of a pdf.js annotation this module reads. */
export type PdfAnnotation = {
	id: string
	fieldName?: string
	fieldType?: string
	checkBox?: boolean
	radioButton?: boolean
	textContent?: string[]
	resetForm?: { fields: string[]; refs: string[]; include: boolean }
}

/** One widget of a field, as `getFieldObjects()` lists it. `page` is -1 when pdf.js could not place it. */
export type PdfFieldObject = { id: string; page?: number }

export type PdfFieldObjects = Map<string, PdfFieldObject[]>

/**
 * The page's annotations as they have to be rendered now. Copies, never edits: pdf.js owns the originals.
 *
 * - `textContent` is the text of the appearance stored in the file, and pdf.js shows it in preference to
 *   the value in the annotation storage. It is dropped for a field that has a stored value, which is
 *   otherwise displayed as unedited after a re-render and overwritten by the next keystroke. Presence in the
 *   storage decides, not the modified flag: a save resets the flag but does not update the annotations.
 * - A reset button names fields by their original names, and `indexFieldObjects` has only opaque ones.
 */
export function prepareAnnotations<T extends PdfAnnotation>(
	annotations: T[],
	annotationStorage: { has: (id: string) => boolean },
	scope: FormWidgetScope
): T[] {
	return annotations.map(annotation => {
		if (annotation.resetForm) {
			return {
				...annotation,
				resetForm: {
					...annotation.resetForm,
					fields: annotation.resetForm.fields.map(name => opaqueFieldName(scope, name))
				}
			}
		}

		return annotation.textContent && annotationStorage.has(annotation.id)
			? {
					...annotation,
					textContent: undefined
				}
			: annotation
	})
}

/**
 * Keeps a text field's stored value when the field is left. Call once per rendered annotation layer.
 *
 * On blur pdf.js puts back the text it drew the field with, unless that same element was typed into. A field
 * changed through its widget elsewhere in the document would then show the old text, and the next keystroke
 * would store it. Its listener was registered first, so it has run by the time this one does.
 *
 * A field without a stored value was not edited and keeps its formatted text.
 */
export function keepStoredText(root: ParentNode, annotationStorage: { getRawValue: (id: string) => unknown }): void {
	for (const field of root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input[data-element-id], textarea[data-element-id]")) {
		field.addEventListener("blur", () => {
			const stored = annotationStorage.getRawValue(field.getAttribute("data-element-id") ?? "") as { value?: unknown } | undefined

			// Checkboxes and radio buttons store a boolean.
			if (typeof stored?.value === "string" && stored.value !== field.value) {
				field.value = stored.value
			}
		})
	}
}

/**
 * The document's fields under the names their elements carry once `hardenFormWidgets` has run, which is what
 * pdf.js looks a changed field up by.
 *
 * The original names are left out on purpose. pdf.js uses them for one lookup only: while it draws a
 * selected radio button it stores "off" for every other button of the group, which marks a form that was
 * merely opened as edited. A real change goes through the opaque name.
 *
 * Undefined when there is nothing to index, or when a document uses one of the opaque names itself: a
 * lookup could then reach the widgets of another field. pdf.js falls back to the rendered widgets.
 */
export function indexFieldObjects(fieldObjects: PdfFieldObjects | null, scope: FormWidgetScope): PdfFieldObjects | undefined {
	if (!fieldObjects) {
		return undefined
	}

	const indexed: PdfFieldObjects = new Map()

	for (const [name, fields] of fieldObjects) {
		indexed.set(opaqueFieldName(scope, name), fields)
	}

	for (const name of fieldObjects.keys()) {
		if (indexed.has(name)) {
			return undefined
		}
	}

	return indexed
}

/** The widgets pdf.js looks siblings up for. A dropdown or list never does, so it stays single-widget. */
function hasSiblingLookup(annotation: PdfAnnotation): boolean {
	return annotation.fieldType === "Tx" || annotation.checkBox === true || annotation.radioButton === true
}

/** Whether a page has a widget that needs the document's fields, which are copied and re-keyed as a whole. */
export function needsFieldObjects(annotations: PdfAnnotation[]): boolean {
	return annotations.some(annotation => hasSiblingLookup(annotation) || annotation.resetForm !== undefined)
}

/**
 * Whether the index knows every widget of the page. A damaged or merged document can have widgets its form
 * does not list; with an index pdf.js would no longer find their rendered siblings either.
 */
export function coversPage(indexed: PdfFieldObjects, annotations: PdfAnnotation[], scope: FormWidgetScope): boolean {
	return annotations.every(
		annotation =>
			!hasSiblingLookup(annotation) ||
			indexed
				.get(opaqueFieldName(scope, annotation.fieldName ?? ""))
				?.some(field => field.id === annotation.id && field.page !== -1) === true
	)
}
