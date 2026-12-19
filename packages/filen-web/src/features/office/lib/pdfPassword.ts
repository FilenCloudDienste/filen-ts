import { preparedPassword } from "@filen/office/core/pdfedit/security"
import { PdfWriteError, preparePassword } from "@filen/office/core/pdfwrite"

// Whether a PDF can be encrypted with `password`: the standard security handler takes it only through SASLprep
// (ISO 32000-2 §7.6.4.3.3), so a password it prohibits is refused in the prompt, before any export work starts.
// A platform that cannot check (no Unicode normalization) answers yes; the export then reports it.
export function pdfPasswordAllowed(password: string): boolean {
	try {
		preparePassword(password)

		return true
	} catch (error) {
		return !(error instanceof PdfWriteError && error.reason === "password")
	}
}

// Equal as the standard security handler stores them (after SASLprep); a password it cannot prepare is compared as typed.
export function samePdfPassword(a: string, b: string): boolean {
	const left = preparedPassword(a)
	const right = preparedPassword(b)

	return left.ok && right.ok ? left.value === right.value : a === b
}
