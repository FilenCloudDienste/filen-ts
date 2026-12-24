// Tag writes over the real query modules: what they leave in the cached tag list and in the notes' own copies.

import { vi, describe, it, expect, beforeEach } from "vitest"

const mocks = vi.hoisted(() => ({
	sdk: { listNotes: vi.fn(), renameNoteTag: vi.fn(), setNoteTagFavorited: vi.fn(), deleteNoteTag: vi.fn() }
}))

vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))
vi.mock("@/lib/decryption", () => ({}))
vi.mock("@/queries/client", async () => await (await import("@/tests/mocks/queryClient")).createQueryClientMock())
vi.mock("@/lib/auth", () => ({
	default: { getSdkClients: async () => ({ authedSdkClient: mocks.sdk }), isSessionActive: () => true }
}))

import queryClient from "@/queries/client"
import { BASE_QUERY_KEY as NOTES_KEY, notesQueryFetch, notesQueryGet } from "@/features/notes/queries/useNotesQuery"
import { BASE_QUERY_KEY as TAGS_KEY } from "@/features/notes/queries/useNotesTags.query"
import { deleteTag, favoriteTag, renameTag } from "@/features/notes/notesTags"
import { type Note, type NoteTag } from "@/types"

const work: NoteTag = {
	uuid: "t1",
	name: "work",
	favorite: false,
	editedTimestamp: 0n,
	createdTimestamp: 0n,
	undecryptable: false
}

const makeNote = (uuid: string, tags: NoteTag[]) => ({ uuid, tags }) as unknown as Note

beforeEach(() => {
	queryClient.clear()
	vi.clearAllMocks()
	queryClient.setQueryData([TAGS_KEY], [work])
	// Like the SDK: the tag it was given, with the written field and the edit time changed.
	mocks.sdk.renameNoteTag.mockImplementation(async (tag: NoteTag, name: string) => ({ ...tag, name, editedTimestamp: 1n }))
	mocks.sdk.setNoteTagFavorited.mockImplementation(async (tag: NoteTag, favorite: boolean) => ({ ...tag, favorite, editedTimestamp: 2n }))
	mocks.sdk.deleteNoteTag.mockResolvedValue(undefined)
	mocks.sdk.listNotes.mockResolvedValue([])
})

describe("a write on a tag held from before another write", () => {
	it.each([
		{
			name: "favorite keeps the new name",
			first: () => renameTag({ tag: work, newName: "office" }),
			second: () => favoriteTag({ tag: work, favorite: true }),
			editedTimestamp: 2n
		},
		{
			name: "rename keeps the favorite",
			first: () => favoriteTag({ tag: work, favorite: true }),
			second: () => renameTag({ tag: work, newName: "office" }),
			editedTimestamp: 1n
		}
	])("$name", async ({ first, second, editedTimestamp }) => {
		queryClient.setQueryData([NOTES_KEY], [makeNote("n1", [work])])

		await first()
		await second()

		const expected = { ...work, name: "office", favorite: true, editedTimestamp }

		expect(queryClient.getQueryData([TAGS_KEY])).toEqual([expected])
		expect(notesQueryGet()?.[0]?.tags).toEqual([expected])
	})
})

describe.each([
	{ name: "rename", write: () => renameTag({ tag: work, newName: "office" }), tags: [{ ...work, name: "office", editedTimestamp: 1n }] },
	{ name: "favorite", write: () => favoriteTag({ tag: work, favorite: true }), tags: [{ ...work, favorite: true, editedTimestamp: 2n }] },
	{ name: "delete", write: () => deleteTag({ tag: work }), tags: [] }
])("$name without a notes list", ({ write, tags }) => {
	it("does not turn a failed read into an empty list", async () => {
		mocks.sdk.listNotes.mockRejectedValue(new Error("unreachable"))

		await expect(notesQueryFetch()).rejects.toThrow("unreachable")
		await write()

		expect(queryClient.getQueryState([NOTES_KEY])).toMatchObject({ status: "error", data: undefined })
		expect(queryClient.getQueryData([TAGS_KEY])).toEqual(tags)
	})

	it("still reaches the list being read", async () => {
		const { promise, resolve: answer } = Promise.withResolvers<Note[]>()

		mocks.sdk.listNotes.mockReturnValue(promise)

		const read = notesQueryFetch()

		await vi.waitFor(() => expect(mocks.sdk.listNotes).toHaveBeenCalledOnce())
		await write()

		expect(notesQueryGet()).toBeUndefined()

		answer([makeNote("n1", [work])])
		await read

		expect(notesQueryGet()?.[0]?.tags).toEqual(tags)
	})
})
