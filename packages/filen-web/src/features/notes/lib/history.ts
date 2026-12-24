import type { Note, NoteHistory } from "@filen/sdk-rs"
import { sdkApi } from "@/lib/sdk/client"
import { queryClient } from "@/queries/client"
import { invalidateCached } from "@/queries/patch"
import { log } from "@/lib/log"
import { notesQueryMerge } from "@/features/notes/queries/notes"
import { noteContentQueryKey } from "@/features/notes/queries/noteContent"
import { useNotesInflightStore, endEditingSession } from "@/features/notes/store/useNotesInflight"
import { sync } from "@/features/notes/lib/sync"
import { recordNotePush } from "@/features/notes/lib/pushEchoes"
import { attemptOp, type ActionOutcome } from "@/lib/actions/outcome"

export type { ActionOutcome }

// Restore-from-history — the history dialog's own action. Mirrors mobile's restoreFromHistory
// (notesLifecycle.ts) inflight-clear sequencing VERBATIM: the restored version
// wins outright, so any unsynced local edit for this note must never survive to be pushed back over
// it by the outbox's next pass. This is the same drop-entry/clear-rejections/flush-to-disk seam
// socketHandlers.ts's reloadRemoteEdit already uses for the analogous "server wins" case.
export async function restoreNoteFromHistory(note: Note, history: NoteHistory): Promise<ActionOutcome<Note>> {
	// Its echo is this browser's own write, not an edit made elsewhere.
	const forget = history.content === undefined ? undefined : recordNotePush(note.uuid, history.content)
	const outcome = await attemptOp(sdkApi.restoreNoteFromHistory(note, history))

	if (outcome.status === "error") {
		forget?.()

		return outcome
	}

	const returned = outcome.item
	// Everything a restore changes. The edited time is the version's own, so it may go back.
	const updated = notesQueryMerge(returned, current => {
		const next: Note = {
			...current,
			noteType: returned.noteType,
			editedTimestamp: returned.editedTimestamp,
			lastEditorId: returned.lastEditorId
		}

		if (returned.preview === undefined) {
			delete next.preview
		} else {
			next.preview = returned.preview
		}

		return next
	})

	// Drop any unsynced local content for this note BEFORE touching the content cache below — the
	// content query is disabled while the user is editing (enabled: !editing), so dropping the entry AND
	// closing the session first re-enables it in time for the cache write/invalidate that follows to
	// actually take effect. A restore is a deliberate reseed, so ending a live session is the point.
	sync.dropEntry(updated.uuid)
	sync.clearRejections(updated.uuid)
	endEditingSession(updated.uuid)

	const flushed = await sync.flushToDisk(useNotesInflightStore.getState().inflightContent)

	if (!flushed) {
		log.warn("notes", "restore from history: outbox flush failed", updated.uuid)
	}

	const contentKey = noteContentQueryKey(updated.uuid)

	if (history.content !== undefined) {
		// Paint the known restored content directly (mobile's own optimistic write) — a plain
		// setQueryData bumps dataUpdatedAt (the editor's remount key), so a mounted editor reseeds with
		// the restored text immediately, no round trip needed.
		queryClient.setQueryData<string>(contentKey, history.content)
	} else {
		// Unknown content (mobile parity: "leave the cached content untouched... let the next per-note
		// fetch reconcile") — invalidate so the now re-enabled query refetches on its next observer.
		invalidateCached(contentKey)
	}

	return { status: "success", item: updated }
}
