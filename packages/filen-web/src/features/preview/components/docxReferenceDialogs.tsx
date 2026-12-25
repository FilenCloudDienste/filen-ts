import { useId, useState, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import {
	crossReferenceRefusal,
	parseDocxEditorCommand,
	type DocxCaptionFormat,
	type DocxCaptionPart,
	type DocxCaptionPosition,
	type DocxCrossReferenceShow,
	type DocxCrossReferenceTarget,
	type DocxEditorCommandType
} from "@filen/office/core/docx/edit"
import {
	commandHeldOf,
	docxBookmarks,
	docxCaptionLabels,
	docxReferenceTargets,
	type DocxReferenceTargets,
	type PagedEditor
} from "@filen/office/core/docx/paged"
import { DocxChoiceField, DocxPickRows } from "@/features/preview/components/docxFields"
import { usableBookmarks } from "@/features/preview/components/docxInsert.logic"
import { selectedText } from "@/features/preview/components/docxEditorFind.logic"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import type { PreviewKey } from "@/lib/i18n"

// The References tab's dialogs: Insert Caption, Insert Table of Figures, Cross-reference and Mark Entry. Each reads
// what it lists once as it opens (one walk of the body) and runs its command through the host.

export interface DocxReferenceDialogProps {
	editor: PagedEditor
	enabled: (type: DocxEditorCommandType) => boolean
	run: (value: object) => boolean
	close: () => void
}

function submitted(event: SubmitEvent, submit: () => void): void {
	event.preventDefault()
	submit()
}

// The labels a caption command takes (a document's own may be ones it refuses).
function usableLabels(labels: readonly string[]): string[] {
	return labels.filter(label => parseDocxEditorCommand({ type: "toc.insertFigures", label, hyperlinks: true }) !== undefined)
}

// ---- captions -----------------------------------------------------------------------------------------------

const CAPTION_FORMATS: readonly { value: DocxCaptionFormat; label: string }[] = [
	{ value: "ARABIC", label: "1, 2, 3, …" },
	{ value: "alphabetic", label: "a, b, c, …" },
	{ value: "ALPHABETIC", label: "A, B, C, …" },
	{ value: "roman", label: "i, ii, iii, …" },
	{ value: "ROMAN", label: "I, II, III, …" }
]

const CAPTION_FIRST: Readonly<Record<DocxCaptionFormat, string>> = {
	ARABIC: "1",
	alphabetic: "a",
	ALPHABETIC: "A",
	roman: "i",
	ROMAN: "I"
}

// What goes between the number and the caption's text.
const SEPARATORS = [": ", ". ", " – ", " "] as const

const SEPARATOR_LABELS: Readonly<Record<(typeof SEPARATORS)[number], PreviewKey>> = {
	": ": "previewDocxCaptionSeparatorColon",
	". ": "previewDocxCaptionSeparatorPeriod",
	" – ": "previewDocxCaptionSeparatorDash",
	" ": "previewDocxCaptionSeparatorSpace"
}

export function DocxCaptionDialog({ editor, enabled, run, close }: DocxReferenceDialogProps) {
	const { t } = useTranslation("preview")
	const [labels] = useState(() => usableLabels(docxCaptionLabels(editor)))
	const [label, setLabel] = useState(labels[0] ?? "Figure")
	const [custom, setCustom] = useState("")
	const [text, setText] = useState("")
	const [separator, setSeparator] = useState<(typeof SEPARATORS)[number]>(": ")
	const [position, setPosition] = useState<DocxCaptionPosition>("below")
	const [format, setFormat] = useState<DocxCaptionFormat>("ARABIC")
	const [excludeLabel, setExcludeLabel] = useState(false)
	const textId = useId()
	const customId = useId()
	const excludeId = useId()
	const chosen = custom.trim() === "" ? label : custom.trim()
	const command = {
		type: "caption.insert",
		label: chosen,
		position,
		format,
		excludeLabel,
		text: text.trim() === "" ? "" : `${separator}${text.trim()}`
	}
	const labelRefused = custom.trim() !== "" && usableLabels([custom.trim()]).length === 0
	const valid = enabled("caption.insert") && parseDocxEditorCommand(command) !== undefined
	const preview = `${excludeLabel ? "" : `${chosen} `}${CAPTION_FIRST[format]}${command.text}`

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewDocxCaptionTitle")}
			description={t("previewDocxCaptionDescription")}
			submitLabel={t("previewDocxInsertAction")}
			cancelLabel={t("previewDocxCancelAction")}
			canSubmit={valid}
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
			onSubmit={event => {
				submitted(event, () => {
					if (valid && run(command)) {
						close()
					}
				})
			}}
		>
			<p
				className="truncate rounded-lg border px-2.5 py-1.5 text-sm italic"
				aria-live="polite"
			>
				{preview}
			</p>
			<Field>
				<FieldLabel htmlFor={textId}>{t("previewDocxCaptionText")}</FieldLabel>
				<Input
					id={textId}
					value={text}
					autoFocus
					maxLength={240}
					onChange={event => {
						setText(event.target.value)
					}}
				/>
			</Field>
			<DocxChoiceField
				label={t("previewDocxCaptionLabel")}
				value={label}
				items={labels.map(item => ({ value: item, label: item }))}
				onChange={setLabel}
			/>
			<Field data-invalid={labelRefused ? true : undefined}>
				<FieldLabel htmlFor={customId}>{t("previewDocxCaptionNewLabel")}</FieldLabel>
				<Input
					id={customId}
					value={custom}
					maxLength={40}
					aria-invalid={labelRefused ? true : undefined}
					onChange={event => {
						setCustom(event.target.value)
					}}
				/>
				{labelRefused ? <FieldError>{t("previewDocxCaptionLabelInvalid")}</FieldError> : null}
			</Field>
			<DocxChoiceField
				label={t("previewDocxCaptionSeparator")}
				value={separator}
				items={SEPARATORS.map(item => ({ value: item, label: t(SEPARATOR_LABELS[item]) }))}
				onChange={setSeparator}
			/>
			<DocxChoiceField
				label={t("previewDocxCaptionPosition")}
				value={position}
				items={[
					{ value: "below", label: t("previewDocxCaptionBelow") },
					{ value: "above", label: t("previewDocxCaptionAbove") }
				]}
				onChange={setPosition}
			/>
			<DocxChoiceField
				label={t("previewDocxCaptionNumbering")}
				value={format}
				items={CAPTION_FORMATS}
				onChange={setFormat}
			/>
			<Field orientation="horizontal">
				<FieldLabel htmlFor={excludeId}>{t("previewDocxCaptionExcludeLabel")}</FieldLabel>
				<Switch
					id={excludeId}
					checked={excludeLabel}
					onCheckedChange={setExcludeLabel}
				/>
			</Field>
		</FormDialog>
	)
}

// ---- table of figures --------------------------------------------------------------------------------------

export function DocxFiguresDialog({ editor, enabled, run, close }: DocxReferenceDialogProps) {
	const { t } = useTranslation("preview")
	const [labels] = useState(() => usableLabels(docxCaptionLabels(editor)))
	const [label, setLabel] = useState(labels[0] ?? "Figure")
	const [hyperlinks, setHyperlinks] = useState(true)
	const id = useId()
	const valid = enabled("toc.insertFigures")

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewDocxFiguresTitle")}
			description={t("previewDocxFiguresDescription")}
			submitLabel={t("previewDocxInsertAction")}
			cancelLabel={t("previewDocxCancelAction")}
			canSubmit={valid}
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
			onSubmit={event => {
				submitted(event, () => {
					if (valid && run({ type: "toc.insertFigures", label, hyperlinks })) {
						close()
					}
				})
			}}
		>
			<DocxChoiceField
				label={t("previewDocxCaptionLabel")}
				value={label}
				items={labels.map(item => ({ value: item, label: item }))}
				onChange={setLabel}
			/>
			<Field orientation="horizontal">
				<FieldLabel htmlFor={id}>{t("previewDocxTocHyperlinks")}</FieldLabel>
				<Switch
					id={id}
					checked={hyperlinks}
					onCheckedChange={setHyperlinks}
				/>
			</Field>
		</FormDialog>
	)
}

// ---- cross-references ---------------------------------------------------------------------------------------

// Word's Reference type: headings, numbered items, bookmarks, notes, or the captions of a label ("caption:Figure").
type ReferenceKind = "heading" | "numbered" | "bookmark" | "footnote" | "endnote" | `caption:${string}`

// What a reference shows: Word's Insert reference to.
type ReferenceShow = DocxCrossReferenceShow | `caption-${DocxCaptionPart}`

const SHOW_LABELS: Readonly<Record<ReferenceShow, PreviewKey>> = {
	text: "previewDocxRefShowText",
	number: "previewDocxRefShowNumber",
	numberNoContext: "previewDocxRefShowNumberNoContext",
	numberFullContext: "previewDocxRefShowNumberFullContext",
	page: "previewDocxRefShowPage",
	position: "previewDocxRefShowPosition",
	note: "previewDocxRefShowNote",
	noteFormatted: "previewDocxRefShowNoteFormatted",
	"caption-whole": "previewDocxRefShowCaption",
	"caption-label": "previewDocxRefShowCaptionLabel",
	"caption-text": "previewDocxRefShowCaptionText"
}

function showsOf(kind: ReferenceKind): readonly ReferenceShow[] {
	if (kind === "footnote" || kind === "endnote") {
		return ["note", "page", "position", "noteFormatted"]
	}

	if (kind.startsWith("caption:")) {
		return ["caption-whole", "caption-label", "caption-text", "page", "position"]
	}

	return ["text", "page", "number", "numberNoContext", "numberFullContext", "position"]
}

interface ReferenceItem {
	readonly label: string
	readonly target: DocxCrossReferenceTarget
}

function itemsOf(targets: DocxReferenceTargets, kind: ReferenceKind, part: DocxCaptionPart): ReferenceItem[] {
	switch (kind) {
		case "heading":
		case "numbered":
			return (kind === "heading" ? targets.headings : targets.numbered).map(entry => ({
				label: entry.number === "" ? entry.text : `${entry.number} ${entry.text}`,
				target: { kind: "paragraph", pos: entry.pos }
			}))
		case "bookmark":
			return targets.bookmarks.map(bookmark => ({ label: bookmark.name, target: { kind: "bookmark", name: bookmark.name } }))
		case "footnote":
		case "endnote":
			return targets.notes
				.filter(note => note.kind === kind)
				.map(note => ({ label: note.label, target: { kind: "note", pos: note.pos } }))
		default: {
			const label = kind.slice("caption:".length).toLowerCase()

			return targets.captions
				.filter(caption => caption.label.toLowerCase() === label)
				.map(caption => ({ label: caption.text, target: { kind: "caption", pos: caption.pos, part } }))
		}
	}
}

// Outside the body (a header, footer or note) a reference goes to a bookmark alone: the hidden bookmark a heading,
// numbered item, caption or note takes is the body's, made in the same step as the field.
function bookmarksOnly(editor: PagedEditor): DocxReferenceTargets {
	return { headings: [], numbered: [], captions: [], labels: [], notes: [], bookmarks: docxBookmarks(editor) }
}

function shownValue(show: ReferenceShow): DocxCrossReferenceShow {
	return show.startsWith("caption-") ? "text" : (show as DocxCrossReferenceShow)
}

// Whether the document's format holds a reference showing `show`, whatever it refers to.
function referenceHeld(editor: PagedEditor, show: ReferenceShow, hyperlink: boolean, position: boolean): boolean {
	return commandHeldOf(editor, {
		type: "crossref.insert",
		target: { kind: "paragraph", pos: 0 },
		show: shownValue(show),
		hyperlink,
		position
	})
}

export function DocxCrossReferenceDialog({ editor, enabled, run, close }: DocxReferenceDialogProps) {
	const { t } = useTranslation("preview")
	const [inBody] = useState(() => editor.session === editor.body.session)
	const [targets] = useState(() => {
		const found = inBody ? docxReferenceTargets(editor) : bookmarksOnly(editor)

		return { ...found, bookmarks: usableBookmarks(found.bookmarks) }
	})
	const [kind, setKind] = useState<ReferenceKind>(inBody ? "heading" : "bookmark")
	// Those the document's format holds: an OpenDocument text a page number alone, as a link.
	const heldShows = (of: ReferenceKind): readonly ReferenceShow[] =>
		showsOf(of).filter(value => referenceHeld(editor, value, true, false))
	const [show, setShow] = useState<ReferenceShow>(heldShows(kind)[0] ?? "text")
	const [selected, setSelected] = useState(-1)
	const [hyperlink, setHyperlink] = useState(true)
	const [position, setPosition] = useState(false)
	const linkId = useId()
	const positionId = useId()
	const part: DocxCaptionPart = show.startsWith("caption-") ? (show.slice("caption-".length) as DocxCaptionPart) : "whole"
	const items = itemsOf(targets, kind, part)
	const item = items[selected]
	const showValue = shownValue(show)
	const offersPosition = showValue !== "position" && referenceHeld(editor, show, true, true)
	const offersPlain = referenceHeld(editor, show, false, false)
	const command =
		item === undefined
			? undefined
			: { type: "crossref.insert", target: item.target, show: showValue, hyperlink, position: offersPosition && position }
	const refusal = item === undefined ? undefined : crossReferenceRefusal(editor, item.target)
	const valid =
		enabled("crossref.insert") && command !== undefined && refusal === undefined && parseDocxEditorCommand(command) !== undefined
	const kinds: { value: ReferenceKind; label: string }[] = inBody
		? [
				{ value: "heading", label: t("previewDocxRefKindHeading") },
				{ value: "numbered", label: t("previewDocxRefKindNumbered") },
				{ value: "bookmark", label: t("previewDocxRefKindBookmark") },
				{ value: "footnote", label: t("previewDocxRefKindFootnote") },
				{ value: "endnote", label: t("previewDocxRefKindEndnote") },
				...targets.labels.map(label => ({ value: `caption:${label}` as const, label }))
			]
		: [{ value: "bookmark", label: t("previewDocxRefKindBookmark") }]

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewDocxRefTitle")}
			description={t("previewDocxRefDescription")}
			submitLabel={t("previewDocxInsertAction")}
			cancelLabel={t("previewDocxCancelAction")}
			canSubmit={valid}
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
			onSubmit={event => {
				submitted(event, () => {
					if (valid && run(command)) {
						close()
					}
				})
			}}
		>
			<DocxChoiceField
				label={t("previewDocxRefKind")}
				value={kind}
				items={kinds}
				onChange={next => {
					setKind(next)
					setShow(heldShows(next)[0] ?? "text")
					setSelected(-1)
				}}
			/>
			<DocxChoiceField
				label={t("previewDocxRefShow")}
				value={show}
				items={heldShows(kind).map(value => ({ value, label: t(SHOW_LABELS[value]) }))}
				onChange={setShow}
			/>
			{items.length === 0 ? (
				<p className="text-sm text-muted-foreground">{t("previewDocxRefNone")}</p>
			) : (
				<DocxPickRows
					labels={items.map(entry => entry.label)}
					label={t("previewDocxRefItems")}
					selected={selected}
					onSelect={setSelected}
				/>
			)}
			{refusal === "self" ? (
				<p
					className="text-sm text-muted-foreground"
					aria-live="polite"
				>
					{t("previewDocxRefSelf")}
				</p>
			) : null}
			{offersPlain ? (
				<Field orientation="horizontal">
					<FieldLabel htmlFor={linkId}>{t("previewDocxRefHyperlink")}</FieldLabel>
					<Switch
						id={linkId}
						checked={hyperlink}
						onCheckedChange={setHyperlink}
					/>
				</Field>
			) : null}
			{offersPosition ? (
				<Field orientation="horizontal">
					<FieldLabel htmlFor={positionId}>{t("previewDocxRefIncludePosition")}</FieldLabel>
					<Switch
						id={positionId}
						checked={position}
						onCheckedChange={setPosition}
					/>
				</Field>
			) : null}
		</FormDialog>
	)
}

// ---- index entries --------------------------------------------------------------------------------------------

// The selection's text as an entry: without the characters an XE field's code uses.
function entrySeed(editor: PagedEditor): string {
	return (selectedText(editor.session) ?? "")
		.replace(/["\\:]/g, "")
		.trim()
		.slice(0, 255)
}

// One text of an index entry, saying what it can't hold.
function IndexTextField({
	label,
	value,
	maxLength,
	autoFocus,
	onChange
}: {
	label: string
	value: string
	maxLength: number
	autoFocus?: boolean
	onChange: (value: string) => void
}) {
	const { t } = useTranslation("preview")
	const id = useId()
	const entry = value.trim()
	const refused = entry !== "" && parseDocxEditorCommand({ type: "index.mark", entry }) === undefined

	return (
		<Field data-invalid={refused ? true : undefined}>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
			<Input
				id={id}
				value={value}
				autoFocus={autoFocus}
				maxLength={maxLength}
				aria-invalid={refused ? true : undefined}
				onChange={event => {
					onChange(event.target.value)
				}}
			/>
			{refused ? <FieldError>{t("previewDocxIndexTextInvalid")}</FieldError> : null}
		</Field>
	)
}

export function DocxIndexEntryDialog({ editor, enabled, run, close }: DocxReferenceDialogProps) {
	const { t } = useTranslation("preview")
	const [entry, setEntry] = useState(() => entrySeed(editor))
	const [subentry, setSubentry] = useState("")
	const [see, setSee] = useState("")
	const [bold, setBold] = useState(false)
	const [italic, setItalic] = useState(false)
	const boldId = useId()
	const italicId = useId()
	const command = {
		type: "index.mark",
		entry: entry.trim(),
		...(subentry.trim() === "" ? {} : { subentry: subentry.trim() }),
		...(see.trim() === "" ? {} : { see: see.trim() }),
		...(bold ? { bold } : {}),
		...(italic ? { italic } : {})
	}
	const valid = enabled("index.mark") && parseDocxEditorCommand(command) !== undefined

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewDocxIndexTitle")}
			description={t("previewDocxIndexDescription")}
			submitLabel={t("previewDocxIndexMarkAction")}
			cancelLabel={t("previewDocxCancelAction")}
			canSubmit={valid}
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
			onSubmit={event => {
				submitted(event, () => {
					if (valid && run(command)) {
						close()
					}
				})
			}}
		>
			<IndexTextField
				label={t("previewDocxIndexEntry")}
				value={entry}
				autoFocus
				maxLength={255}
				onChange={setEntry}
			/>
			<IndexTextField
				label={t("previewDocxIndexSubentry")}
				value={subentry}
				maxLength={255}
				onChange={setSubentry}
			/>
			<IndexTextField
				label={t("previewDocxIndexSee")}
				value={see}
				maxLength={240}
				onChange={setSee}
			/>
			<Field orientation="horizontal">
				<FieldLabel htmlFor={boldId}>{t("previewDocxIndexBold")}</FieldLabel>
				<Switch
					id={boldId}
					checked={bold}
					onCheckedChange={setBold}
				/>
			</Field>
			<Field orientation="horizontal">
				<FieldLabel htmlFor={italicId}>{t("previewDocxIndexItalic")}</FieldLabel>
				<Switch
					id={italicId}
					checked={italic}
					onCheckedChange={setItalic}
				/>
			</Field>
		</FormDialog>
	)
}
