import { vi, describe, it, expect, beforeEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

// ---------------------------------------------------------------------------
// Hoisted state — captured updater callback from the mocked query function
// ---------------------------------------------------------------------------

const {
	capturedUpdaters,
	mockNotesWithContentQueryUpdate,
	mockNotesQueryReadForNewNote,
	mockNotesQueryFetch,
	mockDiscardInflight,
	mockNotesWithContentQueryGet,
	mockEventsEmit,
	mockCurrentUserId,
	mockRemoveQueryEverywhere,
	mockForget,
	mockRefreshAfterRemoteEdit,
	mockNoteContentRemoteEditSeen
} = vi.hoisted(() => {
	const capturedUpdaters: Array<(prev: unknown[]) => unknown[]> = []

	const mockNotesWithContentQueryUpdate = vi.fn(({ updater }: { updater: (prev: unknown[]) => unknown[] }) => {
		capturedUpdaters.push(updater)
	})

	return {
		capturedUpdaters,
		mockNotesWithContentQueryUpdate,
		mockNotesQueryReadForNewNote: vi.fn(async () => undefined),
		mockNotesQueryFetch: vi.fn(async () => []),
		mockDiscardInflight: vi.fn(async () => true),
		mockNotesWithContentQueryGet: vi.fn().mockReturnValue([]),
		mockEventsEmit: vi.fn(),
		// null = "unknown", which the handler must read as "came from elsewhere" — the safe direction.
		mockCurrentUserId: vi.fn((): bigint | null => null),
		mockRemoveQueryEverywhere: vi.fn(),
		mockForget: vi.fn(async () => undefined),
		mockRefreshAfterRemoteEdit: vi.fn(async () => undefined),
		mockNoteContentRemoteEditSeen: vi.fn()
	}
})

// ---------------------------------------------------------------------------
// Module mocks — must be declared before any imports that pull in the modules
// ---------------------------------------------------------------------------

// socketHandlers reads the local user id to tell our own edits apart from another device's;
// auth reaches expo-secure-store, so it is stubbed. null = "unknown", which the handler treats as
// "came from elsewhere" — the safe reading, and the one that exercises the refresh path.
vi.mock("@/lib/auth", () => ({
	default: {
		currentUserId: () => mockCurrentUserId()
	}
}))

// notesOffline reaches SQLite; stubbed wholesale so this suite stays free of native modules.
vi.mock("@/features/notes/notesOffline", () => ({
	default: {
		sync: vi.fn(async () => undefined),
		cancel: vi.fn(),
		mark: vi.fn(async () => undefined),
		unmark: vi.fn(async () => undefined),
		refreshAfterRemoteEdit: mockRefreshAfterRemoteEdit,
		forget: mockForget,
		clearForLogout: vi.fn()
	}
}))
// socketHandlers now reclaims a deleted note's cached body; both of these reach SQLite.
vi.mock("@/queries/client", () => ({
	removeQueryEverywhere: mockRemoveQueryEverywhere
}))

vi.mock("@/features/notes/queries/useNoteContent.query", () => ({
	noteContentQueryKey: ({ uuid }: { uuid: string }) => ["useNoteContentQuery", { uuid }],
	noteContentRemoteEditSeen: mockNoteContentRemoteEditSeen
}))

vi.mock("@/features/notes/queries/useNotesQuery", async () => ({
	notesQueryUpdate: mockNotesWithContentQueryUpdate,
	notesQueryReadForNewNote: mockNotesQueryReadForNewNote,
	notesQueryFetch: mockNotesQueryFetch,
	notesQueryGet: mockNotesWithContentQueryGet,
	...(await import("@/tests/mocks/notesQueryWriters")).notesQueryWriters(mockNotesWithContentQueryUpdate)
}))

vi.mock("@/features/notes/components/sync", () => ({
	sync: {
		discardInflight: mockDiscardInflight
	}
}))

vi.mock("@/lib/events", () => ({
	default: {
		emit: mockEventsEmit,
		subscribe: vi.fn()
	}
}))

vi.mock("@filen/sdk-rs", () => ({
	NoteEvent_Tags: {
		Archived: "Archived",
		Deleted: "Deleted",
		Restored: "Restored",
		TitleEdited: "TitleEdited",
		ParticipantNew: "ParticipantNew",
		ParticipantRemoved: "ParticipantRemoved",
		ParticipantPermissions: "ParticipantPermissions",
		New: "New",
		ContentEdited: "ContentEdited"
	},
	MaybeEncryptedUniffi_Tags: {
		Decrypted: "Decrypted",
		Encrypted: "Encrypted"
	},
	SocketEvent_Tags: {
		Note: "Note",
		Drive: "Drive"
	},
	NoteType: {
		Text: 0,
		Md: 1,
		Code: 2,
		Rich: 3,
		Checklist: 4
	}
}))

// ---------------------------------------------------------------------------
// Import the unit under test AFTER all vi.mock declarations
// ---------------------------------------------------------------------------

import loggerMock from "@/tests/mocks/logger"
import { handleNoteEvent, type NoteSocketEvent } from "@/features/notes/socketHandlers"
import { NoteEvent_Tags, NoteType, SocketEvent_Tags } from "@filen/sdk-rs"
import { hashNoteContent } from "@filen/shared"
import { rememberNotePush, hasPendingNotePush } from "@/features/notes/pushEchoes"
import { socketEvent } from "@/tests/fixtures/socketEvents"
import useAppStore from "@/stores/useApp.store"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeEvent(tag: string, inner: unknown): NoteSocketEvent {
	return socketEvent(SocketEvent_Tags.Note, tag, inner)
}

function makeArchivedEvent(noteUuid: string): NoteSocketEvent {
	return makeEvent(NoteEvent_Tags.Archived, { note: noteUuid })
}

function makeRestoredEvent(noteUuid: string): NoteSocketEvent {
	return makeEvent(NoteEvent_Tags.Restored, { note: noteUuid })
}

function makeDeletedEvent(noteUuid: string): NoteSocketEvent {
	return makeEvent(NoteEvent_Tags.Deleted, { note: noteUuid })
}

function makeTitleEditedEvent(noteUuid: string, newTitle: { tag: string; inner: string[] }): NoteSocketEvent {
	return makeEvent(NoteEvent_Tags.TitleEdited, { note: noteUuid, newTitle })
}

function makeParticipantNewEvent(noteUuid: string, participant: Record<string, unknown>): NoteSocketEvent {
	return makeEvent(NoteEvent_Tags.ParticipantNew, { note: noteUuid, participant })
}

function makeParticipantRemovedEvent(noteUuid: string, userId: bigint): NoteSocketEvent {
	return makeEvent(NoteEvent_Tags.ParticipantRemoved, { note: noteUuid, userId })
}

function makeParticipantPermissionsEvent(noteUuid: string, userId: bigint, permissionsWrite: boolean): NoteSocketEvent {
	return makeEvent(NoteEvent_Tags.ParticipantPermissions, { note: noteUuid, userId, permissionsWrite })
}

function makeNewEvent(noteUuid = "uuid-new"): NoteSocketEvent {
	return makeEvent(NoteEvent_Tags.New, { note: noteUuid })
}

function makeContentEditedEvent(noteUuid: string, contentEdited: Record<string, unknown>): NoteSocketEvent {
	return makeEvent(NoteEvent_Tags.ContentEdited, { note: noteUuid, content: { tag: "Decrypted", inner: ["server text"] }, ...contentEdited })
}

function makeUnknownEvent(): NoteSocketEvent {
	return makeEvent("UnknownEventTagThatDoesNotExist", {})
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("handleNoteEvent — notes socket handler", () => {
	beforeEach(() => {
		capturedUpdaters.length = 0
		mockNotesWithContentQueryUpdate.mockClear()
		mockNotesQueryReadForNewNote.mockClear()
		mockNotesWithContentQueryGet.mockClear()
		mockEventsEmit.mockClear()
		mockRefreshAfterRemoteEdit.mockClear()
		mockRemoveQueryEverywhere.mockClear()
		mockForget.mockClear()
		mockForget.mockResolvedValue(undefined)
		mockRefreshAfterRemoteEdit.mockResolvedValue(undefined)
		mockCurrentUserId.mockReturnValue(null)
	})

	describe("NoteEvent_Tags.Archived", () => {
		it("sets archive: true on the matching note", async () => {
			await handleNoteEvent({ event: makeArchivedEvent("uuid-1") })

			expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledOnce()

			const updater = capturedUpdaters[0]

			expect(updater).toBeDefined()

			const prev = [
				{ uuid: "uuid-1", archive: false, trash: false },
				{ uuid: "uuid-2", archive: false, trash: false }
			]
			const result = updater!(prev)

			expect(result[0]).toMatchObject({ uuid: "uuid-1", archive: true })
		})

		it("patches only archive: true and preserves the exact shape (no phantom keys)", async () => {
			await handleNoteEvent({ event: makeArchivedEvent("uuid-1") })

			const updater = capturedUpdaters[0]!
			const result = updater([{ uuid: "uuid-1", archive: false, trash: false }]) as Array<Record<string, unknown>>

			// The source field is `archive` (not `archived`); an exact-shape match both pins the
			// flipped value and proves no spurious/misspelled key was introduced.
			expect(result[0]).toEqual({ uuid: "uuid-1", archive: true, trash: false })
		})

		it("leaves non-matching notes unchanged", async () => {
			await handleNoteEvent({ event: makeArchivedEvent("uuid-1") })

			const updater = capturedUpdaters[0]!
			const prev = [
				{ uuid: "uuid-1", archive: false, trash: false },
				{ uuid: "uuid-other", archive: false, trash: false }
			]
			const result = updater(prev) as Array<Record<string, unknown>>

			expect(result[1]).toMatchObject({ uuid: "uuid-other", archive: false })
		})
	})

	describe("NoteEvent_Tags.Restored", () => {
		it("sets archive: false and trash: false on the matching note", async () => {
			await handleNoteEvent({ event: makeRestoredEvent("uuid-1") })

			expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledOnce()

			const updater = capturedUpdaters[0]!
			const prev = [{ uuid: "uuid-1", archive: true, trash: true }]
			const result = updater(prev) as Array<Record<string, unknown>>

			expect(result[0]).toMatchObject({ uuid: "uuid-1", archive: false, trash: false })
		})

		it("clears both archive and trash and preserves the exact shape (no phantom keys)", async () => {
			await handleNoteEvent({ event: makeRestoredEvent("uuid-1") })

			const updater = capturedUpdaters[0]!
			const result = updater([{ uuid: "uuid-1", archive: true, trash: true }]) as Array<Record<string, unknown>>

			// Source fields are `archive`/`trash` (not `archived`/`trashed`); exact-shape match pins
			// both cleared values and proves no spurious/misspelled key was introduced.
			expect(result[0]).toEqual({ uuid: "uuid-1", archive: false, trash: false })
		})

		it("leaves non-matching notes unchanged", async () => {
			await handleNoteEvent({ event: makeRestoredEvent("uuid-1") })

			const updater = capturedUpdaters[0]!
			const prev = [
				{ uuid: "uuid-1", archive: true, trash: true },
				{ uuid: "uuid-other", archive: true, trash: false }
			]
			const result = updater(prev) as Array<Record<string, unknown>>

			expect(result[1]).toMatchObject({ uuid: "uuid-other", archive: true, trash: false })
		})
	})

	// ---------------------------------------------------------------------------
	// NoteEvent_Tags.Deleted filter updater
	// ---------------------------------------------------------------------------

	describe("NoteEvent_Tags.Deleted", () => {
		it("removes the note with the matching uuid", async () => {
			await handleNoteEvent({ event: makeDeletedEvent("uuid-X") })

			expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledOnce()

			const updater = capturedUpdaters[0]!
			const prev = [
				{ uuid: "uuid-X", title: "To be deleted" },
				{ uuid: "uuid-Y", title: "Keep me" }
			]
			const result = updater(prev) as Array<Record<string, unknown>>

			expect(result).toHaveLength(1)
			expect(result[0]).toMatchObject({ uuid: "uuid-Y" })
		})

		it("preserves all notes when uuid does not match", async () => {
			await handleNoteEvent({ event: makeDeletedEvent("uuid-X") })

			const updater = capturedUpdaters[0]!
			const prev = [
				{ uuid: "uuid-A", title: "Note A" },
				{ uuid: "uuid-B", title: "Note B" }
			]
			const result = updater(prev) as Array<Record<string, unknown>>

			expect(result).toHaveLength(2)
		})

		it("calls notesWithContentQueryUpdate exactly once", async () => {
			await handleNoteEvent({ event: makeDeletedEvent("uuid-X") })

			expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledOnce()
		})
	})

	// ---------------------------------------------------------------------------
	// NoteEvent_Tags.TitleEdited (Decrypted + Encrypted skip branches)
	// ---------------------------------------------------------------------------

	describe("NoteEvent_Tags.TitleEdited", () => {
		it("Decrypted: updates the title of the matching note", async () => {
			const { MaybeEncryptedUniffi_Tags } = await import("@filen/sdk-rs")

			await handleNoteEvent({
				event: makeTitleEditedEvent("uuid-1", {
					tag: MaybeEncryptedUniffi_Tags.Decrypted,
					inner: ["New Name"]
				})
			})

			expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledOnce()

			const updater = capturedUpdaters[0]!
			const prev = [
				{ uuid: "uuid-1", title: "Old Name" },
				{ uuid: "uuid-2", title: "Other Note" }
			]
			const result = updater(prev) as Array<Record<string, unknown>>

			expect(result[0]).toMatchObject({ uuid: "uuid-1", title: "New Name" })
			expect(result[1]).toMatchObject({ uuid: "uuid-2", title: "Other Note" })
		})

		it("Decrypted: leaves non-matching notes unchanged", async () => {
			const { MaybeEncryptedUniffi_Tags } = await import("@filen/sdk-rs")

			await handleNoteEvent({
				event: makeTitleEditedEvent("uuid-1", {
					tag: MaybeEncryptedUniffi_Tags.Decrypted,
					inner: ["Updated"]
				})
			})

			const updater = capturedUpdaters[0]!
			const prev = [
				{ uuid: "uuid-1", title: "Old" },
				{ uuid: "uuid-other", title: "Unchanged" }
			]
			const result = updater(prev) as Array<Record<string, unknown>>

			expect(result[1]).toMatchObject({ uuid: "uuid-other", title: "Unchanged" })
		})

		it("Encrypted: does NOT call notesWithContentQueryUpdate (skip path)", async () => {
			const { MaybeEncryptedUniffi_Tags } = await import("@filen/sdk-rs")

			await handleNoteEvent({
				event: makeTitleEditedEvent("uuid-1", {
					tag: MaybeEncryptedUniffi_Tags.Encrypted,
					inner: ["encryptedBlob"]
				})
			})

			expect(mockNotesWithContentQueryUpdate).not.toHaveBeenCalled()
		})
	})

	// ---------------------------------------------------------------------------
	// NoteEvent_Tags.ParticipantNew upsert updater
	// ---------------------------------------------------------------------------

	describe("NoteEvent_Tags.ParticipantNew", () => {
		it("appends a brand-new participant to the matching note", async () => {
			const newParticipant = { userId: 200n, permissionsWrite: false, email: "new@example.com" }
			await handleNoteEvent({ event: makeParticipantNewEvent("uuid-1", newParticipant) })

			expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledOnce()

			const updater = capturedUpdaters[0]!
			const prev = [
				{
					uuid: "uuid-1",
					participants: [{ userId: 100n, permissionsWrite: true, email: "existing@example.com" }]
				}
			]
			const result = updater(prev) as Array<Record<string, unknown>>
			const participants = result[0]?.["participants"] as Array<Record<string, unknown>>

			expect(participants).toHaveLength(2)
			expect(participants[1]).toMatchObject({ userId: 200n, email: "new@example.com" })
		})

		it("replaces an existing participant with the same userId (upsert)", async () => {
			const updatedParticipant = { userId: 100n, permissionsWrite: true, email: "updated@example.com" }
			await handleNoteEvent({ event: makeParticipantNewEvent("uuid-1", updatedParticipant) })

			const updater = capturedUpdaters[0]!
			const prev = [
				{
					uuid: "uuid-1",
					participants: [{ userId: 100n, permissionsWrite: false, email: "old@example.com" }]
				}
			]
			const result = updater(prev) as Array<Record<string, unknown>>
			const participants = result[0]?.["participants"] as Array<Record<string, unknown>>

			expect(participants).toHaveLength(1)
			expect(participants[0]).toMatchObject({ userId: 100n, email: "updated@example.com", permissionsWrite: true })
		})

		it("leaves notes with non-matching uuid unchanged", async () => {
			const participant = { userId: 100n, permissionsWrite: false }
			await handleNoteEvent({ event: makeParticipantNewEvent("uuid-1", participant) })

			const updater = capturedUpdaters[0]!
			const prev = [
				{ uuid: "uuid-1", participants: [] },
				{ uuid: "uuid-other", participants: [{ userId: 999n }] }
			]
			const result = updater(prev) as Array<Record<string, unknown>>
			const otherParticipants = result[1]?.["participants"] as Array<Record<string, unknown>>

			expect(otherParticipants).toHaveLength(1)
			expect(otherParticipants[0]).toMatchObject({ userId: 999n })
		})
	})

	// ---------------------------------------------------------------------------
	// NoteEvent_Tags.ParticipantRemoved filter updater
	// ---------------------------------------------------------------------------

	describe("NoteEvent_Tags.ParticipantRemoved", () => {
		it("removes the participant with the matching userId", async () => {
			await handleNoteEvent({ event: makeParticipantRemovedEvent("uuid-1", 100n) })

			expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledOnce()

			const updater = capturedUpdaters[0]!
			const prev = [
				{
					uuid: "uuid-1",
					participants: [
						{ userId: 100n, email: "removed@example.com" },
						{ userId: 200n, email: "kept@example.com" }
					]
				}
			]
			const result = updater(prev) as Array<Record<string, unknown>>
			const participants = result[0]?.["participants"] as Array<Record<string, unknown>>

			expect(participants).toHaveLength(1)
			expect(participants[0]).toMatchObject({ userId: 200n })
		})

		it("preserves participants with other userIds", async () => {
			await handleNoteEvent({ event: makeParticipantRemovedEvent("uuid-1", 100n) })

			const updater = capturedUpdaters[0]!
			const prev = [
				{
					uuid: "uuid-1",
					participants: [{ userId: 200n }, { userId: 300n }]
				}
			]
			const result = updater(prev) as Array<Record<string, unknown>>
			const participants = result[0]?.["participants"] as Array<Record<string, unknown>>

			expect(participants).toHaveLength(2)
		})

		it("leaves notes with non-matching uuid unchanged", async () => {
			await handleNoteEvent({ event: makeParticipantRemovedEvent("uuid-1", 100n) })

			const updater = capturedUpdaters[0]!
			const prev = [
				{ uuid: "uuid-1", participants: [{ userId: 100n }] },
				{ uuid: "uuid-other", participants: [{ userId: 100n }, { userId: 200n }] }
			]
			const result = updater(prev) as Array<Record<string, unknown>>
			const otherParticipants = result[1]?.["participants"] as Array<Record<string, unknown>>

			expect(otherParticipants).toHaveLength(2)
		})

		describe("this account", () => {
			const listed = [
				{ uuid: "uuid-1", participants: [{ userId: 100n }, { userId: 200n }] },
				{ uuid: "uuid-2", participants: [] }
			]
			const patched = () => capturedUpdaters.reduce<unknown[]>((notes, updater) => updater(notes), listed)

			it("drops the note, its cached body, its queued edits and its offline ledger row", async () => {
				mockCurrentUserId.mockReturnValue(100n)

				await handleNoteEvent({ event: makeParticipantRemovedEvent("uuid-1", 100n) })

				expect(patched()).toEqual([listed[1]])
				expect(mockRemoveQueryEverywhere).toHaveBeenCalledWith(["useNoteContentQuery", { uuid: "uuid-1" }])
				expect(mockDiscardInflight).toHaveBeenCalledExactlyOnceWith("uuid-1")
				expect(mockForget).toHaveBeenCalledExactlyOnceWith({ uuid: "uuid-1" })
			})

			// The echo of a leave from the editor arrives while its loading overlay is still up.
			it("keeps an open note listed, read-only, until its editor is left", async () => {
				mockCurrentUserId.mockReturnValue(100n)
				useAppStore.getState().setPathname("/note/uuid-1")

				try {
					await handleNoteEvent({ event: makeParticipantRemovedEvent("uuid-1", 100n) })

					expect(patched()).toEqual([{ uuid: "uuid-1", participants: [{ userId: 200n }] }, listed[1]])

					useAppStore.getState().setPathname("/notes")

					expect(patched()).toEqual([listed[1]])
				} finally {
					useAppStore.getState().setPathname("/")
				}
			})

			it("does not throw when the queued edits or the ledger row cannot be dropped", async () => {
				mockCurrentUserId.mockReturnValue(100n)
				mockDiscardInflight.mockRejectedValueOnce(new Error("kv"))
				mockForget.mockRejectedValueOnce(new Error("kv"))

				await expect(handleNoteEvent({ event: makeParticipantRemovedEvent("uuid-1", 100n) })).resolves.toBeUndefined()
			})

			it.each([
				["another user", 200n],
				["an account not known yet", null]
			])("only filters the participants for %s", async (_name, currentUserId) => {
				mockCurrentUserId.mockReturnValue(currentUserId)

				await handleNoteEvent({ event: makeParticipantRemovedEvent("uuid-1", 100n) })

				expect(patched()).toEqual([{ uuid: "uuid-1", participants: [{ userId: 200n }] }, listed[1]])
				expect(mockRemoveQueryEverywhere).not.toHaveBeenCalled()
				expect(mockDiscardInflight).not.toHaveBeenCalled()
				expect(mockForget).not.toHaveBeenCalled()
			})
		})
	})

	// ---------------------------------------------------------------------------
	// NoteEvent_Tags.ParticipantPermissions permissionsWrite patch
	// ---------------------------------------------------------------------------

	describe("NoteEvent_Tags.ParticipantPermissions", () => {
		it("sets permissionsWrite=true for the matching userId", async () => {
			await handleNoteEvent({ event: makeParticipantPermissionsEvent("uuid-1", 100n, true) })

			expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledOnce()

			const updater = capturedUpdaters[0]!
			const prev = [
				{
					uuid: "uuid-1",
					participants: [{ userId: 100n, permissionsWrite: false }]
				}
			]
			const result = updater(prev) as Array<Record<string, unknown>>
			const participants = result[0]?.["participants"] as Array<Record<string, unknown>>

			expect(participants[0]).toMatchObject({ userId: 100n, permissionsWrite: true })
		})

		it("sets permissionsWrite=false (write to read)", async () => {
			await handleNoteEvent({ event: makeParticipantPermissionsEvent("uuid-1", 100n, false) })

			const updater = capturedUpdaters[0]!
			const prev = [
				{
					uuid: "uuid-1",
					participants: [{ userId: 100n, permissionsWrite: true }]
				}
			]
			const result = updater(prev) as Array<Record<string, unknown>>
			const participants = result[0]?.["participants"] as Array<Record<string, unknown>>

			expect(participants[0]).toMatchObject({ userId: 100n, permissionsWrite: false })
		})

		it("does not change permissionsWrite for non-matching participants", async () => {
			await handleNoteEvent({ event: makeParticipantPermissionsEvent("uuid-1", 100n, true) })

			const updater = capturedUpdaters[0]!
			const prev = [
				{
					uuid: "uuid-1",
					participants: [
						{ userId: 100n, permissionsWrite: false },
						{ userId: 200n, permissionsWrite: false }
					]
				}
			]
			const result = updater(prev) as Array<Record<string, unknown>>
			const participants = result[0]?.["participants"] as Array<Record<string, unknown>>

			expect(participants[1]).toMatchObject({ userId: 200n, permissionsWrite: false })
		})

		it("leaves notes with non-matching uuid unchanged", async () => {
			await handleNoteEvent({ event: makeParticipantPermissionsEvent("uuid-1", 100n, true) })

			const updater = capturedUpdaters[0]!
			const prev = [
				{ uuid: "uuid-1", participants: [{ userId: 100n, permissionsWrite: false }] },
				{ uuid: "uuid-other", participants: [{ userId: 100n, permissionsWrite: false }] }
			]
			const result = updater(prev) as Array<Record<string, unknown>>
			const otherParticipants = result[1]?.["participants"] as Array<Record<string, unknown>>

			expect(otherParticipants[0]).toMatchObject({ userId: 100n, permissionsWrite: false })
		})
	})

	// ---------------------------------------------------------------------------
	// NoteEvent_Tags.New re-list path
	// ---------------------------------------------------------------------------

	describe("NoteEvent_Tags.New", () => {
		// The read itself puts its result in the cache, with the writes made meanwhile on top (useNotesQuery).
		it("reads the list for it", async () => {
			await handleNoteEvent({ event: makeNewEvent("uuid-remote") })

			expect(mockNotesQueryReadForNewNote.mock.calls).toEqual([["uuid-remote"]])
			expect(mockNotesWithContentQueryUpdate).not.toHaveBeenCalled()
		})

		it("skips the re-list for a note this device already listed (its own create/import/duplicate echo)", async () => {
			mockCurrentUserId.mockReturnValue(999n)
			mockNotesWithContentQueryGet.mockReturnValueOnce([{ uuid: "uuid-own", ownerId: 999n }])

			await handleNoteEvent({ event: makeNewEvent("uuid-own") })

			expect(mockNotesQueryReadForNewNote).not.toHaveBeenCalled()
			expect(mockNotesWithContentQueryUpdate).not.toHaveBeenCalled()
		})

		// A removal while the socket was down leaves the row, and a re-share announces the note again.
		it.each([
			["someone else's listed note", 999n],
			["a listed note while the account is not known yet", null]
		])("re-lists for %s", async (_name, currentUserId) => {
			mockCurrentUserId.mockReturnValue(currentUserId)
			mockNotesWithContentQueryGet.mockReturnValueOnce([{ uuid: "uuid-shared", ownerId: 5n }])

			await handleNoteEvent({ event: makeNewEvent("uuid-shared") })

			expect(mockNotesQueryReadForNewNote.mock.calls).toEqual([["uuid-shared"]])
		})

		it("re-lists for a note created elsewhere even when other notes are cached", async () => {
			mockNotesWithContentQueryGet.mockReturnValueOnce([{ uuid: "uuid-own" }])

			await handleNoteEvent({ event: makeNewEvent("uuid-remote") })

			expect(mockNotesQueryReadForNewNote).toHaveBeenCalledOnce()
		})

		it("re-lists when nothing is cached yet", async () => {
			mockNotesWithContentQueryGet.mockReturnValueOnce(undefined)

			await handleNoteEvent({ event: makeNewEvent("uuid-remote") })

			expect(mockNotesQueryReadForNewNote).toHaveBeenCalledOnce()
		})
	})

	// ---------------------------------------------------------------------------
	// NoteEvent_Tags.ContentEdited events.emit + not-found guard
	// ---------------------------------------------------------------------------

	describe("NoteEvent_Tags.ContentEdited", () => {
		it("emits 'noteContentEdited' when the note is found in the cache", async () => {
			const contentEditedPayload = { type: "md", chunkSize: 1024 }
			mockNotesWithContentQueryGet.mockReturnValueOnce([{ uuid: "uuid-1", title: "My Note" }])

			await handleNoteEvent({
				event: makeContentEditedEvent("uuid-1", contentEditedPayload)
			})

			expect(mockEventsEmit).toHaveBeenCalledOnce()
			expect(mockEventsEmit).toHaveBeenCalledWith("noteContentEdited", {
				noteUuid: "uuid-1",
				contentEdited: expect.objectContaining({ note: "uuid-1" }),
				content: "server text"
			})
		})

		// The server sends this device's own push back; the open editor must not hear about it.
		it("does not emit this device's own push coming back", async () => {
			mockCurrentUserId.mockReturnValue(999n)
			// Its own content: the registry is module state, which the other tests must not inherit.
			rememberNotePush("uuid-1", hashNoteContent("pushed here"))
			mockNotesWithContentQueryGet.mockReturnValueOnce([{ uuid: "uuid-1", title: "My Note", editedTimestamp: 10n }])

			await handleNoteEvent({
				event: makeContentEditedEvent("uuid-1", {
					content: { tag: "Decrypted", inner: ["pushed here"] },
					editorId: 999n,
					editedTimestamp: 20n
				})
			})

			expect(mockEventsEmit).not.toHaveBeenCalled()
		})

		it("takes this account's content it cannot decrypt for its own push, and another user's for theirs", async () => {
			mockCurrentUserId.mockReturnValue(999n)
			mockNotesWithContentQueryGet.mockReturnValue([{ uuid: "uuid-2", title: "My Note", editedTimestamp: 10n }])

			const encrypted = { content: { tag: "Encrypted", inner: ["x"] }, editedTimestamp: 20n }

			await handleNoteEvent({ event: makeContentEditedEvent("uuid-2", { ...encrypted, editorId: 999n }) })

			expect(mockEventsEmit).not.toHaveBeenCalled()

			await handleNoteEvent({ event: makeContentEditedEvent("uuid-2", { ...encrypted, editorId: 5n }) })

			expect(mockEventsEmit).toHaveBeenCalledWith("noteContentEdited", expect.objectContaining({ noteUuid: "uuid-2", content: undefined }))
		})

		it("does NOT emit when the note is not found in the cache", async () => {
			mockNotesWithContentQueryGet.mockReturnValueOnce([])

			await handleNoteEvent({
				event: makeContentEditedEvent("uuid-missing", {})
			})

			expect(mockEventsEmit).not.toHaveBeenCalled()
		})

		// Recorded for every delivered edit, refreshed or not: the next open of that note must re-read.
		it("marks the note's content as remotely edited, even when the note is not listed", async () => {
			mockNoteContentRemoteEditSeen.mockClear()
			mockNotesWithContentQueryGet.mockReturnValueOnce([])

			await handleNoteEvent({
				event: makeContentEditedEvent("uuid-missing", {})
			})

			expect(mockNoteContentRemoteEditSeen).toHaveBeenCalledWith("uuid-missing")
		})

		it("does not throw when the note is not found", async () => {
			mockNotesWithContentQueryGet.mockReturnValueOnce([])

			await expect(handleNoteEvent({ event: makeContentEditedEvent("uuid-missing", {}) })).resolves.toBeUndefined()
		})

		// The refresh exists so a body we now KNOW to be wrong isn't served offline. The exclusion for
		// the note the user is looking at lives inside notesOffline; here we pin that the handler asks
		// for it at all, and with the event's OWN edit stamp — the cached note still carries the
		// pre-edit one, and stamping the ledger with that would re-fetch the same body on every pass.
		it("refreshes the cached body, stamped with the event's edit timestamp rather than the cached note's", async () => {
			mockNotesWithContentQueryGet.mockReturnValueOnce([{ uuid: "uuid-1", title: "My Note", editedTimestamp: 10n }])

			await handleNoteEvent({
				event: makeContentEditedEvent("uuid-1", { editorId: 999n, editedTimestamp: 20n })
			})

			expect(mockRefreshAfterRemoteEdit).toHaveBeenCalledOnce()
			expect(mockRefreshAfterRemoteEdit).toHaveBeenCalledWith({
				note: expect.objectContaining({ uuid: "uuid-1", editedTimestamp: 20n }),
				content: "server text"
			})
		})

		// The event's decrypted body is handed over so the refresh can commit it without a download;
		// an undecryptable one is not, and the refresh fetches.
		it("hands the refresh the event's body only when it was decrypted", async () => {
			mockNotesWithContentQueryGet.mockReturnValueOnce([{ uuid: "uuid-1", title: "My Note", editedTimestamp: 10n }])

			await handleNoteEvent({
				event: makeContentEditedEvent("uuid-1", { content: { tag: "Encrypted", inner: ["x"] }, editorId: 5n, editedTimestamp: 20n })
			})

			expect(mockRefreshAfterRemoteEdit).toHaveBeenCalledWith({
				note: expect.objectContaining({ uuid: "uuid-1" }),
				content: undefined
			})
		})

		// The own-echo check consumes this device's push before the refresh runs, so the refresh does
		// not mistake the echo itself for a push still awaiting one.
		it("consumes this device's own echo before refreshing", async () => {
			mockCurrentUserId.mockReturnValue(999n)
			rememberNotePush("uuid-1", hashNoteContent("pushed here"))
			mockNotesWithContentQueryGet.mockReturnValueOnce([{ uuid: "uuid-1", title: "My Note", editedTimestamp: 10n }])

			let pendingAtRefresh: boolean | undefined

			mockRefreshAfterRemoteEdit.mockImplementationOnce(async () => {
				pendingAtRefresh = hasPendingNotePush("uuid-1")
			})

			await handleNoteEvent({
				event: makeContentEditedEvent("uuid-1", {
					content: { tag: "Decrypted", inner: ["pushed here"] },
					editorId: 999n,
					editedTimestamp: 20n
				})
			})

			expect(pendingAtRefresh).toBe(false)
			expect(mockRefreshAfterRemoteEdit).toHaveBeenCalledWith({
				note: expect.objectContaining({ uuid: "uuid-1", editedTimestamp: 20n }),
				content: "pushed here"
			})
		})

		// `editorId` is a USER id, not a device id — so filtering on it would also suppress an edit
		// this account made on ANOTHER device, which is the most common way a marked note goes stale
		// and exactly what this refresh exists to catch. The redundant fetch when the event echoes our
		// own push is the deliberate price; commitContent no-ops an identical body.
		it("refreshes even when the edit came from this account, because that may be another device", async () => {
			mockCurrentUserId.mockReturnValue(999n)
			mockNotesWithContentQueryGet.mockReturnValueOnce([{ uuid: "uuid-1", title: "My Note", editedTimestamp: 10n }])

			await handleNoteEvent({
				event: makeContentEditedEvent("uuid-1", { editorId: 999n, editedTimestamp: 20n })
			})

			expect(mockRefreshAfterRemoteEdit).toHaveBeenCalledOnce()
			expect(mockEventsEmit).toHaveBeenCalledOnce()
		})

		// Asserts the SWALLOW, not just that the handler resolved: the refresh is fire-and-forget, so
		// the handler resolves either way and removing the .catch would only turn the rejection into an
		// unhandled one that this suite never sees.
		it("swallows a refresh rejection into a warning rather than an unhandled rejection", async () => {
			const unhandled: unknown[] = []
			const onUnhandled = (reason: unknown): void => {
				unhandled.push(reason)
			}

			process.on("unhandledRejection", onUnhandled)

			try {
				mockRefreshAfterRemoteEdit.mockRejectedValueOnce(new Error("network"))
				mockNotesWithContentQueryGet.mockReturnValueOnce([{ uuid: "uuid-1", title: "My Note", editedTimestamp: 10n }])

				await expect(
					handleNoteEvent({ event: makeContentEditedEvent("uuid-1", { editorId: 999n, editedTimestamp: 20n }) })
				).resolves.toBeUndefined()

				// Let the rejection settle through the .catch.
				await new Promise(resolve => setTimeout(resolve, 0))

				expect(unhandled).toEqual([])
				expect(loggerMock.warn).toHaveBeenCalledWith(
					"notes",
					expect.stringContaining("refresh after remote content edit"),
					expect.objectContaining({ noteUuid: "uuid-1" })
				)
			} finally {
				process.off("unhandledRejection", onUnhandled)
			}
		})
	})

	describe("NoteEvent_Tags.ContentEdited brings the listed note up to date", () => {
		const listed = { uuid: "uuid-1", title: "My Note", noteType: NoteType.Text, editedTimestamp: 10n, preview: "old", pinned: true }
		const edited = (over: Record<string, unknown>) =>
			makeContentEditedEvent("uuid-1", {
				content: { tag: "Decrypted", inner: ["<ul data-checked=\"false\"><li>milk</li></ul>"] },
				editorId: 5n,
				editedTimestamp: 20n,
				noteType: NoteType.Checklist,
				...over
			})
		const patched = (row: Record<string, unknown> = listed) => capturedUpdaters.reduce<unknown[]>((notes, updater) => updater(notes), [row])

		beforeEach(() => {
			mockNotesWithContentQueryGet.mockReturnValue([listed])
		})

		it("takes the event's type, time and a preview in that type, before the open editor hears of it", async () => {
			mockEventsEmit.mockImplementationOnce(() => {
				expect(capturedUpdaters).toHaveLength(1)
			})

			await handleNoteEvent({ event: edited({}) })

			expect(patched()).toEqual([{ ...listed, noteType: NoteType.Checklist, editedTimestamp: 20n, preview: "milk" }])
			expect(mockEventsEmit).toHaveBeenCalledOnce()
			expect(mockNotesQueryFetch).not.toHaveBeenCalled()
		})

		// A type change re-sends the content, which this device may have pushed itself.
		it("takes a type change made on another device that reads as this device's own push", async () => {
			mockCurrentUserId.mockReturnValue(999n)
			rememberNotePush("uuid-1", hashNoteContent("same text"))

			await handleNoteEvent({
				event: edited({ content: { tag: "Decrypted", inner: ["same text"] }, editorId: 999n, noteType: NoteType.Md })
			})

			expect(mockEventsEmit).not.toHaveBeenCalled()
			expect(patched()).toEqual([{ ...listed, noteType: NoteType.Md, editedTimestamp: 20n, preview: "same text" }])
		})

		it("keeps the preview when the content did not decrypt", async () => {
			await handleNoteEvent({ event: edited({ content: { tag: "Encrypted", inner: ["x"] } }) })

			expect(patched()).toEqual([{ ...listed, noteType: NoteType.Checklist, editedTimestamp: 20n }])
		})

		it("writes nothing for the echo of a push whose response already landed", async () => {
			await handleNoteEvent({ event: edited({ editedTimestamp: 10n, noteType: NoteType.Text }) })

			expect(capturedUpdaters).toEqual([])
			expect(mockNotesQueryFetch).not.toHaveBeenCalled()
		})

		it("leaves a row a list read brought past the event alone", async () => {
			await handleNoteEvent({ event: edited({}) })

			const newer = { ...listed, noteType: NoteType.Rich, editedTimestamp: 30n }

			expect(patched(newer)).toEqual([newer])
		})

		// Late, or the row carries this device's clock (a restored version): the stamps cannot tell which.
		it("re-reads the list for an older event of another type, instead of taking it", async () => {
			mockNotesQueryFetch.mockRejectedValueOnce(new Error("offline"))

			await expect(handleNoteEvent({ event: edited({ editedTimestamp: 5n }) })).resolves.toBeUndefined()

			expect(capturedUpdaters).toEqual([])
			expect(mockNotesQueryFetch).toHaveBeenCalledOnce()
		})

		// A list read under way may predate the edit; a write made during it is applied to its result.
		it("records the change for a note a list read under way may bring", async () => {
			mockNotesWithContentQueryGet.mockReturnValue([])

			await handleNoteEvent({ event: edited({}) })

			expect(patched()).toEqual([{ ...listed, noteType: NoteType.Checklist, editedTimestamp: 20n, preview: "milk" }])
		})

		it("writes no list while none was ever read", async () => {
			mockNotesWithContentQueryGet.mockReturnValue(undefined)

			await handleNoteEvent({ event: edited({}) })

			expect(capturedUpdaters).toEqual([])
		})
	})

	describe("NoteEvent_Tags.Deleted reclaims the note's cached body", () => {
		// The account no longer has this note, so holding its decrypted body is retention of data that
		// is gone. Previously only MARKED notes converged, via the sync pass's prune — a note merely
		// opened once kept its plaintext body until logout or the cache TTL.
		it("evicts the cached body and drops the ledger row", async () => {
			await handleNoteEvent({ event: makeDeletedEvent("uuid-1") })

			expect(mockRemoveQueryEverywhere).toHaveBeenCalledWith(["useNoteContentQuery", { uuid: "uuid-1" }])
			expect(mockForget).toHaveBeenCalledWith({ uuid: "uuid-1" })
		})

		it("does not throw when dropping the ledger row fails", async () => {
			mockForget.mockRejectedValueOnce(new Error("kv"))

			await expect(handleNoteEvent({ event: makeDeletedEvent("uuid-1") })).resolves.toBeUndefined()
		})
	})

	// ---------------------------------------------------------------------------
	// Default case throws 'Unhandled note event'
	// ---------------------------------------------------------------------------

	describe("default case — unhandled event tag", () => {
		it("throws 'Unhandled note event' for an unknown event tag", async () => {
			await expect(handleNoteEvent({ event: makeUnknownEvent() })).rejects.toThrow("Unhandled note event")
		})
	})
})
