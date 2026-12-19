import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { MAX_SHAPE_TEXT } from "@filen/office/core/sheet"
import { cn } from "@filen/shared"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Field, FieldLabel } from "@/components/ui/field"
import { FIELD_CONTROL_CLASS } from "@/components/ui/surface"

// A shape's or text box's text, one paragraph per line: the text the object shows, edited as plain text.

export function ShapeTextDialog({ initial, onClose, onApply }: { initial: string; onClose: () => void; onApply: (text: string) => void }) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [value, setValue] = useState(initial)

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewSheetShapeTextTitle")}
			submitLabel={t("previewSheetShapeTextApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={value.length <= MAX_SHAPE_TEXT}
			onOpenChange={open => {
				if (!open) onClose()
			}}
			onSubmit={event => {
				event.preventDefault()
				onApply(value)
			}}
		>
			<Field>
				<FieldLabel htmlFor={id}>{t("previewSheetShapeTextLabel")}</FieldLabel>
				<textarea
					id={id}
					autoFocus
					value={value}
					maxLength={MAX_SHAPE_TEXT}
					rows={5}
					className={cn("w-full resize-y px-2.5 py-1.5 text-base leading-5 md:text-sm", FIELD_CONTROL_CLASS)}
					onChange={event => {
						setValue(event.target.value)
					}}
				/>
			</Field>
		</FormDialog>
	)
}
