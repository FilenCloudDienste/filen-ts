import { useId, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { LockIcon } from "lucide-react"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { SecretInput } from "@/components/ui/secretInput"
import type { PresentationFileMenuEntryProps } from "@/features/presentation/components/fileMenu/save"
import { itemTypeExtension } from "@/features/drive/lib/preview.logic"
import { isEncryptablePresentationExtension } from "@/features/presentation/lib/fileKind"
import { usePresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import { log } from "@/lib/log"

// File ▸ Encrypt with password (Change password on a protected deck): the password the deck is saved under from its
// next save on, or none. The worker keeps the password; the deck saves at once once it is set. The fields are not
// credential fields, so password managers neither fill nor save them.

export function PresentationPasswordEntry({ context }: PresentationFileMenuEntryProps): ReactNode {
	const { t } = useTranslation("preview")
	const scope = usePresentationEditor()

	if (scope === undefined || !context.editable || context.protect === undefined || !scope.editor.editable) return null
	if (context.item !== undefined && !isEncryptablePresentationExtension(itemTypeExtension(context.item))) return null

	const protect = context.protect
	const encrypted = scope.editor.document.info?.protection.encrypted === true

	return (
		<DropdownMenuItem
			onClick={() => {
				context.close()
				protect()
			}}
		>
			<LockIcon />
			{t(encrypted ? "previewPptxEditorProtectChange" : "previewPptxEditorProtect")}
		</DropdownMenuItem>
	)
}

export function PresentationPasswordDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const scope = usePresentationEditor()
	const [password, setPassword] = useState("")
	const [confirm, setConfirm] = useState("")
	const [revealed, setRevealed] = useState(false)
	const [pending, setPending] = useState(false)
	const [seen, setSeen] = useState(open)

	// Each opening starts empty, and the typed passwords are not kept once it closes.
	if (seen !== open) {
		setSeen(open)
		setPassword("")
		setConfirm("")
		setRevealed(false)
	}

	const session = scope?.editor.document.session
	const encrypted = scope?.editor.document.info?.protection.encrypted === true
	const mismatch = confirm.length > 0 && confirm !== password

	async function apply(next: string | null): Promise<void> {
		if (session === undefined) return

		setPending(true)

		try {
			const result = await session.setPassword(next)

			if (!result.ok) {
				log.error("presentation", "the password was not changed", result.refusal)
				toast.error(t("previewPptxEditorProtectFailed"))

				return
			}

			toast.success(t(result.encrypted ? "previewPptxEditorProtectDone" : "previewPptxEditorProtectRemoved"))
			onOpenChange(false)
			scope?.view.save()
		} catch (error) {
			log.error("presentation", "the password was not changed", error)
			toast.error(t("previewPptxEditorProtectFailed"))
		} finally {
			setPending(false)
		}
	}

	return (
		<FormDialog
			open={open}
			pending={pending}
			title={t("previewPptxEditorProtectTitle")}
			description={t("previewPptxEditorProtectBody")}
			submitLabel={t("previewPptxEditorProtectSubmit")}
			cancelLabel={t("common:cancel")}
			canSubmit={session !== undefined && password.length > 0 && confirm === password}
			onOpenChange={onOpenChange}
			onSubmit={event => {
				event.preventDefault()

				if (password.length > 0 && confirm === password) void apply(password)
			}}
		>
			<FieldGroup>
				<Field>
					<FieldLabel htmlFor={`${id}-password`}>{t("previewPptxEditorProtectPassword")}</FieldLabel>
					<SecretInput
						id={`${id}-password`}
						value={password}
						revealed={revealed}
						onChange={event => {
							setPassword(event.target.value)
						}}
					/>
				</Field>
				<Field data-invalid={mismatch ? true : undefined}>
					<FieldLabel htmlFor={`${id}-confirm`}>{t("previewPptxEditorProtectConfirm")}</FieldLabel>
					<SecretInput
						id={`${id}-confirm`}
						value={confirm}
						revealed={revealed}
						aria-invalid={mismatch}
						onChange={event => {
							setConfirm(event.target.value)
						}}
					/>
					{mismatch ? <FieldError>{t("previewPptxEditorProtectMismatch")}</FieldError> : null}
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
					{t("previewPptxEditorProtectShow")}
				</label>
				{encrypted ? (
					<Button
						type="button"
						variant="outline"
						className="self-start"
						disabled={pending || session === undefined}
						onClick={() => {
							void apply(null)
						}}
					>
						{t("previewPptxEditorProtectRemove")}
					</Button>
				) : null}
			</FieldGroup>
		</FormDialog>
	)
}
