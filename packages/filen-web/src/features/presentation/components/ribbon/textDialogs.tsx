import { Suspense, use, useId, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { XIcon } from "lucide-react"
import type { TextBodyProps } from "@filen/office/core/drawingml"
import { setParaProps, type ParaProps } from "@filen/office/core/presentation"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { lengthUnit } from "@/features/preview/components/docxEditor.logic"
import { DocxChoiceField } from "@/features/preview/components/docxFields"
import { specialIndent } from "@/features/preview/components/docxFormatControls.logic"
import type { TextTarget } from "@/features/presentation/components/ribbon/homeText.logic"
import {
	applyTextBoxPatch,
	isEmptyParagraphChange,
	isEmptyTextBoxPatch,
	paragraphForm,
	paragraphPatch,
	setTabStop,
	tabPositionText,
	textBoxForm,
	textBoxPatch,
	withTypedTabStop,
	type AutofitChoice,
	type LineRule,
	type ParagraphForm,
	type SpecialIndent,
	type TabAlign,
	type TextBoxForm,
	type WrapChoice
} from "@/features/presentation/components/ribbon/textDialogs.logic"
import type { PreviewKey } from "@/lib/i18n"

// The Paragraph dialog (PowerPoint's Paragraph and Tabs dialogs: indent before text, first-line or hanging indent,
// space before and after, line spacing, default and set tab stops) and the Text Box dialog (Format Shape ▸ Text Box:
// autofit, wrapping, internal margins) over the Home tab's text target: the open body's selected paragraphs, or the
// selected shapes' whole text. Mounted while open; fields start from what the selection shows.

const SPECIALS: readonly { readonly value: SpecialIndent; readonly label: PreviewKey }[] = [
	{ value: "none", label: "previewDocxIndentNone" },
	{ value: "firstLine", label: "previewDocxIndentFirstLine" },
	{ value: "hanging", label: "previewDocxIndentHanging" }
]

const RULES: readonly { readonly value: LineRule; readonly label: PreviewKey }[] = [
	{ value: "single", label: "previewPptxTextLineSingle" },
	{ value: "onePointFive", label: "previewPptxTextLineOnePointFive" },
	{ value: "double", label: "previewPptxTextLineDouble" },
	{ value: "multiple", label: "previewDocxLineSpacingMultiple" },
	{ value: "exactly", label: "previewDocxLineSpacingExact" }
]

const TAB_ALIGNS: readonly { readonly value: TabAlign; readonly label: PreviewKey }[] = [
	{ value: "l", label: "previewDocxTabLeft" },
	{ value: "ctr", label: "previewDocxTabCenter" },
	{ value: "r", label: "previewDocxTabRight" },
	{ value: "dec", label: "previewDocxTabDecimal" }
]

const AUTOFITS: readonly { readonly value: AutofitChoice; readonly label: PreviewKey }[] = [
	{ value: "none", label: "previewPptxTextAutofitNone" },
	{ value: "normal", label: "previewPptxTextAutofitShrink" },
	{ value: "shape", label: "previewPptxTextAutofitResize" }
]

const WRAPS: readonly { readonly value: WrapChoice; readonly label: PreviewKey }[] = [
	{ value: "on", label: "previewPptxTextWrap" },
	{ value: "off", label: "previewPptxTextNoWrap" }
]

function TextField({
	label,
	value,
	invalid,
	disabled,
	onChange
}: {
	label: string
	value: string
	invalid?: boolean
	disabled?: boolean
	onChange: (value: string) => void
}) {
	const id = useId()

	return (
		<Field data-invalid={invalid === true || undefined}>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
			<Input
				id={id}
				inputMode="decimal"
				autoComplete="off"
				className="leading-5"
				value={value}
				disabled={disabled}
				aria-invalid={invalid === true || undefined}
				onChange={event => {
					onChange(event.target.value)
				}}
			/>
		</Field>
	)
}

// Opens once the paragraphs' shown a:pPr is read (the selected shapes' bodies are read from the worker).
export function ParagraphDialog({ target, onClose }: { target: TextTarget; onClose: () => void }) {
	const [held] = useState(() => target.readParagraphs())

	return (
		<Suspense fallback={null}>
			<ParagraphFields
				target={target}
				held={held}
				onClose={onClose}
			/>
		</Suspense>
	)
}

function ParagraphFields({ target, held, onClose }: { target: TextTarget; held: Promise<readonly ParaProps[]>; onClose: () => void }) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const unit = lengthUnit(navigator.language)
	const paragraphs = use(held)
	const [initial] = useState(() => paragraphForm(paragraphs, unit))
	const [form, setForm] = useState<ParagraphForm>(initial)
	const [tabAt, setTabAt] = useState("")
	const [tabAlign, setTabAlign] = useState<TabAlign>("l")
	const [tabRefused, setTabRefused] = useState(false)
	const typed = withTypedTabStop(form, tabAt, tabAlign, unit)
	// Set on an empty position is refused too, which Apply is not.
	const tabInvalid = typed === null || (tabRefused && tabAt.trim() === "")
	const patch = typed === null ? null : paragraphPatch(initial, typed, unit)
	const change = (next: Partial<ParagraphForm>): void => {
		setForm({ ...form, ...next })
	}
	const alignLabel = (algn: TabAlign): string => t(TAB_ALIGNS.find(item => item.value === algn)?.label ?? "previewDocxTabLeft")

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewDocxParagraphTitle")}
			description={t("previewPptxTextParagraphDescription")}
			submitLabel={t("previewPptxTextDialogApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={patch !== null && !isEmptyParagraphChange(patch)}
			onOpenChange={open => {
				if (!open) onClose()
			}}
			onSubmit={event => {
				event.preventDefault()

				if (patch === null) return

				if (!isEmptyParagraphChange(patch)) target.apply(defaults => setParaProps(patch.props, defaults, patch.tabs))

				onClose()
			}}
		>
			<FieldGroup>
				<TextField
					label={t("previewDocxIndentStart", { unit })}
					value={form.before}
					onChange={before => {
						change({ before })
					}}
				/>
				<div className="grid grid-cols-2 gap-3">
					<DocxChoiceField
						label={t("previewDocxIndentSpecial")}
						value={form.special}
						items={[
							...SPECIALS.map(item => ({ value: item.value as SpecialIndent | "", label: t(item.label) })),
							...(initial.special === "" ? [{ value: "" as const, label: "" }] : [])
						]}
						onChange={special => {
							change(specialIndent(special, form, initial, unit))
						}}
					/>
					<TextField
						label={t("previewDocxIndentBy", { unit })}
						value={form.by}
						disabled={form.special === "none" || form.special === ""}
						onChange={by => {
							change({ by })
						}}
					/>
				</div>
				<div className="grid grid-cols-2 gap-3">
					<TextField
						label={t("previewDocxSpaceBefore")}
						value={form.spaceBefore}
						onChange={spaceBefore => {
							change({ spaceBefore })
						}}
					/>
					<TextField
						label={t("previewDocxSpaceAfter")}
						value={form.spaceAfter}
						onChange={spaceAfter => {
							change({ spaceAfter })
						}}
					/>
				</div>
				<div className="grid grid-cols-2 gap-3">
					<DocxChoiceField
						label={t("previewDocxLineSpacingRule")}
						value={form.rule}
						items={[
							...RULES.map(item => ({ value: item.value as LineRule | "", label: t(item.label) })),
							...(initial.rule === "" ? [{ value: "" as const, label: "" }] : [])
						]}
						onChange={rule => {
							change({ rule, at: rule === form.rule ? form.at : rule === "multiple" ? "1" : rule === "exactly" ? "18" : "" })
						}}
					/>
					<TextField
						label={t("previewDocxLineSpacingAt")}
						value={form.at}
						disabled={form.rule !== "multiple" && form.rule !== "exactly"}
						onChange={at => {
							change({ at })
						}}
					/>
				</div>
				<div
					role="group"
					aria-labelledby={`${id}-tabs`}
					className="flex flex-col gap-3"
				>
					<p
						id={`${id}-tabs`}
						className="text-sm font-medium"
					>
						{t("previewDocxTabList")}
					</p>
					<TextField
						label={t("previewPptxTextDefaultTab", { unit })}
						value={form.defaultTab}
						onChange={defaultTab => {
							change({ defaultTab })
						}}
					/>
					{form.tabsMixed ? <p className="text-sm text-muted-foreground">{t("previewPptxTextTabsMixed")}</p> : null}
					{form.tabs.length === 0 ? (
						form.tabsMixed ? null : (
							<p className="text-sm text-muted-foreground">{t("previewDocxTabNone")}</p>
						)
					) : (
						<ul
							aria-label={t("previewDocxTabList")}
							className="flex flex-col gap-1"
						>
							{form.tabs.map(tab => (
								<li
									key={tab.pos}
									className="flex items-center justify-between gap-2 text-sm"
								>
									{t("previewPptxTextTabStopEntry", {
										position: tabPositionText(tab, unit),
										unit,
										alignment: alignLabel(tab.algn)
									})}
									<Button
										type="button"
										variant="ghost"
										size="icon-sm"
										aria-label={t("previewDocxTabClear")}
										onClick={() => {
											change({ tabs: form.tabs.filter(other => other.pos !== tab.pos) })
										}}
									>
										<XIcon />
									</Button>
								</li>
							))}
						</ul>
					)}
					<div className="grid grid-cols-[1fr_1fr_auto] items-end gap-2">
						<TextField
							label={t("previewDocxTabPosition", { unit })}
							value={tabAt}
							invalid={tabInvalid}
							onChange={value => {
								setTabAt(value)
								setTabRefused(false)
							}}
						/>
						<DocxChoiceField
							label={t("previewDocxTabAlignment")}
							value={tabAlign}
							items={TAB_ALIGNS.map(item => ({ value: item.value, label: t(item.label) }))}
							onChange={setTabAlign}
						/>
						<Button
							type="button"
							variant="outline"
							onClick={() => {
								const tabs = setTabStop(form.tabs, tabAt, tabAlign, unit)

								if (tabs === null) {
									setTabRefused(true)

									return
								}

								change({ tabs })
								setTabAt("")
							}}
						>
							{t("previewDocxTabSet")}
						</Button>
					</div>
					{tabInvalid ? <FieldError>{t("previewPptxTextTabInvalid")}</FieldError> : null}
				</div>
				{typed !== null && patch === null ? <FieldError>{t("previewDocxInvalidNumber")}</FieldError> : null}
			</FieldGroup>
		</FormDialog>
	)
}

// Opens once the boxes' own a:bodyPr is read (the selected shapes' bodies are read from the worker).
export function TextBoxDialog({ target, onClose }: { target: TextTarget; onClose: () => void }) {
	const [held] = useState(() => target.readBodyPr())

	return (
		<Suspense fallback={null}>
			<TextBoxFields
				target={target}
				held={held}
				onClose={onClose}
			/>
		</Suspense>
	)
}

function TextBoxFields({ target, held, onClose }: { target: TextTarget; held: Promise<Partial<TextBodyProps>>; onClose: () => void }) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const unit = lengthUnit(navigator.language)
	const bodyPr = use(held)
	const [initial] = useState(() => textBoxForm(bodyPr, unit))
	const [form, setForm] = useState<TextBoxForm>(initial)
	const patch = textBoxPatch(initial, form, unit)
	const change = (next: Partial<TextBoxForm>): void => {
		setForm({ ...form, ...next })
	}
	const margin = (side: "left" | "top" | "right" | "bottom", label: PreviewKey): ReactNode => (
		<TextField
			label={t(label, { unit })}
			value={form[side]}
			onChange={value => {
				change({ [side]: value })
			}}
		/>
	)

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewPptxTextBoxTitle")}
			description={t("previewPptxTextBoxDescription")}
			submitLabel={t("previewPptxTextDialogApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={patch !== null && !isEmptyTextBoxPatch(patch)}
			onOpenChange={open => {
				if (!open) onClose()
			}}
			onSubmit={event => {
				event.preventDefault()

				if (patch === null) return

				if (!isEmptyTextBoxPatch(patch)) target.setBodyPr(own => applyTextBoxPatch(own, patch))

				onClose()
			}}
		>
			<FieldGroup>
				<Field>
					<FieldLabel id={`${id}-autofit`}>{t("previewPptxTextAutofit")}</FieldLabel>
					<RadioGroup
						aria-labelledby={`${id}-autofit`}
						name={`${id}-autofit`}
						value={form.autofit}
						className="flex flex-col gap-2"
						onValueChange={(next: unknown) => {
							const autofit = AUTOFITS.find(item => item.value === next)?.value

							if (autofit !== undefined) change({ autofit })
						}}
					>
						{AUTOFITS.map(item => (
							<div
								key={item.value}
								className="flex items-center gap-2"
							>
								<RadioGroupItem
									id={`${id}-${item.value}`}
									value={item.value}
								/>
								<Label htmlFor={`${id}-${item.value}`}>{t(item.label)}</Label>
							</div>
						))}
					</RadioGroup>
				</Field>
				<Field>
					<FieldLabel id={`${id}-wrap`}>{t("previewPptxTextWrapping")}</FieldLabel>
					<RadioGroup
						aria-labelledby={`${id}-wrap`}
						name={`${id}-wrap`}
						value={form.wrap}
						className="flex flex-col gap-2"
						onValueChange={(next: unknown) => {
							const wrap = WRAPS.find(item => item.value === next)?.value

							if (wrap !== undefined) change({ wrap })
						}}
					>
						{WRAPS.map(item => (
							<div
								key={item.value}
								className="flex items-center gap-2"
							>
								<RadioGroupItem
									id={`${id}-wrap-${item.value}`}
									value={item.value}
								/>
								<Label htmlFor={`${id}-wrap-${item.value}`}>{t(item.label)}</Label>
							</div>
						))}
					</RadioGroup>
				</Field>
				<div
					role="group"
					aria-labelledby={`${id}-margins`}
					className="flex flex-col gap-3"
				>
					<p
						id={`${id}-margins`}
						className="text-sm font-medium"
					>
						{t("previewPptxTextMargins")}
					</p>
					<div className="grid grid-cols-2 gap-3">
						{margin("left", "previewPptxTextMarginLeft")}
						{margin("right", "previewPptxTextMarginRight")}
						{margin("top", "previewPptxTextMarginTop")}
						{margin("bottom", "previewPptxTextMarginBottom")}
					</div>
				</div>
				{patch === null ? <FieldError>{t("previewDocxInvalidNumber")}</FieldError> : null}
			</FieldGroup>
		</FormDialog>
	)
}
