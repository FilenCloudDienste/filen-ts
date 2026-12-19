import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import type { PdfPageImageFormat, PdfReduceLevel } from "@filen/office/core/pdfedit"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { CopyOptions, OutputNames, type PdfCopyContext } from "@/features/pdf/pages/extractDialog"
import {
	defaultExportImagesForm,
	exportImagesPages,
	PDF_EXPORT_IMAGE_DPIS,
	type ExportImagesForm
} from "@/features/pdf/pages/exportImages.logic"
import { copiesProtected, selectionText } from "@/features/pdf/pages/organise.logic"
import type { PreviewKey } from "@/lib/i18n"

// Reduce file size (a smaller copy of the whole PDF beside it) and Export as images (pages saved as pictures beside
// it). Both make new files only: the PDF does not change. Mounted anew for each opening.

const LEVELS: readonly { readonly level: PdfReduceLevel; readonly labelKey: PreviewKey; readonly noteKey: PreviewKey }[] = [
	{ level: "high", labelKey: "previewPdfReduceHigh", noteKey: "previewPdfReduceHighNote" },
	{ level: "balanced", labelKey: "previewPdfReduceBalanced", noteKey: "previewPdfReduceBalancedNote" },
	{ level: "small", labelKey: "previewPdfReduceSmall", noteKey: "previewPdfReduceSmallNote" }
]

export interface PdfReduceDialogProps extends PdfCopyContext {
	// The copy's name as it will be saved.
	readonly outputName: string
	readonly onReduce: (request: { readonly level: PdfReduceLevel; readonly protect: boolean }) => void
	readonly onClose: () => void
}

export function PdfReduceDialog({ outputName, onReduce, onClose, ...context }: PdfReduceDialogProps) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [level, setLevel] = useState<PdfReduceLevel>("balanced")
	const [protectChoice, setProtect] = useState(true)
	const busy = context.progress !== undefined
	const protect = copiesProtected(context.encrypted, context.ownerAccess, protectChoice)
	const blocked = protect && context.passwordUnsupported

	return (
		<FormDialog
			open
			pending={busy}
			title={t("previewPdfReduceTitle")}
			description={t("previewPdfReduceDescription")}
			submitLabel={busy ? t("previewPdfReducePreparing") : t("previewPdfReduceSubmit")}
			cancelLabel={t("common:cancel")}
			canSubmit={!blocked && context.online}
			onOpenChange={open => {
				if (!open) onClose()
			}}
			onSubmit={event => {
				event.preventDefault()

				if (!blocked) onReduce({ level, protect })
			}}
		>
			<Field>
				<FieldLabel id={`${id}-quality-label`}>{t("previewPdfReduceQuality")}</FieldLabel>
				<RadioGroup
					aria-labelledby={`${id}-quality-label`}
					name={`${id}-quality`}
					value={level}
					disabled={busy}
					className="flex flex-col gap-2"
					onValueChange={(next: unknown) => {
						const chosen = LEVELS.find(entry => entry.level === next)

						if (chosen !== undefined) setLevel(chosen.level)
					}}
				>
					{LEVELS.map(entry => (
						<div
							key={entry.level}
							className="flex items-start gap-2"
						>
							<RadioGroupItem
								id={`${id}-${entry.level}`}
								value={entry.level}
								aria-describedby={`${id}-${entry.level}-note`}
								className="mt-0.5"
							/>
							<div className="flex flex-col gap-0.5">
								<Label htmlFor={`${id}-${entry.level}`}>{t(entry.labelKey)}</Label>
								<FieldDescription id={`${id}-${entry.level}-note`}>{t(entry.noteKey)}</FieldDescription>
							</div>
						</div>
					))}
				</RadioGroup>
			</Field>
			<CopyOptions
				id={id}
				context={context}
				protect={protectChoice}
				onProtect={setProtect}
			/>
			<p className="text-xs text-muted-foreground">{t("previewPdfReduceKeeps")}</p>
			<OutputNames names={[outputName]} />
		</FormDialog>
	)
}

const FORMATS: readonly { readonly format: PdfPageImageFormat; readonly labelKey: PreviewKey }[] = [
	{ format: "png", labelKey: "previewPdfExportImagesPng" },
	{ format: "jpeg", labelKey: "previewPdfExportImagesJpeg" }
]

export interface PdfExportImagesDialogProps {
	readonly pageCount: number
	// The rail's selection (0-based).
	readonly selected: readonly number[]
	// Saving: pages done of all; undefined when idle.
	readonly progress: { readonly done: number; readonly count: number } | undefined
	readonly online: boolean
	readonly onExport: (request: { readonly pages: readonly number[]; readonly format: PdfPageImageFormat; readonly dpi: number }) => void
	readonly onClose: () => void
}

export function PdfExportImagesDialog({ pageCount, selected, progress, online, onExport, onClose }: PdfExportImagesDialogProps) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [form, setForm] = useState<ExportImagesForm>(() => defaultExportImagesForm(selected.length > 0))
	const pages = exportImagesPages(form, pageCount, selected)
	const busy = progress !== undefined
	const rangeInvalid = form.source === "range" && form.range.trim().length > 0 && pages === null
	const change = (patch: Partial<ExportImagesForm>): void => {
		setForm({ ...form, ...patch })
	}

	return (
		<FormDialog
			open
			pending={busy}
			title={t("previewPdfExportImagesTitle")}
			description={t("previewPdfExportImagesDescription")}
			submitLabel={
				progress === undefined
					? t("previewPdfExportImagesSubmit")
					: t("previewPdfExtractProgress", { done: progress.done, count: progress.count })
			}
			cancelLabel={t("common:cancel")}
			canSubmit={pages !== null && online}
			onOpenChange={open => {
				if (!open) onClose()
			}}
			onSubmit={event => {
				event.preventDefault()

				if (pages !== null) onExport({ pages, format: form.format, dpi: form.dpi })
			}}
		>
			<Field>
				<FieldLabel id={`${id}-pages-label`}>{t("previewPdfExportImagesPages")}</FieldLabel>
				<RadioGroup
					aria-labelledby={`${id}-pages-label`}
					name={`${id}-pages`}
					value={form.source}
					disabled={busy}
					className="flex flex-col gap-2"
					onValueChange={(next: unknown) => {
						if (next === "all" || next === "selected" || next === "range") change({ source: next })
					}}
				>
					<div className="flex items-center gap-2">
						<RadioGroupItem
							id={`${id}-all`}
							value="all"
						/>
						<Label htmlFor={`${id}-all`}>{t("previewPdfExportImagesAll")}</Label>
					</div>
					{selected.length > 0 ? (
						<div className="flex items-center gap-2">
							<RadioGroupItem
								id={`${id}-selected`}
								value="selected"
							/>
							<Label htmlFor={`${id}-selected`}>{t("previewPdfExtractSelected", { pages: selectionText(selected) })}</Label>
						</div>
					) : null}
					<div className="flex items-center gap-2">
						<RadioGroupItem
							id={`${id}-range`}
							value="range"
						/>
						<Label htmlFor={`${id}-range`}>{t("previewPdfExportImagesRange")}</Label>
						<Input
							aria-label={t("previewPdfExportImagesRangeLabel")}
							aria-invalid={rangeInvalid}
							placeholder={t("previewPdfPageRangePlaceholder")}
							autoComplete="off"
							spellCheck={false}
							className="h-8 min-w-0 flex-1 leading-5"
							value={form.range}
							disabled={busy}
							onChange={event => {
								change({ source: "range", range: event.target.value })
							}}
						/>
					</div>
				</RadioGroup>
				{rangeInvalid ? <FieldError>{t("previewPdfPageRangeInvalid", { last: pageCount })}</FieldError> : null}
			</Field>
			<Field>
				<FieldLabel id={`${id}-format-label`}>{t("previewPdfExportImagesFormat")}</FieldLabel>
				<RadioGroup
					aria-labelledby={`${id}-format-label`}
					name={`${id}-format`}
					value={form.format}
					disabled={busy}
					className="flex flex-col gap-2"
					onValueChange={(next: unknown) => {
						const chosen = FORMATS.find(entry => entry.format === next)

						if (chosen !== undefined) change({ format: chosen.format })
					}}
				>
					{FORMATS.map(entry => (
						<div
							key={entry.format}
							className="flex items-center gap-2"
						>
							<RadioGroupItem
								id={`${id}-${entry.format}`}
								value={entry.format}
							/>
							<Label htmlFor={`${id}-${entry.format}`}>{t(entry.labelKey)}</Label>
						</div>
					))}
				</RadioGroup>
			</Field>
			<Field>
				<FieldLabel id={`${id}-dpi-label`}>{t("previewPdfExportImagesResolution")}</FieldLabel>
				<RadioGroup
					aria-labelledby={`${id}-dpi-label`}
					name={`${id}-dpi`}
					value={String(form.dpi)}
					disabled={busy}
					className="flex flex-wrap gap-4"
					onValueChange={(next: unknown) => {
						const dpi = PDF_EXPORT_IMAGE_DPIS.find(value => String(value) === next)

						if (dpi !== undefined) change({ dpi })
					}}
				>
					{PDF_EXPORT_IMAGE_DPIS.map(dpi => (
						<div
							key={dpi}
							className="flex items-center gap-2"
						>
							<RadioGroupItem
								id={`${id}-dpi-${String(dpi)}`}
								value={String(dpi)}
							/>
							<Label htmlFor={`${id}-dpi-${String(dpi)}`}>{t("previewPdfExportImagesDpi", { dpi })}</Label>
						</div>
					))}
				</RadioGroup>
			</Field>
		</FormDialog>
	)
}
