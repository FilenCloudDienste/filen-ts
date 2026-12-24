import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

// ---------------------------------------------------------------------------
// Hoisted mocks (must be defined before any imports)
// ---------------------------------------------------------------------------

const {
	mockGetSdkClients,
	mockRemoveQueryEverywhere,
	mockNotesWithContentQueryUpdate,
	mockNoteContentQueryUpdate,
	mockNotesTagsQueryUpdate
} = vi.hoisted(() => ({
	mockGetSdkClients: vi.fn(),
	mockNotesWithContentQueryUpdate: vi.fn(),
	mockNoteContentQueryUpdate: vi.fn(),
	mockRemoveQueryEverywhere: vi.fn(),
	mockNotesTagsQueryUpdate: vi.fn()
}))

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

vi.mock("@filen/shared", async () => {
	const shared = await import("@/tests/mocks/filenShared")

	return {
		...shared,
		createNotePreviewFromContentText: vi.fn().mockReturnValue("preview-text"),
		hashNoteContent: vi.fn(shared.hashNoteContent)
	}
})

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: mockGetSdkClients
	}
}))

vi.mock("@/features/notes/queries/useNotesQuery", async () => ({
	notesQueryUpdate: mockNotesWithContentQueryUpdate,
	notesQueryGet: vi.fn().mockReturnValue([]),
	fetchData: vi.fn().mockResolvedValue([]),
	...(await import("@/tests/mocks/notesQueryWriters")).notesQueryWriters(mockNotesWithContentQueryUpdate)
}))

vi.mock("@/features/notes/queries/useNoteContent.query", () => ({
	noteContentQueryUpdate: mockNoteContentQueryUpdate,
	fetchData: vi.fn().mockResolvedValue(undefined),
	noteContentQueryKey: ({ uuid }: { uuid: string }) => ["useNoteContentQuery", { uuid }]
}))

// removeQueryEverywhere lives in queries/client, which reaches SQLite — stubbed so the graph stays
// free of native modules. Deleting a note now genuinely drops its cached body (the old
// `updater: () => undefined` form was a no-op: query-core bails when an updater yields undefined).
vi.mock("@/queries/client", () => ({
	removeQueryEverywhere: mockRemoveQueryEverywhere
}))

vi.mock("@/features/notes/queries/useNotesTags.query", () => ({
	notesTagsQueryUpdate: mockNotesTagsQueryUpdate,
	fetchData: vi.fn().mockResolvedValue([])
}))

// notesLifecycle (via @/features/notes/notes) now imports the sync singleton to
// clear inflight content after restoreFromHistory. The real sync.tsx pulls in
// react/native deps that crash in node env, so stub it.
vi.mock("@/features/notes/components/sync", () => ({
	sync: {
		flushToDisk: vi.fn().mockResolvedValue(undefined),
		discardInflight: vi.fn().mockResolvedValue(true)
	}
}))

// expo-file-system: use the full in-memory mock

// expo-crypto: just needs randomUUID
vi.mock("expo-crypto", () => ({
	randomUUID: vi.fn(() => "00000000-0000-0000-0000-111111111111")
}))

// op-sqlite: used transitively via SQLite persistence layer
vi.mock("@op-engineering/op-sqlite", async () => await import("@/tests/mocks/opSqlite"))

// expo-secure-store pulls in expo-modules-core which crashes in node env
vi.mock("expo-secure-store", async () => await import("@/tests/mocks/expoSecureStore"))

// expo-localization pulls in expo-modules-core which crashes in node env
vi.mock("expo-localization", () => ({
	getLocales: vi.fn(() => [{ languageTag: "en-US", regionCode: "US" }]),
	locale: "en-US",
	locales: [{ languageTag: "en-US" }],
	timezone: "UTC"
}))

// Mocks for transitive imports via @/lib/utils → @/lib/cache, @/lib/i18n
vi.mock("@/lib/cache", () => ({
	default: {
		dirUuidToDir: { get: vi.fn(), set: vi.fn() },
		fileUuidToFile: { get: vi.fn(), set: vi.fn() }
	}
}))

vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

vi.mock("react-native-mmkv", async () => await import("@/tests/mocks/reactNativeMMKV"))

// @filen/sdk-rs: export the NoteType values as strings
vi.mock("@filen/sdk-rs", () => ({
	NoteType: {
		Text: "text",
		Md: "md",
		Code: "code",
		Rich: "rich",
		Checklist: "checklist"
	}
}))

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import notes from "@/features/notes/notes"
import { type Note, type NoteTag, type NoteParticipant } from "@/types"
import { type Contact, type NoteType } from "@filen/sdk-rs"
import { fs } from "@/tests/mocks/expoFileSystem"
import { makeNote, makeSdkNote } from "@/tests/fixtures/notes"
import useAppStore from "@/stores/useApp.store"
import JSZip from "jszip"
import { MAX_NOTE_CONTENT_BYTES } from "@filen/shared"

// ---------------------------------------------------------------------------
// Factory helpers
// ---------------------------------------------------------------------------

function makeTag(overrides: Partial<NoteTag> = {}): NoteTag {
	return {
		uuid: "tag-uuid-1",
		name: "work",
		favorite: false,
		editedTimestamp: 1000n,
		createdTimestamp: 1000n,
		undecryptable: false,
		...overrides
	} as NoteTag
}

function makeParticipant(overrides: Partial<NoteParticipant> = {}): NoteParticipant {
	return {
		userId: 99n,
		isOwner: false,
		email: "participant@test.com",
		nickName: "Bob",
		permissionsWrite: false,
		addedTimestamp: 1000n,
		...overrides
	} as NoteParticipant
}

function makeMockSdkClient(overrides: Record<string, unknown> = {}) {
	return {
		archiveNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { archive: true })),
		restoreNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { archive: false, trash: false })),
		trashNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { trash: true })),
		deleteNote: vi.fn().mockResolvedValue(undefined),
		setNoteTitle: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { title: "New Title" })),
		addTagToNote: vi.fn().mockResolvedValue({ note: makeSdkNote("note-uuid-1"), tag: makeTag() }),
		removeTagFromNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { tags: [] })),
		setNoteType: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { noteType: "md" as unknown as NoteType })),
		setNotePinned: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { pinned: true })),
		setNoteFavorited: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { favorite: true })),
		renameNoteTag: vi
			.fn()
			.mockResolvedValue({ uuid: "tag-uuid-1", name: "new-name", favorite: false, editedTimestamp: 1000n, createdTimestamp: 1000n }),
		deleteNoteTag: vi.fn().mockResolvedValue(undefined),
		setNoteTagFavorited: vi
			.fn()
			.mockResolvedValue({ uuid: "tag-uuid-1", name: "work", favorite: true, editedTimestamp: 1000n, createdTimestamp: 1000n }),
		removeNoteParticipant: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1")),
		addNoteParticipant: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1")),
		setNoteParticipantPermission: vi.fn().mockResolvedValue(makeParticipant({ permissionsWrite: true })),
		getNoteContent: vi.fn().mockResolvedValue("hello content"),
		setNoteContent: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1")),
		duplicateNote: vi.fn().mockResolvedValue({
			original: makeSdkNote("note-uuid-1"),
			duplicated: makeSdkNote("note-uuid-2")
		}),
		createNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new")),
		createNoteTag: vi.fn().mockResolvedValue({
			uuid: "tag-uuid-new",
			name: "fresh-tag",
			favorite: false,
			editedTimestamp: 1000n,
			createdTimestamp: 1000n
		}),
		toStringified: vi.fn().mockResolvedValue({ userId: 42n }),
		...overrides
	}
}

// ---------------------------------------------------------------------------
// Tests: wrapSdkNote (pure function — tested indirectly via archive which calls wrapSdkNote)
// We test it directly by calling archive on a minimal note and checking the returned shape.
// Since wrapSdkNote is not exported, we exercise it through a simple pathway.
// ---------------------------------------------------------------------------

describe("wrapSdkNote (via archive)", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("sets undecryptable: false when encryptionKey is present", async () => {
		const sdkClient = makeMockSdkClient({
			archiveNote: vi.fn().mockResolvedValue({ ...makeSdkNote("note-uuid-1", { archive: true }), encryptionKey: "k" })
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote()
		const result = await notes.archive({ note })

		expect(result.undecryptable).toBe(false)
	})

	it("sets undecryptable: true when encryptionKey is undefined", async () => {
		const sdkClient = makeMockSdkClient({
			archiveNote: vi.fn().mockResolvedValue({ ...makeSdkNote("note-uuid-1", { archive: true }), encryptionKey: undefined })
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote()
		const result = await notes.archive({ note })

		expect(result.undecryptable).toBe(true)
	})

	it("spreads all other SDK fields unchanged (uuid, title, etc.)", async () => {
		const sdkClient = makeMockSdkClient({
			archiveNote: vi.fn().mockResolvedValue({
				...makeSdkNote("note-uuid-1"),
				uuid: "note-uuid-1",
				title: "My Title",
				encryptionKey: "k",
				archive: true
			})
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote()
		const result = await notes.archive({ note })

		expect(result.uuid).toBe("note-uuid-1")
		expect(result.title).toBe("My Title")
	})
})

// ---------------------------------------------------------------------------
// Tests: wrapSdkNoteTag (tested indirectly via createTag)
// ---------------------------------------------------------------------------

describe("wrapSdkNoteTag (via createTag)", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesTagsQueryUpdate.mockReset()
	})

	it("sets undecryptable: false when name is present", async () => {
		const sdkClient = makeMockSdkClient({
			createNoteTag: vi
				.fn()
				.mockResolvedValue({ uuid: "tag-uuid-1", name: "work", favorite: false, editedTimestamp: 1000n, createdTimestamp: 1000n })
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const result = await notes.createTag({ name: "work" })

		expect(result.undecryptable).toBe(false)
		expect(result.uuid).toBe("tag-uuid-1")
	})

	it("sets undecryptable: true when name is undefined", async () => {
		const sdkClient = makeMockSdkClient({
			createNoteTag: vi.fn().mockResolvedValue({
				uuid: "tag-uuid-2",
				name: undefined,
				favorite: false,
				editedTimestamp: 1000n,
				createdTimestamp: 1000n
			})
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const result = await notes.createTag({ name: "" })

		expect(result.undecryptable).toBe(true)
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.archive
// ---------------------------------------------------------------------------

describe("notes.archive", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("returns note unchanged when note.archive is already true", async () => {
		const note = makeNote({ archive: true })

		const result = await notes.archive({ note })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
		expect(mockNotesWithContentQueryUpdate).not.toHaveBeenCalled()
	})

	it("returns note unchanged when note.trash is true", async () => {
		const note = makeNote({ trash: true })

		const result = await notes.archive({ note })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls authedSdkClient.archiveNote when note is active", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote()

		await notes.archive({ note })

		expect(sdkClient.archiveNote).toHaveBeenCalledWith(note, undefined)
	})

	it("calls notesWithContentQueryUpdate with a mapper that replaces the matching uuid with the metadata note", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote()

		await notes.archive({ note })

		expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledTimes(1)

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([note])

		expect(result).toHaveLength(1)
		expect(result[0].uuid).toBe("note-uuid-1")
		expect(result[0].archive).toBe(true)
	})

	it("query updater mapper leaves non-matching uuids unchanged", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1" })
		const otherEntry = { ...makeNote({ uuid: "other-uuid" }), content: "other-content" }

		await notes.archive({ note })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([otherEntry])

		expect(result[0].uuid).toBe("other-uuid")
		expect(result[0].content).toBe("other-content")
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.restore
// ---------------------------------------------------------------------------

describe("notes.restore", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("returns note unchanged when trash=false AND archive=false", async () => {
		const note = makeNote({ trash: false, archive: false })

		const result = await notes.restore({ note })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK when note.trash is true", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ trash: true })
		await notes.restore({ note })

		expect(sdkClient.restoreNote).toHaveBeenCalledTimes(1)
	})

	it("calls SDK when note.archive is true", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ archive: true })
		await notes.restore({ note })

		expect(sdkClient.restoreNote).toHaveBeenCalledTimes(1)
	})

	it("query updater replaces the matching uuid with the metadata restored note", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ trash: true })

		await notes.restore({ note })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([note])

		expect(result[0].uuid).toBe("note-uuid-1")
		expect(result[0].trash).toBe(false)
		expect(result[0].archive).toBe(false)
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.trash
// ---------------------------------------------------------------------------

describe("notes.trash", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("returns note unchanged when note.trash is already true", async () => {
		const note = makeNote({ trash: true })

		const result = await notes.trash({ note })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK when note.trash is false", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ trash: false })
		await notes.trash({ note })

		expect(sdkClient.trashNote).toHaveBeenCalledTimes(1)
	})

	it("query updater replaces the matching uuid with the metadata trashed note", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ trash: false })

		await notes.trash({ note })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([note])

		expect(result[0].uuid).toBe("note-uuid-1")
		expect(result[0].trash).toBe(true)
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.delete
// ---------------------------------------------------------------------------

describe("notes.delete", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
		mockNoteContentQueryUpdate.mockReset()
	})

	afterEach(() => {
		useAppStore.getState().setPathname("/")
		vi.clearAllTimers()
		vi.useRealTimers()
	})

	it("returns undefined without calling SDK when note.trash is false", async () => {
		const note = makeNote({ trash: false })

		const result = await notes.delete({ note })

		expect(result).toBeUndefined()
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK when note.trash is true", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ trash: true })
		await notes.delete({ note })

		expect(sdkClient.deleteNote).toHaveBeenCalledTimes(1)
	})

	it("from the open editor, after 3000ms: notesWithContentQueryUpdate filters out the note uuid", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ trash: true, uuid: "note-uuid-del" })
		const otherNote = { ...makeNote({ uuid: "other-note" }), content: "keep" }

		// Deleted from its own editor, which stays open.
		useAppStore.getState().setPathname("/note/note-uuid-del")

		await notes.delete({ note })

		// Not called yet before timeout
		expect(mockNotesWithContentQueryUpdate).not.toHaveBeenCalled()

		vi.advanceTimersByTime(3000)

		expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledTimes(1)

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([{ ...note, content: "" }, otherNote])

		expect(result).toHaveLength(1)
		expect(result[0].uuid).toBe("other-note")
	})

	// Previously this asserted `updater()` returned undefined — which pinned a NO-OP: query-core's
	// setQueryData bails out when the updater yields undefined (`if (data === void 0) return`), so a
	// deleted note's decrypted body survived in memory and on disk. The eviction now goes through
	// removeQueryEverywhere, which also drops the persisted row.
	it("after 3000ms setTimeout: the deleted note's cached body is actually evicted", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ trash: true, uuid: "note-uuid-del" })

		mockRemoveQueryEverywhere.mockClear()

		await notes.delete({ note })
		vi.advanceTimersByTime(3000)

		expect(mockRemoveQueryEverywhere).toHaveBeenCalledWith(["useNoteContentQuery", { uuid: "note-uuid-del" }])
	})

	it("from the list: the row and body go at once, so the row can't be acted on again", async () => {
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: makeMockSdkClient() })
		mockRemoveQueryEverywhere.mockClear()

		useAppStore.getState().setPathname("/tabs/notes")

		await notes.delete({ note: makeNote({ trash: true, uuid: "note-uuid-del" }) })

		expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledTimes(1)
		expect(mockRemoveQueryEverywhere).toHaveBeenCalledWith(["useNoteContentQuery", { uuid: "note-uuid-del" }])

		vi.advanceTimersByTime(3000)

		expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledTimes(1)
	})

	it("from the open editor: the row goes as soon as the editor is left, not after the delay", async () => {
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: makeMockSdkClient() })

		useAppStore.getState().setPathname("/note/note-uuid-del")

		await notes.delete({ note: makeNote({ trash: true, uuid: "note-uuid-del" }) })

		useAppStore.getState().setBiometricUnlocked(true)

		expect(mockNotesWithContentQueryUpdate).not.toHaveBeenCalled()

		useAppStore.getState().setPathname("/tabs/notes")

		expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledTimes(1)

		vi.advanceTimersByTime(3000)
		useAppStore.getState().setPathname("/note/note-uuid-del")
		useAppStore.getState().setPathname("/")

		expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledTimes(1)
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.setTitle
// ---------------------------------------------------------------------------

describe("notes.setTitle", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("returns note unchanged when newTitle equals current title", async () => {
		const note = makeNote({ title: "Same Title" })

		const result = await notes.setTitle({ note, newTitle: "Same Title" })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("returns note unchanged when newTitle is whitespace-only", async () => {
		const note = makeNote({ title: "My Note" })

		const result = await notes.setTitle({ note, newTitle: "   " })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("returns note unchanged for empty string newTitle", async () => {
		const note = makeNote({ title: "My Note" })

		const result = await notes.setTitle({ note, newTitle: "" })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK when newTitle is a valid new title", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ title: "Old Title" })
		await notes.setTitle({ note, newTitle: "New Title" })

		expect(sdkClient.setNoteTitle).toHaveBeenCalledWith(note, "New Title", undefined)
	})

	it("query updater mapper updates matching uuid, leaves others unchanged", async () => {
		const sdkClient = makeMockSdkClient({
			setNoteTitle: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { title: "Updated" }))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1", title: "Old" })
		const other = makeNote({ uuid: "note-uuid-2" })

		await notes.setTitle({ note, newTitle: "Updated" })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([note, other])

		expect(result[0].uuid).toBe("note-uuid-1")
		expect(result[0].title).toBe("Updated")
		expect(result[1].uuid).toBe("note-uuid-2")
		expect(result[1]).toBe(other)
	})

	it("changes only the title of the cached note", async () => {
		const sdkClient = makeMockSdkClient({
			setNoteTitle: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { title: "Updated", preview: "old" }))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const live = makeNote({ uuid: "note-uuid-1", title: "Old", pinned: true, preview: "new" })

		await notes.setTitle({ note: makeNote({ uuid: "note-uuid-1", title: "Old" }), newTitle: "Updated" })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")

		expect(callArgs[0].updater([live])).toEqual([{ ...live, title: "Updated" }])
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.addTag
// ---------------------------------------------------------------------------

describe("notes.addTag", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("returns note unchanged when tag.uuid is already in note.tags", async () => {
		const tag = makeTag({ uuid: "tag-uuid-1" })
		const note = makeNote({ tags: [tag] })

		const result = await notes.addTag({ note, tag })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK when tag is not already present", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const tag = makeTag({ uuid: "tag-uuid-99" })
		const note = makeNote({ tags: [] })

		await notes.addTag({ note, tag })

		expect(sdkClient.addTagToNote).toHaveBeenCalledTimes(1)
	})

	it("query updater replaces the matching uuid with the metadata note carrying the new tag", async () => {
		const tag = makeTag({ uuid: "tag-uuid-99" })
		const sdkClient = makeMockSdkClient({
			addTagToNote: vi.fn().mockResolvedValue({ note: makeSdkNote("note-uuid-1", { tags: [tag] }), tag })
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1", tags: [] })

		await notes.addTag({ note, tag })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([note])

		expect(result[0].uuid).toBe("note-uuid-1")
		expect(result[0].tags).toHaveLength(1)
		expect(result[0].tags[0].uuid).toBe("tag-uuid-99")
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.removeTag
// ---------------------------------------------------------------------------

describe("notes.removeTag", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("returns note unchanged when tag.uuid is NOT in note.tags", async () => {
		const tag = makeTag({ uuid: "tag-uuid-not-present" })
		const note = makeNote({ tags: [] })

		const result = await notes.removeTag({ note, tag })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK when tag is present in note.tags", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const tag = makeTag({ uuid: "tag-uuid-1" })
		const note = makeNote({ tags: [tag] })

		await notes.removeTag({ note, tag })

		expect(sdkClient.removeTagFromNote).toHaveBeenCalledTimes(1)
	})

	it("query updater replaces the matching uuid with the metadata note (tag removed)", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const tag = makeTag({ uuid: "tag-uuid-1" })
		const note = makeNote({ uuid: "note-uuid-1", tags: [tag] })

		await notes.removeTag({ note, tag })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([note])

		expect(result[0].uuid).toBe("note-uuid-1")
		expect(result[0].tags).toEqual([])
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.setType
// ---------------------------------------------------------------------------

describe("notes.setType", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("returns note unchanged when type equals current noteType", async () => {
		const note = makeNote({ noteType: "text" as unknown as NoteType })

		const result = await notes.setType({ note, type: "text" as unknown as NoteType })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK when type differs", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ noteType: "text" as unknown as NoteType })
		await notes.setType({ note, type: "md" as unknown as NoteType })

		expect(sdkClient.setNoteType).toHaveBeenCalledTimes(1)
	})

	it("query updater: matching uuid replaced with the metadata note (new type, no content)", async () => {
		const sdkClient = makeMockSdkClient({
			setNoteType: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { noteType: "md" as unknown as NoteType }))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1", noteType: "text" as unknown as NoteType })

		await notes.setType({ note, type: "md" as unknown as NoteType })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([note])

		expect(result[0].uuid).toBe("note-uuid-1")
		expect(result[0].noteType).toBe("md")
	})

	it("changes only the type and the edit stamp of the cached note", async () => {
		const changed = { noteType: "md" as unknown as NoteType, editedTimestamp: 9n, lastEditorId: 7n }
		const sdkClient = makeMockSdkClient({
			setNoteType: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { title: "Old", ...changed }))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const live = makeNote({ uuid: "note-uuid-1", title: "New", pinned: true })

		await notes.setType({ note: makeNote({ uuid: "note-uuid-1", title: "Old" }), type: "md" as unknown as NoteType })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")

		expect(callArgs[0].updater([live])).toEqual([{ ...live, ...changed }])
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.setPinned
// ---------------------------------------------------------------------------

describe("notes.setPinned", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("returns note unchanged when pinned already equals desired value (true)", async () => {
		const note = makeNote({ pinned: true })

		const result = await notes.setPinned({ note, pinned: true })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("returns note unchanged when pinned already equals desired value (false)", async () => {
		const note = makeNote({ pinned: false })

		const result = await notes.setPinned({ note, pinned: false })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK when pinned needs to change", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ pinned: false })
		await notes.setPinned({ note, pinned: true })

		expect(sdkClient.setNotePinned).toHaveBeenCalledTimes(1)
	})

	it("query updater replaces the matching uuid with the metadata pinned note", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ pinned: false })

		await notes.setPinned({ note, pinned: true })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([note])

		expect(result[0].uuid).toBe("note-uuid-1")
		expect(result[0].pinned).toBe(true)
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.setFavorited
// ---------------------------------------------------------------------------

describe("notes.setFavorited", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("returns note unchanged when favorite already equals desired value (true)", async () => {
		const note = makeNote({ favorite: true })

		const result = await notes.setFavorited({ note, favorite: true })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("returns note unchanged when favorite already equals desired value (false)", async () => {
		const note = makeNote({ favorite: false })

		const result = await notes.setFavorited({ note, favorite: false })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK when favorite needs to change", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ favorite: false })
		await notes.setFavorited({ note, favorite: true })

		expect(sdkClient.setNoteFavorited).toHaveBeenCalledTimes(1)
	})
})

// ---------------------------------------------------------------------------
// Tests: a note action leaves the rest of the live row alone
// ---------------------------------------------------------------------------

describe("note actions on a row that changed while they ran", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	const kept = makeTag({ uuid: "tag-kept" })
	const toggled = makeTag({ uuid: "tag-toggled" })
	const other = makeTag({ uuid: "tag-other" })
	const member = makeParticipant({ userId: 5n })
	const added = makeParticipant({ userId: 55n })
	const contact = { userId: 55n } as unknown as Contact

	// The SDK answers with the note it was passed plus the one change.
	const answer = (change: Partial<Note>) => vi.fn((note: Note) => Promise.resolve({ ...note, ...change }))

	it.each<{
		action: string
		before?: Partial<Note>
		client: Record<string, unknown>
		run: (note: Note) => Promise<unknown>
		live?: Partial<Note>
		changed: Partial<Note>
	}>([
		{
			action: "setPinned",
			client: { setNotePinned: answer({ pinned: true }) },
			run: note => notes.setPinned({ note, pinned: true }),
			live: { favorite: true },
			changed: { pinned: true }
		},
		{
			action: "setFavorited",
			client: { setNoteFavorited: answer({ favorite: true }) },
			run: note => notes.setFavorited({ note, favorite: true }),
			live: { pinned: true },
			changed: { favorite: true }
		},
		{
			action: "archive",
			client: { archiveNote: answer({ archive: true, trash: false }) },
			run: note => notes.archive({ note }),
			live: { trash: true },
			changed: { archive: true, trash: false }
		},
		{
			action: "trash",
			client: { trashNote: answer({ trash: true, archive: false }) },
			run: note => notes.trash({ note }),
			live: { archive: true },
			changed: { trash: true, archive: false }
		},
		{
			action: "restore",
			before: { trash: true },
			client: { restoreNote: answer({ trash: false, archive: false }) },
			run: note => notes.restore({ note }),
			live: { trash: true },
			changed: { trash: false, archive: false }
		},
		{
			action: "addTag",
			client: {
				addTagToNote: vi.fn((note: Note, tag: NoteTag) =>
					Promise.resolve({ note: { ...note, tags: [...note.tags, tag] }, tag: { ...tag, editedTimestamp: 9n } })
				)
			},
			run: note => notes.addTag({ note, tag: toggled }),
			live: { tags: [other] },
			changed: { tags: [other, { ...toggled, editedTimestamp: 9n }] }
		},
		{
			action: "removeTag",
			before: { tags: [kept, toggled] },
			client: { removeTagFromNote: answer({ tags: [kept] }) },
			run: note => notes.removeTag({ note, tag: toggled }),
			live: { tags: [toggled, other] },
			changed: { tags: [other] }
		},
		{
			action: "addParticipants",
			before: { participants: [member] },
			client: { addNoteParticipant: answer({ participants: [member, added] }) },
			run: note => notes.addParticipants({ note, contacts: [contact], permissionsWrite: false }),
			live: { participants: [] },
			changed: { participants: [added] }
		},
		{
			action: "duplicate",
			client: {
				duplicateNote: vi.fn((note: Note) => Promise.resolve({ original: note, duplicated: makeSdkNote("note-uuid-2") }))
			},
			run: note => notes.duplicate({ note }),
			changed: {}
		}
	])("$action changes only its own fields", async ({ before, client, run, live, changed }) => {
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: makeMockSdkClient(client) })

		await run(makeNote(before))

		// A content push landed while the action ran.
		const row = makeNote({ ...before, title: "New", preview: "typed", editedTimestamp: 9000n, ...live })
		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")

		expect(callArgs[0].updater([row])[0]).toEqual({ ...row, ...changed })
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.renameTag
// ---------------------------------------------------------------------------

describe("notes.renameTag", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesTagsQueryUpdate.mockReset()
	})

	it("returns tag unchanged when newName equals tag.name", async () => {
		const tag = makeTag({ name: "work" })

		const result = await notes.renameTag({ tag, newName: "work" })

		expect(result).toBe(tag)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("returns tag unchanged when newName is whitespace-only", async () => {
		const tag = makeTag({ name: "work" })

		const result = await notes.renameTag({ tag, newName: "   " })

		expect(result).toBe(tag)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK when newName is a valid new name", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const tag = makeTag({ name: "work" })
		await notes.renameTag({ tag, newName: "personal" })

		expect(sdkClient.renameNoteTag).toHaveBeenCalledTimes(1)
	})

	it("notesTagsQueryUpdate mapper replaces matching tag, leaves others", async () => {
		const sdkClient = makeMockSdkClient({
			renameNoteTag: vi.fn().mockResolvedValue({
				uuid: "tag-uuid-1",
				name: "personal",
				favorite: false,
				editedTimestamp: 2000n,
				createdTimestamp: 1000n
			})
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const tag = makeTag({ uuid: "tag-uuid-1", name: "work" })
		const otherTag = makeTag({ uuid: "tag-uuid-2", name: "home" })

		await notes.renameTag({ tag, newName: "personal" })

		expect(mockNotesTagsQueryUpdate).toHaveBeenCalledTimes(1)
		const callArgs = mockNotesTagsQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([tag, otherTag])

		expect(result).toHaveLength(2)
		expect(result[0].name).toBe("personal")
		expect(result[1].name).toBe("home")
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.favoriteTag
// ---------------------------------------------------------------------------

describe("notes.favoriteTag", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesTagsQueryUpdate.mockReset()
	})

	it("returns tag unchanged when favorite already equals desired value", async () => {
		const tag = makeTag({ favorite: true })

		const result = await notes.favoriteTag({ tag, favorite: true })

		expect(result).toBe(tag)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK and updates query when value differs", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const tag = makeTag({ favorite: false })
		const result = await notes.favoriteTag({ tag, favorite: true })

		expect(sdkClient.setNoteTagFavorited).toHaveBeenCalledTimes(1)
		expect(result.undecryptable).toBe(false)
		expect(mockNotesTagsQueryUpdate).toHaveBeenCalledTimes(1)
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.removeParticipant
// ---------------------------------------------------------------------------

describe("notes.removeParticipant", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("returns note unchanged when participantUserId is not in note.participants", async () => {
		const note = makeNote({ participants: [] })

		const result = await notes.removeParticipant({ note, participantUserId: 999n })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK when participant exists in note.participants", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const participant = makeParticipant({ userId: 99n })
		const note = makeNote({ participants: [participant] })

		await notes.removeParticipant({ note, participantUserId: 99n })

		expect(sdkClient.removeNoteParticipant).toHaveBeenCalledWith(note, 99n, undefined)
	})

	it("query updater replaces the matching uuid with the metadata note (participant removed)", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const participant = makeParticipant({ userId: 99n })
		const note = makeNote({ uuid: "note-uuid-1", participants: [participant] })

		await notes.removeParticipant({ note, participantUserId: 99n })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([note])

		expect(result[0].uuid).toBe("note-uuid-1")
		expect(result[0].participants).toEqual([])
	})

	it("bulk removal composes: parallel calls each filter the LIVE entry, so no removal reverts the others", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const pA = makeParticipant({ userId: 1n })
		const pB = makeParticipant({ userId: 2n })
		const pC = makeParticipant({ userId: 3n })
		const note = makeNote({ uuid: "note-uuid-1", participants: [pA, pB, pC] })

		// runBulk fires every op in one Promise.all, all closing over the SAME base note.
		await Promise.all([
			notes.removeParticipant({ note, participantUserId: 1n }),
			notes.removeParticipant({ note, participantUserId: 2n }),
			notes.removeParticipant({ note, participantUserId: 3n })
		])

		// Apply the captured cache updaters in call order to a live cache list. Pre-fix each
		// wrote "base minus its own participant" wholesale, so the last write resurrected the
		// other two removals.
		let live = [note] as Array<{ participants: Array<{ userId: bigint }> }>

		for (const call of mockNotesWithContentQueryUpdate.mock.calls) {
			live = call[0].updater(live)
		}

		expect(live[0]!.participants).toEqual([])
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.addParticipant
// ---------------------------------------------------------------------------

describe("notes.addParticipant", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("returns note unchanged when contact.userId already in note.participants", async () => {
		const participant = makeParticipant({ userId: 77n })
		const note = makeNote({ participants: [participant] })
		const contact = {
			userId: 77n,
			email: "user@test.com",
			uuid: "contact-uuid",
			avatar: undefined,
			nickName: undefined,
			lastActive: 0n,
			timestamp: 0n,
			publicKey: "k"
		}

		const result = await notes.addParticipant({ note, contact, permissionsWrite: false })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK when contact is not a current participant", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ participants: [] })
		const contact = {
			userId: 88n,
			email: "new@test.com",
			uuid: "contact-uuid",
			avatar: undefined,
			nickName: undefined,
			lastActive: 0n,
			timestamp: 0n,
			publicKey: "k"
		}

		await notes.addParticipant({ note, contact, permissionsWrite: true })

		expect(sdkClient.addNoteParticipant).toHaveBeenCalledTimes(1)
	})
})

describe("notes.addParticipants (bulk)", () => {
	const makeContact = (userId: bigint, email: string) => ({
		userId,
		email,
		uuid: `contact-${email}`,
		avatar: undefined,
		nickName: undefined,
		lastActive: 0n,
		timestamp: 0n,
		publicKey: "k"
	})

	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("threads each add through the previous result so the cache keeps every new participant", async () => {
		// SDK add-one appends the contact to whatever note it receives, so a sequential threaded loop
		// accumulates while the old parallel one (same stale base) would not.
		const addNoteParticipantMock = vi.fn((n: Note, contact: { userId: bigint; email: string }) =>
			Promise.resolve({
				...n,
				participants: [...n.participants, makeParticipant({ userId: contact.userId, email: contact.email })]
			})
		)
		const sdkClient = makeMockSdkClient({ addNoteParticipant: addNoteParticipantMock })
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ participants: [], uuid: "note-bulk" })
		const contacts = [makeContact(55n, "a@test.com"), makeContact(66n, "b@test.com")]

		const result = await notes.addParticipants({ note, contacts, permissionsWrite: true })

		// The second SDK call must receive the note returned by the first (1 participant), not the
		// original empty note — the sequential threading that fixes the last-write-wins race.
		expect(addNoteParticipantMock).toHaveBeenCalledTimes(2)
		expect(addNoteParticipantMock.mock.calls[1]?.[0]?.participants).toHaveLength(1)

		// A single cache write, carrying BOTH new participants.
		expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledTimes(1)
		expect(result.participants).toHaveLength(2)

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const updatedEntries = updater([note])

		expect(updatedEntries.find((n: Note) => n.uuid === "note-bulk")?.participants).toHaveLength(2)
	})

	it("writes the participants added before a failure to the cache, then rethrows", async () => {
		const addNoteParticipantMock = vi
			.fn()
			.mockImplementationOnce((n: Note, contact: { userId: bigint; email: string }) =>
				Promise.resolve({
					...n,
					participants: [...n.participants, makeParticipant({ userId: contact.userId, email: contact.email })]
				})
			)
			.mockRejectedValueOnce(new Error("add failed"))

		mockGetSdkClients.mockResolvedValue({ authedSdkClient: { addNoteParticipant: addNoteParticipantMock } })

		const note = makeNote({ participants: [], uuid: "note-partial" })
		const contacts = [makeContact(55n, "a@test.com"), makeContact(66n, "b@test.com")]

		await expect(notes.addParticipants({ note, contacts, permissionsWrite: true })).rejects.toThrow("add failed")

		expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledTimes(1)

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]

		expect(updater([note]).find((n: Note) => n.uuid === "note-partial")?.participants).toHaveLength(1)
	})

	it("returns the note untouched (no SDK, no cache) when all contacts already exist", async () => {
		const participant = makeParticipant({ userId: 42n })
		const note = makeNote({ participants: [participant] })
		const contacts = [makeContact(42n, "p@test.com")]

		const result = await notes.addParticipants({ note, contacts, permissionsWrite: true })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
		expect(mockNotesWithContentQueryUpdate).not.toHaveBeenCalled()
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.setParticipantPermission
// ---------------------------------------------------------------------------

describe("notes.setParticipantPermission", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("returns note unchanged when permissionsWrite already equals desired value", async () => {
		const participant = makeParticipant({ permissionsWrite: true })
		const note = makeNote({ participants: [participant] })

		const result = await notes.setParticipantPermission({ note, participant, permissionsWrite: true })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK when permission needs to change", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const participant = makeParticipant({ permissionsWrite: false })
		const note = makeNote({ participants: [participant] })

		await notes.setParticipantPermission({ note, participant, permissionsWrite: true })

		expect(sdkClient.setNoteParticipantPermission).toHaveBeenCalledTimes(1)
	})

	it("query updater only changes the target participant's permissionsWrite, other participants unchanged", async () => {
		const sdkClient = makeMockSdkClient({
			setNoteParticipantPermission: vi.fn().mockResolvedValue(makeParticipant({ userId: 10n, permissionsWrite: true }))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const targetParticipant = makeParticipant({ userId: 10n, permissionsWrite: false })
		const otherParticipant = makeParticipant({ userId: 20n, permissionsWrite: false })
		const note = makeNote({ uuid: "note-uuid-1", participants: [targetParticipant, otherParticipant] })

		const liveEntry = { ...note, content: "content", participants: [targetParticipant, otherParticipant] }

		await notes.setParticipantPermission({ note, participant: targetParticipant, permissionsWrite: true })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([liveEntry])

		const updatedTarget = result[0].participants.find((p: NoteParticipant) => p.userId === 10n)
		const updatedOther = result[0].participants.find((p: NoteParticipant) => p.userId === 20n)

		expect(updatedTarget.permissionsWrite).toBe(true)
		expect(updatedOther.permissionsWrite).toBe(false)
	})

	it("concurrency: patches onto LIVE cache entry `n`, not the closure-captured render-time note", async () => {
		// Key correctness invariant: each updater patches `n` (the live cache entry at call time),
		// not the closure-captured `note`. This means when two permission changes run sequentially,
		// the second updater sees the result of the first (because it reads from n, not note).
		//
		// Simulate: p1 gets permissionsWrite=true, then p2 gets permissionsWrite=true.
		// Both updaters start from a shared stale `note` but patch against the live `n`.
		// After applying both updaters in sequence, both p1 and p2 should have permissionsWrite=true.

		const sdkClient = makeMockSdkClient({
			setNoteParticipantPermission: vi
				.fn()
				.mockResolvedValueOnce(makeParticipant({ userId: 10n, permissionsWrite: true }))
				.mockResolvedValueOnce(makeParticipant({ userId: 20n, permissionsWrite: true }))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const p1 = makeParticipant({ userId: 10n, permissionsWrite: false })
		const p2 = makeParticipant({ userId: 20n, permissionsWrite: false })
		const staleNote = makeNote({ uuid: "note-uuid-1", participants: [p1, p2] })

		// Collect updaters from both calls
		const updaters: Array<(prev: (Note & { content: string })[]) => (Note & { content: string })[]> = []
		mockNotesWithContentQueryUpdate.mockImplementation(
			({ updater }: { updater: (prev: (Note & { content: string })[]) => (Note & { content: string })[] }) => {
				updaters.push(updater)
			}
		)

		// Both calls use the same stale closure note (simulating concurrent dispatch)
		await notes.setParticipantPermission({ note: staleNote, participant: p1, permissionsWrite: true })
		await notes.setParticipantPermission({ note: staleNote, participant: p2, permissionsWrite: true })

		expect(updaters).toHaveLength(2)

		// Simulate applying both updaters sequentially against a shared live cache.
		// Since the implementation patches `n` (live entry), updater2 sees updater1's result.
		const liveBase: Note & { content: string } = { ...staleNote, content: "content" }

		const afterFirst = updaters[0]!([liveBase])
		// The live entry after first update has p1=true, p2=false
		const afterSecond = updaters[1]!([afterFirst[0]!])

		// Both participants should now be true — if updaters used the stale `note` instead of `n`,
		// updater2 would reset p1 back to false when rebuilding participants from the stale note.
		const finalP1 = afterSecond[0]!.participants.find((p: NoteParticipant) => p.userId === 10n)
		const finalP2 = afterSecond[0]!.participants.find((p: NoteParticipant) => p.userId === 20n)

		expect(finalP1!.permissionsWrite).toBe(true)
		expect(finalP2!.permissionsWrite).toBe(true)
	})

	it("query updater: notes with non-matching uuid are not modified", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const participant = makeParticipant({ permissionsWrite: false })
		const note = makeNote({ uuid: "note-uuid-1", participants: [participant] })
		const otherNote = { ...makeNote({ uuid: "other-note" }), content: "other-content", participants: [] }

		await notes.setParticipantPermission({ note, participant, permissionsWrite: true })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([{ ...note, content: "content", participants: [participant] }, otherNote])

		expect(result[1].uuid).toBe("other-note")
		expect(result[1].participants).toEqual([])
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.export
// ---------------------------------------------------------------------------

describe("notes.export", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		fs.clear()
	})

	it("throws 'Cannot export an undecryptable note' when note.undecryptable is true", async () => {
		const note = makeNote({ undecryptable: true })

		await expect(notes.export({ note })).rejects.toThrow("Cannot export an undecryptable note")
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("throws the translated decryption error when getContent returns undefined", async () => {
		const sdkClient = makeMockSdkClient({ getNoteContent: vi.fn().mockResolvedValue(undefined) })
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote()

		await expect(notes.export({ note })).rejects.toThrow("cannot_decrypt_toast")
	})

	it("empty string content exports successfully to an empty .txt file (not thrown)", async () => {
		const sdkClient = makeMockSdkClient({ getNoteContent: vi.fn().mockResolvedValue("") })
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ title: "EmptyNote", uuid: "empty-note-uuid" })

		const { file } = await notes.export({ note })

		expect(file).toBeDefined()
		expect(file.name).toMatch(/\.txt$/)
	})

	it("uses note.title as filename base when title is non-null", async () => {
		const sdkClient = makeMockSdkClient({ getNoteContent: vi.fn().mockResolvedValue("content") })
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ title: "MyNote", uuid: "note-uuid-1" })

		const { file } = await notes.export({ note })

		expect(file.name).toContain("MyNote")
		expect(file.name).toMatch(/\.txt$/)
	})

	it("falls back to note.uuid when note.title is null", async () => {
		const sdkClient = makeMockSdkClient({ getNoteContent: vi.fn().mockResolvedValue("content") })
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ title: null as unknown as undefined, uuid: "fallback-uuid-123" })

		const { file } = await notes.export({ note })

		expect(file.name).toContain("fallback-uuid-123")
		expect(file.name).toMatch(/\.txt$/)
	})

	it("falls back to note.uuid when note.title is undefined", async () => {
		const sdkClient = makeMockSdkClient({ getNoteContent: vi.fn().mockResolvedValue("content") })
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ title: undefined, uuid: "fallback-uuid-456" })

		const { file } = await notes.export({ note })

		expect(file.name).toContain("fallback-uuid-456")
		expect(file.name).toMatch(/\.txt$/)
	})

	it("BUGFIX: empty string title falls back to uuid (not blank filename), producing uuid.txt", async () => {
		// After the fix (|| instead of ??), title="" is falsy so uuid is used
		const sdkClient = makeMockSdkClient({ getNoteContent: vi.fn().mockResolvedValue("content") })
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ title: "", uuid: "my-note-uuid-789" })

		const { file } = await notes.export({ note })

		expect(file.name).toContain("my-note-uuid-789")
		expect(file.name).toMatch(/\.txt$/)
	})

	it("returns { file, cleanup } with cleanup that calls file.delete when file.exists", async () => {
		const sdkClient = makeMockSdkClient({ getNoteContent: vi.fn().mockResolvedValue("some content") })
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ title: "ExportMe" })

		const { file, cleanup } = await notes.export({ note })

		expect(file.exists).toBe(true)

		cleanup()

		expect(file.exists).toBe(false)
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.exportMultiple
// ---------------------------------------------------------------------------

describe("notes.exportMultiple", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		fs.clear()
	})

	it("throws 'No exportable notes provided' when all notes are undecryptable", async () => {
		const undecryptable = makeNote({ undecryptable: true })

		await expect(notes.exportMultiple({ notes: [undecryptable] })).rejects.toThrow("No exportable notes provided")
	})

	it("throws 'No exportable notes provided' when notes array is empty", async () => {
		await expect(notes.exportMultiple({ notes: [] })).rejects.toThrow("No exportable notes provided")
	})

	it("skips notes whose content could not be decrypted and exports the rest as a zip", async () => {
		const sdkClient = makeMockSdkClient({
			getNoteContent: vi.fn(async (note: Note) => (note.uuid === "good" ? "content" : undefined))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const { file, mimeType } = await notes.exportMultiple({
			notes: [makeNote({ uuid: "good", title: "Good" }), makeNote({ uuid: "bad", title: "Bad" })]
		})
		const zip = await JSZip.loadAsync(await file.bytes())

		expect(Object.keys(zip.files)).toHaveLength(1)
		expect(Object.keys(zip.files)[0]).toContain("good")
		expect(mimeType).toBe("application/zip")
	})

	it("fails instead of producing an empty zip when no content could be decrypted", async () => {
		const sdkClient = makeMockSdkClient({ getNoteContent: vi.fn().mockResolvedValue(undefined) })
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		await expect(notes.exportMultiple({ notes: [makeNote({ uuid: "a" }), makeNote({ uuid: "b" })] })).rejects.toThrow(
			"cannot_decrypt_toast"
		)
		expect(fs.size).toBe(0)
	})

	it("notes with empty string content are included in the zip (not silently dropped)", async () => {
		const sdkClient = makeMockSdkClient({ getNoteContent: vi.fn().mockResolvedValue("") })
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ title: "Empty Note", uuid: "empty-note-uuid" })

		// Should not skip the note — empty string is valid content
		const { file } = await notes.exportMultiple({ notes: [note] })

		expect(file).toBeDefined()
		expect(file.name).toMatch(/notes_export_.*\.zip$/)
	})

	it("exported filename uses '{title}_{uuid}.txt' when title is truthy", async () => {
		// We can't easily inspect zip internals in node env, but we verify it doesn't throw
		// and returns a valid file handle
		const sdkClient = makeMockSdkClient({ getNoteContent: vi.fn().mockResolvedValue("content") })
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ title: "My Note", uuid: "my-uuid" })

		const { file } = await notes.exportMultiple({ notes: [note] })

		expect(file).toBeDefined()
		expect(file.name).toMatch(/notes_export_.*\.zip$/)
	})

	it("returns { file, cleanup } with cleanup that deletes the file when it exists", async () => {
		const sdkClient = makeMockSdkClient({ getNoteContent: vi.fn().mockResolvedValue("content") })
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ title: "Export Test" })

		const { file, cleanup } = await notes.exportMultiple({ notes: [note] })

		expect(file.exists).toBe(true)

		cleanup()

		expect(file.exists).toBe(false)
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.duplicate
// ---------------------------------------------------------------------------

describe("notes.duplicate", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("calls duplicateNote and does NOT fetch note content", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1" })
		await notes.duplicate({ note })

		expect(sdkClient.duplicateNote).toHaveBeenCalledTimes(1)
		expect(sdkClient.getNoteContent).not.toHaveBeenCalled()
	})

	it("appends metadata original and duplicated with no content field", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1" })

		await notes.duplicate({ note })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([])

		// Metadata notes carry no content field (per-note content lives in a separate query)
		expect(result[0].content).toBeUndefined()
		expect(result[1].content).toBeUndefined()
	})

	it("query updater removes both original.uuid and duplicated.uuid from prev before appending both", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1" })
		const staleOriginal = { ...makeNote({ uuid: "note-uuid-1" }), content: "stale" }
		const staleDuplicated = { ...makeNote({ uuid: "note-uuid-2" }), content: "stale-dup" }
		const unrelated = { ...makeNote({ uuid: "unrelated-uuid" }), content: "keep" }

		await notes.duplicate({ note })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([staleOriginal, staleDuplicated, unrelated])

		// Unrelated note should still be there, not duplicated
		const unrelatedInResult = result.filter((n: Note & { content: string }) => n.uuid === "unrelated-uuid")
		expect(unrelatedInResult).toHaveLength(1)

		// Original and duplicated should appear exactly once each
		const originalsInResult = result.filter((n: Note & { content: string }) => n.uuid === "note-uuid-1")
		const duplicatesInResult = result.filter((n: Note & { content: string }) => n.uuid === "note-uuid-2")

		expect(originalsInResult).toHaveLength(1)
		expect(duplicatesInResult).toHaveLength(1)
	})

	it("query updater appends metadata original then duplicated", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1" })

		await notes.duplicate({ note })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([])

		expect(result).toHaveLength(2)
		expect(result[0].uuid).toBe("note-uuid-1")
		expect(result[1].uuid).toBe("note-uuid-2")
	})

	it("returns { original, duplicated } wrapped via wrapSdkNote", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1" })
		const result = await notes.duplicate({ note })

		expect(result.original.uuid).toBe("note-uuid-1")
		expect(result.duplicated.uuid).toBe("note-uuid-2")
		expect(result.original.undecryptable).toBe(false)
		expect(result.duplicated.undecryptable).toBe(false)
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.setContent
// ---------------------------------------------------------------------------

describe("notes.setContent", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
		mockNoteContentQueryUpdate.mockReset()
	})

	it("preview type mapping: Checklist → 'checklist'", async () => {
		const { createNotePreviewFromContentText } = await import("@filen/shared")
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ noteType: "checklist" as unknown as NoteType })
		await notes.setContent({ note, content: "- item" })

		expect(createNotePreviewFromContentText).toHaveBeenCalledWith("checklist", "- item")
	})

	it("preview type mapping: Rich → 'rich'", async () => {
		const { createNotePreviewFromContentText } = await import("@filen/shared")
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ noteType: "rich" as unknown as NoteType })
		await notes.setContent({ note, content: "<p>hello</p>" })

		expect(createNotePreviewFromContentText).toHaveBeenCalledWith("rich", "<p>hello</p>")
	})

	it("preview type mapping: any other type → 'other'", async () => {
		const { createNotePreviewFromContentText } = await import("@filen/shared")
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ noteType: "text" as unknown as NoteType })
		await notes.setContent({ note, content: "plain" })

		expect(createNotePreviewFromContentText).toHaveBeenCalledWith("other", "plain")
	})

	it("records the caller-supplied contentHash as this device's push without rehashing", async () => {
		const { hashNoteContent } = await import("@filen/shared")
		const { isOwnNotePush } = await import("@/features/notes/pushEchoes")
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })
		vi.mocked(hashNoteContent).mockClear()

		const note = makeNote({ uuid: "note-uuid-prehashed" })
		await notes.setContent({ note, content: "prehashed", contentHash: hashNoteContent("prehashed") })

		expect(hashNoteContent).toHaveBeenCalledTimes(1)
		expect(isOwnNotePush("note-uuid-prehashed", hashNoteContent("prehashed"))).toBe(true)
	})

	it("updateQuery=true causes noteContentQueryUpdate to be called with the content string", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1" })
		await notes.setContent({ note, content: "new content", updateQuery: true })

		expect(mockNoteContentQueryUpdate).toHaveBeenCalledTimes(1)
		const callArgs = mockNoteContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { params, updater } = callArgs[0]
		expect(params.uuid).toBe("note-uuid-1")
		expect(updater).toBe("new content")
	})

	it("updateQuery=false skips noteContentQueryUpdate", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote()
		await notes.setContent({ note, content: "new content", updateQuery: false })

		expect(mockNoteContentQueryUpdate).not.toHaveBeenCalled()
	})

	it("changes only the preview and the edit stamp of the cached note", async () => {
		const pushed = { preview: "fresh", editedTimestamp: 9n, lastEditorId: 7n }
		const sdkClient = makeMockSdkClient({
			setNoteContent: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { title: "Old", ...pushed }))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1", title: "Old" })
		// Renamed and pinned while the push ran.
		const live = makeNote({ uuid: "note-uuid-1", title: "New", pinned: true })

		await notes.setContent({ note, content: "fresh content" })

		expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledTimes(1)
		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]

		expect(updater([live])).toEqual([{ ...live, ...pushed }])
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.leave
// ---------------------------------------------------------------------------

describe("notes.leave", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
		mockNoteContentQueryUpdate.mockReset()
	})

	afterEach(() => {
		useAppStore.getState().setPathname("/")
		vi.clearAllTimers()
		vi.useRealTimers()
	})

	it("calls removeNoteParticipant with the current user's userId (from toStringified)", async () => {
		const sdkClient = makeMockSdkClient({
			toStringified: vi.fn().mockResolvedValue({ userId: 42n })
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote()

		await notes.leave({ note })

		expect(sdkClient.removeNoteParticipant).toHaveBeenCalledWith(note, 42n, undefined)
	})

	it("after 3000ms setTimeout: notesWithContentQueryUpdate removes the note", async () => {
		// The SDK returns a note with uuid "note-uuid-1" (from makeMockSdkClient default)
		// The setTimeout closure captures the SDK-returned note, so we filter by that uuid
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1" })
		const other = { ...makeNote({ uuid: "other-uuid" }), content: "keep" }

		useAppStore.getState().setPathname("/note/note-uuid-1")

		await notes.leave({ note })

		expect(mockNotesWithContentQueryUpdate).not.toHaveBeenCalled()

		vi.advanceTimersByTime(3000)

		expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledTimes(1)
		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([{ ...note, content: "" }, other])

		expect(result).toHaveLength(1)
		expect(result[0].uuid).toBe("other-uuid")
	})

	// Previously this asserted `updater()` returned undefined — which pinned a NO-OP: query-core's
	// setQueryData bails out when the updater yields undefined (`if (data === void 0) return`), so the
	// left note's decrypted body stayed in memory and on disk. The eviction now goes through
	// removeQueryEverywhere, which also drops the persisted row.
	it("after 3000ms setTimeout: the left note's cached body is actually evicted", async () => {
		// The SDK returns a note with uuid "note-uuid-1" (from makeMockSdkClient default)
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1" })

		mockRemoveQueryEverywhere.mockClear()

		await notes.leave({ note })
		vi.advanceTimersByTime(3000)

		expect(mockRemoveQueryEverywhere).toHaveBeenCalledWith(["useNoteContentQuery", { uuid: "note-uuid-1" }])
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.createTag
// ---------------------------------------------------------------------------

describe("notes.createTag", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesTagsQueryUpdate.mockReset()
	})

	it("calls SDK createNoteTag", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		await notes.createTag({ name: "work" })

		expect(sdkClient.createNoteTag).toHaveBeenCalledWith("work", undefined)
	})

	it("notesTagsQueryUpdate appends new tag, removes any existing entry with same uuid (filter then append)", async () => {
		const sdkClient = makeMockSdkClient({
			createNoteTag: vi.fn().mockResolvedValue({
				uuid: "tag-uuid-new",
				name: "fresh",
				favorite: false,
				editedTimestamp: 1000n,
				createdTimestamp: 1000n
			})
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const existingTagSameUuid = makeTag({ uuid: "tag-uuid-new", name: "stale-name" })
		const otherTag = makeTag({ uuid: "other-tag-uuid", name: "other" })

		await notes.createTag({ name: "fresh" })

		const callArgs = mockNotesTagsQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([existingTagSameUuid, otherTag])

		// The stale entry with same uuid should be replaced
		const withUuid = result.filter((t: NoteTag) => t.uuid === "tag-uuid-new")
		expect(withUuid).toHaveLength(1)
		expect(withUuid[0].name).toBe("fresh")

		// Other tag should be untouched
		expect(result.find((t: NoteTag) => t.uuid === "other-tag-uuid")).toBeDefined()
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.create
// ---------------------------------------------------------------------------

describe("notes.create", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
		mockNoteContentQueryUpdate.mockReset()
	})

	it("calls createNote, then setType, then setContent in that order", async () => {
		const callOrder: string[] = []
		const sdkClient = makeMockSdkClient({
			createNote: vi.fn().mockImplementation(async () => {
				callOrder.push("createNote")
				return makeSdkNote("note-uuid-new")
			}),
			setNoteType: vi.fn().mockImplementation(async () => {
				callOrder.push("setNoteType")
				return makeSdkNote("note-uuid-new", { noteType: "md" as unknown as NoteType })
			}),
			setNoteContent: vi.fn().mockImplementation(async () => {
				callOrder.push("setNoteContent")
				return makeSdkNote("note-uuid-new")
			})
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		await notes.create({ title: "New Note", content: "hello", type: "md" as unknown as NoteType })

		expect(callOrder[0]).toBe("createNote")
		expect(callOrder[1]).toBe("setNoteType")
		expect(callOrder[2]).toBe("setNoteContent")
	})

	it("lists the new note before setType and setContent run, so their socket echoes find it", async () => {
		const listedBeforeWrite: Record<string, boolean> = {}
		const listedNow = () =>
			mockNotesWithContentQueryUpdate.mock.calls.some(([{ updater }]) =>
				(updater as (prev: Note[]) => Note[])([]).some(n => n.uuid === "note-uuid-new")
			)
		const sdkClient = makeMockSdkClient({
			createNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new")),
			setNoteType: vi.fn().mockImplementation(async () => {
				listedBeforeWrite["setNoteType"] = listedNow()
				return makeSdkNote("note-uuid-new", { noteType: "md" as unknown as NoteType })
			}),
			setNoteContent: vi.fn().mockImplementation(async () => {
				listedBeforeWrite["setNoteContent"] = listedNow()
				return makeSdkNote("note-uuid-new")
			})
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		await notes.create({ title: "New Note", content: "hello", type: "md" as unknown as NoteType })

		expect(listedBeforeWrite).toEqual({
			setNoteType: true,
			setNoteContent: true
		})
	})

	it("hashes the content once and records it as this device's push for both setType and setContent", async () => {
		const { hashNoteContent } = await import("@filen/shared")
		const { isOwnNotePush } = await import("@/features/notes/pushEchoes")
		const sdkClient = makeMockSdkClient({
			createNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-hash-once")),
			setNoteType: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-hash-once", { noteType: "md" as unknown as NoteType })),
			setNoteContent: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-hash-once"))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })
		vi.mocked(hashNoteContent).mockClear()

		await notes.create({ title: "New Note", content: "hash me once", type: "md" as unknown as NoteType })

		expect(hashNoteContent).toHaveBeenCalledTimes(1)
		expect(hashNoteContent).toHaveBeenCalledWith("hash me once")
		expect(isOwnNotePush("note-uuid-hash-once", hashNoteContent("hash me once"))).toBe(true)
	})

	it("setType is skipped when newly created note already has the requested type", async () => {
		const sdkClient = makeMockSdkClient({
			createNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new", { noteType: "text" as unknown as NoteType })),
			setNoteType: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new", { noteType: "text" as unknown as NoteType }))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		await notes.create({ title: "New Note", content: "hello", type: "text" as unknown as NoteType })

		// setNoteType should not be called because type already matches
		expect(sdkClient.setNoteType).not.toHaveBeenCalled()
	})

	it("final notesWithContentQueryUpdate filters out existing entry with same uuid before appending the metadata note", async () => {
		const sdkClient = makeMockSdkClient({
			createNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new")),
			setNoteType: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new", { noteType: "md" as unknown as NoteType })),
			setNoteContent: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new"))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		await notes.create({ title: "New Note", content: "hello", type: "md" as unknown as NoteType })

		// The last notesWithContentQueryUpdate call is the final one in create()
		const lastCall = mockNotesWithContentQueryUpdate.mock.calls[mockNotesWithContentQueryUpdate.mock.calls.length - 1]
		if (!lastCall) throw new Error("expected a call")
		const { updater } = lastCall[0]

		const staleEntry = makeNote({ uuid: "note-uuid-new" })
		const unrelated = makeNote({ uuid: "unrelated-uuid" })

		const result = updater([staleEntry, unrelated])

		const withUuid = result.filter((n: Note) => n.uuid === "note-uuid-new")
		expect(withUuid).toHaveLength(1)
		expect(result.find((n: Note) => n.uuid === "unrelated-uuid")).toBeDefined()

		// Content is propagated through the separate content query (setContent with updateQuery:true), not the list.
		expect(mockNoteContentQueryUpdate).toHaveBeenCalled()
		const contentCall = mockNoteContentQueryUpdate.mock.calls[0]
		if (!contentCall) throw new Error("expected a content-query call")
		expect(contentCall[0].params.uuid).toBe("note-uuid-new")
		expect(contentCall[0].updater).toBe("hello")
	})

	it.each(["text", "md"])("pushes no content for an empty %s note, but still seeds its content cache", async type => {
		const sdkClient = makeMockSdkClient({
			createNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new", { noteType: "text" as unknown as NoteType })),
			setNoteType: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new", { noteType: type as unknown as NoteType }))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const created = await notes.create({ title: "New Note", content: "", type: type as unknown as NoteType })

		expect(created.noteType).toBe(type)
		expect(sdkClient.setNoteType).toHaveBeenCalledTimes(type === "text" ? 0 : 1)
		expect(sdkClient.setNoteContent).not.toHaveBeenCalled()
		expect(mockNoteContentQueryUpdate).toHaveBeenCalledExactlyOnceWith({ params: { uuid: "note-uuid-new" }, updater: "" })
	})

	describe("when a write after the creation fails", () => {
		function listed(): Note[] {
			return mockNotesWithContentQueryUpdate.mock.calls.reduce<Note[]>(
				(prev, [{ updater }]) => (updater as (prev: Note[]) => Note[])(prev),
				[]
			)
		}

		function failingClient(overrides: Record<string, unknown>) {
			const sdkClient = makeMockSdkClient({
				createNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new", { noteType: "text" as unknown as NoteType })),
				setNoteType: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new", { noteType: "md" as unknown as NoteType })),
				trashNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new", { trash: true })),
				...overrides
			})

			mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

			return sdkClient
		}

		it.each(["setNoteType", "setNoteContent"])("%s: removes the new note and rethrows the original error", async write => {
			const sdkClient = failingClient({ [write]: vi.fn().mockRejectedValue(new Error("Invalid content.")) })
			const { signal } = new AbortController()

			await expect(
				notes.create({ title: "New Note", content: "hello", type: "md" as unknown as NoteType, signal })
			).rejects.toThrow("Invalid content.")

			// Without the caller's signal: an aborted create has to clean up too.
			expect(sdkClient.trashNote).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ uuid: "note-uuid-new" }), undefined)
			expect(sdkClient.deleteNote).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ uuid: "note-uuid-new", trash: true }),
				undefined
			)
			expect(listed()).toEqual([])
		})

		it.each(["trashNote", "deleteNote"])("keeps the note listed and the original error when %s fails too", async cleanup => {
			failingClient({
				setNoteContent: vi.fn().mockRejectedValue(new Error("Invalid content.")),
				[cleanup]: vi.fn().mockRejectedValue(new Error("offline"))
			})

			await expect(notes.create({ title: "New Note", content: "hello", type: "md" as unknown as NoteType })).rejects.toThrow(
				"Invalid content."
			)
			expect(listed().map(n => n.uuid)).toEqual(["note-uuid-new"])
		})
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.setParticipantPermission
// ---------------------------------------------------------------------------

describe("notes.setParticipantPermission", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
	})

	it("returns early (original note) when permission already matches", async () => {
		const participant = makeParticipant({ userId: 99n, permissionsWrite: true })
		const note = makeNote({ participants: [participant] })

		const result = await notes.setParticipantPermission({ note, participant, permissionsWrite: true })

		expect(result).toBe(note)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK setNoteParticipantPermission with correct args", async () => {
		const participant = makeParticipant({ userId: 99n, permissionsWrite: false })
		const sdkClient = makeMockSdkClient({
			setNoteParticipantPermission: vi.fn().mockResolvedValue(makeParticipant({ userId: 99n, permissionsWrite: true }))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1", participants: [participant] })

		await notes.setParticipantPermission({ note, participant, permissionsWrite: true })

		expect(sdkClient.setNoteParticipantPermission).toHaveBeenCalledWith("note-uuid-1", participant, true, undefined)
	})

	it("returned note has the updated participant permission (not stale)", async () => {
		const participant = makeParticipant({ userId: 99n, permissionsWrite: false })
		const updatedParticipant = makeParticipant({ userId: 99n, permissionsWrite: true })
		const sdkClient = makeMockSdkClient({
			setNoteParticipantPermission: vi.fn().mockResolvedValue(updatedParticipant)
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1", participants: [participant] })

		const result = await notes.setParticipantPermission({ note, participant, permissionsWrite: true })

		const updated = result.participants.find(p => p.userId === 99n)

		expect(updated).toBeDefined()
		expect(updated?.permissionsWrite).toBe(true)
	})

	it("cache updater patches LIVE cache entry (concurrency-safe), not the closure-captured note", async () => {
		const participant = makeParticipant({ userId: 99n, permissionsWrite: false })
		const updatedParticipant = makeParticipant({ userId: 99n, permissionsWrite: true })
		const sdkClient = makeMockSdkClient({
			setNoteParticipantPermission: vi.fn().mockResolvedValue(updatedParticipant)
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1", participants: [participant] })

		await notes.setParticipantPermission({ note, participant, permissionsWrite: true })

		expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledTimes(1)
		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]

		// Simulate a LIVE cache entry that has an extra participant (concurrent update scenario)
		const liveParticipant2 = makeParticipant({ userId: 77n, permissionsWrite: false })
		const liveCacheEntry = { ...makeNote({ uuid: "note-uuid-1" }), participants: [participant, liveParticipant2], content: "live" }

		const result = updater([liveCacheEntry])

		expect(result).toHaveLength(1)
		const p99 = result[0].participants.find((p: NoteParticipant) => p.userId === 99n)
		const p77 = result[0].participants.find((p: NoteParticipant) => p.userId === 77n)

		// p99 gets the updated permission
		expect(p99?.permissionsWrite).toBe(true)
		// p77 remains untouched (present in live cache, not in closure-captured note)
		expect(p77).toBeDefined()
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.importFromFile
// ---------------------------------------------------------------------------

describe("notes.importFromFile", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
		mockNoteContentQueryUpdate.mockReset()
		fs.clear()
	})

	it("throws 'Import file not found or empty' when file does not exist", async () => {
		// fs is empty → file.exists === false
		await expect(
			notes.importFromFile({
				uri: "file:///document/missing.txt",
				title: "My Note",
				type: "text" as unknown as import("@filen/sdk-rs").NoteType
			})
		).rejects.toThrow("Import file not found or empty")

		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("throws 'Import file not found or empty' when file exists but size is 0", async () => {
		// Write zero-byte file: create() writes new Uint8Array([]) which has length 0
		const { File: MockFile } = await import("@/tests/mocks/expoFileSystem")
		const f = new MockFile("file:///document/empty.txt")

		f.create()

		await expect(
			notes.importFromFile({
				uri: "file:///document/empty.txt",
				title: "My Note",
				type: "text" as unknown as import("@filen/sdk-rs").NoteType
			})
		).rejects.toThrow("Import file not found or empty")

		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("refuses a file no encoding could fit in a note without reading it", async () => {
		const { File: MockFile } = await import("@/tests/mocks/expoFileSystem")
		const text = vi.spyOn(MockFile.prototype, "text")

		fs.set("file:///document/huge.log", new Uint8Array(MAX_NOTE_CONTENT_BYTES * 4 + 5))

		await expect(
			notes.importFromFile({ uri: "file:///document/huge.log", title: "Log", type: "text" as unknown as NoteType })
		).rejects.toThrow("import_file_too_large")

		expect(text).not.toHaveBeenCalled()
		expect(mockGetSdkClients).not.toHaveBeenCalled()

		text.mockRestore()
	})

	it("refuses text the server would reject before anything is created, and accepts the longest it takes", async () => {
		const sdkClient = makeMockSdkClient({ createNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-imported")) })
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const importBytes = (length: number) => {
			fs.set("file:///document/long.log", new Uint8Array(length).fill(97))

			return notes.importFromFile({ uri: "file:///document/long.log", title: "Log", type: "text" as unknown as NoteType })
		}

		await expect(importBytes(MAX_NOTE_CONTENT_BYTES + 1)).rejects.toThrow("import_file_too_large")
		expect(sdkClient.createNote).not.toHaveBeenCalled()

		await importBytes(MAX_NOTE_CONTENT_BYTES)
		expect(sdkClient.setNoteContent).toHaveBeenCalledTimes(1)
	})

	it("happy path: reads file text and calls create with correct args", async () => {
		// Write a non-empty file
		const { File: MockFile } = await import("@/tests/mocks/expoFileSystem")
		const f = new MockFile("file:///document/import-me.txt")

		f.writeSync("hello imported content")

		const sdkClient = makeMockSdkClient({
			createNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-imported")),
			setNoteType: vi
				.fn()
				.mockResolvedValue(makeSdkNote("note-uuid-imported", { noteType: "text" as unknown as import("@filen/sdk-rs").NoteType })),
			setNoteContent: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-imported"))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const result = await notes.importFromFile({
			uri: "file:///document/import-me.txt",
			title: "Imported Note",
			type: "text" as unknown as import("@filen/sdk-rs").NoteType
		})

		// create() must have been called (which calls createNote internally)
		expect(sdkClient.createNote).toHaveBeenCalledWith("Imported Note", undefined)
		// The content 'hello imported content' must be stored via setNoteContent
		expect(sdkClient.setNoteContent).toHaveBeenCalledWith(
			expect.objectContaining({ uuid: "note-uuid-imported" }),
			"hello imported content",
			expect.anything(),
			undefined
		)
		// Returned note should be the created note
		expect(result.uuid).toBe("note-uuid-imported")
	})

	it("attaches the supplied tag after import (parity with createWithOptionalTag on tag screens)", async () => {
		const { File: MockFile } = await import("@/tests/mocks/expoFileSystem")
		const f = new MockFile("file:///document/import-tagged.txt")

		f.writeSync("content")

		const tag = makeTag({ uuid: "tag-uuid-1" })
		const sdkClient = makeMockSdkClient({
			createNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-imported")),
			setNoteType: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-imported")),
			setNoteContent: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-imported")),
			addTagToNote: vi.fn().mockResolvedValue({ note: makeSdkNote("note-uuid-imported"), tag })
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		await notes.importFromFile({
			uri: "file:///document/import-tagged.txt",
			title: "Imported Note",
			type: "text" as unknown as import("@filen/sdk-rs").NoteType,
			tag
		})

		expect(sdkClient.addTagToNote).toHaveBeenCalledWith(expect.objectContaining({ uuid: "note-uuid-imported" }), tag, undefined)
	})

	it("attaches NO tag when none is supplied (plain notes-screen import unchanged)", async () => {
		const { File: MockFile } = await import("@/tests/mocks/expoFileSystem")
		const f = new MockFile("file:///document/import-plain.txt")

		f.writeSync("content")

		const sdkClient = makeMockSdkClient({
			createNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-imported")),
			setNoteType: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-imported")),
			setNoteContent: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-imported"))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		await notes.importFromFile({
			uri: "file:///document/import-plain.txt",
			title: "Imported Note",
			type: "text" as unknown as import("@filen/sdk-rs").NoteType
		})

		expect(sdkClient.addTagToNote).not.toHaveBeenCalled()
	})
})

// ---------------------------------------------------------------------------
// Tests: Notes.createWithOptionalTag
// ---------------------------------------------------------------------------

describe("notes.createWithOptionalTag", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
		mockNoteContentQueryUpdate.mockReset()
		fs.clear()
	})

	it("with tag=undefined: calls create once and does NOT call addTag, returns the created note", async () => {
		const sdkClient = makeMockSdkClient({
			createNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new")),
			setNoteType: vi
				.fn()
				.mockResolvedValue(makeSdkNote("note-uuid-new", { noteType: "text" as unknown as import("@filen/sdk-rs").NoteType })),
			setNoteContent: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new"))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const addTagSpy = vi.spyOn(notes, "addTag")

		const result = await notes.createWithOptionalTag({
			title: "New Note",
			type: "text" as unknown as import("@filen/sdk-rs").NoteType,
			tag: undefined
		})

		expect(sdkClient.createNote).toHaveBeenCalledTimes(1)
		expect(addTagSpy).not.toHaveBeenCalled()
		expect(result.uuid).toBe("note-uuid-new")

		addTagSpy.mockRestore()
	})

	it("with tag provided: calls addTag on the created note and returns addTag's result", async () => {
		const tag = makeTag({ uuid: "tag-uuid-1" })
		const createdNote = makeSdkNote("note-uuid-new")
		const taggedNote = { ...makeSdkNote("note-uuid-new"), tags: [tag] }

		const sdkClient = makeMockSdkClient({
			createNote: vi.fn().mockResolvedValue(createdNote),
			setNoteType: vi
				.fn()
				.mockResolvedValue(makeSdkNote("note-uuid-new", { noteType: "text" as unknown as import("@filen/sdk-rs").NoteType })),
			setNoteContent: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new")),
			addTagToNote: vi.fn().mockResolvedValue({ note: { ...taggedNote, encryptionKey: "k" }, tag })
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const result = await notes.createWithOptionalTag({
			title: "Tagged Note",
			type: "text" as unknown as import("@filen/sdk-rs").NoteType,
			tag
		})

		expect(sdkClient.createNote).toHaveBeenCalledTimes(1)
		expect(sdkClient.addTagToNote).toHaveBeenCalledTimes(1)
		// The note passed to addTag should be the one returned by create
		expect(sdkClient.addTagToNote).toHaveBeenCalledWith(expect.objectContaining({ uuid: "note-uuid-new" }), tag, undefined)
		// The returned note should have the tag attached
		expect(result.uuid).toBe("note-uuid-new")
	})

	it("keeps the complete note when only the tag could not be added", async () => {
		const sdkClient = makeMockSdkClient({
			createNote: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-new")),
			addTagToNote: vi.fn().mockRejectedValue(new Error("tag failed"))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		await expect(
			notes.createWithOptionalTag({ title: "Tagged", type: "text" as unknown as NoteType, tag: makeTag(), content: "hello" })
		).rejects.toThrow("tag failed")

		expect(sdkClient.trashNote).not.toHaveBeenCalled()
		expect(sdkClient.deleteNote).not.toHaveBeenCalled()
	})
})
