import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { SecretInput } from "@/components/ui/secretInput"
import { usePdfProtectionAsk, type PdfProtectionAsk } from "@/features/office/lib/pdfExportProtection"
import {
	INITIAL_PDF_PROTECTION_FORM,
	PDF_PERMISSION_FLAGS,
	pdfProtectionOf,
	permissionAllowed,
	type PdfPermissionFlag,
	type PdfPrintChoice,
	type PdfProtectionForm
} from "@/features/office/lib/pdfProtection.logic"
import type { PreviewKey } from "@/lib/i18n"

const PRINT_CHOICES: readonly { readonly value: PdfPrintChoice; readonly key: PreviewKey }[] = [
	{ value: "none", key: "previewOfficePdfProtectPrintNone" },
	{ value: "low", key: "previewOfficePdfProtectPrintLow" },
	{ value: "high", key: "previewOfficePdfProtectPrintHigh" }
]

const FLAG_KEYS: Readonly<Record<PdfPermissionFlag, PreviewKey>> = {
	modify: "previewOfficePdfProtectModify",
	copy: "previewOfficePdfProtectCopy",
	annotate: "previewOfficePdfProtectAnnotate",
	fillForms: "previewOfficePdfProtectFillForms",
	assemble: "previewOfficePdfProtectAssemble"
}

const OWNER_ERROR_KEYS: Readonly<Record<"refused" | "required" | "same", PreviewKey>> = {
	refused: "previewOfficePdfProtectRefused",
	required: "previewOfficePdfProtectOwnerRequired",
	same: "previewOfficePdfProtectSame"
}

// Encrypt the PDF: the open password, the permissions password and what readers may do without it, asked before an
// export while Encrypt with password is on. Mounted once at the root; each ask starts from an empty form, cleared
// again once it settles. The fields are not credential fields, so password managers neither fill nor save them.
export function PdfProtectionDialog() {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const ask = usePdfProtectionAsk()
	const [form, setForm] = useState<PdfProtectionForm>(INITIAL_PDF_PROTECTION_FORM)
	const [revealed, setRevealed] = useState(false)
	const [seen, setSeen] = useState<PdfProtectionAsk | null>(ask)

	// Reset on every ask and on its settle, so the typed passwords are not kept after the dialog closes.
	if (seen !== ask) {
		setSeen(ask)
		setForm(INITIAL_PDF_PROTECTION_FORM)
		setRevealed(false)
	}

	const { protection, errors } = pdfProtectionOf(form)
	const ownerError = errors.owner

	function update(next: Partial<PdfProtectionForm>): void {
		setForm({ ...form, ...next })
	}

	return (
		<FormDialog
			open={ask !== null}
			pending={false}
			title={t("previewOfficePdfProtectTitle")}
			description={t("previewOfficePdfProtectBody")}
			submitLabel={t("previewOfficePdfProtectSubmit")}
			cancelLabel={t("common:cancel")}
			canSubmit={protection !== null}
			onOpenChange={open => {
				if (!open) ask?.settle(null)
			}}
			onSubmit={event => {
				event.preventDefault()

				if (protection !== null) ask?.settle(protection)
			}}
		>
			<FieldGroup>
				<Field data-invalid={errors.open === null ? undefined : true}>
					<FieldLabel htmlFor={`${id}-open`}>{t("previewOfficePdfProtectOpen")}</FieldLabel>
					<SecretInput
						id={`${id}-open`}
						value={form.openPassword}
						revealed={revealed}
						aria-invalid={errors.open !== null}
						onChange={event => {
							update({ openPassword: event.target.value })
						}}
					/>
					{errors.open === null ? (
						<FieldDescription>{t("previewOfficePdfProtectOpenHint")}</FieldDescription>
					) : (
						<FieldError>{t("previewOfficePdfProtectRefused")}</FieldError>
					)}
				</Field>
				<Field data-invalid={ownerError === null ? undefined : true}>
					<FieldLabel htmlFor={`${id}-owner`}>{t("previewOfficePdfProtectOwner")}</FieldLabel>
					<SecretInput
						id={`${id}-owner`}
						value={form.ownerPassword}
						revealed={revealed}
						aria-invalid={ownerError !== null}
						onChange={event => {
							update({ ownerPassword: event.target.value })
						}}
					/>
					{ownerError === null ? (
						<FieldDescription>{t("previewOfficePdfProtectOwnerHint")}</FieldDescription>
					) : (
						<FieldError>{t(OWNER_ERROR_KEYS[ownerError])}</FieldError>
					)}
				</Field>
				<label className="flex items-center gap-2 text-sm">
					<input
						type="checkbox"
						className="size-4 accent-primary"
						checked={revealed}
						onChange={event => {
							setRevealed(event.target.checked)
						}}
					/>
					{t("previewOfficePdfProtectShow")}
				</label>
				<fieldset className="flex flex-col gap-3">
					<legend className="mb-1.5 text-sm font-medium">{t("previewOfficePdfProtectAllowed")}</legend>
					<Field>
						<FieldLabel id={`${id}-print-label`}>{t("previewOfficePdfProtectPrint")}</FieldLabel>
						<RadioGroup
							aria-labelledby={`${id}-print-label`}
							name={`${id}-print`}
							value={form.print}
							className="flex flex-wrap gap-x-5 gap-y-1.5"
							onValueChange={next => {
								const found = PRINT_CHOICES.find(choice => choice.value === next)

								if (found !== undefined) update({ print: found.value })
							}}
						>
							{PRINT_CHOICES.map(choice => (
								<div
									key={choice.value}
									className="flex items-center gap-2"
								>
									<RadioGroupItem
										id={`${id}-print-${choice.value}`}
										value={choice.value}
									/>
									<Label htmlFor={`${id}-print-${choice.value}`}>{t(choice.key)}</Label>
								</div>
							))}
						</RadioGroup>
					</Field>
					<div className="flex flex-col gap-1.5">
						{PDF_PERMISSION_FLAGS.map(flag => (
							<label
								key={flag}
								className="flex items-center gap-2 text-sm has-disabled:opacity-60"
							>
								<input
									type="checkbox"
									className="size-4 accent-primary"
									checked={permissionAllowed(form, flag)}
									disabled={flag === "fillForms" && form.annotate}
									onChange={event => {
										update({ [flag]: event.target.checked })
									}}
								/>
								{t(FLAG_KEYS[flag])}
							</label>
						))}
					</div>
				</fieldset>
				{errors.nothing ? <FieldDescription>{t("previewOfficePdfProtectNothing")}</FieldDescription> : null}
				<FieldDescription>{t("previewOfficePdfProtectAdvisory")}</FieldDescription>
			</FieldGroup>
		</FormDialog>
	)
}
