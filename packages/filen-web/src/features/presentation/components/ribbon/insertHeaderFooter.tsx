import { useEffect, useState, type ReactNode, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import { CalendarClockIcon, HashIcon, PanelBottomIcon } from "lucide-react"
import {
	DATE_FIELD_TYPES,
	dateFieldFormat,
	dateFieldPreview,
	headerFooterOp,
	insertField,
	shownFooters,
	type HeaderFooterSettings,
	type SlideRef,
	type SlideRender,
	type TextBody
} from "@filen/office/core/presentation"
import type { PresentationSessionApi } from "@filen/office/dom/presentation"
import { useTextEditing, type TextEditing } from "@filen/office/react/presentation"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Switch } from "@/components/ui/switch"
import { RibbonButton, RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import { DocxChoiceField } from "@/features/preview/components/docxFields"
import { useRibbonDialog } from "@/features/presentation/components/ribbon/ribbonDialogs"
import type { PresentationGroups, PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { usePresentationEditor } from "@/features/presentation/hooks/usePresentationSession"

// Insert ▸ Header & Footer, Date & Time and Slide Number (PowerPoint's Text group). With a text body open, Date & Time
// and Slide Number put a field at the caret; otherwise each opens the Header and Footer dialog, which shows the date
// (updated as a field in one of the thirteen formats, or fixed text), the slide number and a footer on the selected
// slides (Apply) or all of them (Apply to All), optionally none on title slides. pptx only: an ODP page's footers are
// its master's frames, shown by flags of its own.

const BUTTON = 30

// A field's {GUID} (a:fld@id, ECMA-376 Part 1 §21.1.2.2.4).
function fieldId(): string {
	return `{${crypto.randomUUID().toUpperCase()}}`
}

const DATE_KINDS = ["field", "fixed"] as const

interface Draft {
	readonly date: boolean
	readonly dateKind: (typeof DATE_KINDS)[number]
	readonly format: string
	// The date field's language (a:rPr@lang): the slide's field's, else the page's; the formats read in it.
	readonly lang: string
	readonly fixed: string
	readonly slideNumber: boolean
	readonly footer: boolean
	readonly footerText: string
	readonly notOnTitle: boolean
	// The footer text was typed: what the slide shows, read later, no longer replaces it.
	readonly typed: boolean
}

function bodyText(body: TextBody): string {
	return body.paragraphs.map(paragraph => paragraph.runs.map(run => (run.kind === "br" ? "\n" : run.text)).join("")).join("\n")
}

// The slide's own footer placeholder of `type`, as its render's boxes name it.
function placeholderId(render: SlideRender | undefined, type: "dt" | "ftr"): number | undefined {
	return render?.layers.find(layer => layer.box?.placeholder?.type === type)?.box?.id
}

export function HeaderFooterDialog({ session, onOpenChange }: { session: PresentationSessionApi; onOpenChange: (open: boolean) => void }) {
	const { t } = useTranslation(["preview", "common"])
	const editor = usePresentationEditor()?.editor
	// The slide the dialog opened on, as it starts from it.
	const [{ current, render }] = useState(() => {
		const ref = editor?.currentRef

		return { current: ref, render: ref === undefined ? undefined : editor?.document.renders.get(ref) }
	})
	const [now] = useState(() => new Date())
	const [draft, setDraft] = useState<Draft>(() => {
		const shown = shownFooters(render)

		return {
			date: shown.has("dt"),
			dateKind: "field",
			format: DATE_FIELD_TYPES[0] ?? "datetime1",
			lang: navigator.language,
			fixed: dateFieldPreview("datetime1", now, navigator.language),
			slideNumber: shown.has("sldNum"),
			footer: shown.has("ftr"),
			footerText: "",
			notOnTitle: false,
			typed: false
		}
	})
	const [pending, setPending] = useState(false)
	const set = (patch: Partial<Draft>): void => {
		setDraft(previous => ({ ...previous, ...patch }))
	}
	const editable = editor?.editable === true

	// The slide in view's footer text and date, as the dialog starts from them (PowerPoint's).
	useEffect(() => {
		if (current === undefined) return

		let live = true
		const footer = placeholderId(render, "ftr")
		const date = placeholderId(render, "dt")

		if (footer !== undefined)
			void session.textSeed({ slide: current, id: footer }).then(
				seed => {
					if (live) setDraft(previous => (previous.typed ? previous : { ...previous, footerText: bodyText(seed.body) }))
				},
				() => undefined
			)

		if (date !== undefined)
			void session.textSeed({ slide: current, id: date }).then(
				seed => {
					if (!live) return

					const runs = seed.body.paragraphs.flatMap(paragraph => paragraph.runs)
					const field = runs.find(run => run.kind === "fld" && dateFieldFormat(run.type) !== undefined)
					const format = field?.kind === "fld" ? dateFieldFormat(field.type) : undefined

					if (field?.kind === "fld" && format !== undefined) {
						const lang = field.rPr.lang

						// The fixed date's default follows the field's language, unless it was already changed.
						setDraft(previous => ({
							...previous,
							dateKind: "field",
							format,
							...(lang === undefined
								? {}
								: {
										lang,
										fixed:
											previous.fixed === dateFieldPreview("datetime1", now, previous.lang)
												? dateFieldPreview("datetime1", now, lang)
												: previous.fixed
									})
						}))
					} else if (runs.length > 0) set({ dateKind: "fixed", fixed: bodyText(seed.body) })
				},
				() => undefined
			)

		return () => {
			live = false
		}
	}, [session, current, render, now])

	const settings = (): HeaderFooterSettings => ({
		...(draft.date
			? {
					dateTime:
						draft.dateKind === "field"
							? { kind: "field", type: draft.format, id: fieldId(), lang: draft.lang }
							: { kind: "fixed", text: draft.fixed }
				}
			: {}),
		...(draft.slideNumber ? { slideNumber: { id: fieldId() } } : {}),
		...(draft.footer ? { footer: draft.footerText } : {}),
		notOnTitle: draft.notOnTitle
	})
	const apply = (slides: readonly SlideRef[]): void => {
		const op = headerFooterOp(slides, settings())

		if (editor === undefined || op === undefined) return

		setPending(true)
		void editor.command(op).then(result => {
			setPending(false)

			if (result.ok) onOpenChange(false)
		})
	}
	const formats = DATE_FIELD_TYPES.map(type => ({ value: type, label: dateFieldPreview(type, now, draft.lang) }))

	return (
		<Dialog
			open
			onOpenChange={next => {
				if (!pending) onOpenChange(next)
			}}
		>
			<DialogContent
				closeButtonDisabled={pending}
				className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg"
			>
				<form
					className="flex flex-col gap-6"
					onSubmit={(event: SubmitEvent) => {
						event.preventDefault()
						apply(editor?.selection ?? [])
					}}
				>
					<DialogHeader>
						<DialogTitle>{t("previewPptxHeaderFooterTitle")}</DialogTitle>
						<DialogDescription>{t("previewPptxHeaderFooterBody")}</DialogDescription>
					</DialogHeader>
					<FieldGroup>
						<label className="flex items-center justify-between gap-3 text-sm">
							{t("previewPptxHeaderFooterDate")}
							<Switch
								checked={draft.date}
								onCheckedChange={date => {
									set({ date })
								}}
							/>
						</label>
						{draft.date ? (
							<div className="flex flex-col gap-3 ps-4">
								<RadioGroup
									aria-label={t("previewPptxHeaderFooterDate")}
									value={draft.dateKind}
									onValueChange={value => {
										const dateKind = DATE_KINDS.find(kind => kind === value)

										if (dateKind !== undefined) set({ dateKind })
									}}
								>
									<label className="flex items-center gap-2 text-sm">
										<RadioGroupItem value="field" />
										{t("previewPptxHeaderFooterDateAuto")}
									</label>
									<label className="flex items-center gap-2 text-sm">
										<RadioGroupItem value="fixed" />
										{t("previewPptxHeaderFooterDateFixed")}
									</label>
								</RadioGroup>
								{draft.dateKind === "field" ? (
									<DocxChoiceField
										label={t("previewPptxHeaderFooterDateFormat")}
										value={draft.format}
										items={formats}
										onChange={format => {
											set({ format })
										}}
									/>
								) : (
									<Field>
										<FieldLabel htmlFor="pptx-hf-fixed">{t("previewPptxHeaderFooterDateFixedText")}</FieldLabel>
										<Input
											id="pptx-hf-fixed"
											value={draft.fixed}
											onChange={event => {
												set({ fixed: event.target.value })
											}}
										/>
									</Field>
								)}
							</div>
						) : null}
						<label className="flex items-center justify-between gap-3 text-sm">
							{t("previewPptxHeaderFooterSlideNumber")}
							<Switch
								checked={draft.slideNumber}
								onCheckedChange={slideNumber => {
									set({ slideNumber })
								}}
							/>
						</label>
						<label className="flex items-center justify-between gap-3 text-sm">
							{t("previewPptxHeaderFooterFooter")}
							<Switch
								checked={draft.footer}
								onCheckedChange={footer => {
									set({ footer })
								}}
							/>
						</label>
						{draft.footer ? (
							<Field className="ps-4">
								<FieldLabel htmlFor="pptx-hf-footer">{t("previewPptxHeaderFooterFooterText")}</FieldLabel>
								<Input
									id="pptx-hf-footer"
									value={draft.footerText}
									onChange={event => {
										set({ footerText: event.target.value, typed: true })
									}}
								/>
							</Field>
						) : null}
						<label className="flex items-center justify-between gap-3 text-sm">
							{t("previewPptxHeaderFooterNotOnTitle")}
							<Switch
								checked={draft.notOnTitle}
								onCheckedChange={notOnTitle => {
									set({ notOnTitle })
								}}
							/>
						</label>
					</FieldGroup>
					{/* Phones stack the actions as the other dialogs do: the primary one first, Cancel last. */}
					<DialogFooter className="flex-col sm:flex-row">
						<Button
							type="submit"
							disabled={pending || !editable || editor.selection.length === 0}
							className="sm:order-3"
						>
							{t("previewPptxHeaderFooterApply")}
						</Button>
						<Button
							type="button"
							variant="outline"
							disabled={pending || !editable}
							className="sm:order-2 sm:me-auto"
							onClick={() => {
								apply(editor?.document.slides.map(slide => slide.ref) ?? [])
							}}
						>
							{t("previewPptxHeaderFooterApplyAll")}
						</Button>
						<Button
							type="button"
							variant="outline"
							disabled={pending}
							className="sm:order-1"
							onClick={() => {
								onOpenChange(false)
							}}
						>
							{t("common:cancel")}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	)
}

// Whether the dialog applies: a pptx deck with slides, outside the Slide Master view.
function dialogApplies(editor: PresentationRibbonEditor, masterView: boolean): boolean {
	return !masterView && editor.info.format === "pptx" && editor.info.slides.length > 0
}

function useHeaderFooterDialog(editor: PresentationRibbonEditor): { open: () => void; view: ReactNode } {
	const dialog = useRibbonDialog(editor)

	return {
		open: () => {
			dialog.open((live, close) => (
				<HeaderFooterDialog
					session={live.session}
					onOpenChange={next => {
						if (!next) close()
					}}
				/>
			))
		},
		view: dialog.view
	}
}

function HeaderFooterButton({ editor, masterView }: { editor: PresentationRibbonEditor; masterView: boolean }) {
	const { t } = useTranslation("preview")
	const dialog = useHeaderFooterDialog(editor)

	return (
		<>
			<RibbonButton
				label={t("previewPptxInsertHeaderFooter")}
				icon={<PanelBottomIcon />}
				disabled={!dialogApplies(editor, masterView)}
				onClick={dialog.open}
			/>
			{dialog.view}
		</>
	)
}

function SlideNumberButton({ editor, text, masterView }: { editor: PresentationRibbonEditor; text: TextEditing; masterView: boolean }) {
	const { t } = useTranslation("preview")
	const controller = useTextEditing(text)
	const dialog = useHeaderFooterDialog(editor)

	return (
		<>
			<RibbonButton
				label={t("previewPptxInsertSlideNumber")}
				icon={<HashIcon />}
				disabled={controller === undefined && !dialogApplies(editor, masterView)}
				onClick={() => {
					if (controller === undefined) dialog.open()
					else controller.run(insertField("slidenum", fieldId(), "‹#›"))
				}}
			/>
			{dialog.view}
		</>
	)
}

// With a body open, the Date and Time list (each format as it shows now, in the page's language) puts that field at the
// caret, in that language.
function DateTimeControl({ editor, text, masterView }: { editor: PresentationRibbonEditor; text: TextEditing; masterView: boolean }) {
	const { t } = useTranslation("preview")
	const controller = useTextEditing(text)
	const dialog = useHeaderFooterDialog(editor)
	const focus = useCommandMenuFocus()

	if (controller === undefined)
		return (
			<>
				<RibbonButton
					label={t("previewPptxInsertDateTime")}
					icon={<CalendarClockIcon />}
					disabled={!dialogApplies(editor, masterView)}
					onClick={dialog.open}
				/>
				{dialog.view}
			</>
		)

	const now = new Date()
	const lang = navigator.language

	return (
		<DropdownMenu onOpenChange={focus.opened}>
			<RibbonMenuTrigger
				label={t("previewPptxInsertDateTime")}
				icon={<CalendarClockIcon />}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
				className="max-h-80"
			>
				<DropdownMenuGroup>
					{DATE_FIELD_TYPES.map(type => {
						const shown = dateFieldPreview(type, now, lang)

						return (
							<DropdownMenuItem
								key={type}
								onClick={() => {
									focus.kept()
									controller.run(insertField(type, fieldId(), shown, lang))
								}}
							>
								{shown}
							</DropdownMenuItem>
						)
					})}
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

export const insertHeaderFooterGroups: PresentationGroups = context => {
	const editor = context.editor
	const text = editor?.text

	if (editor === undefined || text === undefined || !context.editable) return []

	const t = context.t
	const masterView = context.masterView === true

	return [
		{
			id: "headerFooter",
			label: t("previewPptxInsertHeaderFooter", { ns: "preview" }),
			icon: PanelBottomIcon,
			width: BUTTON * 3,
			priority: 2,
			content: (
				<>
					<HeaderFooterButton
						editor={editor}
						masterView={masterView}
					/>
					<DateTimeControl
						editor={editor}
						text={text}
						masterView={masterView}
					/>
					<SlideNumberButton
						editor={editor}
						text={text}
						masterView={masterView}
					/>
				</>
			)
		}
	]
}
