import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { ExternalLinkIcon, MoreHorizontalIcon } from "lucide-react"
import { cn } from "@filen/shared"
import { isImeKeydown } from "@filen/shared/keymap"
import type { SheetCommand, SheetId, SheetSummary } from "@filen/office/core/sheet"
import { revisionColor } from "@filen/office/dom/docx"
import type { SheetGridHandle } from "@filen/office/react/sheet"
import { Byline } from "@/features/preview/components/docxAnnotations"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { formatShortDate } from "@/lib/formatDate"
import { useCardPlacement } from "@/features/spreadsheet/comments/placement"
import {
	linkAction,
	noteStart,
	placeName,
	type AnnotationKind,
	type SheetLink,
	type SheetNote,
	type SheetThread
} from "@/features/spreadsheet/comments/annotations.logic"

// The cards notes, comment threads and links show beside their cells: read-only while the pointer rests on a cell,
// editable when opened from the menu or a shortcut. Drawn in the grid's overlay layer and kept beside their cell as it
// scrolls (SheetGridHandle.onFrame), never by a render per frame.

const FIELD_CLASS =
	"max-h-40 min-h-16 w-full resize-none rounded-xl border border-border bg-background px-2 py-1.5 text-xs leading-5 outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30"

export interface CardFrameProps {
	gridRef: RefObject<SheetGridHandle | null>
	cell: { readonly row: number; readonly col: number }
	rightToLeft: boolean
	label: string
	// Read-only, shown while the pointer rests on the cell: a tooltip. Opened: a dialog that takes keys.
	opened: boolean
	// How often it was asked for again while open: each time its field takes the keyboard.
	asked: number
	// Kept with its text while its sheet is not on show.
	hidden: boolean
	onPointerEnter?: () => void
	onPointerLeave?: () => void
	// Hears each key pressed in the card (none while an input method composes), which goes no further.
	onKey?: ((event: KeyboardEvent<HTMLElement>) => void) | undefined
	onClose: () => void
	children: ReactNode
}

// A card in the grid's overlay layer: it takes the pointer (the layer does not), and Escape closes it. Opened, it is a
// dialog: it takes focus (a field in it takes it first), and gives it back to the grid when it goes while holding it, or
// while nothing holds it.
export function CardFrame({
	gridRef,
	cell,
	rightToLeft,
	label,
	opened,
	asked,
	hidden,
	onPointerEnter,
	onPointerLeave,
	onKey,
	onClose,
	children
}: CardFrameProps) {
	const ref = useCardPlacement(gridRef, cell, rightToLeft)

	useEffect(() => {
		const node = ref.current

		if (opened && node !== null && !node.contains(document.activeElement)) {
			node.focus({ preventScroll: true })
		}
	}, [ref, opened])

	// After the frame that places it, and after a menu it was asked from gave the grid the focus back.
	useEffect(() => {
		if (asked === 0) {
			return undefined
		}

		const frame = requestAnimationFrame(() => {
			const node = ref.current
			const target = node?.querySelector("textarea") ?? node

			target?.focus({ preventScroll: true })
		})

		return () => {
			cancelAnimationFrame(frame)
		}
	}, [ref, asked])

	// Before the card leaves the document, while it still holds the focus it would drop.
	useLayoutEffect(() => {
		const node = ref.current
		const grid = gridRef.current

		return () => {
			const active = document.activeElement

			if (node?.contains(active) === true || (opened && active?.contains(node) === true)) {
				grid?.focus()
			}
		}
	}, [ref, gridRef, opened])

	return (
		<div
			ref={ref}
			role={opened ? "dialog" : "tooltip"}
			aria-label={label}
			tabIndex={opened ? -1 : undefined}
			data-sheet-annotation=""
			hidden={hidden}
			className="pointer-events-auto invisible absolute top-0 left-0 flex max-h-96 w-72 flex-col gap-3 overflow-y-auto rounded-2xl bg-popover p-3 text-xs text-popover-foreground shadow-lg ring-1 ring-foreground/5 outline-none dark:ring-foreground/10"
			onPointerEnter={onPointerEnter}
			onPointerLeave={onPointerLeave}
			// Keys typed in a card are the card's, never the grid's.
			onKeyDown={event => {
				event.stopPropagation()

				// Escape while an input method composes cancels its conversion.
				if (isImeKeydown(event.nativeEvent)) {
					return
				}

				onKey?.(event)

				if (event.key === "Escape") {
					event.preventDefault()
					onClose()
				}
			}}
		>
			{children}
		</div>
	)
}

// Ctrl/Cmd+Enter submits a field, Escape cancels it; neither while an input method composes.
function fieldKeys(event: KeyboardEvent<HTMLTextAreaElement>, submit: () => void, cancel: () => void): void {
	if (isImeKeydown(event.nativeEvent)) {
		return
	}

	if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
		event.preventDefault()
		submit()
	} else if (event.key === "Escape") {
		event.preventDefault()
		event.stopPropagation()
		cancel()
	}
}

// A field's text not sent yet (null: none), and what it is written for.
export type DraftListener = (field: string, draft: string | null, over: string | null) => void

function plainBreaks(text: string): string {
	return text.replace(/\r\n?/g, "\n")
}

// A text field with Cancel and a submit button. `allowEmpty`: a note may be emptied; a comment may not. When `onSubmit`
// returns a promise (the author name may be asked for first), the text stays as sent and a second submit is ignored until
// it settles. `onDraft` hears the field's text while it differs from what it started with and could be submitted, null
// once it does not or the field is gone. `over`: what the text is written for, both hear it as it was when the field
// opened.
export function CardField({
	initial,
	label,
	placeholder,
	submitLabel,
	allowEmpty,
	over,
	written,
	onSubmit,
	onCancel,
	onDraft
}: {
	initial: string
	label: string
	placeholder: string
	submitLabel: string
	allowEmpty: boolean
	over?: string | null
	// The field's text a save wrote while it stayed open: what is typed since is told from it.
	written?: string | null
	onSubmit: (text: string, over: string | null) => Promise<unknown> | undefined
	onCancel: () => void
	onDraft?: DraftListener
}) {
	const { t } = useTranslation("preview")
	const id = useId()
	const [text, setText] = useState(initial)
	const [opened] = useState(() => plainBreaks(initial))
	const start = written ?? opened
	const [target] = useState(over ?? null)
	const [pending, setPending] = useState(false)
	const ref = useRef<HTMLTextAreaElement>(null)
	const blocked = !allowEmpty && text.trim().length === 0
	const submit = (): void => {
		if (blocked || pending) {
			return
		}

		const result = onSubmit(plainBreaks(text), target)

		if (result !== undefined) {
			// The field keeps the keyboard: disabled, the button would drop it, and Escape would miss the card.
			ref.current?.focus({ preventScroll: true })
			setPending(true)
			void result.finally(() => {
				setPending(false)
			})
		}
	}

	// The caret after what the field starts with (a new note's author line).
	useEffect(() => {
		const field = ref.current

		field?.focus({ preventScroll: true })
		field?.setSelectionRange(field.value.length, field.value.length)
	}, [])

	useEffect(
		() => () => {
			onDraft?.(id, null, null)
		},
		[onDraft, id]
	)

	return (
		<div className="flex flex-col gap-1.5">
			<textarea
				ref={ref}
				value={text}
				aria-label={label}
				placeholder={placeholder}
				rows={3}
				readOnly={pending}
				className={FIELD_CLASS}
				onChange={event => {
					const value = event.target.value

					setText(value)
					onDraft?.(id, value === start || (!allowEmpty && value.trim().length === 0) ? null : value, target)
				}}
				onKeyDown={event => {
					fieldKeys(event, submit, onCancel)
				}}
			/>
			<div className="flex justify-end gap-1">
				<Button
					type="button"
					variant="ghost"
					size="xs"
					onClick={onCancel}
				>
					{t("previewSheetNoteCancel")}
				</Button>
				<Button
					type="button"
					size="xs"
					disabled={blocked || pending}
					onClick={submit}
				>
					{submitLabel}
				</Button>
			</div>
		</div>
	)
}

// A note: its text as written (its first line is the author's name when Excel wrote it), or the field editing it.
export function NoteBody({
	note,
	editing,
	initial,
	written,
	onSave,
	onCancel,
	onDraft
}: {
	note: SheetNote | null
	editing: boolean
	initial: string
	written: string | null
	// Resolves whether the note was written over `replaces`, the note as the field opened (false: refused, or the author
	// name was not given); the field stays until it was.
	onSave: (text: string, replaces: string | null) => Promise<boolean>
	onCancel: () => void
	onDraft: DraftListener
}) {
	const { t } = useTranslation("preview")

	if (editing) {
		return (
			<CardField
				initial={note?.text ?? initial}
				label={t("previewSheetNoteText")}
				placeholder={t("previewSheetNotePlaceholder")}
				submitLabel={t("previewSheetNoteSave")}
				allowEmpty
				over={note?.text ?? null}
				written={written}
				onSubmit={onSave}
				onCancel={onCancel}
				onDraft={onDraft}
			/>
		)
	}

	return <p className="break-words whitespace-pre-wrap">{note?.text ?? ""}</p>
}

function CommentMenu({ own, root, onEdit, onDelete }: { own: boolean; root: boolean; onEdit: () => void; onDelete: () => void }) {
	const { t } = useTranslation("preview")

	return (
		<DropdownMenu>
			<Tooltip>
				<TooltipTrigger
					render={
						<DropdownMenuTrigger
							render={
								<Button
									variant="ghost"
									size="icon-xs"
									aria-label={t("previewSheetCommentActions")}
								/>
							}
						>
							<MoreHorizontalIcon />
						</DropdownMenuTrigger>
					}
				/>
				<TooltipContent>{t("previewSheetCommentActions")}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent align="end">
				{own ? <DropdownMenuItem onClick={onEdit}>{t("previewSheetCommentEdit")}</DropdownMenuItem> : null}
				<DropdownMenuItem
					variant="destructive"
					onClick={onDelete}
				>
					{root ? t("previewSheetCommentDeleteThread") : t("previewSheetCommentDelete")}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

// A comment thread: each comment with its author and date, the author's own editable; when opened and writable, the
// reply field. With no thread yet (composing), the field starting one.
export function ThreadBody({
	thread: cellThread,
	opened,
	canEdit,
	onPost,
	onEdit,
	onDelete,
	onCancel,
	onDraft
}: {
	thread: SheetThread | null
	opened: boolean
	canEdit: boolean
	// Both resolve whether the comment was written (false: refused, or the author name was not given); the field stays
	// until it was. `repliesTo`: the thread's first comment as the field opened, null for a new thread.
	onPost: (text: string, repliesTo: string | null) => Promise<boolean>
	onEdit: (id: string, text: string) => Promise<boolean>
	// `root`: the first comment, its thread with it.
	onDelete: (id: string, root: boolean) => void
	onCancel: () => void
	onDraft: DraftListener
}) {
	const { t } = useTranslation("preview")
	// The comment being edited with its thread, and the field starting the thread or replying: each opening is an object
	// of its own, so a late answer closes only the field it was sent from.
	const [editing, setEditing] = useState<{ readonly id: string; readonly thread: SheetThread | null } | null>(null)
	const [writing, setWriting] = useState<object | null>(() => (cellThread === null ? {} : null))
	// An edited comment's thread stays while its cell no longer holds it (a sort or shifted cells moved it): its text
	// would go with the field, and is saved by the comment's id wherever it is.
	const thread =
		editing === null || cellThread?.comments.some(comment => comment.id === editing.id) === true ? cellThread : editing.thread
	const comments = thread?.comments ?? []
	const authors = [...new Set(comments.map(comment => comment.author))]

	return (
		<div className={cn("flex flex-col gap-2", thread?.done === true && "opacity-80")}>
			{comments.map((comment, k) => (
				<div
					key={comment.id}
					className={cn("flex flex-col gap-1", k > 0 && "border-t border-border pt-2")}
				>
					<div className="flex items-center justify-between gap-2">
						<Byline
							name={comment.author === "" ? t("previewSheetUnknownAuthor") : comment.author}
							date={comment.date === "" ? "" : formatShortDate(comment.date)}
							color={revisionColor(authors.indexOf(comment.author))}
						/>
						<div className="flex shrink-0 items-center gap-1">
							{k === 0 && thread?.done === true ? (
								<span className="text-muted-foreground">{t("previewSheetCommentResolved")}</span>
							) : null}
							{opened && canEdit ? (
								<CommentMenu
									own={comment.own && !comment.mentions}
									root={k === 0}
									onEdit={() => {
										setEditing({ id: comment.id, thread })
									}}
									onDelete={() => {
										setEditing(current => (current?.id === comment.id ? null : current))
										onDelete(comment.id, k === 0)
									}}
								/>
							) : null}
						</div>
					</div>
					{editing?.id === comment.id ? (
						<CardField
							initial={comment.text}
							label={t("previewSheetCommentEdit")}
							placeholder={t("previewSheetCommentPlaceholder")}
							submitLabel={t("previewSheetCommentSave")}
							allowEmpty={false}
							onSubmit={text =>
								onEdit(comment.id, text).then(written => {
									if (written) {
										setEditing(current => (current === editing ? null : current))
									}
								})
							}
							onCancel={() => {
								setEditing(null)
							}}
							onDraft={onDraft}
						/>
					) : (
						<p className={cn("break-words whitespace-pre-wrap", !opened && "line-clamp-4")}>{comment.text}</p>
					)}
				</div>
			))}
			{opened && canEdit ? (
				thread === null || writing !== null ? (
					<CardField
						initial=""
						label={t(thread === null ? "previewSheetCommentPlaceholder" : "previewSheetCommentReplyPlaceholder")}
						placeholder={t(thread === null ? "previewSheetCommentPlaceholder" : "previewSheetCommentReplyPlaceholder")}
						submitLabel={t(thread === null ? "previewSheetCommentPost" : "previewSheetCommentReply")}
						allowEmpty={false}
						over={comments[0]?.id ?? null}
						onSubmit={(text, repliesTo) =>
							onPost(text, repliesTo).then(posted => {
								if (posted) {
									setWriting(current => (current === writing ? null : current))
								}
							})
						}
						onCancel={() => {
							if (thread === null) {
								onCancel()
							} else {
								setWriting(null)
							}
						}}
						onDraft={onDraft}
					/>
				) : (
					<button
						type="button"
						className="rounded-xl border border-border px-2 py-1.5 text-left text-muted-foreground outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/30"
						onClick={() => {
							setWriting({})
						}}
					>
						{t("previewSheetCommentReplyPlaceholder")}
					</button>
				)
			) : null}
		</div>
	)
}

// A link: where it goes, how to open it from the grid, and its actions.
export function LinkBody({
	link,
	sheets,
	mac,
	canEdit,
	onOpen,
	onEdit,
	onRemove
}: {
	link: SheetLink | null
	sheets: readonly SheetSummary[]
	mac: boolean
	canEdit: boolean
	onOpen: () => void
	onEdit: () => void
	onRemove: () => void
}) {
	const { t } = useTranslation("preview")
	const action = linkAction(link)

	return (
		<div className="flex flex-col gap-2">
			{link?.tooltip === null || link?.tooltip === undefined ? null : (
				<p className="break-words whitespace-pre-wrap">{link.tooltip}</p>
			)}
			<p className="truncate text-muted-foreground">
				{action.kind === "open"
					? action.href
					: action.kind === "go"
						? t("previewSheetLinkPlace", { place: placeName(sheets, action.place) })
						: action.kind === "blocked"
							? t("previewSheetLinkBlocked")
							: action.kind === "nowhere"
								? t("previewSheetLinkNowhere")
								: t("previewSheetLinkCalculated")}
			</p>
			{action.kind === "open" || action.kind === "go" ? (
				<p className="text-muted-foreground">{mac ? t("previewSheetLinkHintMac") : t("previewSheetLinkHint")}</p>
			) : null}
			<div className="flex flex-wrap gap-1">
				{action.kind === "open" || action.kind === "go" ? (
					<Button
						type="button"
						size="xs"
						variant="outline"
						onClick={onOpen}
					>
						<ExternalLinkIcon data-icon="inline-start" />
						{t("previewSheetLinkOpen")}
					</Button>
				) : null}
				{canEdit && link !== null && !link.formula ? (
					<>
						<Button
							type="button"
							size="xs"
							variant="ghost"
							onClick={onEdit}
						>
							{t("previewSheetLinkEdit")}
						</Button>
						<Button
							type="button"
							size="xs"
							variant="ghost"
							onClick={onRemove}
						>
							{t("previewSheetLinkRemove")}
						</Button>
					</>
				) : null}
			</div>
		</div>
	)
}

// What a card is over.
export interface Card {
	readonly kind: AnnotationKind
	readonly sheet: SheetId
	readonly row: number
	readonly col: number
}

export type CardData = SheetNote | SheetThread | SheetLink | null

// A note's, thread's or link's card beside its cell.
export function AnnotationCard({
	card,
	loaded,
	shown,
	written,
	opened,
	asked,
	hidden,
	gridRef,
	rightToLeft,
	sheets,
	authorName,
	mac,
	canEdit,
	onPointerEnter,
	onPointerLeave,
	onKey,
	onClose,
	onDraft,
	onSaveNote,
	onPostComment,
	onFollow,
	onEditLink,
	exec
}: {
	card: Card
	// Whether the card's cell was read, and what it holds.
	loaded: boolean
	shown: CardData
	// The note's text a save wrote while the card stayed open.
	written: string | null
	opened: boolean
	asked: number
	hidden: boolean
	gridRef: RefObject<SheetGridHandle | null>
	rightToLeft: boolean
	sheets: readonly SheetSummary[]
	authorName: string | null
	mac: boolean
	canEdit: boolean
	onPointerEnter: () => void
	onPointerLeave: () => void
	onKey: ((event: KeyboardEvent<HTMLElement>) => void) | undefined
	onClose: () => void
	onDraft: DraftListener
	// Both resolve whether it was written.
	onSaveNote: (text: string, replaces: string | null) => Promise<boolean>
	onPostComment: (text: string, repliesTo: string | null) => Promise<boolean>
	onFollow: (link: SheetLink | null) => void
	onEditLink: (card: Card, link: SheetLink | null) => void
	exec: (command: SheetCommand) => Promise<boolean>
}) {
	const { t } = useTranslation("preview")
	const thread = card.kind === "thread" ? (shown as SheetThread | null) : null
	const note = card.kind === "note" ? (shown as SheetNote | null) : null
	const link = card.kind === "link" ? (shown as SheetLink | null) : null
	const author = (name: string | null | undefined): string =>
		name === null || name === undefined || name === "" ? t("previewSheetUnknownAuthor") : name

	if (!loaded && !opened) return null
	if (card.kind === "note" && note === null && !opened) return null
	if (card.kind === "thread" && thread === null && !(opened && canEdit)) return null
	if (card.kind === "link" && !loaded) return null

	return (
		<CardFrame
			gridRef={gridRef}
			cell={{ row: card.row, col: card.col }}
			rightToLeft={rightToLeft}
			label={
				card.kind === "note"
					? t("previewSheetNoteBy", { author: author(note?.author ?? authorName) })
					: card.kind === "thread"
						? t("previewSheetCommentThread", { author: author(thread?.comments[0]?.author ?? authorName) })
						: t("previewSheetLinkOpen")
			}
			opened={opened}
			asked={asked}
			hidden={hidden}
			onPointerEnter={onPointerEnter}
			onPointerLeave={onPointerLeave}
			onKey={onKey}
			onClose={onClose}
		>
			{card.kind === "note" ? (
				<NoteBody
					// A note opened before its text is read waits for it.
					key={loaded ? "loaded" : "loading"}
					note={note}
					editing={opened && canEdit && loaded}
					initial={noteStart(authorName)}
					written={written}
					onCancel={onClose}
					onSave={onSaveNote}
					onDraft={onDraft}
				/>
			) : card.kind === "thread" ? (
				<ThreadBody
					// Its field starts a thread or replies to one, as the cell was read.
					key={loaded ? "loaded" : "loading"}
					thread={thread}
					opened={opened && loaded}
					canEdit={canEdit}
					onCancel={onClose}
					onPost={onPostComment}
					onEdit={(id, value) => exec({ type: "thread.edit", sheet: card.sheet, id, text: value })}
					onDraft={onDraft}
					// By the thread shown, which the card's cell no longer holds once a sort or shifted cells moved it.
					onDelete={(id, root) => {
						if (root) {
							onClose()
						}

						void exec({ type: "thread.delete", sheet: card.sheet, id })
					}}
				/>
			) : (
				<LinkBody
					link={link}
					sheets={sheets}
					mac={mac}
					canEdit={canEdit}
					onOpen={() => {
						onClose()
						onFollow(link)
					}}
					onEdit={() => {
						onClose()
						onEditLink(card, link)
					}}
					onRemove={() => {
						onClose()
						void exec({
							type: "link.remove",
							sheet: card.sheet,
							ranges: [{ startRow: card.row, startCol: card.col, endRow: card.row, endCol: card.col }]
						})
					}}
				/>
			)}
		</CardFrame>
	)
}
