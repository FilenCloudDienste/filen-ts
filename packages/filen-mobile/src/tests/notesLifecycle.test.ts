import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

// ---------------------------------------------------------------------------
// Hoisted mocks (must be defined before any imports)
// ---------------------------------------------------------------------------

const {
	mockGetSdkClients,
	mockRemoveQueryEverywhere,
	mockNotesWithContentQueryUpdate,
	mockNoteContentQueryUpdate,
	mockDiscardInflight
} = vi.hoisted(() => ({
	mockGetSdkClients: vi.fn(),
	mockNotesWithContentQueryUpdate: vi.fn(),
	mockNoteContentQueryUpdate: vi.fn(),
	mockRemoveQueryEverywhere: vi.fn(),
	mockDiscardInflight: vi.fn().mockResolvedValue(true)
}))

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: mockGetSdkClients
	}
}))

vi.mock("@/features/notes/queries/useNotesQuery", async () => ({
	notesQueryUpdate: mockNotesWithContentQueryUpdate,
	...(await import("@/tests/mocks/notesQueryWriters")).notesQueryWriters(mockNotesWithContentQueryUpdate)
}))

vi.mock("@/features/notes/queries/useNoteContent.query", () => ({
	noteContentQueryUpdate: mockNoteContentQueryUpdate,
	noteContentQueryKey: ({ uuid }: { uuid: string }) => ["useNoteContentQuery", { uuid }]
}))

// removeQueryEverywhere lives in queries/client, which reaches SQLite — stubbed so the graph stays
// free of native modules. Deleting a note now genuinely drops its cached body (the old
// `updater: () => undefined` form was a no-op: query-core bails when an updater yields undefined).
vi.mock("@/queries/client", () => ({
	removeQueryEverywhere: mockRemoveQueryEverywhere
}))

vi.mock("@/features/notes/components/sync", () => ({
	sync: {
		discardInflight: mockDiscardInflight
	}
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

vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

vi.mock("@/lib/cache", () => ({
	default: {
		dirUuidToDir: { get: vi.fn(), set: vi.fn() },
		fileUuidToFile: { get: vi.fn(), set: vi.fn() }
	}
}))

vi.mock("react-native-mmkv", async () => await import("@/tests/mocks/reactNativeMMKV"))

vi.mock("expo-secure-store", async () => await import("@/tests/mocks/expoSecureStore"))

vi.mock("@op-engineering/op-sqlite", async () => await import("@/tests/mocks/opSqlite"))

vi.mock("expo-localization", () => ({
	getLocales: vi.fn(() => [{ languageTag: "en-US", regionCode: "US" }]),
	locale: "en-US",
	locales: [{ languageTag: "en-US" }],
	timezone: "UTC"
}))

vi.mock("@filen/shared", async () => ({
	...(await import("@/tests/mocks/filenShared")),
	createNotePreviewFromContentText: vi.fn().mockReturnValue("preview-text")
}))

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { restoreFromHistory, deleteNote } from "@/features/notes/notesLifecycle"
import { leave } from "@/features/notes/notesParticipants"
import { type NoteHistory } from "@/types"
import useNotesStore from "@/features/notes/store/useNotes.store"
import { makeNote, makeSdkNote } from "@/tests/fixtures/notes"
import useAppStore from "@/stores/useApp.store"

// ---------------------------------------------------------------------------
// Factory helpers
// ---------------------------------------------------------------------------

function makeHistory(overrides: Partial<NoteHistory> = {}): NoteHistory {
	return {
		id: 42n,
		noteUuid: "note-uuid-1",
		preview: "preview-text",
		editedTimestamp: 3000n,
		...overrides
	} as unknown as NoteHistory
}

function makeMockSdkClient(overrides: Record<string, unknown> = {}) {
	return {
		restoreNoteFromHistory: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { title: "Restored Title" })),
		...overrides
	}
}

// ---------------------------------------------------------------------------
// Tests: restoreFromHistory
// ---------------------------------------------------------------------------

describe("restoreFromHistory", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
		mockNoteContentQueryUpdate.mockReset()
		mockDiscardInflight.mockClear()
	})

	it("calls authedSdkClient.restoreNoteFromHistory with the note and history args", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote()
		const history = makeHistory()

		await restoreFromHistory({ note, history })

		expect(sdkClient.restoreNoteFromHistory).toHaveBeenCalledWith(note, history, undefined)
	})

	it("calls authedSdkClient.restoreNoteFromHistory with signal when provided", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote()
		const history = makeHistory()
		const controller = new AbortController()

		await restoreFromHistory({ note, history, signal: controller.signal })

		expect(sdkClient.restoreNoteFromHistory).toHaveBeenCalledWith(note, history, { signal: controller.signal })
	})

	it("calls notesWithContentQueryUpdate exactly once", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote()
		const history = makeHistory()

		await restoreFromHistory({ note, history })

		expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledTimes(1)
	})

	it("updater replaces the matching cache entry with the metadata note returned by the SDK", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1" })
		const history = makeHistory()
		const cacheEntry = { ...note, content: "cached-content" }

		await restoreFromHistory({ note, history })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([cacheEntry])

		expect(result).toHaveLength(1)
		// The list query is metadata-only now: the mapper output is the restored
		// metadata note, which carries no content (content lives in a separate query).
		expect(result[0].uuid).toBe("note-uuid-1")
		expect(result[0].title).toBe("Restored Title")
	})

	it("updater spreads the updated note (returned by SDK) onto the matching cache entry", async () => {
		const sdkClient = makeMockSdkClient({
			restoreNoteFromHistory: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { title: "Restored From History" }))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1", title: "Old Title" })
		const history = makeHistory()
		const cacheEntry = { ...note, content: "live-content" }

		await restoreFromHistory({ note, history })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([cacheEntry])

		expect(result[0].title).toBe("Restored From History")
	})

	it("updater leaves entries with non-matching uuids unchanged", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1" })
		const history = makeHistory()
		const otherEntry = { ...makeNote({ uuid: "other-uuid" }), content: "other-content" }

		await restoreFromHistory({ note, history })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")
		const { updater } = callArgs[0]
		const result = updater([otherEntry])

		expect(result).toHaveLength(1)
		expect(result[0].uuid).toBe("other-uuid")
		expect(result[0].content).toBe("other-content")
	})

	it("writes the restored history content to the per-note content query when the history entry carries content", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1" })
		const history = makeHistory({ content: "restored-from-history" })

		await restoreFromHistory({ note, history })

		// Restored content now flows into the separate per-note content query,
		// not the metadata-only list updater.
		const callArgs = mockNoteContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")

		expect(callArgs[0].params).toEqual({ uuid: "note-uuid-1" })
		expect(callArgs[0].updater).toBe("restored-from-history")
	})

	it("writes the restored content into the per-note content query so the open editor reseeds", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1" })
		const history = makeHistory({ content: "restored-from-history" })

		await restoreFromHistory({ note, history })

		expect(mockNoteContentQueryUpdate).toHaveBeenCalledTimes(1)

		const callArgs = mockNoteContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")

		expect(callArgs[0].params).toEqual({ uuid: "note-uuid-1" })
		expect(callArgs[0].updater).toBe("restored-from-history")
	})

	it("does not touch the per-note content query when the history entry has no content", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1" })
		const history = makeHistory()

		await restoreFromHistory({ note, history })

		expect(mockNoteContentQueryUpdate).not.toHaveBeenCalled()
	})

	it("returns the updated note from the SDK (wrapped with undecryptable flag)", async () => {
		const sdkClient = makeMockSdkClient({
			restoreNoteFromHistory: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { encryptionKey: "new-key", title: "Restored" }))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote()
		const history = makeHistory()

		const result = await restoreFromHistory({ note, history })

		expect(result.uuid).toBe("note-uuid-1")
		expect(result.title).toBe("Restored")
		expect(result.undecryptable).toBe(false)
	})

	it("sets undecryptable:true when SDK returns a note without encryptionKey", async () => {
		const sdkClient = makeMockSdkClient({
			restoreNoteFromHistory: vi.fn().mockResolvedValue({ ...makeSdkNote("note-uuid-1"), encryptionKey: undefined })
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote()
		const history = makeHistory()

		const result = await restoreFromHistory({ note, history })

		expect(result.undecryptable).toBe(true)
	})

	it("discards the restored note's unsynced edits once the restore lands, so a stale pre-restore edit cannot overwrite it", async () => {
		const sdkClient = makeMockSdkClient()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1" })
		const history = makeHistory()

		await restoreFromHistory({ note, history })

		expect(mockDiscardInflight).toHaveBeenCalledTimes(1)
		expect(mockDiscardInflight).toHaveBeenCalledWith("note-uuid-1")
		expect(mockDiscardInflight.mock.invocationCallOrder[0]).toBeGreaterThan(
			sdkClient.restoreNoteFromHistory.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
		)
	})
})

// ---------------------------------------------------------------------------
// Tests: deleteNote selection purge (selection ghost)
// ---------------------------------------------------------------------------

describe("deleteNote selection purge", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
		useNotesStore.getState().setSelectedNotes([])
	})

	afterEach(() => {
		useAppStore.getState().setPathname("/")
		vi.clearAllTimers()
		vi.useRealTimers()
	})

	it("removes the deleted note from selectedNotes immediately, leaving others intact", async () => {
		const sdkClient = { deleteNote: vi.fn().mockResolvedValue(undefined) }
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const deleted = makeNote({ uuid: "note-uuid-1", trash: true })
		const other = makeNote({ uuid: "other-uuid", trash: true })

		useNotesStore.getState().setSelectedNotes([deleted, other])

		await deleteNote({ note: deleted })

		const selected = useNotesStore.getState().selectedNotes

		expect(selected).toHaveLength(1)
		expect(selected[0]?.uuid).toBe("other-uuid")
	})

	it("does not touch selectedNotes when the note is not trashed (early return)", async () => {
		const sdkClient = { deleteNote: vi.fn().mockResolvedValue(undefined) }
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const note = makeNote({ uuid: "note-uuid-1", trash: false })

		useNotesStore.getState().setSelectedNotes([note])

		await deleteNote({ note })

		expect(sdkClient.deleteNote).not.toHaveBeenCalled()
		expect(useNotesStore.getState().selectedNotes).toHaveLength(1)
	})

	it("purges the selection before the 3s query-cache timeout fires", async () => {
		const sdkClient = { deleteNote: vi.fn().mockResolvedValue(undefined) }
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const deleted = makeNote({ uuid: "note-uuid-1", trash: true })

		useNotesStore.getState().setSelectedNotes([deleted])
		useAppStore.getState().setPathname("/note/note-uuid-1")

		await deleteNote({ note: deleted })

		// Selection is cleared synchronously after the await, before any timer runs.
		expect(useNotesStore.getState().selectedNotes).toHaveLength(0)
		// The query-cache filter is still deferred to the timeout.
		expect(mockNotesWithContentQueryUpdate).not.toHaveBeenCalled()

		vi.advanceTimersByTime(3000)

		expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledTimes(1)
	})
})

describe("deleteNote unsynced edits", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockDiscardInflight.mockClear()
	})

	it("discards the deleted note's unsynced edits once the delete lands, so no pass pushes them to a note that is gone", async () => {
		const sdkClient = { deleteNote: vi.fn().mockResolvedValue(undefined) }
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		await deleteNote({ note: makeNote({ uuid: "note-uuid-1", trash: true }) })

		expect(mockDiscardInflight).toHaveBeenCalledExactlyOnceWith("note-uuid-1")
	})

	it("keeps the unsynced edits when the delete fails", async () => {
		const sdkClient = { deleteNote: vi.fn().mockRejectedValue(new Error("network")) }
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		await expect(deleteNote({ note: makeNote({ uuid: "note-uuid-1", trash: true }) })).rejects.toThrow("network")

		expect(mockDiscardInflight).not.toHaveBeenCalled()
	})
})

// ---------------------------------------------------------------------------
// Tests: leave() selection purge (selection ghost)
// ---------------------------------------------------------------------------

describe("leave selection purge", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
		useNotesStore.getState().setSelectedNotes([])
	})

	afterEach(() => {
		useAppStore.getState().setPathname("/")
		vi.clearAllTimers()
		vi.useRealTimers()
	})

	it("removes the left note from selectedNotes immediately, leaving others intact", async () => {
		const sdkClient = {
			removeNoteParticipant: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1")),
			toStringified: vi.fn().mockResolvedValue({ userId: 1n })
		}
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const left = makeNote({ uuid: "note-uuid-1" })
		const other = makeNote({ uuid: "other-uuid" })

		useNotesStore.getState().setSelectedNotes([left, other])

		await leave({ note: left })

		const selected = useNotesStore.getState().selectedNotes

		expect(selected).toHaveLength(1)
		expect(selected[0]?.uuid).toBe("other-uuid")
	})

	it("purges the selection before the 3s query-cache timeout fires", async () => {
		const sdkClient = {
			removeNoteParticipant: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1")),
			toStringified: vi.fn().mockResolvedValue({ userId: 1n })
		}
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const left = makeNote({ uuid: "note-uuid-1" })

		useNotesStore.getState().setSelectedNotes([left])
		useAppStore.getState().setPathname("/note/note-uuid-1")

		await leave({ note: left })

		expect(useNotesStore.getState().selectedNotes).toHaveLength(0)
		expect(mockNotesWithContentQueryUpdate).not.toHaveBeenCalled()

		vi.advanceTimersByTime(3000)

		expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledTimes(1)
	})
})

describe("leave unsynced edits", () => {
	beforeEach(() => {
		mockGetSdkClients.mockReset()
		mockDiscardInflight.mockClear()
	})

	it("discards the left note's unsynced edits once the leave lands, so no pass pushes them to a note the account lost", async () => {
		const sdkClient = {
			removeNoteParticipant: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1")),
			toStringified: vi.fn().mockResolvedValue({ userId: 1n })
		}
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		await leave({ note: makeNote({ uuid: "note-uuid-1" }) })

		expect(mockDiscardInflight).toHaveBeenCalledExactlyOnceWith("note-uuid-1")
	})

	it("keeps the unsynced edits when the leave fails", async () => {
		const sdkClient = {
			removeNoteParticipant: vi.fn().mockRejectedValue(new Error("network")),
			toStringified: vi.fn().mockResolvedValue({ userId: 1n })
		}
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		await expect(leave({ note: makeNote({ uuid: "note-uuid-1" }) })).rejects.toThrow("network")

		expect(mockDiscardInflight).not.toHaveBeenCalled()
	})
})
