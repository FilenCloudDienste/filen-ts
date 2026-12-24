import { useTranslation } from "react-i18next"
import { type Chat as TChat } from "@/types"
import View from "@/components/ui/view"
import type { ListRenderItemInfo } from "@/components/ui/virtualList"
import Text from "@/components/ui/text"
import { cn, isBlocked, type BlockedUsers } from "@filen/shared"
import { type ChatMessagePartial } from "@filen/sdk-rs"
import { useStringifiedClient } from "@/lib/auth"
import useChatsStore, { type ChatMessageWithInflightId } from "@/features/chats/store/useChats.store"
import { useShallow } from "zustand/shallow"
import { messageSenderLabel, messageSenderName, isTimestampSameMinute } from "@/features/chats/utils"
import { startsUnreadMessages } from "@/features/chats/chatSelectors"
import { extractLinks, safeParseUrl } from "@/lib/linkParser"
import { Fragment } from "react"
import RelativeTime from "@/components/ui/relativeTime"
import Regexed from "@/features/chats/components/chat/message/regexed"
import Menu from "@/features/chats/components/chat/message/menu"
import { messageDisplayBody } from "@/lib/decryption"
import Typing from "@/features/chats/components/chat/message/typing"
import Attachments from "@/features/chats/components/chat/message/attachments"
import useBlockedUsers from "@/features/contacts/hooks/useBlockedUsers"
import useRevealedBlockedMessages from "@/features/chats/store/useRevealedBlockedMessages.store"
import { PressableOpacity } from "@/components/ui/pressables"
import Ionicons from "@expo/vector-icons/Ionicons"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"

function computeIsMessageOnlyLink(message: string | undefined): boolean {
	if (!message) {
		return false
	}

	const normalized = message.trim().toLowerCase()

	// Only an https link without whitespace can equal its own href below; most messages skip the link scan here.
	if (!normalized.startsWith("https://") || /\s/.test(normalized)) {
		return false
	}

	const links = extractLinks(normalized).map(link => safeParseUrl(link.url))
	const link = links.length === 1 ? links[0] : null

	if (!link) {
		return false
	}

	return link.href.trim().toLowerCase() === normalized
}

// The message this one answers, in one line. Carries only what the reply stored, so there is nothing to reveal for a
// blocked sender.
const Quote = ({ chat, replyTo, blocked, fromSelf }: { chat: TChat; replyTo: ChatMessagePartial; blocked: BlockedUsers; fromSelf: boolean }) => {
	const { t } = useTranslation()
	const senderBlocked = isBlocked({ userId: replyTo.senderId, email: replyTo.senderEmail }, blocked)
	const sender = messageSenderName(chat, replyTo, t("unknown"))

	return (
		<View className={cn("bg-transparent border-l-2 pl-2 mb-1.5", fromSelf ? "border-white" : "border-muted-foreground")}>
			<Text
				className={cn("text-xs", fromSelf ? "text-white" : "text-muted-foreground", senderBlocked && "italic")}
				numberOfLines={1}
				ellipsizeMode="tail"
			>
				{senderBlocked ? t("message_hidden_blocked") : replyTo.message ? `${sender}: ${replyTo.message}` : sender}
			</Text>
		</View>
	)
}

const Message = ({
	chat,
	info,
	nextMessage,
	prevMessage,
	attachmentMaxWidth
}: {
	chat: TChat
	info: ListRenderItemInfo<ChatMessageWithInflightId>
	nextMessage?: ChatMessageWithInflightId
	prevMessage?: ChatMessageWithInflightId
	attachmentMaxWidth: number
}) => {
	const { t } = useTranslation()
	const stringifiedClient = useStringifiedClient()
	const isInflightError = useChatsStore(useShallow(state => state.inflightErrors[info.item.inflightId ?? ""] !== undefined))

	const isMessageOnlyLink = computeIsMessageOnlyLink(info.item.inner.message)
	const blocked = useBlockedUsers()
	const senderBlocked = isBlocked({ userId: info.item.inner.senderId, email: info.item.inner.senderEmail }, blocked)
	const isRevealed = useRevealedBlockedMessages(state => state.revealed.has(info.item.inner.uuid))
	const showTombstone = senderBlocked && !isRevealed
	const textMutedForeground = useResolveClassNames("text-muted-foreground")
	const senderLabel = senderBlocked ? null : messageSenderLabel(chat, info.item, stringifiedClient?.userId, t("unknown"))
	const fromSelf = info.item.inner.senderId === stringifiedClient?.userId

	return (
		<View
			className={cn("w-full h-auto", fromSelf ? "items-end" : "items-start")}
			style={{
				transform: [
					{
						scaleY: -1
					}
				]
			}}
		>
			{!isTimestampSameMinute(Number(prevMessage?.sentTimestamp ?? 0), Number(info.item.sentTimestamp)) && (
				<View className="w-full items-center justify-center py-2">
					<Text
						className="text-xs text-muted-foreground"
						numberOfLines={1}
						ellipsizeMode="middle"
					>
						<RelativeTime timestamp={Number(info.item.sentTimestamp)} />
					</Text>
				</View>
			)}
			{!fromSelf && !senderBlocked && startsUnreadMessages(info.item, prevMessage, chat) && (
				<View className="flex-1 flex-row px-4 items-center pb-2">
					<View className="flex-row items-center justify-center bg-red-500 rounded-3xl p-1 px-2">
						<Text
							className="text-xs text-white"
							numberOfLines={1}
							ellipsizeMode="middle"
						>
							{t("new")}
						</Text>
					</View>
					<View className="flex-1 bg-red-500 h-px" />
				</View>
			)}
			{senderLabel !== null && (
				<View className="max-w-3/4 flex-row items-center px-4 pb-1 pl-6">
					<Text className="text-xs text-muted-foreground">{senderLabel}</Text>
				</View>
			)}
			{showTombstone && (
				<View className="h-auto max-w-3/4 items-start">
					<PressableOpacity
						className="flex-row items-center gap-2 px-4 py-2"
						onPress={() => useRevealedBlockedMessages.getState().reveal(info.item.inner.uuid)}
					>
						<Ionicons
							name="ban-outline"
							size={14}
							color={textMutedForeground.color}
						/>
						<Text className="text-xs text-muted-foreground italic">{t("message_hidden_blocked")}</Text>
						<Text className="text-xs text-blue-500">{t("message_hidden_blocked_show")}</Text>
					</PressableOpacity>
				</View>
			)}
			{!showTombstone && (
				<View className="h-auto max-w-3/4">
					<Menu
						chat={chat}
						info={info}
						className="w-full h-auto pb-2 px-4"
						isAnchoredToRight={!fromSelf}
					>
						<View
							className={cn(
								"p-3 rounded-3xl w-auto h-auto flex-row shadow-sm",
								fromSelf ? cn(isInflightError ? "bg-red-500" : "bg-blue-500") : "bg-background-secondary"
							)}
						>
							{nextMessage?.inner.senderId !== info.item.inner.senderId && (
								<Fragment>
									{fromSelf ? (
										<View className="absolute right-2 -bottom-1.75 overflow-hidden bg-transparent w-5 h-3.75">
											<View
												className={cn(
													isInflightError ? "bg-red-500" : "bg-blue-500",
													"absolute size-6.5 bottom-0 -right-3.25 rounded-[13px]"
												)}
											/>
										</View>
									) : (
										<View
											className="absolute left-2 -bottom-1.75 overflow-hidden bg-transparent w-5 h-3.75"
											style={{
												transform: [
													{
														scaleX: -1
													}
												]
											}}
										>
											<View className="bg-background-secondary absolute size-6.5 bottom-0 -right-3.25 rounded-[13px]" />
										</View>
									)}
								</Fragment>
							)}
							<View className="flex-col bg-transparent w-auto h-auto">
								{info.item.replyTo && (
									<Quote
										chat={chat}
										replyTo={info.item.replyTo}
										blocked={blocked}
										fromSelf={fromSelf}
									/>
								)}
								{isMessageOnlyLink ? (
									<Attachments
										chat={chat}
										message={info.item}
										fromSelf={fromSelf}
										single={true}
										maxWidth={attachmentMaxWidth}
									/>
								) : (
									<Fragment>
										<View className="bg-transparent w-auto h-auto flex-row">
											{info.item.undecryptable ? (
												<Text
													className={cn(
														"text-sm shrink-0 flex-wrap text-wrap items-center break-all",
														fromSelf ? "text-white" : "text-foreground"
													)}
												>
													{messageDisplayBody(info.item)}
												</Text>
											) : (
												<Regexed
													chat={chat}
													message={info.item}
													fromSelf={fromSelf}
												/>
											)}
										</View>
										<Attachments
											chat={chat}
											message={info.item}
											fromSelf={fromSelf}
											single={false}
											maxWidth={attachmentMaxWidth}
										/>
									</Fragment>
								)}
								{info.item.edited && !info.item.undecryptable && (
									<Text className={cn("text-xs self-end mt-1", fromSelf ? "text-white" : "text-muted-foreground")}>
										{t("message_edited")}
									</Text>
								)}
							</View>
						</View>
					</Menu>
				</View>
			)}
			{!nextMessage && <Typing chat={chat} />}
		</View>
	)
}

export default Message
