import { CancelledError, focusManager, useQuery, type UseQueryResult } from "@tanstack/react-query"
import { chatLastFocus } from "@filen/shared"
import { sdkApi } from "@/lib/sdk/client"
import { currentSocketEpoch, socketLiveSince } from "@/lib/sdk/socketSession"
import { queryClient } from "@/queries/client"
import { queryNow } from "@/queries/queryNow"
import { dropUnlistedContent, onReadLanded } from "@/queries/listReads"
import { patchQuery, replaceOrAppend } from "@/queries/patch"
import type { Chat, ChatMessage } from "@filen/sdk-rs"
import type { chatMessagesQueryKey } from "@/features/chats/queries/chatMessages"
import { getFocusedChat } from "@/features/chats/lib/focusedChat"
import { useChatsInflightStore } from "@/features/chats/store/useChatsInflight"

// One global list query, mirroring mobile's useChatsQuery / this app's own notes/queries/notes.ts
// — exactly one conversation list per session, no per-filter key. listChats() has no pagination
// (chat counts are small) and is a full-list replace on every refetch.
export const CHATS_QUERY_KEY = ["chats", "list"] as const

// The latest list read that ran entirely under a live socket: its socket epoch and when it began. A
// socket patch can create the cache without one (chatsQueryUpdate's `prev ?? []`), and events missed
// while disconnected are only reconciled by the next read, so the cache counts as synced only while
// that socket session lasts.
let listRead: { epoch: number; at: number } | null = null

// Bumped by every patch that would cancel an in-flight list read (cancelInFlightIfCached).
let listFetchCancels = 0

// listFetchCancels as the latest list read no patch cancelled began under: equal to it once a read begun after the
// latest such patch (the patch's own re-read of a mounted list) has landed in the cache. Set when the read's list
// lands (below), not when listChats returns: until query-core writes it, the cache still holds what came before.
let cleanReadCancels: number | null = null

// The clean read whose list is about to land: when it began, and what cleanReadCancels takes once it does.
let pendingCleanRead: { cancels: number; at: number } | null = null

let landingWatched = false

// Subscribed on the first read rather than at import, so a module that only imports this one adds no listener.
function watchLanding(): void {
	if (landingWatched) {
		return
	}

	landingWatched = true

	onReadLanded(CHATS_QUERY_KEY, () => {
		const read = pendingCleanRead

		if (read === null) {
			return
		}

		cleanReadCancels = read.cancels
		pendingCleanRead = null
		dropGoneChatMessages(read.at)
	})
}

// Kept: the open thread, and a chat with queued sends. The list rows' unread badges observe their chat's messages with
// a disabled query, so observers alone do not count.
function dropGoneChatMessages(readBeganAt: number): void {
	dropUnlistedContent(
		["chats", "messages"],
		query => (query.queryKey as ReturnType<typeof chatMessagesQueryKey>)[2].chatUuid,
		chatsQueryGet() ?? [],
		readBeganAt,
		(uuid, query) =>
			query.isActive() || getFocusedChat() === uuid || useChatsInflightStore.getState().inflightMessages[uuid] !== undefined
	)
}

export function markChatsListUnsynced(): void {
	listRead = null
}

function listSynced(): boolean {
	return listRead !== null && socketLiveSince(listRead.epoch)
}

// Another device's read state (lastFocus) and mute arrive on no socket event, so returning to the tab
// re-reads the mounted list, at most once per this window: a return sooner defers the read to when the
// latest one turns this old, so such a change shows at most this long after a return. The read goes
// through chatsQueryFetch, so a socket patch that cancels it makes it read again rather than dropping it.
export const CHATS_LIST_REREAD_MS = 30_000

let deferredReread: ReturnType<typeof setTimeout> | undefined

function rereadMountedList(): void {
	if (queryClient.getQueryCache().find({ queryKey: CHATS_QUERY_KEY, exact: true })?.isActive() === true) {
		// A failed read is already logged by the query cache.
		chatsQueryFetch().catch(() => undefined)
	}
}

focusManager.subscribe(focused => {
	clearTimeout(deferredReread)

	if (!focused) {
		return
	}

	const read = listRead
	const wait = read !== null && listSynced() ? read.at + CHATS_LIST_REREAD_MS - Date.now() : 0

	if (wait <= 0) {
		rereadMountedList()

		return
	}

	deferredReread = setTimeout(() => {
		// A read since (or a drop, which the reconnect resync answers) already covers this return.
		if (listRead === read) {
			rereadMountedList()
		}
	}, wait)
})

// Plain, testable query function — same rationale as fetchNotes: the hook wrapper below is a
// one-line pass-through no node-environment test can render, so this is exported and unit-tested
// against a mocked sdkApi instead.
export async function fetchChats(): Promise<Chat[]> {
	watchLanding()

	const epoch = currentSocketEpoch()
	const at = Date.now()
	const cancels = listFetchCancels
	const chats = await sdkApi.listChats()

	// A patch that landed meanwhile cancelled this read: query-core drops what it returns, so the list never
	// reaches the cache and the read can't count as its latest.
	if (listFetchCancels === cancels) {
		listRead = epoch !== null && socketLiveSince(epoch) ? { epoch, at } : null
		pendingCleanRead = { cancels, at }
	}

	return chats
}

// `enabled` lets a caller subscribe to the chat-list cache WITHOUT firing its own listChats (react-
// query still feeds the observer from cache writes while disabled) — the global unread-count hook reads
// the list this way, deriving off whatever the bulk refetch has populated instead of paying a second
// list fetch of its own. Defaults to true so the sidebar's own bare call is unaffected.
//
// No refetch on mount once the list is synced: socket events patch it live, so a remount would only
// re-read what is already here. A return to the tab re-reads it on the schedule above, reconnect
// always (staleTime 0), and an errored query still retries on mount.
export function useChats(options?: { enabled?: boolean }): UseQueryResult<Chat[]> {
	return useQuery({
		queryKey: CHATS_QUERY_KEY,
		queryFn: fetchChats,
		enabled: options?.enabled ?? true,
		refetchOnMount: query => query.state.status === "error" || !listSynced(),
		refetchOnWindowFocus: false
	})
}

function fetchChatsQuery(): Promise<Chat[]> {
	return queryNow({ queryKey: CHATS_QUERY_KEY, queryFn: fetchChats, staleTime: 0 })
}

// An authoritative list read that goes through the cache, so it joins a fetch a mounted useChats()
// already has in flight instead of issuing its own listChats, and lands in the cache on resolve. A
// patch landing mid-read cancels it, and a cancelled read settles with the patched cache (or rejects)
// rather than the server list, so it reads once more. That second read starts after the patch, so its
// result cannot overwrite it; when a read begun after the patch (its own re-read of a mounted list) has
// already landed, as it can before the cancelled read settles, that list is the answer and nothing is read.
export async function chatsQueryFetch(): Promise<Chat[]> {
	const cancelsBefore = listFetchCancels

	try {
		const chats = await fetchChatsQuery()

		if (listFetchCancels === cancelsBefore) {
			return chats
		}
	} catch (e) {
		if (!(e instanceof CancelledError)) {
			throw e
		}
	}

	const landed = cleanReadCancels === listFetchCancels ? queryClient.getQueryData<Chat[]>(CHATS_QUERY_KEY) : undefined

	return landed ?? fetchChatsQuery()
}

// A cache miss (nobody has mounted the chats list yet) defaults to [] so the patch still lands for
// whenever it first mounts. A patch over cached data may cancel a list read (patchQuery), which must then
// not count as a synced read.
export function chatsQueryUpdate(updater: (prev: Chat[]) => Chat[]): void {
	if (queryClient.getQueryData(CHATS_QUERY_KEY) !== undefined) {
		listFetchCancels++
	}

	patchQuery<Chat[]>(CHATS_QUERY_KEY, prev => updater(prev ?? []))
}

// Replaces (or inserts) a single chat by uuid, preserving every other row's position — for a chat
// this client has no newer view of (create's append case, a new conversation from the socket).
export function chatsQueryUpsert(chat: Chat): void {
	chatsQueryUpdate(prev => replaceOrAppend(prev, chat, c => c.uuid === chat.uuid))
}

// For an action's result: the SDK hands back the snapshot the caller passed in with the action's own
// change applied, so upserting it whole would revert whatever a socket event patched onto the row while
// the request was in flight (lastMessage, lastFocus). `merge` applies only the action's fields onto the
// CURRENT cached row, or returns null to leave it alone. A row not in the cache is appended as returned.
export function chatsQueryMerge(chat: Chat, merge: (current: Chat) => Chat | null): void {
	const current = chatsQueryGet()?.find(c => c.uuid === chat.uuid)

	if (current === undefined) {
		chatsQueryUpsert(chat)

		return
	}

	const next = merge(current)

	if (next === null) {
		return
	}

	chatsQueryUpdate(prev => replaceOrAppend(prev, next, c => c.uuid === chat.uuid))
}

// Follows a change to a message onto the row that previews it; `patch` returns undefined when the row has no last
// message any more. Writes nothing when no row does: every write cancels a list read in flight.
export function chatsQueryPatchLastMessage(messageUuid: string, patch: (lastMessage: ChatMessage) => ChatMessage | undefined): void {
	const row = chatsQueryGet()?.find(c => c.lastMessage?.uuid === messageUuid)

	if (row?.lastMessage === undefined) {
		return
	}

	const lastMessage = patch(row.lastMessage)

	chatsQueryUpdate(prev =>
		prev.map(c => {
			if (c.uuid !== row.uuid) {
				return c
			}

			const next = { ...c }

			if (lastMessage !== undefined) {
				next.lastMessage = lastMessage
			} else {
				Reflect.deleteProperty(next, "lastMessage")
			}

			return next
		})
	)
}

// The read position a server write returned. Only lastFocus is taken, onto the current row: a message that arrived
// during the request stays the row's lastMessage. Never backwards: the SDK's value is the client time before the
// request, and a message arriving in the open chat meanwhile may have moved the row past it. A chat removed meanwhile
// stays removed.
export function chatsQueryAdvanceFocus(refreshed: Chat): void {
	const current = chatsQueryGet()?.find(c => c.uuid === refreshed.uuid)

	if (current === undefined || chatLastFocus(refreshed) <= chatLastFocus(current)) {
		return
	}

	chatsQueryUpdate(prev => prev.map(c => (c.uuid === refreshed.uuid ? { ...c, lastFocus: refreshed.lastFocus } : c)))
}

export function chatsQueryRemove(uuid: string): void {
	chatsQueryUpdate(prev => prev.filter(c => c.uuid !== uuid))
}

// The list for a caller outside the sidebar (the assistant): the cache while it is synced, else the
// same authoritative read the sidebar's mount would make.
export async function chatsQueryRead(): Promise<Chat[]> {
	const cached = chatsQueryGet()

	return cached !== undefined && listSynced() ? cached : chatsQueryFetch()
}

// Synchronous cache read for a caller that needs the current chat list without subscribing via
// the hook — mirrors notesQueryGet's own rationale (a menu/action call site resolving a chat's
// live row, e.g. after a socket event, without mounting a new observer). Also the fallback
// resolver chatMessages.ts uses to turn a bare uuid back into the Chat object listMessagesBefore
// needs.
export function chatsQueryGet(): Chat[] | undefined {
	return queryClient.getQueryData<Chat[]>(CHATS_QUERY_KEY)
}
