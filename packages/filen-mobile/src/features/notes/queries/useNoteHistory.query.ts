import { useQuery, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query"
import auth from "@/lib/auth"
import logger from "@/lib/logger"
import { queryUpdater } from "@/queries/client"
import { createReadPatches } from "@/queries/readPatches"
import { notesQueryGet } from "@/features/notes/queries/useNotesQuery"
import { toSignalOpts } from "@/lib/signals"
import { type NoteHistory } from "@/types"

export const BASE_QUERY_KEY = "useNoteHistoryQuery"

const HISTORY_GC_TIME = 5 * 60 * 1000

export type UseNoteHistoryQueryParams = {
	uuid: string
}

export async function fetchData(
	params: UseNoteHistoryQueryParams & {
		signal?: AbortSignal
	}
) {
	// The notes list query is the sole substrate for note identity: the screens gate on it before
	// this query runs, and every list writer commits to it synchronously.
	const note = notesQueryGet()?.find(n => n.uuid === params.uuid)

	if (!note) {
		logger.warn("notes-query", "note not in cache during history fetch; returning empty", { uuid: params.uuid })

		return []
	}

	const { authedSdkClient } = await auth.getSdkClients()

	return await authedSdkClient.getNoteHistory(
		note,
		toSignalOpts(params.signal)
	)
}

// Single source of the key shape: dropping a removed note has to address the persisted row too.
export function noteHistoryQueryKey(params: UseNoteHistoryQueryParams): unknown[] {
	return [BASE_QUERY_KEY, params]
}

const historyReadPatches = createReadPatches<NoteHistory[]>()

// The read behind every history query: a version restored meanwhile stays the newest (see createReadPatches).
async function readHistory(params: Parameters<typeof fetchData>[0]): Promise<NoteHistory[]> {
	return (await historyReadPatches.read(noteHistoryQueryKey({ uuid: params.uuid }), () => fetchData(params))).patched
}

export function useNoteHistoryQuery(
	params: UseNoteHistoryQueryParams,
	options?: Omit<UseQueryOptions, "queryKey" | "queryFn">
): UseQueryResult<Awaited<ReturnType<typeof fetchData>>, Error> {
	const query = useQuery({
		// Every version with its full content, up to tens of MB: kept only long enough to reopen it.
		gcTime: HISTORY_GC_TIME,
		...options,
		queryKey: noteHistoryQueryKey(params),
		queryFn: ({ signal }) =>
			readHistory({
				...params,
				signal
			})
	})

	return query as UseQueryResult<Awaited<ReturnType<typeof fetchData>>, Error>
}

// A restore re-stamps the version's own row on the server, which makes it the newest. Patched into the cached
// history, if there is one: a read carries the full content of every version. The next mount reads the
// server's stamp.
export function noteHistoryQueryMarkRestored({
	uuid,
	id,
	restoredAt,
	editorId
}: UseNoteHistoryQueryParams & {
	id: NoteHistory["id"]
	restoredAt: bigint
	editorId: NoteHistory["editorId"] | null
}): void {
	const queryKey = noteHistoryQueryKey({ uuid })
	const stampBefore = queryUpdater.get<NoteHistory[]>(queryKey)?.find(version => version.id === id)?.editedTimestamp

	if (stampBefore === undefined) {
		return
	}

	const updater = (prev: NoteHistory[] = []): NoteHistory[] => {
		// Dated to the restore already, by this updater or by a read taken after it.
		if (prev.find(version => version.id === id)?.editedTimestamp !== stampBefore) {
			return prev
		}

		// Past every other stamp, or a device clock behind the server's would leave the version below the top.
		const editedTimestamp = prev.reduce(
			(stamp, version) => (version.editedTimestamp >= stamp ? version.editedTimestamp + 1n : stamp),
			restoredAt
		)

		return prev.map(version =>
			version.id === id
				? {
						...version,
						editedTimestamp,
						editorId: editorId ?? version.editorId
					}
				: version
		)
	}

	historyReadPatches.record(queryKey, updater)
	queryUpdater.set<NoteHistory[]>(queryKey, updater)
}

export default useNoteHistoryQuery
