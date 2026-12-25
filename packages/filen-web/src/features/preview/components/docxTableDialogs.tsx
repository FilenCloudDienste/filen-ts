import { useState, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import { DOCX_TABLE_SORT_KINDS, type DocxTableContext, type DocxTableSortKind } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { useInputForm, type DocxInputChannelProps } from "@/features/preview/components/docxEditor.logic"
import {
	SEPARATOR_CHOICES,
	TABLE_CONVERT_FORM,
	formulaFormats,
	formulaInstruction,
	suggestedFormula,
	tableConvertCommand,
	tableSortCommand,
	tableSortForm,
	type DocxSeparatorChoice,
	type DocxTableConvertForm,
	type DocxTableSortForm
} from "@/features/preview/components/docxTableDialogs.logic"
import { DocxChoiceField } from "@/features/preview/components/docxFields"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import type { PreviewKey } from "@/lib/i18n"

// The Table tab's Sort…, Formula… and Convert to text… dialogs and Insert > Table's Convert text to table…: each runs
// its command itself, so one the document refuses keeps the dialog open and says so.

export interface DocxTableDialogProps extends DocxInputChannelProps {
	editor: PagedEditor
	table: DocxTableContext | null
	// The host's read-only state: nothing changes meanwhile.
	readOnly: boolean
}

const SORT_KINDS: Readonly<Record<DocxTableSortKind, PreviewKey>> = {
	text: "previewDocxTableSortText",
	number: "previewDocxTableSortNumber",
	date: "previewDocxTableSortDate"
}

const SEPARATORS: Readonly<Record<DocxSeparatorChoice, PreviewKey>> = {
	tab: "previewDocxTableSeparatorTab",
	comma: "previewDocxTableSeparatorComma",
	semicolon: "previewDocxTableSeparatorSemicolon",
	paragraph: "previewDocxTableSeparatorParagraph",
	other: "previewDocxTableSeparatorOther"
}

// The Formula dialog's request: insert.field's input in its "formula" form.
export const FORMULA_DETAIL = "formula"

// The number format choice standing for none (a select item's value cannot be empty).
const GENERAL = "general"

export function DocxTableSortDialog({ editor, table, readOnly, inputRequest, onInputDone }: DocxTableDialogProps) {
	const { t } = useTranslation(["preview", "common"])
	const { request, form, setForm } = useInputForm<DocxTableSortForm>(
		inputRequest,
		asked => asked.type === "table.sort",
		() => (table === null ? null : tableSortForm(table))
	)
	const [refused, setRefused] = useState<number | null>(null)
	const close = (): void => {
		if (request !== null) {
			onInputDone(request.nonce)
		}
	}
	const set = (patch: Partial<DocxTableSortForm>): void => {
		setRefused(null)
		setForm(previous => ({ ...previous, ...patch }))
	}
	const columns = table?.columns ?? 0

	return (
		<FormDialog
			open={form !== null}
			pending={false}
			title={t("previewDocxTableSortTitle")}
			description={t("previewDocxTableSortBody")}
			submitLabel={t("previewDocxTableSortAction")}
			cancelLabel={t("common:cancel")}
			canSubmit={form !== null && !readOnly}
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
			onSubmit={(event: SubmitEvent) => {
				event.preventDefault()

				if (form === null || request === null) {
					return
				}

				if (editor.execute(tableSortCommand(form)) === true) {
					close()
				} else {
					setRefused(request.nonce)
				}
			}}
		>
			{form === null ? null : (
				<FieldGroup className="grid grid-cols-2 gap-4">
					<DocxChoiceField
						label={t("previewDocxTableSortBy")}
						value={String(form.column)}
						items={Array.from({ length: columns }, (_, column) => ({
							value: String(column),
							label: t("previewDocxTableSortColumn", { number: column + 1 })
						}))}
						onChange={column => {
							set({ column: Number(column) })
						}}
					/>
					<DocxChoiceField
						label={t("previewDocxTableSortType")}
						value={form.kind}
						items={DOCX_TABLE_SORT_KINDS.map(kind => ({ value: kind, label: t(SORT_KINDS[kind]) }))}
						onChange={kind => {
							set({ kind })
						}}
					/>
					<DocxChoiceField
						label={t("previewDocxTableSortOrder")}
						value={form.descending ? "descending" : "ascending"}
						items={[
							{ value: "ascending", label: t("previewDocxTableSortAscending") },
							{ value: "descending", label: t("previewDocxTableSortDescending") }
						]}
						onChange={order => {
							set({ descending: order === "descending" })
						}}
					/>
					<Field
						orientation="horizontal"
						className="col-span-2"
					>
						<Switch
							id="docx-table-sort-header"
							checked={form.header}
							onCheckedChange={header => {
								set({ header })
							}}
						/>
						<FieldLabel htmlFor="docx-table-sort-header">{t("previewDocxTableSortHeader")}</FieldLabel>
					</Field>
					{refused !== null && refused === request?.nonce ? (
						<FieldError className="col-span-2">{t("previewDocxTableSortRefused")}</FieldError>
					) : null}
				</FieldGroup>
			)}
		</FormDialog>
	)
}

// Convert text to table (table.fromText) and Convert table to text (table.toText).
export function DocxTableConvertDialog({ editor, readOnly, inputRequest, onInputDone }: DocxTableDialogProps) {
	const { t } = useTranslation(["preview", "common"])
	const { request, form, setForm } = useInputForm<DocxTableConvertForm>(
		inputRequest,
		asked => asked.type === "table.fromText" || asked.type === "table.toText",
		() => TABLE_CONVERT_FORM
	)
	const [refused, setRefused] = useState<number | null>(null)
	const toText = request?.type === "table.toText"
	const command = form === null ? null : tableConvertCommand(toText, form)
	const close = (): void => {
		if (request !== null) {
			onInputDone(request.nonce)
		}
	}
	const set = (patch: Partial<DocxTableConvertForm>): void => {
		setRefused(null)
		setForm(previous => ({ ...previous, ...patch }))
	}

	return (
		<FormDialog
			open={form !== null}
			pending={false}
			title={t(toText ? "previewDocxTableToTextTitle" : "previewDocxTableFromTextTitle")}
			description={t(toText ? "previewDocxTableToTextBody" : "previewDocxTableFromTextBody")}
			submitLabel={t("previewDocxTableConvertAction")}
			cancelLabel={t("common:cancel")}
			canSubmit={command !== null && !readOnly}
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
			onSubmit={(event: SubmitEvent) => {
				event.preventDefault()

				if (command === null || request === null) {
					return
				}

				if (editor.execute(command) === true) {
					close()
				} else {
					setRefused(request.nonce)
				}
			}}
		>
			{form === null ? null : (
				<FieldGroup className="grid grid-cols-2 gap-4">
					<DocxChoiceField
						label={t("previewDocxTableSeparator")}
						value={form.separator}
						items={SEPARATOR_CHOICES.map(choice => ({ value: choice, label: t(SEPARATORS[choice]) }))}
						onChange={separator => {
							set({ separator })
						}}
					/>
					{form.separator === "other" ? (
						<Field>
							<FieldLabel htmlFor="docx-table-separator">{t("previewDocxTableSeparatorChar")}</FieldLabel>
							<Input
								id="docx-table-separator"
								maxLength={2}
								value={form.char}
								onChange={event => {
									set({ char: event.target.value })
								}}
							/>
						</Field>
					) : null}
					{!toText && form.separator === "paragraph" ? (
						<Field>
							<FieldLabel htmlFor="docx-table-columns">{t("previewDocxTableColumns")}</FieldLabel>
							<Input
								id="docx-table-columns"
								inputMode="numeric"
								value={form.columns}
								onChange={event => {
									set({ columns: event.target.value })
								}}
							/>
						</Field>
					) : null}
					{command === null || (refused !== null && refused === request?.nonce) ? (
						<FieldError className="col-span-2">{t("previewDocxTableConvertRefused")}</FieldError>
					) : null}
				</FieldGroup>
			)}
		</FormDialog>
	)
}

interface FormulaForm {
	readonly formula: string
	readonly format: string
}

// Formula…: a formula field (= SUM(ABOVE)) in the cell at the caret, through insert.field.
export function DocxTableFormulaDialog({ editor, table, readOnly, inputRequest, onInputDone }: DocxTableDialogProps) {
	const { t } = useTranslation(["preview", "common"])
	const { request, form, setForm } = useInputForm<FormulaForm>(
		inputRequest,
		asked => asked.type === "insert.field" && asked.detail === FORMULA_DETAIL,
		() => (table === null ? null : { formula: suggestedFormula(table), format: "" })
	)
	const instruction = form === null ? null : formulaInstruction(form.formula, form.format)
	const close = (): void => {
		if (request !== null) {
			onInputDone(request.nonce)
		}
	}

	return (
		<FormDialog
			open={form !== null}
			pending={false}
			title={t("previewDocxTableFormulaTitle")}
			description={t("previewDocxTableFormulaBody")}
			submitLabel={t("previewDocxTableFormulaAction")}
			cancelLabel={t("common:cancel")}
			canSubmit={instruction !== null && !readOnly}
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
			onSubmit={(event: SubmitEvent) => {
				event.preventDefault()

				if (instruction !== null) {
					void editor.execute({ type: "insert.field", instruction })
				}

				close()
			}}
		>
			{form === null ? null : (
				<FieldGroup>
					<Field>
						<FieldLabel htmlFor="docx-table-formula">{t("previewDocxTableFormulaField")}</FieldLabel>
						<Input
							id="docx-table-formula"
							value={form.formula}
							spellCheck={false}
							onChange={event => {
								const formula = event.target.value

								setForm(previous => ({ ...previous, formula }))
							}}
						/>
					</Field>
					<DocxChoiceField
						label={t("previewDocxTableFormulaFormat")}
						value={form.format === "" ? GENERAL : form.format}
						items={formulaFormats(editor.session.context.model.settings.decimalSymbol).map(format => ({
							value: format === "" ? GENERAL : format,
							label: format === "" ? t("previewDocxTableFormulaFormatNone") : format
						}))}
						onChange={format => {
							setForm(previous => ({ ...previous, format: format === GENERAL ? "" : format }))
						}}
					/>
					{instruction === null ? <FieldError>{t("previewDocxTableFormulaInvalid")}</FieldError> : null}
				</FieldGroup>
			)}
		</FormDialog>
	)
}
