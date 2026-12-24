import type { FetchStatus } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { MessagesSquareIcon } from "lucide-react"
import { EmptyMessage } from "@/components/emptyMessage"
import { PendingState } from "@/components/pendingState"

// The main-card prompt shown when no conversation is selected (bare /chats) or a stale /chats/<uuid> link
// resolves to nothing — mirrors NoteEditorPane's own select/loading prompt. `loading` covers the window
// where the conversation list (which resolves the selected chat) is still in flight, and `loadingFetchStatus` is that
// read's: paused offline, it never resolves until the connection returns.
export function ChatsPlaceholder({ loading, loadingFetchStatus }: { loading: boolean; loadingFetchStatus: FetchStatus }) {
	const { t } = useTranslation("chats")

	if (loading && loadingFetchStatus === "paused") {
		return (
			<PendingState
				fetchStatus={loadingFetchStatus}
				size="lg"
				className="app-region-chrome"
			/>
		)
	}

	return (
		<EmptyMessage
			icon={MessagesSquareIcon}
			className="app-region-chrome"
			title={loading ? t("chatsLoadingThread") : t("chatsSelectPrompt")}
			description={loading ? undefined : t("chatsSelectPromptDescription")}
		/>
	)
}
