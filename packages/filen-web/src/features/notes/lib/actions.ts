import type { Note, NoteType } from "@filen/sdk-rs"
import { sdkApi } from "@/lib/sdk/client"
import { i18n } from "@/lib/i18n"
import { queryClient } from "@/queries/client"
import { accountQueryGet } from "@/queries/account"
import { notesQueryFind, notesQueryMerge, notesQueryRemove, notesQueryUpsert, runOwnNoteCreate } from "@/features/notes/queries/notes"
import { currentNoteContent, noteContentQueryKey } from "@/features/notes/queries/noteContent"
import { resolveLocalFirstContent, noteUndecryptableError } from "@/features/notes/lib/localContent"
import { recordNotePush } from "@/features/notes/lib/pushEchoes"
import { isNoteOwner } from "@/features/notes/lib/sort"
import { plainErrorDTO } from "@/lib/sdk/errors"
import { attemptOp, runOp, type ActionOutcome, type VoidActionOutcome } from "@/lib/actions/outcome"
import { getDefaultNoteType } from "@/features/notes/lib/preferences"
import { log } from "@/lib/log"

export type { ActionOutcome, VoidActionOutcome }

// The note action layer — no content editing (that lives separately in the sync layer). Every helper is a plain
// async function: call the SDK, then (only on success) patch the notes-list cache directly
// (confirm-then-patch, mirroring features/drive/lib/actions.ts and features/contacts/lib/actions.ts).
// Nothing here calls toast — every caller (noteMenu.tsx, the sidebar's new-note button, ...) resolves
// the outcome and surfaces `errorLabel(dto)` itself, same convention as drive's itemMenu.tsx.

function ownerGateError(): ActionOutcome<Note> {
	return { status: "error", dto: plainErrorDTO(i18n.t("notes:noteOwnerOnlyError")) }
}

// The row takes only the fields the action changed (notesQueryMerge), and the outcome carries that row.
function mergeOutcome(outcome: ActionOutcome<Note>, merge: (current: Note, returned: Note) => Note): ActionOutcome<Note> {
	if (outcome.status !== "success") {
		return outcome
	}

	const returned = outcome.item

	return { status: "success", item: notesQueryMerge(returned, current => merge(current, returned)) }
}

// Archive, trash and restore each set both flags.
function withDisposition(current: Note, returned: Note): Note {
	return { ...current, archive: returned.archive, trash: returned.trash }
}

// ── Create ───────────────────────────────────────────────────────────────

// The SDK creates a "text" note — no type-picker dialog on create, matching both mobile and old-web. A
// different default type (Appearance → Notes) retypes it right away; when that retype fails the text note
// stands (it exists either way) and the user can change its type from the note.
export function createNote(): Promise<ActionOutcome<Note>> {
	return runOwnNoteCreate(createDefaultNote)
}

// "Wed Dec 23 2026 08:00:00". The SDK's own default title has this form too, but in UTC.
function defaultNoteTitle(): string {
	return new Date().toString().split(" ").slice(0, 5).join(" ")
}

async function createDefaultNote(): Promise<ActionOutcome<Note>> {
	// Read before the round trip: the type the user had chosen when they asked for the note.
	const noteType = getDefaultNoteType()
	const outcome = await attemptOp(sdkApi.createNote(defaultNoteTitle()))

	if (outcome.status !== "success") {
		return outcome
	}

	let note = outcome.item

	if (note.noteType !== noteType) {
		const retyped = await attemptOp(retypeNewNote(note, noteType))

		if (retyped.status === "success") {
			note = retyped.item
		} else {
			log.warn("notes", "default note type not applied", retyped.dto.message)
		}
	}

	notesQueryUpsert(note)

	return { status: "success", item: note }
}

// A just-created note's retype, which writes its content ("" for a new note) again: recorded as this
// browser's own write before it is sent, so a late echo never reads as a save made elsewhere.
export async function retypeNewNote(note: Note, noteType: NoteType): Promise<Note> {
	const forget = recordNotePush(note.uuid, "")

	try {
		return await runOp(sdkApi.setNoteType(note, noteType, ""))
	} catch (e) {
		forget()

		throw e
	}
}

// ── Copy content ─────────────────────────────────────────────────────────

// What gets copied is what the user sees (resolveLocalFirstContent). A fetch failure or undecryptable
// content throws an ErrorDTO — the caller's own try/catch (noteDirectAction.ts's copyContent case) surfaces
// it as an error toast instead of silently copying an empty string.
export async function resolveNoteContent(note: Note): Promise<string> {
	const result = await resolveLocalFirstContent(note)

	if (result.status === "undecryptable") {
		// eslint-disable-next-line @typescript-eslint/only-throw-error -- ErrorDTO is the boundary contract, mirrors runOp's own convention
		throw noteUndecryptableError()
	}

	return result.content
}

// ── Duplicate ────────────────────────────────────────────────────────────

export function duplicateNote(note: Note): Promise<ActionOutcome<Note>> {
	return runOwnNoteCreate(async () => {
		const outcome = await attemptOp(sdkApi.duplicateNote(note))

		if (outcome.status !== "success") {
			return outcome
		}

		const { original, duplicated } = outcome.item

		// The original is not changed: its returned snapshot must not replace a listed row.
		if (notesQueryFind(original.uuid) === undefined) {
			notesQueryUpsert(original)
		}

		notesQueryUpsert(duplicated)

		// The copy, once opened, shows this text while its own read runs. A body this tab does not hold is not
		// fetched for it (that read would save none), and the original's entry is never written: moving its
		// dataUpdatedAt remounts an open editor (caret, scroll and undo lost).
		const content = queryClient.getQueryData<string>(noteContentQueryKey(original.uuid))

		if (content !== undefined) {
			queryClient.setQueryData(noteContentQueryKey(duplicated.uuid), content)
		}

		return { status: "success", item: duplicated }
	})
}

// ── Pin / favorite ───────────────────────────────────────────────────────

// Explicit-target variants (as opposed to togglePinned/toggleFavorited's "flip my own flag" shape)
// — the bulk selection bar needs every selected note driven to the SAME target value, not each
// note's own opposite (see features/notes/lib/bulk.ts's setPinnedNotes/setFavoritedNotes). No-op
// on an already-matching note, same idempotency rule as archiveNote/restoreNote/trashNote below.
export async function setNotePinned(note: Note, pinned: boolean): Promise<ActionOutcome<Note>> {
	if (note.pinned === pinned) {
		return { status: "success", item: note }
	}

	const outcome = await attemptOp(sdkApi.setNotePinned(note, pinned))

	return mergeOutcome(outcome, current => ({ ...current, pinned }))
}

export async function togglePinned(note: Note): Promise<ActionOutcome<Note>> {
	return setNotePinned(note, !note.pinned)
}

export async function setNoteFavorited(note: Note, favorited: boolean): Promise<ActionOutcome<Note>> {
	if (note.favorite === favorited) {
		return { status: "success", item: note }
	}

	const outcome = await attemptOp(sdkApi.setNoteFavorited(note, favorited))

	return mergeOutcome(outcome, current => ({ ...current, favorite: favorited }))
}

export async function toggleFavorited(note: Note): Promise<ActionOutcome<Note>> {
	return setNoteFavorited(note, !note.favorite)
}

// ── Lifecycle: archive / restore / trash / delete ───────────────────────

// Owner-gated (mobile and old-web both gate this action on ownerId). Checked here too, not only in the menu
// builder that hides the entry for a non-owner — defense-in-depth, same rule this codebase already
// applies to connectivity gates (library AND component layer).
export async function archiveNote(note: Note): Promise<ActionOutcome<Note>> {
	if (!isNoteOwner(note, accountQueryGet()?.id)) {
		return ownerGateError()
	}

	if (note.archive || note.trash) {
		return { status: "success", item: note }
	}

	const outcome = await attemptOp(sdkApi.archiveNote(note))

	return mergeOutcome(outcome, withDisposition)
}

export async function restoreNote(note: Note): Promise<ActionOutcome<Note>> {
	if (!note.archive && !note.trash) {
		return { status: "success", item: note }
	}

	const outcome = await attemptOp(sdkApi.restoreNote(note))

	return mergeOutcome(outcome, withDisposition)
}

// Out of the archive only. restoreNote also brings a note back from the trash, so a caller that may only
// unarchive (the assistant's set_note_flags, whose card says nothing of the trash) goes through this, which leaves a
// trashed note where it is.
export async function unarchiveNote(note: Note): Promise<ActionOutcome<Note>> {
	if (!note.archive || note.trash) {
		return { status: "success", item: note }
	}

	return restoreNote(note)
}

export async function trashNote(note: Note): Promise<ActionOutcome<Note>> {
	if (note.trash) {
		return { status: "success", item: note }
	}

	const outcome = await attemptOp(sdkApi.trashNote(note))

	// Trashed notes stay IN the flat list (sort.ts's noteBucket sorts them to the bottom tier) — there is
	// no separate notes-trash view (the sidebar only has the notes/tags views) — so the row is patched,
	// never removed.
	return mergeOutcome(outcome, withDisposition)
}

export interface DeleteNoteOptions {
	// Fired once the SDK confirms the permanent delete, BEFORE the note is stripped from the cache —
	// the caller's chance to navigate away first if this note is the currently-routed one (the nav-race
	// guard mobile solves with a 3s cache-removal defer; our router instead just needs the
	// navigation to have already committed before the row disappears out from under it).
	beforeCacheRemoval?: () => void
}

export async function deleteNote(note: Note, opts?: DeleteNoteOptions): Promise<VoidActionOutcome> {
	// Only a trashed note is a valid permanent-delete target (mirrors mobile's own deleteNote guard) —
	// defense-in-depth, same rule archiveNote/restoreNote/trashNote apply above. The menu only ever
	// surfaces "Delete permanently" once note.trash is true, but this stays safe for any future direct
	// caller (bulk actions, a shortcut, ...) that skips the menu gate.
	if (!note.trash) {
		return { status: "success" }
	}

	const outcome = await attemptOp(sdkApi.deleteNote(note))

	if (outcome.status === "error") {
		return outcome
	}

	opts?.beforeCacheRemoval?.()
	notesQueryRemove(note.uuid)

	return { status: "success" }
}

// ── Leave (non-owner self-remove) ────────────────────────────────────────

export async function leaveNote(note: Note, opts?: DeleteNoteOptions): Promise<VoidActionOutcome> {
	const userId = accountQueryGet()?.id

	if (userId === undefined) {
		return { status: "error", dto: plainErrorDTO(i18n.t("notes:noteNotSignedInError")) }
	}

	const outcome = await attemptOp(sdkApi.removeNoteParticipant(note, userId))

	if (outcome.status === "error") {
		return outcome
	}

	opts?.beforeCacheRemoval?.()
	notesQueryRemove(note.uuid)

	return { status: "success" }
}

// ── Rename / type conversion ─────────────────────────────────────────────

// No-op on empty/unchanged (mirrors mobile's setTitle) — a blank or identical value never
// reaches the SDK at all.
export async function setNoteTitle(note: Note, title: string): Promise<ActionOutcome<Note>> {
	const trimmed = title.trim()

	if (trimmed.length === 0 || trimmed === (note.title ?? "")) {
		return { status: "success", item: note }
	}

	const outcome = await attemptOp(sdkApi.setNoteTitle(note, trimmed))

	return mergeOutcome(outcome, current => ({ ...current, title: trimmed }))
}

// The retype writes the content back as the newest version, so the cached body is passed as `knownContent` only while
// a read confirms it current: restored from disk, or edited elsewhere since, it would revert that edit. Otherwise the
// SDK reads the content itself, under its lock. That read is never made here: it would remount an open editor.
export async function setNoteType(note: Note, noteType: NoteType): Promise<ActionOutcome<Note>> {
	if (note.noteType === noteType) {
		return { status: "success", item: note }
	}

	const knownContent = currentNoteContent(note.uuid)

	// The retype writes the content again; its echo is this browser's own write. Content the SDK reads
	// itself is not known here.
	const forget = knownContent === undefined ? undefined : recordNotePush(note.uuid, knownContent)
	const outcome = await attemptOp(sdkApi.setNoteType(note, noteType, knownContent))

	if (outcome.status === "error") {
		forget?.()

		return outcome
	}

	return mergeOutcome(outcome, (current, returned) => {
		// Only forward in time, type included: the server orders a note's retypes and content edits, and refuses an edit
		// under another type, so a row edited later already has the newer type.
		if (returned.editedTimestamp < current.editedTimestamp) {
			return current
		}

		return {
			...current,
			noteType: returned.noteType,
			editedTimestamp: returned.editedTimestamp,
			lastEditorId: returned.lastEditorId,
			// The SDK's preview is newer than the row's only when it read the content itself.
			...(knownContent === undefined && returned.preview !== undefined ? { preview: returned.preview } : {})
		}
	})
}
