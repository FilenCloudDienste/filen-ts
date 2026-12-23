// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, type ReactNode } from "react"

const mocks = vi.hoisted(() => ({
	chat: undefined as unknown,
	messagesQuery: {
		status: "success" as string,
		data: undefined as unknown,
		refetch: vi.fn(async () => {})
	}
}))

vi.mock("@filen/sdk-rs", () => ({ FilenSdkError: class {}, ChatTypingType: { Up: 0, Down: 1 } }))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("expo-router", () => ({ useLocalSearchParams: () => ({ uuid: "chat-1" }) }))
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid" }))
vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string, params?: { date?: string }) => (params?.date ? `${key}:${params.date}` : key) })
}))
vi.mock("react-native-keyboard-controller", () => ({
	useReanimatedKeyboardAnimation: () => ({ progress: { value: 0 }, height: { value: 0 } })
}))
vi.mock("react-native-reanimated", () => ({ useAnimatedStyle: () => ({}), interpolate: () => 0 }))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("@/lib/router", () => ({ router: {} }))
vi.mock("@/lib/auth", () => ({ useStringifiedClient: () => ({ userId: 1n }) }))
vi.mock("@/lib/events", () => ({ default: { subscribe: () => ({ remove: () => {} }) } }))
vi.mock("@/lib/time", () => ({ simpleDateNoTime: (timestamp: number) => String(timestamp) }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/hooks/useViewLayout", () => ({ default: () => ({ layout: { width: 1, height: 1 }, onLayout: () => {} }) }))
vi.mock("@/stores/useSocket.store", () => ({ default: () => "connected" }))
vi.mock("@/components/dismissStack", () => ({ default: () => null }))
vi.mock("@/components/ui/fullScreenLoadingModal", () => ({ runWithLoading: vi.fn() }))
vi.mock("@/components/ui/header", () => ({ default: () => null }))
vi.mock("@/components/ui/safeAreaView", () => ({ default: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/animated", () => ({ AnimatedView: ({ children }: { children?: ReactNode }) => children ?? null }))
vi.mock("@/components/ui/view", () => {
	const Box = ({ children, style }: { children?: ReactNode; style?: { transform?: { scaleY?: number }[] } }) =>
		createElement("div", { "data-flipped": style?.transform?.[0]?.scaleY === -1 ? "true" : undefined }, children)

	return { default: Box, CrossGlassContainerView: Box }
})
vi.mock("@/components/ui/text", () => ({ default: ({ children }: { children?: ReactNode }) => createElement("span", null, children) }))
vi.mock("@/components/ui/pressables", () => {
	const Press = ({ children }: { children?: ReactNode }) => createElement("div", null, children)

	return { PressableOpacity: Press, PressableScale: Press }
})
vi.mock("@/components/ui/listEmpty", () => ({
	default: ({ title }: { title: string }) => createElement("div", null, title),
	LoadErrorEmpty: ({ title, onRetry }: { title: string; onRetry: () => void }) =>
		createElement("div", null, title, createElement("button", { onClick: onRetry }, "try_again"))
}))
vi.mock("@/components/ui/virtualList", () => ({
	default: ({ data, loading, emptyComponent }: { data: unknown[]; loading: boolean; emptyComponent: () => ReactNode }) =>
		loading ? "loading" : data.length === 0 ? emptyComponent() : "rows"
}))
vi.mock("@/features/chats/chats", () => ({ default: {} }))
vi.mock("@/lib/fileKindVerdicts", () => ({ default: {} }))
vi.mock("@/lib/previewType", () => ({ getPreviewType: vi.fn() }))
vi.mock("@/stores/useDrivePreview.store", () => ({ default: {} }))
vi.mock("@/features/drive/linkedFilePreview", () => ({ openLinkedFilePreview: vi.fn() }))
vi.mock("@/features/chats/queries/useChats.query", () => ({ default: () => ({ data: [mocks.chat] }) }))
vi.mock("@/features/chats/queries/useChatMessages.query", () => ({ default: () => mocks.messagesQuery }))
vi.mock("@/features/contacts/hooks/useBlockedUsers", () => ({ default: () => ({ userIds: new Set(), emails: new Set() }) }))
vi.mock("@/features/chats/components/chatAvatar", () => ({ default: () => null }))
vi.mock("@/features/chats/components/chat/input", () => ({ default: () => null }))
vi.mock("@/features/chats/components/chat/message", () => ({ default: () => null }))
vi.mock("@/features/chats/components/list/chat/menu", () => ({ createMenuButtons: () => [] }))

import Chat from "@/features/chats/screens/chat"
import { makeChat, makeChatMessage } from "@/tests/fixtures/chats"

const message = makeChatMessage({ sentTimestamp: 200n, inner: { senderId: 2n } })

beforeEach(() => {
	vi.clearAllMocks()
	mocks.chat = makeChat({ created: 50n, lastFocus: undefined, lastMessage: message })
	mocks.messagesQuery.status = "success"
	mocks.messagesQuery.data = [{ ...message, inflightId: "" }]
})

afterEach(() => {
	cleanup()
})

describe("unread banner", () => {
	it("dates a chat never focused from its creation", () => {
		expect(render(<Chat />).container.textContent).toContain("new_messages_since:50")
	})

	it("dates a focused chat from its last focus", () => {
		mocks.chat = makeChat({ created: 50n, lastFocus: 100n, lastMessage: message })

		expect(render(<Chat />).container.textContent).toContain("new_messages_since:100")
	})
})

describe("conversation without messages", () => {
	it("shows the load error upright instead of 'no messages', and retries", () => {
		mocks.messagesQuery.status = "error"
		mocks.messagesQuery.data = undefined

		const { container, getByText } = render(<Chat />)

		expect(container.textContent).not.toContain("no_messages")
		expect(container.querySelector("[data-flipped] [data-flipped]")?.textContent).toContain("could_not_load_messages")

		fireEvent.click(getByText("try_again"))

		expect(mocks.messagesQuery.refetch).toHaveBeenCalledTimes(1)
	})

	it("keeps 'no messages' for a cached empty conversation whose refetch failed", () => {
		mocks.messagesQuery.status = "error"
		mocks.messagesQuery.data = []

		expect(render(<Chat />).container.textContent).toContain("no_messages")
	})
})
