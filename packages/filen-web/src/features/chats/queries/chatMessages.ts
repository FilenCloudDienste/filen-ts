import { useQuery, type UseQueryResult } from "@tanstack/react-query"
import { sdkApi } from "@/lib/sdk/client"
import { currentSocketEpoch, socketLiveSince } from "@/lib/sdk/socketSession"
import { queryClient } from "@/queries/client"
import { queryNow } from "@/queries/queryNow"
import { cachedQuery, patchQuery, replaceOrAppend } from "@/queries/patch"
import type { Chat, ChatMessage } from "@filen/sdk-rs"
import { chatsQueryGet } from "@/features/chats/queries/chats"
import { compareMessagesForDisplay } from "@/features/chats/lib/sort"

// Per-chat message list, keyed on uuid so switching between two threads never shows a stale read
// while the new one is still in flight — same rationale as notes' noteContentQueryKey. The cache
// holds a FLAT ChatMessage[] (ascending sentTimestamp — oldest first, newest last, matching this
// app's non-inverted dense-row layout), NOT a useInfiniteQuery page list: `loadOlderChatMessages` below
// mutates this one cache slice in place (prepend + dedupe) rather than tracking pages, so there is
// exactly one query per chat regardless of how many older pages have been pulled in.
export function chatMessagesQueryKey(chatUuid: string) {
	return ["chats", "messages", { chatUuid }] as const
}

// The pagination CURSOR (`before: bigint`, a sentTimestamp) deliberately
// never enters the query key above: queries/client.ts's own convention forbids bigint in a query
// key (the default hasher is JSON.stringify-based and throws on it), and — independent of that —
// this design has no per-cursor cache entry to key by in the first place. `loadOlderChatMessages`
// takes `before` as a plain function argument and folds its result into the chat's single cache
// slice; the cursor for the NEXT older page is then the caller's own concern (the oldest message
// currently in the composed list), never something this module persists or re-derives.

// How far past the device clock the newest page is asked for: a clock running behind would leave out the messages
// the server stamped later. The SDK's own margin, and mobile's.
const INITIAL_CURSOR_OFFSET_MS = 86_400_000

function sortAscending(messages: readonly ChatMessage[]): ChatMessage[] {
	return [...messages].sort(compareMessagesForDisplay)
}

function resolveChat(chatUuid: string): Chat | undefined {
	return chatsQueryGet()?.find(c => c.uuid === chatUuid)
}

// Chats whose newest page was last read entirely under a live socket, with that socket's epoch — the
// same trust rule as the chat list's own marker (chats.ts): a socket patch can create a thread's cache
// without that page (chatMessagesQueryUpdate's `prev ?? []`), so a mount skips its fetch only for these.
const syncedChatEpochs = new Map<string, number>()

// Per chat, bumped by every patch that would cancel an in-flight read of its thread (beforePatch).
const threadFetchCancels = new Map<string, number>()

export function markChatMessagesUnsynced(): void {
	syncedChatEpochs.clear()
}

export function chatMessagesSynced(chatUuid: string): boolean {
	const epoch = syncedChatEpochs.get(chatUuid)

	return epoch !== undefined && socketLiveSince(epoch)
}

function threadCancels(chatUuid: string): number {
	return threadFetchCancels.get(chatUuid) ?? 0
}

// A newest page read under `epoch` just landed in the thread's cache.
function markNewestPageLanded(chatUuid: string, epoch: number | null): void {
	if (epoch !== null && socketLiveSince(epoch)) {
		syncedChatEpochs.set(chatUuid, epoch)
	} else {
		syncedChatEpochs.delete(chatUuid)
	}
}

// Fetches a chat's initial (newest) message page from a Chat object directly — no cache resolution and
// no sync marker: each caller marks the thread once the page is in its cache. Sorted ascending, same as
// the query below.
export async function fetchMessagesForChat(chat: Chat): Promise<ChatMessage[]> {
	const messages = await sdkApi.listMessagesBefore(chat, BigInt(Date.now() + INITIAL_CURSOR_OFFSET_MS))

	return sortAscending(messages)
}

// The bulk resync's per-chat read. Merge, never replace: this pulls only the newest page, and the open
// thread may have older pages scrolled in (mergeNewestPage). The merge always lands, cancelling any mount
// read it overlaps: that read's older snapshot would otherwise revert what this one reconciled. patchQuery
// issues it again, and whichever lands last marks the thread.
export async function refreshNewestChatMessages(chat: Chat): Promise<void> {
	const epoch = currentSocketEpoch()
	const page = await fetchMessagesForChat(chat)

	chatMessagesQueryUpdate(chat.uuid, prev => mergeNewestPage(prev, page))
	markNewestPageLanded(chat.uuid, epoch)
}

// Folds a freshly-fetched NEWEST page into what the chat already has cached. A refetch (window focus,
// remount, socket reconnect) only ever returns that newest page, so replacing the slice would throw away
// every older page `loadOlderChatMessages` merged in — the history the user scrolled up to reads as gone
// and the virtualizer collapses under their scroll position. The page is authoritative over ITS OWN
// window only: cached messages newer than its newest survive (a socket delivery that raced the fetch),
// and so do those older than its oldest (the paged-in scrollback) when the page reaches them, while
// everything inside the window comes from the page, so a server-side delete or edit still reconciles. The
// page reaches the cache only if the cache already holds the page's OLDEST message: sharing any message is
// not enough, since one delivered live after a reconnect sits at the top of both while more than a page
// is missing below it. Otherwise keeping the older cache would leave a gap that load-older, paging from
// the oldest message, never fills; it is dropped and scrolling up reloads it contiguously. An EMPTY page
// means the thread genuinely has no messages — nothing outside the window to keep.
export function mergeNewestPage(cached: readonly ChatMessage[], page: readonly ChatMessage[]): ChatMessage[] {
	const sortedPage = sortAscending(page)
	const oldest = sortedPage.at(0)
	const newest = sortedPage.at(-1)

	if (oldest === undefined || newest === undefined) {
		return sortedPage
	}

	const reachesCache = cached.some(m => m.uuid === oldest.uuid)
	const outsideWindow = cached.filter(
		m => m.sentTimestamp > newest.sentTimestamp || (reachesCache && m.sentTimestamp < oldest.sentTimestamp)
	)

	return sortAscending([...outsideWindow, ...sortedPage])
}

// Exported bare, same rationale as fetchNoteContent: node-environment tests exercise this against
// a mocked sdkApi without a React render. Resolves the Chat from the chats list cache — a
// socket-delivered chat is seeded into that same cache by socketHandlers.ts's own conversationsNew
// handler before this ever needs to resolve it.
export async function fetchChatMessages(chatUuid: string): Promise<ChatMessage[]> {
	const chat = resolveChat(chatUuid)

	if (!chat) {
		// True miss: return whatever's already cached rather than [] so a remount/focus/reconnect
		// re-run does not clobber a previously loaded (or optimistic/socket-
		// delivered) message list just because the chats list hasn't resolved this uuid yet.
		return chatMessagesQueryGet(chatUuid) ?? []
	}

	const epoch = currentSocketEpoch()
	const cancels = threadCancels(chatUuid)
	const page = await fetchMessagesForChat(chat)

	// A patch that landed meanwhile cancelled this read: query-core drops what it returns, so the page never
	// reaches the cache and can't mark the thread synced. Unmarked, the next mount or focus reads it again.
	if (threadCancels(chatUuid) === cancels) {
		markNewestPageLanded(chatUuid, epoch)
	}

	// Read the cache AFTER the fetch so anything socket-delivered mid-flight is part of the merge.
	return mergeNewestPage(chatMessagesQueryGet(chatUuid) ?? [], page)
}

// `enabled` lets a caller subscribe to a chat's message cache WITHOUT triggering its own fetch (react-
// query keeps updating the observer from cache writes even while disabled) — the per-chat unread-count
// hook reads the cache the bulk refetch populates, rather than each rendered row firing its own
// listMessagesBefore. Defaults to true so the open-thread route's own bare call is unaffected; a
// disabled query still respects the empty-uuid guard. Mount and focus refetches are skipped once the
// thread is synced: every change to a message arrives as a socket event that patches it live (the
// read state that has none lives on the chat list, which re-reads on focus itself).
export function useChatMessages(chatUuid: string, options?: { enabled?: boolean }): UseQueryResult<ChatMessage[]> {
	const refetchUnlessSynced = (query: { state: { status: string } }): boolean =>
		query.state.status === "error" || !chatMessagesSynced(chatUuid)

	return useQuery({
		queryKey: chatMessagesQueryKey(chatUuid),
		queryFn: () => fetchChatMessages(chatUuid),
		enabled: (options?.enabled ?? true) && chatUuid.length > 0,
		refetchOnMount: refetchUnlessSynced,
		refetchOnWindowFocus: refetchUnlessSynced
	})
}

// A thread's messages for a caller outside the thread (the assistant), under the thread's own key and
// freshness rule: the cache while the thread is synced, else the same read a mount would make.
export function chatMessagesQueryRead(chatUuid: string): Promise<ChatMessage[]> {
	return queryNow({
		queryKey: chatMessagesQueryKey(chatUuid),
		queryFn: () => fetchChatMessages(chatUuid),
		staleTime: query => (query.state.status !== "error" && chatMessagesSynced(chatUuid) ? Infinity : 0)
	})
}

// Same rule as chatsQueryUpdate, scoped per chat uuid: a patch over cached data may cancel a thread read
// (patchQuery), which must then not count as synced. A patch that creates the cache, after the gc or a
// leave removed it, holds none of the page the thread's marker vouches for, so the thread reads again
// when opened.
function beforePatch(chatUuid: string): void {
	if (queryClient.getQueryData(chatMessagesQueryKey(chatUuid)) === undefined) {
		syncedChatEpochs.delete(chatUuid)

		return
	}

	threadFetchCancels.set(chatUuid, threadCancels(chatUuid) + 1)
}

export function chatMessagesQueryUpdate(chatUuid: string, updater: (prev: ChatMessage[]) => ChatMessage[]): void {
	beforePatch(chatUuid)
	patchQuery<ChatMessage[]>(chatMessagesQueryKey(chatUuid), prev => updater(prev ?? []))
}

// For a write that only adds a message newer than any in-flight read's page (a socket delivery, a send's
// commit): that read merges it on landing (fetchChatMessages reads the cache after its fetch and keeps
// what is newer than the page), so it is written without the cancel patchQuery would make, which would
// only issue the same read again. An idle query takes the regular patch, and so does one with no messages
// yet: a page answered before the message existed is empty, and an empty page replaces the whole slice.
export function chatMessagesQueryAppend(chatUuid: string, updater: (prev: ChatMessage[]) => ChatMessage[]): void {
	const queryKey = chatMessagesQueryKey(chatUuid)
	const query = cachedQuery<ChatMessage[]>(queryKey)

	if (query === undefined || query.state.fetchStatus === "idle" || (query.state.data?.length ?? 0) === 0) {
		chatMessagesQueryUpdate(chatUuid, updater)

		return
	}

	queryClient.setQueryData<ChatMessage[]>(queryKey, prev => updater(prev ?? []))
}

// Replaces (or inserts, keeping ascending order) a single message by uuid — the shape a confirmed
// edit/delete-undo/socket-reconciled message needs (messageActions.ts is the current caller).
export function chatMessagesQueryUpsert(chatUuid: string, message: ChatMessage): void {
	chatMessagesQueryUpdate(chatUuid, prev => {
		const next = replaceOrAppend(prev, message, m => m.uuid === message.uuid)

		// Only an append can break the order; next is already a fresh copy, so it sorts in place.
		return next.length > prev.length ? next.sort(compareMessagesForDisplay) : next
	})
}

export function chatMessagesQueryRemove(chatUuid: string, messageUuid: string): void {
	chatMessagesQueryUpdate(chatUuid, prev => prev.filter(m => m.uuid !== messageUuid))
}

export function chatMessagesQueryGet(chatUuid: string): ChatMessage[] | undefined {
	return queryClient.getQueryData<ChatMessage[]>(chatMessagesQueryKey(chatUuid))
}

// Fetches one older page via listMessagesBefore(chat, before) and PREPENDS it into the chat's
// single cache slice, deduped by uuid against whatever's already cached (a concurrent socket
// delivery or an optimistic send could already occupy the overlap window).
// Returns the raw page (not the merged cache) so a caller can inspect `page.length` to decide
// whether more history remains, mirroring mobile's own `hasMoreRef` signal.
export async function loadOlderChatMessages(chat: Chat, before: bigint): Promise<ChatMessage[]> {
	const page = await sdkApi.listMessagesBefore(chat, before)

	chatMessagesQueryUpdate(chat.uuid, prev => {
		const existingUuids = new Set(prev.map(m => m.uuid))
		const newMessages = page.filter(m => !existingUuids.has(m.uuid))

		return sortAscending([...newMessages, ...prev])
	})

	return page
}
