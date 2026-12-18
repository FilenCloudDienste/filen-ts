import { useTranslation } from "react-i18next"
import { ListIcon, ListOrderedIcon, ListTreeIcon } from "lucide-react"
import {
	DOCX_BULLET_LIBRARY,
	DOCX_MULTILEVEL_LIBRARY,
	DOCX_NUMBER_LIBRARY,
	MAX_LIST_VALUE,
	type DocxEditorCommand,
	type DocxListLibrary
} from "@filen/office/core/docx/edit"
import { listValueAtCaret, type PagedEditor } from "@filen/office/core/docx/paged"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import { useInputForm, type DocxInputRequest, type DocxRequestInput } from "@/features/preview/components/docxEditor.logic"
import { RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import { InputDialog } from "@/components/dialogs/inputDialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"

// Home > Paragraph's list libraries (Word's Bullets ▾, Numbering ▾ and Multilevel List ▾): a format for the list
// the selection is in, and on Numbering ▾ Restart at 1, Continue Numbering and Set Numbering Value (its dialog
// asked for through the editor's input requests, as the context menu asks for it); each menu ends with its Define
// New item (Bullet, Number Format, Multilevel List: list.define's dialog, asked for with the menu's kind).

// What each format's first markers look like (symbols and numbers, the same in every language).
const SAMPLES: Readonly<Record<DocxListLibrary, string>> = {
	disc: "•",
	circle: "o",
	square: "▪",
	diamond: "❖",
	arrow: "➢",
	check: "✓",
	dash: "–",
	decimalPeriod: "1. 2. 3.",
	decimalParen: "1) 2) 3)",
	upperRomanPeriod: "I. II. III.",
	upperLetterPeriod: "A. B. C.",
	lowerLetterParen: "a) b) c)",
	lowerLetterPeriod: "a. b. c.",
	lowerRomanPeriod: "i. ii. iii.",
	outlineParen: "1) a) i)",
	outlineDecimal: "1. 1.1. 1.1.1."
}

export type DocxListMenuKind = "bullet" | "numbered" | "multilevel"

const DEFINE_KEYS = {
	bullet: "previewDocxDefineBulletAction",
	numbered: "previewDocxDefineNumberAction",
	multilevel: "previewDocxDefineMultilevelAction"
} as const

const LIBRARIES: Readonly<Record<DocxListMenuKind, readonly DocxListLibrary[]>> = {
	bullet: DOCX_BULLET_LIBRARY,
	numbered: DOCX_NUMBER_LIBRARY,
	multilevel: DOCX_MULTILEVEL_LIBRARY
}

const VALUE = /^\d{1,5}$/u

function validValue(value: string): boolean {
	const trimmed = value.trim()

	return VALUE.test(trimmed) && Number(trimmed) <= MAX_LIST_VALUE
}

// Takes plain values (never the snapshot), so a keystroke that changes none of them re-renders nothing.
export function DocxListMenu({
	kind,
	libraryEnabled,
	restartEnabled,
	continueEnabled,
	execute,
	requestInput
}: {
	kind: DocxListMenuKind
	libraryEnabled: boolean
	// Numbering ▾ only: the selection starts in a numbered list item.
	restartEnabled: boolean
	continueEnabled: boolean
	execute: (command: DocxEditorCommand) => void
	requestInput: DocxRequestInput
}) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()
	const numbered = kind === "numbered"
	const label =
		kind === "bullet" ? t("previewDocxBulletLibrary") : numbered ? t("previewDocxNumberingLibrary") : t("previewDocxMultilevelList")
	const Icon = kind === "bullet" ? ListIcon : numbered ? ListOrderedIcon : ListTreeIcon

	return (
		<DropdownMenu onOpenChange={focus.opened}>
			<RibbonMenuTrigger
				label={label}
				icon={<Icon />}
				disabled={!libraryEnabled && !restartEnabled}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
			>
				<div className={kind === "bullet" ? "grid grid-cols-4 gap-1 p-1" : "grid grid-cols-2 gap-1 p-1"}>
					{LIBRARIES[kind].map(format => (
						<DropdownMenuItem
							key={format}
							aria-label={t("previewDocxListFormatSample", { sample: SAMPLES[format] })}
							disabled={!libraryEnabled}
							className="justify-center border font-mono text-xs"
							onClick={() => {
								execute({ type: "list.library", format })
								focus.ran()
							}}
						>
							{SAMPLES[format]}
						</DropdownMenuItem>
					))}
				</div>
				<DropdownMenuSeparator />
				<DropdownMenuItem
					disabled={!libraryEnabled}
					onClick={() => {
						focus.kept()
						requestInput("list.define", kind)
					}}
				>
					{t(DEFINE_KEYS[kind])}
				</DropdownMenuItem>
				{numbered ? (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuItem
							disabled={!restartEnabled}
							onClick={() => {
								execute({ type: "list.restart" })
								focus.ran()
							}}
						>
							{t("previewDocxRestartNumbering")}
						</DropdownMenuItem>
						<DropdownMenuItem
							disabled={!continueEnabled}
							onClick={() => {
								execute({ type: "list.continue" })
								focus.ran()
							}}
						>
							{t("previewDocxContinueNumbering")}
						</DropdownMenuItem>
						<DropdownMenuItem
							disabled={!restartEnabled}
							onClick={() => {
								focus.kept()
								requestInput("list.restart")
							}}
						>
							{t("previewDocxSetNumberingValueAction")}
						</DropdownMenuItem>
					</>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

// Set Numbering Value: the number the list item shows, the items after it counting on from it. It opens at the
// number the item shows now (counted once, when asked).
export function DocxNumberingValueDialog({
	editor,
	inputRequest,
	onInputDone,
	execute
}: {
	editor: PagedEditor | undefined
	inputRequest: DocxInputRequest | null
	onInputDone: (nonce: number) => void
	execute: (command: DocxEditorCommand) => void
}) {
	const { t } = useTranslation("preview")
	const { request, form } = useInputForm(
		inputRequest,
		asked => asked.type === "list.restart",
		() => String((editor === undefined ? undefined : listValueAtCaret(editor)) ?? 1)
	)

	return (
		<InputDialog
			open={request !== null && form !== null}
			pending={false}
			title={t("previewDocxSetNumberingValueTitle")}
			body={t("previewDocxSetNumberingValueBody")}
			label={t("previewDocxSetNumberingValueLabel")}
			initialValue={form ?? "1"}
			inputMode="numeric"
			maxLength={5}
			submitLabel={t("previewDocxSetNumberingValueSubmit")}
			validate={validValue}
			errorFor={value =>
				value.trim() === "" || validValue(value) ? null : t("previewDocxSetNumberingValueInvalid", { max: MAX_LIST_VALUE })
			}
			onOpenChange={open => {
				if (!open && request !== null) {
					onInputDone(request.nonce)
				}
			}}
			onSubmit={value => {
				if (request !== null) {
					onInputDone(request.nonce)
				}

				execute({ type: "list.restart", value: Number(value.trim()) })
			}}
		/>
	)
}
