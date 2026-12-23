import { useEffect, useId, useRef, useState } from "react"
import { type Chat as TChat } from "@/types"
import View, { CrossGlassContainerView } from "@/components/ui/view"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import useChatMessagesQuery from "@/features/chats/queries/useChatMessages.query"
import VirtualList, { type ListRef } from "@/components/ui/virtualList"
import ListEmpty, { LoadErrorEmpty } from "@/components/ui/listEmpty"
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller"
import { AnimatedView } from "@/components/ui/animated"
import { interpolate, useAnimatedStyle } from "react-native-reanimated"
import useChatsStore, { type ChatMessageWithInflightId } from "@/features/chats/store/useChats.store"
import { useShallow } from "zustand/shallow"
import Message from "@/features/chats/components/chat/message"
import { ActivityIndicator, type NativeSyntheticEvent, type NativeScrollEvent } from "react-native"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import { run } from "@filen/shared"
import chats from "@/features/chats/chats"
import { withoutInflight } from "@/features/chats/chatsWrap"
import useViewLayout from "@/hooks/useViewLayout"
import alerts from "@/lib/alerts"
import { onlineManager } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { PressableScale } from "@/components/ui/pressables"
import Ionicons from "@expo/vector-icons/Ionicons"
import { composeMessageList, attachmentMaxWidth } from "@/features/chats/utils"
import logger from "@/lib/logger"

const SCROLL_THRESHOLD = 300

const EMPTY_MESSAGES: ChatMessageWithInflightId[] = []

const Messages = ({ chat }: { chat: TChat }) => {
	const { t } = useTranslation()
	const insets = useSafeAreaInsets()
	const keyboardAnimation = useReanimatedKeyboardAnimation()
	const inputViewLayout = useChatsStore(useShallow(state => state.inputViewLayout))
	const listRef = useRef<ListRef<ChatMessageWithInflightId>>(null)
	// Older pages sit in the store so edits, deletes and embed toggles reach them; still per mount.
	const olderMessagesId = useId()
	const fetchedMessages = useChatsStore(state => state.olderMessages[olderMessagesId]?.messages ?? EMPTY_MESSAGES)
	const mountedRef = useRef<boolean>(false)
	const textMutedForeground = useResolveClassNames("text-muted-foreground")
	const textForeground = useResolveClassNames("text-foreground")
	const [isFetchingMore, setIsFetchingMore] = useState<boolean>(false)
	const isFetchingMoreRef = useRef<boolean>(false)
	const hasMoreRef = useRef<boolean>(true)
	const { onLayout, layout } = useViewLayout()
	const [scrolledUp, setScrolledUp] = useState<boolean>(false)
	const scrolledUpRef = useRef<boolean>(false)

	useEffect(() => {
		mountedRef.current = true

		return () => {
			mountedRef.current = false

			useChatsStore.getState().clearOlderMessages(olderMessagesId)
		}
	}, [olderMessagesId])

	const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
		const next = e.nativeEvent.contentOffset.y > SCROLL_THRESHOLD

		if (next !== scrolledUpRef.current) {
			scrolledUpRef.current = next
			setScrolledUp(next)
		}
	}

	const onScrollToBottom = () => {
		listRef.current?.scrollToOffset({ offset: 0, animated: true })
	}

	const chatMessagesQuery = useChatMessagesQuery({
		uuid: chat.uuid
	})

	// The chat's pending sends (inflight queue) and failed-send snapshots (error entries,
	// incl. messages already dropped from the queue by the 3-strike bound) — narrow per-chat
	// selectors so unrelated chats' inflight churn never re-renders this list.
	const inflightQueueMessages = useChatsStore(useShallow(state => state.inflightMessages[chat.uuid]?.messages ?? EMPTY_MESSAGES))
	const failedMessages = useChatsStore(
		useShallow(state =>
			Object.values(state.inflightErrors)
				.filter(entry => entry.message.chat === chat.uuid)
				.map(entry => entry.message)
		)
	)

	// Compose query data (replaced wholesale by every refetch), older paginated pages and the
	// inflight overlay — pending/failed bubbles must survive refetches. Dedupe by
	// inner.uuid + inflightId; sorted newest-first (see composeMessageList).
	const messages =
		// Read the DATA, not the last fetch's verdict (#103) — cached history stays readable offline.
		!chatMessagesQuery.data
			? EMPTY_MESSAGES
			: composeMessageList({
					queryMessages: chatMessagesQuery.data,
					fetchedMessages,
					inflightMessages: inflightQueueMessages,
					failedMessages
				})

	const headerStyle = useAnimatedStyle(() => {
		const standardHeight = insets.bottom + inputViewLayout.height + 16

		return {
			height: interpolate(keyboardAnimation.progress.value, [0, 1], [standardHeight, standardHeight - 16]),
			width: "100%",
			backgroundColor: "transparent"
		}
	}, [insets.bottom, keyboardAnimation, inputViewLayout.height])

	const scrollDownButtonStyle = useAnimatedStyle(() => {
		return {
			bottom: interpolate(
				keyboardAnimation.progress.value,
				[0, 1],
				[inputViewLayout.height + 16 + insets.bottom, inputViewLayout.height + insets.bottom]
			),
			right: 16
		}
	})

	return (
		<View className="bg-transparent flex-1">
			<View
				onLayout={onLayout}
				className="bg-transparent flex-1"
				style={{
					transform: [
						{
							scaleY: -1
						}
					]
				}}
			>
				<VirtualList
					ref={listRef}
					className="flex-1"
					contentContainerClassName="android:pb-8"
					keyExtractor={item => {
						return item.inner.uuid
					}}
					data={messages}
					renderItem={info => {
						return (
							<Message
								chat={chat}
								info={info}
								nextMessage={messages[info.index - 1]}
								prevMessage={messages[info.index + 1]}
								attachmentMaxWidth={attachmentMaxWidth(layout.width)}
							/>
						)
					}}
					onEndReachedThreshold={0.5}
					loading={chatMessagesQuery.status === "pending"}
					footerComponent={() => {
						if (!isFetchingMore) {
							return undefined
						}

						return (
							<View className="w-full h-auto items-center justify-center pt-4">
								<ActivityIndicator
									size="small"
									color={textMutedForeground.color}
								/>
							</View>
						)
					}}
					onEndReached={async () => {
						if (
							isFetchingMoreRef.current ||
							!chatMessagesQuery.data ||
							messages.length === 0 ||
							!hasMoreRef.current
						) {
							return
						}

						// Inverted list: onEndReached fires when the user scrolls UP
						// to load older messages. chats.listBefore is an SDK call,
						// so bail silently offline rather than triggering throwOnError
						// + the spinner hang it implies.
						if (!onlineManager.isOnline()) {
							return
						}

						const result = await run(async defer => {
							isFetchingMoreRef.current = true

							setIsFetchingMore(true)

							defer(() => {
								isFetchingMoreRef.current = false

								setIsFetchingMore(false)
							})

							const lastMessage = messages[messages.length - 1]

							if (!lastMessage) {
								return []
							}

							const moreMessages = await chats.listBefore({
								chat,
								before: lastMessage.sentTimestamp
							})

							return moreMessages.map(withoutInflight)
						})

						if (!result.success) {
							logger.error("chats", "listBefore failed", { error: result.error })
							alerts.error(result.error)

							return
						}

						if (result.data.length === 0) {
							hasMoreRef.current = false

							return
						}

						// A page landing after unmount would otherwise outlive the screen in the store.
						if (!mountedRef.current) {
							return
						}

						useChatsStore.getState().appendOlderMessages(olderMessagesId, chat.uuid, result.data)
					}}
					maintainVisibleContentPosition={{
						disabled: true
					}}
					onScroll={onScroll}
					scrollEventThrottle={16}
					headerComponent={() => {
						return <AnimatedView style={headerStyle} />
					}}
					emptyComponent={() => (
						<View
							className="flex-1"
							style={{
								transform: [
									{
										scaleY: -1
									}
								]
							}}
						>
							{chatMessagesQuery.status === "error" && !chatMessagesQuery.data ? (
								<LoadErrorEmpty
									title={t("could_not_load_messages")}
									onRetry={() => {
										void chatMessagesQuery.refetch()
									}}
								/>
							) : (
								<ListEmpty
									icon="chatbubble-outline"
									title={t("no_messages")}
									description={t("no_messages_description")}
								/>
							)}
						</View>
					)}
				/>
			</View>
			{scrolledUp ? (
				<AnimatedView
					className="absolute bg-transparent"
					style={scrollDownButtonStyle}
				>
					<CrossGlassContainerView className="size-11 items-center justify-center">
						<PressableScale
							hitSlop={10}
							rippleColor="transparent"
							onPress={onScrollToBottom}
						>
							<Ionicons
								name="chevron-down"
								size={22}
								color={textForeground.color}
							/>
						</PressableScale>
					</CrossGlassContainerView>
				</AnimatedView>
			) : null}
		</View>
	)
}

export default Messages
