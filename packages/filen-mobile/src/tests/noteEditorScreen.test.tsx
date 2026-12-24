// @vitest-environment happy-dom

// The note screen doubles as the read-only view of one history version, carried whole in the `history` param.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const mocks = vi.hoisted(() => ({
	params: {} as Record<string, string>,
	online: true,
	header: null as HeaderProps | null,
	content: null as { history?: unknown } | null,
	dismissed: vi.fn()
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@filen/shared", () => ({ hasNoteWriteAccess: () => true, isNoteOwner: () => true }))
vi.mock("@filen/sdk-rs", () => ({ NoteType: { Rich: "Rich", Text: "Text" } }))
vi.mock("react-native", () => ({ Platform: { OS: "ios", select: (options: { ios?: unknown }) => options.ios } }))
vi.mock("react-native-keyboard-controller", () => ({ useKeyboardState: () => ({ isVisible: false }) }))
vi.mock("expo-router", () => ({ useLocalSearchParams: () => mocks.params }))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("@/hooks/useDismissStack", () => ({ default: () => () => {} }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => mocks.online }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/lib/auth", () => ({ useStringifiedClient: () => ({ userId: 1n }) }))
vi.mock("@/lib/decryption", () => ({ noteDisplayTitle: () => "title" }))
vi.mock("@/lib/time", () => ({ simpleDate: () => "date" }))
vi.mock("@/lib/confirmedAction", () => ({ confirmedAction: () => () => {} }))
vi.mock("@/stores/useTextEditor.store", () => ({ default: () => null }))
vi.mock("@/components/ui/safeAreaView", () => ({ default: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/text", () => ({ default: () => null }))
vi.mock("@/components/ui/view", () => ({ default: () => null, CrossGlassContainerView: () => null }))
vi.mock("@/components/ui/header", () => ({
	default: (props: HeaderProps) => {
		mocks.header = props

		return null
	}
}))
vi.mock("@/components/cannotDecryptScreen", () => ({ default: () => null }))
vi.mock("@/components/textEditor/richText/toolbar", () => ({ RichTextHeaderToolbar: () => null }))
vi.mock("@/components/dismissStack", () => ({
	default: () => {
		mocks.dismissed()

		return null
	}
}))
vi.mock("@/features/notes/notes", () => ({ default: {} }))
vi.mock("@/features/notes/checklistView", () => ({ useChecklistHideCompleted: () => [false, () => {}] }))
vi.mock("@/features/notes/components/note/menu", () => ({ createMenuButtons: () => [] }))
vi.mock("@/features/notes/store/useNotesInflight.store", () => ({ useNoteHasInflight: () => false }))
vi.mock("@/features/notes/store/useNotesOffline.store", () => ({ default: () => false }))
vi.mock("@/features/notes/queries/useNotesQuery", () => ({ useCachedNote: () => ({ uuid: "n1", noteType: "Text" }) }))
vi.mock("@/features/notes/components/content", () => ({
	default: (props: { history?: unknown }) => {
		mocks.content = props

		return null
	}
}))

import { cleanup, render } from "@testing-library/react"
import { type ReactNode } from "react"
import { serializeRouteParam } from "@/lib/serializer"
import Note from "@/features/notes/screens/noteEditor"

type HeaderProps = { rightItems: () => { type: string; props?: { enabled?: boolean; style?: unknown; accessibilityLabel?: string } }[] }

const VERSION = { id: 5n, content: "https://x.com/?q=%22a%22", editedTimestamp: 1n, noteType: "Text" }

beforeEach(() => {
	mocks.params = { uuid: "n1" }
	mocks.online = true
	mocks.header = null
	mocks.content = null
	mocks.dismissed.mockReset()
})

afterEach(() => {
	cleanup()
})

describe("the note screen", () => {
	it("opens the live note without a version", () => {
		render(<Note />)

		expect(mocks.content).toMatchObject({ history: undefined })
		expect(mocks.header?.rightItems()[0]?.type).toBe("ellipsisMenu")
		expect(mocks.dismissed).not.toHaveBeenCalled()
	})

	it("shows the version it was opened with", () => {
		mocks.params = { uuid: "n1", history: serializeRouteParam(VERSION) }
		render(<Note />)

		expect(mocks.content?.history).toEqual(VERSION)
	})

	it.each(["", "null", '{"content":"a "b" c"}'])("closes instead of opening the live note for the unreadable version %j", history => {
		mocks.params = { uuid: "n1", history }
		render(<Note />)

		expect(mocks.dismissed).toHaveBeenCalled()
		expect(mocks.content).toBeNull()
		expect(mocks.header).toBeNull()
	})

	it("offers Restore only while online", () => {
		mocks.params = { uuid: "n1", history: serializeRouteParam(VERSION) }

		const { rerender } = render(<Note />)
		const online = mocks.header?.rightItems()[0]

		expect(online).toMatchObject({ type: "button", props: { enabled: true, accessibilityLabel: "restore_note" } })
		expect(online?.props?.style).toBeUndefined()

		mocks.online = false
		mocks.params = { ...mocks.params }
		rerender(<Note key="offline" />)

		expect(mocks.header?.rightItems()[0]).toMatchObject({ props: { enabled: false, style: { opacity: 0.5 } } })
	})
})
