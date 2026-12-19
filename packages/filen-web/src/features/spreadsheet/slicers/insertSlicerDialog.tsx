import { useState } from "react"
import { useTranslation } from "react-i18next"
import type { SheetSlicerSource } from "@filen/office/core/sheet"
import { FormDialog } from "@/components/dialogs/formDialog"
import type { SlicerInsertKind } from "@/features/spreadsheet/slicers/slicerRequests"

// Insert ▸ Slicer: the fields of the table or pivot table to filter by, one slicer each; Insert ▸ Timeline: the pivot
// table's date field to filter by.

export function InsertSlicerDialog({
	kind,
	source,
	onClose,
	onInsert
}: {
	kind: SlicerInsertKind
	source: SheetSlicerSource
	onClose: () => void
	onInsert: (fields: readonly string[]) => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const fields = kind === "slicer" ? source.fields : source.dateFields
	const [picked, setPicked] = useState<readonly string[]>(() => (kind === "timeline" && fields[0] !== undefined ? [fields[0]] : []))

	return (
		<FormDialog
			open
			pending={false}
			title={t(kind === "slicer" ? "previewSheetSlicerInsertTitle" : "previewSheetTimelineInsertTitle")}
			description={t(kind === "slicer" ? "previewSheetSlicerInsertDescription" : "previewSheetTimelineInsertDescription", {
				name: source.name
			})}
			submitLabel={t("previewSheetSlicerInsertAction")}
			cancelLabel={t("common:cancel")}
			canSubmit={picked.length > 0}
			onOpenChange={open => {
				if (!open) {
					onClose()
				}
			}}
			onSubmit={event => {
				event.preventDefault()

				if (picked.length > 0) {
					onInsert(fields.filter(field => picked.includes(field)))
				}
			}}
		>
			<fieldset className="flex max-h-80 flex-col gap-1.5 overflow-y-auto">
				<legend className="sr-only">{t("previewSheetSlicerInsertFields")}</legend>
				{fields.map(field => (
					<label
						key={field}
						className="flex items-center gap-2 text-sm"
					>
						<input
							type={kind === "slicer" ? "checkbox" : "radio"}
							name="sheet-slicer-field"
							className="size-4 accent-primary"
							checked={picked.includes(field)}
							onChange={event => {
								if (kind === "timeline") {
									setPicked([field])
								} else if (event.target.checked) {
									setPicked([...picked, field])
								} else {
									setPicked(picked.filter(entry => entry !== field))
								}
							}}
						/>
						<span className="truncate">{field === "" ? t("previewSheetSlicerInsertUnnamed") : field}</span>
					</label>
				))}
			</fieldset>
		</FormDialog>
	)
}
