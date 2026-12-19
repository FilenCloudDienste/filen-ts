import type { PdfPermissions, PdfProtection } from "@filen/office/core/pdfwrite"
import { pdfPasswordAllowed, samePdfPassword } from "@/features/office/lib/pdfPassword"

// The Encrypt the PDF dialog's rules: the form an export starts with, and the protection (or the field errors) it
// makes. The PDF writer refuses again what these rules let through.

export type PdfPrintChoice = NonNullable<PdfPermissions["print"]>

export interface PdfProtectionForm {
	readonly openPassword: string
	readonly ownerPassword: string
	readonly print: PdfPrintChoice
	readonly modify: boolean
	readonly copy: boolean
	readonly annotate: boolean
	readonly fillForms: boolean
	readonly assemble: boolean
}

export type PdfPermissionFlag = "modify" | "copy" | "annotate" | "fillForms" | "assemble"

export const PDF_PERMISSION_FLAGS: readonly PdfPermissionFlag[] = ["modify", "copy", "annotate", "fillForms", "assemble"]

export const INITIAL_PDF_PROTECTION_FORM: PdfProtectionForm = {
	openPassword: "",
	ownerPassword: "",
	print: "high",
	modify: true,
	copy: true,
	annotate: true,
	fillForms: true,
	assemble: true
}

export interface PdfProtectionErrors {
	readonly open: "refused" | null
	readonly owner: "refused" | "required" | "same" | null
	// Neither an open password nor a restriction: nothing to protect.
	readonly nothing: boolean
}

export interface PdfProtectionResult {
	// What the export is encrypted with; null while the form has errors or protects nothing.
	readonly protection: PdfProtection | null
	readonly errors: PdfProtectionErrors
}

// Commenting also grants form filling (ISO 32000-2 Table 22, bit 6), so form filling is refused only along with it.
export function permissionAllowed(form: PdfProtectionForm, flag: PdfPermissionFlag): boolean {
	return form[flag] || (flag === "fillForms" && form.annotate)
}

export function isRestricted(form: PdfProtectionForm): boolean {
	return form.print !== "high" || PDF_PERMISSION_FLAGS.some(flag => !permissionAllowed(form, flag))
}

function permissionsOf(form: PdfProtectionForm): PdfPermissions {
	const permissions: { -readonly [K in keyof PdfPermissions]: PdfPermissions[K] } = {}

	if (form.print !== "high") permissions.print = form.print

	for (const flag of PDF_PERMISSION_FLAGS) if (!permissionAllowed(form, flag)) permissions[flag] = false

	return permissions
}

// Restricted permissions need a permissions password that differs from the open password (compared after SASLprep): a
// reader tries the given password, or none, as permissions password first, which would lift them.
export function pdfProtectionOf(form: PdfProtectionForm): PdfProtectionResult {
	const restricted = isRestricted(form)
	const open: PdfProtectionErrors["open"] = form.openPassword !== "" && !pdfPasswordAllowed(form.openPassword) ? "refused" : null
	const owner: PdfProtectionErrors["owner"] =
		form.ownerPassword !== "" && !pdfPasswordAllowed(form.ownerPassword)
			? "refused"
			: !restricted
				? null
				: form.ownerPassword === ""
					? "required"
					: form.openPassword !== "" && samePdfPassword(form.openPassword, form.ownerPassword)
						? "same"
						: null
	const nothing = !restricted && form.openPassword === ""
	const errors: PdfProtectionErrors = { open, owner, nothing }

	if (open !== null || owner !== null || nothing) return { protection: null, errors }

	return {
		protection: {
			userPassword: form.openPassword,
			...(form.ownerPassword === "" ? {} : { ownerPassword: form.ownerPassword }),
			...(restricted ? { permissions: permissionsOf(form) } : {})
		},
		errors
	}
}
