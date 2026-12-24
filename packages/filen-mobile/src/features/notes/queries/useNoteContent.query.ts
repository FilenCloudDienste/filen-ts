import { useQuery, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query"
import queryClient, { queryUpdater, getCachedQuery, type QueryUpdater } from "@/queries/client"
import auth from "@/lib/auth"
import i18n from "@/lib/i18n"
import logger from "@/lib/logger"
import { notesQueryGet } from "@/features/notes/queries/useNotesQuery"
import { readStartedInCurrentSocketSession, queryReadSinceSocketReconnect } from "@/queries/socketSession"
import { toSignalOpts } from "@/lib/signals"

export const BASE_QUERY_KEY = "useNoteContentQuery"

export type UseNoteContentQueryParams = {
	uuid: string
}

// Session memory of this query's own server reads, NOT dataUpdatedAt: local edits and the post-push
// truth write restamp that. A body restored from disk has no entry, so its first open still reads.
type ContentRead = {
	startedAt: number
	sequence: number
	editedTimestamp: bigint
}

const contentReads = new Map<string, ContentRead>()
const remoteEditSequences = new Map<string, number>()
let sequence = 0

// Every ContentEdited the socket delivers, whether or not the cached body got refreshed afterwards:
// the open note only raises a reload prompt the user may dismiss, and refreshAfterRemoteEdit skips
// locked, offline, drafted and mid-burst notes. The next open re-reads any of them.
export function noteContentRemoteEditSeen(uuid: string): void {
	remoteEditSequences.set(uuid, ++sequence)
}

// Whether a mount can show the cached body without re-reading: a string body (undefined is an
// undecryptable or unresolved read, never trusted), read by this query while the socket has been up
// ever since, with no remote edit announced after the read began and the listed edit stamp unchanged.
export function noteContentReadIsCurrent(uuid: string, state: { data: unknown; status: string }): boolean {
	const read = contentReads.get(uuid)
	const listed = notesQueryGet()?.find(n => n.uuid === uuid)

	return (
		typeof state.data === "string" &&
		state.status !== "error" &&
		read !== undefined &&
		readStartedInCurrentSocketSession(read.startedAt) &&
		(remoteEditSequences.get(uuid) ?? 0) < read.sequence &&
		listed !== undefined &&
		listed.editedTimestamp === read.editedTimestamp
	)
}

export async function fetchData(
	params: UseNoteContentQueryParams & {
		signal?: AbortSignal
	}
) {
	// The notes list query is the sole substrate for note identity: the screens gate on it before
	// this query runs, and every list writer commits to it synchronously.
	const note = notesQueryGet()?.find(n => n.uuid === params.uuid)

	if (!note) {
		logger.warn("notes-query", "note not in cache during content fetch; returning undefined", { uuid: params.uuid })

		return undefined
	}

	const read: ContentRead = {
		startedAt: Date.now(),
		sequence: ++sequence,
		editedTimestamp: note.editedTimestamp
	}

	const { authedSdkClient } = await auth.getSdkClients()

	const content = await authedSdkClient.getNoteContent(
		note,
		toSignalOpts(params.signal)
	)

	contentReads.set(params.uuid, read)

	return content
}

// Notes whose last completed read found a body that does not decrypt (or the note gone from the list). An older
// cached body survives that like any failed read, but must not pass for the note's content. Kept beside the
// query's error, which the next failed read replaces: only a body, read or written, ends it.
const unreadableNotes = new Set<string>()

// `error` is the query's. No read has failed since the last body without one, and it is what a component
// renders again on.
export function isNoteContentUnreadable(uuid: string, error: Error | null): boolean {
	return error !== null && unreadableNotes.has(uuid)
}

// The cache key for one note's content. Single source of the key shape — the offline ledger
// (features/notes/notesOffline) has to address the same entry to evict it from both the in-memory
// cache and the persisted store, and a key built by hand there would silently miss on any change here.
export function noteContentQueryKey(params: UseNoteContentQueryParams): unknown[] {
	return [BASE_QUERY_KEY, params]
}

export function useNoteContentQuery(
	params: UseNoteContentQueryParams,
	options?: Omit<UseQueryOptions, "queryKey" | "queryFn">
): UseQueryResult<Awaited<ReturnType<typeof fetchData>>, Error> {
	const query = useQuery({
		// A reopened note whose body is still current defers to staleTime (the editor passes Infinity),
		// which only an invalidation beats. Anything else re-reads, as every mount did before.
		refetchOnMount: cached => (noteContentReadIsCurrent(params.uuid, cached.state) ? true : "always"),
		...options,
		queryKey: noteContentQueryKey(params),
		queryFn: async ({ signal }) => {
			const content = await fetchData({
				...params,
				signal
			})

			if (content === undefined) {
				// A dropped read says nothing about a body written since.
				if (!signal.aborted) {
					unreadableNotes.add(params.uuid)
				}

				// The query cache shows this message.
				throw new Error(i18n.t("cannot_decrypt_toast"))
			}

			unreadableNotes.delete(params.uuid)

			return content
		}
	})

	return query as UseQueryResult<Awaited<ReturnType<typeof fetchData>>, Error>
}

// Current dataUpdatedAt of the cached per-note content query, or undefined when the note
// was never fetched. An open editor compares its text with the cached content once this timestamp
// moves — callers that update the cached content WITHOUT wanting that (sync's post-push truth
// write) pass it back into noteContentQueryUpdate to keep it stable.
export function noteContentQueryDataUpdatedAt(params: UseNoteContentQueryParams): number | undefined {
	return queryClient.getQueryState(noteContentQueryKey(params))?.dataUpdatedAt
}

// Drops a read under way and keeps what is cached: disabling the query stops only the next one. A direct hash
// lookup, as cancelQueries hashes the key against every cached query.
export function noteContentQueryCancel(params: UseNoteContentQueryParams): void {
	void getCachedQuery(noteContentQueryKey(params))?.cancel({
		revert: true
	})
}

// Whether the cached body was read (or is being read) since the socket last connected, so a re-check after
// the reconnect has nothing to add.
export function noteContentQueryReadSinceSocketReconnect(params: UseNoteContentQueryParams): boolean {
	const query = getCachedQuery(noteContentQueryKey(params))

	return query !== undefined && queryReadSinceSocketReconnect(query)
}

// Non-reactive read of the cached per-note content (undefined when never fetched/written).
// Used by the editor's frozen-seed derivation, which must read sources without subscribing.
export function noteContentQueryGet(params: UseNoteContentQueryParams): Awaited<ReturnType<typeof fetchData>> {
	return queryClient.getQueryData(noteContentQueryKey(params))
}

export function noteContentQueryUpdate({
	updater,
	params,
	dataUpdatedAt
}: {
	params: Parameters<typeof fetchData>[0]
} & {
	updater: QueryUpdater<Awaited<ReturnType<typeof fetchData>>>
	dataUpdatedAt?: number
}): void {
	queryUpdater.set<Awaited<ReturnType<typeof fetchData>>>(
		noteContentQueryKey(params),
		prev => {
			const currentData = prev ?? (undefined satisfies Awaited<ReturnType<typeof fetchData>>)
			const content = typeof updater === "function" ? updater(currentData) : updater

			if (content !== undefined) {
				unreadableNotes.delete(params.uuid)
			}

			return content
		},
		dataUpdatedAt
	)
}

export default useNoteContentQuery
