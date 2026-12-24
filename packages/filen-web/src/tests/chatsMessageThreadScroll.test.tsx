// @vitest-environment jsdom

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, onlineManager } from "@tanstack/react-query"
import type { Chat, ChatMessage } from "@filen/sdk-rs"
import { EMPTY_BLOCKED_USERS } from "@filen/shared"

// The thread's scroll bookkeeping on its column-reverse scroller (scrollTop 0 at the bottom, negative going
// up): following arrivals while at the bottom, badging them while scrolled up, paging older history near
// the top, retrying a failed older page, and keeping an in-flight older page from one chat out of the next
// chat. The scroller's keyboard contract: it is a focusable, named region, Home and End jump, and neither
// the focused row nor the pill's focus is dropped to the body. Also the unread divider's
// click-to-mark-read, which must report a failure and name its action, and the load-error state: a failed
// refetch keeps cached rows up, a failure with nothing cached offers a retry.
// jsdom has no layout (and no Element.scrollTo, so the virtualizer's own writes are inert here): the scroll
// container's geometry is faked and every collaborator is stubbed.

const { messagesByChat, failedChats, refetchMessages, loadOlderChatMessages, markChatRead, toastError } = vi.hoisted(() => ({
	messagesByChat: new Map<string, ChatMessage[]>(),
	failedChats: new Set<string>(),
	refetchMessages: vi.fn(),
	loadOlderChatMessages: vi.fn<(chat: Chat, before: bigint) => Promise<ChatMessage[]>>(),
	markChatRead: vi.fn<(chat: Chat) => Promise<{ status: "success" } | { status: "error"; dto: unknown }>>(),
	toastError: vi.fn()
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@/features/chats/queries/chatMessages", () => ({
	useChatMessages: (chatUuid: string) => {
		const failed = failedChats.has(chatUuid)

		return {
			data: messagesByChat.get(chatUuid),
			status: failed ? "error" : "success",
			error: failed ? new Error("read failed") : null,
			isPending: false,
			isError: failed,
			refetch: refetchMessages
		}
	},
	loadOlderChatMessages
}))
vi.mock("@/queries/account", () => ({
	useAccountQuery: () => ({ data: { id: 7n, email: "me@filen.io", avatarUrl: undefined, nickName: "Me" } })
}))
vi.mock("@/features/contacts/hooks/useBlockedUsers", () => ({ useBlockedUsers: () => EMPTY_BLOCKED_USERS }))
vi.mock("@/features/chats/components/thread/composer", () => ({
	Composer: ({ onSent }: { onSent: () => void }) => createElement("button", { type: "button", onClick: onSent }, "Send")
}))
vi.mock("@/features/chats/components/thread/typingIndicator", () => ({ TypingIndicator: () => null }))
vi.mock("@/features/chats/components/thread/messageRow", async () => {
	const { use } = await import("react")
	const { ThreadJumpContext } = await import("@/features/chats/components/thread/threadJump")

	// A reply carries its quote's jump, as the real row's quote does.
	function ReplyQuote({ uuid }: { uuid: string }) {
		const jump = use(ThreadJumpContext)

		return createElement("button", { type: "button", onClick: () => jump?.(uuid) }, "Go to the original message")
	}

	return {
		MessageRow: ({
			message,
			active,
			searchNeedle,
			searchCurrent,
			flash
		}: {
			message: ChatMessage
			active: boolean
			searchNeedle?: string
			searchCurrent?: boolean
			flash?: boolean
		}) =>
			createElement(
				"div",
				null,
				message.replyTo !== undefined ? createElement(ReplyQuote, { uuid: message.replyTo.uuid }) : null,
				createElement(
					"button",
					{
						type: "button",
						"data-testid": "message",
						"data-message-focus": "",
						"data-search-match": searchNeedle,
						"data-search-current": searchCurrent === true ? "" : undefined,
						"data-flash": flash === true ? "" : undefined,
						tabIndex: active ? 0 : -1
					},
					message.message
				)
			)
	}
})
vi.mock("@/features/chats/components/chatMenu", () => ({ ChatDropdownMenuContent: () => null }))
vi.mock("@/features/chats/components/chatInfoPanel", () => ({ ChatInfoHost: () => null, ChatInfoToggle: () => null }))
vi.mock("@/features/chats/hooks/useChatDialogHost", () => ({
	useChatDialogHost: () => ({ openChatDialog: vi.fn(), renderActiveDialog: () => null })
}))
vi.mock("@/features/chats/lib/actions", () => ({ markChatRead }))
vi.mock("sonner", () => ({ toast: { error: toastError } }))
vi.mock("@/lib/i18n/errorLabel", () => ({ errorLabel: () => "Could not mark as read" }))

import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import { liveActionIds } from "@/lib/keymap/liveActions"
import { MessageThread } from "@/features/chats/components/thread/messageThread"
import { RUN_CONTINUATION_ROW_ESTIMATE } from "@/features/chats/components/thread/thread.logic"
import { useChatsInflightStore } from "@/features/chats/store/useChatsInflight"
import { testUuid } from "@/tests/support/uuid"
import { mockChatMessage, mockUndecryptableChat } from "@/tests/fixtures/sdk"

// The thread binds Home, End and the message keys through the registry.
registerAllActions()

const CLIENT_HEIGHT = 300
// A run's later rows measure at their estimate, as they do in a browser.
const ROW_HEIGHT = RUN_CONTINUATION_ROW_ESTIMATE
const geometry = { scrollHeight: 1000 }

function scrollContainer(): HTMLElement {
	const el = document.querySelector<HTMLElement>(".overflow-y-auto")

	if (el === null) {
		throw new Error("scroll container not rendered")
	}

	return el
}

// The virtualizer sizes its viewport off offsetHeight; without one it renders no rows at all. Rows measure
// ROW_HEIGHT each, so a long thread really virtualizes.
const FAKED_GEOMETRY = {
	scrollHeight: () => geometry.scrollHeight,
	clientHeight: () => CLIENT_HEIGHT,
	offsetHeight: () => CLIENT_HEIGHT
} as const
const ROW_GEOMETRY: Partial<Record<keyof typeof FAKED_GEOMETRY, number>> = { offsetHeight: ROW_HEIGHT }
const originalDescriptors = new Map<string, PropertyDescriptor | undefined>()

beforeAll(() => {
	for (const [name, value] of Object.entries(FAKED_GEOMETRY)) {
		originalDescriptors.set(name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name))
		Object.defineProperty(HTMLElement.prototype, name, {
			configurable: true,
			get(this: HTMLElement) {
				if (this.classList.contains("overflow-y-auto")) {
					return value()
				}

				return this.hasAttribute("data-index") ? (ROW_GEOMETRY[name as keyof typeof FAKED_GEOMETRY] ?? 0) : 0
			}
		})
	}
})

afterAll(() => {
	for (const [name, descriptor] of originalDescriptors) {
		if (descriptor === undefined) {
			Reflect.deleteProperty(HTMLElement.prototype, name)
		} else {
			Object.defineProperty(HTMLElement.prototype, name, descriptor)
		}
	}
})

function chat(label: string): Chat {
	return mockUndecryptableChat({ uuid: testUuid(label), lastFocus: 10_000n })
}

function message(chatLabel: string, label: string, sentTimestamp: bigint, senderId = 9): ChatMessage {
	return mockChatMessage({
		uuid: testUuid(label),
		chat: testUuid(chatLabel),
		senderId,
		senderEmail: "peer@filen.io",
		senderNickName: "Peer",
		message: label,
		sentTimestamp
	})
}

beforeEach(() => {
	messagesByChat.clear()
	failedChats.clear()
	refetchMessages.mockReset()
	loadOlderChatMessages.mockReset()
	toastError.mockReset()
	useChatsInflightStore.setState({ inflightMessages: {}, inflightErrors: {} })
	geometry.scrollHeight = 1000
})

// A new chat object per arrival, as socketHandlers.ts's lastMessage patch produces.
function arrive(open: Chat, next: ChatMessage, rerender: (ui: ReturnType<typeof createElement>) => void): void {
	messagesByChat.set(open.uuid, [...(messagesByChat.get(open.uuid) ?? []), next])
	rerender(createElement(MessageThread, { chat: { ...open } }))
}

function scrollTo(el: HTMLElement, scrollTop: number): void {
	el.scrollTop = scrollTop
	fireEvent.scroll(el)
}

describe("MessageThread — bottom-anchored layout", () => {
	it("opens at the newest message on the scroller's bottom origin, rows in chronological DOM order", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])

		render(createElement(MessageThread, { chat: a }))
		const el = scrollContainer()

		expect(el.classList.contains("flex-col-reverse")).toBe(true)
		expect(el.scrollTop).toBe(0)
		expect(screen.getAllByTestId("message").map(row => row.textContent)).toEqual(["m1", "m2"])
	})
})

describe("MessageThread — following the tail", () => {
	it("leaves the view at the bottom when a message arrives there", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])

		const { rerender } = render(createElement(MessageThread, { chat: a }))

		arrive(a, message("a", "m3", 300n), rerender)

		expect(scrollContainer().scrollTop).toBe(0)
		expect(screen.queryByText("1 new")).toBeNull()
	})

	it("snaps a reader sitting just above the bottom onto the new message", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])

		const { rerender } = render(createElement(MessageThread, { chat: a }))
		const el = scrollContainer()

		scrollTo(el, -40)
		arrive(a, message("a", "m3", 300n), rerender)

		expect(el.scrollTop).toBe(0)
		expect(screen.queryByText("1 new")).toBeNull()
	})

	it("stays put and badges the arrival when the reader has scrolled up", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])

		const { rerender } = render(createElement(MessageThread, { chat: a }))
		const el = scrollContainer()

		scrollTo(el, -400)
		arrive(a, message("a", "m3", 300n), rerender)

		expect(el.scrollTop).toBe(-400)
		expect(screen.getByText("1 new")).toBeTruthy()
	})

	// A row mounting above the reader measures from its ref callback, inside React's commit, and shifts the
	// scroll position to keep the reader's rows still: that update must not reach flushSync mid-commit.
	it("keeps a scrolled-up reader in place without calling flushSync inside React's commit", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])

		const { rerender } = render(createElement(MessageThread, { chat: a }))
		const el = scrollContainer()

		scrollTo(el, -400)
		// Rows mounting mid-scroll are measured later: the reader has stopped by the time this one arrives.
		await act(() => new Promise(resolve => setTimeout(resolve, 200)))
		// Another sender, hours later: a time header and a run's first bubble, both measuring off their estimates.
		act(() => {
			arrive(a, message("a", "m3", 100_000_000n, 11), rerender)
		})

		const warnings = errors.mock.calls.flat().filter(arg => typeof arg === "string" && arg.includes("flushSync"))

		errors.mockRestore()
		expect(warnings).toEqual([])
		expect(screen.getByText("1 new")).toBeTruthy()
	})

	it("does not pull a reader who scrolls back near the bottom onto it", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])

		render(createElement(MessageThread, { chat: a }))
		const el = scrollContainer()

		scrollTo(el, -400)
		scrollTo(el, -40)

		expect(el.scrollTop).toBe(-40)
	})

	it("jumps back to the newest message on an own send, without badging it", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])

		const { rerender } = render(createElement(MessageThread, { chat: a }))
		const el = scrollContainer()

		scrollTo(el, -400)
		fireEvent.click(screen.getByText("Send"))
		arrive(a, message("a", "mine", 300n, 7), rerender)

		expect(el.scrollTop).toBe(0)
		expect(screen.queryByText("1 new")).toBeNull()
	})

	it("returns to the bottom from the new-messages pill", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])

		const { rerender } = render(createElement(MessageThread, { chat: a }))
		const el = scrollContainer()

		scrollTo(el, -400)
		arrive(a, message("a", "m3", 300n), rerender)
		fireEvent.click(screen.getByText("1 new"))

		expect(el.scrollTop).toBe(0)
	})
})

// Own sends that are queued or failed sort after every confirmed message, so they are never what an arrival is counted from.
describe("MessageThread — arrivals around own unconfirmed sends", () => {
	type SendState = "queued" | "failed"

	function setUnconfirmed(open: Chat, state: SendState | null): void {
		const own = { ...message("a", "mine", 250n, 7), inflightId: testUuid("mine") }

		useChatsInflightStore.setState({
			inflightMessages: state === "queued" ? { [open.uuid]: { chat: open, messages: [own] } } : {},
			inflightErrors:
				state === "failed"
					? {
							[own.inflightId]: {
								error: { kind: "Server", message: "rejected" } as never,
								permanentRejections: 3,
								message: own
							}
						}
					: {}
		})
	}

	function logText(): string {
		return screen.getByRole("log").textContent
	}

	it.each<SendState>(["queued", "failed"])("badges and announces an arrival while an own send is %s", state => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])
		setUnconfirmed(a, state)

		const { rerender } = render(createElement(MessageThread, { chat: a }))

		scrollTo(scrollContainer(), -400)
		arrive(a, message("a", "m3", 300n), rerender)

		expect(screen.getAllByTestId("message").map(row => row.textContent)).toEqual(["m1", "m2", "m3", "mine"])
		expect(screen.getByText("1 new")).toBeTruthy()
		expect(logText()).toBe("New message from Peer")
	})

	it("neither badges nor announces the commit of an own send after the reader scrolled up", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])

		const { rerender } = render(createElement(MessageThread, { chat: a }))

		fireEvent.click(screen.getByText("Send"))
		act(() => {
			setUnconfirmed(a, "queued")
		})
		scrollTo(scrollContainer(), -400)
		arrive(a, message("a", "m3", 300n), rerender)

		expect(screen.getByText("1 new")).toBeTruthy()

		act(() => {
			setUnconfirmed(a, null)
			arrive(a, message("a", "committed", 400n, 7), rerender)
		})

		expect(screen.getByText("1 new")).toBeTruthy()
		expect(logText()).toBe("New message from Peer")

		arrive(a, message("a", "m4", 500n), rerender)

		expect(screen.getByText("2 new")).toBeTruthy()
	})

	it("announces the first reply in a conversation the reader opened with their own message", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [])

		const { rerender } = render(createElement(MessageThread, { chat: a }))

		fireEvent.click(screen.getByText("Send"))
		act(() => {
			setUnconfirmed(a, "queued")
		})
		act(() => {
			setUnconfirmed(a, null)
			arrive(a, message("a", "committed", 300n, 7), rerender)
		})

		expect(logText()).toBe("")

		arrive(a, message("a", "reply", 400n), rerender)

		expect(logText()).toBe("New message from Peer")
	})
})

describe("MessageThread — time headers", () => {
	it("moves a header from Today to Yesterday when the day changes under an open thread", () => {
		vi.useFakeTimers()

		try {
			vi.setSystemTime(new Date(2026, 5, 14, 23, 59, 30))

			const a = chat("a")
			messagesByChat.set(a.uuid, [message("a", "m1", BigInt(new Date(2026, 5, 14, 22).getTime()))])

			const { unmount } = render(createElement(MessageThread, { chat: a }))

			expect(screen.getByText(/^Today/)).toBeTruthy()

			act(() => {
				vi.advanceTimersByTime(60_000)
			})

			expect(screen.queryByText(/^Today/)).toBeNull()
			expect(screen.getByText(/^Yesterday/)).toBeTruthy()

			unmount()
		} finally {
			vi.useRealTimers()
		}
	})
})

// scrollHeight 1000, clientHeight 300: the top edge sits at scrollTop -700.
describe("MessageThread — loading older pages", () => {
	it("pages in older history near the top only", async () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])
		loadOlderChatMessages.mockResolvedValue([])

		render(createElement(MessageThread, { chat: a }))
		const el = scrollContainer()

		await act(async () => {
			scrollTo(el, -500)
			await Promise.resolve()
		})

		expect(loadOlderChatMessages).not.toHaveBeenCalled()

		await act(async () => {
			scrollTo(el, -600)
			await Promise.resolve()
		})

		expect(loadOlderChatMessages).toHaveBeenCalledTimes(1)
		expect(loadOlderChatMessages.mock.calls[0]?.[1]).toBe(100n)
	})

	it("pages again after a resync replaced a history whose start had been reached", async () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])
		loadOlderChatMessages.mockResolvedValue([])

		const { rerender } = render(createElement(MessageThread, { chat: a }))
		const el = scrollContainer()

		async function scrollToTop(): Promise<void> {
			await act(async () => {
				scrollTo(el, -700)
				await Promise.resolve()
			})
		}

		await scrollToTop()
		expect(loadOlderChatMessages.mock.calls.map(call => call[1])).toEqual([100n])

		// The newest page after a long disconnect no longer reaches the cached messages, which are dropped.
		messagesByChat.set(a.uuid, [message("a", "n1", 9_000n), message("a", "n2", 9_100n)])
		rerender(createElement(MessageThread, { chat: { ...a } }))
		pressModF(el)
		fireEvent.change(screen.getByRole("textbox", { name: "Search this conversation" }), { target: { value: "n1" } })

		expect(screen.getByRole("button", { name: "Search older messages" })).toBeTruthy()

		loadOlderChatMessages.mockImplementationOnce(() => {
			messagesByChat.set(a.uuid, [message("a", "m1", 100n), ...(messagesByChat.get(a.uuid) ?? [])])

			return Promise.resolve([message("a", "m1", 100n)])
		})
		await scrollToTop()
		expect(loadOlderChatMessages.mock.calls.map(call => call[1])).toEqual([100n, 9_000n])

		// Back at the known start: nothing more is asked for.
		rerender(createElement(MessageThread, { chat: { ...a } }))
		await scrollToTop()
		expect(loadOlderChatMessages).toHaveBeenCalledTimes(2)
		expect(screen.queryByRole("button", { name: "Search older messages" })).toBeNull()
	})

	it("shows the spinner first in the DOM, where it sits on screen", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])
		loadOlderChatMessages.mockReturnValueOnce(new Promise<ChatMessage[]>(() => undefined))

		render(createElement(MessageThread, { chat: a }))
		const el = scrollContainer()

		act(() => {
			scrollTo(el, -700)
		})

		expect(el.firstElementChild?.contains(screen.getByLabelText("Loading earlier messages…"))).toBe(true)
	})

	it("says so at the top when an older page fails, and loads it again from Retry rather than on every scroll", async () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])
		loadOlderChatMessages.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([])

		render(createElement(MessageThread, { chat: a }))
		const el = scrollContainer()

		await act(async () => {
			scrollTo(el, -700)
			await Promise.resolve()
		})

		const notice = screen.getByText("Couldn't load older messages")

		// First in the DOM, where it sits on screen.
		expect(el.firstElementChild?.contains(notice)).toBe(true)

		await act(async () => {
			fireEvent.scroll(el)
			await Promise.resolve()
		})

		expect(loadOlderChatMessages).toHaveBeenCalledTimes(1)

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Retry" }))
			await Promise.resolve()
		})

		expect(loadOlderChatMessages).toHaveBeenCalledTimes(2)
		expect(loadOlderChatMessages.mock.calls[1]?.[1]).toBe(100n)
		expect(screen.queryByText("Couldn't load older messages")).toBeNull()
	})

	it("does not let an older page still in flight from the previous chat disable the next chat's paging", async () => {
		const a = chat("a")
		const b = chat("b")
		messagesByChat.set(a.uuid, [message("a", "a1", 100n), message("a", "a2", 200n)])
		messagesByChat.set(b.uuid, [message("b", "b1", 100n), message("b", "b2", 200n), message("b", "b3", 300n)])

		let resolveA: (page: ChatMessage[]) => void = () => undefined

		loadOlderChatMessages
			.mockImplementationOnce(
				() =>
					new Promise<ChatMessage[]>(resolve => {
						resolveA = resolve
					})
			)
			.mockResolvedValueOnce([])

		const { rerender } = render(createElement(MessageThread, { chat: a }))

		act(() => {
			scrollTo(scrollContainer(), -700)
		})

		expect(screen.getByLabelText("Loading earlier messages…")).toBeTruthy()

		rerender(createElement(MessageThread, { chat: b }))

		// B opens at its newest message, not at A's scroll position, and without A's spinner.
		expect(scrollContainer().scrollTop).toBe(0)
		expect(screen.queryByLabelText("Loading earlier messages…")).toBeNull()

		// A's history is exhausted: that must not switch B's paging off.
		await act(async () => {
			resolveA([])
			await Promise.resolve()
		})

		await act(async () => {
			scrollTo(scrollContainer(), -700)
			await Promise.resolve()
		})

		expect(loadOlderChatMessages).toHaveBeenCalledTimes(2)
		expect(loadOlderChatMessages.mock.calls[1]?.[0].uuid).toBe(b.uuid)
	})
})

describe("MessageThread — unread divider", () => {
	it("reports a failed mark-as-read instead of silently leaving the divider", async () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 20_000n)])
		markChatRead.mockResolvedValueOnce({ status: "error", dto: {} })

		render(createElement(MessageThread, { chat: a }))

		await act(async () => {
			fireEvent.click(screen.getByText("New"))
			await Promise.resolve()
		})

		expect(markChatRead).toHaveBeenCalledTimes(1)
		expect(toastError).toHaveBeenCalledWith("Could not mark as read")
	})

	it("names the mark-as-read action and keeps the visible word in its accessible name", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 20_000n)])

		render(createElement(MessageThread, { chat: a }))

		const divider = screen.getByRole("button", { name: /new/i })

		expect(divider.textContent).toBe("New")
		expect(divider.getAttribute("aria-label")).toMatch(/^New.*mark as read/i)
		// The app tooltip shows the same text: a native title would show it a second time.
		expect(divider.hasAttribute("title")).toBe(false)
	})
})

describe("MessageThread — load error", () => {
	it("keeps the cached rows up when a background refetch fails", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])
		failedChats.add(a.uuid)

		render(createElement(MessageThread, { chat: a }))

		expect(screen.getAllByTestId("message").map(row => row.textContent)).toEqual(["m1", "m2"])
		expect(screen.queryByText("Couldn't load messages")).toBeNull()
	})

	it("shows the error with a retry when nothing is cached", () => {
		const a = chat("a")
		failedChats.add(a.uuid)

		render(createElement(MessageThread, { chat: a }))

		expect(screen.getByText("Couldn't load messages")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Try again" }))

		expect(refetchMessages).toHaveBeenCalledTimes(1)
	})
})

describe("MessageThread — keyboard", () => {
	it("makes the scroller a focusable region named by the conversation title", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n)])

		render(createElement(MessageThread, { chat: a }))

		const title = screen.getByRole("heading", { level: 1 }).textContent
		const region = screen.getByRole("region", { name: title })

		expect(region).toBe(scrollContainer())
		expect(region.tabIndex).toBe(0)
	})

	it("jumps to the oldest loaded message on Home and back to the newest on End", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])
		loadOlderChatMessages.mockReturnValue(new Promise<ChatMessage[]>(() => undefined))

		render(createElement(MessageThread, { chat: a }))
		const el = scrollContainer()

		expect(fireEvent.keyDown(el, { key: "Home", code: "Home" })).toBe(false)
		expect(el.scrollTop).toBe(-geometry.scrollHeight)

		expect(fireEvent.keyDown(el, { key: "End", code: "End" })).toBe(false)
		expect(el.scrollTop).toBe(0)
	})

	it("makes the newest message the thread's one Tab stop, and moves focus between messages with ↑/↓, Home and End", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n), message("a", "m3", 300n)])
		loadOlderChatMessages.mockReturnValue(new Promise<ChatMessage[]>(() => undefined))

		render(createElement(MessageThread, { chat: a }))
		const [oldest, middle, newest] = screen.getAllByTestId("message")

		if (oldest === undefined || middle === undefined || newest === undefined) {
			throw new Error("messages not rendered")
		}

		expect(newest.tabIndex).toBe(0)
		expect(oldest.tabIndex).toBe(-1)

		act(() => {
			newest.focus()
		})
		act(() => {
			fireEvent.keyDown(newest, { key: "ArrowUp", code: "ArrowUp" })
		})
		expect(document.activeElement).toBe(middle)
		expect(middle.tabIndex).toBe(0)

		act(() => {
			fireEvent.keyDown(middle, { key: "Home", code: "Home" })
		})
		expect(document.activeElement).toBe(oldest)

		act(() => {
			fireEvent.keyDown(oldest, { key: "End", code: "End" })
		})
		expect(document.activeElement).toBe(newest)
	})

	it("leaves modified Home and End to the browser", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n)])

		render(createElement(MessageThread, { chat: a }))
		const el = scrollContainer()

		expect(fireEvent.keyDown(el, { key: "Home", code: "Home", shiftKey: true })).toBe(true)
		expect(fireEvent.keyDown(el, { key: "Home", code: "Home", ctrlKey: true })).toBe(true)
		expect(el.scrollTop).toBe(0)
	})

	it("keeps the row holding focus mounted when it scrolls far out of view", () => {
		const a = chat("a")
		const history = Array.from({ length: 80 }, (_, i) => message("a", `m${String(i)}`, BigInt(100 + i)))
		messagesByChat.set(a.uuid, history)
		geometry.scrollHeight = history.length * ROW_HEIGHT
		loadOlderChatMessages.mockReturnValue(new Promise<ChatMessage[]>(() => undefined))

		render(createElement(MessageThread, { chat: a }))
		const el = scrollContainer()
		const focused = screen.getByText("m78")

		act(() => {
			focused.focus()
		})

		act(() => {
			scrollTo(el, -(geometry.scrollHeight - CLIENT_HEIGHT))
		})

		// Its neighbours are gone, so the virtualizer really did move away from it.
		expect(screen.getByText("m0")).toBeTruthy()
		expect(screen.queryByText("m77")).toBeNull()
		expect(focused.isConnected).toBe(true)
		expect(document.activeElement).toBe(focused)
	})

	it("hands the pill's focus to the thread instead of dropping it when the pill goes away", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n), message("a", "m2", 200n)])

		const { rerender } = render(createElement(MessageThread, { chat: a }))
		const el = scrollContainer()

		scrollTo(el, -400)
		arrive(a, message("a", "m3", 300n), rerender)

		const pill = screen.getByText("1 new")

		act(() => {
			pill.focus()
		})
		fireEvent.click(pill)

		expect(el.scrollTop).toBe(0)
		expect(document.activeElement).toBe(el)
	})
})

function textMessage(label: string, text: string, sentTimestamp: bigint): ChatMessage {
	return { ...message("a", label, sentTimestamp), message: text }
}

function pressModF(target: Element): boolean {
	return fireEvent.keyDown(target, { key: "f", code: "KeyF", ctrlKey: true })
}

function currentMatchText(): string | null {
	return document.querySelector("[data-search-current]")?.textContent ?? null
}

// Search inside the open conversation, over the messages already loaded: Mod+F with focus in the conversation opens
// it, Enter and Shift+Enter walk the matches, Escape closes it. Older history loads only on request.
describe("MessageThread — search in the conversation", () => {
	function openSearch(): HTMLInputElement {
		expect(pressModF(scrollContainer())).toBe(false)

		return screen.getByRole<HTMLInputElement>("textbox", { name: "Search this conversation" })
	}

	it("opens from Mod+F in the thread, counts the loaded matches and walks them newest first", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [
			textMessage("m1", "lunch at noon", 100n),
			textMessage("m2", "ok", 200n),
			textMessage("m3", "LUNCH again", 300n)
		])

		render(createElement(MessageThread, { chat: a }))

		const input = openSearch()

		expect(document.activeElement).toBe(input)

		fireEvent.change(input, { target: { value: "lunch" } })

		expect(screen.getByText("1 of 2")).toBeTruthy()
		expect(currentMatchText()).toBe("LUNCH again")
		expect(document.querySelectorAll("[data-search-match='lunch']")).toHaveLength(2)

		fireEvent.keyDown(input, { key: "Enter" })

		expect(screen.getByText("2 of 2")).toBeTruthy()
		expect(currentMatchText()).toBe("lunch at noon")

		fireEvent.keyDown(input, { key: "Enter", shiftKey: true })

		expect(screen.getByText("1 of 2")).toBeTruthy()

		fireEvent.change(input, { target: { value: "dinner" } })

		expect(screen.getByText("No results")).toBeTruthy()
		expect(loadOlderChatMessages).not.toHaveBeenCalled()
	})

	it("closes on Escape, focusing the match it was on", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [textMessage("m1", "lunch", 100n), textMessage("m2", "ok", 200n)])

		render(createElement(MessageThread, { chat: a }))

		const input = openSearch()

		fireEvent.change(input, { target: { value: "lunch" } })
		fireEvent.keyDown(input, { key: "Escape" })

		expect(screen.queryByRole("search")).toBeNull()
		expect(document.querySelector("[data-search-match]")).toBeNull()
		expect(document.activeElement?.textContent).toBe("lunch")
	})

	it("leaves Mod+F outside the conversation to the list's search", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [textMessage("m1", "lunch", 100n)])

		render(createElement(MessageThread, { chat: a }))

		pressModF(document.body)

		expect(screen.queryByRole("search")).toBeNull()
	})

	it("searches older history only when asked, moving to the newest match found there", async () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [textMessage("m2", "ok", 200n), textMessage("m3", "lunch today", 300n)])

		const older = textMessage("m1", "lunch yesterday", 100n)

		loadOlderChatMessages.mockImplementationOnce(() => {
			messagesByChat.set(a.uuid, [older, ...(messagesByChat.get(a.uuid) ?? [])])

			return Promise.resolve([older])
		})

		const { rerender } = render(createElement(MessageThread, { chat: a }))
		const input = openSearch()

		fireEvent.change(input, { target: { value: "lunch" } })

		expect(screen.getByText("1 of 1")).toBeTruthy()

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Search older messages" }))
			await Promise.resolve()
		})

		rerender(createElement(MessageThread, { chat: { ...a } }))

		expect(loadOlderChatMessages).toHaveBeenCalledTimes(1)
		expect(loadOlderChatMessages.mock.calls[0]?.[1]).toBe(200n)
		expect(screen.getByText("2 of 2")).toBeTruthy()
		expect(currentMatchText()).toBe("lunch yesterday")
	})

	it("drops a search of older history once the query changes, keeping the new query's match", async () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [textMessage("m2", "dinner", 200n), textMessage("m3", "lunch today", 300n)])

		const pages = deferredPages()

		render(createElement(MessageThread, { chat: a }))
		const input = openSearch()

		fireEvent.change(input, { target: { value: "lunch" } })
		fireEvent.click(screen.getByRole("button", { name: "Search older messages" }))
		fireEvent.change(input, { target: { value: "dinner" } })

		expect(screen.getByText("1 of 1")).toBeTruthy()

		await pages.resolve(0, [textMessage("m1", "lunch yesterday", 100n)])

		expect(screen.getByText("1 of 1")).toBeTruthy()
		expect(currentMatchText()).toBe("dinner")
		// The abandoned query pages no further, and the new one may start its own search.
		expect(loadOlderChatMessages).toHaveBeenCalledTimes(1)
		expect(screen.getByRole<HTMLButtonElement>("button", { name: "Search older messages" }).disabled).toBe(false)
	})
})

// Older pages that land when the test says so.
function deferredPages(): { resolve: (call: number, page: ChatMessage[]) => Promise<void> } {
	const resolvers: ((page: ChatMessage[]) => void)[] = []

	loadOlderChatMessages.mockImplementation(
		() =>
			new Promise<ChatMessage[]>(resolve => {
				resolvers.push(resolve)
			})
	)

	return {
		resolve: (call, page) =>
			act(async () => {
				resolvers[call]?.(page)
				await new Promise(resolve => setTimeout(resolve, 0))
			})
	}
}

describe("MessageThread — reply quotes", () => {
	function reply(label: string, to: ChatMessage, sentTimestamp: bigint): ChatMessage {
		return {
			...textMessage(label, `re ${String(to.message)}`, sentTimestamp),
			replyTo: { uuid: to.uuid, senderId: 9, senderEmail: "peer@filen.io", senderNickName: "Peer", message: to.message ?? "" }
		}
	}

	it("moves to a loaded quoted message, focusing and highlighting it", () => {
		const a = chat("a")
		const quoted = textMessage("m1", "the question", 100n)
		messagesByChat.set(a.uuid, [quoted, reply("m2", quoted, 200n)])

		render(createElement(MessageThread, { chat: a }))

		fireEvent.click(screen.getByRole("button", { name: "Go to the original message" }))

		const target = screen.getByText("the question")

		expect(document.activeElement).toBe(target)
		expect(target.hasAttribute("data-flash")).toBe(true)
		expect(loadOlderChatMessages).not.toHaveBeenCalled()
	})

	it("pages older history in toward a quoted message that is not loaded yet", async () => {
		const a = chat("a")
		const quoted = textMessage("m1", "the question", 100n)
		messagesByChat.set(a.uuid, [reply("m2", quoted, 200n)])

		loadOlderChatMessages.mockImplementationOnce(() => {
			messagesByChat.set(a.uuid, [quoted, ...(messagesByChat.get(a.uuid) ?? [])])

			return Promise.resolve([quoted])
		})

		const { rerender } = render(createElement(MessageThread, { chat: a }))

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Go to the original message" }))
			await Promise.resolve()
		})

		rerender(createElement(MessageThread, { chat: { ...a } }))

		await waitFor(() => {
			expect(screen.getByText("the question").hasAttribute("data-flash")).toBe(true)
		})
	})

	it("says so when history ends without the quoted message", async () => {
		const a = chat("a")
		const quoted = textMessage("gone", "deleted", 50n)
		messagesByChat.set(a.uuid, [reply("m2", quoted, 200n)])
		loadOlderChatMessages.mockResolvedValueOnce([])

		render(createElement(MessageThread, { chat: a }))

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Go to the original message" }))
			await Promise.resolve()
		})

		await waitFor(() => {
			expect(toastError).toHaveBeenCalledWith("The original message isn't available")
		})
	})

	it("stops paging, and stays silent, once another conversation is open", async () => {
		const a = chat("a")
		const b = chat("b")
		const quoted = textMessage("gone", "deleted", 50n)
		messagesByChat.set(a.uuid, [reply("m9", quoted, 900n)])
		messagesByChat.set(b.uuid, [message("b", "b1", 100n)])

		const pages = deferredPages()
		const { rerender } = render(createElement(MessageThread, { chat: a }))

		fireEvent.click(screen.getByRole("button", { name: "Go to the original message" }))
		await pages.resolve(0, [textMessage("m8", "older", 800n)])

		expect(loadOlderChatMessages).toHaveBeenCalledTimes(2)

		rerender(createElement(MessageThread, { chat: b }))
		await pages.resolve(1, [textMessage("m7", "older still", 700n)])
		await pages.resolve(2, [])

		expect(loadOlderChatMessages).toHaveBeenCalledTimes(2)
		expect(toastError).not.toHaveBeenCalled()
	})

	it("lets a second quote's jump replace the first one's outcome", async () => {
		const a = chat("a")
		const first = textMessage("m1", "first question", 100n)
		const loaded = textMessage("m2", "second question", 200n)
		messagesByChat.set(a.uuid, [loaded, reply("m3", first, 300n), reply("m4", loaded, 400n)])

		const pages = deferredPages()

		render(createElement(MessageThread, { chat: a }))

		const [toFirst, toLoaded] = screen.getAllByRole("button", { name: "Go to the original message" })

		if (toFirst === undefined || toLoaded === undefined) {
			throw new Error("quotes not rendered")
		}

		fireEvent.click(toFirst)
		fireEvent.click(toLoaded)
		await pages.resolve(0, [])

		expect(document.activeElement).toBe(screen.getByText("second question"))
		expect(toastError).not.toHaveBeenCalled()
	})

	it("ends a running search of older history when a quote is followed, leaving the search ready to run again", async () => {
		const a = chat("a")
		const loaded = textMessage("m2", "the question", 200n)
		messagesByChat.set(a.uuid, [loaded, reply("m3", loaded, 300n)])

		const pages = deferredPages()

		render(createElement(MessageThread, { chat: a }))
		pressModF(scrollContainer())
		fireEvent.change(screen.getByRole("textbox", { name: "Search this conversation" }), { target: { value: "question" } })
		fireEvent.click(screen.getByRole("button", { name: "Search older messages" }))
		fireEvent.click(screen.getByRole("button", { name: "Go to the original message" }))
		await pages.resolve(0, [textMessage("m1", "older", 100n)])

		expect(loadOlderChatMessages).toHaveBeenCalledTimes(1)
		expect(screen.getByRole<HTMLButtonElement>("button", { name: "Search older messages" }).disabled).toBe(false)
	})

	it("highlights the message without taking the focus from a text field the reader moved to", async () => {
		const a = chat("a")
		const quoted = textMessage("m1", "the question", 100n)
		messagesByChat.set(a.uuid, [reply("m2", quoted, 200n)])

		const pages = deferredPages()
		const { rerender } = render(createElement(MessageThread, { chat: a }))
		const field = document.body.appendChild(document.createElement("textarea"))

		try {
			fireEvent.click(screen.getByRole("button", { name: "Go to the original message" }))
			field.focus()
			messagesByChat.set(a.uuid, [quoted, ...(messagesByChat.get(a.uuid) ?? [])])
			await pages.resolve(0, [quoted])
			rerender(createElement(MessageThread, { chat: { ...a } }))

			await waitFor(() => {
				expect(screen.getByText("the question").hasAttribute("data-flash")).toBe(true)
			})

			expect(document.activeElement).toBe(field)
		} finally {
			field.remove()
		}
	})
})

// Edit and delete write through the SDK: off offline, so the palette leaves them out; reply and copy stay.
describe("MessageThread — message keys offline", () => {
	it("chats.message.edit and .delete are not offered while offline, and are again once online", () => {
		const a = chat("a")
		messagesByChat.set(a.uuid, [message("a", "m1", 100n)])

		render(createElement(MessageThread, { chat: a }))

		try {
			for (const id of ["chats.message.edit", "chats.message.delete"]) {
				expect(liveActionIds(null)).toContain(id)
			}

			act(() => {
				onlineManager.setOnline(false)
			})

			for (const id of ["chats.message.edit", "chats.message.delete"]) {
				expect(liveActionIds(null)).not.toContain(id)
			}

			expect(liveActionIds(null)).toContain("chats.message.reply")
			expect(liveActionIds(null)).toContain("chats.message.copy")

			act(() => {
				onlineManager.setOnline(true)
			})

			for (const id of ["chats.message.edit", "chats.message.delete"]) {
				expect(liveActionIds(null)).toContain(id)
			}
		} finally {
			onlineManager.setOnline(true)
		}
	})
})
