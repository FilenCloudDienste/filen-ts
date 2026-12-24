// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import type { MenuButton } from "@/components/ui/menu"

type InputProps = {
	value: string
	onChangeText: (text: string) => void
	onBlur: () => void
	onFocus: () => void
	onSelectionChange: (e: { nativeEvent: { selection: { start: number; end: number } } }) => void
}

const { shown, network, mockEditMessage, mockGenerateDriveItemLinks, mockSelectDriveItems } = vi.hoisted(() => {
	process.env["EXPO_PUBLIC_SECURE_STORE_UNSECURE_FALLBACK_ENCRYPTION_KEY"] = "test-fallback-key-1234567890abcdef"

	return {
		shown: {
			input: null as InputProps | null,
			messageButtons: [] as MenuButton[],
			attach: null as { disabled?: boolean; buttons: MenuButton[] } | null
		},
		network: { online: true },
		mockEditMessage: vi.fn(),
		mockGenerateDriveItemLinks: vi.fn(),
		mockSelectDriveItems: vi.fn()
	}
})

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))
vi.mock("expo-secure-store", async () => await import("@/tests/mocks/expoSecureStore"))
vi.mock("react-native-mmkv", () => ({ createMMKV: () => ({ getString: () => undefined, set: vi.fn(), remove: vi.fn() }) }))
vi.mock("react-native-quick-crypto", async () => await import("@/tests/mocks/reactNativeQuickCrypto"))
vi.mock("@/constants", async () => await import("@/tests/mocks/constants"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/lib/cache", () => ({ default: { secureStore: new Map<string, unknown>() } }))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("react-native", async importOriginal => ({
	...(await importOriginal<object>()),
	useWindowDimensions: () => ({ width: 400, height: 800 }),
	TextInput: (props: InputProps) => {
		shown.input = props

		return createElement("output", { "data-testid": "field" }, props.value)
	}
}))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock("react-native-reanimated", () => ({ FadeIn: {}, FadeOut: {} }))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: ({ name }: { name: string }) => createElement("i", { "data-testid": name }) }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/hooks/useViewLayout", () => ({ default: () => ({ layout: { width: 0, height: 0 }, onLayout: vi.fn() }) }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => network.online }))
vi.mock("@/components/ui/view", () => {
	const Box = ({ children }: { children?: ReactNode }) => createElement("div", null, children)

	return { default: Box, KeyboardStickyView: Box, CrossGlassContainerView: Box }
})
vi.mock("@/components/ui/animated", () => ({ AnimatedView: ({ children }: { children?: ReactNode }) => createElement("div", null, children) }))
vi.mock("@/components/ui/text", () => ({ default: ({ children }: { children?: ReactNode }) => createElement("span", null, children) }))
vi.mock("@/components/ui/image", () => ({ default: () => null }))
vi.mock("@/components/ui/avatar", () => ({ default: () => null }))
vi.mock("@/components/ui/pressables", () => ({
	PressableScale: ({
		children,
		onPress,
		enabled,
		className,
		accessibilityLabel
	}: {
		children?: ReactNode
		onPress?: () => void
		enabled?: boolean
		className?: string
		accessibilityLabel?: string
	}) => createElement("button", { onClick: onPress, disabled: enabled === false, className, "aria-label": accessibilityLabel }, children)
}))
vi.mock("@/components/ui/menu", () => ({
	default: ({ type, buttons, disabled, children }: { type: string; buttons: MenuButton[]; disabled?: boolean; children?: ReactNode }) => {
		if (type === "context") {
			shown.messageButtons = buttons
		} else {
			shown.attach = { disabled, buttons }
		}

		return createElement("div", null, children)
	}
}))
vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))
vi.mock("@/features/chats/components/chat/input/popupContainerView", () => ({
	default: ({ children }: { children?: ReactNode }) => createElement("div", { "data-testid": "popup" }, children)
}))
vi.mock("@/lib/auth", () => ({ useStringifiedClient: () => ({ userId: 1n, email: "me@x.io" }) }))
vi.mock("@/lib/decryption", () => ({ messageDisplayBody: (m: { inner: { message?: string } }) => m.inner.message ?? "" }))
vi.mock("@/lib/clipboard", () => ({ copyToClipboard: vi.fn() }))
vi.mock("@/lib/confirmedAction", () => ({ confirmedAction: () => vi.fn() }))
vi.mock("@/lib/documentPicker", () => ({ pickDocuments: vi.fn() }))
vi.mock("@/lib/mediaPicker", () => ({ pickMedia: vi.fn(), pickedAssetName: vi.fn() }))
vi.mock("@/lib/time", () => ({ simpleDate: () => "" }))
vi.mock("@/queries/useAccount.query", () => ({ default: () => ({}), isAccountSubscribed: () => true }))
vi.mock("@/features/contacts/contactsActions", () => ({ buildBlockToggleMenuAction: () => ({ id: "block" }) }))
vi.mock("@/features/contacts/hooks/useBlockedUsers", () => ({ default: () => ({ userIds: new Set(), emails: new Set() }) }))
vi.mock("@/features/drive/driveSelectSession", () => ({ selectDriveItems: mockSelectDriveItems }))
vi.mock("@/features/chats/utils", () => ({
	shouldSuppressKeyboardSuggestions: () => false,
	messageSenderName: (_chat: unknown, sender: { senderEmail: string }) => sender.senderEmail
}))
vi.mock("@/features/chats/typing", () => ({ signalTyping: vi.fn(), signalStopped: vi.fn() }))
vi.mock("@/features/chats/queries/useChatMessages.query", () => ({ chatMessagesQueryUpdate: vi.fn() }))
vi.mock("@/features/chats/components/sync", () => ({ sync: { flushToDisk: vi.fn(async () => true), syncNow: vi.fn() } }))
vi.mock("@/features/chats/chatsInflight", () => ({ retryInflightMessage: vi.fn(), removeInflightMessage: vi.fn() }))
vi.mock("@/features/chats/chats", () => ({
	default: { editMessage: mockEditMessage, generateDriveItemLinks: mockGenerateDriveItemLinks }
}))

import Input from "@/features/chats/components/chat/input"
import MessageMenu from "@/features/chats/components/chat/message/menu"
import useChatsStore, { type ChatMessageWithInflightId } from "@/features/chats/store/useChats.store"
import secureStore from "@/lib/secureStore"
import cache from "@/lib/cache"
import alerts from "@/lib/alerts"
import { fs } from "@/tests/mocks/expoFileSystem"
import { makeChat, makeChatMessage, makeParticipant } from "@/tests/fixtures/chats"
import type { ListRenderItemInfo } from "@/components/ui/virtualList"

const chat = makeChat({ participants: [makeParticipant(1n, "me@x.io"), makeParticipant(2n, "john@x.io")] })

function message(uuid: string, text: string, senderId = 1n): ChatMessageWithInflightId {
	return { ...makeChatMessage({ inner: { uuid, message: text, senderId, senderEmail: "john@x.io" } }), inflightId: "" }
}

const first = message("first", "first message")
const second = message("second", "second message")
const theirs = message("theirs", "a question", 2n)

const inputValue = (): unknown => cache.secureStore.get("chatInputValue:chat-1")
const editTarget = (): string | undefined =>
	(cache.secureStore.get("chatEditMessage:chat-1") as ChatMessageWithInflightId | null | undefined)?.inner.uuid
const replyTarget = (): string | undefined =>
	(cache.secureStore.get("chatReplyTo:chat-1") as ChatMessageWithInflightId | null | undefined)?.inner.uuid

async function expectField(value: string): Promise<void> {
	await waitFor(() => {
		expect(screen.getByTestId("field").textContent).toBe(value)
		expect(inputValue() ?? "").toBe(value)
	})
}

// Every queued store write has landed, so what did not change by now stays.
async function settle(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 20))
	})
}

async function type(text: string): Promise<void> {
	act(() => shown.input?.onChangeText(text))
	await expectField(text)
}

async function press(target: ChatMessageWithInflightId, id: "edit" | "reply"): Promise<void> {
	const menu = render(createElement(MessageMenu, { chat, info: { item: target } as ListRenderItemInfo<ChatMessageWithInflightId>, children: null }))
	const button = shown.messageButtons.find(b => b.id === id)

	act(() => button?.onPress?.())
	menu.unmount()
	await settle()
}

async function send(): Promise<void> {
	fireEvent.click(screen.getByTestId("arrow-up-outline"))
	await settle()
}

// Deleting everything moves the caret in the same event batch, as the native field does.
async function typeAtEnd(text: string): Promise<void> {
	act(() => {
		shown.input?.onFocus()
		shown.input?.onChangeText(text)
		shown.input?.onSelectionChange({ nativeEvent: { selection: { start: text.length, end: text.length } } })
	})
	await expectField(text)
	await settle()
}

const mentionPicker = (): HTMLElement | null => screen.queryByText("john@x.io", { selector: "span:last-child" })

async function cancelBar(): Promise<void> {
	fireEvent.click(screen.getByLabelText("cancel"))
	await settle()
}

function open(): () => void {
	return render(createElement(Input, { chat })).unmount
}

beforeEach(async () => {
	fs.clear()
	cache.secureStore.clear()
	network.online = true
	mockEditMessage.mockReset().mockResolvedValue({})
	mockGenerateDriveItemLinks.mockReset()
	vi.mocked(alerts.error).mockClear()
	useChatsStore.setState({ inflightMessages: {}, suggestionsVisible: [], inputFocused: false, inputSelection: { start: 0, end: 0 } })
	Object.assign(secureStore, { readCache: null, initDone: false, encryptionKey: null, available: null, directoriesEnsured: false })
	await secureStore.init()
})

afterEach(async () => {
	cleanup()
	await settle()
})

describe("editing a message", () => {
	it("puts the draft and the reply back once the edit is saved", async () => {
		open()
		await type("a long draft")
		await press(theirs, "reply")
		expect(screen.getByText("a question")).toBeTruthy()

		await press(first, "edit")
		await expectField("first message")
		expect(screen.queryByText("a question")).toBeNull()

		await type("first message, fixed")
		await send()

		expect(mockEditMessage).toHaveBeenCalledExactlyOnceWith({ chat, message: first, newMessage: "first message, fixed" })
		await expectField("a long draft")
		expect(editTarget()).toBeUndefined()
		expect(replyTarget()).toBe("theirs")
		expect(screen.getByText("a question")).toBeTruthy()
		expect(useChatsStore.getState().inputSelection).toEqual({ start: 12, end: 12 })
	})

	it("leaves an empty field when there was no draft", async () => {
		open()
		await press(first, "edit")
		await send()

		await expectField("")
		expect(editTarget()).toBeUndefined()
	})

	it("keeps the text, the edit and the draft when saving fails", async () => {
		open()
		await type("a long draft")
		await press(first, "edit")
		await type("first message, fixed")

		mockEditMessage.mockRejectedValueOnce(new Error("offline"))
		await send()

		expect(alerts.error).toHaveBeenCalledOnce()
		await expectField("first message, fixed")
		expect(editTarget()).toBe("first")

		await send()
		await expectField("a long draft")
	})

	it("keeps what was typed while the edit was being saved, still as an edit", async () => {
		const save = Promise.withResolvers<object>()

		open()
		await type("a long draft")
		await press(first, "edit")
		await type("first message, fixed")
		mockEditMessage.mockReturnValueOnce(save.promise)
		await send()
		await type("first message, fixed and one more thing")
		save.resolve({})
		await settle()

		await expectField("first message, fixed and one more thing")
		expect(editTarget()).toBe("first")

		await send()
		expect(mockEditMessage).toHaveBeenLastCalledWith({ chat, message: first, newMessage: "first message, fixed and one more thing" })
		await expectField("a long draft")
		expect(editTarget()).toBeUndefined()
	})

	it("keeps a message started from the emptied field while the edit was being saved", async () => {
		const save = Promise.withResolvers<object>()

		open()
		await press(first, "edit")
		mockEditMessage.mockReturnValueOnce(save.promise)
		await send()
		await type("")
		await type("something else")
		save.resolve({})
		await settle()

		await expectField("something else")
		expect(editTarget()).toBeUndefined()
	})

	it("ends the edit when only a space was added while it was being saved", async () => {
		const save = Promise.withResolvers<object>()

		open()
		await press(first, "edit")
		mockEditMessage.mockReturnValueOnce(save.promise)
		await send()
		await type("first message ")
		save.resolve({})
		await settle()

		await expectField("")
		expect(editTarget()).toBeUndefined()
	})

	it("keeps the draft of the first edit when another message is edited next", async () => {
		open()
		await type("a long draft")
		await press(first, "edit")
		await press(second, "edit")
		await expectField("second message")
		await send()

		expect(mockEditMessage).toHaveBeenCalledExactlyOnceWith({ chat, message: second, newMessage: "second message" })
		await expectField("a long draft")
	})

	it("emptying the field ends the edit, and the draft returns only when the field is left", async () => {
		open()
		await type("a long draft")
		await press(first, "edit")
		await type("")
		await settle()

		expect(editTarget()).toBeUndefined()
		expect(inputValue()).toBe("")

		act(() => shown.input?.onBlur())
		await expectField("a long draft")
	})

	it("never replaces what was typed after the edit was cancelled", async () => {
		open()
		await type("a long draft")
		await press(first, "edit")
		await type("")
		await type("something else")
		act(() => shown.input?.onBlur())
		await settle()
		expect(inputValue()).toBe("something else")

		await send()
		await expectField("")
		expect(useChatsStore.getState().inflightMessages["chat-1"]?.messages.map(m => m.inner.message)).toEqual(["something else"])

		act(() => shown.input?.onBlur())
		await expectField("a long draft")
	})

	it("starting the next edit from the emptied field keeps the waiting draft", async () => {
		open()
		await type("a long draft")
		await press(first, "edit")
		await type("")
		await press(second, "edit")
		await send()

		await expectField("a long draft")
	})

	it("puts the draft back when the chat is left with the field emptied", async () => {
		const leave = open()

		await type("a long draft")
		await press(first, "edit")
		await type("")
		leave()
		await settle()

		expect(inputValue()).toBe("a long draft")
	})

	it("puts the draft back when the chat opens again after the app ended with the field emptied", async () => {
		await secureStore.set("chatPreEditDraft:chat-1", { draft: "a long draft", replyTo: null })
		await secureStore.set("chatEditMessage:chat-1", null)
		await secureStore.set("chatInputValue:chat-1", "")
		open()

		await expectField("a long draft")
	})

	it("an edit survives leaving the chat", async () => {
		const leave = open()

		await type("a long draft")
		await press(first, "edit")
		leave()
		await settle()
		open()
		await expectField("first message")
		await send()

		await expectField("a long draft")
	})
})

describe("the edit bar", () => {
	it("shows the message being edited until the edit is saved", async () => {
		open()
		await press(first, "edit")
		await type("first message, fixed")

		expect(screen.getByText("editing_message")).toBeTruthy()
		expect(screen.getByText("first message")).toBeTruthy()

		await send()
		expect(screen.queryByText("editing_message")).toBeNull()
	})

	it("closing it puts the draft and the reply back, and the next send is a new message", async () => {
		open()
		await type("a long draft")
		await press(theirs, "reply")
		await press(first, "edit")
		await type("first message, fixed")
		await cancelBar()

		await expectField("a long draft")
		expect(editTarget()).toBeUndefined()
		expect(replyTarget()).toBe("theirs")
		expect(screen.queryByText("editing_message")).toBeNull()
		expect(screen.getByText("a question")).toBeTruthy()

		await send()
		expect(mockEditMessage).not.toHaveBeenCalled()
		expect(useChatsStore.getState().inflightMessages["chat-1"]?.messages.map(m => m.inner.message)).toEqual(["a long draft"])
	})

	it("closing the edit of an older version, stored next to a reply, leaves that reply", async () => {
		await secureStore.set("chatReplyTo:chat-1", theirs)
		await secureStore.set("chatEditMessage:chat-1", first)
		await secureStore.set("chatInputValue:chat-1", "first message")
		open()
		await settle()

		expect(screen.getByText("editing_message")).toBeTruthy()
		expect(useChatsStore.getState().suggestionsVisible).toEqual(["reply"])

		await cancelBar()
		await expectField("")
		expect(screen.getByText("a question")).toBeTruthy()

		await cancelBar()
		expect(replyTarget()).toBeUndefined()
		expect(screen.queryByTestId("popup")).toBeNull()
	})

	it("makes room for a picker and returns after it", async () => {
		open()
		await press(first, "edit")
		await typeAtEnd("first message @jo")

		expect(mentionPicker()).toBeTruthy()
		expect(screen.queryByText("editing_message")).toBeNull()

		await typeAtEnd("first message ")
		expect(screen.getByText("editing_message")).toBeTruthy()
	})
})

describe("replying to a message", () => {
	it("ends an edit first, so sending is a reply and never the edit", async () => {
		open()
		await type("a long draft")
		await press(first, "edit")
		await press(theirs, "reply")

		await expectField("a long draft")
		expect(editTarget()).toBeUndefined()
		expect(screen.getByText("a question")).toBeTruthy()

		await type("the answer")
		await send()

		expect(mockEditMessage).not.toHaveBeenCalled()

		const sent = useChatsStore.getState().inflightMessages["chat-1"]?.messages

		expect(sent?.map(m => [m.inner.message, m.replyTo?.uuid])).toEqual([["the answer", "theirs"]])
	})

	it("clears the loaded text of an edit that replaced no draft", async () => {
		open()
		await press(first, "edit")
		await press(theirs, "reply")

		await expectField("")
		expect(replyTarget()).toBe("theirs")
	})

	it("leaves the draft alone without an edit", async () => {
		open()
		await type("a long draft")
		await press(theirs, "reply")

		expect(inputValue()).toBe("a long draft")
		expect(replyTarget()).toBe("theirs")
	})

	it("does not show a stored reply while an edit is stored too", async () => {
		await secureStore.set("chatReplyTo:chat-1", theirs)
		await secureStore.set("chatEditMessage:chat-1", first)
		await secureStore.set("chatInputValue:chat-1", "first message")
		open()
		await settle()

		expect(screen.queryByText("a question")).toBeNull()

		await send()
		expect(mockEditMessage).toHaveBeenCalledOnce()
		expect(screen.getByText("a question")).toBeTruthy()
	})
})

describe("a message the server would refuse as too long", () => {
	const tooLong = "\u6f22".repeat(16_400)

	it("is not sent: the text and the reply stay, and an alert says why", async () => {
		open()
		await press(theirs, "reply")
		await type(tooLong)
		await send()

		expect(alerts.error).toHaveBeenCalledExactlyOnceWith("message_too_long")
		expect(useChatsStore.getState().inflightMessages).toEqual({})
		await expectField(tooLong)
		expect(replyTarget()).toBe("theirs")

		await type("short")
		await send()
		expect(useChatsStore.getState().inflightMessages["chat-1"]?.messages.map(m => m.inner.message)).toEqual(["short"])
	})

	it("is not saved as an edit, which stays open", async () => {
		open()
		await press(first, "edit")
		await type(tooLong)
		await send()

		expect(alerts.error).toHaveBeenCalledExactlyOnceWith("message_too_long")
		expect(mockEditMessage).not.toHaveBeenCalled()
		expect(editTarget()).toBe("first")
		await expectField(tooLong)
	})
})

describe("suggestions", () => {
	it("a picked mention keeps the text after the cursor", async () => {
		open()
		await type("hi @jo there")
		act(() => {
			shown.input?.onFocus()
			shown.input?.onSelectionChange({ nativeEvent: { selection: { start: 6, end: 6 } } })
		})
		fireEvent.click(screen.getByText("john@x.io", { selector: "span:last-child" }))

		await expectField("hi @john@x.io  there")
		expect(useChatsStore.getState().inputSelection).toEqual({ start: 14, end: 14 })
	})

	it("open while a reply is written, in place of its bar", async () => {
		open()
		await press(theirs, "reply")
		await typeAtEnd("@")

		expect(mentionPicker()).toBeTruthy()
		expect(screen.queryByText("a question")).toBeNull()

		await typeAtEnd("@john@x.io ")
		expect(mentionPicker()).toBeNull()
		expect(screen.getByText("a question")).toBeTruthy()
	})

	it.each(["@nomatch", "https://a.b", "me@host.com"])("without a match keep the bar of a reply: %s", async text => {
		open()
		await press(theirs, "reply")
		await typeAtEnd(text)

		expect(screen.getByText("a question")).toBeTruthy()
		expect(useChatsStore.getState().suggestionsVisible).toEqual(["reply"])
	})

	it("give the bar back when the field is emptied under them", async () => {
		open()
		await press(theirs, "reply")
		await typeAtEnd("@")
		await typeAtEnd("")

		expect(screen.getByText("a question")).toBeTruthy()
		expect(useChatsStore.getState().suggestionsVisible).toEqual(["reply"])
	})

	it("leave nothing behind when the chat is left with one open", async () => {
		const leave = open()

		await typeAtEnd("@")
		expect(useChatsStore.getState().suggestionsVisible).toEqual(["mentions"])

		leave()
		expect(useChatsStore.getState().suggestionsVisible).toEqual([])
	})

	it("two that both match settle on one", async () => {
		const named = makeChat({ participants: [makeParticipant(1n, "me@x.io"), { ...makeParticipant(2n, "john@x.io"), nickName: "a:gigachad" }] })

		render(createElement(Input, { chat: named }))
		await typeAtEnd("@a:gigachad")

		expect(useChatsStore.getState().suggestionsVisible).toEqual(["mentions"])
		expect(screen.getAllByTestId("popup")).toHaveLength(1)
	})
})

describe("attaching", () => {
	const attachButton = (): HTMLButtonElement => screen.getByTestId("add-outline").closest("button") as HTMLButtonElement

	it("inserts the links that exist, then reports what failed", async () => {
		const failure = new Error("network down")
		const item = { type: "file", data: { uuid: "a" } }

		mockSelectDriveItems.mockResolvedValue({ cancelled: false, selectedItems: [{ type: "driveItem", data: item }, { type: "root", data: {} }] })
		mockGenerateDriveItemLinks.mockResolvedValueOnce({ links: ["https://a", "https://c"], errors: [failure] })
		open()

		const addDriveItems = shown.attach?.buttons.find(b => b.id === "addDriveItems")

		await act(async () => await addDriveItems?.onPress?.())

		expect(mockGenerateDriveItemLinks).toHaveBeenCalledExactlyOnceWith([item])
		await expectField("https://a\nhttps://c ")
		expect(alerts.error).toHaveBeenCalledExactlyOnceWith(failure)
	})

	it("reports a batch in which everything failed", async () => {
		mockSelectDriveItems.mockResolvedValue({ cancelled: false, selectedItems: [] })
		mockGenerateDriveItemLinks.mockResolvedValueOnce({ links: [], errors: [new Error("one"), new Error("two")] })
		open()
		await act(async () => await shown.attach?.buttons.find(b => b.id === "addDriveItems")?.onPress?.())

		expect(alerts.error).toHaveBeenCalledOnce()
		await expectField("")
	})

	it.each([true, false])("the button looks and acts as available as its menu (online: %s)", online => {
		network.online = online
		open()

		expect(shown.attach?.disabled).toBe(!online)
		expect(attachButton().disabled).toBe(!online)
		expect(attachButton().className.includes("opacity-50")).toBe(!online)
	})
})
