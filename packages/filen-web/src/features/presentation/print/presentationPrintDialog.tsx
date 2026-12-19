import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { HANDOUT_LAYOUTS, type SlideRef } from "@filen/office/core/presentation"
import type { OpenInfo, PresentationSessionApi } from "@filen/office/dom/presentation"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Switch } from "@/components/ui/switch"
import { DocxChoiceField } from "@/features/preview/components/docxFields"
import type { PresentationPdfChoice } from "@/features/presentation/lib/presentationJobs"
import {
	DEFAULT_PRINT_FORM,
	printLayout,
	printSheets,
	printedSlides,
	type PresentationPrintForm,
	type PrintScope,
	type PrintWhat
} from "@/features/presentation/print/presentationPrint.logic"
import { printDeck } from "@/features/presentation/print/printDeck"
import { PrintDialogFrame } from "@/lib/print/printDialogFrame"
import { log } from "@/lib/log"
import type { PreviewKey } from "@/lib/i18n"

const WHATS: readonly { readonly value: PrintWhat; readonly label: PreviewKey }[] = [
	{ value: "slides", label: "previewPptxPrintLayoutSlides" },
	{ value: "notes", label: "previewPptxPrintLayoutNotes" },
	{ value: "handouts", label: "previewPptxPrintLayoutHandouts" }
]

const SCOPES: readonly PrintScope[] = ["all", "current", "range"]

// The choices kept while the tab lives, as the export menu keeps its own.
let remembered: PresentationPrintForm = DEFAULT_PRINT_FORM

export interface PresentationPrintDialogProps {
	readonly session: PresentationSessionApi
	readonly info: OpenInfo
	// The slide on show, when known.
	readonly current: SlideRef | undefined
	// Exports the chosen layout and slides as a PDF instead of printing them (undefined: not offered).
	readonly onSavePdf?: ((choice: PresentationPdfChoice) => void) | undefined
	readonly onClose: () => void
}

// The presentation's print dialog: the layout (full-page slides, notes pages, handouts of 1 to 9 per page), the slides
// (all, the current one, typed numbers), hidden slides, grayscale and frames. The deck prints as it is now, unsaved
// edits included. Mounted anew for each opening; Print counts the slides while they are prepared, then the dialog
// closes once the browser's print dialog closed. Save as PDF exports the same layout and slides (the export's toast
// counts) and closes the dialog; grayscale and frames are the printer's only, so it waits until they are off.
export function PresentationPrintDialog({ session, info, current, onSavePdf, onClose }: PresentationPrintDialogProps) {
	const { t } = useTranslation("preview")
	const id = useId()
	const [form, setForm] = useState<PresentationPrintForm>(() => ({
		...remembered,
		scope: remembered.scope === "current" && current === undefined ? "all" : remembered.scope
	}))
	const [progress, setProgress] = useState<{ readonly done: number; readonly total: number } | null>(null)
	const controller = useRef<AbortController | null>(null)
	const slides = printedSlides(form, info.slides, current)
	const busy = progress !== null
	const rangeInvalid = form.scope === "range" && form.range.trim() !== "" && slides === null
	const index = current === undefined ? -1 : info.slides.findIndex(slide => slide.ref === current)
	const hiddenAny = info.slides.some(slide => slide.hidden)
	const printOnly = form.grayscale || (form.frame && form.what !== "handouts")

	// A print still being prepared stops with the dialog (the deck closed under it).
	useEffect(
		() => () => {
			controller.current?.abort()
		},
		[]
	)

	const change = (patch: Partial<PresentationPrintForm>): void => {
		const next = { ...form, ...patch }

		remembered = next
		setForm(next)
	}

	const print = (): void => {
		if (slides === null) return

		const job = new AbortController()

		controller.current = job
		setProgress({ done: 0, total: slides.length })
		printDeck({
			session,
			slides,
			size: info.size,
			notesSize: info.notesSize,
			layout: printLayout(form),
			grayscale: form.grayscale,
			frame: form.frame,
			signal: job.signal,
			onProgress: (done, total) => {
				setProgress({ done, total })
			}
		}).then(onClose, (error: unknown) => {
			controller.current = null
			setProgress(null)

			if (job.signal.aborted) return

			log.error("presentation", "print failed", error)
			toast.error(t("previewPptxPrintFailed"))
		})
	}

	const savePdf = (): void => {
		if (slides === null || onSavePdf === undefined) return

		// The slides chosen are listed, hidden ones only where asked for (printedSlides).
		onSavePdf({
			layout: form.what,
			...(form.what === "handouts" ? { perPage: form.perPage } : {}),
			includeHidden: form.hidden,
			slides
		})
		onClose()
	}

	return (
		<PrintDialogFrame
			title={t("previewPptxPrintTitle")}
			description={t("previewPptxPrintDescription")}
			className="sm:max-w-md"
			busy={busy}
			canPrint={slides !== null}
			printLabel={progress === null ? t("previewPptxPrintButton") : t("previewPptxPrintProgress", progress)}
			onPrint={print}
			onCancelBusy={() => {
				controller.current?.abort()
			}}
			onClose={onClose}
			actions={
				onSavePdf === undefined ? null : (
					<Button
						type="button"
						variant="outline"
						disabled={busy || slides === null || printOnly}
						onClick={savePdf}
					>
						{t("previewPptxPrintSaveAsPdf")}
					</Button>
				)
			}
		>
			{/* The shared choice field takes no disabled state: a disabled fieldset turns off its select triggers while busy. */}
			<fieldset
				disabled={busy}
				className="contents"
			>
				<DocxChoiceField
					label={t("previewPptxPrintLayout")}
					value={form.what}
					items={WHATS.map(item => ({ value: item.value, label: t(item.label) }))}
					onChange={what => {
						change({ what })
					}}
				/>
				{form.what === "handouts" ? (
					<DocxChoiceField
						label={t("previewPptxPrintPerPage")}
						value={String(form.perPage)}
						items={HANDOUT_LAYOUTS.map(count => ({ value: String(count), label: t("previewPptxExportPerPage", { count }) }))}
						onChange={value => {
							const perPage = HANDOUT_LAYOUTS.find(count => String(count) === value)

							if (perPage !== undefined) change({ perPage })
						}}
					/>
				) : null}
			</fieldset>
			<Field>
				<FieldLabel id={`${id}-slides-label`}>{t("previewPptxPrintSlides")}</FieldLabel>
				<RadioGroup
					aria-labelledby={`${id}-slides-label`}
					name={`${id}-slides`}
					value={form.scope}
					disabled={busy}
					className="flex flex-col gap-2"
					onValueChange={(next: unknown) => {
						const scope = SCOPES.find(choice => choice === next)

						if (scope !== undefined) change({ scope })
					}}
				>
					<div className="flex items-center gap-2">
						<RadioGroupItem
							id={`${id}-all`}
							value="all"
						/>
						<Label htmlFor={`${id}-all`}>{t("previewPptxPrintAll")}</Label>
					</div>
					{index < 0 ? null : (
						<div className="flex items-center gap-2">
							<RadioGroupItem
								id={`${id}-current`}
								value="current"
							/>
							<Label htmlFor={`${id}-current`}>{t("previewPptxPrintCurrent", { number: index + 1 })}</Label>
						</div>
					)}
					<div className="flex items-center gap-2">
						<RadioGroupItem
							id={`${id}-range`}
							value="range"
						/>
						<Label htmlFor={`${id}-range`}>{t("previewPptxPrintRange")}</Label>
						<Input
							aria-label={t("previewPptxPrintRangeLabel")}
							aria-invalid={rangeInvalid}
							placeholder={t("previewPptxPrintRangePlaceholder")}
							autoComplete="off"
							spellCheck={false}
							className="h-8 min-w-0 flex-1 leading-5"
							value={form.range}
							disabled={busy}
							onChange={event => {
								change({ scope: "range", range: event.target.value })
							}}
						/>
					</div>
				</RadioGroup>
				{rangeInvalid ? <FieldError>{t("previewPptxPrintRangeInvalid", { last: info.slides.length })}</FieldError> : null}
			</Field>
			{hiddenAny ? (
				<Field orientation="horizontal">
					<Switch
						id={`${id}-hidden`}
						checked={form.hidden}
						disabled={busy}
						onCheckedChange={hidden => {
							change({ hidden })
						}}
					/>
					<FieldLabel htmlFor={`${id}-hidden`}>{t("previewPptxPrintHidden")}</FieldLabel>
				</Field>
			) : null}
			<Field orientation="horizontal">
				<Switch
					id={`${id}-grayscale`}
					checked={form.grayscale}
					disabled={busy}
					onCheckedChange={grayscale => {
						change({ grayscale })
					}}
				/>
				<FieldLabel htmlFor={`${id}-grayscale`}>{t("previewPptxPrintGrayscale")}</FieldLabel>
			</Field>
			{form.what === "handouts" ? null : (
				<Field orientation="horizontal">
					<Switch
						id={`${id}-frame`}
						checked={form.frame}
						disabled={busy}
						onCheckedChange={frame => {
							change({ frame })
						}}
					/>
					<FieldLabel htmlFor={`${id}-frame`}>{t("previewPptxPrintFrame")}</FieldLabel>
				</Field>
			)}
			<p
				role="status"
				className="text-xs text-muted-foreground"
			>
				{slides === null
					? rangeInvalid
						? null
						: t("previewPptxPrintNothing")
					: t("previewPptxPrintSheets", { count: printSheets(form, slides.length) })}
			</p>
			{onSavePdf !== undefined && printOnly ? (
				<p className="text-xs text-muted-foreground">{t("previewPptxPrintPdfPrintOnly")}</p>
			) : null}
		</PrintDialogFrame>
	)
}
