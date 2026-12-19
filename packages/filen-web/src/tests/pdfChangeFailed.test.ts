import { describe, expect, it } from "vitest"
import { FORM_VALUE_INVALID, PdfEngineError } from "@filen/office/dom/pdfedit"
import { changeFailedKey } from "@/features/pdf/session/changeFailed.logic"

// What the user is told when the engine refuses a change: a value a field's format or range refuses is named as such.

describe("changeFailedKey", () => {
	it("names a refused form value, an over-budget change and any other failure", () => {
		expect(changeFailedKey(new PdfEngineError("badRequest", FORM_VALUE_INVALID))).toBe("previewPdfFormInvalidValue")
		expect(changeFailedKey(new PdfEngineError("overBudget", ""))).toBe("previewPdfOverBudget")
		expect(changeFailedKey(new PdfEngineError("badRequest", "form field edit refused (notAnOption)"))).toBe("previewPdfChangeFailed")
		expect(changeFailedKey(new PdfEngineError("notAllowed", FORM_VALUE_INVALID))).toBe("previewPdfChangeFailed")
		expect(changeFailedKey(new Error(FORM_VALUE_INVALID))).toBe("previewPdfChangeFailed")
	})
})
