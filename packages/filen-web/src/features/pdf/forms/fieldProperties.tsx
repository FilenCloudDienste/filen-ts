import { useId, useState, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { Trash2Icon } from "lucide-react"
import {
	exportValueProblem,
	fieldNameProblem,
	optionsFromLines,
	PDF_FIELD_EXPORT_MAX,
	PDF_FIELD_MAX_LENGTH,
	PDF_FIELD_NAME_MAX,
	PDF_FIELD_TOOLTIP_MAX,
	type PdfFieldProperties,
	type PdfWidgetSummary
} from "@filen/office/core/pdfedit"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
	formHoldsXfa,
	optionLines,
	partialName,
	prepareFormStore,
	selectedWidget,
	WIDGET_KIND_LABELS
} from "@/features/pdf/forms/prepareForm.logic"
import { deleteField } from "@/features/pdf/forms/prepareFormActions"
import { PdfSidePanel } from "@/features/pdf/tools/pdfSidePanel"
import { withPdfSession, type PdfToolContext, type PdfToolPanelProps } from "@/features/pdf/tools/registry"
import { usePdfToolState } from "@/features/pdf/tools/toolState"
import { log } from "@/lib/log"

// Prepare form's Field properties pane: the selected field's name, tooltip, Required and Read only, and what its kind
// has (multi-line and a character limit, an export value, the options and their choice rules), each change one step
// once the box is left or Enter pressed; and Delete. Shown while Prepare form is active.

// Kept out of password managers and autofill: these are a document's field properties.
const NO_AUTOFILL = {
	autoComplete: "off",
	spellCheck: false,
	"data-1p-ignore": "",
	"data-lpignore": "true",
	"data-bwignore": "",
	"data-form-type": "other"
} as const

export function FieldPropertiesPane({ context, active }: PdfToolPanelProps) {
	const { t } = useTranslation("preview")
	const store = prepareFormStore(context.swap)
	const state = usePdfToolState(store)
	const widget = selectedWidget(state.selected === null ? undefined : context.snapshot?.widgets.get(state.selected.page), state.selected)

	if (!active) return null

	return (
		<PdfSidePanel aria-label={t("previewPdfFormDesignProperties")}>
			<div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
				<h2 className="text-sm font-medium">{t("previewPdfFormDesignProperties")}</h2>
				{widget === null ? (
					<p className="text-sm text-muted-foreground">{t("previewPdfFormDesignNoSelection")}</p>
				) : (
					<FieldForm
						key={`${String(widget.page)}:${String(widget.id)}`}
						context={context}
						widget={widget}
					/>
				)}
			</div>
		</PdfSidePanel>
	)
}

type NameError = "empty" | "period" | "tooLong" | "taken"

const NAME_ERRORS: Readonly<
	Record<
		NameError,
		| "previewPdfFormDesignNameEmpty"
		| "previewPdfFormDesignNamePeriod"
		| "previewPdfFormDesignNameLong"
		| "previewPdfFormDesignNameTaken"
	>
> = {
	empty: "previewPdfFormDesignNameEmpty",
	period: "previewPdfFormDesignNamePeriod",
	tooLong: "previewPdfFormDesignNameLong",
	taken: "previewPdfFormDesignNameTaken"
}

// Options as one comparable string (values and labels never hold NUL).
function optionsKey(options: readonly PdfWidgetSummary["options"][number][]): string {
	return options.map(option => `${option.value}\u0000${option.label}`).join("\u0001")
}

function commitOnEnter(event: KeyboardEvent<HTMLInputElement>): void {
	if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur()
}

interface Draft<E> {
	// The committed value the draft started from.
	readonly base: string
	readonly value: string
	readonly error: E | null
}

// A box's text while it is edited: it starts again from the field only when the field's own committed value changes
// (a commit, an undo), so a commit of another box keeps what is typed here.
function useDraft<E>(committed: string): {
	readonly value: string
	readonly error: E | null
	readonly edit: (value: string) => void
	readonly fail: (error: E) => void
} {
	const [draft, setDraft] = useState<Draft<E>>({ base: committed, value: committed, error: null })
	let current = draft

	if (draft.base !== committed) {
		current = { base: committed, value: committed, error: null }
		setDraft(current)
	}

	return {
		value: current.value,
		error: current.error,
		edit: value => {
			setDraft({ base: committed, value, error: null })
		},
		fail: error => {
			setDraft(previous => ({ ...previous, error }))
		}
	}
}

function FieldForm({ context, widget }: { context: PdfToolContext; widget: PdfWidgetSummary }) {
	const { t } = useTranslation("preview")
	const id = useId()
	const store = prepareFormStore(context.swap)
	const committedName = partialName(widget.field)
	const nameDraft = useDraft<NameError>(committedName)
	const name = nameDraft.value
	const nameError = nameDraft.error
	const tooltipDraft = useDraft<never>(widget.tooltip)
	const tooltip = tooltipDraft.value
	const committedMaxLength = widget.maxLength === 0 ? "" : String(widget.maxLength)
	const maxLengthDraft = useDraft<never>(committedMaxLength)
	const maxLength = maxLengthDraft.value
	const exportDraft = useDraft<true>(widget.exportValue ?? "")
	const exportValue = exportDraft.value
	const exportError = exportDraft.error !== null
	const committedOptions = optionLines(widget)
	const optionsDraft = useDraft<never>(committedOptions)
	const options = optionsDraft.value
	const locked = widget.locked || !context.editable || formHoldsXfa(context.snapshot)
	const text = widget.type === "text"
	const button = widget.type === "checkbox" || widget.type === "radio"
	const choice = widget.type === "combobox" || widget.type === "listbox"

	// A refused value is told beside its box. A press on the page may have taken the box away (it leaves the box first,
	// then selects, hence the microtask), or, with a kind chosen, takes it away once the new field is placed: a toast
	// tells it then.
	const tellWhenGone = (message: string): void => {
		queueMicrotask(() => {
			const { kind, selected } = store.get()

			if (kind !== null || selected?.page !== widget.page || selected.id !== widget.id) toast.error(message)
		})
	}

	const failName = (error: NameError): void => {
		nameDraft.fail(error)
		tellWhenGone(t(NAME_ERRORS[error]))
	}

	const update = (properties: PdfFieldProperties): void => {
		void withPdfSession(context, session =>
			session.dispatch("forms.updateField", { page: widget.page, widget: widget.id, properties })
		).catch((error: unknown) => {
			if (error instanceof Error && error.message === "forms.nameTaken") {
				failName("taken")

				return
			}

			log.error("pdf", "form field change failed", { error })
			toast.error(t("previewPdfFormDesignFailed"))
		})
	}

	const commitName = (): void => {
		// Untouched: a name with spaces around it stays as the document has it.
		if (name === committedName) return

		const next = name.trim()

		if (next === committedName) return

		const problem = fieldNameProblem(next)

		if (problem === null) update({ name: next })
		else failName(problem)
	}

	const flag = (key: "required" | "readOnly" | "multiline" | "editable" | "multiSelect", label: string, checked: boolean) => (
		<div className="flex items-center justify-between gap-2">
			<Label htmlFor={`${id}-${key}`}>{label}</Label>
			<Switch
				id={`${id}-${key}`}
				checked={checked}
				disabled={locked}
				onCheckedChange={value => {
					update({ [key]: value })
				}}
			/>
		</div>
	)

	return (
		<div
			className="flex flex-col gap-4"
			data-pdf-field-properties
		>
			<p className="text-xs text-muted-foreground">{t(WIDGET_KIND_LABELS[widget.type])}</p>
			{widget.locked ? <p className="text-xs text-muted-foreground">{t("previewPdfFormDesignLocked")}</p> : null}
			<div className="flex flex-col gap-1.5">
				<Label htmlFor={`${id}-name`}>{t("previewPdfFormDesignName")}</Label>
				<Input
					id={`${id}-name`}
					{...NO_AUTOFILL}
					className="leading-5"
					value={name}
					maxLength={PDF_FIELD_NAME_MAX}
					disabled={locked}
					aria-invalid={nameError !== null}
					aria-describedby={nameError === null ? undefined : `${id}-name-error`}
					onChange={event => {
						nameDraft.edit(event.target.value)
					}}
					onBlur={commitName}
					onKeyDown={commitOnEnter}
				/>
				{nameError === null ? null : (
					<p
						id={`${id}-name-error`}
						className="text-xs text-destructive"
					>
						{t(NAME_ERRORS[nameError])}
					</p>
				)}
			</div>
			<div className="flex flex-col gap-1.5">
				<Label htmlFor={`${id}-tooltip`}>{t("previewPdfFormDesignTooltip")}</Label>
				<Input
					id={`${id}-tooltip`}
					{...NO_AUTOFILL}
					className="leading-5"
					value={tooltip}
					maxLength={PDF_FIELD_TOOLTIP_MAX}
					disabled={locked}
					onChange={event => {
						tooltipDraft.edit(event.target.value)
					}}
					onBlur={() => {
						if (tooltip !== widget.tooltip) update({ tooltip })
					}}
					onKeyDown={commitOnEnter}
				/>
			</div>
			{flag("required", t("previewPdfFormDesignRequired"), widget.required)}
			{flag("readOnly", t("previewPdfFormDesignReadOnly"), widget.readOnly)}
			{text ? flag("multiline", t("previewPdfFormDesignMultiline"), widget.multiline) : null}
			{text ? (
				<div className="flex flex-col gap-1.5">
					<Label htmlFor={`${id}-max`}>{t("previewPdfFormDesignMaxLength")}</Label>
					<Input
						id={`${id}-max`}
						{...NO_AUTOFILL}
						className="leading-5"
						inputMode="numeric"
						placeholder={t("previewPdfFormDesignNoLimit")}
						value={maxLength}
						disabled={locked}
						onChange={event => {
							maxLengthDraft.edit(event.target.value.replace(/\D/gu, ""))
						}}
						onBlur={() => {
							if (maxLength === committedMaxLength) return

							const next = Math.min(PDF_FIELD_MAX_LENGTH, maxLength === "" ? 0 : Number(maxLength))

							if (next !== widget.maxLength) update({ maxLength: next })
						}}
						onKeyDown={commitOnEnter}
					/>
				</div>
			) : null}
			{button && widget.exportValue !== null ? (
				<div className="flex flex-col gap-1.5">
					<Label htmlFor={`${id}-export`}>{t("previewPdfFormDesignExportValue")}</Label>
					<Input
						id={`${id}-export`}
						{...NO_AUTOFILL}
						className="leading-5"
						value={exportValue}
						maxLength={PDF_FIELD_EXPORT_MAX}
						disabled={locked}
						aria-invalid={exportError}
						onChange={event => {
							exportDraft.edit(event.target.value)
						}}
						onBlur={() => {
							if (exportValue === widget.exportValue) return
							if (exportValueProblem(exportValue) !== null) {
								exportDraft.fail(true)
								tellWhenGone(t("previewPdfFormDesignExportInvalid"))

								return
							}

							update({ exportValue })
						}}
						onKeyDown={commitOnEnter}
					/>
					{exportError ? <p className="text-xs text-destructive">{t("previewPdfFormDesignExportInvalid")}</p> : null}
				</div>
			) : null}
			{choice ? (
				<div className="flex flex-col gap-1.5">
					<Label htmlFor={`${id}-options`}>{t("previewPdfFormDesignOptions")}</Label>
					<textarea
						id={`${id}-options`}
						{...NO_AUTOFILL}
						aria-describedby={`${id}-options-hint`}
						rows={5}
						value={options}
						disabled={locked}
						className="min-h-24 w-full resize-y rounded-md border border-input bg-transparent px-2.5 py-2 text-sm leading-5 outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
						onChange={event => {
							optionsDraft.edit(event.target.value)
						}}
						onBlur={() => {
							// Untouched: blank and repeated choices stay as the document has them.
							if (options === committedOptions) return

							const next = optionsFromLines(options, widget.options)

							if (optionsKey(next) !== optionsKey(widget.options)) update({ options: next })
						}}
					/>
					<p
						id={`${id}-options-hint`}
						className="text-xs text-muted-foreground"
					>
						{t("previewPdfFormDesignOptionsHint")}
					</p>
				</div>
			) : null}
			{widget.type === "combobox" ? flag("editable", t("previewPdfFormDesignEditable"), widget.editable) : null}
			{widget.type === "listbox" ? flag("multiSelect", t("previewPdfFormDesignMultiSelect"), widget.multiSelect) : null}
			<Button
				variant="destructive"
				size="sm"
				className="self-start"
				disabled={locked}
				onClick={() => {
					deleteField(context, store, widget.page, widget.id)
				}}
			>
				<Trash2Icon aria-hidden="true" />
				{t("previewPdfFormDesignDelete")}
			</Button>
		</div>
	)
}
