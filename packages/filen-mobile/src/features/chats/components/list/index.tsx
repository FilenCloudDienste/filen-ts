import useChatsQuery from "@/features/chats/queries/useChats.query"
import VirtualList, { type ListRenderItemInfo } from "@/components/ui/virtualList"
import ListEmpty, { LoadErrorEmpty, NoResultsEmpty } from "@/components/ui/listEmpty"
import { type Chat as TChat } from "@/types"
import { run } from "@filen/shared"
import alerts from "@/lib/alerts"
import Chat from "@/features/chats/components/list/chat"
import { useTranslation } from "react-i18next"
import Button from "@/components/ui/button"
import { createChatFlow } from "@/features/chats/chatsActions"
import logger from "@/lib/logger"
import { TAB_LIST_CONTENT_CLASS } from "@/constants"

const List = ({ chats, searchQuery }: { chats: TChat[]; searchQuery: string }) => {
	const { t } = useTranslation()
	const chatsQuery = useChatsQuery()

	const onRefresh = async () => {
		const result = await run(async () => {
			await chatsQuery.refetch()
		})

		if (!result.success) {
			logger.error("chats", "chat list refresh failed", { error: result.error })
			alerts.error(result.error)
		}
	}

	const keyExtractor = (chat: TChat) => {
		return chat.uuid
	}

	const renderItem = (info: ListRenderItemInfo<TChat>) => {
		return <Chat info={info} />
	}

	const emptyComponent = () => {
		// Before the search branch: a list that never loaded has nothing to search.
		if (chatsQuery.status === "error" && !chatsQuery.data) {
			return (
				<LoadErrorEmpty
					title={t("could_not_load_chats")}
					onRetry={() => {
						void chatsQuery.refetch()
					}}
				/>
			)
		}

		if (searchQuery.length > 0) {
			return <NoResultsEmpty />
		}

		return (
			<ListEmpty
				icon="chatbubbles-outline"
				title={t("no_chats")}
				description={t("no_chats_description")}
				action={
					<Button
						onPress={() => void createChatFlow()}
						requiresOnline
					>
						{t("create_chat")}
					</Button>
				}
			/>
		)
	}

	return (
		<VirtualList
			className="flex-1"
			contentContainerClassName={TAB_LIST_CONTENT_CLASS}
			loading={chatsQuery.status === "pending"}
			keyExtractor={keyExtractor}
			data={chats}
			renderItem={renderItem}
			requiresOnline={true}
			onRefresh={onRefresh}
			emptyComponent={emptyComponent}
		/>
	)
}

export default List
