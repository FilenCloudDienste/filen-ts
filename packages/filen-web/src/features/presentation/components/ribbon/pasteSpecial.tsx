import { useState, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import type { PasteChoice } from "@/features/presentation/lib/presentationClipboard"
import type { PreviewKey } from "@/lib/i18n"

// Paste Special (PowerPoint's Paste Options, Impress's Paste Special): how what the clipboard holds goes in, among the
// ways it can.

const CHOICES: Readonly<Record<PasteChoice, { readonly label: PreviewKey; readonly body: PreviewKey }>> = {
	destination: { label: "previewPptxPasteSpecialDestination", body: "previewPptxPasteSpecialDestinationBody" },
	source: { label: "previewPptxPasteSpecialSource", body: "previewPptxPasteSpecialSourceBody" },
	slidesDestination: { label: "previewPptxPasteSpecialDestination", body: "previewPptxPasteSpecialSlidesDestinationBody" },
	slidesSource: { label: "previewPptxPasteSpecialSource", body: "previewPptxPasteSpecialSlidesSourceBody" },
	text: { label: "previewPptxPasteSpecialText", body: "previewPptxPasteSpecialTextBody" },
	picture: { label: "previewPptxPasteSpecialPicture", body: "previewPptxPasteSpecialPictureBody" }
}

export function PasteSpecialDialog({
	choices,
	onPaste,
	onClose
}: {
	choices: readonly PasteChoice[]
	onPaste: (choice: PasteChoice) => void
	onClose: () => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const [choice, setChoice] = useState<PasteChoice | undefined>(choices[0])

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewPptxPasteSpecialTitle")}
			description={t("previewPptxPasteSpecialBody")}
			submitLabel={t("previewPptxPasteSpecialApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={choice !== undefined}
			onOpenChange={open => {
				if (!open) onClose()
			}}
			onSubmit={(event: SubmitEvent) => {
				event.preventDefault()

				if (choice === undefined) return

				onClose()
				onPaste(choice)
			}}
		>
			<FieldGroup>
				<Field>
					<FieldLabel id="pptx-paste-special-as">{t("previewPptxPasteSpecialAs")}</FieldLabel>
					<RadioGroup
						aria-labelledby="pptx-paste-special-as"
						value={choice}
						onValueChange={value => {
							const next = choices.find(entry => entry === value)

							if (next !== undefined) setChoice(next)
						}}
					>
						{choices.map(entry => (
							<label
								key={entry}
								className="flex items-start gap-2"
							>
								<RadioGroupItem
									value={entry}
									className="mt-0.5"
								/>
								<span className="flex flex-col">
									<span className="text-sm">{t(CHOICES[entry].label)}</span>
									<FieldDescription>{t(CHOICES[entry].body)}</FieldDescription>
								</span>
							</label>
						))}
					</RadioGroup>
				</Field>
			</FieldGroup>
		</FormDialog>
	)
}
