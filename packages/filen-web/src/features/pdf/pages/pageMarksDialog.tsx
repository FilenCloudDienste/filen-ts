import { useId, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import {
	PDF_MARK_FACES,
	PDF_MARK_SLOTS,
	PDF_MARK_TEXT_MAX,
	PDF_MARK_TOKENS,
	batesNumber,
	type PdfMarkFace,
	type PdfMarkSlot,
	type PdfPageMarksKind
} from "@filen/office/core/pdfedit"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import {
	checkPageMarks,
	defaultPageMarksForm,
	type PageMarksField,
	type PageMarksForm,
	type PageMarksPlan
} from "@/features/pdf/pages/pageMarks.logic"
import type { PreviewKey } from "@/lib/i18n"

export interface PdfPageMarksDialogProps {
	readonly kind: PdfPageMarksKind
	readonly pageCount: number
	readonly online: boolean
	// Resolves whether the marks were added (the dialog then closes).
	readonly onAdd: (plan: PageMarksPlan) => Promise<boolean>
	readonly onClose: () => void
}

const TITLES: Readonly<Record<PdfPageMarksKind, PreviewKey>> = {
	watermark: "previewPdfMarksWatermarkTitle",
	headerFooter: "previewPdfMarksHeaderFooterTitle",
	bates: "previewPdfMarksBatesTitle"
}

const DESCRIPTIONS: Readonly<Record<PdfPageMarksKind, PreviewKey>> = {
	watermark: "previewPdfMarksWatermarkDescription",
	headerFooter: "previewPdfMarksHeaderFooterDescription",
	bates: "previewPdfMarksBatesDescription"
}

const SLOT_LABELS: Readonly<Record<PdfMarkSlot, PreviewKey>> = {
	topLeft: "previewPdfMarksSlotTopLeft",
	topCenter: "previewPdfMarksSlotTopCenter",
	topRight: "previewPdfMarksSlotTopRight",
	bottomLeft: "previewPdfMarksSlotBottomLeft",
	bottomCenter: "previewPdfMarksSlotBottomCenter",
	bottomRight: "previewPdfMarksSlotBottomRight"
}

const FACE_LABELS: Readonly<Record<PdfMarkFace, PreviewKey>> = {
	sans: "previewPdfMarksFaceSans",
	serif: "previewPdfMarksFaceSerif",
	mono: "previewPdfMarksFaceMono"
}

interface NumberFieldProps {
	readonly id: string
	readonly label: string
	readonly value: string
	readonly invalid: boolean
	readonly error: string
	readonly disabled: boolean
	readonly onChange: (value: string) => void
}

function NumberField({ id, label, value, invalid, error, disabled, onChange }: NumberFieldProps) {
	return (
		<Field>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
			<Input
				id={id}
				inputMode="decimal"
				autoComplete="off"
				className="h-8 leading-5"
				value={value}
				disabled={disabled}
				aria-invalid={invalid}
				aria-describedby={invalid ? `${id}-error` : undefined}
				onChange={event => {
					onChange(event.target.value)
				}}
			/>
			{invalid ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
		</Field>
	)
}

interface ChoiceProps<T extends string> {
	readonly id: string
	readonly label: string
	readonly value: T
	readonly choices: readonly { readonly value: T; readonly label: string }[]
	readonly disabled: boolean
	readonly onChange: (value: T) => void
}

function Choice<T extends string>({ id, label, value, choices, disabled, onChange }: ChoiceProps<T>) {
	return (
		<Field>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
			<Select
				items={choices}
				value={value}
				disabled={disabled}
				onValueChange={next => {
					const found = choices.find(choice => choice.value === next)

					if (found !== undefined) onChange(found.value)
				}}
			>
				<SelectTrigger
					id={id}
					className="w-full"
				>
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{choices.map(choice => (
						<SelectItem
							key={choice.value}
							value={choice.value}
						>
							{choice.label}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</Field>
	)
}

// The form fields typed as numbers.
type NumberFieldName = Extract<PageMarksField, "angle" | "opacity" | "firstNumber" | "start" | "digits" | "size" | "margin">

function Row({ children }: { children: ReactNode }) {
	return <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">{children}</div>
}

// Add a watermark, a header and footer, or Bates numbers to every page or a range of pages: one undoable step.
// Mounted anew for each opening.
export function PdfPageMarksDialog({ kind, pageCount, online, onAdd, onClose }: PdfPageMarksDialogProps) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [form, setForm] = useState<PageMarksForm>(() =>
		defaultPageMarksForm(kind, t("previewPdfMarksFooterDefault", { page: PDF_MARK_TOKENS.page, pages: PDF_MARK_TOKENS.pages }))
	)
	const [busy, setBusy] = useState(false)
	const { plan, invalid } = checkPageMarks(form, pageCount)
	const change = (patch: Partial<PageMarksForm>): void => {
		setForm({ ...form, ...patch })
	}
	const bad = (field: PageMarksField): boolean => invalid.has(field)
	const numberField = (field: NumberFieldName, label: PreviewKey, error: string) => (
		<NumberField
			id={`${id}-${field}`}
			label={t(label)}
			value={form[field]}
			invalid={bad(field)}
			error={error}
			disabled={busy}
			onChange={value => {
				change({ [field]: value })
			}}
		/>
	)
	const slotChoices = PDF_MARK_SLOTS.map(slot => ({ value: slot, label: t(SLOT_LABELS[slot]) }))
	const style = (
		<>
			<Row>
				<Choice
					id={`${id}-face`}
					label={t("previewPdfMarksFace")}
					value={form.face}
					choices={PDF_MARK_FACES.map(face => ({ value: face, label: t(FACE_LABELS[face]) }))}
					disabled={busy}
					onChange={face => {
						change({ face })
					}}
				/>
				{numberField("size", "previewPdfMarksSize", t("previewPdfMarksSizeInvalid"))}
				<Field>
					<FieldLabel htmlFor={`${id}-color`}>{t("previewPdfMarksColor")}</FieldLabel>
					<input
						id={`${id}-color`}
						type="color"
						value={form.color}
						disabled={busy}
						className="h-8 w-full cursor-pointer rounded-md border border-border bg-transparent"
						onChange={event => {
							change({ color: event.target.value })
						}}
					/>
				</Field>
			</Row>
			<div className="flex items-center justify-between gap-2">
				<Label htmlFor={`${id}-bold`}>{t("previewPdfMarksBold")}</Label>
				<Switch
					id={`${id}-bold`}
					checked={form.bold}
					disabled={busy}
					onCheckedChange={bold => {
						change({ bold })
					}}
				/>
			</div>
		</>
	)
	const margin = numberField("margin", "previewPdfMarksMargin", t("previewPdfMarksMarginInvalid"))

	return (
		<FormDialog
			open
			wide
			pending={busy}
			title={t(TITLES[kind])}
			description={t(DESCRIPTIONS[kind])}
			submitLabel={t("previewPdfMarksSubmit")}
			cancelLabel={t("common:cancel")}
			canSubmit={plan !== null && online}
			onOpenChange={open => {
				if (!open) onClose()
			}}
			onSubmit={event => {
				event.preventDefault()

				if (plan === null || busy) return

				setBusy(true)
				void onAdd(plan).then(added => {
					if (added) onClose()
					else setBusy(false)
				})
			}}
		>
			{kind === "watermark" ? (
				<>
					<Field>
						<FieldLabel htmlFor={`${id}-text`}>{t("previewPdfMarksWatermarkText")}</FieldLabel>
						<Input
							id={`${id}-text`}
							autoComplete="off"
							className="h-8 leading-5"
							placeholder={t("previewPdfMarksWatermarkPlaceholder")}
							value={form.text}
							maxLength={PDF_MARK_TEXT_MAX}
							disabled={busy}
							onChange={event => {
								change({ text: event.target.value })
							}}
						/>
					</Field>
					{style}
					<Row>
						{numberField("angle", "previewPdfMarksAngle", t("previewPdfMarksAngleInvalid"))}
						{numberField("opacity", "previewPdfMarksOpacity", t("previewPdfMarksOpacityInvalid"))}
					</Row>
				</>
			) : null}
			{kind === "headerFooter" ? (
				<>
					<Field>
						<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
							{PDF_MARK_SLOTS.map(slot => (
								<div
									key={slot}
									className="flex flex-col gap-1.5"
								>
									<Label htmlFor={`${id}-${slot}`}>{t(SLOT_LABELS[slot])}</Label>
									<Input
										id={`${id}-${slot}`}
										autoComplete="off"
										className="h-8 leading-5"
										value={form.slots[slot]}
										maxLength={PDF_MARK_TEXT_MAX}
										disabled={busy}
										aria-invalid={bad("slots")}
										onChange={event => {
											change({ slots: { ...form.slots, [slot]: event.target.value } })
										}}
									/>
								</div>
							))}
						</div>
						<FieldDescription>
							{t("previewPdfMarksTokens", { page: PDF_MARK_TOKENS.page, pages: PDF_MARK_TOKENS.pages })}
						</FieldDescription>
						{bad("slots") ? <FieldError>{t("previewPdfMarksSlotsEmpty")}</FieldError> : null}
					</Field>
					<Row>
						{numberField("firstNumber", "previewPdfMarksFirstNumber", t("previewPdfMarksNumberInvalid"))}
						{margin}
					</Row>
					{style}
				</>
			) : null}
			{kind === "bates" ? (
				<>
					<Row>
						<Field>
							<FieldLabel htmlFor={`${id}-prefix`}>{t("previewPdfMarksBatesPrefix")}</FieldLabel>
							<Input
								id={`${id}-prefix`}
								autoComplete="off"
								className="h-8 leading-5"
								value={form.prefix}
								maxLength={PDF_MARK_TEXT_MAX}
								disabled={busy}
								onChange={event => {
									change({ prefix: event.target.value })
								}}
							/>
						</Field>
						<Field>
							<FieldLabel htmlFor={`${id}-suffix`}>{t("previewPdfMarksBatesSuffix")}</FieldLabel>
							<Input
								id={`${id}-suffix`}
								autoComplete="off"
								className="h-8 leading-5"
								value={form.suffix}
								maxLength={PDF_MARK_TEXT_MAX}
								disabled={busy}
								onChange={event => {
									change({ suffix: event.target.value })
								}}
							/>
						</Field>
						<Choice
							id={`${id}-slot`}
							label={t("previewPdfMarksPosition")}
							value={form.slot}
							choices={slotChoices}
							disabled={busy}
							onChange={slot => {
								change({ slot })
							}}
						/>
					</Row>
					<Row>
						{numberField("start", "previewPdfMarksBatesStart", t("previewPdfMarksNumberInvalid"))}
						{numberField("digits", "previewPdfMarksBatesDigits", t("previewPdfMarksDigitsInvalid"))}
						{margin}
					</Row>
					{plan?.spec.kind === "bates" ? (
						<p className="text-xs text-muted-foreground">
							{t("previewPdfMarksBatesFirst", { number: batesNumber(plan.spec, 0) })}
						</p>
					) : null}
					{style}
				</>
			) : null}
			<Field>
				<FieldLabel id={`${id}-pages-label`}>{t("previewPdfMarksPages")}</FieldLabel>
				<RadioGroup
					aria-labelledby={`${id}-pages-label`}
					name={`${id}-pages`}
					value={form.pages}
					disabled={busy}
					className="flex flex-col gap-2"
					onValueChange={(next: unknown) => {
						if (next === "all" || next === "range") change({ pages: next })
					}}
				>
					<div className="flex min-h-8 items-center gap-2">
						<RadioGroupItem
							id={`${id}-all`}
							value="all"
						/>
						<Label htmlFor={`${id}-all`}>{t("previewPdfMarksPagesAll")}</Label>
					</div>
					<div className="flex min-h-8 items-center gap-2">
						<RadioGroupItem
							id={`${id}-range`}
							value="range"
						/>
						<Label htmlFor={`${id}-range`}>{t("previewPdfMarksPagesRange")}</Label>
						<Input
							aria-label={t("previewPdfMarksPagesRangeLabel")}
							aria-invalid={form.pages === "range" && bad("range")}
							aria-describedby={form.pages === "range" && bad("range") ? `${id}-range-error` : undefined}
							placeholder={t("previewPdfSplitRangesPlaceholder")}
							autoComplete="off"
							spellCheck={false}
							className="h-8 min-w-0 flex-1 leading-5"
							value={form.range}
							disabled={busy}
							onChange={event => {
								change({ pages: "range", range: event.target.value })
							}}
						/>
					</div>
				</RadioGroup>
				{form.pages === "range" && bad("range") && form.range.trim().length > 0 ? (
					<FieldError id={`${id}-range-error`}>{t("previewPdfPageRangeInvalid", { last: pageCount })}</FieldError>
				) : null}
			</Field>
		</FormDialog>
	)
}
