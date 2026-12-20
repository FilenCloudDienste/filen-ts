import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import type { SlideViewAids } from "@filen/office/core/presentation"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Field, FieldDescription, FieldError } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { gridSpacingText, submittedSpacing } from "@/features/presentation/components/viewAids.logic"
import type { DocxLengthUnit } from "@/features/preview/components/docxEditor.logic"

export interface GridGuidesChoice {
	// The grid saved with the deck (absent: unchanged, or the deck cannot save it).
	readonly grid?: SlideViewAids["grid"]
	readonly gridlines: boolean
	readonly guides: boolean
}

interface GridGuidesForm {
	readonly snap: boolean
	readonly spacing: string
	readonly gridlines: boolean
	readonly guides: boolean
}

// PowerPoint's Grid and Guides: snap objects to the grid and its spacing (saved with a PowerPoint deck that can be
// edited), and whether the grid and the drawing guides are shown. Each opening starts from what the deck holds now.
export function GridGuidesDialog({
	open,
	saved,
	aids,
	gridlines,
	guides,
	unit,
	onApply,
	onClose
}: {
	open: boolean
	// The grid can be saved with the deck.
	saved: boolean
	aids: SlideViewAids
	gridlines: boolean
	guides: boolean
	unit: DocxLengthUnit
	onApply: (choice: GridGuidesChoice) => void
	onClose: () => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [edited, setEdited] = useState<GridGuidesForm | null>(null)
	const form = edited ?? { snap: aids.grid.snap, spacing: gridSpacingText(aids.grid.cx, unit), gridlines, guides }
	const change = (patch: Partial<GridGuidesForm>): void => {
		setEdited({ ...form, ...patch })
	}
	const close = (): void => {
		setEdited(null)
		onClose()
	}
	const spacing = submittedSpacing(form.spacing, aids.grid.cx, unit)
	// The field shows the horizontal spacing only: a deck whose grid is not square keeps both while the text is
	// untouched, and typed spacing sets both.
	const spacingEdited =
		spacing !== undefined &&
		form.spacing.trim() !== gridSpacingText(aids.grid.cx, unit) &&
		(spacing !== aids.grid.cx || spacing !== aids.grid.cy)
	const invalid = saved && spacing === undefined
	const toggle = (key: "snap" | "gridlines" | "guides", label: string, disabled = false) => (
		<Field orientation="horizontal">
			<Switch
				id={`${id}-${key}`}
				checked={form[key]}
				disabled={disabled}
				onCheckedChange={checked => {
					change({ [key]: checked })
				}}
			/>
			<Label htmlFor={`${id}-${key}`}>{label}</Label>
		</Field>
	)

	return (
		<FormDialog
			open={open}
			pending={false}
			title={t("previewPptxGridGuidesTitle")}
			description={t(saved ? "previewPptxGridGuidesDescriptionSaved" : "previewPptxGridGuidesDescription")}
			submitLabel={t("previewPptxGridGuidesApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={!invalid}
			onOpenChange={next => {
				if (!next) close()
			}}
			onSubmit={event => {
				event.preventDefault()

				if (invalid) return

				const grid =
					saved && spacing !== undefined && (spacingEdited || form.snap !== aids.grid.snap)
						? {
								cx: spacingEdited ? spacing : aids.grid.cx,
								cy: spacingEdited ? spacing : aids.grid.cy,
								snap: form.snap
							}
						: undefined

				onApply({ ...(grid === undefined ? {} : { grid }), gridlines: form.gridlines, guides: form.guides })
				close()
			}}
		>
			<div className="flex flex-col gap-5">
				{toggle("snap", t("previewPptxGridSnap"), !saved)}
				<Field data-invalid={invalid}>
					<Label htmlFor={`${id}-spacing`}>{t(unit === "in" ? "previewPptxGridSpacingIn" : "previewPptxGridSpacingCm")}</Label>
					<Input
						id={`${id}-spacing`}
						inputMode="decimal"
						autoComplete="off"
						disabled={!saved}
						value={form.spacing}
						aria-invalid={invalid}
						onChange={event => {
							change({ spacing: event.target.value })
						}}
					/>
					{invalid ? (
						<FieldError>{t(unit === "in" ? "previewPptxGridSpacingInvalidIn" : "previewPptxGridSpacingInvalidCm")}</FieldError>
					) : saved ? null : (
						<FieldDescription>{t("previewPptxGridNotSaved")}</FieldDescription>
					)}
				</Field>
				{toggle("gridlines", t("previewPptxGridShow"))}
				{toggle("guides", t("previewPptxGuidesShow"))}
			</div>
		</FormDialog>
	)
}
