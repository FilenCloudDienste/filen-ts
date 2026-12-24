import type { Note } from "@filen/sdk-rs"
import { onlineManager } from "@tanstack/react-query"
import { newestEntry } from "@filen/shared"
import { i18n } from "@/lib/i18n"
import { plainErrorDTO, type ErrorDTO } from "@/lib/sdk/errors"
import { runOp } from "@/lib/actions/outcome"
import { queryClient } from "@/queries/client"
import {
	heldNoteContentMaybeStale,
	noteContentQueryKey,
	readNoteContent,
	type NoteContentResult
} from "@/features/notes/queries/noteContent"
import { useNotesInflightStore } from "@/features/notes/store/useNotesInflight"

function queuedNoteContent(uuid: string): string | undefined {
	return newestEntry(useNotesInflightStore.getState().inflightContent[uuid])?.content
}

function cachedNoteContent(uuid: string): string | undefined {
	return queryClient.getQueryData<string | undefined>(noteContentQueryKey(uuid))
}

// A note's content AS THIS CLIENT KNOWS IT — the same precedence the editor's seed applies
// (deriveEditorSeed): an unsynced outbox edit first, then the content query cache, `undefined` when
// neither holds it. The cache only advances AFTER a successful push (sync.ts), so reading it alone
// reports text the user can see is stale.
export function localNoteContent(uuid: string): string | undefined {
	return queuedNoteContent(uuid) ?? cachedNoteContent(uuid)
}

// For copy and export: an unsynced edit, else the cached body when a read confirmed it current or the app is
// offline, else a read. The cache alone may be outdated: restored from disk, or edited elsewhere since. The read
// is not written to the cache, which would remount an open editor. Content that exists but never decrypted is
// reported as such, never coalesced to "" (an empty export is not a backup). A failed read is thrown as an
// ErrorDTO (runOp), never answered with the unconfirmed body.
export async function resolveLocalFirstContent(note: Note): Promise<NoteContentResult> {
	const queued = queuedNoteContent(note.uuid)

	if (queued !== undefined) {
		return { status: "ok", content: queued }
	}

	const cached = cachedNoteContent(note.uuid)

	if (cached !== undefined && (!onlineManager.isOnline() || !heldNoteContentMaybeStale(note.uuid, cached))) {
		return { status: "ok", content: cached }
	}

	const result = await runOp(readNoteContent(note))
	const cachedSince = cachedNoteContent(note.uuid)
	// Typed while the read ran: still queued, or already pushed, which leaves it in the cache.
	const newer = queuedNoteContent(note.uuid) ?? (cachedSince === cached ? undefined : cachedSince)

	return newer === undefined ? result : { status: "ok", content: newer }
}

export function noteUndecryptableError(): ErrorDTO {
	return plainErrorDTO(i18n.t("notes:noteContentUndecryptableError"))
}
