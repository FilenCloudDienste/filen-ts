import { useId, useState, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import type { PageRange } from "@filen/office/core/pdfedit/pageRanges"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { docxPdfPages } from "@/features/preview/lib/docxPdf.logic"

export interface DocxPdfOptionsDialogProps {
	// The document has tracked changes or comments: whether the PDF shows them is offered.
	readonly markup?: boolean
	// The export starts with the pages chosen (undefined: all) and whether the PDF shows the markup; the dialog closes.
	readonly onExport: (pages: readonly PageRange[] | undefined, markup: boolean) => void
	readonly onClose: () => void
}

// Download as ▸ PDF's choices for a document: every page or typed pages ("2-5, 8"), and for one with markup the final
// document or the document showing markup. Mounted anew for each opening.
export function DocxPdfOptionsDialog({ markup = false, onExport, onClose }: DocxPdfOptionsDialogProps) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [scope, setScope] = useState<"all" | "range">("all")
	const [shown, setShown] = useState<"final" | "markup">("final")
	const [range, setRange] = useState("")
	const pages = docxPdfPages(scope, range)
	const rangeInvalid = scope === "range" && range.trim() !== "" && pages === null

	const submit = (event: SubmitEvent): void => {
		event.preventDefault()

		if (pages === null) return

		onClose()
		onExport(pages, markup && shown === "markup")
	}

	return (
		<Dialog
			open
			onOpenChange={next => {
				if (!next) onClose()
			}}
		>
			<DialogContent data-preview-surface>
				<form
					onSubmit={submit}
					className="flex flex-col gap-6"
				>
					<DialogHeader>
						<DialogTitle>{t("previewDocxPdfOptionsTitle")}</DialogTitle>
						<DialogDescription>{t("previewDocxPdfOptionsDescription")}</DialogDescription>
					</DialogHeader>
					<Field>
						<FieldLabel id={`${id}-pages-label`}>{t("previewDocxPdfOptionsPages")}</FieldLabel>
						<RadioGroup
							aria-labelledby={`${id}-pages-label`}
							name={`${id}-pages`}
							value={scope}
							className="flex flex-col gap-2"
							onValueChange={(next: unknown) => {
								if (next === "all" || next === "range") setScope(next)
							}}
						>
							<div className="flex items-center gap-2">
								<RadioGroupItem
									id={`${id}-all`}
									value="all"
								/>
								<Label htmlFor={`${id}-all`}>{t("previewDocxPdfOptionsAll")}</Label>
							</div>
							<div className="flex items-center gap-2">
								<RadioGroupItem
									id={`${id}-range`}
									value="range"
								/>
								<Label htmlFor={`${id}-range`}>{t("previewDocxPdfOptionsRange")}</Label>
								<Input
									aria-label={t("previewDocxPdfOptionsRangeLabel")}
									aria-invalid={rangeInvalid}
									placeholder={t("previewPdfPageRangePlaceholder")}
									autoComplete="off"
									spellCheck={false}
									className="h-8 min-w-0 flex-1 leading-5"
									value={range}
									onChange={event => {
										setScope("range")
										setRange(event.target.value)
									}}
								/>
							</div>
						</RadioGroup>
						{rangeInvalid ? <FieldError>{t("previewDocxPdfOptionsRangeInvalid")}</FieldError> : null}
					</Field>
					{markup ? (
						<Field>
							<FieldLabel id={`${id}-markup-label`}>{t("previewDocxPdfOptionsMarkup")}</FieldLabel>
							<RadioGroup
								aria-labelledby={`${id}-markup-label`}
								name={`${id}-markup`}
								value={shown}
								className="flex flex-col gap-2"
								onValueChange={(next: unknown) => {
									if (next === "final" || next === "markup") setShown(next)
								}}
							>
								<div className="flex items-center gap-2">
									<RadioGroupItem
										id={`${id}-final`}
										value="final"
									/>
									<Label htmlFor={`${id}-final`}>{t("previewDocxPdfOptionsFinal")}</Label>
								</div>
								<div className="flex items-start gap-2">
									<RadioGroupItem
										id={`${id}-showing`}
										value="markup"
										aria-describedby={`${id}-showing-hint`}
									/>
									<div className="flex flex-col gap-1">
										<Label htmlFor={`${id}-showing`}>{t("previewDocxPdfOptionsShowingMarkup")}</Label>
										<FieldDescription id={`${id}-showing-hint`}>
											{t("previewDocxPdfOptionsShowingMarkupHint")}
										</FieldDescription>
									</div>
								</div>
							</RadioGroup>
						</Field>
					) : null}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={onClose}
						>
							{t("common:cancel")}
						</Button>
						<Button
							type="submit"
							disabled={pages === null}
						>
							{t("previewDocxPdfOptionsSubmit")}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	)
}
