import {
	useEffect,
	useId,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
	type FocusEvent,
	type KeyboardEvent,
	type ReactNode,
	type Ref,
	type RefObject
} from "react"
import type { Options } from "react-hotkeys-hook"
import { useTranslation } from "react-i18next"
import { singleOrCountKey } from "@/lib/i18n"
import { toast } from "sonner"
import { defaultRangeExtractor, elementScroll, type VirtualizerOptions } from "@tanstack/virtual-core"
import { observeElementOffsetFromAttach, useVirtualList } from "@/lib/virtualList"
import { focusWhenMounted } from "@/lib/focusWhenMounted"
import type { FetchStatus } from "@tanstack/react-query"
import { MoreHorizontalIcon, ArrowDownIcon, AlertCircleIcon, MessagesSquareIcon } from "lucide-react"
import type { Chat, ChatMessage } from "@filen/sdk-rs"
import type { BlockedUsers } from "@filen/shared"
import { useChatMessages, loadOlderChatMessages } from "@/features/chats/queries/chatMessages"
import {
	buildThreadRows,
	toBottomUpRows,
	estimateThreadRowSize,
	isGroupChat,
	countForeignTail,
	countNewTailMessages,
	isScrollNearBottom,
	isScrollNearTop,
	scrollDistanceFromBottom,
	nextScrollAffordanceState,
	nextAnnouncement,
	announcementSubject,
	INITIAL_SCROLL_AFFORDANCE,
	type ThreadAnnouncement,
	type ThreadRow
} from "@/features/chats/components/thread/thread.logic"
import { composeMessageList } from "@/features/chats/lib/sync.logic"
import { useChatsInflightStore } from "@/features/chats/store/useChatsInflight"
import { useChatReplyingToUuid } from "@/features/chats/store/useChatComposer"
import { Composer } from "@/features/chats/components/thread/composer"
import { TypingIndicator } from "@/features/chats/components/thread/typingIndicator"
import { setFocusedChat } from "@/features/chats/lib/focusedChat"
import { flushChatFocusPersist } from "@/features/chats/lib/socketHandlers"
import { dayTimeLabel } from "@/features/chats/components/thread/timeLabel"
import { chatTitle, chatAvatarUrl } from "@/features/chats/lib/sort"
import { useBlockedUsers } from "@/features/contacts/hooks/useBlockedUsers"
import { useRevealedBlockedMessages } from "@/features/chats/store/useRevealedBlockedMessages"
import { markChatRead } from "@/features/chats/lib/actions"
import { chatLastFocus } from "@/features/chats/lib/unread.logic"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { MessageRow } from "@/features/chats/components/thread/messageRow"
import {
	MessageBlockRequestContext,
	useMessageBlockConfirm,
	type MessageActionsHandle
} from "@/features/chats/components/thread/useMessageActions"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { isMessageActionOfflineGated, type MessageActionId } from "@/features/chats/components/thread/messageMenu.logic"
import { useIsOnline } from "@/lib/useIsOnline"
import { useLocalDay } from "@/lib/useNowMinute"
import { isTextField } from "@/lib/domEvents"
import { adjacentMessageIndex, edgeMessageIndex, inChatPane, MESSAGE_FOCUS_SELECTOR } from "@/features/chats/lib/keyboard.logic"
import {
	newestMatchInPage,
	oldestTimestamp,
	stepThreadMatch,
	threadSearchMatches,
	threadSearchNeedle
} from "@/features/chats/components/thread/threadSearch.logic"
import { ThreadSearchBar } from "@/features/chats/components/thread/threadSearchBar"
import { ThreadJumpContext } from "@/features/chats/components/thread/threadJump"
import { ignoredUnderOverlays, useAction } from "@/lib/keymap/useAction"
import { ChatDropdownMenuContent } from "@/features/chats/components/chatMenu"
import { useChatDialogHost } from "@/features/chats/hooks/useChatDialogHost"
import { ChatInfoHost, ChatInfoToggle } from "@/features/chats/components/chatInfoPanel"
import { useAccountQuery } from "@/queries/account"
import { blockingQueryError } from "@/queries/blockingError"
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { UserAvatar } from "@/components/userAvatar"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Kbd } from "@/lib/keymap/kbd"
import { Spinner } from "@/components/ui/spinner"
import { PendingState } from "@/components/pendingState"
import { EmptyMessage } from "@/components/emptyMessage"

// Load older when the user scrolls within this many px of the top.
const TOP_THRESHOLD = 120
// "At bottom" for the scroll-to-bottom affordance and tail-following.
const BOTTOM_THRESHOLD = 80

// The virtualizer's offset axis starts at the thread's bottom edge (thread.logic.ts's column-reverse
// geometry), the vertical twin of what the library does for RTL scrollLeft.
type ThreadVirtualizerOptions = VirtualizerOptions<HTMLDivElement, HTMLDivElement>

const observeOffsetFromBottom: ThreadVirtualizerOptions["observeElementOffset"] = (instance, callback) =>
	observeElementOffsetFromAttach(instance, (scrollTop, isScrolling) => {
		callback(scrollDistanceFromBottom(scrollTop), isScrolling)
	})

const scrollToOffsetFromBottom: ThreadVirtualizerOptions["scrollToFn"] = (offset, options, instance) => {
	elementScroll(0 - (offset + (options.adjustments ?? 0)), { ...options, adjustments: 0 }, instance)
}

// A rule with the label centred on it, above the first message of each day and of each stretch after a
// quiet hour: the day in words when it is today or yesterday, the full date otherwise, and the clock time
// of the message it heads.
function TimeHeader({ timestamp }: { timestamp: bigint }) {
	const { t } = useTranslation("chats")
	const today = useLocalDay()

	return (
		<div className="flex items-center gap-2 px-4 pt-3 pb-1">
			<span className="h-px flex-1 bg-border" />
			<span className="min-w-0 truncate text-xs leading-4 font-medium text-muted-foreground">
				{dayTimeLabel(t, timestamp, today)}
			</span>
			<span className="h-px flex-1 bg-border" />
		</div>
	)
}

// The "New" divider — old-web's NewDivider, one-time-guarded placement (thread.logic.ts's buildThreadRows)
// AND click-to-mark-read (old-web: clicking it emits chatMarkAsRead). The chat's own lastFocus advancing
// on success removes this row on the next render — never dismissed locally, always server-driven.
function UnreadDivider({ chat }: { chat: Chat }) {
	const { t } = useTranslation("chats")
	const [pending, setPending] = useState(false)

	async function handleClick(): Promise<void> {
		if (pending) {
			return
		}

		setPending(true)
		const outcome = await markChatRead(chat)
		setPending(false)

		if (outcome.status === "error") {
			toast.error(errorLabel(outcome.dto))
		}
	}

	return (
		<div className="px-4 py-2">
			<Tooltip>
				<TooltipTrigger
					render={
						<button
							type="button"
							disabled={pending}
							// The visible pill only says "New"; the name and tooltip also say what activating it does.
							aria-label={t("chatUnreadDividerMarkRead")}
							onClick={() => {
								void handleClick()
							}}
							className="flex w-full items-center gap-2 rounded-full focus-ring outline-none disabled:opacity-60"
						>
							<span className="h-px flex-1 bg-destructive/40" />
							{/* text-primary-foreground, not text-white: white on destructive computes 2.89:1 in dark. */}
							<span className="shrink-0 rounded-full bg-destructive px-2 py-0.5 text-[11px] leading-4 font-medium text-primary-foreground">
								{t("chatUnreadDivider")}
							</span>
							<span className="h-px flex-1 bg-destructive/40" />
						</button>
					}
				/>
				<TooltipContent>
					{t("chatUnreadDividerMarkRead")}
					<Kbd action="chats.markRead" />
				</TooltipContent>
			</Tooltip>
		</div>
	)
}

// A row of its own, so a range change that keeps the row hands back its cached element and React skips the unchanged
// row subtree.
function ThreadRowContent({
	row,
	chat,
	currentUserId,
	ownAvatarUrl,
	blocked,
	active,
	actionsRef,
	replying,
	searchNeedle,
	searchCurrent,
	flash
}: {
	row: ThreadRow
	chat: Chat
	currentUserId: bigint | undefined
	ownAvatarUrl: string | undefined
	blocked: BlockedUsers
	active: boolean
	actionsRef: RefObject<MessageActionsHandle | null> | null
	replying: boolean
	searchNeedle: string | undefined
	searchCurrent: boolean
	flash: boolean
}) {
	if (row.kind === "time") {
		return <TimeHeader timestamp={row.timestamp} />
	}

	if (row.kind === "unread") {
		return <UnreadDivider chat={chat} />
	}

	return (
		<MessageRow
			chat={chat}
			message={row.message}
			runStart={row.runStart}
			currentUserId={currentUserId}
			ownAvatarUrl={ownAvatarUrl}
			blocked={blocked}
			active={active}
			actionsRef={actionsRef}
			replying={replying}
			searchNeedle={searchNeedle}
			searchCurrent={searchCurrent}
			flash={flash}
		/>
	)
}

// The thread's message keys (keymap.ts chats.message.*) act on the focused message only: its focus target is the
// key's own target, and no dialog or menu is open over it.
const ON_FOCUSED_MESSAGE: Options = {
	ignoreEventWhen: event =>
		ignoredUnderOverlays(event) || !(event.target instanceof Element) || !event.target.matches(MESSAGE_FOCUS_SELECTOR)
}

// Home and End act anywhere in the thread (the scroller or a message in it), never in the message field below it.
function inThread(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest("[data-chat-thread]") !== null
}

const IN_THREAD: Options = {
	ignoreEventWhen: event => ignoredUnderOverlays(event) || !inThread(event.target)
}

// The conversation's search key acts anywhere in its pane, its fields included (the message field, the search box).
const IN_CHAT_PANE: Options = {
	ignoreEventWhen: event => ignoredUnderOverlays(event) || !inChatPane(event.target),
	enableOnFormTags: ["option", "input", "textarea"]
}

// "Search older messages" and a reply quote's jump page older history in until they find what they look for, at most
// this many pages per press.
const SEARCH_OLDER_PAGES = 5
const JUMP_PAGES = 10
// How long a message a reply quote jumped to stays highlighted.
const FLASH_MS = 1600

// An older page of history, or why there is none: its load failed.
type OlderPage = readonly ChatMessage[] | "failed"

// Focusing a row the virtualizer has only just been asked to mount can take a frame or two (scroll, then measure).
const FOCUS_ATTEMPTS = 3

// Floating scroll-to-bottom pill — appears once the user has scrolled up AND at least one message has
// landed below the viewport since (thread.logic.ts's nextScrollAffordanceState). Click scrolls to bottom;
// the resulting scroll event clears it via the same reducer (no separate "dismiss" path).
function ScrollToBottomFab({ count, onClick }: { count: number; onClick: (pill: HTMLButtonElement) => void }) {
	const { t } = useTranslation("chats")

	return (
		<button
			type="button"
			onClick={event => {
				onClick(event.currentTarget)
			}}
			aria-label={t("chatScrollToBottom", { count })}
			className="absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-md"
		>
			<ArrowDownIcon className="size-3.5" />
			{t("chatNewMessagesCount", { count })}
		</button>
	)
}

export interface ThreadListHandle {
	// An own send snaps the view back to the newest message once its bubble lands (mobile parity).
	followOwnSend: () => void
}

interface ThreadListProps {
	ref: Ref<ThreadListHandle>
	chat: Chat
	// The thread header's title, which names the scroller for assistive tech.
	labelledBy: string
	// Ascending, as composed for the composer; `rows` is the same list bottom-up.
	messages: readonly ChatMessage[]
	// `messages` without the own sends still queued or failed: what arrivals are counted over.
	confirmedMessages: readonly ChatMessage[]
	rows: readonly ThreadRow[]
	// The message rows' keys, and the newest one's (the roving focus's default), derived with the rows.
	messageKeys: ReadonlySet<string>
	newestMessageKey: string | null
	isPending: boolean
	// The messages query's, so a pending thread that waits for the connection says so.
	fetchStatus: FetchStatus
	// Only an error with nothing to show: a failed background refetch keeps the cached rows up.
	isError: boolean
	onRetry: () => void
	currentUserId: bigint | undefined
	ownAvatarUrl: string | undefined
	blocked: BlockedUsers
}

// The scrolling half of the thread, remounted per conversation (MessageThread keys it) so no pagination,
// virtualizer or in-flight load-older state can carry from one chat into the next.
//
// Inverted like mobile's list, through the browser instead of a transform: the scroller is
// `flex-direction: column-reverse`, so its scroll origin is the bottom edge. It opens at the newest
// message with no scroll write, older pages and rows measuring in above the viewport never move what is
// on screen, rows growing at the bottom while the reader sits there stay pinned, and the composer growing
// shrinks the viewport from the top. The virtualizer runs on that same bottom-origin axis with rows
// bottom-up, so as the reader scrolls into history new rows measure in above the viewport and need no
// compensation. Rows are still emitted oldest-first so DOM, focus and reading order match the screen.
function ThreadList({
	ref,
	chat,
	labelledBy,
	messages,
	confirmedMessages,
	rows,
	messageKeys,
	newestMessageKey,
	isPending,
	fetchStatus,
	isError,
	onRetry,
	currentUserId,
	ownAvatarUrl,
	blocked
}: ThreadListProps) {
	const { t } = useTranslation(["chats", "common"])
	const isOnline = useIsOnline()
	// The roving message: the last one focused while it is still in the thread, else the newest.
	const [focusKey, setFocusKey] = useState<string | null>(null)
	const activeKey = focusKey !== null && messageKeys.has(focusKey) ? focusKey : newestMessageKey
	// The message the composer is replying to, read once here: its row wears the hover highlight.
	const replyingUuid = useChatReplyingToUuid(chat.uuid)
	// The active row's action model, published by the row itself (messageRow.tsx).
	const activeActionsRef = useRef<MessageActionsHandle | null>(null)
	const scrollRef = useRef<HTMLDivElement | null>(null)
	const [loadingOlder, setLoadingOlder] = useState(false)
	// The older page in flight, which a second caller joins instead of starting another.
	const olderPageRef = useRef<Promise<OlderPage> | null>(null)
	// The last older page failed: the notice at the top offers a retry, and scrolling no longer retries on its own.
	const [olderFailed, setOlderFailed] = useState(false)
	// Where history starts: the cursor whose older page came back empty. A cursor rather than a flag, as a resync that
	// drops the older messages leaves history to load again above it. The ref is for the paging loop, whose closure
	// outlives the render.
	const [historyStart, setHistoryStart] = useState<bigint | null>(null)
	const historyStartRef = useRef<bigint | null>(null)
	const oldestLoaded = messages[0]
	const historyLoaded = historyStart !== null && oldestLoaded !== undefined && oldestLoaded.sentTimestamp <= historyStart
	const lastCursorRef = useRef<bigint | null>(null)
	// Bumped by a new jump and on unmount: a paging run started under an earlier value stops, with no outcome.
	const pagingRunRef = useRef(0)
	// The scroll-to-bottom pill's derived state (thread.logic.ts's pure reducer). `atBottom` doubles as
	// "following the tail": it drives the virtualizer's anchoring and the snap below.
	const [affordance, setAffordance] = useState(INITIAL_SCROLL_AFFORDANCE)
	const [announcement, setAnnouncement] = useState<ThreadAnnouncement | null>(null)
	// Full previous snapshot (not just `.length`) — countNewTailMessages needs the actual last message to
	// tell a tail arrival from a head prepend; length alone can't.
	const prevMessagesRef = useRef<readonly ChatMessage[]>([])
	const newestKey = rows[0]?.key
	const prevNewestKeyRef = useRef(newestKey)
	// The row holding keyboard focus stays mounted however far the thread scrolls: unmounting it would drop
	// focus to the body, and with it the keyboard's scroll target. Left set when focus moves out of the
	// thread, which costs one mounted row until focus next lands inside.
	const focusedRowRef = useRef<{ key: string; index: number } | null>(null)
	// The rows of the last commit, for work that finishes after a page of history has rendered in.
	const rowsRef = useRef(rows)
	// In-thread search over the loaded messages (threadSearch.logic.ts).
	const [searchOpen, setSearchOpen] = useState(false)
	const [searchQuery, setSearchQuery] = useState("")
	// The match the search is on; null follows the newest one.
	const [searchCurrentUuid, setSearchCurrentUuid] = useState<string | null>(null)
	const [searchingOlder, setSearchingOlder] = useState(false)
	const searchInputRef = useRef<HTMLInputElement | null>(null)
	const revealed = useRevealedBlockedMessages(state => state.revealed)
	// The message a reply quote just jumped to.
	const [flashUuid, setFlashUuid] = useState<string | null>(null)
	const needle = searchOpen ? threadSearchNeedle(searchQuery) : ""
	// The live needle, for a search of older history that finishes after it changed.
	const needleRef = useRef(needle)
	const matches = threadSearchMatches(messages, needle, blocked, revealed)
	const matchSet = new Set(matches)
	const currentMatch = searchCurrentUuid === null ? (matches[0] ?? null) : matchSet.has(searchCurrentUuid) ? searchCurrentUuid : null
	const matchPosition = currentMatch === null ? 0 : matches.indexOf(currentMatch) + 1

	const list = useVirtualList<HTMLDivElement, HTMLDivElement>({
		count: rows.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: index => estimateThreadRowSize(rows[index], blocked),
		overscan: 8,
		getItemKey: index => rows[index]?.key ?? index,
		rangeExtractor: range => {
			const indexes = defaultRangeExtractor(range)
			const focused = focusedRowRef.current

			if (focused === null) {
				return indexes
			}

			// Rows shift by one per arrival, so the index taken at focus time is only a first guess.
			const index = rows[focused.index]?.key === focused.key ? focused.index : rows.findIndex(row => row.key === focused.key)
			const first = indexes[0]
			const last = indexes.at(-1)

			if (index === -1 || first === undefined || last === undefined || (index >= first && index <= last)) {
				return indexes
			}

			focused.index = index

			return index < first ? [index, ...indexes] : [...indexes, index]
		},
		observeElementOffset: observeOffsetFromBottom,
		scrollToFn: scrollToOffsetFromBottom,
		// Following the tail, a new message simply enters at offset 0. Scrolled up, the library keeps the row
		// under the reader's eye in place when rows are inserted or removed below it.
		anchorTo: affordance.atBottom ? "start" : "end"
	})

	useLayoutEffect(() => {
		rowsRef.current = rows
		needleRef.current = needle
	})

	useEffect(
		() => () => {
			pagingRunRef.current += 1
		},
		[]
	)

	// Brings the search's current match into view; focus stays in the search box.
	useEffect(() => {
		if (currentMatch === null) {
			return
		}

		const index = rowsRef.current.findIndex(row => row.key === currentMatch)

		if (index !== -1) {
			list.handle.scrollToIndex(index, { align: "center" })
		}
	}, [currentMatch, list.handle])

	useEffect(() => {
		if (flashUuid === null) {
			return
		}

		const timer = setTimeout(() => {
			setFlashUuid(null)
		}, FLASH_MS)

		return () => {
			clearTimeout(timer)
		}
	}, [flashUuid])

	useImperativeHandle(
		ref,
		() => ({
			followOwnSend: () => {
				setAffordance(INITIAL_SCROLL_AFFORDANCE)
			}
		}),
		[]
	)

	// Grow the pill's count when messages land at the TAIL while the user is scrolled up (thread.logic.ts's
	// reducer no-ops this while at bottom). Keyed off countNewTailMessages, not raw length growth: a
	// loadOlderChatMessages prepend also grows the list, and that must NOT inflate this count.
	useEffect(() => {
		const newTailCount = countNewTailMessages(prevMessagesRef.current, confirmedMessages)
		prevMessagesRef.current = confirmedMessages

		if (newTailCount <= 0) {
			return
		}

		// Whole-batch derivation (thread.logic.ts): a refetch can land several messages from several senders
		// in one write, and self/blocked senders are dropped from both the count and the name there.
		const subject = announcementSubject(confirmedMessages, newTailCount, currentUserId, blocked)

		if (subject !== null) {
			setAnnouncement(prev => nextAnnouncement(prev, subject.count, subject.name))
		}

		const pillCount = countForeignTail(confirmedMessages, newTailCount, currentUserId)

		setAffordance(prev => nextScrollAffordanceState(prev, { kind: "messagesArrived", count: pillCount }))
	}, [confirmedMessages, currentUserId, blocked])

	// A reader who is following but sits a few px above the bottom (or an own send from anywhere) would
	// otherwise keep the new message just out of view. At offset 0 the layout already shows it, so the
	// usual arrival writes nothing. Gated on the newest row changing, never on `atBottom` flipping, so
	// scrolling back near the bottom is not yanked.
	useLayoutEffect(() => {
		if (prevNewestKeyRef.current === newestKey) {
			return
		}

		prevNewestKeyRef.current = newestKey

		const el = scrollRef.current

		if (el !== null && affordance.atBottom && el.scrollTop !== 0) {
			el.scrollTop = 0
		}
	}, [newestKey, affordance.atBottom])

	function scrollToBottom(pill: HTMLButtonElement): void {
		const el = scrollRef.current

		if (el === null) {
			return
		}

		// The pill unmounts once the view reaches the bottom; focus it held moves to the thread, not the body.
		if (document.activeElement === pill) {
			el.focus({ preventScroll: true })
		}

		el.scrollTop = 0
	}

	// Focuses the message at `index`, scrolling it in first when the virtualizer has not mounted it.
	function focusMessageAt(index: number): void {
		const key = rowsRef.current[index]?.key

		if (key === undefined) {
			return
		}

		setFocusKey(key)

		const target = () => scrollRef.current?.querySelector<HTMLElement>(`[data-index="${String(index)}"] ${MESSAGE_FOCUS_SELECTOR}`)

		if ((target() ?? null) === null) {
			list.handle.scrollToIndex(index, { align: "auto" })
		}

		focusWhenMounted(list.handle, target, FOCUS_ATTEMPTS - 1)
	}

	// ↑/↓ on a focused message move to the next message, the list's own cursor keys (drive's listbox convention: not
	// remappable commands). Keys from a portaled menu or dialog opened by a row bubble here through React, but are not
	// the thread's.
	function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
		const target = event.target

		if (
			(event.key !== "ArrowUp" && event.key !== "ArrowDown") ||
			event.defaultPrevented ||
			event.altKey ||
			event.ctrlKey ||
			event.metaKey ||
			event.shiftKey ||
			!(target instanceof HTMLElement) ||
			!event.currentTarget.contains(target) ||
			!target.matches(MESSAGE_FOCUS_SELECTOR)
		) {
			return
		}

		const row = target.closest<HTMLElement>("[data-index]")
		const index = row === null ? -1 : Number(row.dataset["index"])

		if (index === -1) {
			return
		}

		event.preventDefault()

		// Rows are bottom-up: older is a higher index.
		const next = adjacentMessageIndex(rows, index, event.key === "ArrowUp" ? 1 : -1)

		if (next !== -1) {
			focusMessageAt(next)
		}
	}

	function handleFocus(event: FocusEvent<HTMLDivElement>): void {
		const el = event.currentTarget
		const target = event.target

		if (!el.contains(target)) {
			return
		}

		const row = target === el ? null : target.closest<HTMLElement>("[data-index]")
		const index = row === null ? -1 : Number(row.dataset["index"])
		const key = rows[index]?.key

		focusedRowRef.current = key === undefined ? null : { key, index }

		if (key !== undefined && messageKeys.has(key)) {
			setFocusKey(key)
		}
	}

	// Home and End jump instead of animating: rows measuring in during the browser's animated scroll change the
	// scroller's size, which cancels it part way in Chromium. From a focused message, they move focus to the newest or
	// oldest loaded one.
	function jumpTo(newest: boolean, event: globalThis.KeyboardEvent): void {
		const el = scrollRef.current

		if (el === null) {
			return
		}

		event.preventDefault()

		if (event.target instanceof Element && event.target.matches(MESSAGE_FOCUS_SELECTOR)) {
			const index = edgeMessageIndex(rows, newest)

			if (index !== -1) {
				focusMessageAt(index)
			}

			return
		}

		el.scrollTop = newest ? 0 : 0 - el.scrollHeight
	}

	// Defs in features/chats/lib/keymap.ts.
	useAction(
		"chats.jumpToLatest",
		event => {
			jumpTo(true, event)
		},
		IN_THREAD,
		[rows]
	)

	useAction(
		"chats.jumpToOldest",
		event => {
			jumpTo(false, event)
		},
		IN_THREAD,
		[rows]
	)

	// A key whose entry offline disables is off with it, so the palette does not offer it either.
	function messageKeyOptions(id: MessageActionId): Options {
		return { ...ON_FOCUSED_MESSAGE, enabled: isOnline || !isMessageActionOfflineGated(id) }
	}

	// Runs one of the focused message's actions through its own action model, so a key is gated exactly like the menu
	// entry: absent or offline-disabled means nothing happens.
	function runMessageAction(id: MessageActionId, event: globalThis.KeyboardEvent): void {
		const actions = activeActionsRef.current
		const descriptor = actions?.descriptors.find(entry => entry.id === id && entry.enabled !== false)

		if (actions === null || descriptor === undefined) {
			return
		}

		event.preventDefault()
		actions.runAction(descriptor)
	}

	useAction(
		"chats.message.reply",
		event => {
			runMessageAction("reply", event)
		},
		ON_FOCUSED_MESSAGE
	)

	useAction(
		"chats.message.edit",
		event => {
			runMessageAction("edit", event)
		},
		messageKeyOptions("edit")
	)

	// A text selection keeps the browser's own copy.
	useAction(
		"chats.message.copy",
		event => {
			if (document.getSelection()?.isCollapsed === false) {
				return
			}

			runMessageAction("copy", event)
		},
		ON_FOCUSED_MESSAGE
	)

	useAction(
		"chats.message.delete",
		event => {
			runMessageAction("delete", event)
		},
		messageKeyOptions("delete")
	)

	useAction(
		"chats.message.retry",
		event => {
			runMessageAction("retry", event)
		},
		ON_FOCUSED_MESSAGE
	)

	useAction(
		"chats.message.remove",
		event => {
			runMessageAction("remove", event)
		},
		ON_FOCUSED_MESSAGE
	)

	// Opens the message's menu over its row, as the context-menu key does. preventDefault first: on Windows and
	// Linux the browser would otherwise open its own on Shift+F10 too.
	useAction(
		"chats.message.menu",
		event => {
			const target = event.target

			if (!(target instanceof HTMLElement) || activeActionsRef.current === null) {
				return
			}

			event.preventDefault()

			const rect = target.getBoundingClientRect()

			target.dispatchEvent(
				new MouseEvent("contextmenu", {
					bubbles: true,
					cancelable: true,
					clientX: rect.left + rect.width / 2,
					clientY: rect.top + rect.height / 2
				})
			)
		},
		ON_FOCUSED_MESSAGE
	)

	// One older page before `before`, or the one already loading. An empty page once `before` is where history starts.
	function loadOlderPage(before: bigint): Promise<OlderPage> {
		if (historyStartRef.current !== null && before <= historyStartRef.current) {
			return Promise.resolve([])
		}

		if (olderPageRef.current !== null) {
			return olderPageRef.current
		}

		lastCursorRef.current = before
		setLoadingOlder(true)
		setOlderFailed(false)

		const load = async (): Promise<OlderPage> => {
			let page: OlderPage

			try {
				page = await loadOlderChatMessages(chat, before)
			} catch {
				page = "failed"
			}

			olderPageRef.current = null
			setLoadingOlder(false)

			if (page === "failed") {
				// Released, so a retry may ask for the same page again.
				lastCursorRef.current = null
				setOlderFailed(true)
			} else if (page.length === 0) {
				historyStartRef.current = before
				setHistoryStart(before)
			}

			return page
		}

		olderPageRef.current = load()

		return olderPageRef.current
	}

	// Pages in the history before the oldest loaded message: on scrolling near the top, or from the failure notice's
	// retry. A scroll never retries a failed page on its own.
	async function loadOlder(retry: boolean): Promise<void> {
		const oldest = messages[0]

		// Same oldest cursor as the last attempt → no distinct older history to pull; stop retriggering.
		if (oldest === undefined || (!retry && (olderFailed || lastCursorRef.current === oldest.sentTimestamp))) {
			return
		}

		await loadOlderPage(oldest.sentTimestamp)
	}

	// Pages older history in until `found` accepts a page, history ends or `maxPages` pages have loaded. "cancelled" once
	// `run` is no longer the current one (pagingRunRef).
	async function pageOlderUntil(
		found: (page: readonly ChatMessage[]) => boolean,
		maxPages: number,
		run: number
	): Promise<"found" | "notFound" | "failed" | "cancelled"> {
		let cursor = messages[0]?.sentTimestamp

		for (let pages = 0; pages < maxPages && cursor !== undefined; pages++) {
			const page = await loadOlderPage(cursor)

			if (pagingRunRef.current !== run) {
				return "cancelled"
			}

			if (page === "failed") {
				return "failed"
			}

			if (found(page)) {
				return "found"
			}

			cursor = oldestTimestamp(page)
		}

		return "notFound"
	}

	// Moves to a loaded message and highlights it briefly, focusing it with `focus`. False when it is not loaded.
	function revealMessage(uuid: string, focus: boolean): boolean {
		const index = rowsRef.current.findIndex(row => row.key === uuid)

		if (index === -1) {
			return false
		}

		if (focus) {
			focusMessageAt(index)
		} else {
			list.handle.scrollToIndex(index, { align: "center" })
		}

		setFlashUuid(uuid)

		return true
	}

	// A reply quote's click: the quoted message, paging older history in toward it when it is not loaded yet. A page
	// that fails shows the notice at the top instead. A text field the reader moved to while the pages loaded keeps the
	// focus: their next keys would otherwise act on the message.
	async function jumpToMessage(uuid: string): Promise<void> {
		const run = pagingRunRef.current + 1

		pagingRunRef.current = run

		if (revealMessage(uuid, true)) {
			return
		}

		const outcome = await pageOlderUntil(page => page.some(entry => entry.uuid === uuid), JUMP_PAGES, run)

		if (outcome === "failed" || outcome === "cancelled") {
			return
		}

		if (outcome === "notFound") {
			toast.error(t("chatReplyJumpNotFound"))

			return
		}

		// The page renders in on a later frame.
		const attempt = (left: number): void => {
			if (pagingRunRef.current === run && !revealMessage(uuid, !isTextField(document.activeElement)) && left > 1) {
				requestAnimationFrame(() => {
					attempt(left - 1)
				})
			}
		}

		requestAnimationFrame(() => {
			attempt(FOCUS_ATTEMPTS * 2)
		})
	}

	// Stable for the rows' context, so a quote never re-renders with the thread; runs the latest jumpToMessage.
	const jumpRef = useRef(jumpToMessage)

	useLayoutEffect(() => {
		jumpRef.current = jumpToMessage
	})

	const [jump] = useState(() => (uuid: string) => {
		void jumpRef.current(uuid)
	})

	function closeSearch(): void {
		setSearchOpen(false)
		setSearchQuery("")
		setSearchCurrentUuid(null)

		// Focus lands on the match the search was on, else back on the thread.
		const index = currentMatch === null ? -1 : rows.findIndex(row => row.key === currentMatch)

		if (index !== -1) {
			focusMessageAt(index)
		} else {
			scrollRef.current?.focus({ preventScroll: true })
		}
	}

	// Pages older history in until a page holds a match, and moves the search to the newest one there. Stops without
	// one once the query changed or the search closed.
	async function searchOlder(): Promise<void> {
		if (searchingOlder || needle.length === 0) {
			return
		}

		setSearchingOlder(true)

		const hit: { message?: ChatMessage | undefined } = {}

		await pageOlderUntil(
			page => {
				if (needleRef.current !== needle) {
					return true
				}

				hit.message = newestMatchInPage(page, needle, blocked)

				return hit.message !== undefined
			},
			SEARCH_OLDER_PAGES,
			pagingRunRef.current
		)

		setSearchingOlder(false)

		if (hit.message !== undefined && needleRef.current === needle) {
			setSearchCurrentUuid(hit.message.uuid)
		}
	}

	useAction(
		"chats.threadSearch",
		event => {
			event.preventDefault()

			if (searchOpen) {
				searchInputRef.current?.focus()
				searchInputRef.current?.select()

				return
			}

			setSearchOpen(true)
		},
		IN_CHAT_PANE
	)

	// Recomputes bottom-proximity on every scroll (the reducer returns `prev` unchanged for a redundant
	// event, so a scroll that changes nothing costs no render), and pages in older history near the top.
	function handleScroll(): void {
		const el = scrollRef.current

		if (el === null) {
			return
		}

		const atBottom = isScrollNearBottom(el.scrollTop, BOTTOM_THRESHOLD)

		setAffordance(prev => nextScrollAffordanceState(prev, { kind: "scroll", atBottom }))

		if (isScrollNearTop(el.scrollTop, el.scrollHeight, el.clientHeight, TOP_THRESHOLD)) {
			void loadOlder(false)
		}
	}

	function renderList(): ReactNode {
		if (isPending) {
			return (
				<PendingState
					fetchStatus={fetchStatus}
					size="lg"
				/>
			)
		}

		if (isError) {
			return (
				<EmptyMessage
					icon={AlertCircleIcon}
					title={t("chatThreadLoadError")}
				>
					<Button
						variant="outline"
						onClick={onRetry}
					>
						{t("common:tryAgain")}
					</Button>
				</EmptyMessage>
			)
		}

		if (rows.length === 0) {
			return (
				<>
					<EmptyMessage
						icon={MessagesSquareIcon}
						title={t("chatThreadEmpty")}
					/>
				</>
			)
		}

		// overflow-anchor off: the virtualizer is the only thing that compensates the offset, so the
		// browser's own scroll anchoring must not correct the same change a second time.
		//
		// Focusable so a click anywhere in the thread focuses it, making it the keyboard's scroll target.
		// Without that the target is the clicked node: Firefox finds none in the rows' user-select: none, and
		// WebKit loses it once the virtualizer unmounts the clicked row.
		return (
			<div
				ref={scrollRef}
				data-chat-thread=""
				role="region"
				aria-labelledby={labelledBy}
				tabIndex={0}
				onScroll={handleScroll}
				onKeyDown={handleKeyDown}
				onFocus={handleFocus}
				className="flex flex-1 scrollbar-gutter-stable flex-col-reverse overflow-y-auto focus-ring-row outline-none [overflow-anchor:none] focus-visible:ring-inset"
			>
				{/* First in the DOM, like it is on screen: order-1 lifts it above the rows in a column-reverse
				    box, and appearing there cannot move the bottom-anchored rows. */}
				{loadingOlder ? (
					<div className="order-1 flex shrink-0 items-center justify-center py-2">
						<Spinner
							className="size-4 text-muted-foreground"
							aria-label={t("chatLoadingOlder")}
						/>
					</div>
				) : olderFailed ? (
					<div className="order-1 flex shrink-0 items-center justify-center gap-1.5 py-2 text-xs text-muted-foreground">
						<AlertCircleIcon
							aria-hidden="true"
							className="size-3.5 shrink-0 text-destructive"
						/>
						<span role="status">{t("chatLoadOlderFailed")}</span>
						<span aria-hidden="true">·</span>
						<Button
							variant="link"
							size="xs"
							className="h-auto px-0"
							onClick={() => {
								void loadOlder(true)
							}}
						>
							{t("chatLoadOlderRetry")}
						</Button>
					</div>
				) : null}
				<div
					className="relative w-full shrink-0"
					style={{ height: list.totalSize }}
				>
					{list.virtualItems.toReversed().map(virtualRow => {
						const row = rows[virtualRow.index]

						if (row === undefined) {
							return null
						}

						return (
							<div
								key={virtualRow.key}
								data-index={virtualRow.index}
								ref={list.handle.measureElement}
								className="absolute bottom-0 left-0 w-full"
								style={{ transform: `translateY(${String(0 - virtualRow.start)}px)` }}
							>
								<ThreadRowContent
									row={row}
									chat={chat}
									currentUserId={currentUserId}
									ownAvatarUrl={ownAvatarUrl}
									blocked={blocked}
									active={row.key === activeKey}
									actionsRef={row.key === activeKey ? activeActionsRef : null}
									replying={row.kind === "message" && row.message.uuid === replyingUuid}
									searchNeedle={matchSet.has(row.key) ? needle : undefined}
									searchCurrent={row.key === currentMatch}
									flash={row.key === flashUuid}
								/>
							</div>
						)
					})}
				</div>
				{/* Space under the newest row, last in the DOM: -order-1 puts it at the bottom of the column-reverse box. */}
				<div className="-order-1 shrink-0 pb-3" />
			</div>
		)
	}

	const showScrollToBottomFab = !affordance.atBottom && affordance.unseenCount > 0

	return (
		<ThreadJumpContext value={jump}>
			{searchOpen ? (
				<ThreadSearchBar
					inputRef={searchInputRef}
					query={searchQuery}
					onQueryChange={query => {
						setSearchQuery(query)
						setSearchCurrentUuid(null)
					}}
					position={matchPosition}
					total={matches.length}
					onNext={() => {
						setSearchCurrentUuid(stepThreadMatch(matches, currentMatch, 1))
					}}
					onPrevious={() => {
						setSearchCurrentUuid(stepThreadMatch(matches, currentMatch, -1))
					}}
					onClose={closeSearch}
					canSearchOlder={!historyLoaded}
					searchingOlder={searchingOlder}
					onSearchOlder={() => {
						void searchOlder()
					}}
				/>
			) : null}
			<div className="relative flex min-h-0 flex-1 flex-col">
				{renderList()}
				{showScrollToBottomFab ? (
					<ScrollToBottomFab
						count={affordance.unseenCount}
						onClick={scrollToBottom}
					/>
				) : null}
			</div>
			{/* Arrival announcements. The stable role="log" container with a KEYED inner span is what makes a
			repeat arrival from the same sender re-announce: the child is removed and re-inserted, which is
			the additions semantics role="log" defines — a bare changing text node with an identical string
			would be skipped. The TypingIndicator above the composer is also aria-live="polite"; two polite
			regions interleave in the AT queue by design, neither preempts. */}
			<div
				role="log"
				aria-live="polite"
				className="sr-only"
			>
				{announcement !== null ? (
					<span key={announcement.seq}>
						{announcement.name !== null
							? t(singleOrCountKey(announcement.count, "chatNewMessageAnnouncementSingle", "chatNewMessageAnnouncement"), {
									count: announcement.count,
									name: announcement.name
								})
							: t("chatNewMessagesMixedAnnouncement", { count: announcement.count })}
					</span>
				) : null}
			</div>
		</ThreadJumpContext>
	)
}

// Conversation thread (message runs): header, the bottom-anchored message list (ThreadList), the typing line and the
// composer. Scrolling to the top loads one older page via loadOlderChatMessages. The
// composer routes every send through the outbox; an own send jumps the view back to the bottom. The
// header's ⋯ trigger hosts the conversation menu (rename/mute/participants/leave/delete + the explicit
// "mark as read" entry) — one of two places markChatRead is wired (chatMenu.tsx's row context menu is the
// other): never auto-fired on mount — old-web's explicit-mark model, not mobile's own screen-open trigger.
// Messages that arrive while the thread is open and visible are read as they land: the socket handler
// advances lastFocus and persists it (debounced), see flushChatFocusPersist.
export function MessageThread({ chat }: { chat: Chat }) {
	const { t } = useTranslation(["chats", "common", "contacts"])
	const chatUuid = chat.uuid
	const accountQuery = useAccountQuery()
	const currentUserId = accountQuery.data?.id
	const messagesQuery = useChatMessages(chatUuid)
	// Enabled, deliberately: every blocked-dependent surface in the thread (row tombstone, reply-reference
	// redaction, unread-divider suppression, the live-region gate) reads this one value, so thread
	// correctness must not depend on the sidebar happening to be mounted alongside it. Costs one extra
	// observer on a query key the sidebar already holds — TanStack dedupes the fetch. Do not set it false.
	const blocked = useBlockedUsers(true)
	// Select the raw outbox maps (stable references — only change on a store write, so no getSnapshot
	// churn) and derive this chat's pending/failed entries in render; the composed list re-injects them
	// on top of the confirmed message cache so a query refetch never drops an in-flight/failed bubble.
	const inflightMessagesMap = useChatsInflightStore(state => state.inflightMessages)
	const inflightErrorsMap = useChatsInflightStore(state => state.inflightErrors)
	const queuedMessages = inflightMessagesMap[chatUuid]?.messages ?? []
	const failedMessages = Object.values(inflightErrorsMap)
		.filter(entry => entry.message.chat === chatUuid)
		.map(entry => entry.message)
	const messages = composeMessageList({
		queryMessages: messagesQuery.data ?? [],
		inflightMessages: queuedMessages,
		failedMessages
	})
	// uuids of uncommitted optimistic entries (queued or failed) — their uuid IS their inflightId, so the
	// composer excludes them from the ArrowUp-edit target (an uncommitted send has no server uuid to edit).
	const nonConfirmedUuids = new Set<string>([...queuedMessages, ...failedMessages].map(message => message.uuid))
	const confirmedMessages = nonConfirmedUuids.size === 0 ? messages : messages.filter(message => !nonConfirmedUuids.has(message.uuid))
	const dialogHost = useChatDialogHost()
	const blockConfirm = useMessageBlockConfirm()
	const threadListRef = useRef<ThreadListHandle | null>(null)
	const titleId = useId()

	// Built here rather than in ThreadList: this component is compiled, so the rows are only rebuilt when
	// the messages change, not on every list re-render while scrolling.
	const rows = toBottomUpRows(
		buildThreadRows(messages, currentUserId !== undefined ? { lastFocus: chatLastFocus(chat), currentUserId, blocked } : undefined)
	)
	const messageKeys = new Set<string>()

	for (const row of rows) {
		if (row.kind === "message") {
			messageKeys.add(row.key)
		}
	}

	const newestMessageIndex = edgeMessageIndex(rows, true)
	const newestMessageKey = newestMessageIndex === -1 ? null : (rows[newestMessageIndex]?.key ?? null)

	// Revealed blocked messages reset per conversation, so re-entering one re-hides them.
	useEffect(() => {
		useRevealedBlockedMessages.getState().clear()
	}, [chatUuid])

	// Track the open conversation OUTSIDE React so the socket handlers can gate derived-unread: a foreign
	// message landing in the chat the user is looking at must not flip it unread. Cleared on unmount /
	// chat change, which also sends the read position a message read here is still waiting to persist.
	useEffect(() => {
		setFocusedChat(chatUuid)

		return () => {
			setFocusedChat(null)
			flushChatFocusPersist(chatUuid)
		}
	}, [chatUuid])

	const headerTitle = chatTitle(chat, currentUserId, t("chatUndecryptable"), t("chatJustYou"))
	const headerAvatarUrl = chatAvatarUrl(chat, currentUserId)
	const participantCount = chat.participants.length
	const group = isGroupChat(participantCount)

	return (
		<div
			data-chat-pane=""
			className="flex min-h-0 flex-1 flex-col"
		>
			<header className="flex h-12 shrink-0 items-center gap-2.5 pr-3 pl-4 app-region-chrome">
				<UserAvatar
					src={headerAvatarUrl}
					name={headerTitle}
					size="sm"
				/>
				<div className="flex min-w-0 flex-1 items-baseline gap-1.5">
					<h1
						id={titleId}
						className="min-w-0 truncate text-sm font-medium"
					>
						{headerTitle}
					</h1>
					{group ? (
						<p className="shrink-0 text-xs text-muted-foreground">
							<span aria-hidden="true">· </span>
							{t("chatHeaderParticipants", { count: participantCount })}
						</p>
					) : null}
				</div>
				{/* The menu's own participants entry, one click away: toggles the chat info panel. */}
				<ChatInfoToggle chat={chat} />
				<DropdownMenu>
					<Tooltip>
						<TooltipTrigger
							render={
								<DropdownMenuTrigger
									render={
										<Button
											variant="ghost"
											size="icon-sm"
											aria-label={t("chatItemMenuTrigger")}
										>
											<MoreHorizontalIcon />
										</Button>
									}
								/>
							}
						/>
						<TooltipContent>{t("chatItemMenuTrigger")}</TooltipContent>
					</Tooltip>
					<ChatDropdownMenuContent
						chat={chat}
						currentUserId={currentUserId}
						blocked={blocked}
						onAction={dialogHost.openChatDialog}
					/>
				</DropdownMenu>
			</header>
			<div className="h-px shrink-0 bg-border/50" />
			<MessageBlockRequestContext value={blockConfirm.request}>
				<ThreadList
					key={chatUuid}
					ref={threadListRef}
					chat={chat}
					labelledBy={titleId}
					messages={messages}
					confirmedMessages={confirmedMessages}
					rows={rows}
					messageKeys={messageKeys}
					newestMessageKey={newestMessageKey}
					isPending={messagesQuery.isPending}
					fetchStatus={messagesQuery.fetchStatus}
					isError={blockingQueryError(messagesQuery) !== null}
					onRetry={() => {
						void messagesQuery.refetch()
					}}
					currentUserId={currentUserId}
					ownAvatarUrl={accountQuery.data?.avatarUrl}
					blocked={blocked}
				/>
			</MessageBlockRequestContext>
			<TypingIndicator
				chatUuid={chatUuid}
				currentUserId={currentUserId}
				blocked={blocked}
			/>
			<Composer
				chat={chat}
				messages={messages}
				nonConfirmedUuids={nonConfirmedUuids}
				onSent={() => {
					threadListRef.current?.followOwnSend()
				}}
			/>
			{dialogHost.renderActiveDialog()}
			{/* One block confirm for every row's Block entry (MessageBlockRequestContext above). */}
			<ConfirmDialog
				open={blockConfirm.target !== null}
				pending={blockConfirm.pending}
				title={t("contacts:contactsBlockConfirmTitle")}
				body={t("contacts:contactsBlockConfirmBodySingle")}
				confirmLabel={t("chatMessageActionBlock")}
				cancelLabel={t("common:cancel")}
				destructive
				onOpenChange={open => {
					if (!open) {
						blockConfirm.cancel()
					}
				}}
				onConfirm={() => {
					void blockConfirm.confirm()
				}}
			/>
			<ChatInfoHost
				chat={chat}
				currentUserId={currentUserId}
				blocked={blocked}
			/>
		</div>
	)
}
