import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useNavigate } from "@tanstack/react-router"
import type { FetchStatus } from "@tanstack/react-query"
import { StickyNoteIcon, MoreHorizontalIcon, EyeIcon, TriangleAlertIcon } from "lucide-react"
import type { Note } from "@filen/sdk-rs"
import { noteIcon } from "@/features/notes/lib/icon.logic"
import { isNoteUndecryptable, hasNoteWriteAccess } from "@/features/notes/lib/sort"
import { noteDisplayTitle } from "@/features/notes/lib/displayTitle"
import { NoteContentBody } from "@/features/notes/components/noteContentBody"
import { CannotDecryptState } from "@/components/cannotDecryptState"
import { NoteRemoteEditDialog } from "@/features/notes/components/noteRemoteEditDialog"
import { NoteParticipantsHost, NoteParticipantsToggle } from "@/features/notes/components/noteParticipantsPanel"
import { NoteDropdownMenuContent } from "@/features/notes/components/noteMenu"
import { useNoteDialogHost } from "@/features/notes/hooks/useNoteDialogHost"
import { NoteHeaderSlotContext } from "@/features/notes/lib/noteHeaderSlot"
import { useNoteTags } from "@/features/notes/queries/noteTags"
import { useNoteInflight, useNoteSaveFailed } from "@/features/notes/store/useNotesInflight"
import { useNotesRemoteEditStore } from "@/features/notes/store/useNoteRemoteEdit"
import { sync } from "@/features/notes/lib/sync"
import { useHideCompletedChecklistQuery } from "@/features/notes/queries/preferences"
import { setHideCompletedChecklist } from "@/features/notes/lib/preferences"
import { IN_EDITORS_AND_FIELDS, OUTSIDE_OVERLAYS, useAction } from "@/lib/keymap/useAction"
import { useAccountQuery } from "@/queries/account"
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"
import { PendingState } from "@/components/pendingState"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"

export interface NoteEditorPaneProps {
	// The resolved selected note, or undefined when nothing is selected / not yet resolved.
	note?: Note | undefined
	// True while the note list (which the selected note is resolved from) is still loading.
	loading?: boolean | undefined
	// The note list query's, so a list that waits for the connection says so instead of spinning.
	loadingFetchStatus?: FetchStatus | undefined
}

// Focus moves from the editor to the note's own row in the sidebar; with the row filtered out of the
// list, focus just leaves the editor.
function leaveNoteEditor(uuid: string): void {
	const row = document.querySelector<HTMLElement>(`a[aria-current="page"][href$="/notes/${uuid}"]`)

	if (row !== null) {
		row.focus()

		return
	}

	if (document.activeElement instanceof HTMLElement) {
		document.activeElement.blur()
	}
}

const COMPOSITION_ESCAPE_WINDOW_MS = 100

const SAVE_NOW_OPTIONS = { ...IN_EDITORS_AND_FIELDS, ...OUTSIDE_OVERLAYS }

// The main content card for the notes module: a titled header for the selected note (icon + title +
// sync spinner + the ⋮ menu, sharing noteMenu.logic.ts's descriptor list with the sidebar row's menu)
// plus the per-type content body (NoteContentBody): a live editor for every note type, wired to the
// fault-tolerant outbox, or the read-only reader for a trashed or non-writable note.
export function NoteEditorPane({ note, loading, loadingFetchStatus }: NoteEditorPaneProps) {
	// ["notes", "common"] so the header can reach the shared cannot-decrypt label; notes stays the
	// default namespace, so every bare t("notes…") key below is unaffected.
	const { t } = useTranslation(["notes", "common"])
	const navigate = useNavigate()
	const tagsQuery = useNoteTags()
	const accountQuery = useAccountQuery()
	// This host's own dialogs act on `note` alone, and `note` IS the currently-routed note by
	// construction (notes.$uuid.tsx resolves it from the route param) — so a delete/leave confirmed here
	// always navigates away, unlike the sidebar's host which also serves rows for OTHER notes.
	const dialogHost = useNoteDialogHost()
	// Reactive has/has-not edge for THIS note's outbox. "" (no note) is never inflight. Drives the
	// header sync spinner + menu suppression, mirroring mobile's header (screens/noteEditor.tsx) and
	// note-menu (components/note/menu.tsx) inflight gating.
	const isInflight = useNoteInflight(note?.uuid ?? "")
	// The queued edit failed to push and waits for the outbox's next attempt: the spinner gives way to a warning.
	const saveFailed = useNoteSaveFailed(note?.uuid ?? "")
	// The "hide completed items" menu toggle and the checklist filter itself are both checklist-only and
	// editor-origin only: an undecryptable checklist never reaches the editor (its content can't be
	// parsed anyway), and every other note type simply never sees the prop.
	const showHideCompletedToggle = note !== undefined && !isNoteUndecryptable(note) && note.noteType === "checklist"
	// That view preference, keyed by uuid so switching notes never carries the previous note's toggle
	// state over. Every other note passes "" and so never reads it (the hook skips an empty uuid).
	const hideCompletedQuery = useHideCompletedChecklistQuery(showHideCompletedToggle ? note.uuid : "")
	const hideCompleted = hideCompletedQuery.data ?? false

	const compositionEndedAtRef = useRef(Number.NEGATIVE_INFINITY)
	// Where the editor puts its own header controls (NoteHeaderSlotContext).
	const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null)

	// Which note is on screen, so a reload of it with changes saved elsewhere is announced (socketHandlers).
	const openNoteUuid = note?.uuid ?? null

	useEffect(() => {
		useNotesRemoteEditStore.getState().setOpenNote(openNoteUuid)

		return () => {
			useNotesRemoteEditStore.getState().setOpenNote(null)
		}
	}, [openNoteUuid])

	// Registered before the early return (hook order). In the editor and in a note's own fields (a checklist
	// item), where the browser would open "Save page as" otherwise. Stands down under any open dialog or menu,
	// before preventDefault, so the key stays that layer's and never flushes behind the modal. The
	// remote-edit dialog too: the push would decide it for the user.
	useAction(
		"notes.saveNow",
		keyboardEvent => {
			if (note !== undefined && useNotesRemoteEditStore.getState().remoteEdited[note.uuid] !== undefined) {
				return
			}

			keyboardEvent.preventDefault()
			sync.executeNow()
		},
		SAVE_NOW_OPTIONS,
		[note?.uuid]
	)

	if (note === undefined) {
		if (loading === true) {
			return (
				<PendingState
					fetchStatus={loadingFetchStatus ?? "idle"}
					size="lg"
				/>
			)
		}

		return (
			<div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center app-region-chrome">
				<StickyNoteIcon className="size-8 text-muted-foreground/60" />
				<div className="flex flex-col gap-1">
					<p className="font-heading text-lg font-medium tracking-tight">{t("notesSelectPrompt")}</p>
					<p className="text-sm text-muted-foreground">{t("notesSelectPromptDescription")}</p>
				</div>
			</div>
		)
	}

	const { icon: Icon, colorClass } = noteIcon(note)
	// An undecryptable note has no readable title/body — its metadata stayed ciphertext (no key for
	// this account). The header shows a "cannot decrypt" label (noteDisplayTitle), the ⋮ menu is
	// already reduced to its uuid-only actions (noteMenuActions), and the body is the shared explainer
	// instead of an editor that could only fail to load.
	const undecryptable = isNoteUndecryptable(note)
	const title = noteDisplayTitle(note, t)

	async function handleDuplicated(duplicated: Note): Promise<void> {
		await navigate({ to: "/notes/$uuid", params: { uuid: duplicated.uuid } })
	}

	// An arrow function (not a function declaration) so TS keeps `note`'s post-guard narrowing inside
	// its body — a hoisted function declaration referencing the outer `note` closure loses that
	// narrowing even though this one can only ever run after the guard above.
	const handleToggleHideCompleted = async (): Promise<void> => {
		await setHideCompletedChecklist(note.uuid, !hideCompleted)
		await hideCompletedQuery.refetch()
	}

	// A shared note this user may only read. Trashed notes are excluded deliberately: the Trashed bucket
	// header and the restore/delete-only menu already announce that state.
	const viewOnly = !undecryptable && !note.trash && !hasNoteWriteAccess(note, accountQuery.data?.id)

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<header className="flex shrink-0 items-center gap-2.5 px-5 py-4 app-region-chrome">
				<Icon className={`size-5 shrink-0 ${colorClass}`} />
				<h1 className="min-w-0 flex-1 truncate text-base font-medium">{title}</h1>
				{viewOnly ? (
					<span className="flex shrink-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
						<EyeIcon
							aria-hidden="true"
							className="size-3"
						/>
						{t("noteViewOnly")}
					</span>
				) : null}
				{/* Subtle in-flight indicator next to the title (mobile parity) — the note is mid-sync; a failed
				    push shows its state instead, with a way to send it again now. */}
				{saveFailed ? (
					<span
						role="status"
						className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
					>
						<TriangleAlertIcon
							aria-hidden="true"
							className="size-3.5 shrink-0 text-amber-500"
						/>
						{t("noteSaveFailedRetrying")}
						<Button
							variant="ghost"
							size="xs"
							onClick={() => {
								sync.executeNow()
							}}
						>
							{t("noteSaveRetryNow")}
						</Button>
					</span>
				) : isInflight ? (
					<Spinner
						className="size-4 shrink-0 text-muted-foreground"
						aria-label={t("noteSyncing")}
					/>
				) : null}
				{/* The md editor's view switch, portalled in; empty (and gapless) for every other note. */}
				<div
					ref={setHeaderSlot}
					className="flex shrink-0 items-center gap-0.5 empty:hidden"
				/>
				{undecryptable || note.trash ? null : <NoteParticipantsToggle note={note} />}
				<DropdownMenu>
					{/* Menu trigger suppressed while inflight — disabled-not-hidden (mobile suppresses the menu
					entirely mid-sync): acting on a note whose content is mid-flight is blocked, but the
					control stays in place so the header doesn't reflow. */}
					<Tooltip>
						<TooltipTrigger
							render={
								<DropdownMenuTrigger
									render={
										<Button
											variant="ghost"
											size="icon-sm"
											disabled={isInflight}
											aria-label={t("noteItemMenuTrigger")}
										>
											<MoreHorizontalIcon />
										</Button>
									}
								/>
							}
						/>
						<TooltipContent>{t("noteItemMenuTrigger")}</TooltipContent>
					</Tooltip>
					<NoteDropdownMenuContent
						note={note}
						allTags={tagsQuery.data ?? []}
						currentUserId={accountQuery.data?.id}
						onAction={dialogHost.openNoteDialog}
						onDuplicated={duplicated => {
							void handleDuplicated(duplicated)
						}}
						hideCompletedChecklist={
							showHideCompletedToggle
								? {
										checked: hideCompleted,
										onToggle: () => {
											void handleToggleHideCompleted()
										}
									}
								: undefined
						}
					/>
				</DropdownMenu>
			</header>
			<Separator className="bg-border/50" />
			{/* Realtime remote-change prompt — shown only while this note is being edited AND a newer version
			    of it was saved elsewhere (a note not being edited reloads instead). */}
			<NoteRemoteEditDialog note={note} />
			{/* An undecryptable note never mounts the editor (NoteContentBody would only fetch a body it
			    can't decrypt); the shared explainer stands in its place. Otherwise the per-type editor,
			    keyed by uuid so switching the selected note rebuilds the content controller fresh. */}
			{undecryptable ? (
				<CannotDecryptState className="min-h-0 flex-1" />
			) : (
				// Escape leaves the editor for the note's row in the sidebar, where the list keys work again —
				// unless something in the editor took it (the find panel closing, say) or it ends an IME
				// composition. Safari fires that Escape's keydown just after compositionend, no longer composing;
				// the time since is CodeMirror's own test (keyCode 229 is deprecated).
				<div
					className="flex min-h-0 flex-1 flex-col"
					onCompositionEnd={event => {
						compositionEndedAtRef.current = event.timeStamp
					}}
					onKeyDown={event => {
						if (
							event.key === "Escape" &&
							!event.defaultPrevented &&
							!event.nativeEvent.isComposing &&
							event.timeStamp - compositionEndedAtRef.current > COMPOSITION_ESCAPE_WINDOW_MS
						) {
							leaveNoteEditor(note.uuid)
						}
					}}
				>
					<NoteHeaderSlotContext value={headerSlot}>
						<NoteContentBody
							key={note.uuid}
							note={note}
							currentUserId={accountQuery.data?.id}
							hideCompletedChecklist={showHideCompletedToggle && hideCompleted}
						/>
					</NoteHeaderSlotContext>
				</div>
			)}
			{/* The participants panel, portalled beside the card (or a sheet); only where the menu offers it. */}
			{undecryptable || note.trash ? null : <NoteParticipantsHost note={note} />}
			{dialogHost.renderActiveDialog()}
		</div>
	)
}
