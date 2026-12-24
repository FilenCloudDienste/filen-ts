import { useId, useRef, useState } from "react"
import { cn } from "@filen/shared"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Field, FieldLabel } from "@/components/ui/field"
import { FIELD_CONTROL_CLASS } from "@/components/ui/surface"

// An object's alternative text in a document or a spreadsheet. The field takes lines: Office's own descriptions
// ("…\n\nDescription automatically generated") hold them.
export function ObjectAltTextDialog({
	title,
	description,
	label,
	submitLabel,
	cancelLabel,
	initial,
	maxLength,
	accepts,
	onSubmit,
	onClose
}: {
	title: string
	description: string
	label: string
	submitLabel: string
	cancelLabel: string
	initial: string
	maxLength: number
	accepts: (text: string) => boolean
	onSubmit: (text: string) => void
	onClose: () => void
}) {
	const id = useId()
	const [text, setText] = useState(initial)
	// The text is selected once, as the dialog opens: the window regaining focus must not select an edit in progress.
	const selectedRef = useRef(false)
	const valid = accepts(text)

	return (
		<FormDialog
			open
			pending={false}
			title={title}
			description={description}
			submitLabel={submitLabel}
			cancelLabel={cancelLabel}
			canSubmit={valid}
			onOpenChange={open => {
				if (!open) {
					onClose()
				}
			}}
			onSubmit={event => {
				event.preventDefault()

				if (valid) {
					onSubmit(text)
				}
			}}
		>
			<Field>
				<FieldLabel htmlFor={id}>{label}</FieldLabel>
				<textarea
					id={id}
					autoFocus
					value={text}
					maxLength={maxLength}
					rows={4}
					className={cn("w-full resize-y px-2.5 py-1.5 text-base leading-5 md:text-sm", FIELD_CONTROL_CLASS)}
					onFocus={event => {
						if (!selectedRef.current) {
							selectedRef.current = true
							event.target.select()
						}
					}}
					onChange={event => {
						setText(event.target.value)
					}}
				/>
			</Field>
		</FormDialog>
	)
}
