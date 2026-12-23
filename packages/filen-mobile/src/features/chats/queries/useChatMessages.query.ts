import { useQuery, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query"
import queryClient, { queryUpdater, getCachedQuery, type QueryUpdater } from "@/queries/client"
import auth from "@/lib/auth"
import { type Chat } from "@/types"
import useChatsStore, {
	applyChatMessagePatch,
	type ChatMessagePatch,
	type ChatMessageWithInflightId
} from "@/features/chats/store/useChats.store"
import { isOptimisticCopy, oldestServerMessage, wrapQueryMessage } from "@/features/chats/chatsWrap"
import { chatsQueryGet } from "@/features/chats/queries/useChats.query"
import { socketCoveredRefetchOnMount } from "@/queries/socketSession"
import { createReadPatches } from "@/queries/readPatches"
import { toSignalOpts } from "@/lib/signals"

export const BASE_QUERY_KEY = "useChatMessagesQuery"

// How far past the device clock the newest page is asked for: a clock running behind would leave out the messages the
// server stamped later. The SDK's own margin.
const NEWEST_PAGE_CURSOR_OFFSET_MS = 86_400_000

export type UseChatMessagesQueryParams = {
	uuid: string
	// Optional by-value chat, preferred over the chats-list lookup so a caller that already holds a
	// fresh chat (refetchChatsAndMessages' per-chat fan-out) resolves even before the list query has
	// committed it. NEVER part of the query key — see the key helper — so one uuid shares a single
	// cache entry regardless of resolution source.
	chat?: Chat
}

export async function fetchData(
	params: UseChatMessagesQueryParams & {
		signal?: AbortSignal
	}
): Promise<ChatMessageWithInflightId[]> {
	const { authedSdkClient } = await auth.getSdkClients()

	// Prefer the by-value chat; otherwise resolve from the chats-list query, which is the sole
	// substrate for chat identity (every mutation/socket writer commits to it synchronously).
	const chat = params.chat ?? chatsQueryGet()?.find(c => c.uuid === params.uuid)

	if (!chat) {
		// True miss: return the already-cached messages rather than [] so a remount/focus/reconnect
		// re-run does NOT clobber socket-delivered or optimistic messages with an empty success result.
		return chatMessagesQueryGet(params) ?? []
	}

	const messages = await authedSdkClient.listMessagesBefore(
		chat,
		BigInt(Date.now() + NEWEST_PAGE_CURSOR_OFFSET_MS),
		toSignalOpts(params?.signal)
	)

	return withLoadedHistory(params.uuid, messages.map(wrapQueryMessage))
}

// Keeps the newest page joined to the older pages a mounted list has loaded. Those begin right below the oldest message
// the cache held, so the cached messages the page pushed out of its window stay in front of it. Older pages the page
// no longer reaches (more than a page arrived meanwhile) are dropped: the list loads on from the page's end. With no
// older pages the page replaces the cache, so messages deleted meanwhile drop out and the stored row stays one page.
function withLoadedHistory(chatUuid: string, page: ChatMessageWithInflightId[]): ChatMessageWithInflightId[] {
	const { olderMessages, clearOlderMessages } = useChatsStore.getState()
	const loaded = Object.entries(olderMessages).filter(([, entry]) => entry.chatUuid === chatUuid && entry.messages.length > 0)

	if (loaded.length === 0) {
		return page
	}

	const oldest = oldestServerMessage(page)
	const reachedBy = (messages: ChatMessageWithInflightId[]): boolean => messages.some(m => m.inner.uuid === oldest?.inner.uuid)
	// Read after the page arrived: patches made meanwhile are in it.
	const cached = chatMessagesQueryGet({ uuid: chatUuid }) ?? []

	if (oldest && reachedBy(cached)) {
		return [...cached.filter(m => m.sentTimestamp < oldest.sentTimestamp && !isOptimisticCopy(m)), ...page]
	}

	for (const [instanceId, entry] of loaded) {
		// Deletions can make the page reach into the older pages themselves.
		if (!reachedBy(entry.messages)) {
			clearOlderMessages(instanceId)
		}
	}

	return page
}

const messagesReadPatches = createReadPatches<Awaited<ReturnType<typeof fetchData>>>()

// The read behind every messages query: what lands on the chat meanwhile (a socket event, a send, an edit, a delete)
// stays on top of the server's page (see createReadPatches).
async function readMessages(params: Parameters<typeof fetchData>[0]): Promise<Awaited<ReturnType<typeof fetchData>>> {
	return (await messagesReadPatches.read(chatMessagesQueryFullKey(params), () => fetchData(params))).patched
}

// A page of older history on its way to a mounted list: a message patched or deleted meanwhile is patched on it too.
// Under a key of its own, because what is appended to the chat's newest page does not belong on it. `snapshot` is the
// server's page.
export function chatMessagesReadOlder(
	chatUuid: string,
	fetchPage: () => Promise<ChatMessageWithInflightId[]>
): Promise<{ snapshot: ChatMessageWithInflightId[]; patched: ChatMessageWithInflightId[] }> {
	return messagesReadPatches.read([BASE_QUERY_KEY, "older", chatUuid], fetchPage)
}

// Stable query key: identity (uuid) only, with the optional by-value chat stripped so its object
// identity can't destabilize the key and both resolution sources for one uuid share a cache entry.
export function chatMessagesQueryKey(params: UseChatMessagesQueryParams): { uuid: string } {
	return { uuid: params.uuid }
}

export function chatMessagesQueryFullKey(params: UseChatMessagesQueryParams): unknown[] {
	return [BASE_QUERY_KEY, chatMessagesQueryKey(params)]
}

export function useChatMessagesQuery(
	params: UseChatMessagesQueryParams,
	options?: Omit<UseQueryOptions, "queryKey" | "queryFn">
): UseQueryResult<Awaited<ReturnType<typeof fetchData>>, Error> {
	const query = useQuery({
		// Every message change arrives as a socket event, so reopening a chat reuses a read from the
		// current socket session.
		refetchOnMount: socketCoveredRefetchOnMount(),
		...options,
		queryKey: chatMessagesQueryFullKey(params),
		queryFn: ({ signal }) =>
			readMessages({
				...params,
				signal
			})
	})

	return query as UseQueryResult<Awaited<ReturnType<typeof fetchData>>, Error>
}

// The updater is applied again to a page being read, so it must be safe to apply twice.
export function chatMessagesQueryUpdate({
	params,
	updater
}: {
	params: UseChatMessagesQueryParams
	updater: QueryUpdater<Awaited<ReturnType<typeof fetchData>>>
}) {
	const queryKey = chatMessagesQueryFullKey(params)

	messagesReadPatches.record(queryKey, updater)

	queryUpdater.set<Awaited<ReturnType<typeof fetchData>>>(queryKey, prev => {
		return typeof updater === "function" ? updater(prev ?? []) : updater
	})
}

// Patches a message on every page being read, whichever chat it belongs to: an event may not name its chat.
export function chatMessagesQueryPatchReads(messageUuid: string, patch: ChatMessagePatch): void {
	messagesReadPatches.recordAll(prev => applyChatMessagePatch(prev, messageUuid, patch))
}

// Through the query registry rather than a bare read, so an open chat's in-flight read is shared.
export function chatMessagesQueryFetch(params: UseChatMessagesQueryParams): Promise<Awaited<ReturnType<typeof fetchData>>> {
	return queryClient.fetchQuery({
		queryKey: chatMessagesQueryFullKey(params),
		queryFn: ({ signal }) =>
			readMessages({
				...params,
				signal
			})
	})
}

export function chatMessagesQueryGet(params: UseChatMessagesQueryParams) {
	return queryUpdater.get<Awaited<ReturnType<typeof fetchData>>>(chatMessagesQueryFullKey(params))
}

// Whether an open chat screen observes this chat's messages. The chats list's unread badges observe
// with enabled:false and don't count. One hash lookup, like chatMessagesQueryGet.
export function chatMessagesQueryIsActive(params: UseChatMessagesQueryParams): boolean {
	return getCachedQuery(chatMessagesQueryFullKey(params))?.isActive() === true
}

export default useChatMessagesQuery
