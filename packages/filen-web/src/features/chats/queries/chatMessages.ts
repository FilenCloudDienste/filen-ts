import { useQuery, type UseQueryResult } from "@tanstack/react-query"
import { chatLastFocus } from "@filen/shared"
import { sdkApi } from "@/lib/sdk/client"
import { currentSocketEpoch, socketLiveSince } from "@/lib/sdk/socketSession"
import { queryClient } from "@/queries/client"
import { queryNow } from "@/queries/queryNow"
import { cachedQuery, patchQuery, replaceOrAppend, setQueryDataKeepInvalidated } from "@/queries/patch"
import { persister } from "@/queries/persist"
import type { Chat, ChatMessage } from "@filen/sdk-rs"
import { chatsQueryGet } from "@/features/chats/queries/chats"
import { compareMessagesForDisplay } from "@/features/chats/lib/sort"
import { isOptimisticCopy } from "@/features/chats/lib/sync.logic"
import { isOpenThreadScrolledUp } from "@/features/chats/lib/focusedChat"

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

export type ChatMessagePatch = ((message: ChatMessage) => ChatMessage) | "delete"

function withPatch(messages: ChatMessage[], messageUuid: string, patch: ChatMessagePatch): ChatMessage[] {
	return patch === "delete" ? messages.filter(m => m.uuid !== messageUuid) : messages.map(m => (m.uuid === messageUuid ? patch(m) : m))
}

// The message changes made since each page read under way began.
const pageReads = new Set<{ messageUuid: string; patch: ChatMessagePatch }[]>()

// Whichever chat a page belongs to: a delete event does not name its chat, and a uuid is on one page at most.
function recordOnPageReads(messageUuid: string, patch: ChatMessagePatch): void {
	for (const changes of pageReads) {
		changes.push({ messageUuid, patch })
	}
}

// One page as the server sent it, and with the changes made to its messages while it was being read: the page can
// predate them, and the cache holds no row yet for them to have landed on.
async function readMessagePage(chat: Chat, before: bigint): Promise<{ served: ChatMessage[]; page: ChatMessage[] }> {
	const changes: { messageUuid: string; patch: ChatMessagePatch }[] = []

	pageReads.add(changes)

	try {
		const served = await sdkApi.listMessagesBefore(chat, before)

		return { served, page: changes.reduce((page, { messageUuid, patch }) => withPatch(page, messageUuid, patch), served) }
	} finally {
		pageReads.delete(changes)
	}
}

// Fetches a chat's initial (newest) message page from a Chat object directly — no cache resolution and
// no sync marker: each caller marks the thread once the page is in its cache. Sorted ascending, same as
// the query below.
export async function fetchMessagesForChat(chat: Chat): Promise<ChatMessage[]> {
	const { page } = await readMessagePage(chat, BigInt(Date.now() + INITIAL_CURSOR_OFFSET_MS))

	return sortAscending(page)
}

// Messages a thread's slice keeps past what an open thread is paging through: the slice is persisted whole and
// restored at every boot, so it must not grow with every message ever exchanged. Scrolling past them reads the rest
// again.
export const CHAT_MESSAGES_CAP = 300

// Without the messages before index `start`, except those newer than lastFocus: the unread count reads them here. A
// muted chat counts none, and its lastFocus can stay behind for good, so there they go too.
function dropRead(messages: ChatMessage[], chat: Chat, start: number): ChatMessage[] {
	if (start <= 0) {
		return messages
	}

	if (chat.muted) {
		return messages.slice(start)
	}

	const lastFocus = chatLastFocus(chat)
	const firstUnread = messages.findIndex(m => m.sentTimestamp > lastFocus)

	if (firstUnread === 0) {
		return messages
	}

	return messages.slice(firstUnread === -1 ? start : Math.min(start, firstUnread))
}

// The newest CHAT_MESSAGES_CAP messages, and every one the unread count needs.
function capThread(messages: ChatMessage[], chat: Chat): ChatMessage[] {
	return dropRead(messages, chat, messages.length - CHAT_MESSAGES_CAP)
}

// Chats a newest page landed for in this page load with no older restored message left beside it. An older part
// restored from disk is not current: only the newest page is ever compared with the server, and no event is replayed
// for a message edited or deleted while the app was closed.
const verifiedThreads = new Set<string>()

// Open threads that asked for older history since they were opened.
const pagedThreads = new Set<string>()

// Whether a thread has this chat open: the rows' unread badges observe it with a disabled query, which does not count.
function threadMounted(chatUuid: string): boolean {
	return cachedQuery(chatMessagesQueryKey(chatUuid))?.isActive() === true
}

// Whether the reader is in the open thread's older history, whose rows must not go from under them.
function readerInHistory(chatUuid: string): boolean {
	return threadMounted(chatUuid) && (pagedThreads.has(chatUuid) || isOpenThreadScrolledUp())
}

// The slice a newest page (sorted) leaves: the merge, without a restored older part (verifiedThreads; its unread
// messages stay until read, and the thread unverified with them) and within the cap. Untrimmed while the reader is in
// what would go: leaving the thread trims it then (releaseThread). `lands` is false for a read whose result query-core
// drops.
function mergeIntoThread(chat: Chat, page: readonly ChatMessage[], heldBefore: readonly ChatMessage[], lands: boolean): ChatMessage[] {
	const merged = mergeNewestPage(chatMessagesQueryGet(chat.uuid) ?? [], page, heldBefore)
	const oldest = page[0]
	const olderCount = oldest === undefined ? 0 : merged.findIndex(m => m.uuid === oldest.uuid)
	const verified = olderCount === 0 || verifiedThreads.has(chat.uuid)
	const trimmed = verified ? capThread(merged, chat) : dropRead(merged, chat, olderCount)
	const kept = trimmed.length < merged.length && readerInHistory(chat.uuid) ? merged : trimmed

	if (lands && (verified || kept.length === merged.length - olderCount)) {
		verifiedThreads.add(chat.uuid)
	}

	return kept
}

// The open thread was left: what it scrolled in is trimmed back to the cap, in memory and on disk (only a query's own
// read persists by itself). Keeps the read time and any pending invalidation, so the trim doesn't pass for a fresh
// read, and leaves a read in flight alone. A restored older part still kept is left to the read the next mount then
// makes.
function releaseThread(chatUuid: string): void {
	pagedThreads.delete(chatUuid)

	if (!verifiedThreads.has(chatUuid)) {
		syncedChatEpochs.delete(chatUuid)
	}

	const query = cachedQuery(chatMessagesQueryKey(chatUuid))
	const messages = chatMessagesQueryGet(chatUuid)
	const chat = resolveChat(chatUuid)

	if (query === undefined || messages === undefined || chat === undefined) {
		return
	}

	const trimmed = capThread(messages, chat)

	if (trimmed === messages) {
		return
	}

	setQueryDataKeepInvalidated(query, trimmed, { updatedAt: query.state.dataUpdatedAt })

	void persister.persistQuery(query)
}

let releaseWatched = false

// Releases a thread once its last enabled observer goes. In a microtask: an effect re-run (StrictMode) or a route
// swap can subscribe again within the same commit.
function watchThreadRelease(): void {
	if (releaseWatched) {
		return
	}

	releaseWatched = true

	queryClient.getQueryCache().subscribe(event => {
		if (event.type !== "observerRemoved" || event.observer.options.enabled === false) {
			return
		}

		const queryKey = event.query.queryKey as readonly unknown[]

		if (queryKey[0] !== "chats" || queryKey[1] !== "messages") {
			return
		}

		const { chatUuid } = queryKey[2] as ReturnType<typeof chatMessagesQueryKey>[2]

		queueMicrotask(() => {
			if (!threadMounted(chatUuid)) {
				releaseThread(chatUuid)
			}
		})
	})
}

// The bulk resync's per-chat read. Merge, never replace: this pulls only the newest page, and the open
// thread may have older pages scrolled in (mergeNewestPage). The merge always lands, cancelling any mount
// read it overlaps: that read's older snapshot would otherwise revert what this one reconciled. patchQuery
// issues it again, and whichever lands last marks the thread. Not a query's own read, so a slice over the
// cap that it cut is persisted here, or the row on disk would be restored whole at every boot.
export async function refreshNewestChatMessages(chat: Chat): Promise<void> {
	const epoch = currentSocketEpoch()
	const heldBefore = chatMessagesQueryGet(chat.uuid) ?? []
	const page = await fetchMessagesForChat(chat)
	const heldCount = chatMessagesQueryGet(chat.uuid)?.length ?? 0
	const next = mergeIntoThread(chat, page, heldBefore, true)

	chatMessagesQueryUpdate(chat.uuid, () => next)
	markNewestPageLanded(chat.uuid, epoch)

	const query = cachedQuery(chatMessagesQueryKey(chat.uuid))

	if (query !== undefined && heldCount > CHAT_MESSAGES_CAP && next.length < heldCount) {
		void persister.persistQuery(query)
	}
}

// Folds a freshly-fetched NEWEST page into what the chat already has cached. A refetch (window focus,
// remount, socket reconnect) only ever returns that newest page, so replacing the slice would throw away
// every older page `loadOlderChatMessages` merged in — the history the user scrolled up to reads as gone
// and the virtualizer collapses under their scroll position. The page is authoritative over ITS OWN
// window only: cached messages newer than its newest survive when they were not cached before the read
// (`heldBefore`; a socket delivery or a send that raced it): one that was cached is gone from the server, or
// an unsent copy, which the thread takes from the outbox. Those older than its oldest (the paged-in
// scrollback) survive when the page reaches them, while everything inside the window comes from the page, so
// a server-side delete or edit still reconciles. The page reaches the cache only if the cache already holds
// the page's OLDEST message: sharing any message is not enough, since one delivered live after a reconnect
// sits at the top of both while more than a page is missing below it. Otherwise keeping the older cache
// would leave a gap that load-older, paging from the oldest message, never fills; it is dropped and
// scrolling up reloads it contiguously. An EMPTY page means the thread genuinely has no messages — nothing
// outside the window to keep, but for what raced it.
export function mergeNewestPage(
	cached: readonly ChatMessage[],
	page: readonly ChatMessage[],
	heldBefore?: readonly ChatMessage[]
): ChatMessage[] {
	const sortedPage = sortAscending(page)
	const oldest = sortedPage.at(0)
	const newest = sortedPage.at(-1)
	const wasHeld = (message: ChatMessage): boolean => heldBefore?.some(m => m.uuid === message.uuid) === true

	if (oldest === undefined || newest === undefined) {
		return heldBefore === undefined ? sortedPage : cached.filter(m => !wasHeld(m))
	}

	const reachesCache = cached.some(m => m.uuid === oldest.uuid)
	const outsideWindow = cached.filter(m =>
		m.sentTimestamp > newest.sentTimestamp ? !wasHeld(m) : reachesCache && m.sentTimestamp < oldest.sentTimestamp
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
	const heldBefore = chatMessagesQueryGet(chatUuid) ?? []
	const page = await fetchMessagesForChat(chat)
	const lands = threadCancels(chatUuid) === cancels

	// A patch that landed meanwhile cancelled this read: query-core drops what it returns, so the page never
	// reaches the cache and can't mark the thread synced. Unmarked, the next mount or focus reads it again.
	if (lands) {
		markNewestPageLanded(chatUuid, epoch)
	}

	// Read the cache AFTER the fetch so anything socket-delivered mid-flight is part of the merge.
	return mergeIntoThread(chat, page, heldBefore, lands)
}

// `enabled` lets a caller subscribe to a chat's message cache WITHOUT triggering its own fetch (react-
// query keeps updating the observer from cache writes even while disabled) — the per-chat unread-count
// hook reads the cache the bulk refetch populates, rather than each rendered row firing its own
// listMessagesBefore. Defaults to true so the open-thread route's own bare call is unaffected; a
// disabled query still respects the empty-uuid guard. Mount and focus refetches are skipped once the
// thread is synced: every change to a message arrives as a socket event that patches it live (the
// read state that has none lives on the chat list, which re-reads on focus itself). An enabled use is the open
// thread: once it goes, what the thread scrolled in is let go (watchThreadRelease).
export function useChatMessages(chatUuid: string, options?: { enabled?: boolean }): UseQueryResult<ChatMessage[]> {
	const refetchUnlessSynced = (query: { state: { status: string } }): boolean =>
		query.state.status === "error" || !chatMessagesSynced(chatUuid)

	watchThreadRelease()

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
// yet: a cache this creates has no page behind it, so the thread's marker must go (beforePatch), and one
// that was read empty is read again rather than told apart.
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
// edit/delete-undo/socket-reconciled message needs (messageActions.ts is the current caller). One older than
// every cached message is not inserted: the thread was trimmed past it, and load-older would never fill the
// gap below it.
export function chatMessagesQueryUpsert(chatUuid: string, message: ChatMessage): void {
	recordOnPageReads(message.uuid, () => message)

	const oldest = chatMessagesQueryGet(chatUuid)?.[0]

	if (oldest !== undefined && message.sentTimestamp < oldest.sentTimestamp) {
		return
	}

	chatMessagesQueryUpdate(chatUuid, prev => {
		const next = replaceOrAppend(prev, message, m => m.uuid === message.uuid)

		// Only an append can break the order; next is already a fresh copy, so it sorts in place.
		return next.length > prev.length ? next.sort(compareMessagesForDisplay) : next
	})
}

// Changes or deletes one message, in the thread that holds it and on every page being read. `chatUuid` is undefined
// when no cached thread is known to hold it. A thread without the message is not written: that would cancel its read
// in flight, or create a cache without the thread's page.
export function chatMessagesQueryPatch(chatUuid: string | undefined, messageUuid: string, patch: ChatMessagePatch): void {
	recordOnPageReads(messageUuid, patch)

	if (chatUuid !== undefined && chatMessagesQueryGet(chatUuid)?.some(m => m.uuid === messageUuid) === true) {
		chatMessagesQueryUpdate(chatUuid, prev => withPatch(prev, messageUuid, patch))
	}
}

export function chatMessagesQueryRemove(chatUuid: string, messageUuid: string): void {
	chatMessagesQueryPatch(chatUuid, messageUuid, "delete")
}

export function chatMessagesQueryGet(chatUuid: string): ChatMessage[] | undefined {
	return queryClient.getQueryData<ChatMessage[]>(chatMessagesQueryKey(chatUuid))
}

// Where to read from instead of `end` once the slice no longer reaches back to it, as after a trim or a newest page
// that replaced the older part; undefined while it still does, or holds nothing the server sent.
function movedEnd(messages: readonly ChatMessage[], end: bigint): bigint | undefined {
	let oldest: bigint | undefined

	for (const message of messages) {
		if (isOptimisticCopy(message)) {
			continue
		}

		if (message.sentTimestamp <= end) {
			return undefined
		}

		if (oldest === undefined || message.sentTimestamp < oldest) {
			oldest = message.sentTimestamp
		}
	}

	return oldest
}

// Fetches one older page via listMessagesBefore(chat, before) and PREPENDS it into the chat's
// single cache slice, deduped by uuid against whatever's already cached (a concurrent socket
// delivery or an optimistic send could already occupy the overlap window). When the slice no longer
// reaches back to `before` by the time the page lands, the page would leave a gap load-older never
// fills, so it is read again from the slice's new end.
// Returns the page that was merged (not the merged cache) so a caller can inspect `page.length` to decide
// whether more history remains, mirroring mobile's own `hasMoreRef` signal: empty means the end of history,
// so a page emptied by deletes made meanwhile is read past. Also empty once the thread that asked was left
// or its chat is gone, with nothing merged.
export async function loadOlderChatMessages(chat: Chat, before: bigint): Promise<ChatMessage[]> {
	const chatUuid = chat.uuid
	const wasMounted = threadMounted(chatUuid)
	let end = before
	let cursor = before

	for (;;) {
		if (wasMounted) {
			pagedThreads.add(chatUuid)
		}

		const { served, page } = await readMessagePage(chat, cursor)
		const query = cachedQuery<ChatMessage[]>(chatMessagesQueryKey(chatUuid))

		if (query === undefined || (wasMounted && !threadMounted(chatUuid))) {
			return []
		}

		const moved = movedEnd(query.state.data ?? [], end)

		if (moved !== undefined) {
			end = moved
			cursor = moved

			continue
		}

		const oldestServed = sortAscending(served)[0]

		if (page.length > 0 || oldestServed === undefined) {
			// Nothing to write for an empty page: a write would cancel a newest read in flight.
			if (page.length > 0) {
				chatMessagesQueryUpdate(chatUuid, prev => {
					const existingUuids = new Set(prev.map(m => m.uuid))
					const newMessages = page.filter(m => !existingUuids.has(m.uuid))

					return sortAscending([...newMessages, ...prev])
				})
			}

			return page
		}

		cursor = oldestServed.sentTimestamp
	}
}
