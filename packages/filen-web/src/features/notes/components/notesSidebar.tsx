import {
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useRef,
	useState,
	type KeyboardEvent as ReactKeyboardEvent,
	type ReactNode
} from "react"
import { isImeKeydown } from "@filen/shared/keymap"
import { selectedNoteUuidFromPath } from "@/features/notes/lib/route"
import { useTranslation } from "react-i18next"
import { useNavigate, useRouterState } from "@tanstack/react-router"
import { defaultRangeExtractor } from "@tanstack/virtual-core"
import { useVirtualList } from "@/lib/virtualList"
import { focusWhenMounted } from "@/lib/focusWhenMounted"
import { useShallow } from "zustand/shallow"
import {
	PlusIcon,
	SearchIcon,
	ChevronRightIcon,
	StarIcon,
	StickyNoteIcon,
	TagIcon,
	MoreHorizontalIcon,
	UploadIcon,
	DownloadIcon,
	ArrowDownNarrowWideIcon
} from "lucide-react"
import type { Note, NoteTag } from "@filen/sdk-rs"
import { cn, aggregateNoteSelectionFlags, DEFAULT_NOTE_TAGS_SORT_BY, toggleInSet, type NoteTagsSortBy } from "@filen/shared"
import { useNotes } from "@/features/notes/queries/notes"
import { useNoteTags } from "@/features/notes/queries/noteTags"
import { useNotesViewModeQuery, useNoteTagsSortByQuery } from "@/features/notes/queries/preferences"
import { useAccountQuery } from "@/queries/account"
import { blockingQueryError } from "@/queries/blockingError"
import { useBlockedUsers } from "@/features/contacts/hooks/useBlockedUsers"
import { setNotesViewMode, DEFAULT_NOTES_VIEW_MODE, setNoteTagsSortBy, type NotesViewMode } from "@/features/notes/lib/preferences"
import { tagDisplayName, isNoteUndecryptable } from "@/features/notes/lib/sort"
import {
	buildNotesGroupedRows,
	buildNotesByTag,
	buildTagsViewRows,
	isUntaggedTagUuid,
	filterNotesByBlockedOwner,
	sidebarRowKey,
	selectableNotesFromRows,
	selectableRowIndexByKey,
	notesRowKeyTarget,
	headerRowIndices,
	activeHeaderIndex,
	nextHeaderIndex,
	pinnedHeaderPush,
	type NotesSidebarRow
} from "@/features/notes/components/notesSidebar.logic"
import { createNote } from "@/features/notes/lib/actions"
import { exportAllNotes, toastNotesExportOutcome, type ExportAllOutcome } from "@/features/notes/lib/export"
import { asErrorDTO } from "@/lib/sdk/errors"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { createFailedAs, notesTrashActivity, runNoteCreateActivity } from "@/features/notes/lib/activity"
import { runBulkActivity } from "@/lib/activity/activity"
import { importNoteFromFile } from "@/features/notes/lib/import"
import { importAcceptAttribute } from "@/features/notes/lib/import.logic"
import { selectableNotesForSelectAll } from "@/features/notes/lib/selectionFlags"
import { useNotesSelectionStore } from "@/features/notes/store/useNotesSelectionStore"
import { useNotesListSelection } from "@/features/notes/hooks/useNotesListSelection"
import { useNoteDialogHost } from "@/features/notes/hooks/useNoteDialogHost"
import { useNoteSearch } from "@/features/notes/hooks/useNoteSearch"
import { noteSearchEmptyState } from "@/features/notes/lib/searchIndex"
import type { NoteSearchHits } from "@/features/notes/lib/searchIndex.logic"
import { useIsOnline } from "@/lib/useIsOnline"
import { useNowMinute } from "@/lib/useNowMinute"
import { OUTSIDE_OVERLAYS, useAction } from "@/lib/keymap/useAction"
import { ON_FOCUSED_ROW, rowNoteUuid } from "@/features/notes/lib/rowKeys"
import { hasCommandModifier } from "@/lib/rowKeys"
import { isNoteInflight, useFailedNoteUuids, useInflightNoteUuids } from "@/features/notes/store/useNotesInflight"
import { runNoteDirectAction } from "@/features/notes/lib/noteDirectAction"
import { availableNoteAction, isNoteActionOfflineGated, type NoteActionId } from "@/features/notes/components/noteMenu.logic"
import type { Options } from "react-hotkeys-hook"
import { canBulkDeleteNotes } from "@/features/notes/components/notesBulkActionBar.logic"
import type { ListPointerSelection } from "@/lib/useListPointerSelection"
import { useListRowHandlers } from "@/lib/useListRowHandlers"
import { useIsSidebarPanelVisible } from "@/features/shell/lib/sidebarPanelVisibility"
import { ResizableSidebarPanel } from "@/features/shell/components/sidebarPanel"
import { NoteRow } from "@/features/notes/components/noteRow"
import { NotesBulkActionBar } from "@/features/notes/components/notesBulkActionBar"
import { canBulkTrashNotes } from "@/features/notes/components/notesBulkActionBar.logic"
import { TagContextMenuContent } from "@/features/notes/components/noteMenu"
import { type NoteActionDialogKind, type NoteTagDialogKind } from "@/features/notes/components/noteMenu.logic"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { Kbd } from "@/lib/keymap/kbd"
import { PendingState } from "@/components/pendingState"
import { ListFilterInput } from "@/components/listFilterInput"
import { SidebarNotice } from "@/components/sidebarNotice"
import { BULK_BAR_MIN_SELECTION } from "@/components/selectionActionBar"
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { multiSelectionRingUuids } from "@/lib/useListPointerSelection"

// First-pass size estimates only — a note row is two lines, three with tags, and the notes view
// interleaves section headers, so real heights come from the virtualizer's measureElement pass after
// mount (same shape as messageThread.tsx's mixed message/day rows).
const NOTE_ROW_ESTIMATE = 52
const TAG_ROW_ESTIMATE = 40
// A section header's own height (pt-3 + leading-4 + pb-1): the band the pinned one covers at the list's top, which
// keyboard focus and scrollToIndex keep clear (the scroller's scroll-padding-top, the virtualizer's scrollPaddingStart)
// so a focused row is never left beneath it.
const HEADER_ROW_HEIGHT = 32

// A notes-view section header: a small muted label. A plain label: the flat row model puts it beside the
// rows it introduces rather than around them, so it claims no ownership of them. Opaque, since the one for
// the section in view is pinned over the rows scrolling beneath it (NotesSidebarList).
function NotesGroupHeader({ row }: { row: Extract<NotesSidebarRow, { kind: "header" }> }) {
	const { t } = useTranslation("notes")
	const label = row.label.kind === "key" ? t(row.label.key) : row.label.text

	return <div className="truncate bg-sidebar px-3 pt-3 pb-1 text-xs leading-4 font-medium text-muted-foreground">{label}</div>
}

function segmentClass(active: boolean): string {
	return cn(
		"flex-1 rounded-md px-2 py-1 text-xs font-medium focus-ring transition-colors outline-none app-region-no-drag",
		active ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
	)
}

// A tag group's disclosure row, over the member note rows the flat row model emits after it. A plain
// <button> carrying its own aria-expanded — no role override, so it keeps both native activation and
// the button semantics every caller (and locator) resolves it by.
export function TagGroupRow({
	row,
	onToggle,
	onTagAction,
	onCreateNoteInTag
}: {
	row: Extract<NotesSidebarRow, { kind: "tag" }>
	onToggle: (uuid: string) => void
	onTagAction: (kind: NoteTagDialogKind, tag: NoteTag) => void
	onCreateNoteInTag: (created: Note) => void
}) {
	const { t } = useTranslation("notes")
	const name = tagDisplayName(row.tag)
	// The synthesized untagged row has no server uuid, so every tag action (rename/delete/favorite/
	// create-note-in-tag) would be meaningless — it renders without a context menu at all rather than
	// opening an empty popup. Its label is styled apart so a real tag a user named "Untagged" stays
	// distinguishable.
	const isVirtual = isUntaggedTagUuid(row.tag.uuid)
	const count = t("notesTagCount", { count: row.noteCount })

	const trigger = (
		<button
			type="button"
			aria-expanded={row.expanded}
			data-notes-row=""
			aria-label={t(row.expanded ? "notesTagCollapse" : "notesTagExpand", { name })}
			// Described, not named: the toggle's accessible name stays its bare label, which hides its content.
			aria-description={row.tag.favorite ? `${t("notesTagFavorite")}, ${count}` : count}
			onClick={() => {
				onToggle(row.tag.uuid)
			}}
			className="group flex w-full items-center gap-1.5 rounded-xl px-2.5 py-2 text-left focus-ring transition-colors outline-none app-region-no-drag hover:bg-sidebar-accent/60"
		>
			<ChevronRightIcon className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", row.expanded && "rotate-90")} />
			<TagIcon className="size-4 shrink-0 text-muted-foreground" />
			<span className={cn("min-w-0 flex-1 truncate text-sm font-medium", isVirtual && "text-muted-foreground italic")}>{name}</span>
			{row.tag.favorite ? (
				<StarIcon
					aria-hidden="true"
					className="size-3 shrink-0 text-amber-500"
				/>
			) : null}
			<span
				aria-hidden="true"
				className="shrink-0 text-xs text-muted-foreground tabular-nums"
			>
				{row.noteCount}
			</span>
		</button>
	)

	if (isVirtual) {
		return trigger
	}

	return (
		<ContextMenu>
			{/* Same render-prop merge as NoteRow's own trigger — Base UI merges onContextMenu + ref onto
			the button rather than wrapping it, so the row's geometry stays untouched. */}
			<ContextMenuTrigger render={trigger} />
			<TagContextMenuContent
				tag={row.tag}
				onTagAction={onTagAction}
				onCreateNoteInTag={onCreateNoteInTag}
			/>
		</ContextMenu>
	)
}

// Tags-view sort control: 3 field/direction radio-group pairs, same shape as drive's own SortMenu but
// icon-only (the narrow sidebar has no room for a labeled "Sort by" button). Shown next to the
// notes/tags view toggle, tags view only.
type TagsSortField = "lastActivity" | "name" | "notesCount"
type TagsSortDirection = "asc" | "desc"

const TAGS_SORT_PARTS: Record<NoteTagsSortBy, { field: TagsSortField; direction: TagsSortDirection }> = {
	lastActivityDesc: { field: "lastActivity", direction: "desc" },
	lastActivityAsc: { field: "lastActivity", direction: "asc" },
	nameAsc: { field: "name", direction: "asc" },
	nameDesc: { field: "name", direction: "desc" },
	notesCountDesc: { field: "notesCount", direction: "desc" },
	notesCountAsc: { field: "notesCount", direction: "asc" }
}

const TAGS_SORT_FROM_PARTS: Record<TagsSortField, Record<TagsSortDirection, NoteTagsSortBy>> = {
	lastActivity: { desc: "lastActivityDesc", asc: "lastActivityAsc" },
	name: { asc: "nameAsc", desc: "nameDesc" },
	notesCount: { desc: "notesCountDesc", asc: "notesCountAsc" }
}

function TagsSortMenu({ value, onChange }: { value: NoteTagsSortBy; onChange: (next: NoteTagsSortBy) => void }) {
	const { t } = useTranslation("notes")
	const { field, direction } = TAGS_SORT_PARTS[value]

	const fields: { field: TagsSortField; label: string }[] = [
		{ field: "lastActivity", label: t("notesTagsSortLastActivity") },
		{ field: "name", label: t("notesTagsSortName") },
		{ field: "notesCount", label: t("notesTagsSortNotesCount") }
	]

	return (
		<DropdownMenu>
			<Tooltip>
				<TooltipTrigger
					render={
						<DropdownMenuTrigger
							render={
								<Button
									variant="ghost"
									size="icon-sm"
									aria-label={t("notesTagsSortMenuLabel")}
									className="app-region-no-drag"
								>
									<ArrowDownNarrowWideIcon />
								</Button>
							}
						/>
					}
				/>
				<TooltipContent>{t("notesTagsSortMenuLabel")}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent align="end">
				<DropdownMenuRadioGroup
					value={field}
					onValueChange={(next: TagsSortField) => {
						onChange(TAGS_SORT_FROM_PARTS[next][direction])
					}}
				>
					<DropdownMenuLabel>{t("notesTagsSortMenuLabel")}</DropdownMenuLabel>
					{fields.map(row => (
						<DropdownMenuRadioItem
							key={row.field}
							value={row.field}
						>
							{row.label}
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
				<DropdownMenuSeparator />
				<DropdownMenuRadioGroup
					value={direction}
					onValueChange={(next: TagsSortDirection) => {
						onChange(TAGS_SORT_FROM_PARTS[field][next])
					}}
				>
					<DropdownMenuRadioItem value="asc">{t("notesTagsSortAscending")}</DropdownMenuRadioItem>
					<DropdownMenuRadioItem value="desc">{t("notesTagsSortDescending")}</DropdownMenuRadioItem>
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

export function NotesSidebar() {
	const { t } = useTranslation(["notes", "common"])
	const isOnline = useIsOnline()
	const panelVisible = useIsSidebarPanelVisible()
	const navigate = useNavigate()
	const pathname = useRouterState({ select: state => state.location.pathname })
	const selectedUuid = selectedNoteUuidFromPath(pathname)

	const notesQuery = useNotes()
	const tagsQuery = useNoteTags()
	const viewModeQuery = useNotesViewModeQuery()
	const viewMode = viewModeQuery.data ?? DEFAULT_NOTES_VIEW_MODE
	const tagsSortByQuery = useNoteTagsSortByQuery()
	// Read once here and handed to every row: notes of this type carry no type mark. Held since boot, so the first
	// render already marks the right notes.
	const tagsSortBy = tagsSortByQuery.data ?? DEFAULT_NOTE_TAGS_SORT_BY
	const accountQuery = useAccountQuery()
	const currentUserId = accountQuery.data?.id
	// Always warm (unlike drive's sharedIn-only gate): every note in this single flat list could be owned
	// by anyone, not just a sharedIn subtree, so the blocked cross-reference applies unconditionally.
	const blocked = useBlockedUsers(true)
	// One subscription for every row's pin and favorite toggles, which wait for a note's queued edits as its menu does.
	const inflightUuids = useInflightNoteUuids()
	const failedUuids = useFailedNoteUuids()

	const [search, setSearch] = useState("")
	// Collapse state is in-memory only — a tag uuid present here is expanded.
	const [expandedTags, setExpandedTags] = useState<ReadonlySet<string>>(() => new Set())
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
	const importInputRef = useRef<HTMLInputElement | null>(null)
	const creatingNoteRef = useRef(false)
	const exportingAllRef = useRef(false)
	const [exportingAll, setExportingAll] = useState(false)
	// The header holding the filter field notes.search focuses (ListFilterInput takes no ref).
	const sidebarHeaderRef = useRef<HTMLDivElement | null>(null)

	// This filter is applied BEFORE either view builds its rows, so a blocked note's uuid is simply absent
	// from every downstream derivation (rows, selectableNotes, the live-selection re-derivation below) —
	// the same "just don't include it" mechanism the selection ghost-purge already relies on, no separate
	// purge step needed.
	const allNotes = filterNotesByBlockedOwner(notesQuery.data ?? [], blocked)
	// The on-device full-text index feeding the filters below; nothing is read outside an active search.
	const searchResult = useNoteSearch(allNotes, search)
	const searchHits = search.trim().length > 0 ? searchResult.hits : undefined
	const searchEmptyState = noteSearchEmptyState(searchResult)

	// One host for every row's menu (noteRow.tsx never opens a dialog itself — it only calls onAction).
	// currentUuid drives the delete/leave nav-away guard: a row-triggered delete of the currently-open
	// note still navigates to /notes before the row disappears out of the cache.
	const dialogHost = useNoteDialogHost()

	// The notes view's date groups ("Today", "Previous 7 days", …) cut on rolling windows back from now,
	// so the row model needs a clock — as state, never a `Date.now()` read in this render body (see
	// useNowMinute).
	const now = useNowMinute()

	// allTags, rows and both selectable lookups are all built before the next hook: the React Compiler
	// drops the memo scope of a value that is still mutable across a hook call.
	const allTags = tagsQuery.data ?? []

	// One flattened row model for BOTH views, so a single virtualizer covers either (never a nested
	// virtualizer per tag). Notes view: each note as a flat note row. Tags view: tag headers + expanded
	// member notes interleaved.
	const rows: NotesSidebarRow[] =
		viewMode === "notes"
			? buildNotesGroupedRows(allNotes, search, now, searchHits)
			: buildTagsViewRows({
					tags: allTags,
					notesByTag: buildNotesByTag(allNotes),
					expandedTagUuids: expandedTags,
					search,
					sortBy: tagsSortBy,
					untaggedLabel: t("notesTagUntagged"),
					hits: searchHits
				})

	// The ordered, currently-visible note set click-selection ranges walk (search-filtered, spans both
	// views). A view switch (viewMode) resets the selection/anchor, mirroring how a fresh directory
	// resets drive's own selection on navigation.
	const selectableNotes = selectableNotesFromRows(rows)
	const selectableIndexByRowKey = selectableRowIndexByKey(rows)
	const headerIndices = headerRowIndices(rows)

	const rawSelectedNotes = useNotesSelectionStore(useShallow(state => state.selectedNotes))
	// LIVE (ghost-purged) selection: re-derived from the current notes query every render, so a note
	// removed from the account (elsewhere, or by another tab) between selection and dispatch is never
	// targeted or counted towards the bulk bar's "2+ selected" threshold.
	const notesByUuid = new Map(allNotes.map(note => [note.uuid, note]))
	const liveSelectedNotes: Note[] = []
	for (const selected of rawSelectedNotes) {
		const live = notesByUuid.get(selected.uuid)

		if (live) {
			liveSelectedNotes.push(live)
		}
	}
	const selection = useNotesListSelection({ notes: selectableNotes, resetKey: viewMode, selectionCount: liveSelectedNotes.length })

	// A plain click selects the note it opens; a note opened any other way (created, imported, duplicated, browser
	// history) must not leave the one clicked before it selected. Two or more were picked on purpose and stay.
	const dropStaleSelection = useEffectEvent(() => {
		if (selectedUuid !== "" && liveSelectedNotes.length === 1 && liveSelectedNotes[0]?.uuid !== selectedUuid) {
			useNotesSelectionStore.getState().clearSelectedNotes()
		}
	})

	useEffect(() => {
		dropStaleSelection()
	}, [selectedUuid])

	async function handleViewModeChange(next: NotesViewMode): Promise<void> {
		if (next === viewMode) {
			return
		}

		await setNotesViewMode(next)
		await viewModeQuery.refetch()
	}

	function toggleTag(uuid: string): void {
		setExpandedTags(prev => toggleInSet(prev, uuid))
	}

	// Target of every "open the note just created/duplicated" path, including the tag-menu's
	// create-then-tag round trip (noteMenu.tsx).
	function openNote(note: Note): void {
		void navigate({ to: "/notes/$uuid", params: { uuid: note.uuid } })
	}

	// One New note at a time, from the button, the shortcut and the palette alike: nothing opens until the create
	// resolves, and a second trigger meanwhile would leave an extra empty note behind. A rejection reopens the gate too;
	// the activity has shown it by then.
	async function handleNewNote(): Promise<void> {
		if (creatingNoteRef.current) {
			return
		}

		creatingNoteRef.current = true

		const created = await runNoteCreateActivity(t("notesCreating"), async () =>
			createFailedAs(await createNote(), t("notesCreateError"))
		).catch(() => null)

		creatingNoteRef.current = false

		if (created !== null) {
			openNote(created)
		}
	}

	// One Export all at a time, from the menu item and the shortcut alike: a walk over every note can take
	// minutes with nothing on screen, and a second trigger would double the reads and the download. The
	// ref shuts the gate synchronously, the state disables the menu item; both reopen on a rejection too,
	// which takes the same error toast as a failed outcome. A rejection is turned into that outcome rather
	// than caught with try/finally, which the React Compiler does not compile.
	async function handleExportAll(): Promise<void> {
		if (exportingAllRef.current) {
			return
		}

		exportingAllRef.current = true
		setExportingAll(true)

		const outcome = await exportAllNotes(allNotes).catch((e: unknown): ExportAllOutcome => ({ status: "error", dto: asErrorDTO(e) }))

		exportingAllRef.current = false
		setExportingAll(false)
		toastNotesExportOutcome(outcome)
	}

	// The hidden file input's onChange: detect+sanitize+create all happen inside importNoteFromFile
	// (lib/import.ts); this only resolves the outcome and navigates, same shape as handleNewNote. Resets
	// the input's value after every pick (success or failure) so choosing the SAME file twice in a row
	// still fires a change event.
	async function handleImportFile(file: File): Promise<void> {
		const imported = await runNoteCreateActivity(t("notesImporting", { name: file.name }), async () =>
			createFailedAs(await importNoteFromFile(file), t("notesImportError", { name: file.name }))
		)

		if (imported !== null) {
			openNote(imported)
		}
	}

	async function handleTagsSortChange(next: NoteTagsSortBy): Promise<void> {
		await setNoteTagsSortBy(next)
		await tagsSortByQuery.refetch()
	}

	// Def in features/notes/lib/keymap.ts. Every notes action stands down under any open dialog or menu
	// (OUTSIDE_OVERLAYS): a note dialog (rename/delete/leave/createTag) or History, or a
	// row's menu, whose own Escape closes it without also clearing the selection. A new note is also
	// off on the same connectivity flag the button is disabled by, so the two (and the palette) can never disagree —
	// drive.newDirectory is gated identically.
	useAction(
		"notes.newNote",
		() => {
			void handleNewNote()
		},
		{ ...OUTSIDE_OVERLAYS, enabled: isOnline },
		[isOnline]
	)

	// Def in features/notes/lib/keymap.ts. Browser default for mod+a is "select all page text" — must
	// preventDefault or the native selection would visibly compete with the note-row selection.
	// Targets `selectableNotes` (already search-filtered) minus undecryptable ones — mirrors
	// drive.selectAll exactly.
	//
	// The selection actions below are additionally OFF while the panel is out of sight (drawer closed
	// below the layout breakpoint), and the trash keys ignore the selection then: every trace of a
	// selection — rows, count, bulk bar — lives inside this panel, so firing them there would swallow the
	// browser's own select-all and leave an invisible selection a later Delete could act on.
	// notes.newNote stays live: it navigates, so its result is visible wherever it is triggered from.
	useAction(
		"notes.selectAll",
		event => {
			event.preventDefault()
			useNotesSelectionStore.getState().setSelectedNotes(selectableNotesForSelectAll(selectableNotes))
		},
		{ ...OUTSIDE_OVERLAYS, enabled: panelVisible },
		[selectableNotes]
	)

	// Def in features/notes/lib/keymap.ts. No preventDefault — bare Escape has no disruptive browser
	// default.
	useAction(
		"notes.clearSelection",
		() => {
			useNotesSelectionStore.getState().clearSelectedNotes()
		},
		{ ...OUTSIDE_OVERLAYS, enabled: panelVisible }
	)

	// A scan, once per keypress: the uuid comes from the DOM or the URL, not typed as a note uuid.
	function noteWithUuid(uuid: string): Note | undefined {
		return allNotes.find(note => note.uuid === uuid)
	}

	// The note a per-note shortcut acts on: the one whose row the key was pressed in, else the note on screen.
	function keyTargetNote(event: KeyboardEvent): Note | undefined {
		return noteWithUuid(rowNoteUuid(event.target) ?? selectedUuid)
	}

	// A key whose entry offline disables is off with it, so the palette does not offer it either.
	function noteKeyOptions(id: NoteActionId, options: Options): Options {
		return { ...options, enabled: options.enabled !== false && (isOnline || !isNoteActionOfflineGated(id)) }
	}

	// Runs what the note's own menu would for `id`, through the menu's gate (offered for this note, online, its edits
	// not still queued). True when it ran, so the caller cancels the key's default only then.
	function runNoteKey(note: Note | undefined, id: NoteActionId): boolean {
		if (note === undefined) {
			return false
		}

		const descriptor = availableNoteAction(note, id, currentUserId, isOnline, isNoteInflight(note.uuid))

		if (descriptor === undefined || descriptor.run === "submenu") {
			return false
		}

		if (descriptor.run === "dialog") {
			dialogHost.openNoteDialog(descriptor.dialogKind, note)
		} else {
			void runNoteDirectAction(note, descriptor.id, t, duplicated => {
				openNote(duplicated)
			})
		}

		return true
	}

	// The selection the trash keys act on, null for the key's own note: only one that shows, so with the panel in sight
	// and wearing the ring. A click also selects the note it opens, which shows no ring and must not win over the row
	// the focus has moved to since.
	function trashKeySelection(): Note[] | null {
		const ringed = multiSelectionRingUuids(
			liveSelectedNotes.map(note => note.uuid),
			selectedUuid
		)

		return panelVisible && ringed.size > 0 ? liveSelectedNotes : null
	}

	// Def in features/notes/lib/keymap.ts. A selection (trashKeySelection) is trashed as the bulk bar does, when it offers
	// Trash at all (canBulkTrashNotes, its own gate); without one, the focused note, else the open one, as its menu's Trash
	// does. Unconfirmed: the toast offers Undo. preventDefault only once it acts: Backspace still has a "go back" default
	// in some engines.
	useAction(
		"notes.trash",
		keyboardEvent => {
			const selectedNotes = trashKeySelection()

			if (selectedNotes !== null) {
				if (!canBulkTrashNotes(aggregateNoteSelectionFlags(selectedNotes, currentUserId, isNoteUndecryptable))) {
					return
				}

				keyboardEvent.preventDefault()
				void runBulkActivity(notesTrashActivity(selectedNotes))

				return
			}

			if (runNoteKey(keyTargetNote(keyboardEvent), "trash")) {
				keyboardEvent.preventDefault()
			}
		},
		noteKeyOptions("trash", OUTSIDE_OVERLAYS),
		[isOnline, liveSelectedNotes, currentUserId, panelVisible, selectedUuid, allNotes]
	)

	// Def in features/notes/lib/keymap.ts. As notes.trash, for the selection's or the note's Delete permanently: both
	// confirm first.
	useAction(
		"notes.deletePermanently",
		keyboardEvent => {
			const selectedNotes = trashKeySelection()

			if (selectedNotes !== null) {
				if (!canBulkDeleteNotes(aggregateNoteSelectionFlags(selectedNotes, currentUserId, isNoteUndecryptable))) {
					return
				}

				keyboardEvent.preventDefault()
				dialogHost.openBulkDialog("deleteSelected", selectedNotes)

				return
			}

			if (runNoteKey(keyTargetNote(keyboardEvent), "deletePermanently")) {
				keyboardEvent.preventDefault()
			}
		},
		noteKeyOptions("deletePermanently", OUTSIDE_OVERLAYS),
		[isOnline, liveSelectedNotes, currentUserId, panelVisible, selectedUuid, allNotes]
	)

	// The focused or open note's menu entry `id`, as a key handler.
	function onNoteKey(id: NoteActionId): (keyboardEvent: KeyboardEvent) => void {
		return keyboardEvent => {
			if (runNoteKey(keyTargetNote(keyboardEvent), id)) {
				keyboardEvent.preventDefault()
			}
		}
	}

	// The focused row's menu entry `id` (its single keys).
	function onRowKey(id: NoteActionId): (keyboardEvent: KeyboardEvent) => void {
		return keyboardEvent => {
			runNoteKey(noteWithUuid(rowNoteUuid(keyboardEvent.target) ?? ""), id)
		}
	}

	const noteKeyDeps = [isOnline, currentUserId, selectedUuid, allNotes]

	// Defs in features/notes/lib/keymap.ts: the focused or open note's menu entries, through its menu's gate.
	useAction("notes.rename", onNoteKey("rename"), noteKeyOptions("rename", OUTSIDE_OVERLAYS), noteKeyDeps)
	useAction("notes.duplicate", onNoteKey("duplicate"), noteKeyOptions("duplicate", OUTSIDE_OVERLAYS), noteKeyDeps)
	useAction("notes.restore", onNoteKey("restore"), noteKeyOptions("restore", OUTSIDE_OVERLAYS), noteKeyDeps)
	useAction("notes.export", onNoteKey("export"), noteKeyOptions("export", OUTSIDE_OVERLAYS), noteKeyDeps)
	useAction("notes.history", onNoteKey("history"), noteKeyOptions("history", OUTSIDE_OVERLAYS), noteKeyDeps)
	useAction("notes.participants", onNoteKey("participants"), noteKeyOptions("participants", OUTSIDE_OVERLAYS), noteKeyDeps)

	// Single keys, on the focused row only: useAction cancels a matched printable key's default itself, and
	// ON_FOCUSED_ROW stands down before that anywhere else.
	useAction("notes.archive", onRowKey("archive"), noteKeyOptions("archive", { ...ON_FOCUSED_ROW, enabled: panelVisible }), noteKeyDeps)
	useAction("notes.pin", onRowKey("pin"), noteKeyOptions("pin", { ...ON_FOCUSED_ROW, enabled: panelVisible }), noteKeyDeps)
	useAction("notes.favorite", onRowKey("favorite"), noteKeyOptions("favorite", { ...ON_FOCUSED_ROW, enabled: panelVisible }), noteKeyDeps)

	// Def in features/notes/lib/keymap.ts. Into the sidebar's filter, in sight only; outside the editors, whose
	// find keeps the key (useAction skips editable targets).
	useAction(
		"notes.search",
		keyboardEvent => {
			const field = sidebarHeaderRef.current?.querySelector<HTMLInputElement>('input[type="search"]')

			if (field === undefined || field === null) {
				return
			}

			keyboardEvent.preventDefault()
			field.focus()
			field.select()
		},
		{ ...OUTSIDE_OVERLAYS, enabled: panelVisible }
	)

	// Defs in features/notes/lib/keymap.ts: the sidebar's "..." menu entries, under the same gates as its items.
	useAction(
		"notes.import",
		keyboardEvent => {
			const input = importInputRef.current

			if (input === null) {
				return
			}

			keyboardEvent.preventDefault()
			input.click()
		},
		{ ...OUTSIDE_OVERLAYS, enabled: isOnline },
		[isOnline]
	)

	useAction(
		"notes.newTag",
		keyboardEvent => {
			keyboardEvent.preventDefault()
			dialogHost.openCreateTagDialog()
		},
		{ ...OUTSIDE_OVERLAYS, enabled: isOnline },
		[isOnline]
	)

	useAction(
		"notes.exportAll",
		keyboardEvent => {
			if (notesQuery.isPending || allNotes.length === 0) {
				return
			}

			keyboardEvent.preventDefault()
			void handleExportAll()
		},
		OUTSIDE_OVERLAYS,
		[notesQuery.isPending, allNotes]
	)

	useAction(
		"notes.toggleView",
		keyboardEvent => {
			keyboardEvent.preventDefault()
			void handleViewModeChange(viewMode === "notes" ? "tags" : "notes")
		},
		{ ...OUTSIDE_OVERLAYS, enabled: panelVisible },
		[viewMode]
	)

	const activeQuery = viewMode === "notes" ? notesQuery : tagsQuery
	const searching = search.trim().length > 0

	// Null while listing; NotesSidebarList renders the rows then.
	function renderFallback(): ReactNode {
		if (activeQuery.isPending) {
			return (
				<PendingState
					fetchStatus={activeQuery.fetchStatus}
					size="md"
				/>
			)
		}

		if (blockingQueryError(activeQuery) !== null) {
			return (
				<SidebarNotice
					role="alert"
					icon={<StickyNoteIcon />}
					title={t("notesLoadError")}
					description={errorLabel(activeQuery.error)}
					action={
						<Button
							size="sm"
							variant="outline"
							onClick={() => {
								void activeQuery.refetch()
							}}
						>
							{t("common:tryAgain")}
						</Button>
					}
				/>
			)
		}

		if (rows.length === 0) {
			if (searching) {
				// A body still being read may yet match, and one that could not be read was never searched:
				// neither is a definitive "no results".
				if (searchEmptyState === "searching") {
					return (
						<SidebarNotice
							icon={<SearchIcon />}
							title={t("notesSearchingBodies")}
						/>
					)
				}

				if (searchEmptyState === "unsearched") {
					return (
						<SidebarNotice
							icon={<SearchIcon />}
							title={t("notesSearchEmptyTitle")}
							description={t("notesSearchUnsearchedBodies", { count: searchResult.failed })}
						/>
					)
				}

				return (
					<SidebarNotice
						icon={<SearchIcon />}
						title={t("notesSearchEmptyTitle")}
						description={t("notesSearchEmptyDescription")}
					/>
				)
			}

			return viewMode === "notes" ? (
				<SidebarNotice
					icon={<StickyNoteIcon />}
					title={t("notesEmptyTitle")}
					description={t("notesEmptyDescription")}
				/>
			) : (
				<SidebarNotice
					icon={<TagIcon />}
					title={t("notesTagsEmptyTitle")}
					description={t("notesTagsEmptyDescription")}
					action={
						// The empty-state's own create-tag entry point: reachable even when the account
						// has zero notes (the tags-view "no tags" state is agnostic to note count), unlike the
						// note-scoped createTag dialog this reuses instead (openCreateTagDialog carries no note).
						<Button
							variant="outline"
							size="sm"
							className="mt-1 app-region-no-drag"
							disabled={!isOnline}
							title={!isOnline ? t("common:offlineActionDisabled") : undefined}
							onClick={() => {
								dialogHost.openCreateTagDialog()
							}}
						>
							<PlusIcon />
							{t("noteActionCreateTag")}
						</Button>
					}
				/>
			)
		}

		return null
	}

	// The notes that wear the multi-selection ring, derived after every hook: the React Compiler reads a call as able
	// to mutate its arguments, which would stretch the selection's mutable range across the hooks and drop their memos.
	const liveSelectedUuids = multiSelectionRingUuids(
		liveSelectedNotes.map(note => note.uuid),
		selectedUuid
	)

	return (
		<ResizableSidebarPanel
			module="notes"
			resizeLabel={t("notesSidebarResize")}
		>
			<div
				ref={sidebarHeaderRef}
				className="flex flex-col gap-2 p-3"
			>
				<div className="flex items-center justify-between gap-2">
					<h2 className="truncate px-1 text-[15px] font-medium">{t("notesSidebarTitle")}</h2>
					<div className="flex items-center gap-0.5">
						<TooltipIconButton
							disabled={!isOnline}
							label={t("notesNewNote")}
							title={t("common:offlineActionDisabled")}
							shortcut={<Kbd action="notes.newNote" />}
							className="app-region-no-drag"
							onClick={() => {
								void handleNewNote()
							}}
						>
							<PlusIcon />
						</TooltipIconButton>
						{/* Bulk-ops menu — export/import/new-tag. The TRIGGER itself stays always-enabled: a
						zero-note account must still be able to reach "New tag" here; only the export item,
						which genuinely needs notes to zip, carries its own disabled state. */}
						<DropdownMenu>
							<Tooltip>
								<TooltipTrigger
									render={
										<DropdownMenuTrigger
											render={
												<Button
													variant="ghost"
													size="icon-sm"
													aria-label={t("notesSidebarMoreActions")}
													className="app-region-no-drag"
												>
													<MoreHorizontalIcon />
												</Button>
											}
										/>
									}
								/>
								<TooltipContent>{t("notesSidebarMoreActions")}</TooltipContent>
							</Tooltip>
							<DropdownMenuContent align="end">
								<DropdownMenuItem
									disabled={exportingAll || notesQuery.isPending || allNotes.length === 0}
									onClick={() => {
										void handleExportAll()
									}}
								>
									<DownloadIcon />
									{t("notesExportAllAction")}
								</DropdownMenuItem>
								<DropdownMenuItem
									disabled={!isOnline}
									title={!isOnline ? t("common:offlineActionDisabled") : undefined}
									onClick={() => {
										importInputRef.current?.click()
									}}
								>
									<UploadIcon />
									{t("notesImportAction")}
								</DropdownMenuItem>
								<DropdownMenuSeparator />
								<DropdownMenuItem
									disabled={!isOnline}
									title={!isOnline ? t("common:offlineActionDisabled") : undefined}
									onClick={() => {
										dialogHost.openCreateTagDialog()
									}}
								>
									<PlusIcon />
									{t("noteActionCreateTag")}
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
						{/* The actual file picker: hidden, triggered by the menu item above. Its `accept` is
						the widened import union (import.logic.ts), and the value resets after every pick so
						re-selecting the same file still fires a change event. */}
						<input
							ref={importInputRef}
							type="file"
							accept={importAcceptAttribute()}
							className="hidden"
							onChange={event => {
								const file = event.target.files?.[0]
								event.target.value = ""

								if (file) {
									void handleImportFile(file)
								}
							}}
						/>
					</div>
				</div>

				<ListFilterInput
					value={search}
					onChange={setSearch}
					placeholder={t("notesSearch")}
					ariaLabel={t("notesSearch")}
					wrapperClassName="app-region-no-drag"
				/>

				<div className="flex items-center gap-1.5">
					<div
						role="group"
						aria-label={t("notesViewToggleLabel")}
						className="flex flex-1 gap-0.5 rounded-lg bg-muted p-0.5 app-region-no-drag"
					>
						<button
							type="button"
							aria-pressed={viewMode === "notes"}
							onClick={() => {
								void handleViewModeChange("notes")
							}}
							className={segmentClass(viewMode === "notes")}
						>
							{t("notesViewNotes")}
						</button>
						<button
							type="button"
							aria-pressed={viewMode === "tags"}
							onClick={() => {
								void handleViewModeChange("tags")
							}}
							className={segmentClass(viewMode === "tags")}
						>
							{t("notesViewTags")}
						</button>
					</div>
					{/* Tags-view sort control, shown only in the view it applies to (the notes view has its
					own date-grouping instead, no sort control of its own). */}
					{viewMode === "tags" ? (
						<TagsSortMenu
							value={tagsSortBy}
							onChange={next => {
								void handleTagsSortChange(next)
							}}
						/>
					) : null}
				</div>
			</div>

			<div className="relative flex min-h-0 flex-1 flex-col">
				<div
					ref={setScrollElement}
					className="flex flex-1 scrollbar-gutter-stable flex-col overflow-y-auto px-1.5 pb-3 app-region-pane"
					style={headerIndices.length > 0 ? { scrollPaddingTop: HEADER_ROW_HEIGHT } : undefined}
				>
					<NotesSidebarList
						rows={rows}
						headerIndices={headerIndices}
						scrollElement={scrollElement}
						fallback={renderFallback()}
						label={t("notesListLabel")}
						selectedUuid={selectedUuid}
						liveSelectedUuids={liveSelectedUuids}
						nested={viewMode === "tags"}
						allTags={allTags}
						currentUserId={currentUserId}
						now={now}
						isOnline={isOnline}
						inflightUuids={inflightUuids}
						failedUuids={failedUuids}
						searchHits={searchHits}
						selectableIndexByRowKey={selectableIndexByRowKey}
						onToggleTag={toggleTag}
						onOpenNote={openNote}
						onTagAction={dialogHost.openTagDialog}
						onNoteAction={dialogHost.openNoteDialog}
						onPointerSelect={selection.handlePointerSelect}
						onToggleSelect={selection.toggleAt}
					/>
				</div>
				{/* Bottom-anchored floating selection bar — overlays the scroll container, replacing
				    nothing in the header. Mirrors directoryListing.tsx's own BulkActionBar placement. Shown
				    at 2+ selected only — a single selection is just normal browsing. */}
				{liveSelectedNotes.length >= BULK_BAR_MIN_SELECTION ? (
					<div className="pointer-events-none absolute inset-x-2 bottom-2 z-10 flex justify-center">
						<NotesBulkActionBar
							selectedNotes={liveSelectedNotes}
							allTags={allTags}
							currentUserId={currentUserId}
							onDialogAction={dialogHost.openBulkDialog}
						/>
					</div>
				) : null}
			</div>
			{dialogHost.renderActiveDialog()}
		</ResizableSidebarPanel>
	)
}

interface NotesSidebarListProps {
	rows: NotesSidebarRow[]
	headerIndices: readonly number[]
	scrollElement: HTMLDivElement | null
	// Rendered instead of the list (loading, error, empty) while non-null.
	fallback: ReactNode
	label: string
	selectedUuid: string
	liveSelectedUuids: ReadonlySet<string>
	nested: boolean
	allTags: readonly NoteTag[]
	currentUserId: bigint | undefined
	now: number
	isOnline: boolean
	inflightUuids: ReadonlySet<string>
	// Notes whose queued edit failed and waits for a retry.
	failedUuids: ReadonlySet<string>
	// The active search's body matches: a matching row shows its snippet.
	searchHits: NoteSearchHits | undefined
	selectableIndexByRowKey: ReadonlyMap<string, number>
	onToggleTag: (uuid: string) => void
	onOpenNote: (note: Note) => void
	onTagAction: (kind: NoteTagDialogKind, tag: NoteTag) => void
	onNoteAction: (kind: NoteActionDialogKind, note: Note) => void
	onPointerSelect: ListPointerSelection["handlePointerSelect"]
	onToggleSelect: ListPointerSelection["toggleAt"]
}

// Owns the virtualized list, which re-renders it on every range change while scrolling; split out so those renders
// stay here rather than reaching NotesSidebar. Mounted in every state, so the list and its measurement cache live
// exactly as long as the sidebar.
function NotesSidebarList({
	rows,
	headerIndices,
	scrollElement,
	fallback,
	label,
	selectedUuid,
	liveSelectedUuids,
	nested,
	allTags,
	currentUserId,
	now,
	isOnline,
	inflightUuids,
	failedUuids,
	searchHits,
	selectableIndexByRowKey,
	onToggleTag,
	onOpenNote,
	onTagAction,
	onNoteAction,
	onPointerSelect,
	onToggleSelect
}: NotesSidebarListProps) {
	const virtualList = useVirtualList({
		count: rows.length,
		getScrollElement: () => scrollElement,
		estimateSize: index => {
			const kind = rows[index]?.kind

			return kind === "tag" ? TAG_ROW_ESTIMATE : kind === "header" ? HEADER_ROW_HEIGHT : NOTE_ROW_ESTIMATE
		},
		overscan: 10,
		scrollPaddingStart: headerIndices.length > 0 ? HEADER_ROW_HEIGHT : 0,
		getItemKey: index => {
			const row = rows[index]

			return row !== undefined ? sidebarRowKey(row) : index
		},
		// The section header in view stays mounted, to be pinned.
		rangeExtractor: range => {
			const indexes = defaultRangeExtractor(range)
			const active = activeHeaderIndex(headerIndices, range.startIndex)

			return active === -1 || active >= (indexes[0] ?? 0) ? indexes : [active, ...indexes]
		},
		// The pinned header is read off the range at render.
		scrollState: true
	})

	// The index comes from the row's own key: a note under several expanded tags has a row, and an index, in each.
	const rowHandlers = useListRowHandlers({
		onAction: onNoteAction,
		onPointerSelect,
		onToggleSelect,
		indexOf: rowKey => selectableIndexByRowKey.get(rowKey) ?? -1
	})

	// The pinned header's <li>, set by its ref below.
	const pinnedRef = useRef<HTMLLIElement | null>(null)

	// The pinned header gives way to the next one (pinnedHeaderPush). Written straight to its element on every scroll,
	// since the list re-renders only when its range changes, and after every render, which may pin another header.
	// Reads the engine's measurements and offset only, never the layout.
	const { handle } = virtualList
	const pushPinnedHeader = () => {
		const pinned = pinnedRef.current

		if (pinned === null) {
			return
		}

		const index = Number(pinned.dataset["index"])
		const next = nextHeaderIndex(headerIndices, index)
		const push = pinnedHeaderPush(
			handle.measurementsCache[index]?.size ?? HEADER_ROW_HEIGHT,
			next !== undefined ? handle.measurementsCache[next]?.start : undefined,
			handle.scrollOffset ?? 0
		)

		pinned.style.transform = push > 0 ? `translateY(${String(-push)}px)` : ""
	}

	useLayoutEffect(pushPinnedHeader)

	const pushOnScroll = useEffectEvent(pushPinnedHeader)

	// Registered after the engine's own scroll listener (a layout effect), so its offset is already current here.
	useEffect(() => {
		if (scrollElement === null) {
			return
		}

		const onScroll = () => {
			pushOnScroll()
		}

		scrollElement.addEventListener("scroll", onScroll, { passive: true })

		return () => {
			scrollElement.removeEventListener("scroll", onScroll)
		}
	}, [scrollElement])

	// The focus stop (note link, tag button) of the row at `index`, once the list has it mounted.
	function rowStop(list: Element, index: number): HTMLElement | null {
		return list.querySelector<HTMLElement>(`li[data-index="${String(index)}"] [data-notes-row]`)
	}

	// Arrow keys, Home and End move between rows and Left/Right fold tags (notesRowKeyTarget), from a row's own
	// focus stop only: its ⋯ trigger owns its keys. A chord is some shortcut's, and Shift is left to the page.
	function handleKeyDown(event: ReactKeyboardEvent<HTMLUListElement>): void {
		if (event.defaultPrevented || event.shiftKey || hasCommandModifier(event) || isImeKeydown(event.nativeEvent)) {
			return
		}

		if (!(event.target instanceof HTMLElement) || !event.target.hasAttribute("data-notes-row")) {
			return
		}

		const from = Number(event.target.closest<HTMLElement>("li[data-index]")?.dataset["index"] ?? "-1")
		const result = notesRowKeyTarget(rows, from, event.key)

		if (result === null) {
			return
		}

		event.preventDefault()

		if (result.kind === "toggleTag") {
			const row = rows[from]

			if (row?.kind === "tag") {
				onToggleTag(row.tag.uuid)
			}

			return
		}

		const list = event.currentTarget

		if (rowStop(list, result.index) === null) {
			virtualList.handle.scrollToIndex(result.index)
		}

		// A row scrolled in from outside the window mounts on a later frame; a few are plenty.
		focusWhenMounted(list, () => rowStop(list, result.index), 3)
	}

	if (fallback !== null) {
		return fallback
	}

	const virtualItems = virtualList.virtualItems
	// The section header in view stays mounted (rangeExtractor) and pinned: rendered sticky, in flow at the
	// list's top, instead of at its own offset. Read off the range those items were cut from.
	const stickyIndex = activeHeaderIndex(headerIndices, virtualList.range?.startIndex ?? -1)

	return (
		// A plain list, deliberately neither tree nor listbox: both patterns owe a single-Tab-stop roving
		// focus model (every row link here stays its own Tab stop; the arrow keys above are a shortcut
		// between them, not that model), and one flat virtualizer cannot nest
		// DOM levels anyway — so the grouping stays where it honestly is, in the flat row order, with
		// each tag row's own aria-expanded as the only disclosure claim (same shape as the drive
		// sidebar's disclosure list). Positions are threaded per item because virtualization mounts
		// only a window: the DOM child count here is never the real total.
		<ul
			aria-label={label}
			onKeyDown={handleKeyDown}
			className="relative w-full"
			style={{ height: virtualList.totalSize }}
		>
			{virtualItems.map(virtualRow => {
				const row = rows[virtualRow.index]

				if (row === undefined) {
					return null
				}

				const sticky = virtualRow.index === stickyIndex
				const handlers = rowHandlers.rowFor(sidebarRowKey(row))

				return (
					<li
						key={virtualRow.key}
						data-index={virtualRow.index}
						aria-posinset={virtualRow.index + 1}
						aria-setsize={rows.length}
						ref={element => {
							virtualList.handle.measureElement(element)

							if (sticky) {
								pinnedRef.current = element
							} else if (pinnedRef.current === element) {
								pinnedRef.current = null
							}
						}}
						className={sticky ? "sticky top-0 z-10 w-full" : "absolute top-0 left-0 w-full"}
						style={sticky ? undefined : { transform: `translateY(${String(virtualRow.start)}px)` }}
					>
						{row.kind === "header" ? (
							<NotesGroupHeader row={row} />
						) : row.kind === "tag" ? (
							<TagGroupRow
								row={row}
								onToggle={onToggleTag}
								onTagAction={onTagAction}
								onCreateNoteInTag={onOpenNote}
							/>
						) : (
							<NoteRow
								note={row.note}
								selected={row.note.uuid === selectedUuid}
								multiSelected={liveSelectedUuids.has(row.note.uuid)}
								nested={nested}
								allTags={allTags}
								currentUserId={currentUserId}
								now={now}
								isOnline={isOnline}
								inflight={inflightUuids.has(row.note.uuid)}
								saveFailed={failedUuids.has(row.note.uuid)}
								snippet={searchHits?.body.get(row.note.uuid)?.snippet}
								onAction={rowHandlers.onAction}
								onDuplicated={onOpenNote}
								onPointerSelect={handlers.onPointerSelect}
								onLongPress={handlers.onLongPress}
							/>
						)}
					</li>
				)
			})}
		</ul>
	)
}
