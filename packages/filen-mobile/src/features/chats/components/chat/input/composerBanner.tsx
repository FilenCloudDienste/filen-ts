import { type Chat } from "@/types"
import { messageDisplayBody } from "@/lib/decryption"
import View from "@/components/ui/view"
import Text from "@/components/ui/text"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import Ionicons from "@expo/vector-icons/Ionicons"
import { PressableScale } from "@/components/ui/pressables"
import { type ChatMessageWithInflightId } from "@/features/chats/store/useChats.store"
import { useSecureStore } from "@/lib/secureStore"
import { chatReplyToKey, chatEditMessageKey } from "@/features/chats/chatDrafts"
import { endMessageEdit } from "@/features/chats/messageEdit"
import { useTranslation } from "react-i18next"
import Avatar from "@/components/ui/avatar"
import PopupContainerView from "@/features/chats/components/chat/input/popupContainerView"
import { messageSenderName } from "@/features/chats/utils"
import useSuggestionSlot from "@/features/chats/hooks/useSuggestionSlot"

// Shows the message the input replies to or edits.
export const ComposerBanner = ({ chat }: { chat: Chat }) => {
	const [chatReplyTo, setChatReplyTo] = useSecureStore<ChatMessageWithInflightId | null>(chatReplyToKey(chat.uuid), null)
	const [chatEditMessage] = useSecureStore<ChatMessageWithInflightId | null>(chatEditMessageKey(chat.uuid), null)
	const textMutedForeground = useResolveClassNames("text-muted-foreground")
	const { t } = useTranslation()
	// Both can be stored, by versions that kept the reply when an edit started. The edit is what sending does.
	const message = chatEditMessage ?? chatReplyTo
	const { show } = useSuggestionSlot("reply", othersVisible => ({ show: message !== null && !othersVisible }))

	if (!show || !message) {
		return null
	}

	return (
		<PopupContainerView
			scrollViewClassName="py-1"
			scrollViewProps={{
				scrollEnabled: false
			}}
		>
			<View className="flex-row items-center gap-3 bg-transparent py-1.5">
				<View className="flex-row items-center gap-3 bg-transparent">
					{chatEditMessage ? (
						<Ionicons
							size={20}
							name="create-outline"
							color={textMutedForeground.color}
						/>
					) : (
						<Ionicons
							size={20}
							name="arrow-undo-outline"
							color={textMutedForeground.color}
							style={{
								transform: [
									{
										scaleX: -1
									}
								]
							}}
						/>
					)}
					{!chatEditMessage && (
						<Avatar
							className="shrink-0"
							size={32}
							source={message.inner.senderAvatar}
						/>
					)}
				</View>
				<View className="bg-transparent flex-1 flex-col">
					<Text
						className="flex-1"
						numberOfLines={1}
						ellipsizeMode="middle"
					>
						{chatEditMessage ? t("editing_message") : messageSenderName(chat, message.inner, t("unknown"))}
					</Text>
					<Text
						className="flex-1 text-xs text-muted-foreground"
						numberOfLines={1}
						ellipsizeMode="tail"
					>
						{messageDisplayBody(message)}
					</Text>
				</View>
				<PressableScale
					className="flex-row items-center justify-center"
					hitSlop={12}
					accessibilityRole="button"
					accessibilityLabel={t("cancel")}
					onPress={() => {
						if (chatEditMessage) {
							endMessageEdit(chat.uuid)

							return
						}

						setChatReplyTo(null)
					}}
				>
					<Ionicons
						name="close-outline"
						size={20}
						color={textMutedForeground.color}
					/>
				</PressableScale>
			</View>
		</PopupContainerView>
	)
}

export default ComposerBanner
