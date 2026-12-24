// @vitest-environment happy-dom

// The notes header over selected tags: a tag changed after it was selected must be offered, and sent, as it is now.
// The queries, the selection store, the menu builder and runBulk are real.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const mocks = vi.hoisted(() => ({
	rightItems: [] as HeaderItem[],
	favoriteTag: vi.fn()
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))
vi.mock("@/queries/client", async () => await (await import("@/tests/mocks/queryClient")).createQueryClientMock())
vi.mock("@/lib/auth", () => ({ default: {}, useStringifiedClient: () => ({ userId: 1n }) }))
vi.mock("@/lib/router", () => ({ router: { push: vi.fn() } }))
vi.mock("@/lib/promptFlow", () => ({ confirmPrompt: vi.fn(), inputPrompt: vi.fn() }))
vi.mock("@/lib/share", () => ({ shareTmpFile: vi.fn() }))
vi.mock("@/lib/documentPicker", () => ({ pickDocuments: vi.fn() }))
vi.mock("expo-router", () => ({ useLocalSearchParams: () => ({}) }))

vi.mock("@/components/ui/header", () => ({
	default: ({ rightItems }: { rightItems: HeaderItem[] }) => {
		mocks.rightItems = rightItems

		return null
	}
}))
vi.mock("@/components/ui/sortFieldMenu", () => ({ buildSortFieldButton: vi.fn() }))
vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))

vi.mock("@/features/notes/notes", () => ({ default: { favoriteTag: mocks.favoriteTag } }))
vi.mock("@/features/notes/notesOffline", () => ({ default: {} }))
vi.mock("@/features/notes/notesViewModePreference", () => ({ useNotesViewMode: () => ["tags", vi.fn()] }))
vi.mock("@/features/notes/notesTagsSortPreference", () => ({ useNotesTagsSortBy: () => ["nameAsc", vi.fn()] }))
vi.mock("@/features/notes/components/note/menu", () => ({ NOTE_TYPE_OPTIONS: [], NOTE_TYPE_LABEL_KEY: {} }))
vi.mock("@/features/notes/components/notesActions", () => ({ createNoteFlow: vi.fn(), createTagFlow: vi.fn() }))

import { act, cleanup, render } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import queryClient from "@/queries/client"
import { BASE_QUERY_KEY as TAGS_KEY } from "@/features/notes/queries/useNotesTags.query"
import useNotesStore from "@/features/notes/store/useNotes.store"
import { type HeaderItem } from "@/components/ui/header"
import { type NoteTag } from "@/types"
import Header from "@/features/notes/components/header"

const makeTag = (uuid: string, favorite: boolean): NoteTag => ({
	uuid,
	name: uuid,
	favorite,
	editedTimestamp: 0n,
	createdTimestamp: 0n,
	undecryptable: false
})

function mountWith(tags: NoteTag[], selected: NoteTag[]) {
	queryClient.setQueryData([TAGS_KEY], tags)
	useNotesStore.getState().setSelectedTags(selected)

	render(
		<QueryClientProvider client={queryClient}>
			<Header
				setSearchQuery={() => {}}
				visibleNotes={[]}
				visibleTags={tags}
			/>
		</QueryClientProvider>
	)
}

async function changeTags(tags: NoteTag[]) {
	await act(async () => {
		queryClient.setQueryData([TAGS_KEY], tags)
		// Observers are told on the next macrotask.
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

function bulkFavorite() {
	return mocks.rightItems.flatMap(item => (item.type === "ellipsisMenu" ? item.buttons : [])).find(button => button.id === "bulkFavorite")
}

beforeEach(() => {
	queryClient.clear()
	vi.clearAllMocks()
	mocks.rightItems = []
	useNotesStore.getState().clearSelectedTags()
})

// No vitest globals, so testing-library's auto-cleanup never runs: unmount observers explicitly.
afterEach(() => {
	cleanup()
})

describe("bulk favorite over tags changed after their selection", () => {
	it("unfavorites a tag that was favorited in the meantime", async () => {
		const plain = makeTag("a", false)
		const favorited = makeTag("b", true)
		const nowFavorited = makeTag("a", true)

		mountWith([plain, favorited], [plain, favorited])
		await changeTags([nowFavorited, favorited])

		await act(async () => {
			await bulkFavorite()?.onPress?.()
		})

		expect(mocks.favoriteTag.mock.calls.map(([params]) => params)).toEqual([
			{ tag: nowFavorited, favorite: false },
			{ tag: favorited, favorite: false }
		])
		expect(useNotesStore.getState().selectedTags).toEqual([])
	})

	it("offers to favorite again once the only favorite is gone", async () => {
		const favorited = makeTag("a", true)

		mountWith([favorited], [favorited])

		expect(bulkFavorite()?.title).toBe("unfavorite_selected")

		await changeTags([makeTag("a", false)])

		expect(bulkFavorite()?.title).toBe("favorite_selected")
	})
})
