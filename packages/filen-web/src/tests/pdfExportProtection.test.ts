import { describe, expect, it } from "vitest"
import { currentPdfProtectionAsk, exportPdfProtection, setPdfEncrypt } from "@/features/office/lib/pdfExportProtection"
import { INITIAL_PDF_PROTECTION_FORM, pdfProtectionOf, type PdfProtectionForm } from "@/features/office/lib/pdfProtection.logic"

function form(next: Partial<PdfProtectionForm>): PdfProtectionForm {
	return { ...INITIAL_PDF_PROTECTION_FORM, ...next }
}

describe("the Encrypt the PDF dialog's rules", () => {
	it("protects nothing until an open password is set or a permission restricted", () => {
		expect(pdfProtectionOf(INITIAL_PDF_PROTECTION_FORM)).toEqual({
			protection: null,
			errors: { open: null, owner: null, nothing: true }
		})
		expect(pdfProtectionOf(form({ openPassword: "open" })).protection).toEqual({ userPassword: "open" })
	})

	it("needs a permissions password, other than the open password, to restrict anything", () => {
		expect(pdfProtectionOf(form({ copy: false })).errors.owner).toBe("required")
		expect(pdfProtectionOf(form({ print: "low", openPassword: "same", ownerPassword: "same" })).errors.owner).toBe("same")
		// Compared as the handler stores them: U+00A0 is a space after SASLprep.
		expect(pdfProtectionOf(form({ modify: false, openPassword: "a b", ownerPassword: "a b" })).errors.owner).toBe("same")
		// Readers compare the first 127 bytes only: these differ past them.
		expect(
			pdfProtectionOf(form({ copy: false, openPassword: `${"я".repeat(64)}a`, ownerPassword: `${"я".repeat(64)}b` })).errors.owner
		).toBe("same")
		expect(pdfProtectionOf(form({ print: "none", copy: false, assemble: false, ownerPassword: "owner" })).protection).toEqual({
			userPassword: "",
			ownerPassword: "owner",
			permissions: { print: "none", copy: false, assemble: false }
		})
	})

	it("refuses form filling only along with commenting, which grants it too", () => {
		expect(pdfProtectionOf(form({ fillForms: false })).errors).toEqual({ open: null, owner: null, nothing: true })
		expect(pdfProtectionOf(form({ fillForms: false, openPassword: "open", ownerPassword: "owner" })).protection).toEqual({
			userPassword: "open",
			ownerPassword: "owner"
		})
		expect(pdfProtectionOf(form({ fillForms: false, annotate: false, ownerPassword: "owner" })).protection).toEqual({
			userPassword: "",
			ownerPassword: "owner",
			permissions: { annotate: false, fillForms: false }
		})
	})

	it("refuses a password PDF encryption cannot take", () => {
		expect(pdfProtectionOf(form({ openPassword: "a\u0007b" })).errors.open).toBe("refused")
		expect(pdfProtectionOf(form({ openPassword: "open", ownerPassword: "a\u0007b" })).errors.owner).toBe("refused")
		expect(pdfProtectionOf(form({ openPassword: "a\u0007b" })).protection).toBeNull()
	})
})

describe("the protection an export starts with", () => {
	it("is none while Encrypt with password is off, else what the dialog chose, or null when cancelled", async () => {
		setPdfEncrypt(false)
		expect(await exportPdfProtection()).toBeUndefined()
		expect(currentPdfProtectionAsk()).toBeNull()

		setPdfEncrypt(true)

		const chosen = exportPdfProtection()

		currentPdfProtectionAsk()?.settle({ userPassword: "open" })
		expect(await chosen).toEqual({ userPassword: "open" })
		expect(currentPdfProtectionAsk()).toBeNull()

		const first = exportPdfProtection()
		const second = exportPdfProtection()

		// A second ask cancels the first.
		expect(await first).toBeNull()
		currentPdfProtectionAsk()?.settle(null)
		expect(await second).toBeNull()
		setPdfEncrypt(false)
	})
})
