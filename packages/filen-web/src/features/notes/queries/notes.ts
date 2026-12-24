import { notifyManager, useQuery, type UseQueryResult } from "@tanstack/react-query"
import { sdkApi } from "@/lib/sdk/client"
import { currentSocketEpoch, socketLiveSince } from "@/lib/sdk/socketSession"
import { queryClient } from "@/queries/client"
import { queryNow } from "@/queries/queryNow"
import { dropUnlistedContent, onReadLanded } from "@/queries/listReads"
import { removeQueriesAndPersisted } from "@/queries/persist"
import { cachedQuery, patchQuery, replaceOrAppend } from "@/queries/patch"
import type { Note } from "@filen/sdk-rs"
import { forgetNoteText, noteContentQueryKey } from "@/features/notes/queries/noteContent"
import { useNotesInflightStore } from "@/features/notes/store/useNotesInflight"

// One global list query, mirroring mobile's useNotesWithContent.query.ts — every variant (all
// notes / tags view / a single tag's notes) derives from this one cache slice client-side (see
// features/notes/lib/sort.ts), same rationale as CONTACTS_QUERY_KEY: exactly one notes list per
// session, no per-filter key.
export const NOTES_QUERY_KEY = ["notes", "list"] as const

// Plain, testable query function — same rationale as fetchContacts/fetchDirectoryListing: the hook
// wrapper below is a one-line pass-through no node-environment test can render (no DOM — see
// vitest.config.ts), so this is exported and unit-tested against a mocked sdkApi instead.
export async function fetchNotes(): Promise<Note[]> {
	const epoch = currentSocketEpoch()
	const notes = await sdkApi.listNotes()

	listReadEpoch = epoch !== null && socketLiveSince(epoch) ? epoch : null

	return notes
}

// The socket session the latest list read ran under. A socket patch can create the cache without a read
// (notesQueryUpdate's `prev ?? []`), the cache is restored from disk at boot, and events missed while
// disconnected only reach it with the next read: the cache is the current list only while that session
// lasts.
let listReadEpoch: number | null = null

// When the list read about to land in the cache began.
let landingReadBeganAt: number | null = null

let landingWatched = false

// The list query's own read (fetchNotes alone never lands in the cache), which then drops the cached text of notes
// that are gone. Watched from the first read rather than at import, so a module that only imports this one adds no
// listener.
async function fetchListedNotes(): Promise<Note[]> {
	if (!landingWatched) {
		landingWatched = true

		onReadLanded(NOTES_QUERY_KEY, dropGoneNoteContent)
	}

	const beganAt = Date.now()
	const notes = await fetchNotes()

	landingReadBeganAt = beganAt

	return notes
}

// Kept: a note on screen (the editor observes its content even while editing disables the query), one with an unsynced
// edit, and all of them until the outbox has loaded those.
function dropGoneNoteContent(): void {
	const beganAt = landingReadBeganAt

	landingReadBeganAt = null

	if (beganAt === null) {
		return
	}

	const dropped = dropUnlistedContent(
		["notes", "content"],
		query => (query.queryKey as ReturnType<typeof noteContentQueryKey>)[2].uuid,
		notesQueryGet() ?? [],
		beganAt,
		(uuid, query) => {
			const { inflightContent, outboxHydrated } = useNotesInflightStore.getState()

			return !outboxHydrated || inflightContent[uuid] !== undefined || query.getObserversCount() > 0
		}
	)

	if (dropped.length > 0) {
		forgetNoteText(dropped)
	}
}

// The list for a reader outside the sidebar (the assistant): the cache while it is current, else one read.
export async function notesQueryRead(): Promise<Note[]> {
	const cached = notesQueryGet()

	if (cached !== undefined && listReadEpoch !== null && socketLiveSince(listReadEpoch)) {
		return cached
	}

	return queryNow({ queryKey: NOTES_QUERY_KEY, queryFn: fetchListedNotes, staleTime: 0 })
}

export function useNotes(options?: { refetchOnMount?: boolean }): UseQueryResult<Note[]> {
	return useQuery({
		queryKey: NOTES_QUERY_KEY,
		queryFn: fetchListedNotes,
		refetchOnMount: options?.refetchOnMount ?? true
	})
}

// Refetches only a mounted list: an unmounted one is stale anyway (staleTime 0) and reads on its next
// mount. A read in flight is replaced unless `cancelRefetch` is false, for a caller that knows it began
// late enough to join.
function refetchNotes(cancelRefetch = true): void {
	void queryClient.invalidateQueries({ queryKey: NOTES_QUERY_KEY, exact: true }, { cancelRefetch })
}

// A cache miss (nobody has mounted the notes list yet) defaults to [] so the patch still lands for
// whenever it first mounts. A read the patch cancels runs again after it (patchQuery): left at that, the
// list would sit on the patch until the next focus, missing whatever the aborted read was for (the mount
// read of a list a socket patch seeded, the row of a note created elsewhere).
export function notesQueryUpdate(updater: (prev: Note[]) => Note[]): void {
	patchQuery<Note[]>(NOTES_QUERY_KEY, prev => updater(prev ?? []))
}

// A list read that starts after a change the cache cannot be patched with: the row of a note created
// elsewhere (its event carries no Note), or a write this tab applies no patch for (an echo of its own
// account's edit). `onlyIfFetching` limits it to replacing a read already in flight, which may have
// been snapshotted before the change. A list never read needs nothing: its first mount reads fresher.
// An initial fetch in flight would only be joined by a refetch, so the read follows it instead, and
// every change queued meanwhile shares that one read.
export function notesQueryRefetch(options?: { onlyIfFetching?: boolean }): void {
	const query = cachedQuery<Note[]>(NOTES_QUERY_KEY)

	if (query === undefined) {
		return
	}

	const fetching = query.state.fetchStatus !== "idle"

	if (options?.onlyIfFetching === true && !fetching) {
		return
	}

	if (query.state.data !== undefined) {
		refetchNotes()

		return
	}

	if (fetching) {
		// A rejection is a failed fetch (the query retries on its own triggers) or one replaced by a read
		// that began after this call.
		query.promise?.then(
			() => {
				refetchNotes(false)
			},
			() => undefined
		)
	}
}

// This tab's creates in progress, and the notes announced over the socket meanwhile. The server announces a new note
// before the create that made it returns, so the note is not listed yet, and only when the creates settle is it known
// which announcements were their own.
let ownCreates = 0
const announcedNotes = new Set<string>()

// Runs a create (or duplicate, or import) of this tab, whose `run` lists the new note before it resolves: its
// announcement then costs no list read. A note still not listed after the last one settles was created elsewhere, or
// left behind by a create that failed, and is read once for all of them.
export async function runOwnNoteCreate<T>(run: () => Promise<T>): Promise<T> {
	ownCreates++

	try {
		return await run()
	} finally {
		ownCreates--

		if (ownCreates === 0 && announcedNotes.size > 0) {
			const listed = new Set<string>(notesQueryGet()?.map(note => note.uuid))
			const unlisted = [...announcedNotes].some(uuid => !listed.has(uuid))

			announcedNotes.clear()

			if (unlisted) {
				notesQueryRefetch()
			}
		}
	}
}

// A note the socket announced, whose row only a list read brings. One already listed is no create of this tab's still
// running: its row is out of date, so it is read at once.
export function notesQueryNoteAnnounced(uuid: string): void {
	if (ownCreates > 0 && notesQueryFind(uuid) === undefined) {
		announcedNotes.add(uuid)

		return
	}

	notesQueryRefetch()
}

// Replaces (or inserts) a single note by uuid, preserving every other row's position — for a note this
// client has no newer view of (create, import, a new copy).
export function notesQueryUpsert(note: Note): void {
	notesQueryUpdate(prev => replaceOrAppend(prev, note, n => n.uuid === note.uuid))
}

// For an action's result: the SDK hands back the snapshot the caller passed in with the action's own change applied, so
// upserting it whole would revert whatever landed on the row while the request ran (another action, a socket event).
// `merge` applies only the action's fields onto the CURRENT row. A row not in the cache is appended as returned.
// Returns the row as it now is.
export function notesQueryMerge(returned: Note, merge: (current: Note) => Note): Note {
	const current = notesQueryFind(returned.uuid)
	const next = current === undefined ? returned : merge(current)

	notesQueryUpsert(next)

	return next
}

// The note is gone for this account (deleted, or left): so are its indexed text and its content, in memory and on
// disk. The row goes first, in one notify batch, so an open editor leaves before its content does.
export function notesQueryRemove(uuid: string): void {
	announcedNotes.delete(uuid)
	forgetNoteText([uuid])

	notifyManager.batch(() => {
		notesQueryUpdate(prev => prev.filter(n => n.uuid !== uuid))
		removeQueriesAndPersisted(queryClient, noteContentQueryKey(uuid))
	})
}

// Synchronous cache read for a caller that needs the current note list without subscribing via the
// hook — mirrors contactsQueryGet's own rationale (a menu/action call site resolving a note's live
// row, e.g. after a socket event, without mounting a new observer).
export function notesQueryGet(): Note[] | undefined {
	return queryClient.getQueryData<Note[]>(NOTES_QUERY_KEY)
}

export function notesQueryFind(uuid: string): Note | undefined {
	return notesQueryGet()?.find(n => n.uuid === uuid)
}

// The live row, re-resolved every render so an in-dialog change or a realtime socket patch landing while
// the dialog is open repaints immediately; the snapshot the menu held only until the list has it. The
// route's own list observer keeps the list current, so a dialog subscribing must not trigger a list read.
export function useLiveNote(initial: Note): Note {
	const notes = useNotes({ refetchOnMount: false }).data

	return notes?.find(n => n.uuid === initial.uuid) ?? initial
}
