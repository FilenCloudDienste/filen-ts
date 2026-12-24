import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { Note, NoteTag } from "@filen/sdk-rs"
import { mockNote, mockNoteTag } from "@/tests/fixtures/notes"

const { createNoteTagOp, renameNoteTagOp, deleteNoteTagOp, setNoteTagFavoritedOp, addTagToNoteOp, removeTagFromNoteOp } = vi.hoisted(
	() => ({
		createNoteTagOp: vi.fn(),
		renameNoteTagOp: vi.fn(),
		deleteNoteTagOp: vi.fn(),
		setNoteTagFavoritedOp: vi.fn(),
		addTagToNoteOp: vi.fn(),
		removeTagFromNoteOp: vi.fn()
	})
)

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		createNoteTag: createNoteTagOp,
		renameNoteTag: renameNoteTagOp,
		deleteNoteTag: deleteNoteTagOp,
		setNoteTagFavorited: setNoteTagFavoritedOp,
		addTagToNote: addTagToNoteOp,
		removeTagFromNote: removeTagFromNoteOp
	}
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import { queryClient as testQueryClient } from "@/queries/client"
import { NOTES_QUERY_KEY, notesQueryGet } from "@/features/notes/queries/notes"
import { NOTE_TAGS_QUERY_KEY, noteTagsQueryGet } from "@/features/notes/queries/noteTags"
import {
	createNoteTag,
	renameNoteTag,
	deleteNoteTag,
	setNoteTagFavorited,
	addTagToNote,
	removeTagFromNote
} from "@/features/notes/lib/tags"
import { createTagForNote } from "@/features/notes/lib/createTagForNote"
import { testUuid } from "@/tests/support/uuid"

beforeEach(() => {
	vi.clearAllMocks()
	testQueryClient.clear()
})

describe("createNoteTag — reserved-name rejection", () => {
	it.each(["all", "favorites", "pinned", "All", "FAVORITES", "  pinned  "])("rejects %j without calling the worker", async name => {
		const outcome = await createNoteTag(name)

		expect(outcome.status).toBe("error")
		expect(createNoteTagOp).not.toHaveBeenCalled()
	})

	it("creates a non-reserved, trimmed name and upserts the tags cache", async () => {
		const tag = mockNoteTag({ name: "work" })
		createNoteTagOp.mockResolvedValueOnce(tag)

		const outcome = await createNoteTag("  work  ")

		expect(createNoteTagOp).toHaveBeenCalledExactlyOnceWith("work")
		expect(outcome).toEqual({ status: "success", item: tag })
		expect(noteTagsQueryGet()).toEqual([tag])
	})

	it("returns an error outcome on rejection", async () => {
		createNoteTagOp.mockRejectedValueOnce(new Error("fail"))

		const outcome = await createNoteTag("work")

		expect(outcome.status).toBe("error")
	})

	it("succeeds with a completely empty notes list (no note argument, none needed)", async () => {
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [])
		const tag = mockNoteTag({ name: "solo" })
		createNoteTagOp.mockResolvedValueOnce(tag)

		const outcome = await createNoteTag("solo")

		expect(outcome).toEqual({ status: "success", item: tag })
		expect(noteTagsQueryGet()).toEqual([tag])
		// The standalone path never touches the notes list — unlike the note-scoped "createTag" dialog
		// flow (useNoteDialogHost's handleCreateTagSubmit), which also calls addTagToNote.
		expect(notesQueryGet()).toEqual([])
		expect(addTagToNoteOp).not.toHaveBeenCalled()
	})
})

describe("renameNoteTag", () => {
	it("rejects a reserved name without calling the worker", async () => {
		const outcome = await renameNoteTag(mockNoteTag(), "Favorites")

		expect(outcome.status).toBe("error")
		expect(renameNoteTagOp).not.toHaveBeenCalled()
	})

	it("renames the tag and patches its name onto every cached note row carrying it", async () => {
		const tag = mockNoteTag({ uuid: testUuid("t"), name: "old" })
		const renamed = { ...tag, name: "new" }
		const noteWithTag = mockNote({ uuid: testUuid("a"), tags: [tag] })
		const noteWithoutTag = mockNote({ uuid: testUuid("b"), tags: [] })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [noteWithTag, noteWithoutTag])
		renameNoteTagOp.mockResolvedValueOnce(renamed)

		const outcome = await renameNoteTag(tag, "new")

		expect(outcome).toEqual({ status: "success", item: renamed })
		expect(noteTagsQueryGet()).toEqual([renamed])
		expect(notesQueryGet()).toEqual([{ ...noteWithTag, tags: [renamed] }, noteWithoutTag])
	})
})

describe("deleteNoteTag", () => {
	it("removes the tag from the tags cache and strips it from every cached note row", async () => {
		const tag = mockNoteTag({ uuid: testUuid("t") })
		const otherTag = mockNoteTag({ uuid: testUuid("other") })
		const noteWithTag = mockNote({ uuid: testUuid("a"), tags: [tag, otherTag] })
		const noteWithoutTag = mockNote({ uuid: testUuid("b"), tags: [otherTag] })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [noteWithTag, noteWithoutTag])
		testQueryClient.setQueryData(NOTE_TAGS_QUERY_KEY, [tag, otherTag])
		deleteNoteTagOp.mockResolvedValueOnce(undefined)

		const outcome = await deleteNoteTag(tag)

		expect(outcome).toEqual({ status: "success" })
		expect(noteTagsQueryGet()).toEqual([otherTag])
		expect(notesQueryGet()).toEqual([
			{ ...noteWithTag, tags: [otherTag] },
			{ ...noteWithoutTag, tags: [otherTag] }
		])
	})

	it("returns an error outcome on rejection, without patching either cache", async () => {
		const tag = mockNoteTag()
		testQueryClient.setQueryData(NOTE_TAGS_QUERY_KEY, [tag])
		deleteNoteTagOp.mockRejectedValueOnce(new Error("fail"))

		const outcome = await deleteNoteTag(tag)

		expect(outcome.status).toBe("error")
		expect(noteTagsQueryGet()).toEqual([tag])
	})
})

describe("setNoteTagFavorited", () => {
	it("no-ops when the requested state matches the current one", async () => {
		const tag = mockNoteTag({ favorite: true })

		await expect(setNoteTagFavorited(tag, true)).resolves.toEqual({ status: "success", item: tag })
		expect(setNoteTagFavoritedOp).not.toHaveBeenCalled()
	})

	it("favorites and upserts the result", async () => {
		const tag = mockNoteTag({ favorite: false })
		const updated = { ...tag, favorite: true }
		setNoteTagFavoritedOp.mockResolvedValueOnce(updated)

		const outcome = await setNoteTagFavorited(tag, true)

		expect(setNoteTagFavoritedOp).toHaveBeenCalledExactlyOnceWith(tag, true)
		expect(outcome).toEqual({ status: "success", item: updated })
	})
})

describe("addTagToNote — idempotent", () => {
	it("is a no-op (no worker call) when the note already carries the tag", async () => {
		const tag = mockNoteTag()
		const note = mockNote({ tags: [tag] })

		const outcome = await addTagToNote(note, tag)

		expect(outcome).toEqual({ status: "success", item: note })
		expect(addTagToNoteOp).not.toHaveBeenCalled()
	})

	it("adds the tag and patches both the note and tag caches", async () => {
		const tag = mockNoteTag()
		const note = mockNote({ tags: [] })
		const updatedNote = { ...note, tags: [tag] }
		addTagToNoteOp.mockResolvedValueOnce({ note: updatedNote, tag })

		const outcome = await addTagToNote(note, tag)

		expect(addTagToNoteOp).toHaveBeenCalledExactlyOnceWith(note, tag)
		expect(outcome).toEqual({ status: "success", item: updatedNote })
		expect(notesQueryGet()).toEqual([updatedNote])
		expect(noteTagsQueryGet()).toEqual([tag])
	})
})

describe("removeTagFromNote — idempotent", () => {
	it("is a no-op (no worker call) when the note does not carry the tag", async () => {
		const tag = mockNoteTag()
		const note = mockNote({ tags: [] })

		const outcome = await removeTagFromNote(note, tag)

		expect(outcome).toEqual({ status: "success", item: note })
		expect(removeTagFromNoteOp).not.toHaveBeenCalled()
	})

	it("removes the tag and upserts the result", async () => {
		const tag = mockNoteTag()
		const note = mockNote({ tags: [tag] })
		const updated = { ...note, tags: [] }
		removeTagFromNoteOp.mockResolvedValueOnce(updated)

		const outcome = await removeTagFromNote(note, tag)

		expect(removeTagFromNoteOp).toHaveBeenCalledExactlyOnceWith(note, tag)
		expect(outcome).toEqual({ status: "success", item: updated })
		expect(notesQueryGet()).toEqual([updated])
	})
})

describe("overlapping tag changes on one note", () => {
	const work = mockNoteTag({ uuid: testUuid("work"), name: "Work" })
	const home = mockNoteTag({ uuid: testUuid("home"), name: "Home" })
	const urgent = mockNoteTag({ uuid: testUuid("urgent"), name: "Urgent" })

	// The SDK answers with the snapshot it was handed plus or minus the one tag.
	beforeEach(() => {
		addTagToNoteOp.mockImplementation((n: Note, tag: NoteTag) => Promise.resolve({ note: { ...n, tags: [...n.tags, tag] }, tag }))
		removeTagFromNoteOp.mockImplementation((n: Note, tag: NoteTag) =>
			Promise.resolve({ ...n, tags: n.tags.filter(t => t.uuid !== tag.uuid) })
		)
	})

	it("keeps every added tag, and a title renamed meanwhile", async () => {
		const note = mockNote({ title: "before" })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [{ ...note, title: "renamed" }])

		const outcomes = await Promise.all([addTagToNote(note, work), addTagToNote(note, home), addTagToNote(note, urgent)])

		expect(notesQueryGet()).toEqual([{ ...note, title: "renamed", tags: [work, home, urgent] }])
		expect(outcomes[2]).toEqual({ status: "success", item: { ...note, title: "renamed", tags: [work, home, urgent] } })
	})

	it("keeps every removal", async () => {
		const note = mockNote({ tags: [work, home, urgent] })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [note])

		await Promise.all([removeTagFromNote(note, work), removeTagFromNote(note, urgent)])

		expect(notesQueryGet()).toEqual([{ ...note, tags: [home] }])
	})

	it("replaces a tag the row already carries in place", async () => {
		const note = mockNote({ tags: [] })
		const updated = { ...work, editedTimestamp: work.editedTimestamp + 1n }
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [{ ...note, tags: [work, home] }])
		addTagToNoteOp.mockResolvedValueOnce({ note: { ...note, tags: [updated] }, tag: updated })

		await addTagToNote(note, work)

		expect(notesQueryGet()).toEqual([{ ...note, tags: [updated, home] }])
	})
})

describe("createTagForNote", () => {
	it("retrying after the tagging half failed reuses the created tag instead of creating a duplicate", async () => {
		const note = mockNote()
		const tag = mockNoteTag({ uuid: testUuid("t"), name: "work" })
		createNoteTagOp.mockResolvedValueOnce(tag)
		addTagToNoteOp.mockRejectedValueOnce(new Error("offline"))

		const first = await createTagForNote(note, " work ", undefined)

		expect(first.status).toBe("error")
		expect(first.status === "error" ? first.created : undefined).toEqual({ name: "work", tag })

		addTagToNoteOp.mockResolvedValueOnce({ note: { ...note, tags: [tag] }, tag })

		const retry = await createTagForNote(note, "work", first.status === "error" ? first.created : undefined)

		expect(retry).toEqual({ status: "success" })
		expect(createNoteTagOp).toHaveBeenCalledTimes(1)
		expect(addTagToNoteOp).toHaveBeenCalledTimes(2)
		expect(addTagToNoteOp).toHaveBeenLastCalledWith(note, tag)
	})

	it("creates a new tag when the name changed or the earlier tag is gone", async () => {
		const note = mockNote()
		const tag = mockNoteTag({ uuid: testUuid("t"), name: "work" })
		const renamed = mockNoteTag({ uuid: testUuid("r"), name: "home" })
		createNoteTagOp.mockResolvedValueOnce(renamed)
		addTagToNoteOp.mockResolvedValueOnce({ note: { ...note, tags: [renamed] }, tag: renamed })

		await createTagForNote(note, "home", { name: "work", tag })

		expect(createNoteTagOp).toHaveBeenCalledExactlyOnceWith("home")

		const again = mockNoteTag({ uuid: testUuid("x"), name: "work" })
		createNoteTagOp.mockResolvedValueOnce(again)
		addTagToNoteOp.mockResolvedValueOnce({ note: { ...note, tags: [again] }, tag: again })

		await createTagForNote(note, "work", { name: "work", tag })

		expect(createNoteTagOp).toHaveBeenLastCalledWith("work")
		expect(createNoteTagOp).toHaveBeenCalledTimes(2)
	})
})
