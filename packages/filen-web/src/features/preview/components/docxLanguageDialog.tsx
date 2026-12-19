import type { SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import type { DocxEditorCommand, DocxValuesSnapshot } from "@filen/office/core/docx/edit"
import { useInputForm, type DocxInputChannelProps } from "@/features/preview/components/docxEditor.logic"
import { DocxChoiceField } from "@/features/preview/components/docxFields"
import { NO_LANGUAGE, languageChoices, languageCommand, languageForm } from "@/features/preview/components/docxLanguage.logic"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Switch } from "@/components/ui/switch"

export interface DocxLanguageDialogProps extends DocxInputChannelProps {
	values: DocxValuesSnapshot | undefined
	execute: (command: DocxEditorCommand) => void
}

// Word's Language dialog for the selected text (language.set's input, Review > Proofing > Language): the language
// it is marked as, prefilled with its own, and Do not check spelling.
export function DocxLanguageDialog({ values, execute, inputRequest, onInputDone }: DocxLanguageDialogProps) {
	const { t, i18n } = useTranslation(["preview", "common"])
	const {
		request,
		form: opened,
		setForm
	} = useInputForm(
		inputRequest,
		asked => asked.type === "language.set",
		() => {
			if (values === undefined) {
				return null
			}

			const initial = languageForm(values)

			return { initial, form: initial }
		}
	)
	const form = opened?.form
	const command = opened === null ? null : languageCommand(opened.initial, opened.form)
	const close = (): void => {
		if (request !== null) {
			onInputDone(request.nonce)
		}
	}
	const choices =
		form === undefined
			? []
			: [
					...(form.language === NO_LANGUAGE ? [{ value: NO_LANGUAGE, label: t("previewDocxLanguageMixed") }] : []),
					...languageChoices(opened?.initial.language ?? NO_LANGUAGE, i18n.language)
				]

	return (
		<FormDialog
			open={opened !== null}
			pending={false}
			title={t("previewDocxLanguage")}
			description={t("previewDocxLanguageBody")}
			submitLabel={t("previewDocxApplyAction")}
			cancelLabel={t("common:cancel")}
			canSubmit={command !== null}
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
			onSubmit={(event: SubmitEvent) => {
				event.preventDefault()

				if (command !== null) {
					execute(command)
				}

				close()
			}}
		>
			{form === undefined ? null : (
				<FieldGroup className="gap-4">
					<DocxChoiceField
						label={t("previewDocxLanguageMark")}
						value={form.language}
						items={choices}
						onChange={language => {
							setForm(previous => ({ ...previous, form: { ...previous.form, language } }))
						}}
					/>
					<Field orientation="horizontal">
						<Switch
							id="docx-language-no-proof"
							checked={form.noProof === true}
							onCheckedChange={checked => {
								setForm(previous => ({ ...previous, form: { ...previous.form, noProof: checked } }))
							}}
						/>
						<FieldLabel htmlFor="docx-language-no-proof">{t("previewDocxLanguageNoProof")}</FieldLabel>
					</Field>
				</FieldGroup>
			)}
		</FormDialog>
	)
}
