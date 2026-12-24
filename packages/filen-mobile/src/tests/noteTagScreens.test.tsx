// @vitest-environment happy-dom

// The note tags screen and the tags view: what stays on screen when a tags read fails, what each tag's menu offers, and
// which notes a tag row stands for. The query hooks are real, over a spied SDK boundary.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const mocks = vi.hoisted(() => ({
	sdk: { listNotes: vi.fn(), listNoteTags: vi.fn() },
	params: {} as Record<string, string>,
	buttons: new Map<string, MenuButton[]>(),
	inputPrompt: vi.fn(),
	renameTag: vi.fn(),
	selectableTags: [] as NoteTag[],
	blockedUserIds: new Set<bigint>()
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))
vi.mock("@/queries/client", async () => await (await import("@/tests/mocks/queryClient")).createQueryClientMock({ trackServerReads: true }))
vi.mock("@/lib/auth", () => ({
	default: { getSdkClients: async () => ({ authedSdkClient: mocks.sdk }), isSessionActive: () => true },
	useStringifiedClient: () => ({ userId: 1n })
}))
vi.mock("@/lib/router", () => ({ router: { push: vi.fn() } }))
vi.mock("@/lib/decryption", () => ({ tagDisplayName: (tag: NoteTag) => tag.name ?? `cannot_decrypt_${tag.uuid}` }))
vi.mock("@/lib/promptFlow", () => ({ inputPrompt: mocks.inputPrompt }))
vi.mock("@/lib/confirmedAction", () => ({ confirmedAction: () => () => {} }))
vi.mock("@/lib/sort", () => ({
	notesSorter: { group: (notes: { uuid: string }[]) => notes.map(note => ({ type: "note", ...note })) }
}))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock("expo-router", () => ({ useLocalSearchParams: () => mocks.params, useFocusEffect: () => {} }))

vi.mock("@/hooks/useDismissStack", () => ({ default: () => () => {} }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "#000" }) }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => true }))
vi.mock("@/hooks/useRefetchAfterSocketGap", () => ({ default: () => {} }))

vi.mock("@/components/ui/view", () => ({
	default: ({ children }: { children?: ReactNode }) => children,
	GestureHandlerScrollView: ({ children }: { children?: ReactNode }) => children
}))
vi.mock("@/components/ui/text", () => ({ default: ({ children }: { children?: ReactNode }) => createElement("span", null, children) }))
vi.mock("@/components/ui/button", () => ({ default: ({ children }: { children?: ReactNode }) => createElement("button", null, children) }))
vi.mock("@/components/ui/pressables", () => ({ PressableScale: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("@/components/ui/loadingView", () => ({ LoadingView: () => "spinner" }))
vi.mock("@/components/ui/safeAreaView", () => ({
	default: ({ children }: { children?: ReactNode }) => children,
	ScreenBody: ({ children }: { children?: ReactNode }) => children
}))
vi.mock("@/components/lazyWrapper", () => ({ LazyWrapper: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/dismissStack", () => ({ default: () => null }))
vi.mock("@/components/ui/settingsHeader", () => ({ default: () => null }))
vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))
vi.mock("@/components/ui/menu", () => {
	const Menu = ({ buttons, children }: { buttons: MenuButton[]; children?: ReactElement<{ children?: ReactNode }> }) => {
		mocks.buttons.set(buttons.map(button => button.id).join(","), buttons)

		return children
	}

	return { default: Menu, Menu }
})
vi.mock("@/components/ui/virtualList", () => ({
	default: ({ data, renderItem }: { data: unknown[]; renderItem: (info: { item: unknown; index: number }) => ReactNode }) =>
		data.map((item, index) => createElement("li", { key: index }, renderItem({ item, index })))
}))

vi.mock("@/features/notes/notes", () => ({ default: { renameTag: mocks.renameTag } }))
vi.mock("@/features/notes/notesViewModePreference", () => ({ useNotesViewMode: () => ["tags"] }))
vi.mock("@/features/notes/notesTagsSortPreference", () => ({ useNotesTagsSortBy: () => ["notesCountDesc"] }))
vi.mock("@/features/notes/notesOffline", () => ({ default: { sync: vi.fn() } }))
vi.mock("@/features/notes/store/useNotesOffline.store", () => ({
	default: (selector: (state: unknown) => unknown) => selector({ marked: {} })
}))
vi.mock("@/features/notes/components/note", () => ({ default: () => null }))
vi.mock("@/features/notes/components/note/menu", () => ({ createNoteSubButtons: () => [] }))
vi.mock("@/features/notes/components/header", () => ({
	default: ({ visibleTags }: { visibleTags: NoteTag[] }) => {
		mocks.selectableTags = visibleTags

		return null
	}
}))
vi.mock("@/features/notes/components/tag", () => ({
	default: ({ info, notesForTag }: { info: { item: NoteTag }; notesForTag: Note[] }) =>
		`${info.item.uuid}:${notesForTag.map(note => note.uuid).join(",")}`
}))
vi.mock("@/features/contacts/hooks/useBlockedUsers", () => ({ default: () => ({ userIds: mocks.blockedUserIds }) }))

import { cleanup, render, waitFor } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import { createElement, type ComponentType, type ReactElement, type ReactNode } from "react"
import queryClient from "@/queries/client"
import { BASE_QUERY_KEY as NOTES_KEY } from "@/features/notes/queries/useNotesQuery"
import { BASE_QUERY_KEY as TAGS_KEY } from "@/features/notes/queries/useNotesTags.query"
import { type MenuButton } from "@/components/ui/menu"
import { type Note, type NoteTag } from "@/types"
import { UNTAGGED_TAG_UUID } from "@/features/notes/utils"
import NoteTags from "@/features/notes/screens/noteTags"
import TagMenu from "@/features/notes/components/tag/menu"
import Notes from "@/features/notes/components"

const makeTag = (uuid: string, name: string | undefined = `tag-${uuid}`): NoteTag => ({
	uuid,
	name,
	favorite: false,
	editedTimestamp: 0n,
	createdTimestamp: 0n,
	undecryptable: false
})

const undecryptableTag: NoteTag = { ...makeTag("bad"), name: undefined, undecryptable: true }

const makeNote = (uuid: string, ownerId: bigint, tags: NoteTag[]) => ({ uuid, ownerId, tags, participants: [] }) as unknown as Note

function mount(Screen: ComponentType): HTMLElement {
	return render(createElement(QueryClientProvider, { client: queryClient }, createElement(Screen))).container
}

const settled = () => waitFor(() => expect(queryClient.isFetching()).toBe(0))

function menuButtons(): MenuButton[] {
	expect(mocks.buttons.size).toBe(1)

	return [...mocks.buttons.values()][0] ?? []
}

beforeEach(() => {
	queryClient.clear()
	vi.clearAllMocks()
	mocks.buttons.clear()
	mocks.params = { uuids: "n1" }
	mocks.blockedUserIds = new Set()
	mocks.sdk.listNotes.mockRejectedValue(new Error("unreachable"))
	mocks.sdk.listNoteTags.mockRejectedValue(new Error("unreachable"))
})

// No vitest globals, so testing-library's auto-cleanup never runs: unmount observers explicitly.
afterEach(() => {
	cleanup()
})

describe("note tags screen", () => {
	beforeEach(() => {
		queryClient.setQueryData([NOTES_KEY], [makeNote("n1", 1n, [])])
	})

	it("keeps the cached tags when their refresh fails", async () => {
		queryClient.setQueryData([TAGS_KEY], [makeTag("t1", "work")])

		const container = mount(NoteTags)

		await waitFor(() => expect(queryClient.getQueryState([TAGS_KEY])?.status).toBe("error"))
		await settled()

		expect(container.textContent).toContain("work")
		expect(container.textContent).not.toContain("note_tags_error")
	})

	it.each([
		["nothing", undefined],
		["an empty list", []]
	])("shows the error with a retry when a read fails over %s", async (_, cached) => {
		if (cached) {
			queryClient.setQueryData([TAGS_KEY], cached)
		}

		const container = mount(NoteTags)

		await waitFor(() => expect(container.textContent).toContain("note_tags_error"))

		expect(container.querySelector("button")?.textContent).toBe("reload")
	})

	it("offers no rename for a tag that cannot be decrypted", async () => {
		queryClient.setQueryData([TAGS_KEY], [undecryptableTag])
		mount(NoteTags)

		await settled()

		expect(menuButtons().map(button => button.id)).toEqual(["tagged", "delete"])
	})
})

describe("rename tag prompt", () => {
	const tag = makeTag("t1", "work")

	it.each([
		{
			name: "note tags screen",
			mountMenu: async () => {
				queryClient.setQueryData([NOTES_KEY], [makeNote("n1", 1n, [])])
				queryClient.setQueryData([TAGS_KEY], [tag])
				mount(NoteTags)

				await settled()
			}
		},
		{
			name: "tags view",
			mountMenu: async () => {
				mount(() => <TagMenu origin="tags" tag={tag}>{null}</TagMenu>)
			}
		}
	])("asks to rename the current name in the $name", async ({ mountMenu }) => {
		mocks.inputPrompt.mockResolvedValue("office")

		await mountMenu()
		await menuButtons()
			.find(button => button.id === "rename")
			?.onPress?.()

		expect(mocks.inputPrompt.mock.calls[0]?.[0]).toEqual({
			title: "rename_tag",
			message: "enter_new_name",
			defaultValue: "work",
			cancelText: "cancel",
			okText: "rename"
		})
		expect(mocks.renameTag).toHaveBeenCalledWith({ tag, newName: "office" })
	})
})

describe("tags view rows", () => {
	it("leave out the notes of blocked owners, in their notes and in the order by count", async () => {
		const project = makeTag("project")
		const work = makeTag("work")

		mocks.params = {}
		mocks.blockedUserIds = new Set([9n])
		queryClient.setQueryData([TAGS_KEY], [project, work])
		queryClient.setQueryData(
			[NOTES_KEY],
			[
				makeNote("b1", 9n, [project]),
				makeNote("b2", 9n, [project]),
				makeNote("m1", 1n, [project, work]),
				makeNote("m2", 1n, [work]),
				makeNote("b3", 9n, []),
				makeNote("m3", 1n, [])
			]
		)

		const container = mount(Notes)

		await settled()

		expect([...container.querySelectorAll("li")].map(row => row.textContent)).toEqual(["work:m1,m2", "project:m1", `${UNTAGGED_TAG_UUID}:m3`])
	})

	it("offer only real tags to select all, not the row of untagged notes", async () => {
		const work = makeTag("work")

		mocks.params = {}
		queryClient.setQueryData([TAGS_KEY], [work])
		queryClient.setQueryData([NOTES_KEY], [makeNote("m1", 1n, [work]), makeNote("m2", 1n, [])])

		const container = mount(Notes)

		await settled()

		expect([...container.querySelectorAll("li")].map(row => row.textContent)).toEqual(["work:m1", `${UNTAGGED_TAG_UUID}:m2`])
		expect(mocks.selectableTags).toEqual([work])
	})
})
