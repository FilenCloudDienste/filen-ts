import { FORM_VALUE_INVALID, PdfEngineError } from "@filen/office/dom/pdfedit"

// A change the engine refused, as the user is told it.
export function changeFailedKey(error: unknown): "previewPdfOverBudget" | "previewPdfFormInvalidValue" | "previewPdfChangeFailed" {
	if (!(error instanceof PdfEngineError)) return "previewPdfChangeFailed"
	if (error.failure === "overBudget") return "previewPdfOverBudget"

	return error.failure === "badRequest" && error.message === FORM_VALUE_INVALID ? "previewPdfFormInvalidValue" : "previewPdfChangeFailed"
}
