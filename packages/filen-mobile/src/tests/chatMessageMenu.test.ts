// @vitest-environment happy-dom

import { vi, describe, it, expect, afterEach } from "vitest"
import { createElement } from "react"
import { render, cleanup } from "@testing-library/react"
import type { Chat } from "@/types"
import type { ListRenderItemInfo } from "@/components/ui/virtualList"
import type { MenuButton } from "@/components/ui/menu"
import type { ChatMessageWithInflightId } from "@/features/chats/store/useChats.store"

const { state, shown, removeInflightMessage } = vi.hoisted(() => ({
	state: {
		inflightMessages: {} as Record<string, { messages: { inflightId: string }[] }>,
		inflightErrors: {} as Record<string, unknown>
	},
	shown: { buttons: [] as { id: string; onPress?: () => void }[] },
	removeInflightMessage: vi.fn(() => Promise.resolve())
}))

vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("zustand/shallow", async () => await import("@/tests/mocks/zustandShallow"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@filen/shared", () => ({ isBlocked: () => false }))
vi.mock("@/features/chats/store/useChats.store", () => ({
	default: (selector: (current: typeof state) => unknown) => selector(state)
}))
vi.mock("@/components/ui/menu", () => ({
	default: ({ buttons }: { buttons: MenuButton[] }) => {
		shown.buttons = buttons as typeof shown.buttons

		return null
	}
}))
vi.mock("@/lib/secureStore", () => ({ setSecureStoreValue: vi.fn() }))
vi.mock("@/features/chats/chatDrafts", () => ({ chatInputValueKey: vi.fn(), chatReplyToKey: vi.fn(), chatEditMessageKey: vi.fn() }))
vi.mock("@/lib/clipboard", () => ({ copyToClipboard: vi.fn() }))
vi.mock("@/lib/auth", () => ({ useStringifiedClient: () => ({ userId: 1n }) }))
vi.mock("@/features/chats/chats", () => ({ default: {} }))
vi.mock("@/features/chats/chatsInflight", () => ({ retryInflightMessage: vi.fn(), removeInflightMessage }))
vi.mock("@/lib/time", () => ({ simpleDate: () => "" }))
vi.mock("@/lib/events", () => ({ default: { emit: vi.fn() } }))
vi.mock("@/lib/confirmedAction", () => ({ confirmedAction: () => vi.fn() }))
vi.mock("@/features/contacts/contactsActions", () => ({ buildBlockToggleMenuAction: () => ({ id: "block" }) }))
vi.mock("@/features/contacts/hooks/useBlockedUsers", () => ({ default: () => [] }))

import Menu from "@/features/chats/components/chat/message/menu"

const chat = { uuid: "chat-1" } as unknown as Chat
const message = {
	inflightId: "msg-2",
	sentTimestamp: 1n,
	inner: { uuid: "msg-2", senderId: 1n, senderEmail: "me@example.com", message: "second" }
} as unknown as ChatMessageWithInflightId

function buttonIds(): string[] {
	render(createElement(Menu, { chat, info: { item: message } as ListRenderItemInfo<ChatMessageWithInflightId>, children: null }))

	return shown.buttons.map(button => button.id)
}

afterEach(() => {
	cleanup()
	state.inflightMessages = {}
	state.inflightErrors = {}
	removeInflightMessage.mockClear()
})

describe("chat message menu", () => {
	it("offers the server's actions for a sent message", () => {
		expect(buttonIds()).toEqual(["reply", "copy", "edit", "delete"])
	})

	it("offers only what works on this device while the message waits to be sent", () => {
		state.inflightMessages = { "chat-1": { messages: [{ inflightId: "msg-1" }, { inflightId: "msg-2" }] } }

		expect(buttonIds()).toEqual(["copy", "remove"])

		shown.buttons.at(-1)?.onPress?.()
		expect(removeInflightMessage).toHaveBeenCalledExactlyOnceWith({ chat, message })
	})

	it("offers a retry too once it failed", () => {
		state.inflightErrors = { "msg-2": {} }

		expect(buttonIds()).toEqual(["copy", "retry", "remove"])
	})
})
