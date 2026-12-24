import { useState, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import { EllipsisIcon, PaletteIcon, PlusIcon, SearchIcon, SwatchBookIcon, XIcon } from "lucide-react"
import type { DocxEditorCommand, DocxEditorSnapshot, DocxFontChoice } from "@filen/office/core/docx/edit"
import {
	docxDefaultStyleId,
	docxStyleDescendants,
	docxStyleNameFree,
	docxStyleValues,
	docxUnstyledValues,
	type DocxStyleEntry,
	type PagedEditor
} from "@filen/office/core/docx/paged"
import { cn } from "@filen/shared"
import { STANDARD_SWATCHES, lineSpacingAtForRule, type DocxSwatch } from "@/features/preview/components/docxEditor.logic"
import {
	applyStyleCommand,
	filterStyleEntries,
	matchSelectionCommand,
	newStyleForm,
	newStyleName,
	styleDialogCommand,
	styleEntryCurrent,
	styleEntryKey,
	styleFormOf,
	useDocxStyleList,
	useStyleEntryLabel,
	type DocxStyleForm
} from "@/features/preview/components/docxStyles.logic"
import { DocxChoiceField } from "@/features/preview/components/docxFields"
import { DocxColorGrid } from "@/features/office/components/officeColorGrid"
import { legibleColor } from "@/features/office/lib/legibleColor"
import { FormDialog } from "@/components/dialogs/formDialog"
import { REVEAL_CLASS } from "@/components/rowReveal"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"

// Word's Styles pane (LibreOffice's Styles sidebar), docked right of the pages: every style the document shows, each
// in its own formatting, filtered by name; a press applies one, its menu modifies it or updates it to match the
// selection, and New Style makes one from the selection. The gallery (Home > Styles) offers the quick styles.

// A style's name in its own formatting (bounded, so a 72 pt title stays a row; its colour where the theme's surface
// carries it).
export function StylePreviewLabel({ entry, label }: { entry: DocxStyleEntry; label: string }) {
	const preview = entry.preview
	const decorations = [preview.underline ? "underline" : "", preview.strike ? "line-through" : ""].filter(line => line !== "").join(" ")

	return (
		<span
			className="truncate"
			style={{
				fontFamily: preview.font === "" ? undefined : `"${preview.font}", var(--font-sans)`,
				fontSize: `${String(Math.min(18, Math.max(11, preview.size / 2)))}px`,
				fontWeight: preview.bold ? 700 : 400,
				fontStyle: preview.italic ? "italic" : "normal",
				textDecorationLine: decorations === "" ? "none" : decorations,
				color: preview.color === null ? undefined : legibleColor(`#${preview.color}`)
			}}
		>
			{label}
		</span>
	)
}

// Home > Styles: shows or hides the Styles pane.
export function StylesPaneButton({ open, onChange }: { open: boolean; onChange: (open: boolean) => void }) {
	const { t } = useTranslation("preview")

	return (
		<TooltipIconButton
			label={t("previewDocxStylesPane")}
			pressed={open}
			className={cn(open && "bg-accent text-foreground")}
			onClick={() => {
				onChange(!open)
			}}
		>
			<SwatchBookIcon />
		</TooltipIconButton>
	)
}

// Word's style type marks: ¶ paragraph, a character, ¶a linked.
function kindMark(entry: DocxStyleEntry): string {
	return entry.kind === "character" ? "a" : entry.linked ? "¶a" : "¶"
}

export interface DocxStylesPaneProps {
	editor: PagedEditor
	snapshot: DocxEditorSnapshot | undefined
	readOnly: boolean
	fonts: readonly DocxFontChoice[]
	theme: readonly (readonly DocxSwatch[])[]
	execute: (command: DocxEditorCommand) => void
	onClose: () => void
	focusEditor: () => void
}

type DialogState = { readonly modifying: string | null; readonly initial: DocxStyleForm; readonly form: DocxStyleForm } | null

export function DocxStylesPane(props: DocxStylesPaneProps) {
	const { t } = useTranslation("preview")
	const { editor, snapshot, readOnly, execute, focusEditor } = props
	const entries = useDocxStyleList(editor)
	const [query, setQuery] = useState("")
	const [dialog, setDialog] = useState<DialogState>(null)
	const label = useStyleEntryLabel()
	const shown = filterStyleEntries(entries, query, label)
	const canApply = !readOnly && snapshot?.enabled["style.apply"] === true
	const canModify = !readOnly && snapshot?.enabled["style.modify"] === true
	const canCreate = !readOnly && snapshot?.enabled["style.create"] === true

	const openModify = (id: string): void => {
		const values = docxStyleValues(editor, id)

		if (values !== undefined) {
			const form = styleFormOf(values)

			setDialog({ modifying: id, initial: form, form })
		}
	}
	const openNew = (): void => {
		const base = docxStyleValues(editor, snapshot?.paragraph.styleId ?? "")
		const fallbackId = docxDefaultStyleId(editor, "paragraph")
		const values = base ?? (fallbackId === null ? docxUnstyledValues(editor) : docxStyleValues(editor, fallbackId))

		if (values === undefined) {
			return
		}

		const name = newStyleName(
			number => t("previewDocxNewStyleName", { number }),
			candidate => docxStyleNameFree(editor, candidate)
		)
		const initial = newStyleForm({ ...styleFormOf(values), kind: "paragraph", basedOn: values.id }, snapshot, name)

		setDialog({ modifying: null, initial, form: initial })
	}
	// The selection as it is now (read at the press, so the rows need not follow every snapshot).
	const matchSelection = (id: string): void => {
		const values = docxStyleValues(editor, id)
		const command = values === undefined ? undefined : matchSelectionCommand(values, editor.snapshot())

		if (command !== undefined) {
			execute(command)
		}
	}
	const applyEntry = (entry: DocxStyleEntry): void => {
		const command = applyStyleCommand(entry)

		if (command !== undefined) {
			execute(command)
			focusEditor()
		}
	}
	const canMatch = snapshot !== undefined && snapshot.selection.paragraphs > 0

	return (
		<aside
			aria-label={t("previewDocxStylesPane")}
			data-preview-surface
			className="flex w-64 max-w-[85%] shrink-0 flex-col border-l bg-background max-sm:absolute max-sm:inset-y-0 max-sm:right-0 max-sm:z-20 max-sm:shadow-lg"
			onKeyDown={event => {
				if (event.key === "Escape" && !event.defaultPrevented) {
					event.preventDefault()
					props.focusEditor()
				}
			}}
		>
			<div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-2">
				<h2 className="text-sm font-semibold">{t("previewDocxStylesPane")}</h2>
				<TooltipIconButton
					label={t("previewDocxStylesPaneClose")}
					onClick={props.onClose}
				>
					<XIcon />
				</TooltipIconButton>
			</div>
			<div className="relative flex shrink-0 items-center px-3 py-2">
				<SearchIcon
					aria-hidden
					className="pointer-events-none absolute left-5 size-3.5 text-muted-foreground"
				/>
				<Input
					type="search"
					aria-label={t("previewDocxStylesFilter")}
					placeholder={t("previewDocxStylesFilter")}
					value={query}
					className="pl-7 leading-5"
					onChange={event => {
						setQuery(event.target.value)
					}}
				/>
			</div>
			<ul
				aria-label={t("previewDocxStylesPane")}
				className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2"
			>
				{shown.length === 0 ? <li className="px-2 py-1.5 text-sm text-muted-foreground">{t("previewDocxStylesNone")}</li> : null}
				{shown.map(entry => (
					<DocxStyleRow
						key={styleEntryKey(entry)}
						entry={entry}
						label={label(entry)}
						current={styleEntryCurrent(entry, snapshot?.paragraph)}
						canApply={canApply}
						canModify={canModify}
						canMatch={canMatch}
						onApply={applyEntry}
						onModify={openModify}
						onMatch={matchSelection}
					/>
				))}
			</ul>
			<div className="shrink-0 border-t px-3 py-2">
				<Button
					variant="outline"
					size="sm"
					className="w-full"
					disabled={!canCreate}
					onClick={openNew}
				>
					<PlusIcon data-icon="inline-start" />
					{t("previewDocxNewStyleAction")}
				</Button>
			</div>
			<DocxStyleDialog
				editor={editor}
				state={dialog}
				entries={entries}
				fonts={props.fonts}
				theme={props.theme}
				onChange={form => {
					setDialog(previous => (previous === null ? previous : { ...previous, form }))
				}}
				onClose={() => {
					setDialog(null)
				}}
				onSubmit={command => {
					execute(command)
					setDialog(null)
					focusEditor()
				}}
			/>
		</aside>
	)
}

// One style in the pane: a press applies it, its menu modifies it or updates it to match the selection. Primitive
// props, so a row re-renders only when what it shows changed.
function DocxStyleRow({
	entry,
	label,
	current,
	canApply,
	canModify,
	canMatch,
	onApply,
	onModify,
	onMatch
}: {
	entry: DocxStyleEntry
	label: string
	current: boolean
	canApply: boolean
	canModify: boolean
	canMatch: boolean
	onApply: (entry: DocxStyleEntry) => void
	onModify: (id: string) => void
	onMatch: (id: string) => void
}) {
	const { t } = useTranslation("preview")
	const id = entry.id

	return (
		<li className={cn("group flex items-center gap-1 rounded-md", current && "bg-accent")}>
			<button
				type="button"
				aria-current={current ? "true" : undefined}
				disabled={!canApply || entry.locked}
				className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-2 py-1 text-left hover:bg-muted disabled:opacity-50"
				onClick={() => {
					onApply(entry)
				}}
			>
				<StylePreviewLabel
					entry={entry}
					label={label}
				/>
				<span
					aria-hidden
					className="shrink-0 text-xs text-muted-foreground"
				>
					{kindMark(entry)}
				</span>
			</button>
			{id === null ? null : (
				<DropdownMenu>
					<DropdownMenuTrigger
						render={
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t("previewDocxStyleActions", { name: label })}
								disabled={!canModify}
								className={REVEAL_CLASS.plain}
							/>
						}
					>
						<EllipsisIcon />
					</DropdownMenuTrigger>
					<DropdownMenuContent data-preview-surface>
						<DropdownMenuItem
							disabled={entry.kept}
							onClick={() => {
								onModify(id)
							}}
						>
							{t("previewDocxModifyStyleAction")}
						</DropdownMenuItem>
						<DropdownMenuItem
							disabled={!canMatch || entry.kept}
							onClick={() => {
								onMatch(id)
							}}
						>
							{t("previewDocxUpdateStyleToMatch")}
						</DropdownMenuItem>
						{entry.kept ? (
							<p className="max-w-56 px-2 py-1.5 text-xs text-muted-foreground">{t("previewDocxStyleKeptInRtf")}</p>
						) : null}
					</DropdownMenuContent>
				</DropdownMenu>
			)}
		</li>
	)
}

const ALIGNMENTS = [
	{ value: "", label: "previewDocxStyleAlignInherit" },
	{ value: "start", label: "previewDocxAlignStart" },
	{ value: "center", label: "previewDocxAlignCenter" },
	{ value: "end", label: "previewDocxAlignEnd" },
	{ value: "justify", label: "previewDocxAlignJustify" }
] as const

const LINE_RULES = [
	{ value: "auto", label: "previewDocxLineSpacingMultiple" },
	{ value: "atLeast", label: "previewDocxLineSpacingAtLeast" },
	{ value: "exact", label: "previewDocxLineSpacingExact" }
] as const

const NONE = "__none__"

// The values of the style a new style is based on, as the dialog shows them (null: based on none; a character
// style's "" is the default character style, or text in no style where the document has none).
function newStyleBase(editor: PagedEditor, state: NonNullable<DialogState>): DocxStyleForm | null {
	if (state.modifying !== null) {
		return null
	}

	const form = state.form
	const id = form.basedOn !== "" ? form.basedOn : form.kind === "character" ? docxDefaultStyleId(editor, "character") : null
	const unstyled = form.kind === "character" ? docxUnstyledValues(editor) : undefined
	const values = id === null ? unstyled : docxStyleValues(editor, id)

	return values === undefined ? null : styleFormOf(values)
}

// Word's Create New Style from Formatting / Modify Style: name, type, based on, the next paragraph's style, the
// font and the paragraph's alignment and spacing.
function DocxStyleDialog({
	editor,
	state,
	entries,
	fonts,
	theme,
	onChange,
	onClose,
	onSubmit
}: {
	editor: PagedEditor
	state: DialogState
	entries: readonly DocxStyleEntry[]
	fonts: readonly DocxFontChoice[]
	theme: readonly (readonly DocxSwatch[])[]
	onChange: (form: DocxStyleForm) => void
	onClose: () => void
	onSubmit: (command: DocxEditorCommand) => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const form = state?.form
	const modifying = state?.modifying ?? null
	const nameEditable =
		state !== null && (state.modifying === null || entries.find(entry => entry.id === state.modifying)?.custom === true)
	// A name another style (or a built-in one) has: refused by the command.
	const nameTaken =
		state !== null &&
		form !== undefined &&
		form.name.trim() !== "" &&
		(state.modifying === null || form.name.trim() !== state.initial.name.trim()) &&
		!docxStyleNameFree(editor, form.name, state.modifying ?? undefined)
	// A new style writes only what differs from the style it is based on.
	const command =
		state === null || nameTaken
			? undefined
			: styleDialogCommand(state.modifying, state.initial, state.form, newStyleBase(editor, state))
	// A style is never based on itself or on a style based on it.
	const excluded = modifying === null ? undefined : docxStyleDescendants(editor, modifying)
	const set = (patch: Partial<DocxStyleForm>): void => {
		if (form !== undefined) {
			onChange({ ...form, ...patch })
		}
	}
	const label = useStyleEntryLabel()
	const ofKind = (kind: "paragraph" | "character") =>
		entries.filter(entry => entry.id !== null && entry.kind === kind && entry.id !== modifying && excluded?.has(entry.id) !== true)
	// The styles the pane lists, and those the field holds or opened with (`held`) that are not among them (a hidden
	// one, or a next style based on this one), so each shows by its name and can be chosen again.
	const choices = (kind: "paragraph" | "character", none: string, held: readonly (string | undefined)[]) => {
		const listed = ofKind(kind).map(entry => ({ value: entry.id ?? "", label: label(entry) }))
		const unlisted = [...new Set(held)].flatMap(id => {
			const values = id === undefined || id === "" || listed.some(item => item.value === id) ? undefined : docxStyleValues(editor, id)

			return values?.kind === kind ? [{ value: values.id, label: values.name }] : []
		})

		return [{ value: NONE, label: none }, ...listed, ...unlisted]
	}

	return (
		<FormDialog
			open={state !== null}
			pending={false}
			title={t(state?.modifying === null ? "previewDocxNewStyleTitle" : "previewDocxModifyStyleTitle")}
			description={t("previewDocxStyleDialogBody")}
			submitLabel={t(state?.modifying === null ? "previewDocxNewStyleSubmit" : "previewDocxApplyAction")}
			cancelLabel={t("common:cancel")}
			canSubmit={command !== null && command !== undefined}
			wide
			onOpenChange={open => {
				if (!open) {
					onClose()
				}
			}}
			onSubmit={(event: SubmitEvent) => {
				event.preventDefault()

				if (command !== null && command !== undefined) {
					onSubmit(command)
				}
			}}
		>
			{form === undefined ? null : (
				<FieldGroup className="grid grid-cols-2 gap-4">
					<Field className="col-span-2">
						<FieldLabel htmlFor="docx-style-name">{t("previewDocxStyleName")}</FieldLabel>
						<Input
							id="docx-style-name"
							value={form.name}
							disabled={!nameEditable}
							maxLength={253}
							aria-invalid={nameTaken || undefined}
							onChange={event => {
								set({ name: event.target.value })
							}}
						/>
						{nameTaken ? <FieldError>{t("previewDocxStyleNameTaken")}</FieldError> : null}
					</Field>
					{state?.modifying === null ? (
						<DocxChoiceField
							label={t("previewDocxStyleType")}
							value={form.kind}
							items={[
								{ value: "paragraph", label: t("previewDocxStyleTypeParagraph") },
								{ value: "character", label: t("previewDocxStyleTypeCharacter") }
							]}
							onChange={kind => {
								// A style is based on one of its own type: a paragraph style on the default one, a character
								// style on the default character style ("").
								set({
									kind,
									basedOn:
										kind === form.kind
											? form.basedOn
											: kind === "paragraph"
												? (docxDefaultStyleId(editor, "paragraph") ?? "")
												: "",
									next: ""
								})
							}}
						/>
					) : null}
					<DocxChoiceField
						label={t("previewDocxStyleBasedOn")}
						value={form.basedOn === "" ? NONE : form.basedOn}
						items={choices(
							form.kind,
							t(form.kind === "character" ? "previewDocxStyleDefaultCharacterBase" : "previewDocxStyleNoBase"),
							[state?.initial.basedOn, form.basedOn]
						)}
						onChange={basedOn => {
							set({ basedOn: basedOn === NONE ? "" : basedOn })
						}}
					/>
					{form.kind === "paragraph" ? (
						<DocxChoiceField
							label={t("previewDocxStyleNext")}
							value={form.next === "" ? NONE : form.next}
							items={choices("paragraph", t("previewDocxStyleNextSame"), [state?.initial.next, form.next])}
							onChange={next => {
								set({ next: next === NONE ? "" : next })
							}}
						/>
					) : null}
					<Field>
						<FieldLabel htmlFor="docx-style-font">{t("previewDocxStyleFont")}</FieldLabel>
						<Input
							id="docx-style-font"
							list="docx-style-fonts"
							value={form.font}
							maxLength={31}
							onChange={event => {
								set({ font: event.target.value })
							}}
						/>
						<datalist id="docx-style-fonts">
							{fonts
								.filter(font => font.role === undefined)
								.map(font => (
									<option
										key={font.family}
										value={font.name}
									/>
								))}
						</datalist>
					</Field>
					<Field>
						<FieldLabel htmlFor="docx-style-size">{t("previewDocxStyleSize")}</FieldLabel>
						<Input
							id="docx-style-size"
							inputMode="decimal"
							value={form.size}
							onChange={event => {
								set({ size: event.target.value })
							}}
						/>
					</Field>
					<div className="col-span-2 flex flex-wrap items-center gap-1">
						{(["bold", "italic", "underline", "strike"] as const).map(key => (
							<Button
								key={key}
								type="button"
								variant="outline"
								size="sm"
								aria-pressed={form[key]}
								className={cn(form[key] && "bg-accent")}
								onClick={() => {
									set({ [key]: !form[key] })
								}}
							>
								{t(TOGGLE_LABELS[key])}
							</Button>
						))}
						<Popover>
							<PopoverTrigger
								render={
									<Button
										type="button"
										variant="outline"
										size="sm"
										aria-label={t("previewDocxStyleColor")}
									/>
								}
							>
								<PaletteIcon data-icon="inline-start" />
								<span
									aria-hidden
									className="size-3 rounded-sm border"
									style={{ background: form.color === "" ? "currentColor" : `#${form.color}` }}
								/>
							</PopoverTrigger>
							<PopoverContent
								data-preview-surface
								className="w-auto"
							>
								<DocxColorGrid
									theme={theme}
									standard={STANDARD_SWATCHES}
									chosen={form.color === "" ? "auto" : form.color}
									none={{ label: t("previewOfficeColorAutomatic"), key: "auto" }}
									onPick={swatch => {
										set({ color: swatch === null ? "" : swatch.rgb.toUpperCase() })
									}}
								/>
							</PopoverContent>
						</Popover>
					</div>
					{form.kind === "paragraph" ? (
						<>
							<DocxChoiceField
								label={t("previewDocxStyleAlignment")}
								value={form.align}
								items={ALIGNMENTS.map(item => ({ value: item.value, label: t(item.label) }))}
								onChange={align => {
									set({ align })
								}}
							/>
							<div />
							<Field>
								<FieldLabel htmlFor="docx-style-before">{t("previewDocxSpaceBefore")}</FieldLabel>
								<Input
									id="docx-style-before"
									inputMode="decimal"
									value={form.before}
									onChange={event => {
										set({ before: event.target.value })
									}}
								/>
							</Field>
							<Field>
								<FieldLabel htmlFor="docx-style-after">{t("previewDocxSpaceAfter")}</FieldLabel>
								<Input
									id="docx-style-after"
									inputMode="decimal"
									value={form.after}
									onChange={event => {
										set({ after: event.target.value })
									}}
								/>
							</Field>
							<DocxChoiceField
								label={t("previewDocxLineSpacingRule")}
								value={form.rule}
								items={LINE_RULES.map(item => ({ value: item.value, label: t(item.label) }))}
								onChange={rule => {
									set({ rule, at: lineSpacingAtForRule(form.at, form.rule, rule) })
								}}
							/>
							<Field>
								<FieldLabel htmlFor="docx-style-at">{t("previewDocxLineSpacingAt")}</FieldLabel>
								<Input
									id="docx-style-at"
									inputMode="decimal"
									value={form.at}
									onChange={event => {
										set({ at: event.target.value })
									}}
								/>
							</Field>
						</>
					) : null}
					{command === null ? <FieldError className="col-span-2">{t("previewDocxStyleInvalid")}</FieldError> : null}
				</FieldGroup>
			)}
		</FormDialog>
	)
}

const TOGGLE_LABELS = {
	bold: "previewDocxBold",
	italic: "previewDocxItalic",
	underline: "previewDocxUnderline",
	strike: "previewDocxStrikethrough"
} as const
