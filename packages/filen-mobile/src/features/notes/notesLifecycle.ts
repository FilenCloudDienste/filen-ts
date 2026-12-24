import auth from "@/lib/auth"
import logger from "@/lib/logger"
import { type Note, type NoteHistory } from "@/types"
import { wrapSdkNote } from "@/features/notes/utils"
import { noteContentQueryUpdate } from "@/features/notes/queries/useNoteContent.query"
import { noteHistoryQueryMarkRestored } from "@/features/notes/queries/useNoteHistory.query"
import { notesQueryGet, notesQueryPatch } from "@/features/notes/queries/useNotesQuery"
import { dropNoteLocally } from "@/features/notes/notesRemoval"
import { sync } from "@/features/notes/components/sync"
import { toSignalOpts } from "@/lib/signals"
import useSocketStore from "@/stores/useSocket.store"

export async function setPinned({ note, pinned, signal }: { note: Note; pinned: boolean; signal?: AbortSignal }) {
	if (pinned === note.pinned) {
		return note
	}

	const { authedSdkClient } = await auth.getSdkClients()

	note = wrapSdkNote(
		await authedSdkClient.setNotePinned(
			note,
			pinned,
			toSignalOpts(signal)
		)
	)

	notesQueryPatch(note.uuid, () => ({
		pinned
	}))

	return note
}

export async function setFavorited({ note, favorite, signal }: { note: Note; favorite: boolean; signal?: AbortSignal }) {
	if (favorite === note.favorite) {
		return note
	}

	const { authedSdkClient } = await auth.getSdkClients()

	note = wrapSdkNote(
		await authedSdkClient.setNoteFavorited(
			note,
			favorite,
			toSignalOpts(signal)
		)
	)

	notesQueryPatch(note.uuid, () => ({
		favorite
	}))

	return note
}

export async function archive({ note, signal }: { note: Note; signal?: AbortSignal }) {
	if (note.archive || note.trash) {
		return note
	}

	const { authedSdkClient } = await auth.getSdkClients()

	note = wrapSdkNote(
		await authedSdkClient.archiveNote(
			note,
			toSignalOpts(signal)
		)
	)

	notesQueryPatch(note.uuid, () => ({
		archive: true,
		trash: false
	}))

	return note
}

export async function restore({ note, signal }: { note: Note; signal?: AbortSignal }) {
	if (!(note.trash || note.archive)) {
		return note
	}

	const { authedSdkClient } = await auth.getSdkClients()

	note = wrapSdkNote(
		await authedSdkClient.restoreNote(
			note,
			toSignalOpts(signal)
		)
	)

	notesQueryPatch(note.uuid, () => ({
		archive: false,
		trash: false
	}))

	return note
}

export async function restoreFromHistory({ note, history, signal }: { note: Note; history: NoteHistory; signal?: AbortSignal }) {
	const { authedSdkClient } = await auth.getSdkClients()

	const listedStamp = () => notesQueryGet()?.find(n => n.uuid === note.uuid)?.editedTimestamp ?? note.editedTimestamp
	const stampBefore = listedStamp()

	const restored = wrapSdkNote(
		await authedSdkClient.restoreNoteFromHistory(
			note,
			history,
			toSignalOpts(signal)
		)
	)

	// The SDK hands back the old version's date; the server dates the note to the restore, and its event carries that
	// date. With the socket up, a row that changed meanwhile is left alone: the event set it, or is still to come and is
	// newer. One that did not change gets a stamp the event is newer than: this device's clock may be ahead of the
	// server's, and the row would then ignore that event and every edit made elsewhere until the server's caught up.
	// Without a socket no event comes: the change may be the late response of an earlier push, whose type must not stay on
	// the restored content. The row takes the version and the local time until the list is read again on reconnect.
	const connected = useSocketStore.getState().state === "connected"
	const stampNow = listedStamp()
	const now = BigInt(Date.now())
	const restoredAt = connected ? (stampNow === stampBefore ? now : stampNow) : now > stampNow ? now : stampNow + 1n
	const editedTimestamp = connected && stampNow === stampBefore ? stampBefore + 1n : restoredAt

	note = {
		...restored,
		editedTimestamp
	}

	const { preview, noteType, lastEditorId } = note

	notesQueryPatch(note.uuid, live =>
		live.editedTimestamp === stampBefore || (!connected && live.editedTimestamp === stampNow)
			? {
					preview,
					noteType,
					editedTimestamp,
					lastEditorId
				}
			: {}
	)

	try {
		noteHistoryQueryMarkRestored({
			uuid: note.uuid,
			id: history.id,
			restoredAt,
			editorId: auth.currentUserId()
		})
	} catch (e) {
		logger.warn("notes", "patching the cached history after a restore failed", { error: e, noteUuid: note.uuid })
	}

	// Otherwise a pass would push the still-queued pre-restore edits back over the restored version. They leave
	// the store at once, before the write below: the editor it reseeds prefers them as its seed. Only the flush
	// to disk is left to await.
	const discarded = sync.discardInflight(note.uuid)

	// A restore makes the note's content the restored version's content. The
	// history entry's content is optional: when present, optimistically paint it
	// into both caches; when absent (unknown), leave the cached content untouched
	// and let the next per-note fetch reconcile — never blank the note.
	const restoredContent = history.content

	if (typeof restoredContent === "string") {
		// Reseed the open editor: it compares its text with the cached content once this
		// query's dataUpdatedAt moves, so dataUpdatedAt is left out here to move it.
		noteContentQueryUpdate({
			params: {
				uuid: note.uuid
			},
			updater: restoredContent
		})
	}

	await discarded

	return note
}

export async function trash({ note, signal }: { note: Note; signal?: AbortSignal }) {
	if (note.trash) {
		return note
	}

	const { authedSdkClient } = await auth.getSdkClients()

	note = wrapSdkNote(
		await authedSdkClient.trashNote(
			note,
			toSignalOpts(signal)
		)
	)

	notesQueryPatch(note.uuid, () => ({
		archive: false,
		trash: true
	}))

	return note
}

export async function deleteNote({ note, signal }: { note: Note; signal?: AbortSignal }) {
	if (!note.trash) {
		return
	}

	const { authedSdkClient } = await auth.getSdkClients()

	await authedSdkClient.deleteNote(
		note,
		toSignalOpts(signal)
	)

	dropNoteLocally(note.uuid, { deferListRemoval: true })

	// Otherwise passes would push the note's queued edits until the server rejected them often enough, and
	// then report them as not saved.
	await sync.discardInflight(note.uuid)
}
