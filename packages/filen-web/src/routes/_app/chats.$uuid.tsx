import { useEffect } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useChats } from "@/features/chats/queries/chats"
import { rememberLastOpened } from "@/features/shell/lib/lastOpened"
import { MessageThread } from "@/features/chats/components/thread/messageThread"
import { ChatsPlaceholder } from "@/features/chats/components/thread/chatsPlaceholder"

// The selected-conversation route. `uuid` is a selection key, not a path hierarchy — the conversation is
// resolved from the one global chats list cache (no per-uuid fetch), so switching conversations reuses
// already-loaded metadata. A uuid absent from the list (stale link) resolves to undefined → the select
// prompt (loading while the list is still in flight). A resolved conversation becomes the one bare /chats
// reopens. Auth-guarded by the _app layout.
export const Route = createFileRoute("/_app/chats/$uuid")({ component: ChatDetailPage })

function ChatDetailPage() {
	const { uuid } = Route.useParams()
	const chatsQuery = useChats()
	const chat = chatsQuery.data?.find(c => c.uuid === uuid)
	const resolvedUuid = chat?.uuid

	useEffect(() => {
		if (resolvedUuid !== undefined) {
			rememberLastOpened("chats", resolvedUuid)
		}
	}, [resolvedUuid])

	if (chat === undefined) {
		return (
			<ChatsPlaceholder
				loading={chatsQuery.isPending}
				loadingFetchStatus={chatsQuery.fetchStatus}
			/>
		)
	}

	return <MessageThread chat={chat} />
}
