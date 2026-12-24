import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { Note, UserInfo } from "@filen/sdk-rs"
import { hashNoteContent } from "@filen/shared"
import { mockNote } from "@/tests/fixtures/notes"

// Mock boundary matching notesQueries.test.ts: the real sdk client module imports a Vite `?worker`,
// unresolvable under node vitest.
const {
	createNote,
	setNoteTypeOp,
	duplicateNoteOp,
	getNoteContent,
	setNotePinned,
	setNoteFavorited,
	archiveNoteOp,
	restoreNoteOp,
	trashNoteOp,
	deleteNoteOp,
	removeNoteParticipant,
	setNoteTitleOp
} = vi.hoisted(() => ({
	createNote: vi.fn(),
	setNoteTypeOp: vi.fn(),
	duplicateNoteOp: vi.fn(),
	getNoteContent: vi.fn(),
	setNotePinned: vi.fn(),
	setNoteFavorited: vi.fn(),
	archiveNoteOp: vi.fn(),
	restoreNoteOp: vi.fn(),
	trashNoteOp: vi.fn(),
	deleteNoteOp: vi.fn(),
	removeNoteParticipant: vi.fn(),
	setNoteTitleOp: vi.fn()
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		createNote,
		setNoteType: setNoteTypeOp,
		duplicateNote: duplicateNoteOp,
		getNoteContent,
		setNotePinned,
		setNoteFavorited,
		archiveNote: archiveNoteOp,
		restoreNote: restoreNoteOp,
		trashNote: trashNoteOp,
		deleteNote: deleteNoteOp,
		removeNoteParticipant,
		setNoteTitle: setNoteTitleOp
	}
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import { queryClient as testQueryClient } from "@/queries/client"
import { ACCOUNT_QUERY_KEY } from "@/queries/account"
import { NOTES_QUERY_KEY, notesQueryGet, notesQueryNoteAnnounced, notesQueryUpdate } from "@/features/notes/queries/notes"
import { fetchTrackedNoteContent, markNoteContentUnsynced, noteContentQueryKey } from "@/features/notes/queries/noteContent"
import { isOwnNotePush } from "@/features/notes/lib/pushEchoes"
import { useNotesInflightStore } from "@/features/notes/store/useNotesInflight"
import {
	createNote as createNoteAction,
	retypeNewNote,
	duplicateNote,
	resolveNoteContent,
	togglePinned,
	toggleFavorited,
	archiveNote,
	restoreNote,
	trashNote,
	deleteNote,
	leaveNote,
	setNoteTitle,
	setNoteType
} from "@/features/notes/lib/actions"
import { socketAuthenticated, socketDropped } from "@/lib/sdk/socketSession"
import { testUuid } from "@/tests/support/uuid"

beforeEach(() => {
	vi.clearAllMocks()
	testQueryClient.clear()
	useNotesInflightStore.setState({ inflightContent: {} })
	// A fresh epoch retires every read an earlier test recorded.
	socketAuthenticated()
})

afterEach(() => {
	vi.useRealTimers()
})

// The note's body as a read confirmed it: cached, and current while the socket stays up.
async function readBody(note: Note, body: string): Promise<void> {
	getNoteContent.mockResolvedValueOnce(body)
	testQueryClient.setQueryData(noteContentQueryKey(note.uuid), await fetchTrackedNoteContent(note))
	getNoteContent.mockClear()
}

function setCurrentUser(id: bigint): void {
	testQueryClient.setQueryData<UserInfo>(ACCOUNT_QUERY_KEY, { id } as UserInfo)
}

describe("createNote", () => {
	it("creates as text, titled with the local time, and upserts into the cache", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 23, 8, 0, 0) })
		const note = mockNote()
		createNote.mockResolvedValueOnce(note)

		const outcome = await createNoteAction()

		expect(outcome).toEqual({ status: "success", item: note })
		expect(createNote).toHaveBeenCalledExactlyOnceWith("Wed Dec 23 2026 08:00:00")
		expect(setNoteTypeOp).not.toHaveBeenCalled()
		expect(notesQueryGet()).toEqual([note])
	})

	it("returns an error outcome on rejection, without touching the cache", async () => {
		createNote.mockRejectedValueOnce(new Error("note_limit_reached"))

		const outcome = await createNoteAction()

		expect(outcome.status).toBe("error")
		expect(notesQueryGet()).toBeUndefined()
	})

	it("does not re-read the list for its own announcement, which arrives before the note is listed", async () => {
		const note = mockNote({ uuid: testUuid("new") })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [])
		createNote.mockImplementationOnce(() => {
			notesQueryNoteAnnounced(note.uuid)

			return Promise.resolve(note)
		})

		await createNoteAction()

		expect(notesQueryGet()).toEqual([note])
		expect(testQueryClient.getQueryState(NOTES_QUERY_KEY)?.isInvalidated).toBe(false)
	})
})

describe("retypeNewNote", () => {
	it("rewrites the new note's content as this browser's own write", async () => {
		const created = mockNote({ noteType: "text" })
		const retyped = mockNote({ noteType: "md" })
		setNoteTypeOp.mockResolvedValueOnce(retyped)

		await expect(retypeNewNote(created, "md")).resolves.toEqual(retyped)

		expect(setNoteTypeOp).toHaveBeenCalledExactlyOnceWith(created, "md", "")
		expect(isOwnNotePush(created.uuid, hashNoteContent(""))).toBe(true)
	})

	it("takes the new note's own write back when its retype fails", async () => {
		const created = mockNote({ noteType: "text" })
		setNoteTypeOp.mockRejectedValueOnce(new Error("offline"))

		await expect(retypeNewNote(created, "md")).rejects.toBeDefined()

		expect(isOwnNotePush(created.uuid, hashNoteContent(""))).toBe(false)
	})
})

describe("duplicateNote", () => {
	it("copies cached content into both the original and duplicated cache entries", async () => {
		const original = mockNote({ uuid: testUuid("orig") })
		const duplicated = mockNote({ uuid: testUuid("dup") })
		testQueryClient.setQueryData(noteContentQueryKey(original.uuid), "existing content")
		duplicateNoteOp.mockResolvedValueOnce({ original, duplicated })

		const outcome = await duplicateNote(original)

		expect(outcome).toEqual({ status: "success", item: duplicated })
		expect(getNoteContent).not.toHaveBeenCalled()
		expect(testQueryClient.getQueryData(noteContentQueryKey(original.uuid))).toBe("existing content")
		expect(testQueryClient.getQueryData(noteContentQueryKey(duplicated.uuid))).toBe("existing content")
		expect(notesQueryGet()).toEqual(expect.arrayContaining([original, duplicated]))
	})

	it("leaves a warm original's content entry untouched, so its open editor does not remount", async () => {
		const original = mockNote({ uuid: testUuid("orig") })
		const duplicated = mockNote({ uuid: testUuid("dup") })
		testQueryClient.setQueryData(noteContentQueryKey(original.uuid), "existing content", { updatedAt: 1 })
		duplicateNoteOp.mockResolvedValueOnce({ original, duplicated })

		await duplicateNote(original)

		expect(testQueryClient.getQueryState(noteContentQueryKey(original.uuid))?.dataUpdatedAt).toBe(1)
	})

	it("reads nothing when the original's cache is cold: the copy's own open does", async () => {
		const original = mockNote({ uuid: testUuid("orig") })
		const duplicated = mockNote({ uuid: testUuid("dup") })
		duplicateNoteOp.mockResolvedValueOnce({ original, duplicated })

		const outcome = await duplicateNote(original)

		expect(outcome).toEqual({ status: "success", item: duplicated })
		expect(getNoteContent).not.toHaveBeenCalled()
		expect(notesQueryGet()).toEqual([original, duplicated])
		expect(testQueryClient.getQueryState(noteContentQueryKey(original.uuid))).toBeUndefined()
		expect(testQueryClient.getQueryState(noteContentQueryKey(duplicated.uuid))).toBeUndefined()
	})

	it("leaves the original's listed row alone, which may have changed while the copy was made", async () => {
		const original = mockNote({ uuid: testUuid("orig") })
		const live = { ...original, title: "renamed meanwhile" }
		const duplicated = mockNote({ uuid: testUuid("dup") })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [live])
		duplicateNoteOp.mockResolvedValueOnce({ original, duplicated })

		await duplicateNote(original)

		expect(notesQueryGet()).toEqual([live, duplicated])
	})

	it("does not re-read the list for the copies it announces itself", async () => {
		const original = mockNote({ uuid: testUuid("orig") })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [original])
		const copies = [mockNote({ uuid: testUuid("dup1") }), mockNote({ uuid: testUuid("dup2") })]

		for (const duplicated of copies) {
			duplicateNoteOp.mockImplementationOnce(async () => {
				notesQueryNoteAnnounced(duplicated.uuid)
				await Promise.resolve()

				return { original, duplicated }
			})
		}

		await Promise.all(copies.map(() => duplicateNote(original)))

		expect(notesQueryGet()).toEqual([original, ...copies])
		expect(testQueryClient.getQueryState(NOTES_QUERY_KEY)?.isInvalidated).toBe(false)
	})

	it("returns an error outcome on rejection", async () => {
		duplicateNoteOp.mockRejectedValueOnce(new Error("fail"))

		const outcome = await duplicateNote(mockNote())

		expect(outcome.status).toBe("error")
	})
})

describe("resolveNoteContent — copy content", () => {
	it("returns cached content without ever calling the SDK", async () => {
		const note = mockNote()
		await readBody(note, "cached body")

		const content = await resolveNoteContent(note)

		expect(content).toBe("cached body")
		expect(getNoteContent).not.toHaveBeenCalled()
	})

	// Copy stays enabled offline, so it must yield what the editor shows — the queued edit — rather than
	// the last text that reached the server.
	it("prefers an unsynced outbox edit over the content the last push left in the cache", async () => {
		const note = mockNote()
		testQueryClient.setQueryData(noteContentQueryKey(note.uuid), "synced old")
		useNotesInflightStore.setState({ inflightContent: { [note.uuid]: [{ timestamp: 1, note, content: "typed new" }] } })

		await expect(resolveNoteContent(note)).resolves.toBe("typed new")
		expect(getNoteContent).not.toHaveBeenCalled()
	})

	it("returns a queued outbox edit with a COLD cache instead of fetching pre-edit content", async () => {
		const note = mockNote()
		useNotesInflightStore.setState({ inflightContent: { [note.uuid]: [{ timestamp: 1, note, content: "typed offline" }] } })

		await expect(resolveNoteContent(note)).resolves.toBe("typed offline")
		expect(getNoteContent).not.toHaveBeenCalled()
	})

	it("fetches from the SDK when the cache is cold", async () => {
		const note = mockNote()
		getNoteContent.mockResolvedValueOnce("fetched body")

		const content = await resolveNoteContent(note)

		expect(getNoteContent).toHaveBeenCalledExactlyOnceWith(note)
		expect(content).toBe("fetched body")
	})

	it("rejects with a plain ErrorDTO when the content exists but never decrypted, never resolving an empty string", async () => {
		const note = mockNote()
		getNoteContent.mockResolvedValueOnce(undefined)

		await expect(resolveNoteContent(note)).rejects.toMatchObject({ species: "plain" })
	})

	it("resolves an EMPTY note's content as the empty string (not an undecryptable failure)", async () => {
		const note = mockNote()
		getNoteContent.mockResolvedValueOnce("")

		await expect(resolveNoteContent(note)).resolves.toBe("")
	})

	it("propagates a fetch failure so the caller's own try/catch can surface an error toast", async () => {
		const note = mockNote()
		getNoteContent.mockRejectedValueOnce(new Error("network"))

		await expect(resolveNoteContent(note)).rejects.toBeDefined()
	})
})

describe("togglePinned / toggleFavorited", () => {
	it("togglePinned flips the current flag and upserts the result", async () => {
		const note = mockNote({ pinned: false })
		const updated = { ...note, pinned: true }
		setNotePinned.mockResolvedValueOnce(updated)

		const outcome = await togglePinned(note)

		expect(setNotePinned).toHaveBeenCalledExactlyOnceWith(note, true)
		expect(outcome).toEqual({ status: "success", item: updated })
		expect(notesQueryGet()).toEqual([updated])
	})

	it("toggleFavorited flips the current flag and upserts the result", async () => {
		const note = mockNote({ favorite: true })
		const updated = { ...note, favorite: false }
		setNoteFavorited.mockResolvedValueOnce(updated)

		const outcome = await toggleFavorited(note)

		expect(setNoteFavorited).toHaveBeenCalledExactlyOnceWith(note, false)
		expect(outcome).toEqual({ status: "success", item: updated })
	})
})

describe("archiveNote (owner-gated)", () => {
	it("archives when the current user owns the note", async () => {
		setCurrentUser(1n)
		const note = mockNote({ ownerId: 1n })
		const updated = { ...note, archive: true }
		archiveNoteOp.mockResolvedValueOnce(updated)

		const outcome = await archiveNote(note)

		expect(archiveNoteOp).toHaveBeenCalledExactlyOnceWith(note)
		expect(outcome).toEqual({ status: "success", item: updated })
	})

	it("refuses without calling the worker when the current user does not own the note", async () => {
		setCurrentUser(2n)
		const note = mockNote({ ownerId: 1n })

		const outcome = await archiveNote(note)

		expect(outcome.status).toBe("error")
		expect(archiveNoteOp).not.toHaveBeenCalled()
	})

	it("no-ops (success, no worker call) when already archived or trashed", async () => {
		setCurrentUser(1n)
		const archived = mockNote({ ownerId: 1n, archive: true })
		const trashed = mockNote({ ownerId: 1n, trash: true })

		await expect(archiveNote(archived)).resolves.toEqual({ status: "success", item: archived })
		await expect(archiveNote(trashed)).resolves.toEqual({ status: "success", item: trashed })
		expect(archiveNoteOp).not.toHaveBeenCalled()
	})
})

describe("restoreNote", () => {
	it("restores an archived note", async () => {
		const note = mockNote({ archive: true })
		const updated = { ...note, archive: false }
		restoreNoteOp.mockResolvedValueOnce(updated)

		const outcome = await restoreNote(note)

		expect(restoreNoteOp).toHaveBeenCalledExactlyOnceWith(note)
		expect(outcome).toEqual({ status: "success", item: updated })
	})

	it("no-ops when neither archived nor trashed", async () => {
		const note = mockNote()

		const outcome = await restoreNote(note)

		expect(outcome).toEqual({ status: "success", item: note })
		expect(restoreNoteOp).not.toHaveBeenCalled()
	})
})

describe("trashNote", () => {
	it("trashes and UPSERTS (never removes) the note — trashed notes stay in the flat list", async () => {
		const note = mockNote()
		const updated = { ...note, trash: true }
		trashNoteOp.mockResolvedValueOnce(updated)
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [note])

		const outcome = await trashNote(note)

		expect(outcome).toEqual({ status: "success", item: updated })
		expect(notesQueryGet()).toEqual([updated])
	})

	it("no-ops when already trashed", async () => {
		const note = mockNote({ trash: true })

		await expect(trashNote(note)).resolves.toEqual({ status: "success", item: note })
		expect(trashNoteOp).not.toHaveBeenCalled()
	})
})

describe("deleteNote", () => {
	it("removes the note from the cache and clears its content cache on success", async () => {
		const note = mockNote({ trash: true })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [note])
		testQueryClient.setQueryData(noteContentQueryKey(note.uuid), "content")
		deleteNoteOp.mockResolvedValueOnce(undefined)

		const outcome = await deleteNote(note)

		expect(outcome).toEqual({ status: "success" })
		expect(notesQueryGet()).toEqual([])
		expect(testQueryClient.getQueryData(noteContentQueryKey(note.uuid))).toBeUndefined()
	})

	it("no-ops without calling the SDK when the note is not trashed — permanent delete requires trash first", async () => {
		const note = mockNote({ trash: false })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [note])

		const outcome = await deleteNote(note)

		expect(outcome).toEqual({ status: "success" })
		expect(deleteNoteOp).not.toHaveBeenCalled()
		expect(notesQueryGet()).toEqual([note])
	})

	it("calls beforeCacheRemoval AFTER the SDK confirms but BEFORE the cache patch — nav-race guard", async () => {
		const note = mockNote({ trash: true })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [note])
		const order: string[] = []
		deleteNoteOp.mockImplementationOnce(() => {
			order.push("sdk")
			return Promise.resolve(undefined)
		})

		await deleteNote(note, {
			beforeCacheRemoval: () => {
				order.push("beforeCacheRemoval")
				// The note must still be in the cache at this point — the caller's chance to navigate
				// away from it before it disappears.
				expect(notesQueryGet()).toEqual([note])
			}
		})

		order.push("afterCall")
		expect(order).toEqual(["sdk", "beforeCacheRemoval", "afterCall"])
		expect(notesQueryGet()).toEqual([])
	})

	it("never calls beforeCacheRemoval and leaves the cache untouched on rejection", async () => {
		const note = mockNote({ trash: true })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [note])
		deleteNoteOp.mockRejectedValueOnce(new Error("fail"))
		const beforeCacheRemoval = vi.fn()

		const outcome = await deleteNote(note, { beforeCacheRemoval })

		expect(outcome.status).toBe("error")
		expect(beforeCacheRemoval).not.toHaveBeenCalled()
		expect(notesQueryGet()).toEqual([note])
	})
})

describe("leaveNote", () => {
	it("removes the current user as a participant and strips the note from the cache", async () => {
		setCurrentUser(7n)
		const note = mockNote({ ownerId: 1n })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [note])
		removeNoteParticipant.mockResolvedValueOnce(note)

		const outcome = await leaveNote(note)

		expect(removeNoteParticipant).toHaveBeenCalledExactlyOnceWith(note, 7n)
		expect(outcome).toEqual({ status: "success" })
		expect(notesQueryGet()).toEqual([])
	})

	it("errors without calling the worker when there is no resolved current user", async () => {
		const note = mockNote()

		const outcome = await leaveNote(note)

		expect(outcome.status).toBe("error")
		expect(removeNoteParticipant).not.toHaveBeenCalled()
	})
})

describe("setNoteTitle", () => {
	it("no-ops on an empty/whitespace title", async () => {
		const note = mockNote({ title: "Original" })

		await expect(setNoteTitle(note, "   ")).resolves.toEqual({ status: "success", item: note })
		expect(setNoteTitleOp).not.toHaveBeenCalled()
	})

	it("no-ops when the trimmed title is unchanged", async () => {
		const note = mockNote({ title: "Original" })

		await expect(setNoteTitle(note, "  Original  ")).resolves.toEqual({ status: "success", item: note })
		expect(setNoteTitleOp).not.toHaveBeenCalled()
	})

	it("renames with the trimmed value and upserts the result", async () => {
		const note = mockNote({ title: "Original" })
		const updated = { ...note, title: "Renamed" }
		setNoteTitleOp.mockResolvedValueOnce(updated)

		const outcome = await setNoteTitle(note, "  Renamed  ")

		expect(setNoteTitleOp).toHaveBeenCalledExactlyOnceWith(note, "Renamed")
		expect(outcome).toEqual({ status: "success", item: updated })
	})
})

describe("setNoteType", () => {
	it("no-ops when the requested type matches the current one", async () => {
		const note = mockNote({ noteType: "text" })

		await expect(setNoteType(note, "text")).resolves.toEqual({ status: "success", item: note })
		expect(setNoteTypeOp).not.toHaveBeenCalled()
	})

	it("passes cached content as knownContent when a read confirmed it current", async () => {
		const note = mockNote({ noteType: "text" })
		await readBody(note, "cached body")
		const updated = { ...note, noteType: "md" as const }
		setNoteTypeOp.mockResolvedValueOnce(updated)

		const outcome = await setNoteType(note, "md")

		expect(setNoteTypeOp).toHaveBeenCalledExactlyOnceWith(note, "md", "cached body")
		expect(outcome).toEqual({ status: "success", item: updated })
	})

	it("records the known content as this browser's own write, so the retype's echo is no remote edit", async () => {
		const note = mockNote({ noteType: "text" })
		await readBody(note, "retyped body")
		setNoteTypeOp.mockResolvedValueOnce({ ...note, noteType: "md" as const })

		await setNoteType(note, "md")

		expect(isOwnNotePush(note.uuid, hashNoteContent("retyped body"))).toBe(true)
	})

	it("passes undefined knownContent when the content cache is cold", async () => {
		const note = mockNote({ noteType: "text" })
		setNoteTypeOp.mockResolvedValueOnce({ ...note, noteType: "code" as const })

		await setNoteType(note, "code")

		expect(setNoteTypeOp).toHaveBeenCalledExactlyOnceWith(note, "code", undefined)
	})

	it("never writes back a cached body nothing confirmed: restored from disk, edited elsewhere, or a dropped socket", async () => {
		const note = mockNote({ noteType: "text" })
		setNoteTypeOp.mockResolvedValue({ ...note, noteType: "md" as const })

		testQueryClient.setQueryData(noteContentQueryKey(note.uuid), "restored body")
		await setNoteType(note, "md")
		expect(setNoteTypeOp).toHaveBeenLastCalledWith(note, "md", undefined)
		expect(isOwnNotePush(note.uuid, hashNoteContent("restored body"))).toBe(false)

		await readBody(note, "read body")
		markNoteContentUnsynced(note.uuid)
		await setNoteType(note, "md")
		expect(setNoteTypeOp).toHaveBeenLastCalledWith(note, "md", undefined)

		await readBody(note, "read body")
		socketDropped()
		await setNoteType(note, "md")
		expect(setNoteTypeOp).toHaveBeenLastCalledWith(note, "md", undefined)
		expect(getNoteContent).not.toHaveBeenCalled()
	})

	it("takes the preview the SDK read with the content, but keeps the row's when it was handed the content", async () => {
		const note = mockNote({ noteType: "text", preview: "stale" })
		const returned = { ...note, noteType: "md" as const, preview: "from the server", editedTimestamp: note.editedTimestamp + 1n }
		setNoteTypeOp.mockResolvedValue(returned)
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [note])

		await setNoteType(note, "md")
		expect(notesQueryGet()).toEqual([returned])

		testQueryClient.setQueryData(NOTES_QUERY_KEY, [{ ...note, preview: "live" }])
		await readBody(note, "body")
		await setNoteType(note, "md")
		expect(notesQueryGet()).toEqual([{ ...returned, preview: "live" }])
	})

	it("leaves a row a newer edit already moved on: that edit carries the newer type", async () => {
		const note = mockNote({ noteType: "text", editedTimestamp: 1n, lastEditorId: 1n })
		const live = { ...note, noteType: "code" as const, editedTimestamp: 9n, lastEditorId: 2n, preview: "newer" }
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [live])
		setNoteTypeOp.mockResolvedValueOnce({ ...note, noteType: "md" as const, editedTimestamp: 5n, preview: "older" })

		const outcome = await setNoteType(note, "md")

		expect(notesQueryGet()).toEqual([live])
		expect(outcome).toEqual({ status: "success", item: live })
	})
})

describe("overlapping actions on one note", () => {
	// Each op answers with the snapshot it was handed plus its own change, as the SDK does.
	it.each([
		["the first answers first", 0, 1],
		["the first answers last", 1, 0]
	])("keeps both changes when %s", async (_, first, second) => {
		const note = mockNote({ editedTimestamp: 1n })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [note])
		const pin = Promise.withResolvers<Note>()
		const favorite = Promise.withResolvers<Note>()
		setNotePinned.mockReturnValueOnce(pin.promise)
		setNoteFavorited.mockReturnValueOnce(favorite.promise)
		const answers = [
			() => {
				pin.resolve({ ...note, pinned: true })
			},
			() => {
				favorite.resolve({ ...note, favorite: true })
			}
		]
		const running = [togglePinned(note), toggleFavorited(note)]

		answers[first]?.()
		await running[first]
		answers[second]?.()
		const last = await running[second]

		expect(notesQueryGet()).toEqual([{ ...note, pinned: true, favorite: true }])
		expect(last).toEqual({ status: "success", item: { ...note, pinned: true, favorite: true } })
	})

	it.each([
		["archive", () => archiveNoteOp, archiveNote, { archive: true, trash: false }, {}],
		["restore", () => restoreNoteOp, restoreNote, { archive: false, trash: false }, { archive: true }],
		["trash", () => trashNoteOp, trashNote, { archive: false, trash: true }, { archive: true }],
		["rename", () => setNoteTitleOp, (n: Note) => setNoteTitle(n, "Renamed"), { title: "Renamed" }, {}],
		["retype", () => setNoteTypeOp, (n: Note) => setNoteType(n, "md"), { noteType: "md" as const }, {}]
	])("%s keeps what changed on the row meanwhile", async (_, op, action, change, before) => {
		setCurrentUser(1n)
		const note = mockNote({ ownerId: 1n, ...before })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [note])
		op().mockImplementationOnce(() => {
			notesQueryUpdate(prev => prev.map(n => ({ ...n, pinned: true })))

			return Promise.resolve({ ...note, ...change })
		})

		const outcome = await action(note)

		expect(notesQueryGet()).toEqual([{ ...note, ...change, pinned: true }])
		expect(outcome).toEqual({ status: "success", item: { ...note, ...change, pinned: true } })
	})
})
