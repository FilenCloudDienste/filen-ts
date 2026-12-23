import { type Chat as TChat } from "@/types"
import type { ListRenderItemInfo } from "@/components/ui/virtualList"
import MenuComponent, { type MenuButton } from "@/components/ui/menu"
import { useStringifiedClient } from "@/lib/auth"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"
import { inputPrompt } from "@/lib/promptFlow"
import { homeScreenMenuButtons } from "@/features/homeScreen/homeScreenMenuButton"
import { chatDisplayName } from "@/lib/decryption"
import alerts from "@/lib/alerts"
import chats from "@/features/chats/chats"
import { addChatParticipantsFlow, deleteChat, leaveChat } from "@/features/chats/chatsActions"
import { router } from "@/lib/router"
import useChatsStore from "@/features/chats/store/useChats.store"
import { useShallow } from "zustand/shallow"
import { t } from "@/lib/i18n"
import { confirmedAction } from "@/lib/confirmedAction"
import logger from "@/lib/logger"

export type ChatMenuOrigin = "chats" | "search" | "chat"

// The owner "delete chat" and non-owner "leave chat" buttons are emitted in both the
// undecryptable and the normal branch — build them once here so the prompt copy, icons and
// detail-route dismissal stay in lockstep.
function deleteChatButton(chat: TChat): MenuButton {
	return {
		id: "delete",
		requiresOnline: true,
		title: t("delete"),
		destructive: true,
		icon: "delete",
		onPress: confirmedAction({
			promptTitle: t("delete_chat"),
			promptMessage: t("delete_chat_confirmation"),
			promptOkText: t("delete"),
			action: () => deleteChat(chat),
			dismissPathnamePrefix: `/chat/${chat.uuid}`
		})
	}
}

function leaveChatButton(chat: TChat): MenuButton {
	return {
		id: "leave",
		requiresOnline: true,
		title: t("leave"),
		destructive: true,
		icon: "exit",
		onPress: confirmedAction({
			promptTitle: t("leave_chat"),
			promptMessage: t("leave_chat_confirmation"),
			promptOkText: t("leave"),
			action: () => leaveChat(chat),
			dismissPathnamePrefix: `/chat/${chat.uuid}`
		})
	}
}

export function createMenuButtons({
	chat,
	userId,
	origin,
	isSelected = false,
	unreadCount
}: {
	chat: TChat
	userId: bigint
	origin: ChatMenuOrigin
	// Optional: detail-route callers (origin === "chat") don't have a meaningful
	// selection state — the select/deselect entry is hidden for them anyway, so
	// they can omit it. List-row callers still pass it.
	isSelected?: boolean
	unreadCount: number
}): MenuButton[] {
	const isOwner = chat.ownerId === userId
	const selectButton: MenuButton[] =
		origin !== "chat"
			? [
					{
						id: isSelected ? "deselect" : "select",
						title: isSelected ? t("deselect") : t("select"),
						icon: "select",
						checked: isSelected,
						onPress: () => {
							useChatsStore.getState().toggleSelectedChat(chat)
						}
					}
				]
			: []

	if (chat.undecryptable) {
		if (isOwner) {
			return [...selectButton, deleteChatButton(chat)]
		}

		return [...selectButton, leaveChatButton(chat)]
	}

	return [
		...selectButton,
		...(unreadCount > 0
			? [
					{
						id: "markAsRead",
						title: t("mark_as_read"),
						icon: "envelopeOpen",
						requiresOnline: true,
						onPress: async () => {
							const result = await runWithLoading(async () => {
								await chats.markAsRead({
									chat
								})
							})

							if (!result.success) {
								logger.error("chats", "markAsRead failed", { error: result.error })
								alerts.error(result.error)

								return
							}
						}
					} satisfies MenuButton
				]
			: []),
		{
			id: "muted",
			requiresOnline: true,
			title: t("muted"),
			icon: "mute",
			checked: chat.muted,
			onPress: async () => {
				const result = await runWithLoading(async () => {
					await chats.mute({
						chat,
						mute: !chat.muted
					})
				})

				if (!result.success) {
					logger.error("chats", "mute chat failed", { error: result.error })
					alerts.error(result.error)

					return
				}
			}
		},
		{
			id: "participants",
			title: t("participants"),
			icon: "users",
			onPress: () => {
				router.push({
					pathname: "/chatParticipants",
					params: {
						uuid: chat.uuid
					}
				})
			}
		},
		...homeScreenMenuButtons({ kind: "chat", uuid: chat.uuid }, chatDisplayName(chat, userId, t("just_you"))),
		...(isOwner
			? ([
					{
						id: "addParticipant",
						requiresOnline: true,
						title: t("add_participant"),
						icon: "users",
						onPress: () => addChatParticipantsFlow(chat)
					} satisfies MenuButton,
					{
						id: "editName",
						requiresOnline: true,
						title: t("edit_name"),
						icon: "edit",
						onPress: async () => {
							const newName = await inputPrompt(
								{
									title: t("edit_chat_name"),
									message: t("enter_chat_name"),
									defaultValue: chat.name ?? "",
									cancelText: t("cancel"),
									okText: t("save")
								},
								{ tag: "chats", message: "edit chat name prompt failed", level: "error" },
								{ trim: true }
							)

							if (newName === null) {
								return
							}

							const result = await runWithLoading(async () => {
								await chats.rename({
									chat,
									newName: newName
								})
							})

							if (!result.success) {
								logger.error("chats", "rename chat failed", { error: result.error })
								alerts.error(result.error)

								return
							}
						}
					},
					deleteChatButton(chat)
				] satisfies MenuButton[])
			: ([leaveChatButton(chat)] satisfies MenuButton[]))
	] satisfies MenuButton[]
}

const Menu = ({
	info,
	children,
	className,
	isAnchoredToRight,
	origin,
	unreadCount,
	previewBackground,
	onOpenMenu,
	onCloseMenu
}: {
	info: ListRenderItemInfo<TChat>
	children: React.ReactNode
	className?: string
	isAnchoredToRight?: boolean
	origin: ChatMenuOrigin
	// Passed in: the row already subscribes to this chat's count.
	unreadCount: number
	previewBackground?: boolean
	onOpenMenu?: () => void
	onCloseMenu?: () => void
}) => {
	const stringifiedClient = useStringifiedClient()
	const isSelected = useChatsStore(useShallow(state => state.selectedChats.some(n => n.uuid === info.item.uuid)))

	const buttons = stringifiedClient
		? createMenuButtons({
				chat: info.item,
				userId: stringifiedClient.userId,
				origin,
				isSelected,
				unreadCount
			})
		: []

	return (
		<MenuComponent
			type="context"
			buttons={buttons}
			className={className}
			isAnchoredToRight={isAnchoredToRight}
			previewBackground={previewBackground}
			onOpenMenu={onOpenMenu}
			onCloseMenu={onCloseMenu}
		>
			{children}
		</MenuComponent>
	)
}

export default Menu
