import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { Note, NoteTag } from "@filen/sdk-rs"
import { mockNote, mockNoteTag } from "@/tests/fixtures/notes"

// Mock boundary matching notesActions.test.ts / notesTags.test.ts: the real sdk client module
// imports a Vite `?worker`, unresolvable under node vitest.
const {
	setNotePinnedOp,
	setNoteFavoritedOp,
	duplicateNoteOp,
	setNoteTypeOp,
	archiveNoteOp,
	restoreNoteOp,
	trashNoteOp,
	deleteNoteOp,
	removeNoteParticipant,
	addTagToNoteOp,
	removeTagFromNoteOp
} = vi.hoisted(() => ({
	setNotePinnedOp: vi.fn(),
	setNoteFavoritedOp: vi.fn(),
	duplicateNoteOp: vi.fn(),
	setNoteTypeOp: vi.fn(),
	archiveNoteOp: vi.fn(),
	restoreNoteOp: vi.fn(),
	trashNoteOp: vi.fn(),
	deleteNoteOp: vi.fn(),
	removeNoteParticipant: vi.fn(),
	addTagToNoteOp: vi.fn(),
	removeTagFromNoteOp: vi.fn()
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		setNotePinned: setNotePinnedOp,
		setNoteFavorited: setNoteFavoritedOp,
		duplicateNote: duplicateNoteOp,
		setNoteType: setNoteTypeOp,
		archiveNote: archiveNoteOp,
		restoreNote: restoreNoteOp,
		trashNote: trashNoteOp,
		deleteNote: deleteNoteOp,
		removeNoteParticipant,
		addTagToNote: addTagToNoteOp,
		removeTagFromNote: removeTagFromNoteOp
	}
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import { queryClient as testQueryClient } from "@/queries/client"
import { ACCOUNT_QUERY_KEY } from "@/queries/account"
import { NOTES_QUERY_KEY, notesQueryGet } from "@/features/notes/queries/notes"
import {
	setPinnedNotes,
	setFavoritedNotes,
	setTypeNotes,
	duplicateNotes,
	archiveNotes,
	restoreNotes,
	trashNotes,
	deleteNotesPermanently,
	leaveNotes,
	setTagOnNotes,
	revertNoteDispositions
} from "@/features/notes/lib/bulk"
import { testUuid } from "@/tests/support/uuid"

beforeEach(() => {
	vi.clearAllMocks()
	testQueryClient.clear()
})

function setCurrentUser(id: bigint): void {
	testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id })
}

describe("setPinnedNotes / setFavoritedNotes — explicit-target dispatch", () => {
	it("drives every selected note to the SAME target value, not each note's own opposite", async () => {
		const pinned = mockNote({ uuid: testUuid("a"), pinned: true })
		const alreadyUnpinned = mockNote({ uuid: testUuid("b"), pinned: false })
		setNotePinnedOp.mockImplementation((note: Note, pinnedValue: boolean) => Promise.resolve({ ...note, pinned: pinnedValue }))

		await setPinnedNotes([pinned, alreadyUnpinned], false)

		// `pinned` differs from the target (false) — setNotePinned's guard lets it through to the SDK.
		expect(setNotePinnedOp).toHaveBeenCalledWith(pinned, false)
		// `alreadyUnpinned` already matches the target — setNotePinned's own idempotency guard no-ops it
		// before ever reaching the SDK.
		expect(setNotePinnedOp).not.toHaveBeenCalledWith(alreadyUnpinned, expect.anything())
	})

	it("setFavoritedNotes fans out to every selected note and upserts the results", async () => {
		const noteA = mockNote({ uuid: testUuid("a"), favorite: false })
		const noteB = mockNote({ uuid: testUuid("b"), favorite: false })
		setNoteFavoritedOp.mockImplementation((note: Note) => Promise.resolve({ ...note, favorite: true }))

		const outcome = await setFavoritedNotes([noteA, noteB], true)

		expect(outcome.succeeded).toHaveLength(2)
		expect(outcome.failed).toHaveLength(0)
		expect(notesQueryGet()).toEqual(
			expect.arrayContaining([
				{ ...noteA, favorite: true },
				{ ...noteB, favorite: true }
			])
		)
	})
})

describe("duplicateNotes / setTypeNotes", () => {
	it("duplicateNotes reuses duplicateNote per selected note and upserts the duplicate into the cache", async () => {
		const original = mockNote({ uuid: testUuid("orig") })
		const duplicated = mockNote({ uuid: testUuid("dup") })
		duplicateNoteOp.mockResolvedValueOnce({ original, duplicated })

		const outcome = await duplicateNotes([original])

		expect(duplicateNoteOp).toHaveBeenCalledExactlyOnceWith(original)
		// runBulk's `succeeded` echoes back the ORIGINAL input item (the unit it dispatched over), not
		// duplicateNote's own return value — mirrors every other bulk helper here and drive's own
		// trashItems/restoreItems precedent. The actual duplicate lands in the cache instead.
		expect(outcome.succeeded).toEqual([original])
		expect(notesQueryGet()).toEqual(expect.arrayContaining([duplicated]))
	})

	it("setTypeNotes converts every selected note to the given type in the cache", async () => {
		const noteA = mockNote({ uuid: testUuid("a"), noteType: "text" })
		const noteB = mockNote({ uuid: testUuid("b"), noteType: "text" })
		setNoteTypeOp.mockImplementation((note: Note) => Promise.resolve({ ...note, noteType: "md" }))

		const outcome = await setTypeNotes([noteA, noteB], "md")

		expect(setNoteTypeOp).toHaveBeenCalledTimes(2)
		expect(outcome.succeeded).toEqual([noteA, noteB])
		expect(notesQueryGet()?.map(n => n.noteType)).toEqual(["md", "md"])
	})
})

describe("archiveNotes / restoreNotes / trashNotes — partial-success aggregation", () => {
	it("a rejected item lands in `failed`, others still succeed", async () => {
		setCurrentUser(1n)
		const okNote = mockNote({ uuid: testUuid("a"), ownerId: 1n })
		const failNote = mockNote({ uuid: testUuid("b"), ownerId: 1n })
		archiveNoteOp.mockImplementation((note: Note) =>
			note.uuid === failNote.uuid ? Promise.reject(new Error("owner_only")) : Promise.resolve({ ...note, archive: true })
		)

		const outcome = await archiveNotes([okNote, failNote])

		// runBulk's `succeeded` echoes back the ORIGINAL input item, not archiveNote's own return value.
		expect(outcome.succeeded).toEqual([okNote])
		expect(outcome.failed).toHaveLength(1)
		expect(outcome.failed[0]?.item).toBe(failNote)
		expect(notesQueryGet()).toEqual(expect.arrayContaining([{ ...okNote, archive: true }]))
	})

	it("restoreNotes calls restoreNote per selected note and upserts the restored note into the cache", async () => {
		const note = mockNote({ archive: true })
		restoreNoteOp.mockResolvedValueOnce({ ...note, archive: false })

		const outcome = await restoreNotes([note])

		expect(restoreNoteOp).toHaveBeenCalledExactlyOnceWith(note)
		expect(outcome.succeeded).toEqual([note])
		expect(notesQueryGet()).toEqual([{ ...note, archive: false }])
	})

	it("trashNotes calls trashNote per selected note, no beforeCacheRemoval plumbing needed", async () => {
		const note = mockNote()
		trashNoteOp.mockResolvedValueOnce({ ...note, trash: true })

		const outcome = await trashNotes([note])

		expect(trashNoteOp).toHaveBeenCalledExactlyOnceWith(note)
		expect(outcome.succeeded).toEqual([note])
		expect(notesQueryGet()).toEqual([{ ...note, trash: true }])
	})
})

describe("revertNoteDispositions — a trash or archive's Undo", () => {
	it("restores each note as it was before, re-archiving one trashed out of the archive", async () => {
		setCurrentUser(1n)
		const plain = mockNote({ uuid: testUuid("a"), ownerId: 1n })
		const archived = mockNote({ uuid: testUuid("b"), ownerId: 1n, archive: true })
		restoreNoteOp.mockImplementation((note: Note) => Promise.resolve({ ...note, trash: false, archive: false }))
		archiveNoteOp.mockImplementation((note: Note) => Promise.resolve({ ...note, archive: true }))

		const outcome = await revertNoteDispositions([plain, archived])

		expect(outcome.succeeded).toEqual([plain, archived])
		// Called although `before` reads as neither trashed nor archived.
		expect(restoreNoteOp).toHaveBeenCalledTimes(2)
		expect(archiveNoteOp).toHaveBeenCalledExactlyOnceWith({ ...archived, trash: false, archive: false })
		expect(notesQueryGet()).toEqual(expect.arrayContaining([plain, archived]))
	})

	it("keeps what changed on the row since the action it reverts", async () => {
		const before = mockNote({ title: "before" })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [{ ...before, trash: true, title: "renamed since" }])
		restoreNoteOp.mockImplementationOnce((note: Note) => Promise.resolve({ ...note, trash: false, archive: false }))

		await revertNoteDispositions([before])

		expect(notesQueryGet()).toEqual([{ ...before, title: "renamed since" }])
	})

	it("fails a note whose restore failed, without re-archiving it", async () => {
		const archived = mockNote({ uuid: testUuid("c"), archive: true })
		restoreNoteOp.mockRejectedValueOnce(new Error("nope"))

		const outcome = await revertNoteDispositions([archived])

		expect(outcome.failed).toHaveLength(1)
		expect(archiveNoteOp).not.toHaveBeenCalled()
	})
})

describe("deleteNotesPermanently / leaveNotes — per-note beforeCacheRemoval", () => {
	it("deleteNotesPermanently fires beforeCacheRemoval once per successfully deleted note", async () => {
		const noteA = mockNote({ uuid: testUuid("a"), trash: true })
		const noteB = mockNote({ uuid: testUuid("b"), trash: true })
		deleteNoteOp.mockResolvedValue(undefined)
		const beforeCacheRemoval = vi.fn()

		await deleteNotesPermanently([noteA, noteB], { beforeCacheRemoval })

		expect(beforeCacheRemoval).toHaveBeenCalledWith(noteA)
		expect(beforeCacheRemoval).toHaveBeenCalledWith(noteB)
		expect(beforeCacheRemoval).toHaveBeenCalledTimes(2)
	})

	it("leaveNotes calls removeNoteParticipant with the current user's id per selected note", async () => {
		setCurrentUser(9n)
		const note = mockNote({ ownerId: 1n })
		removeNoteParticipant.mockResolvedValueOnce(note)

		const outcome = await leaveNotes([note])

		expect(removeNoteParticipant).toHaveBeenCalledExactlyOnceWith(note, 9n)
		expect(outcome.succeeded).toEqual([note])
	})

	it("leaveNotes fails the item (no crash) when there is no resolved current user", async () => {
		const note = mockNote()

		const outcome = await leaveNotes([note])

		expect(outcome.failed).toHaveLength(1)
		expect(removeNoteParticipant).not.toHaveBeenCalled()
	})
})

describe("setTagOnNotes — checked true adds, checked false removes", () => {
	it("checked=true calls addTagToNote for every selected note", async () => {
		const tag = mockNoteTag()
		const noteA = mockNote({ uuid: testUuid("a"), tags: [] })
		const noteB = mockNote({ uuid: testUuid("b"), tags: [] })
		addTagToNoteOp.mockImplementation((note: Note, t: NoteTag) => Promise.resolve({ note: { ...note, tags: [t] }, tag: t }))

		const outcome = await setTagOnNotes([noteA, noteB], tag, true)

		expect(addTagToNoteOp).toHaveBeenCalledTimes(2)
		expect(removeTagFromNoteOp).not.toHaveBeenCalled()
		expect(outcome.succeeded).toHaveLength(2)
	})

	it("checked=false calls removeTagFromNote for every selected note", async () => {
		const tag = mockNoteTag()
		const note = mockNote({ tags: [tag] })
		removeTagFromNoteOp.mockResolvedValueOnce({ ...note, tags: [] })

		const outcome = await setTagOnNotes([note], tag, false)

		expect(removeTagFromNoteOp).toHaveBeenCalledExactlyOnceWith(note, tag)
		expect(addTagToNoteOp).not.toHaveBeenCalled()
		expect(outcome.succeeded).toEqual([note])
		expect(notesQueryGet()).toEqual([{ ...note, tags: [] }])
	})
})

describe("onSettled — what an activity toast counts", () => {
	it("is told once per note as it settles, failures included", async () => {
		const noteA = mockNote({ uuid: testUuid("a"), trash: true })
		const noteB = mockNote({ uuid: testUuid("b"), trash: true })
		deleteNoteOp.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("boom"))
		const onSettled = vi.fn()

		const outcome = await deleteNotesPermanently([noteA, noteB], undefined, onSettled)

		expect(outcome.failed).toHaveLength(1)
		expect(onSettled.mock.calls).toEqual([
			[1, 2],
			[2, 2]
		])
	})

	it("threads through the bulk bar's helpers too", async () => {
		const note = mockNote({ archive: false, trash: false })
		trashNoteOp.mockResolvedValueOnce({ ...note, trash: true })
		const onSettled = vi.fn()

		await trashNotes([note], onSettled)

		expect(onSettled).toHaveBeenCalledExactlyOnceWith(1, 1)
	})
})
