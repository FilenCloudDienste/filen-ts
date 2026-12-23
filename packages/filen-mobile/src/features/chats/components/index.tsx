import { Fragment, useEffect, useState } from "react"
import { compareChats, pruneSelection } from "@filen/shared"
import type { Chat } from "@/types"
import SafeAreaView from "@/components/ui/safeAreaView"
import StackHeader, { type HeaderItem } from "@/components/ui/header"
import { Platform } from "react-native"
import List from "@/features/chats/components/list"
import { useShallow } from "zustand/shallow"
import useChatsStore from "@/features/chats/store/useChats.store"
import useChatsQuery from "@/features/chats/queries/useChats.query"
import { useStringifiedClient } from "@/lib/auth"
import useClearSelectionOnFocusChange from "@/hooks/useClearSelectionOnFocusChange"
import chatsLib from "@/features/chats/chats"
import type { MenuButton } from "@/components/ui/menu"
import { selectAllMenuButton } from "@/components/ui/selectAllMenuButton"
import { createChatFlow, deleteChat, leaveChat } from "@/features/chats/chatsActions"
import { runBulk } from "@/lib/bulkOps"
import {
	aggregateChatSelectionFlags,
	allVisibleChatsSelected,
	chatHasUnread,
	filterChatsBySearchQuery,
	visibleChats
} from "@/features/chats/chatSelectors"
import { useTranslation } from "react-i18next"
import { LazyWrapper } from "@/components/lazyWrapper"
import useBlockedUsers from "@/features/contacts/hooks/useBlockedUsers"
import { chatMessagesQueryGet } from "@/features/chats/queries/useChatMessages.query"

const clearSelectedChats = () => useChatsStore.getState().clearSelectedChats()

const Header = ({
	liveChats,
	listedChats,
	setSearchQuery
}: {
	// Every chat of the list, whatever the search hides. undefined while there is no list.
	liveChats: Chat[] | undefined
	// The rows on screen: select-all must not reach chats the search hides.
	listedChats: Chat[]
	setSearchQuery: React.Dispatch<React.SetStateAction<string>>
}) => {
	const { t } = useTranslation()
	const stringigiedClient = useStringifiedClient()
	const selectedChats = useChatsStore(useShallow(state => state.selectedChats))
	const blocked = useBlockedUsers()

	// The selection holds the rows as they were when selected; flags and bulk actions need them as they are now.
	const liveSelectedChats = (() => {
		if (!liveChats || selectedChats.length === 0) {
			return selectedChats
		}

		const selectedUuids = new Set(selectedChats.map(chat => chat.uuid))

		return liveChats.filter(chat => selectedUuids.has(chat.uuid))
	})()

	const chatFlags = aggregateChatSelectionFlags(liveSelectedChats, stringigiedClient?.userId, blocked, uuid =>
		chatMessagesQueryGet({
			uuid
		})
	)

	// Drop selected chats that left the list: deleted or left on another device, or a 1:1 whose partner got
	// blocked. Skipped without a list, so an unloaded one never clears the selection. `selectedChats` is in the
	// deps so a write from a menu opened before the change is checked too.
	useEffect(() => {
		if (!liveChats || selectedChats.length === 0) {
			return
		}

		const liveUuids = new Set(liveChats.map(chat => chat.uuid))
		const kept = pruneSelection(selectedChats, chat => liveUuids.has(chat.uuid))

		if (kept !== selectedChats) {
			useChatsStore.getState().setSelectedChats(kept)
		}
	}, [selectedChats, liveChats])

	const headerLeftItems = (() => {
		if (selectedChats.length === 0) {
			return []
		}

		return [
			{
				type: "clearSelection",
				onPress: () => useChatsStore.getState().clearSelectedChats()
			}
		] satisfies HeaderItem[]
	})()

	const headerRightItems = (() => {
		const items: HeaderItem[] = []
		const menuButtons: MenuButton[] = []

		const allSelected = allVisibleChatsSelected(listedChats, selectedChats)

		menuButtons.push(
			selectAllMenuButton({
				t,
				allSelected,
				onClear: () => useChatsStore.getState().clearSelectedChats(),
				// An empty filtered list would replace the selection with [].
				onSelectAll: () => {
					if (listedChats.length === 0) {
						return
					}

					useChatsStore.getState().selectAllChats(listedChats)
				}
			})
		)

		if (selectedChats.length === 0) {
			menuButtons.push({
				id: "createChat",
				title: t("create_chat"),
				icon: "plus",
				requiresOnline: true,
				onPress: async () => {
					await createChatFlow()
				}
			})
		}

		if (selectedChats.length > 0) {
			if (chatFlags.includesUnread) {
				const unreadChats = liveSelectedChats.filter(c =>
					chatHasUnread(c, stringigiedClient?.userId ?? 0n, blocked, uuid =>
						chatMessagesQueryGet({
							uuid
						})
					)
				)

				menuButtons.push({
					id: "bulkMarkAsRead",
					requiresOnline: true,
					title: t("mark_as_read"),
					icon: "envelopeOpen",
					onPress: async () => {
						// Only the chats with actual unread go through to avoid no-op SDK calls.
						await runBulk({
							items: unreadChats,
							clearSelection: () => useChatsStore.getState().clearSelectedChats(),
							op: chat => chatsLib.markAsRead({ chat })
						})
					}
				})
			}

			menuButtons.push({
				id: "bulkMute",
				requiresOnline: true,
				title: chatFlags.includesMuted ? t("unmute_all") : t("mute_all"),
				icon: "mute",
				onPress: async () => {
					await runBulk({
						items: liveSelectedChats,
						clearSelection: () => useChatsStore.getState().clearSelectedChats(),
						op: chat => chatsLib.mute({ chat, mute: !chatFlags.includesMuted })
					})
				}
			})

			if (chatFlags.everyOwnedBySelf) {
				menuButtons.push({
					id: "bulkDelete",
					requiresOnline: true,
					title: t("delete_chats"),
					icon: "delete",
					destructive: true,
					onPress: async () => {
						await runBulk({
							items: liveSelectedChats,
							clearSelection: () => useChatsStore.getState().clearSelectedChats(),
							confirm: {
								title: t("delete_all_chats"),
								message: t("delete_all_chats_confirmation"),
								okText: t("delete_all"),
								cancelText: t("cancel"),
								destructive: true
							},
							op: deleteChat
						})
					}
				})
			}

			if (chatFlags.selfIsParticipantNotOwnerOfEvery) {
				menuButtons.push({
					id: "bulkLeave",
					requiresOnline: true,
					title: t("leave_chats"),
					icon: "exit",
					destructive: true,
					onPress: async () => {
						await runBulk({
							items: liveSelectedChats,
							clearSelection: () => useChatsStore.getState().clearSelectedChats(),
							confirm: {
								title: t("leave_all_chats"),
								message: t("leave_all_chats_confirmation"),
								okText: t("leave_all"),
								cancelText: t("cancel"),
								destructive: true
							},
							op: leaveChat
						})
					}
				})
			}
		}

		if (menuButtons.length > 0) {
			items.push({
				type: "ellipsisMenu",
				buttons: menuButtons
			})
		}

		return items
	})()

	return (
		<StackHeader
			title={selectedChats.length > 0 ? t("selected", { count: selectedChats.length }) : t("chats")}
			transparent={Platform.OS === "ios"}
			leftItems={headerLeftItems}
			rightItems={headerRightItems}
			shadowVisible={false}
			search={{
				placeholder: t("search_chats"),
				onChangeText: setSearchQuery
			}}
		/>
	)
}

export const Chats = () => {
	const [searchQuery, setSearchQuery] = useState<string>("")
	const { t } = useTranslation()
	const userId = useStringifiedClient()?.userId
	const blocked = useBlockedUsers()

	// List holds the fetching observer.
	const chatsQuery = useChatsQuery({
		enabled: false
	})

	useClearSelectionOnFocusChange(clearSelectedChats)

	// Read the DATA, not the last fetch's verdict: an offline refetch fails and flips `status` to
	// "error" while keeping it (#103).
	const liveChats = chatsQuery.data ? visibleChats(chatsQuery.data, userId, blocked).sort(compareChats) : undefined
	const listedChats = liveChats ? filterChatsBySearchQuery(liveChats, searchQuery, userId, t("just_you")) : []

	return (
		<Fragment>
			<Header
				liveChats={liveChats}
				listedChats={listedChats}
				setSearchQuery={setSearchQuery}
			/>
			<SafeAreaView edges={["left", "right"]}>
				<LazyWrapper>
					<List
						chats={listedChats}
						searchQuery={searchQuery}
					/>
				</LazyWrapper>
			</SafeAreaView>
		</Fragment>
	)
}

export default Chats
