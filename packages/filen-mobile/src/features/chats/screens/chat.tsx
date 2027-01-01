import { Fragment, useCallback, useEffect } from "react"
import useRevealedBlockedMessages from "@/features/chats/store/useRevealedBlockedMessages.store"
import SafeAreaView from "@/components/ui/safeAreaView"
import StackHeader, { type HeaderItem } from "@/components/ui/header"
import { useFocusEffect, useLocalSearchParams } from "expo-router"
import { router } from "@/lib/router"
import { type Chat as TChat } from "@/types"
import { chatDisplayName } from "@/lib/decryption"
import { Platform, ActivityIndicator } from "react-native"
import useChatsQuery from "@/features/chats/queries/useChats.query"
import View, { CrossGlassContainerView } from "@/components/ui/view"
import Text from "@/components/ui/text"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import { cn, runEffect } from "@filen/shared"
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller"
import { AnimatedView } from "@/components/ui/animated"
import { interpolate, useAnimatedStyle } from "react-native-reanimated"
import { useStringifiedClient } from "@/lib/auth"
import ChatAvatar from "@/features/chats/components/chatAvatar"
import { useShallow } from "zustand/shallow"
import Input from "@/features/chats/components/chat/input"
import events from "@/lib/events"
import useSocketStore from "@/stores/useSocket.store"
import useAppStore from "@/stores/useApp.store"
import { watchChat } from "@/features/chats/watchedChat"
import Messages from "@/features/chats/components/chat/messages"
import { createMenuButtons } from "@/features/chats/components/list/chat/menu"
import { PressableOpacity } from "@/components/ui/pressables"
import Ionicons from "@expo/vector-icons/Ionicons"
import chats from "@/features/chats/chats"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"
import alerts from "@/lib/alerts"
import { simpleDateNoTime } from "@/lib/time"
import useChatUnreadCount from "@/features/chats/hooks/useChatUnreadCount"
import DismissStack from "@/components/dismissStack"
import { useTranslation } from "react-i18next"
import logger from "@/lib/logger"

const HeaderTitle = ({ chat }: { chat: TChat }) => {
	const { t } = useTranslation()
	const stringifiedClient = useStringifiedClient()

	const title = stringifiedClient ? chatDisplayName(chat, stringifiedClient.userId, t("just_you")) : ""

	return (
		<View
			className={cn(
				"items-center flex-col justify-center bg-transparent",
				Platform.select({
					ios: "pr-9 w-[90%]",
					default: "pr-0 w-full"
				})
			)}
		>
			<View className="flex-row items-center -mt-1 bg-transparent">
				<ChatAvatar
					className="shrink-0 z-10"
					size={36}
					participants={chat.participants}
					selfUserId={stringifiedClient?.userId}
				/>
			</View>
			<CrossGlassContainerView
				className="bg-background-secondary border border-border py-0.5 px-1.5 rounded-full -mt-2"
			>
				<Text
					className="text-foreground"
					numberOfLines={1}
					ellipsizeMode="middle"
					// The header's height is fixed, as its other titles are: larger, the name would cover the avatar above it.
					maxFontSizeMultiplier={1.2}
				>
					{title}
				</Text>
			</CrossGlassContainerView>
		</View>
	)
}

const Header = ({ chat, unreadCount }: { chat: TChat; unreadCount: number }) => {
	const { t } = useTranslation()
	const stringigiedClient = useStringifiedClient()

	const headerRightItems = (() => {
		if (!stringigiedClient) {
			return []
		}

		return [
			{
				type: "ellipsisMenu",
				buttons: createMenuButtons({
					chat,
					userId: stringigiedClient.userId,
					origin: "chat",
					unreadCount
				})
			}
		] satisfies HeaderItem[]
	})()

	return (
		<StackHeader
			title={<HeaderTitle chat={chat} />}
			accessibilityTitle={stringigiedClient ? chatDisplayName(chat, stringigiedClient.userId, t("just_you")) : ""}
			backVisible={true}
			// TODO: enable transparent header on ios once its fixed upstream
			// ref: https://github.com/facebook/react-native/issues/54181
			transparent={false}
			shadowVisible={false}
			rightItems={headerRightItems}
		/>
	)
}

const Unread = ({ chat, unreadCount }: { chat: TChat; unreadCount: number }) => {
	const { t } = useTranslation()

	const markAsRead = async () => {
		const result = await runWithLoading(async () => {
			await chats.markAsRead({
				chat
			})
		})

		if (!result.success) {
			logger.error("chats", "markRead failed", { error: result.error })
			alerts.error(result.error)

			return
		}
	}

	if (unreadCount === 0) {
		return null
	}

	return (
		<PressableOpacity
			className="absolute top-0 left-0 right-0 items-center z-20 bg-blue-500 py-2 flex-row justify-between gap-4 px-4 rounded-b-lg"
			onPress={markAsRead}
		>
			<Text
				className="text-white"
				numberOfLines={1}
				ellipsizeMode="middle"
			>
				{t("new_messages_since", {
					count: unreadCount,
					// A chat never focused has no last focus to show; every message in it is new since the chat was created.
					date: simpleDateNoTime(Number(chat.lastFocus ?? chat.created))
				})}
			</Text>
			<Ionicons
				className="shrink-0"
				name="checkmark"
				size={20}
				color="white"
			/>
		</PressableOpacity>
	)
}

const DisconnectedBanner = () => {
	const socketState = useSocketStore(useShallow(state => state.state))
	const textForeground = useResolveClassNames("text-foreground")
	const { t } = useTranslation()

	if (socketState === "connected") {
		return null
	}

	return (
		<View className="absolute top-0 left-0 right-0 items-center z-10 bg-red-500 py-1 flex-row justify-center gap-2">
			<ActivityIndicator
				size="small"
				color={textForeground.color}
			/>
			<Text
				className="text-foreground"
				numberOfLines={1}
				ellipsizeMode="middle"
			>
				{socketState === "disconnected" ? t("disconnected") : t("reconnecting")}
			</Text>
		</View>
	)
}

// Split from Chat so the unread count is read once, below the missing-chat bail-out, for Header and Unread.
const Content = ({ chat }: { chat: TChat }) => {
	const keyboardAnimation = useReanimatedKeyboardAnimation()
	const unreadCount = useChatUnreadCount(chat)

	const containerStyle = useAnimatedStyle(() => {
		return {
			paddingBottom: interpolate(
				keyboardAnimation.progress.value,
				[0, 1],
				[8, -keyboardAnimation.height.value + (Platform.OS === "ios" ? -10 : 0) + 8]
			)
		}
	}, [keyboardAnimation])

	return (
		<Fragment>
			<Header
				chat={chat}
				unreadCount={unreadCount}
			/>
			<SafeAreaView edges={["left", "right"]}>
				<AnimatedView
					className="flex-1 bg-transparent"
					style={containerStyle}
				>
					<DisconnectedBanner />
					<Unread
						chat={chat}
						unreadCount={unreadCount}
					/>
					<Messages chat={chat} />
				</AnimatedView>
			</SafeAreaView>
			<Input chat={chat} />
		</Fragment>
	)
}

const Chat = () => {
	const { uuid } = useLocalSearchParams<{
		uuid: string
	}>()

	const chatsQuery = useChatsQuery({
		enabled: false
	})

	const chat = chatsQuery.data?.find(c => c.uuid === uuid)

	useEffect(() => {
		const { cleanup } = runEffect(defer => {
			const chatConversationDeletedSubscription = events.subscribe("chatConversationDeleted", info => {
				if (info.uuid !== uuid || !router.canGoBack()) {
					return
				}

				// Back to the tabs below, closing anything over this chat; a replace would mount a second tab navigator.
				router.dismissTo("/tabs/chats")

				// The app's own delete pops this screen too while the pathname names it, and the store follows the
				// route only a commit later: that pop would leave the chats tab.
				useAppStore.getState().setPathname("/tabs/chats")
			})

			defer(() => {
				chatConversationDeletedSubscription.remove()
			})
		})

		return () => {
			cleanup()
		}
	}, [uuid])

	useFocusEffect(useCallback(() => watchChat(uuid), [uuid]))

	// Reveals of tombstoned blocked messages are per-visit — reset them when leaving or
	// switching chats so re-entering re-hides them.
	useEffect(() => {
		return () => {
			useRevealedBlockedMessages.getState().clear()
		}
	}, [uuid])

	if (!chat) {
		return <DismissStack />
	}

	return <Content chat={chat} />
}

export default Chat
