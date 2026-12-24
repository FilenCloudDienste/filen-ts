import { useEffect, useId, useLayoutEffect, useRef, useState, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import {
	DOCX_SOURCE_TYPES,
	MERGE_FIELD_NAME_MAX,
	MERGE_TEXT_MAX,
	canAddSources,
	documentSources,
	insertableMergeField,
	loadedSources,
	mergeRecipients,
	mergeRecord,
	parseDocxEditorCommand,
	type BibliographySources,
	type DocxNewSource,
	type DocxSource,
	type DocxSourcePerson,
	type DocxSourceType
} from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { DocxChoiceField, DocxPickRows } from "@/features/preview/components/docxFields"
import { readTextFileDetected } from "@/features/preview/lib/encodingGuess"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import type { PreviewKey } from "@/lib/i18n"

// The References tab's citation and mail merge dialogs: Insert Citation (a source of the document's list, or a new
// one), Insert Merge Field, Select Recipients (a delimited text file read in the browser) and Preview Results.

export interface DocxCitationDialogProps {
	editor: PagedEditor
	enabled: (type: "citation.insert" | "merge.insertField" | "merge.recipients" | "merge.preview") => boolean
	// `keepFocus`: the dialog stays open after the command, so the document does not take the focus.
	run: (value: object, options?: { keepFocus?: boolean }) => boolean
	close: () => void
}

function submitted(event: SubmitEvent, submit: () => void): void {
	event.preventDefault()
	submit()
}

// ---- citations ------------------------------------------------------------------------------------------------

const TYPE_LABELS: Readonly<Record<DocxSourceType, PreviewKey>> = {
	Book: "previewDocxSourceTypeBook",
	BookSection: "previewDocxSourceTypeBookSection",
	JournalArticle: "previewDocxSourceTypeJournalArticle",
	ArticleInAPeriodical: "previewDocxSourceTypePeriodical",
	ConferenceProceedings: "previewDocxSourceTypeConference",
	Report: "previewDocxSourceTypeReport",
	InternetSite: "previewDocxSourceTypeWebSite",
	DocumentFromInternetSite: "previewDocxSourceTypeWebDocument",
	Misc: "previewDocxSourceTypeMisc"
}

// Types whose source is in something (a journal, book, conference or site), with volume, issue and pages.
const IN_CONTAINER: ReadonlySet<DocxSourceType> = new Set([
	"BookSection",
	"JournalArticle",
	"ArticleInAPeriodical",
	"ConferenceProceedings",
	"InternetSite",
	"DocumentFromInternetSite"
])
const ON_WEB: ReadonlySet<DocxSourceType> = new Set(["InternetSite", "DocumentFromInternetSite"])

// Word's author box: "Last, First Middle" or "First Middle Last", several separated by semicolons.
function sourcePersons(text: string): DocxSourcePerson[] {
	return text
		.split(";")
		.map(part => part.trim())
		.filter(part => part !== "")
		.map(part => {
			const comma = part.indexOf(",")
			const last = comma < 0 ? (part.split(/\s+/u).pop() ?? part) : part.slice(0, comma).trim()
			const given = (comma < 0 ? part.slice(0, part.length - last.length) : part.slice(comma + 1))
				.trim()
				.split(/\s+/u)
				.filter(name => name !== "")
			const first = given[0]
			const middle = given.slice(1).join(" ")

			return {
				last,
				...(first === undefined ? {} : { first }),
				...(middle === "" ? {} : { middle })
			}
		})
}

function sourceLabel(source: DocxSource): string {
	const author = source.corporate ?? source.authors.map(person => person.last).join(", ")
	const head = [author, source.year].filter(part => part !== undefined && part !== "").join(", ")

	return [head, source.title].filter(part => part !== undefined && part !== "").join(" — ") || source.tag
}

// The document's sources, read once as the dialog opens.
function useSources(editor: PagedEditor): BibliographySources | undefined {
	const context = editor.body.session.context
	const [sources, setSources] = useState(() => loadedSources(context))

	useEffect(() => {
		if (sources !== undefined) {
			return
		}

		let alive = true

		void documentSources(context).then(read => {
			if (alive) {
				setSources(read)
			}
		})

		return () => {
			alive = false
		}
	}, [context, sources])

	return sources
}

interface SourceDraft {
	type: DocxSourceType
	authors: string
	corporate: boolean
	title: string
	year: string
	city: string
	publisher: string
	container: string
	volume: string
	issue: string
	pages: string
	url: string
}

const EMPTY_DRAFT: SourceDraft = {
	type: "Book",
	authors: "",
	corporate: false,
	title: "",
	year: "",
	city: "",
	publisher: "",
	container: "",
	volume: "",
	issue: "",
	pages: "",
	url: ""
}

function draftSource(draft: SourceDraft): DocxNewSource {
	const text = (value: string): string | undefined => (value.trim() === "" ? undefined : value.trim())
	const kept = (values: Record<string, string | undefined>): Record<string, string> => {
		const out: Record<string, string> = {}

		for (const [key, value] of Object.entries(values)) {
			if (value !== undefined) {
				out[key] = value
			}
		}

		return out
	}
	const container = IN_CONTAINER.has(draft.type)

	return {
		type: draft.type,
		authors: draft.corporate ? [] : sourcePersons(draft.authors),
		...kept({
			corporate: draft.corporate ? text(draft.authors) : undefined,
			title: text(draft.title),
			year: text(draft.year),
			city: text(draft.city),
			publisher: text(draft.publisher),
			container: container ? text(draft.container) : undefined,
			volume: container ? text(draft.volume) : undefined,
			issue: container ? text(draft.issue) : undefined,
			pages: container ? text(draft.pages) : undefined,
			url: ON_WEB.has(draft.type) ? text(draft.url) : undefined
		})
	}
}

export function DocxCitationDialog({ editor, enabled, run, close }: DocxCitationDialogProps) {
	const { t } = useTranslation("preview")
	const sources = useSources(editor)
	const [canAdd] = useState(() => canAddSources(editor.body.session.context))
	const [mode, setMode] = useState<"existing" | "new">("existing")
	const [selected, setSelected] = useState(-1)
	const [draft, setDraft] = useState<SourceDraft>(EMPTY_DRAFT)
	const [cited, setCited] = useState("")
	const ids = {
		authors: useId(),
		corporate: useId(),
		title: useId(),
		year: useId(),
		city: useId(),
		publisher: useId(),
		container: useId(),
		volume: useId(),
		issue: useId(),
		pages: useId(),
		url: useId(),
		cited: useId()
	}
	const list = sources?.list ?? []
	const adding = mode === "new" || (list.length === 0 && canAdd)
	const pages = cited.trim() === "" ? {} : { pages: cited.trim() }
	const chosen = list[selected]
	const command = adding
		? { type: "citation.insert", source: draftSource(draft), ...pages }
		: chosen === undefined
			? undefined
			: { type: "citation.insert", tag: chosen.tag, ...pages }
	const valid =
		sources !== undefined && enabled("citation.insert") && command !== undefined && parseDocxEditorCommand(command) !== undefined
	const set = (key: keyof SourceDraft) => (value: string) => {
		setDraft(current => ({ ...current, [key]: value }))
	}
	const textField = (key: Exclude<keyof SourceDraft, "type" | "corporate">, label: PreviewKey, max = 255) => (
		<Field>
			<FieldLabel htmlFor={ids[key]}>{t(label)}</FieldLabel>
			<Input
				id={ids[key]}
				value={draft[key]}
				maxLength={max}
				onChange={event => {
					set(key)(event.target.value)
				}}
			/>
		</Field>
	)

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewDocxCitationTitle")}
			description={t("previewDocxCitationDescription")}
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
			{list.length > 0 && canAdd ? (
				<DocxChoiceField
					label={t("previewDocxCitationSource")}
					value={mode}
					items={[
						{ value: "existing", label: t("previewDocxCitationExisting") },
						{ value: "new", label: t("previewDocxCitationNew") }
					]}
					onChange={setMode}
				/>
			) : null}
			{sources?.apa === false ? <p className="text-sm text-muted-foreground">{t("previewDocxCitationOtherStyle")}</p> : null}
			{sources === undefined ? (
				<p className="text-sm text-muted-foreground">{t("previewDocxCitationLoading")}</p>
			) : adding ? (
				<>
					<DocxChoiceField
						label={t("previewDocxSourceType")}
						value={draft.type}
						items={DOCX_SOURCE_TYPES.map(value => ({ value, label: t(TYPE_LABELS[value]) }))}
						onChange={type => {
							setDraft(current => ({ ...current, type }))
						}}
					/>
					<Field>
						<FieldLabel htmlFor={ids.authors}>
							{t(draft.corporate ? "previewDocxSourceCorporateAuthor" : "previewDocxSourceAuthors")}
						</FieldLabel>
						<Input
							id={ids.authors}
							value={draft.authors}
							autoFocus
							maxLength={2000}
							placeholder={draft.corporate ? undefined : t("previewDocxSourceAuthorsHint")}
							onChange={event => {
								set("authors")(event.target.value)
							}}
						/>
					</Field>
					<Field orientation="horizontal">
						<FieldLabel htmlFor={ids.corporate}>{t("previewDocxSourceCorporate")}</FieldLabel>
						<Switch
							id={ids.corporate}
							checked={draft.corporate}
							onCheckedChange={corporate => {
								setDraft(current => ({ ...current, corporate }))
							}}
						/>
					</Field>
					{textField("title", "previewDocxSourceTitle")}
					{textField("year", "previewDocxSourceYear", 32)}
					{IN_CONTAINER.has(draft.type) ? (
						<>
							{textField("container", "previewDocxSourceContainer")}
							{textField("volume", "previewDocxSourceVolume", 32)}
							{textField("issue", "previewDocxSourceIssue", 32)}
							{textField("pages", "previewDocxSourcePages", 32)}
						</>
					) : null}
					{ON_WEB.has(draft.type) ? textField("url", "previewDocxSourceUrl", 2048) : null}
					{textField("city", "previewDocxSourceCity")}
					{textField("publisher", "previewDocxSourcePublisher")}
				</>
			) : list.length === 0 ? (
				<p className="text-sm text-muted-foreground">{t("previewDocxCitationNone")}</p>
			) : (
				<DocxPickRows
					labels={list.map(sourceLabel)}
					label={t("previewDocxCitationSources")}
					selected={selected}
					onSelect={setSelected}
				/>
			)}
			<Field>
				<FieldLabel htmlFor={ids.cited}>{t("previewDocxCitationPages")}</FieldLabel>
				<Input
					id={ids.cited}
					value={cited}
					maxLength={32}
					onChange={event => {
						setCited(event.target.value)
					}}
				/>
			</Field>
		</FormDialog>
	)
}

// ---- mail merge -----------------------------------------------------------------------------------------------

export function DocxMergeFieldDialog({ editor, enabled, run, close }: DocxCitationDialogProps) {
	const { t } = useTranslation("preview")
	const [recipients] = useState(() => mergeRecipients(editor.body.session.context))
	// The list's fields a merge field can name (a heading of control characters only, or too long, cannot).
	const [fields] = useState(
		() =>
			recipients?.fields.filter(
				field => field !== "" && parseDocxEditorCommand({ type: "merge.insertField", name: field }) !== undefined
			) ?? []
	)
	const [name, setName] = useState(fields[0] ?? "")
	const nameId = useId()
	const command = { type: "merge.insertField", name: name.trim() }
	const valid =
		enabled("merge.insertField") && parseDocxEditorCommand(command) !== undefined && insertableMergeField(command.name, recipients)

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewDocxMergeFieldTitle")}
			description={t("previewDocxMergeFieldDescription")}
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
			{fields.length === 0 ? null : (
				<DocxPickRows
					labels={fields}
					label={t("previewDocxMergeFieldList")}
					selected={fields.indexOf(name.trim())}
					onSelect={index => {
						setName(fields[index] ?? "")
					}}
				/>
			)}
			<Field>
				<FieldLabel htmlFor={nameId}>{t("previewDocxMergeFieldName")}</FieldLabel>
				<Input
					id={nameId}
					value={name}
					autoFocus
					maxLength={MERGE_FIELD_NAME_MAX}
					onChange={event => {
						setName(event.target.value)
					}}
				/>
				{name.trim() !== "" && !valid ? <FieldError>{t("previewDocxMergeFieldNameInvalid")}</FieldError> : null}
			</Field>
		</FormDialog>
	)
}

export function DocxRecipientsDialog({ editor, enabled, run, close }: DocxCitationDialogProps) {
	const { t } = useTranslation("preview")
	const context = editor.body.session.context
	const [recipients, setRecipients] = useState(() => mergeRecipients(context))
	const [error, setError] = useState(false)
	const [reading, setReading] = useState(false)
	const fileId = useId()
	const fileRef = useRef<HTMLInputElement | null>(null)
	const doneRef = useRef<HTMLButtonElement | null>(null)

	const take = async (file: File | undefined): Promise<void> => {
		if (file === undefined) {
			return
		}

		setError(false)

		// A character is at least a byte: a larger file holds more than the list may.
		if (file.size > MERGE_TEXT_MAX * 4) {
			setError(true)

			return
		}

		setReading(true)

		let text: string

		try {
			text = (await readTextFileDetected(new Uint8Array(await file.arrayBuffer()))).text
		} catch {
			setError(true)

			return
		} finally {
			setReading(false)
		}

		if (!run({ type: "merge.recipients", text }, { keepFocus: true })) {
			setError(true)

			return
		}

		setRecipients(mergeRecipients(context))
		// The file input lost the focus while it was disabled for the read.
		doneRef.current?.focus()
	}

	return (
		<Dialog
			open
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t("previewDocxRecipientsTitle")}</DialogTitle>
					<DialogDescription>{t("previewDocxRecipientsDescription")}</DialogDescription>
				</DialogHeader>
				<Field>
					<FieldLabel htmlFor={fileId}>{t("previewDocxRecipientsFile")}</FieldLabel>
					<Input
						ref={fileRef}
						id={fileId}
						type="file"
						accept=".csv,.txt,.tsv,text/csv,text/plain,text/tab-separated-values"
						disabled={!enabled("merge.recipients") || reading}
						onChange={event => {
							const file = event.target.files?.[0]

							event.target.value = ""
							void take(file)
						}}
					/>
					{error ? <FieldError>{t("previewDocxRecipientsInvalid")}</FieldError> : null}
				</Field>
				<p
					className="text-sm text-muted-foreground"
					aria-live="polite"
				>
					{recipients === undefined
						? t("previewDocxRecipientsNone")
						: t("previewDocxRecipientsLoaded", { records: recipients.records.length, fields: recipients.fields.length })}
				</p>
				<DialogFooter>
					{recipients === undefined ? null : (
						<Button
							variant="outline"
							disabled={!enabled("merge.recipients")}
							onClick={() => {
								if (run({ type: "merge.recipients", text: "" }, { keepFocus: true })) {
									setRecipients(undefined)
									// This button goes with the list.
									fileRef.current?.focus()
								}
							}}
						>
							{t("previewDocxRecipientsRemove")}
						</Button>
					)}
					<Button
						ref={doneRef}
						onClick={() => {
							close()
						}}
					>
						{t("previewDocxRecipientsDone")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}

export function DocxMergePreviewDialog({ editor, enabled, run, close }: DocxCitationDialogProps) {
	const { t } = useTranslation("preview")
	const context = editor.body.session.context
	const [count] = useState(() => mergeRecipients(context)?.records.length ?? 0)
	const [record, setRecord] = useState(() => mergeRecord(context))
	const previewId = useId()
	const previousRef = useRef<HTMLButtonElement | null>(null)
	const nextRef = useRef<HTMLButtonElement | null>(null)
	const show = (next: number): void => {
		if (run({ type: "merge.preview", record: next }, { keepFocus: true })) {
			setRecord(next)
		}
	}

	// A step to either end disables the button that made it: the focus goes to the other one.
	useLayoutEffect(() => {
		const previous = previousRef.current
		const next = nextRef.current
		const focused = document.activeElement

		if (previous?.disabled === true && focused === previous) {
			next?.focus()
		} else if (next?.disabled === true && focused === next) {
			previous?.focus()
		}
	}, [record])

	const on = record >= 0
	const usable = enabled("merge.preview") && count > 0

	return (
		<Dialog
			open
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t("previewDocxMergePreviewTitle")}</DialogTitle>
					<DialogDescription>{t("previewDocxMergePreviewDescription")}</DialogDescription>
				</DialogHeader>
				<Field orientation="horizontal">
					<FieldLabel htmlFor={previewId}>{t("previewDocxMergePreviewShow")}</FieldLabel>
					<Switch
						id={previewId}
						checked={on}
						disabled={!usable}
						onCheckedChange={checked => {
							show(checked ? 0 : -1)
						}}
					/>
				</Field>
				<div className="flex items-center justify-between gap-2">
					<Button
						ref={previousRef}
						variant="outline"
						disabled={!usable || !on || record === 0}
						onClick={() => {
							show(record - 1)
						}}
					>
						{t("previewDocxMergePreviewPrevious")}
					</Button>
					<span
						className="text-sm tabular-nums"
						aria-live="polite"
					>
						{on ? t("previewDocxMergePreviewRecord", { record: record + 1, count }) : t("previewDocxMergePreviewNames")}
					</span>
					<Button
						ref={nextRef}
						variant="outline"
						disabled={!usable || !on || record >= count - 1}
						onClick={() => {
							show(record + 1)
						}}
					>
						{t("previewDocxMergePreviewNext")}
					</Button>
				</div>
				<DialogFooter>
					<Button
						onClick={() => {
							close()
						}}
					>
						{t("previewDocxRecipientsDone")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
