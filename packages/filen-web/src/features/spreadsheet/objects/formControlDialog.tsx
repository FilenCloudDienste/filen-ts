import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import {
	FORM_CONTROL_MAX_LINES,
	FORM_CONTROL_MAX_VALUE,
	type SheetFormControl,
	type SheetFormControlFormat
} from "@filen/office/core/sheet"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { fieldsOf, formatOf, holdsText, type FormControlFields } from "@/features/spreadsheet/objects/formControls.logic"
import type { PreviewKey } from "@/lib/i18n"

// Format Control (Excel's Control tab): a check box's or option button's value and cell link; a list's or drop-down's
// input range, cell link and drop-down lines; a spin button's or scroll bar's value, bounds, steps and cell link; and
// the text of the kinds that show one.

export interface FormControlDialogProps {
	readonly control: SheetFormControl
	// Its state or value as shown now.
	readonly value: number
	readonly onClose: () => void
	readonly onApply: (format: SheetFormControlFormat, value: number | null) => void
}

export function FormControlDialog({ control, value, onClose, onApply }: FormControlDialogProps) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [before] = useState(() => fieldsOf(control, value))
	const [fields, setFields] = useState<FormControlFields>(before)
	const kind = control.kind
	const toggle = kind === "checkBox" || kind === "optionButton"
	const list = kind === "dropDown" || kind === "listBox"
	const numeric = kind === "spinner" || kind === "scrollBar"
	const linked = toggle || numeric || (list && !control.multi)
	const result = formatOf(control, before, fields)

	const set = (field: keyof FormControlFields, next: string): void => {
		setFields(previous => ({ ...previous, [field]: next }))
	}

	const number = (field: keyof FormControlFields, label: PreviewKey, min: number, max: number) => (
		<Field>
			<FieldLabel htmlFor={`${id}-${field}`}>{t(label)}</FieldLabel>
			<Input
				id={`${id}-${field}`}
				className="w-32 leading-5"
				type="number"
				min={min}
				max={max}
				value={fields[field]}
				onChange={event => {
					set(field, event.target.value)
				}}
			/>
		</Field>
	)

	const reference = (field: "link" | "range", label: PreviewKey) => (
		<Field>
			<FieldLabel htmlFor={`${id}-${field}`}>{t(label)}</FieldLabel>
			<Input
				id={`${id}-${field}`}
				className="leading-5"
				spellCheck={false}
				autoComplete="off"
				value={fields[field]}
				onChange={event => {
					set(field, event.target.value)
				}}
			/>
		</Field>
	)

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewSheetFormControlFormatTitle")}
			submitLabel={t("previewSheetFormControlFormatApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={result !== null}
			onOpenChange={open => {
				if (!open) onClose()
			}}
			onSubmit={event => {
				event.preventDefault()

				if (result !== null) onApply(result.format, result.value)
			}}
		>
			<FieldGroup>
				{holdsText(kind) ? (
					<Field>
						<FieldLabel htmlFor={`${id}-text`}>{t("previewSheetFormControlText")}</FieldLabel>
						<Input
							id={`${id}-text`}
							className="leading-5"
							autoFocus
							value={fields.text}
							maxLength={32_767}
							onChange={event => {
								set("text", event.target.value)
							}}
						/>
					</Field>
				) : null}
				{toggle ? (
					<Field>
						<FieldLabel id={`${id}-state`}>{t("previewSheetFormControlState")}</FieldLabel>
						<RadioGroup
							aria-labelledby={`${id}-state`}
							value={fields.value}
							onValueChange={(next: unknown) => {
								set("value", String(next))
							}}
						>
							{(kind === "checkBox"
								? ([
										["0", "previewSheetFormControlUnchecked"],
										["1", "previewSheetFormControlChecked"],
										["2", "previewSheetFormControlMixed"]
									] as const)
								: ([
										["0", "previewSheetFormControlUnchecked"],
										["1", "previewSheetFormControlChecked"]
									] as const)
							).map(([state, label]) => (
								<Label
									key={state}
									className="flex items-center gap-2 font-normal"
								>
									<RadioGroupItem value={state} />
									{t(label)}
								</Label>
							))}
						</RadioGroup>
					</Field>
				) : null}
				{list ? reference("range", "previewSheetFormControlRange") : null}
				{numeric ? number("value", "previewSheetFormControlValue", 0, FORM_CONTROL_MAX_VALUE) : null}
				{numeric ? number("min", "previewSheetFormControlMin", 0, FORM_CONTROL_MAX_VALUE) : null}
				{numeric ? number("max", "previewSheetFormControlMax", 0, FORM_CONTROL_MAX_VALUE) : null}
				{numeric ? number("step", "previewSheetFormControlStep", 1, FORM_CONTROL_MAX_VALUE) : null}
				{kind === "scrollBar" ? number("page", "previewSheetFormControlPage", 1, FORM_CONTROL_MAX_VALUE) : null}
				{linked ? reference("link", "previewSheetFormControlLink") : null}
				{kind === "dropDown" ? number("lines", "previewSheetFormControlLines", 1, FORM_CONTROL_MAX_LINES) : null}
				{linked || list ? <FieldDescription>{t("previewSheetFormControlReferenceHint")}</FieldDescription> : null}
			</FieldGroup>
		</FormDialog>
	)
}
