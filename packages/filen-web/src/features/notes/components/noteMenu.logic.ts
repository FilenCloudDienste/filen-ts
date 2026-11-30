import { type LucideIcon } from "lucide-react"
import { NOTE_ACTION_DEFS } from "@/features/notes/lib/actionDefs"
import { hasNoteWriteAccess, isNoteOwner, isNoteUndecryptable, isTagUndecryptable } from "@/features/notes/lib/sort"
import type { Note, NoteTag, NoteType } from "@filen/sdk-rs"
import { type ActionDescriptor } from "@/lib/actionDescriptor"
import type { NotesKey } from "@/lib/i18n"

// Dialog kinds a note-menu entry can dispatch to the surface-level dialog host (useNoteDialogHost) —
// mirrors drive's DriveActionDialogKind split (selectionActions.ts).
export type NoteActionDialogKind = "rename" | "delete" | "leave" | "createTag" | "participants" | "history"

// Tag-row dialog kinds — disjoint from NoteActionDialogKind so the dialog host's active-dialog union
// discriminates on `kind` alone (a tag dialog carries a NoteTag, not a Note).
export type NoteTagDialogKind = "renameTag" | "deleteTag"

export type NoteActionId =
	| "rename"
	| "duplicate"
	| "export"
	| "copyId"
	| "copyContent"
	| "pin"
	| "favorite"
	| "tags"
	| "type"
	| "participants"
	| "history"
	| "archive"
	| "restore"
	| "trash"
	| "deletePermanently"
	| "leave"

// "submenu" nests a tags/type picker. `enabled` mirrors drive's descriptors' own field; only
// applyNoteOfflineGate below ever sets it.
export type NoteActionDescriptor = ActionDescriptor<
	NotesKey,
	NoteActionId,
	NoteActionDialogKind,
	{ run: "submenu"; submenu: "type" | "tags" }
> & { enabled?: boolean }

const RENAME: NoteActionDescriptor = { id: "rename", ...NOTE_ACTION_DEFS.rename, run: "dialog", dialogKind: "rename" }
const DUPLICATE: NoteActionDescriptor = { id: "duplicate", ...NOTE_ACTION_DEFS.duplicate, run: "direct" }
// Read-only utility actions, grouped right after duplicate — neither mutates the note, so both stay
// available regardless of ownership (unlike participants/archive below).
const EXPORT: NoteActionDescriptor = { id: "export", ...NOTE_ACTION_DEFS.export, run: "direct" }
const COPY_ID: NoteActionDescriptor = { id: "copyId", ...NOTE_ACTION_DEFS.copyId, run: "direct" }
// Decrypts and copies the note's raw content, grouped right next to copyId (both are read-only
// clipboard utilities, neither mutates the note).
const COPY_CONTENT: NoteActionDescriptor = { id: "copyContent", ...NOTE_ACTION_DEFS.copyContent, run: "direct" }
const TAGS: NoteActionDescriptor = { id: "tags", ...NOTE_ACTION_DEFS.tags, run: "submenu", submenu: "tags" }
const TYPE: NoteActionDescriptor = { id: "type", ...NOTE_ACTION_DEFS.type, run: "submenu", submenu: "type" }
const PARTICIPANTS: NoteActionDescriptor = {
	id: "participants",
	...NOTE_ACTION_DEFS.participants,
	run: "dialog",
	dialogKind: "participants"
}
const HISTORY: NoteActionDescriptor = { id: "history", ...NOTE_ACTION_DEFS.history, run: "dialog", dialogKind: "history" }
const ARCHIVE: NoteActionDescriptor = { id: "archive", ...NOTE_ACTION_DEFS.archive, run: "direct" }
const RESTORE: NoteActionDescriptor = { id: "restore", ...NOTE_ACTION_DEFS.restore, run: "direct" }
const TRASH: NoteActionDescriptor = { id: "trash", ...NOTE_ACTION_DEFS.trash, run: "direct" }
const DELETE_PERMANENTLY: NoteActionDescriptor = {
	id: "deletePermanently",
	...NOTE_ACTION_DEFS.deletePermanently,
	run: "dialog",
	dialogKind: "delete"
}
const LEAVE: NoteActionDescriptor = { id: "leave", ...NOTE_ACTION_DEFS.leave, run: "dialog", dialogKind: "leave" }

function pinDescriptor(note: Note): NoteActionDescriptor {
	return note.pinned ? { id: "pin", ...NOTE_ACTION_DEFS.unpin, run: "direct" } : { id: "pin", ...NOTE_ACTION_DEFS.pin, run: "direct" }
}

function favoriteDescriptor(note: Note): NoteActionDescriptor {
	return note.favorite
		? { id: "favorite", ...NOTE_ACTION_DEFS.unfavorite, run: "direct" }
		: { id: "favorite", ...NOTE_ACTION_DEFS.favorite, run: "direct" }
}

// Pure per-note menu builder shared by both the sidebar row's context menu and the editor header's ⋮
// trigger (noteMenu.tsx) — one descriptor list, gated purely on the note's own flags + ownership, so it
// stays trivially testable without rendering anything (mirrors driveSelectionActions).
export function noteMenuActions(note: Note, currentUserId: bigint | undefined): NoteActionDescriptor[] {
	const owner = isNoteOwner(note, currentUserId)

	// Trashed is the maximally-reduced set (mirrors drive's own trash-variant menu): only recovery or
	// permanent removal, nothing else makes sense on a note already on its way out.
	if (note.trash) {
		return [RESTORE, DELETE_PERMANENTLY]
	}

	// Undecryptable: the note key never unwrapped for this account, so its metadata + content stay
	// ciphertext — every action that needs decrypted data (rename/duplicate/export/copyId/pin/favorite/
	// tags/type/participants/history/archive) is impossible. Only the pure-uuid dispositions survive:
	// the owner can trash it, a participant can leave it. Mirrors drive + chats, where an undecryptable
	// item is likewise reduced to its uuid-only actions (driveSelectionActions / chatMenuActions).
	if (isNoteUndecryptable(note)) {
		return owner ? [TRASH] : [LEAVE]
	}

	// Rename and type rewrite the note itself, so a participant without write access is not offered them
	// (mobile parity, and the bulk bar's type gate). Pin, favorite and tags are this user's own.
	const writable = hasNoteWriteAccess(note, currentUserId)
	const actions: NoteActionDescriptor[] = [
		...(writable ? [RENAME] : []),
		DUPLICATE,
		EXPORT,
		COPY_ID,
		COPY_CONTENT,
		pinDescriptor(note),
		favoriteDescriptor(note),
		TAGS,
		...(writable ? [TYPE] : [])
	]

	// Participants opens the participants panel for anyone on the note: a participant sees who else is on it,
	// read-only (managing them stays the owner's, inside the panel). History stays open to any participant
	// (mobile parity — anyone with access can view a note's history; only restoring a version is gated further,
	// by the restore-from-history dialog itself).
	actions.push(PARTICIPANTS, HISTORY)

	// Archive/restore are mutually exclusive with each other, not with the rest of the menu — an
	// archived note keeps rename/duplicate/pin/favorite/tags/type, just swaps Archive for Restore.
	// Archive itself is owner-gated (mobile and old-web both gate it on ownerId); restoring OUT of archive
	// is not (mirrors mobile: any participant can restore, only entering archive is owner-only).
	if (note.archive) {
		actions.push(RESTORE)
	} else if (owner) {
		actions.push(ARCHIVE)
	}

	// Trash (owner) vs. Leave (non-owner self-remove) — the two ways a note can vanish from an owner's
	// vs. a participant's own list, mutually exclusive by ownership just like the archive gate above.
	actions.push(owner ? TRASH : LEAVE)

	return actions
}

// Whether noteMenuActions offers pin and favorite at all: everywhere but its two reduced menus (trashed,
// undecryptable). Lets a row show its own toggles without building the whole menu.
export function noteOffersPinAndFavorite(note: Note): boolean {
	return !note.trash && !isNoteUndecryptable(note)
}

// Ids whose dispatch is an unconditional SDK write — offline they can only fail. Read entries stay
// enabled: export/copyId/copyContent are cache-first reads, and participants/history only OPEN a
// readable panel or dialog — the mutating controls INSIDE them carry their own offline gate.
const OFFLINE_GATED_IDS: ReadonlySet<NoteActionId> = new Set<NoteActionId>([
	"rename",
	"duplicate",
	"pin",
	"favorite",
	"tags",
	"type",
	"archive",
	"restore",
	"trash",
	"deletePermanently",
	"leave"
])

// Whether offline leaves `id` disabled, for a key bound to it: its `enabled` flag, so the palette leaves it out too.
export function isNoteActionOfflineGated(id: NoteActionId): boolean {
	return OFFLINE_GATED_IDS.has(id)
}

export function applyNoteOfflineGate(actions: NoteActionDescriptor[], isOnline: boolean): NoteActionDescriptor[] {
	if (isOnline) {
		return actions
	}

	return actions.map(action => (OFFLINE_GATED_IDS.has(action.id) ? { ...action, enabled: false } : action))
}

// The menu entry a keyboard shortcut runs on `note`, or undefined when the menu would not offer it or would show it
// disabled (offline, or the note's own edits still queued): one gate for the menu and its shortcuts.
export function availableNoteAction(
	note: Note,
	id: NoteActionId,
	currentUserId: bigint | undefined,
	isOnline: boolean,
	inflight: boolean
): NoteActionDescriptor | undefined {
	if (inflight) {
		return undefined
	}

	const descriptor = applyNoteOfflineGate(noteMenuActions(note, currentUserId), isOnline).find(action => action.id === id)

	return descriptor?.enabled === false ? undefined : descriptor
}

// Tag-row context-menu descriptors (the sidebar tags view's own small menu) — same pure-builder shape
// as noteMenuActions so the entry list + favorite-label flip stay unit-testable without rendering.
export type TagActionDescriptor =
	| {
			id: "tagRename" | "tagDelete"
			labelKey: NotesKey
			icon: LucideIcon
			destructive?: boolean
			enabled?: boolean
			run: "dialog"
			dialogKind: NoteTagDialogKind
	  }
	| { id: "tagFavorite" | "tagCreateNote"; labelKey: NotesKey; icon: LucideIcon; enabled?: boolean; run: "direct" }

export function tagMenuActions(tag: NoteTag): TagActionDescriptor[] {
	const del: TagActionDescriptor = { id: "tagDelete", ...NOTE_ACTION_DEFS.tagDelete, run: "dialog", dialogKind: "deleteTag" }

	// Undecryptable tag: its name never decrypted, so rename (needs a decrypted starting value),
	// favorite (a metadata mutation), and create-note-in-tag (would attach a tag reference whose own
	// name can't be shown back to the user) all make no sense — only the pure-uuid delete survives
	// (mobile parity, tag/menu.tsx's own `tag.undecryptable` branch offers delete alone).
	if (isTagUndecryptable(tag)) {
		return [del]
	}

	const favorite: TagActionDescriptor = tag.favorite
		? { id: "tagFavorite", ...NOTE_ACTION_DEFS.tagUnfavorite, run: "direct" }
		: { id: "tagFavorite", ...NOTE_ACTION_DEFS.tagFavorite, run: "direct" }

	// "Create note (in this tag)", first (mobile's own tag menu order): a note created from here is
	// auto-tagged with THIS tag before opening, saving the create-then-tag-manually round trip.
	const createNote: TagActionDescriptor = { id: "tagCreateNote", ...NOTE_ACTION_DEFS.tagCreateNote, run: "direct" }

	return [createNote, { id: "tagRename", ...NOTE_ACTION_DEFS.tagRename, run: "dialog", dialogKind: "renameTag" }, favorite, del]
}

// Every tag action is a write, so the gate is unconditional over the whole list.
export function applyTagOfflineGate(actions: TagActionDescriptor[], isOnline: boolean): TagActionDescriptor[] {
	if (isOnline) {
		return actions
	}

	return actions.map(action => ({ ...action, enabled: false }))
}

export interface NoteTagSubmenuEntry {
	tag: NoteTag
	checked: boolean
}

// Tags submenu rows: every account tag, checked when the note already carries it. Pure so the checkmark
// gating is unit-testable without mounting the submenu.
export function noteTagSubmenuEntries(note: Note, allTags: readonly NoteTag[]): NoteTagSubmenuEntry[] {
	const noteTagUuids = new Set(note.tags.map(tag => tag.uuid))

	return allTags.map(tag => ({ tag, checked: noteTagUuids.has(tag.uuid) }))
}

export interface NoteTypeSubmenuEntry {
	noteType: NoteType
	labelKey: NotesKey
}

// Type submenu rows, fixed order over the five note types — a plain constant, not derived from NOTE_ACTION_DEFS
// (that map is keyed by action id, not by NoteType).
export const NOTE_TYPE_SUBMENU: readonly NoteTypeSubmenuEntry[] = [
	{ noteType: "text", labelKey: "noteTypeText" },
	{ noteType: "md", labelKey: "noteTypeMd" },
	{ noteType: "code", labelKey: "noteTypeCode" },
	{ noteType: "rich", labelKey: "noteTypeRich" },
	{ noteType: "checklist", labelKey: "noteTypeChecklist" }
]
