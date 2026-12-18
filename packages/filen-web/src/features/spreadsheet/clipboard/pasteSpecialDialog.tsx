import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import type { SheetPasteSpecial } from "@filen/office/core/sheet"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import type { PreviewKey } from "@/lib/i18n"

type PasteChoice = Exclude<SheetPasteSpecial["paste"], "link">
type OperationChoice = SheetPasteSpecial["operation"]

// Excel's options, in its order. `own`: only the session's own copy holds it (text from elsewhere carries entries
// alone), as Excel greys it out for such a paste.
const PASTES: readonly { readonly value: PasteChoice; readonly key: PreviewKey; readonly own: boolean }[] = [
	{ value: "all", key: "previewSheetPasteSpecialAll", own: false },
	{ value: "formulas", key: "previewSheetPasteSpecialFormulas", own: false },
	{ value: "values", key: "previewSheetPasteSpecialValues", own: false },
	{ value: "formats", key: "previewSheetPasteSpecialFormats", own: true },
	{ value: "comments", key: "previewSheetPasteSpecialComments", own: true },
	{ value: "validation", key: "previewSheetPasteSpecialValidation", own: true },
	{ value: "columnWidths", key: "previewSheetPasteSpecialColumnWidths", own: true }
]

const OPERATIONS: readonly { readonly value: OperationChoice; readonly key: PreviewKey }[] = [
	{ value: "none", key: "previewSheetPasteSpecialNone" },
	{ value: "add", key: "previewSheetPasteSpecialAdd" },
	{ value: "subtract", key: "previewSheetPasteSpecialSubtract" },
	{ value: "multiply", key: "previewSheetPasteSpecialMultiply" },
	{ value: "divide", key: "previewSheetPasteSpecialDivide" }
]

// What the dialog pastes. Operations combine contents, so formats and column widths take none; column widths are a
// column's own, so they are neither transposed nor skipped.
function pasteSpecialOf(
	paste: SheetPasteSpecial["paste"],
	operation: OperationChoice,
	skipBlanks: boolean,
	transpose: boolean
): SheetPasteSpecial {
	const contents = paste === "all" || paste === "formulas" || paste === "values"
	const widths = paste === "columnWidths"

	return {
		paste,
		operation: contents ? operation : "none",
		skipBlanks: !widths && paste !== "link" && skipBlanks,
		transpose: !widths && transpose
	}
}

// Excel's and Calc's Paste Special dialog (Ctrl+Alt+V): what of the copied cells is pasted, an operation with the
// cells pasted over, blanks skipped, rows and columns transposed; Paste link pastes formulas referring to the copy.
// Opens on Excel's defaults each time. `ownCopy`: the session holds a copy of its own to paste; without one, what
// only such a copy holds is not offered.
export function PasteSpecialDialog({
	open,
	ownCopy,
	onPaste,
	onClose
}: {
	open: boolean
	ownCopy: boolean
	onPaste: (special: SheetPasteSpecial) => void
	onClose: () => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [paste, setPaste] = useState<PasteChoice>("all")
	const [operation, setOperation] = useState<OperationChoice>("none")
	const [skipBlanks, setSkipBlanks] = useState(false)
	const [transpose, setTranspose] = useState(false)
	const contents = paste === "all" || paste === "formulas" || paste === "values"
	const widths = paste === "columnWidths"

	function close(): void {
		setPaste("all")
		setOperation("none")
		setSkipBlanks(false)
		setTranspose(false)
		onClose()
	}

	function done(choice: SheetPasteSpecial["paste"]): void {
		onPaste(pasteSpecialOf(choice, operation, skipBlanks, transpose))
		close()
	}

	return (
		<FormDialog
			open={open}
			pending={false}
			title={t("previewSheetPasteSpecialTitle")}
			submitLabel={t("previewSheetPasteSpecialConfirm")}
			cancelLabel={t("common:cancel")}
			canSubmit={true}
			onOpenChange={next => {
				if (!next) {
					close()
				}
			}}
			onSubmit={event => {
				event.preventDefault()
				done(paste)
			}}
		>
			<div className="grid grid-cols-2 gap-6">
				<fieldset className="flex flex-col gap-3">
					<legend className="mb-3 text-sm font-medium">{t("previewSheetPasteSpecialPaste")}</legend>
					<RadioGroup
						aria-label={t("previewSheetPasteSpecialPaste")}
						name={`${id}-paste`}
						value={paste}
						onValueChange={next => {
							setPaste(PASTES.find(option => option.value === next)?.value ?? "all")
						}}
					>
						{PASTES.map(option => (
							<div
								key={option.value}
								className="flex items-center gap-3"
							>
								<RadioGroupItem
									id={`${id}-paste-${option.value}`}
									value={option.value}
									disabled={option.own && !ownCopy}
								/>
								<Label htmlFor={`${id}-paste-${option.value}`}>{t(option.key)}</Label>
							</div>
						))}
					</RadioGroup>
				</fieldset>
				<fieldset
					className="flex flex-col gap-3"
					disabled={!contents}
				>
					<legend className="mb-3 text-sm font-medium">{t("previewSheetPasteSpecialOperation")}</legend>
					<RadioGroup
						aria-label={t("previewSheetPasteSpecialOperation")}
						name={`${id}-operation`}
						value={contents ? operation : "none"}
						disabled={!contents}
						onValueChange={next => {
							setOperation(OPERATIONS.find(option => option.value === next)?.value ?? "none")
						}}
					>
						{OPERATIONS.map(option => (
							<div
								key={option.value}
								className="flex items-center gap-3"
							>
								<RadioGroupItem
									id={`${id}-operation-${option.value}`}
									value={option.value}
								/>
								<Label htmlFor={`${id}-operation-${option.value}`}>{t(option.key)}</Label>
							</div>
						))}
					</RadioGroup>
				</fieldset>
			</div>
			<div className="flex flex-wrap items-center gap-x-6 gap-y-3">
				<div className="flex items-center gap-2">
					<input
						id={`${id}-skip`}
						type="checkbox"
						className="size-4 accent-primary"
						checked={!widths && skipBlanks}
						disabled={widths}
						onChange={event => {
							setSkipBlanks(event.target.checked)
						}}
					/>
					<Label htmlFor={`${id}-skip`}>{t("previewSheetPasteSpecialSkipBlanks")}</Label>
				</div>
				<div className="flex items-center gap-2">
					<input
						id={`${id}-transpose`}
						type="checkbox"
						className="size-4 accent-primary"
						checked={!widths && transpose}
						disabled={widths}
						onChange={event => {
							setTranspose(event.target.checked)
						}}
					/>
					<Label htmlFor={`${id}-transpose`}>{t("previewSheetPasteSpecialTranspose")}</Label>
				</div>
				<Button
					type="button"
					variant="outline"
					className="ms-auto"
					disabled={!ownCopy}
					onClick={() => {
						done("link")
					}}
				>
					{t("previewSheetPasteSpecialLink")}
				</Button>
			</div>
		</FormDialog>
	)
}
