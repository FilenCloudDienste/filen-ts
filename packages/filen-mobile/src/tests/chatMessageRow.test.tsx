// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import { createElement, type ReactNode } from "react"

const { blocked } = vi.hoisted(() => ({ blocked: { userIds: new Set<bigint>(), emails: new Set<string>() } }))

vi.mock("@filen/sdk-rs", () => ({ AnyFile: {}, MaybeEncryptedUniffi_Tags: {} }))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("react-native-reanimated", () => ({ FadeIn: { delay: () => undefined } }))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/components/ui/view", () => ({ default: ({ children }: { children?: ReactNode }) => createElement("div", null, children) }))
vi.mock("@/components/ui/animated", () => ({
	AnimatedView: ({ children }: { children?: ReactNode }) => createElement("div", null, children)
}))
vi.mock("@/components/ui/text", () => ({
	default: ({ children, className }: { children?: ReactNode; className?: string }) => createElement("span", { className }, children)
}))
vi.mock("@/components/ui/pressables", () => ({
	PressableOpacity: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) =>
		createElement("button", { onClick: onPress }, children)
}))
vi.mock("@/lib/auth", () => ({ useStringifiedClient: () => ({ userId: 1n }) }))
vi.mock("@/lib/time", () => ({ formatRelativeTime: () => "" }))
vi.mock("@/lib/fileKindVerdicts", () => ({ default: { get: () => undefined } }))
vi.mock("@/lib/previewType", () => ({ getPreviewType: () => "unknown" }))
vi.mock("@/stores/useDrivePreview.store", () => ({ default: { getState: vi.fn() } }))
vi.mock("@/features/drive/linkedFilePreview", () => ({ openLinkedFilePreview: vi.fn() }))
vi.mock("@/features/contacts/hooks/useBlockedUsers", () => ({ default: () => blocked }))
vi.mock("@/features/chats/components/chat/message/menu", () => ({
	default: ({ children }: { children?: ReactNode }) => createElement("div", null, children)
}))
vi.mock("@/features/chats/components/chat/message/regexed", () => ({
	default: ({ message }: { message: { inner: { message?: string } } }) => createElement("p", null, message.inner.message)
}))
vi.mock("@/features/chats/components/chat/message/attachments", () => ({
	default: ({ single }: { single: boolean }) => (single ? createElement("p", null, "attachment") : null)
}))

import Message from "@/features/chats/components/chat/message"
import useChatsStore, { type ChatMessageWithInflightId } from "@/features/chats/store/useChats.store"
import type { ListRenderItemInfo } from "@/components/ui/virtualList"
import { makeChat, makeChatMessage, makeParticipant, type ChatMessageOverrides } from "@/tests/fixtures/chats"

const chat = makeChat({ participants: [makeParticipant(1n, "me@x.io"), makeParticipant(2n, "john@x.io"), makeParticipant(3n, "max@x.io")] })

function quote(message: string | undefined, senderId = 2n, senderEmail = "john@x.io") {
	return { uuid: "quoted", senderId, senderEmail, senderAvatar: undefined, senderNickName: undefined, message }
}

function renderRow(overrides: ChatMessageOverrides): HTMLElement {
	const item: ChatMessageWithInflightId = { ...makeChatMessage(overrides), inflightId: "" }

	return render(
		createElement(Message, { chat, info: { item } as ListRenderItemInfo<ChatMessageWithInflightId>, attachmentMaxWidth: 200 })
	).container
}

beforeEach(() => {
	blocked.userIds.clear()
	blocked.emails.clear()
	useChatsStore.setState({ typing: {}, inflightErrors: {} })
})

afterEach(() => {
	cleanup()
})

describe("the quote of a reply", () => {
	it("names the sender and shows the text above the body", () => {
		const text = renderRow({ replyTo: quote("a question"), inner: { message: "Yes" } }).textContent

		expect(text).toBe("john@x.io: a questionYes")
	})

	it("is also shown over a message that is only a link", () => {
		expect(renderRow({ replyTo: quote("a question"), inner: { message: "https://a.b/" } }).textContent).toBe(
			"john@x.io: a questionattachment"
		)
	})

	it("shows only the sender when the text did not decrypt", () => {
		expect(renderRow({ replyTo: quote(undefined), inner: { message: "Yes" } }).textContent).toBe("john@x.ioYes")
	})

	it("names a sender who left the chat", () => {
		renderRow({ replyTo: quote("a question", 9n, "gone@x.io") })

		expect(screen.getByText("gone@x.io: a question")).toBeTruthy()
	})

	it("hides the name and the text of a blocked sender", () => {
		blocked.userIds.add(2n)

		expect(renderRow({ replyTo: quote("a question"), inner: { message: "Yes" } }).textContent).toBe("message_hidden_blockedYes")
	})

	it("stays hidden with a hidden message", () => {
		blocked.userIds.add(3n)

		const text = renderRow({ replyTo: quote("a question"), inner: { senderId: 3n, senderEmail: "max@x.io" } }).textContent

		expect(text).toBe("message_hidden_blockedmessage_hidden_blocked_show")
	})

	it("is white in an own bubble, muted in the others'", () => {
		renderRow({ replyTo: quote("mine") })
		renderRow({ replyTo: quote("theirs"), inner: { senderId: 2n } })

		expect(screen.getByText("john@x.io: mine").className).toContain("text-white")
		expect(screen.getByText("john@x.io: theirs").className).toContain("text-muted-foreground")
	})
})

describe("the edited label", () => {
	it("marks an edited message, a link too, and no other", () => {
		expect(renderRow({ edited: true, inner: { message: "fixed" } }).textContent).toBe("fixedmessage_edited")
		expect(renderRow({ edited: true, inner: { message: "https://a.b/" } }).textContent).toBe("attachmentmessage_edited")
		expect(renderRow({ inner: { message: "as sent" } }).textContent).toBe("as sent")
	})

	it("is left out where the text did not decrypt", () => {
		renderRow({ edited: true, undecryptable: true })

		expect(screen.queryByText("message_edited")).toBeNull()
	})
})

describe("the typing bubble", () => {
	it("is not shown for a blocked user", () => {
		useChatsStore.setState({ typing: { "chat-1": [{ senderId: 2n }] as never } })
		renderRow({})
		expect(screen.getByText("typing")).toBeTruthy()
		cleanup()

		blocked.userIds.add(2n)
		renderRow({})
		expect(screen.queryByText("typing")).toBeNull()
	})
})
