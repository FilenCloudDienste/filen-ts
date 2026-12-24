import { type UseQueryOptions } from "@tanstack/react-query"
import queryClient, { getCachedQuery } from "@/queries/client"
import { createFixedKeyQuery } from "@/queries/createFixedKeyQuery"
import { socketCoveredRefetchOnMount } from "@/queries/socketSession"
import auth from "@/lib/auth"
import { type Note } from "@/types"
import { toSignalOpts } from "@/lib/signals"
import { wrapSdkNote } from "@/features/notes/utils"

export const BASE_QUERY_KEY = "useNotesQuery"

// A secondary notes screen (tag drill-down, Manage Tags) mounting over a listing this device read from
// the server within the window shows it instead of re-reading. Past the window it re-reads as before:
// pins, favorites, trash state and tags changed on another device carry no socket event.
export const NOTES_REUSE_WINDOW_MS = 60 * 1000

// Only a read of this query counts, not a bare fetchData whose listing never reaches the cache (the
// offline pass, the boot reconcile), and only one from the current socket session: events missed while
// backgrounded or disconnected are not in it.
export const reuseRecentNotesRead = {
	refetchOnMount: socketCoveredRefetchOnMount(NOTES_REUSE_WINDOW_MS)
} satisfies Omit<UseQueryOptions, "queryKey" | "queryFn">

export async function fetchData(params?: { signal?: AbortSignal }) {
	const { authedSdkClient } = await auth.getSdkClients()

	const all = await authedSdkClient.listNotes(
		toSignalOpts(params?.signal)
	)

	return all.map(wrapSdkNote)
}

const notesQuery = createFixedKeyQuery({
	baseKey: BASE_QUERY_KEY,
	fetchData,
	empty: () => [],
	keepWritesDuringRead: true
})

export const useNotesQuery = notesQuery.useQuery
export const notesQueryGet = notesQuery.get
export const notesQueryUpdate = notesQuery.update

// Through the query registry rather than the bare fetchData, so a mounted observer's in-flight read is shared.
export function notesQueryFetch(): Promise<Note[]> {
	// fetchQuery answers from the cache when the clock was set back behind the list's own time.
	getCachedQuery([BASE_QUERY_KEY])?.invalidate()

	return queryClient.fetchQuery({
		queryKey: [BASE_QUERY_KEY],
		queryFn: ({ signal }) =>
			notesQuery.read({
				signal
			})
	})
}

// Notes shared or created elsewhere that the cached list may lack, or hold as they were before this account was removed
// from them (true: listed when announced), and whether a run below is already reading for them.
const newNotes = new Map<string, boolean>()
let readingForNewNotes = false

// Reads the list for a note created elsewhere, once for all that arrive during a read. A read under way may have begun
// too early to hold the note, but is never replaced: a burst would restart it each time, and the list would show nothing
// new until the burst ends. It finishes and shows, and one more follows only if a note is still missing, or was listed
// before: whether the finished read held it anew or it is the old row cannot be told.
export async function notesQueryReadForNewNote(uuid: string): Promise<void> {
	newNotes.set(uuid, notesQueryGet()?.some(note => note.uuid === uuid) === true)

	if (readingForNewNotes) {
		return
	}

	readingForNewNotes = true

	try {
		while (newNotes.size > 0 && auth.isSessionActive()) {
			const query = getCachedQuery([BASE_QUERY_KEY])

			// The query cache's onError reports a failed read.
			if (query?.state.fetchStatus === "fetching") {
				await query.fetch().catch(() => {})
			} else {
				// One read each: a note it doesn't list is gone again.
				newNotes.clear()

				await notesQueryFetch().catch(() => {})
			}

			for (const note of notesQueryGet() ?? []) {
				if (newNotes.get(note.uuid) === false) {
					newNotes.delete(note.uuid)
				}
			}
		}
	} finally {
		newNotes.clear()
		readingForNewNotes = false
	}
}

// A failed refetch keeps the data and only flips `status` (#103) — resolve from the cached list so an
// offline note still opens.
export function useCachedNote(uuid: string | undefined): Note | null {
	const query = useNotesQuery({
		enabled: false
	})

	return uuid ? (query.data?.find(n => n.uuid === uuid) ?? null) : null
}

// Patches onto the LIVE cache entry rather than a closure-captured copy: concurrent writers (bulk
// Promise.all, socket events) would otherwise each rebuild from the same stale base and the last
// write would revert the others until the next refetch.
export function notesQueryPatch(uuid: string, patch: (live: Note) => Partial<Note>) {
	notesQueryUpdate({
		updater: prev =>
			prev.map(n =>
				n.uuid === uuid
					? {
							...n,
							...patch(n)
						}
					: n
			)
	})
}

export default useNotesQuery
