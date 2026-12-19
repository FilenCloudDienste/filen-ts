import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react"
import { pageRangeIndices, parsePageRanges, type PageRange } from "@filen/office/core/pdfedit/pageRanges"
import type { SheetCommand, SheetFileKind } from "@filen/office/core/sheet"
import { MAX_PRINT_PAGES } from "@filen/office/core/sheet/print"
import type { SheetGridModel, SheetGridState } from "@filen/office/react/sheet"
import {
	layOutPrint,
	pageCount,
	PrintPageTooLarge,
	renderPrintPage,
	type PrintJob,
	type PrintSheetRequest
} from "@filen/office/react/sheet/print"
import { Button } from "@/components/ui/button"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { useRegionalLanguage } from "@/features/office/lib/regionalFormat"
import { isTextSheetKind } from "@/features/spreadsheet/lib/sheetHosts"
import { sheetSettings } from "@/features/spreadsheet/print/printSettings"
import {
	COMMON_PAPERS,
	MAX_BROWSER_PAGES,
	PAPER_KEYS,
	formOf,
	headerValues,
	patchOf,
	percentOf,
	printRequests,
	type PrintForm,
	scalingOf,
	type PrintScaling,
	type PrintScope,
	type PrintSheetSettings
} from "@/features/spreadsheet/print/print.logic"
import { marginPresetOf, type MarginPreset } from "@/features/spreadsheet/print/pageLayout.logic"
import { canvasMeasure, printPages, renderPages, svgElement } from "@/features/spreadsheet/print/printRoot"
import type { PreviewKey } from "@/lib/i18n"
import { PrintDialogFrame } from "@/lib/print/printDialogFrame"
import { log } from "@/lib/log"

const SCOPES: readonly { readonly value: PrintScope; readonly key: PreviewKey }[] = [
	{ value: "sheet", key: "previewSheetPrintActiveSheet" },
	{ value: "workbook", key: "previewSheetPrintWorkbook" },
	{ value: "selection", key: "previewSheetPrintSelection" }
]

const SCALINGS: readonly { readonly value: PrintScaling; readonly key: PreviewKey }[] = [
	{ value: "none", key: "previewSheetPrintNoScaling" },
	{ value: "fitSheet", key: "previewSheetPrintFitSheet" },
	{ value: "fitColumns", key: "previewSheetPrintFitColumns" },
	{ value: "fitRows", key: "previewSheetPrintFitRows" },
	{ value: "custom", key: "previewSheetPrintCustomScale" }
]

interface WorkbookSettings {
	readonly sheets: readonly PrintSheetSettings[]
	// Visible sheets that do not print (chart sheets), by name.
	readonly skipped: readonly string[]
}

function PagePreview({ svg, label }: { svg: string | null; label: string }) {
	const ref = useRef<HTMLDivElement>(null)

	useEffect(() => {
		const element = ref.current

		if (element === null) {
			return
		}

		const page = svg === null ? null : svgElement(svg)

		if (page !== null) {
			page.setAttribute("width", "100%")
			page.removeAttribute("height")
		}

		element.replaceChildren(...(page === null ? [] : [page]))
	}, [svg])

	return (
		<div
			ref={ref}
			role="img"
			aria-label={label}
			className="w-full bg-white shadow-sm ring-1 ring-border [&>svg]:block [&>svg]:h-auto"
		/>
	)
}

export interface SheetPrintDialogProps {
	// The active sheet's settings as the dialog opened (it is mounted anew for each opening).
	active: PrintSheetSettings
	grid: SheetGridState
	model: SheetGridModel
	kind: SheetFileKind
	// The file's name, as &F prints it.
	name: string
	// The choices are written into the file (a workbook being edited).
	canSave: boolean
	run: (command: SheetCommand) => void
	// Saves the pages as a PDF instead of printing them (undefined: not offered); `pages`: those chosen (1-based through
	// the print), undefined for all.
	onSavePdf?: ((requests: readonly PrintSheetRequest[], pages: readonly PageRange[] | undefined) => void) | undefined
	onClose: () => void
}

// How many of a job's failed objects are logged: each failure is logged once, whichever previews and prints draw it.
const loggedFailures = new WeakMap<PrintJob, number>()

// The objects (charts, pictures, shapes) a job left off its pages because they failed to draw, logged once each.
function logFailedObjects(job: PrintJob): void {
	if (job.failed.size <= (loggedFailures.get(job) ?? 0)) {
		return
	}

	loggedFailures.set(job, job.failed.size)
	log.warn("preview", "spreadsheet print objects failed", { objects: job.failed.size, keys: [...job.failed] })
}

// The print dialog: what prints (the active sheet, the workbook or the selection), paper, orientation, margins,
// scaling, gridlines, headings and centring, with the pages as they will print. The choices are saved into the active sheet's page setup
// when the file is edited here, then the browser prints the pages.
export function SheetPrintDialog({ active, grid, model, kind, name, canSave, run, onSavePdf, onClose }: SheetPrintDialogProps) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	// The header and footer date and time in the regional format, as the cells print theirs.
	const language = useRegionalLanguage()
	const [form, setForm] = useState<PrintForm>(() => formOf(active.setup))
	const [workbook, setWorkbook] = useState<WorkbookSettings | null>(null)
	// The pages laid out, with the choices they were laid out for.
	const [laidOut, setLaidOut] = useState<{ readonly job: PrintJob; readonly inputs: readonly unknown[] } | null>(null)
	const [index, setIndex] = useState(0)
	// The page on show as drawn, or null where it holds too many cells to draw.
	const [preview, setPreview] = useState<{
		readonly printed: PrintJob
		readonly index: number
		readonly svg: string | null
	} | null>(null)
	const [progress, setProgress] = useState<{ done: number; pages: number } | null>(null)
	// Which pages print: kept apart from the form, whose changes lay the pages out again.
	const [pageChoice, setPageChoice] = useState<{ readonly scope: "all" | "range"; readonly range: string }>({ scope: "all", range: "" })
	const [measure] = useState(() => (typeof document === "undefined" ? () => 0 : canvasMeasure()))
	const text = isTextSheetKind(kind)
	// Every sheet's settings, asked once when the workbook is first chosen.
	function loadWorkbook(): void {
		void Promise.all(
			grid.sheets.map(entry => (entry.id === active.sheet.id ? Promise.resolve(active) : sheetSettings(model, kind, entry)))
		).then(
			all => {
				const sheets: PrintSheetSettings[] = []
				const skipped: string[] = []

				all.forEach((settings, k) => {
					const entry = grid.sheets[k]

					if (settings !== null) {
						sheets.push(settings)
					} else if (entry?.state === "visible") {
						skipped.push(entry.name)
					}
				})

				setWorkbook({ sheets, skipped })
			},
			(error: unknown) => {
				log.warn("preview", "spreadsheet print settings failed", error)
				toast.error(t("previewSheetPrintFailed"))
			}
		)
	}

	const waiting = form.scope === "workbook" && workbook === null
	const selection = grid.selection.ranges
	// The choices a layout is made from (as the layout effect lists them).
	const inputs = [form, active, workbook, selection, model, measure, t] as const
	const printed = laidOut?.job ?? null
	// The pages shown stand until the next layout replaces them, but their job is disposed once the choices change: they
	// neither print nor save until the pages for the choices now made are laid out.
	const pending = waiting || laidOut === null || inputs.some((input, k) => laidOut.inputs[k] !== input)

	// The pages, laid out again when the choices change.
	useEffect(() => {
		const requests = waiting ? null : printRequests(form, active, workbook?.sheets ?? [active], selection)

		if (requests === null) {
			return undefined
		}

		let live = true
		let current: PrintJob | null = null
		// What `inputs` holds as this layout starts.
		const laidFor = [form, active, workbook, selection, model, measure, t] as const

		// Laid out only as far as a browser prints.
		void layOutPrint(model, requests, measure, MAX_BROWSER_PAGES).then(
			job => {
				if (live) {
					current = job
					setLaidOut({ job, inputs: laidFor })
					setIndex(0)
				} else {
					job.dispose()
				}
			},
			(error: unknown) => {
				log.warn("preview", "spreadsheet print layout failed", error)

				if (live) {
					toast.error(t("previewSheetPrintFailed"))
				}
			}
		)

		// A print's pictures are lent for as long as its job stands.
		return () => {
			live = false
			current?.dispose()
		}
	}, [waiting, form, active, workbook, selection, model, measure, t])

	const pages = printed === null ? 0 : pageCount(printed)

	const shown = Math.min(index, Math.max(0, pages - 1))
	// The page on show, once drawn for the pages laid out now.
	const current = preview?.printed === printed && preview.index === shown ? preview : null
	const svg = current?.svg ?? null
	const tooLarge = current?.svg === null

	useEffect(() => {
		if (printed === null || pages === 0) {
			return undefined
		}

		let live = true
		// A large page is drawn in slices: a page left for another stops at the next one.
		const signal = { aborted: false }

		void renderPrintPage({ job: printed, values: headerValues(name, language), id: `${id}-preview`, signal }, shown).then(
			markup => {
				logFailedObjects(printed)

				if (live && markup !== null) {
					setPreview({ printed, index: shown, svg: markup })
				}
			},
			(error: unknown) => {
				if (error instanceof PrintPageTooLarge) {
					if (live) {
						setPreview({ printed, index: shown, svg: null })
					}

					return
				}

				if (signal.aborted) {
					return
				}

				log.warn("preview", "spreadsheet print preview failed", error)
			}
		)

		return () => {
			live = false
			signal.aborted = true
		}
	}, [printed, pages, shown, name, language, id])

	const percentInvalid = form.scaling === "custom" && percentOf(form.percent) === null
	// Typed pages are read against the pages laid out; past the pages a browser prints, against those a PDF takes.
	const pageLimit = printed?.more === true ? MAX_PRINT_PAGES : pages
	const parsedRange = pageChoice.scope === "range" ? parsePageRanges(pageChoice.range, pageLimit) : null
	// The pages chosen: undefined for all, null while the typed ones cannot be read.
	const chosen: readonly PageRange[] | undefined | null = parsedRange === null ? undefined : parsedRange.ok ? parsedRange.ranges : null
	const rangeInvalid = pageChoice.scope === "range" && pageChoice.range.trim() !== "" && chosen === null
	const busy = progress !== null
	const change = (patch: Partial<PrintForm>): void => {
		if (patch.scope === "workbook" && workbook === null) {
			loadWorkbook()
		}

		setForm({ ...form, ...patch })
	}

	function print(): void {
		if (printed === null || pending || chosen === null) {
			return
		}

		const laid = Math.min(pages, MAX_BROWSER_PAGES)
		const indices = chosen === undefined ? Array.from({ length: laid }, (_, k) => k) : pageRangeIndices(chosen, laid)

		if (indices.length === 0) {
			toast.error(t("previewSheetPrintNothing"))

			return
		}

		const patch = canSave && !text ? patchOf(active.setup, form) : null

		if (patch !== null) {
			run({ type: "print.setup", sheet: active.sheet.id, patch })
		}

		const total = indices.length
		setProgress({ done: 0, pages: total })
		renderPages({ job: printed, values: headerValues(name, language), id: `${id}-print` }, indices, done => {
			setProgress({ done, pages: total })
		}).then(
			async out => {
				logFailedObjects(printed)
				// Closed once printed: the pages' pictures are the job's until then (the dialog is not printed).
				await printPages(out)
				onClose()
			},
			(error: unknown) => {
				if (error instanceof PrintPageTooLarge) {
					toast.error(t("previewSheetPrintPageTooLarge", { page: error.page }))
				} else {
					log.warn("preview", "spreadsheet print failed", error)
					toast.error(t("previewSheetPrintFailed"))
				}

				setProgress(null)
			}
		)
	}

	// The same pages as a PDF, made in the worker; the dialog closes, the toast counts.
	function savePdf(): void {
		if (pending || chosen === null) {
			return
		}

		const requests = printRequests(form, active, workbook?.sheets ?? [active], selection)

		if (requests === null || onSavePdf === undefined) {
			return
		}

		onSavePdf(requests, chosen)
		onClose()
	}

	const paperItems = [
		...(form.paperSize === 0 ? [{ value: "0", label: t("previewSheetPrintPaperCustom") }] : []),
		...(form.paperSize !== 0 && !COMMON_PAPERS.includes(form.paperSize)
			? [{ value: String(form.paperSize), label: t("previewSheetPrintPaperOther", { size: form.paperSize }) }]
			: []),
		...COMMON_PAPERS.map(size => ({ value: String(size), label: t(PAPER_KEYS.get(size) ?? "previewSheetPrintPaperLetter") }))
	]
	const scalingItems =
		scalingOf(active.setup) === "fitPages"
			? [
					...SCALINGS.map(item => ({ value: item.value, label: t(item.key) })),
					{
						value: "fitPages",
						label: t("previewSheetPrintFitPages", {
							wide: active.setup.fitToWidth === 0 ? t("previewSheetPrintFitAny") : active.setup.fitToWidth,
							tall: active.setup.fitToHeight === 0 ? t("previewSheetPrintFitAny") : active.setup.fitToHeight
						})
					}
				]
			: SCALINGS.map(item => ({ value: item.value, label: t(item.key) }))
	// The sheet's own margins are offered as they are when they are no preset.
	const marginItems: readonly { readonly value: MarginPreset | "custom"; readonly label: string }[] = [
		...(marginPresetOf(active.setup.margins) === "custom"
			? [{ value: "custom" as const, label: t("previewSheetPrintMarginsSheet") }]
			: []),
		{ value: "normal", label: t("previewSheetPageLayoutMarginsNormal") },
		{ value: "wide", label: t("previewSheetPageLayoutMarginsWide") },
		{ value: "narrow", label: t("previewSheetPageLayoutMarginsNarrow") }
	]
	const cut = pages > MAX_BROWSER_PAGES || printed?.more === true

	return (
		<PrintDialogFrame
			title={t("previewSheetPrint")}
			description={t("previewSheetPrintDescription")}
			className="sm:max-w-3xl"
			busy={busy}
			canPrint={pages > 0 && !percentInvalid && !pending && chosen !== null}
			printLabel={
				progress !== null
					? t("previewSheetPrintProgress", { done: progress.done, pages: progress.pages })
					: t("previewSheetPrintButton")
			}
			onPrint={() => {
				print()
			}}
			onClose={onClose}
			actions={
				onSavePdf !== undefined ? (
					<Button
						type="button"
						variant="outline"
						disabled={busy || pages === 0 || percentInvalid || pending || chosen === null}
						onClick={() => {
							savePdf()
						}}
					>
						{t("previewSheetPrintSaveAsPdf")}
					</Button>
				) : null
			}
			aside={
				<div className="flex w-full flex-col items-center gap-2 sm:w-64">
					{printed === null ? (
						<p
							role="status"
							className="text-sm text-muted-foreground"
						>
							{t("previewSheetPrintPreparing")}
						</p>
					) : pages === 0 ? (
						<p
							role="status"
							className="text-sm text-muted-foreground"
						>
							{t("previewSheetPrintNothing")}
						</p>
					) : (
						<>
							{tooLarge ? (
								<p
									role="status"
									className="text-sm text-muted-foreground"
								>
									{t("previewSheetPrintPageTooLarge", { page: shown + 1 })}
								</p>
							) : (
								<PagePreview
									svg={svg}
									label={t("previewSheetPrintPreview")}
								/>
							)}
							<div className="flex items-center gap-1">
								<TooltipIconButton
									size="icon-xs"
									label={t("previewSheetPrintPreviousPage")}
									disabled={shown === 0}
									onClick={() => {
										setIndex(shown - 1)
									}}
								>
									<ChevronLeftIcon />
								</TooltipIconButton>
								<span
									className="text-xs text-muted-foreground tabular-nums"
									aria-live="polite"
								>
									{t("previewSheetPrintPageOf", { page: shown + 1, pages: cut ? `${String(pages)}+` : pages })}
								</span>
								<TooltipIconButton
									size="icon-xs"
									label={t("previewSheetPrintNextPage")}
									disabled={shown >= pages - 1}
									onClick={() => {
										setIndex(shown + 1)
									}}
								>
									<ChevronRightIcon />
								</TooltipIconButton>
							</div>
						</>
					)}
					{cut ? (
						<p className="text-xs text-destructive">
							{t("previewSheetPrintTooMany", { pages: Math.min(pages, MAX_BROWSER_PAGES) })}
						</p>
					) : null}
					{workbook !== null && workbook.skipped.length > 0 && form.scope === "workbook" ? (
						<p className="text-xs text-muted-foreground">
							{t("previewSheetPrintSkipped", { names: workbook.skipped.join(", ") })}
						</p>
					) : null}
				</div>
			}
		>
			<Field>
				<FieldLabel htmlFor={`${id}-what`}>{t("previewSheetPrintWhat")}</FieldLabel>
				<Select
					items={SCOPES.filter(item => !text || item.value !== "workbook").map(item => ({
						value: item.value,
						label: t(item.key)
					}))}
					value={form.scope}
					disabled={busy}
					onValueChange={(next: string | null) => {
						const found = SCOPES.find(item => item.value === next)

						if (found !== undefined) {
							change({ scope: found.value })
						}
					}}
				>
					<SelectTrigger id={`${id}-what`}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent data-preview-surface>
						<SelectGroup>
							{SCOPES.filter(item => !text || item.value !== "workbook").map(item => (
								<SelectItem
									key={item.value}
									value={item.value}
								>
									{t(item.key)}
								</SelectItem>
							))}
						</SelectGroup>
					</SelectContent>
				</Select>
			</Field>
			<Field>
				<FieldLabel id={`${id}-pages-label`}>{t("previewPdfPrintPages")}</FieldLabel>
				<RadioGroup
					aria-labelledby={`${id}-pages-label`}
					name={`${id}-pages`}
					value={pageChoice.scope}
					disabled={busy}
					className="flex flex-col gap-2"
					onValueChange={(next: unknown) => {
						if (next === "all" || next === "range") {
							setPageChoice({ ...pageChoice, scope: next })
						}
					}}
				>
					<div className="flex items-center gap-2">
						<RadioGroupItem
							id={`${id}-pages-all`}
							value="all"
						/>
						<Label htmlFor={`${id}-pages-all`}>{t("previewPdfPrintAll")}</Label>
					</div>
					<div className="flex items-center gap-2">
						<RadioGroupItem
							id={`${id}-pages-range`}
							value="range"
						/>
						<Label htmlFor={`${id}-pages-range`}>{t("previewPdfPrintRange")}</Label>
						<Input
							aria-label={t("previewPdfPrintRangeLabel")}
							aria-invalid={rangeInvalid}
							placeholder={t("previewPdfPageRangePlaceholder")}
							autoComplete="off"
							spellCheck={false}
							className="h-8 min-w-0 flex-1 leading-5"
							value={pageChoice.range}
							disabled={busy}
							onChange={event => {
								setPageChoice({ scope: "range", range: event.target.value })
							}}
						/>
					</div>
				</RadioGroup>
				{rangeInvalid ? <FieldError>{t("previewPdfPageRangeInvalid", { last: pageLimit })}</FieldError> : null}
			</Field>
			{text ? null : (
				<Field orientation="horizontal">
					<Switch
						id={`${id}-ignore`}
						checked={form.ignorePrintArea}
						disabled={busy || form.scope === "selection"}
						onCheckedChange={ignorePrintArea => {
							change({ ignorePrintArea })
						}}
					/>
					<FieldLabel htmlFor={`${id}-ignore`}>{t("previewSheetPrintIgnoreArea")}</FieldLabel>
				</Field>
			)}
			<Field>
				<FieldLabel htmlFor={`${id}-paper`}>{t("previewSheetPrintPaper")}</FieldLabel>
				<Select
					items={paperItems}
					value={String(form.paperSize)}
					disabled={busy}
					onValueChange={(next: string | null) => {
						if (next !== null) {
							change({ paperSize: Number(next) })
						}
					}}
				>
					<SelectTrigger id={`${id}-paper`}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent data-preview-surface>
						<SelectGroup>
							{paperItems.map(item => (
								<SelectItem
									key={item.value}
									value={item.value}
								>
									{item.label}
								</SelectItem>
							))}
						</SelectGroup>
					</SelectContent>
				</Select>
			</Field>
			<Field>
				<FieldLabel id={`${id}-orientation-label`}>{t("previewSheetPrintOrientation")}</FieldLabel>
				<RadioGroup
					aria-labelledby={`${id}-orientation-label`}
					name={`${id}-orientation`}
					value={form.orientation}
					disabled={busy}
					className="flex flex-wrap gap-x-5 gap-y-2"
					onValueChange={(next: unknown) => {
						if (next === "portrait" || next === "landscape") {
							change({ orientation: next })
						}
					}}
				>
					{(["portrait", "landscape"] as const).map(value => (
						<div
							key={value}
							className="flex items-center gap-2"
						>
							<RadioGroupItem
								id={`${id}-${value}`}
								value={value}
							/>
							<Label htmlFor={`${id}-${value}`}>
								{t(value === "portrait" ? "previewSheetPrintPortrait" : "previewSheetPrintLandscape")}
							</Label>
						</div>
					))}
				</RadioGroup>
			</Field>
			<Field>
				<FieldLabel htmlFor={`${id}-margins`}>{t("previewSheetPageLayoutMargins")}</FieldLabel>
				<Select
					items={marginItems}
					value={form.margins}
					disabled={busy}
					onValueChange={(next: string | null) => {
						const found = marginItems.find(item => item.value === next)

						if (found !== undefined) {
							change({ margins: found.value })
						}
					}}
				>
					<SelectTrigger id={`${id}-margins`}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent data-preview-surface>
						<SelectGroup>
							{marginItems.map(item => (
								<SelectItem
									key={item.value}
									value={item.value}
								>
									{item.label}
								</SelectItem>
							))}
						</SelectGroup>
					</SelectContent>
				</Select>
			</Field>
			<Field>
				<FieldLabel htmlFor={`${id}-scaling`}>{t("previewSheetPrintScaling")}</FieldLabel>
				<Select
					items={scalingItems}
					value={form.scaling}
					disabled={busy}
					onValueChange={(next: string | null) => {
						const found = scalingItems.find(item => item.value === next)

						if (found !== undefined) {
							change({ scaling: found.value as PrintScaling })
						}
					}}
				>
					<SelectTrigger id={`${id}-scaling`}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent data-preview-surface>
						<SelectGroup>
							{scalingItems.map(item => (
								<SelectItem
									key={item.value}
									value={item.value}
								>
									{item.label}
								</SelectItem>
							))}
						</SelectGroup>
					</SelectContent>
				</Select>
			</Field>
			{form.scaling === "custom" ? (
				<Field data-invalid={percentInvalid}>
					<FieldLabel htmlFor={`${id}-percent`}>{t("previewSheetPrintScalePercent")}</FieldLabel>
					<Input
						id={`${id}-percent`}
						inputMode="numeric"
						autoComplete="off"
						value={form.percent}
						disabled={busy}
						aria-invalid={percentInvalid}
						onChange={event => {
							change({ percent: event.target.value })
						}}
					/>
					{percentInvalid ? <FieldError>{t("previewSheetPrintScaleInvalid")}</FieldError> : null}
				</Field>
			) : null}
			<Field orientation="horizontal">
				<Switch
					id={`${id}-gridlines`}
					checked={form.gridLines}
					disabled={busy}
					onCheckedChange={gridLines => {
						change({ gridLines })
					}}
				/>
				<FieldLabel htmlFor={`${id}-gridlines`}>{t("previewSheetPrintGridlines")}</FieldLabel>
			</Field>
			<Field orientation="horizontal">
				<Switch
					id={`${id}-headings`}
					checked={form.headings}
					disabled={busy}
					onCheckedChange={headings => {
						change({ headings })
					}}
				/>
				<FieldLabel htmlFor={`${id}-headings`}>{t("previewSheetPrintHeadings")}</FieldLabel>
			</Field>
			<Field orientation="horizontal">
				<Switch
					id={`${id}-horizontal`}
					checked={form.horizontalCentered}
					disabled={busy}
					onCheckedChange={horizontalCentered => {
						change({ horizontalCentered })
					}}
				/>
				<FieldLabel htmlFor={`${id}-horizontal`}>{t("previewSheetPageSetupCenterHorizontally")}</FieldLabel>
			</Field>
			<Field orientation="horizontal">
				<Switch
					id={`${id}-vertical`}
					checked={form.verticalCentered}
					disabled={busy}
					onCheckedChange={verticalCentered => {
						change({ verticalCentered })
					}}
				/>
				<FieldLabel htmlFor={`${id}-vertical`}>{t("previewSheetPageSetupCenterVertically")}</FieldLabel>
			</Field>
			{canSave && !text ? null : <p className="text-xs text-muted-foreground">{t("previewSheetPrintNotSaved")}</p>}
		</PrintDialogFrame>
	)
}
