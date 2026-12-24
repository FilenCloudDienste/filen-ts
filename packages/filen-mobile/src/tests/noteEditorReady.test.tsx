// @vitest-environment happy-dom

// Opening a version from the history stacks a second editor on the open note's. Each one's page loads on its own,
// so the loading overlay and the preview button of a note follow its own editor only.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { createElement, type ReactNode } from "react"

const h = vi.hoisted(() => ({
	// The page of every editor mounted, by its seed.
	pages: new Map<string, { message: (message: unknown) => void; die: () => void }>()
}))

vi.mock("@filen/sdk-rs", () => ({
	NoteType: {
		Text: "text",
		Md: "md",
		Code: "code",
		Rich: "rich",
		Checklist: "checklist"
	}
}))
vi.mock("react-native-reanimated", () => ({ FadeOut: {}, default: {} }))
vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))
vi.mock("expo-router", () => ({ useNavigation: () => ({ addListener: () => () => {} }) }))
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }))
vi.mock("react-native-safe-area-context", async () => (await import("@/tests/mocks/textEditorHost")).safeAreaContext)
vi.mock("react-native-keyboard-controller", () => ({ useKeyboardState: () => ({ isVisible: false }) }))
vi.mock("uniwind", async () => (await import("@/tests/mocks/textEditorHost")).uniwind)
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@expo/vector-icons/FontAwesome6", () => ({ default: () => null }))
vi.mock("@/components/ui/view", () => ({
	default: ({ children }: { children?: ReactNode }) => children ?? null,
	CrossGlassContainerView: ({ children }: { children?: ReactNode }) => children ?? null
}))
vi.mock("@/components/ui/pressables", () => ({
	PressableScale: () => createElement("span", { "data-testid": "previewButton" })
}))
vi.mock("@/components/ui/animated", () => ({
	AnimatedView: () => createElement("span", { "data-testid": "loading" })
}))
vi.mock("@/components/ui/listEmpty", () => ({ default: () => null }))
vi.mock("@/components/ui/button", () => ({ default: () => null }))
vi.mock("@/components/ui/fullScreenLoadingModal", () => ({ runWithLoading: vi.fn() }))
vi.mock("@/components/domKeyboardHost", () => ({
	default: ({ children }: { children?: ReactNode }) => children ?? null,
	DOM_HOST_WEBVIEW_PROPS: {}
}))
vi.mock("@/components/textEditor/dom", () => ({
	default: ({ initialValue, dom }: { initialValue: string; dom: { onMessage: (event: unknown) => void; onRenderProcessGone: () => void } }) => {
		h.pages.set(initialValue, {
			message: message => dom.onMessage({ nativeEvent: { data: JSON.stringify(message) } }),
			die: dom.onRenderProcessGone
		})

		return null
	}
}))
vi.mock("@/components/textEditor/richText/dom", () => ({ default: () => null }))
vi.mock("@/components/textEditor/initialValueCodec", async () => (await import("@/tests/mocks/textEditorHost")).initialValueCodec)
vi.mock("@/lib/secureStore", async () => (await import("@/tests/mocks/textEditorHost")).secureStore)
vi.mock("@/hooks/useOpenExternalLink", async () => (await import("@/tests/mocks/textEditorHost")).useOpenExternalLink)
vi.mock("@/hooks/useIsOnline", () => ({ default: () => true }))
vi.mock("@/features/notes/components/content/checklist", () => ({ default: () => null }))
vi.mock("@/features/notes/utils", () => ({ noteTypeToEditorType: () => "markdown", noteCodeTitleExtension: () => null }))
vi.mock("@/features/notes/checklistView", () => ({ useChecklistHideCompleted: () => [false] }))
vi.mock("@/features/notes/queries/useNoteContent.query", () => ({
	default: () => ({ isFetching: false, isPending: false, isError: false, dataUpdatedAt: 1, refetch: vi.fn() }),
	noteContentQueryGet: () => "note",
	isNoteContentUnreadable: () => false
}))
vi.mock("@/features/notes/queries/useNotesQuery", () => ({ notesQueryGet: () => [] }))
vi.mock("@/features/notes/components/sync", () => ({ sync: { attachEditor: () => () => undefined } }))
vi.mock("@/features/notes/notes", () => ({ default: {} }))
vi.mock("@/lib/unlockedForeground", () => ({
	createUnlockedToaster: () => ({ notify: () => undefined, dispose: () => undefined })
}))
vi.mock("@/lib/auth", () => ({ useStringifiedClient: () => ({ userId: 1 }) }))
vi.mock("@/lib/events", () => ({ default: { subscribe: () => ({ remove: () => undefined }) } }))
vi.mock("@/lib/prompts", () => ({ default: {} }))
vi.mock("@/lib/decryption", () => ({ noteDisplayTitle: () => "" }))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

import { act, cleanup, render, type RenderResult } from "@testing-library/react"
import Content from "@/features/notes/components/content"
import type { Note, NoteHistory } from "@/types"

const note = { uuid: "n1", noteType: "md", title: "t", ownerId: 1, participants: [] } as unknown as Note
const version = { noteType: "md", content: "version" } as unknown as NoteHistory

function pageLoaded(seed: string): void {
	act(() => h.pages.get(seed)?.message({ type: "ready" }))
}

function shown({ queryByTestId }: RenderResult): { loading: boolean; previewButton: boolean } {
	return { loading: queryByTestId("loading") !== null, previewButton: queryByTestId("previewButton") !== null }
}

beforeEach(() => {
	h.pages.clear()
})

afterEach(cleanup)

it("a note's remounted editor is loading again until its own page has loaded", () => {
	const open = render(createElement(Content, { note }))

	pageLoaded("note")
	act(() => h.pages.get("note")?.die())

	expect(shown(open)).toEqual({ loading: true, previewButton: false })

	pageLoaded("note")

	expect(shown(open)).toEqual({ loading: false, previewButton: true })
})

describe("a version opened over its note", () => {
	it("closed before its page loaded, leaves the note below loaded", () => {
		const open = render(createElement(Content, { note }))

		expect(shown(open)).toEqual({ loading: true, previewButton: false })

		pageLoaded("note")

		expect(shown(open)).toEqual({ loading: false, previewButton: true })

		const history = render(createElement(Content, { note, history: version }), { container: document.createElement("div") })

		expect(history.container.querySelector("[data-testid=loading]")).not.toBeNull()

		history.unmount()

		expect(shown(open)).toEqual({ loading: false, previewButton: true })
	})

	it("loaded, does not pass for the note below still loading", () => {
		const open = render(createElement(Content, { note }))

		render(createElement(Content, { note, history: version }), { container: document.createElement("div") })
		pageLoaded("version")

		expect(shown(open)).toEqual({ loading: true, previewButton: false })
	})
})
