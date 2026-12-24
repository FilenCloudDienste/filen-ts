import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

// ---------------------------------------------------------------------------
// Hoisted mocks (must be defined before any imports)
// ---------------------------------------------------------------------------

const {
	mockGetSdkClients,
	mockRemoveQueryEverywhere,
	mockNotesWithContentQueryUpdate,
	mockNoteContentQueryUpdate,
	mockDiscardInflight,
	mockCurrentUserId,
	mockNotesQueryGet,
	cachedQueries,
	mockQueryGet
} = vi.hoisted(() => {
	const cachedQueries = new Map<string, unknown>()

	return {
		mockGetSdkClients: vi.fn(),
		mockNotesWithContentQueryUpdate: vi.fn(),
		mockNoteContentQueryUpdate: vi.fn(),
		mockRemoveQueryEverywhere: vi.fn(),
		mockDiscardInflight: vi.fn().mockResolvedValue(true),
		mockCurrentUserId: vi.fn((): bigint | null => null),
		mockNotesQueryGet: vi.fn((): unknown[] | undefined => undefined),
		cachedQueries,
		mockQueryGet: vi.fn((key: unknown[]) => cachedQueries.get(JSON.stringify(key)))
	}
})

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: mockGetSdkClients,
		currentUserId: mockCurrentUserId
	}
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

vi.mock("@/features/notes/queries/useNotesQuery", async () => ({
	notesQueryUpdate: mockNotesWithContentQueryUpdate,
	notesQueryGet: mockNotesQueryGet,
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
	removeQueryEverywhere: mockRemoveQueryEverywhere,
	queryUpdater: {
		get: mockQueryGet,
		set: (key: unknown[], updater: (prev: unknown) => unknown) => {
			cachedQueries.set(JSON.stringify(key), updater(mockQueryGet(key)))
		}
	}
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
import { type Note, type NoteHistory } from "@/types"
import { type NoteType } from "@filen/sdk-rs"
import useNotesStore from "@/features/notes/store/useNotes.store"
import { makeNote, makeSdkNote } from "@/tests/fixtures/notes"
import useAppStore from "@/stores/useApp.store"
import useSocketStore from "@/stores/useSocket.store"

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

const HISTORY_KEY = JSON.stringify(["useNoteHistoryQuery", { uuid: "note-uuid-1" }])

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
		mockCurrentUserId.mockReset().mockReturnValue(null)
		mockNotesQueryGet.mockReset()
		cachedQueries.clear()
	})

	afterEach(() => {
		useSocketStore.getState().setState("disconnected")
		vi.useRealTimers()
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

	it("changes only the version's own fields of the cached note", async () => {
		vi.useFakeTimers({ now: 9000 })

		const restored = { preview: "old text", lastEditorId: 7n, noteType: "md" as unknown as NoteType }
		const sdkClient = makeMockSdkClient({
			restoreNoteFromHistory: vi
				.fn()
				.mockResolvedValue(makeSdkNote("note-uuid-1", { title: "Old", editedTimestamp: 3000n, ...restored }))
		})
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: sdkClient })

		const live = makeNote({ uuid: "note-uuid-1", title: "New", pinned: true })

		await restoreFromHistory({ note: makeNote({ uuid: "note-uuid-1", title: "Old" }), history: makeHistory() })

		const callArgs = mockNotesWithContentQueryUpdate.mock.calls[0]
		if (!callArgs) throw new Error("expected a call")

		expect(callArgs[0].updater([live])).toEqual([{ ...live, ...restored, editedTimestamp: 9000n }])
	})

	it("dates the listed and the returned note to the restore, not to the restored version", async () => {
		vi.useFakeTimers({ now: 9000 })

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: makeMockSdkClient({
				restoreNoteFromHistory: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1", { editedTimestamp: 3000n }))
			})
		})

		const note = makeNote({ uuid: "note-uuid-1" })
		const result = await restoreFromHistory({ note, history: makeHistory({ editedTimestamp: 3000n }) })
		const [listed] = mockNotesWithContentQueryUpdate.mock.calls[0]?.[0].updater([note]) ?? []

		expect(result.editedTimestamp).toBe(9000n)
		expect(listed.editedTimestamp).toBe(9000n)
	})

	// The list the patches of a restore leave behind, `during` being what the socket did to it before the response.
	async function listedAfterRestore({ listed, during }: { listed: Note; during?: (listed: Note) => Note }) {
		let list = [listed]

		mockNotesQueryGet.mockImplementation(() => list)
		mockNotesWithContentQueryUpdate.mockImplementation(({ updater }: { updater: (prev: Note[]) => Note[] }) => {
			list = updater(list)
		})
		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: makeMockSdkClient({
				restoreNoteFromHistory: vi.fn(async () => {
					list = during ? list.map(during) : list

					return makeSdkNote("note-uuid-1", {
						preview: "old text",
						noteType: "md" as unknown as NoteType,
						lastEditorId: 7n,
						editedTimestamp: 3000n
					})
				})
			})
		})

		const restored = await restoreFromHistory({ note: listed, history: makeHistory({ editedTimestamp: 3000n }) })

		return { restored, row: list[0] }
	}

	it("keeps the server's date when the restore's event beat its response, on a clock ahead of the server's", async () => {
		vi.useFakeTimers({ now: 900_000 })
		useSocketStore.getState().setState("connected")

		const echoed = { preview: "old text", editedTimestamp: 6000n }
		const { restored, row } = await listedAfterRestore({
			listed: makeNote({ uuid: "note-uuid-1", preview: "new text", editedTimestamp: 5000n }),
			during: live => ({ ...live, ...echoed })
		})

		expect(row).toMatchObject(echoed)
		expect(restored.editedTimestamp).toBe(6000n)
	})

	it("does not bring the restored version's preview back over an edit made elsewhere right after it", async () => {
		useSocketStore.getState().setState("connected")

		const edited = { preview: "typed elsewhere", editedTimestamp: 7000n }
		const { row } = await listedAfterRestore({
			listed: makeNote({ uuid: "note-uuid-1", preview: "new text", editedTimestamp: 5000n }),
			during: live => ({ ...live, ...edited })
		})

		expect(row).toMatchObject(edited)
	})

	it("stays behind the server's clock while the socket is up, so the restore's event and later edits still apply", async () => {
		vi.useFakeTimers({ now: 900_000 })
		useSocketStore.getState().setState("connected")

		const { row } = await listedAfterRestore({
			listed: makeNote({ uuid: "note-uuid-1", preview: "new text", editedTimestamp: 5000n })
		})

		expect(row).toMatchObject({ preview: "old text", editedTimestamp: 5001n })
	})

	it.each([
		{ clock: "ahead of", now: 900_000, stamp: 900_000n },
		{ clock: "behind", now: 4000, stamp: 6001n }
	])(
		"brings the version's type and preview over an earlier push's late response while the socket is down, on a clock $clock the server's",
		async ({ now, stamp }) => {
			vi.useFakeTimers({ now })

			const { restored, row } = await listedAfterRestore({
				listed: makeNote({ uuid: "note-uuid-1", preview: "new text", editedTimestamp: 5000n }),
				during: live => ({ ...live, preview: "pushed text", editedTimestamp: 6000n })
			})

			expect(row).toMatchObject({ preview: "old text", noteType: "md", lastEditorId: 7n, editedTimestamp: stamp })
			expect(restored.editedTimestamp).toBe(stamp)
		}
	)

	it("leaves a list read under way alone when it holds a newer state than the restore, with the socket down", async () => {
		await listedAfterRestore({
			listed: makeNote({ uuid: "note-uuid-1", preview: "new text", editedTimestamp: 5000n }),
			during: live => ({ ...live, preview: "pushed text", editedTimestamp: 6000n })
		})

		const later = makeNote({ uuid: "note-uuid-1", preview: "typed elsewhere", editedTimestamp: 8000n })

		expect(mockNotesWithContentQueryUpdate.mock.calls[0]?.[0].updater([later])).toEqual([later])
	})

	it("makes the restored version the newest row of a cached history", async () => {
		vi.useFakeTimers({ now: 9000 })

		mockGetSdkClients.mockResolvedValue({ authedSdkClient: makeMockSdkClient() })
		mockCurrentUserId.mockReturnValue(7n)

		const newest = makeHistory({ id: 43n, editedTimestamp: 5000n, editorId: 1n, content: "new" })
		const old = makeHistory({ id: 42n, editedTimestamp: 3000n, editorId: 1n, content: "old" })

		cachedQueries.set(HISTORY_KEY, [newest, old])

		await restoreFromHistory({ note: makeNote({ uuid: "note-uuid-1" }), history: old })

		expect(cachedQueries.get(HISTORY_KEY)).toEqual([newest, { ...old, editedTimestamp: 9000n, editorId: 7n }])
	})

	it("puts the restored version on top even when this device's clock is behind the newest version", async () => {
		vi.useFakeTimers({ now: 4000 })

		mockGetSdkClients.mockResolvedValue({ authedSdkClient: makeMockSdkClient() })

		const newest = makeHistory({ id: 43n, editedTimestamp: 5000n, editorId: 1n })
		const old = makeHistory({ id: 42n, editedTimestamp: 3000n, editorId: 1n })

		cachedQueries.set(HISTORY_KEY, [newest, old])

		await restoreFromHistory({ note: makeNote({ uuid: "note-uuid-1" }), history: old })

		// The user is unknown here, so the version keeps its editor.
		expect(cachedQueries.get(HISTORY_KEY)).toEqual([newest, { ...old, editedTimestamp: 5001n }])
	})

	it("writes no history when none is cached", async () => {
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: makeMockSdkClient() })

		await restoreFromHistory({ note: makeNote({ uuid: "note-uuid-1" }), history: makeHistory() })

		expect(cachedQueries.size).toBe(0)
	})

	it("leaves the cached history alone when the restore fails", async () => {
		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: makeMockSdkClient({
				restoreNoteFromHistory: vi.fn().mockRejectedValue(new Error("network"))
			})
		})

		const versions = [makeHistory({ id: 43n, editedTimestamp: 5000n }), makeHistory()]

		cachedQueries.set(HISTORY_KEY, versions)

		await expect(restoreFromHistory({ note: makeNote(), history: makeHistory() })).rejects.toThrow("network")

		expect(cachedQueries.get(HISTORY_KEY)).toBe(versions)
	})

	it("still restores the note when the cached history cannot be patched", async () => {
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: makeMockSdkClient() })
		mockQueryGet.mockImplementationOnce(() => {
			throw new Error("cache")
		})

		await expect(
			restoreFromHistory({ note: makeNote({ uuid: "note-uuid-1" }), history: makeHistory({ content: "restored" }) })
		).resolves.toMatchObject({ uuid: "note-uuid-1" })

		expect(mockNoteContentQueryUpdate).toHaveBeenCalledTimes(1)
		expect(mockDiscardInflight).toHaveBeenCalledTimes(1)
	})

	it("drops the unsynced edits before the restored content reseeds the editor, which prefers them as its seed", async () => {
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: makeMockSdkClient() })

		await restoreFromHistory({ note: makeNote({ uuid: "note-uuid-1" }), history: makeHistory({ content: "restored" }) })

		expect(mockDiscardInflight).toHaveBeenCalledBefore(mockNoteContentQueryUpdate)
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

describe("cached bodies of a removed note", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		mockGetSdkClients.mockReset()
		mockNotesWithContentQueryUpdate.mockReset()
		mockRemoveQueryEverywhere.mockReset()
		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				deleteNote: vi.fn().mockResolvedValue(undefined),
				removeNoteParticipant: vi.fn().mockResolvedValue(makeSdkNote("note-uuid-1")),
				toStringified: vi.fn().mockResolvedValue({ userId: 1n })
			}
		})
	})

	afterEach(() => {
		useAppStore.getState().setPathname("/")
		vi.clearAllTimers()
		vi.useRealTimers()
	})

	it.each([
		["deleting", () => deleteNote({ note: makeNote({ uuid: "note-uuid-1", trash: true }) })],
		["leaving", () => leave({ note: makeNote({ uuid: "note-uuid-1" }) })]
	])("%s drops the content and every history version, after the note left the list", async (_, remove) => {
		await remove()

		expect(mockRemoveQueryEverywhere.mock.calls).toEqual([
			[["useNoteContentQuery", { uuid: "note-uuid-1" }]],
			[["useNoteHistoryQuery", { uuid: "note-uuid-1" }]]
		])
		expect(mockNotesWithContentQueryUpdate).toHaveBeenCalledBefore(mockRemoveQueryEverywhere)
	})

	it("keeps both while the note is still open in its editor", async () => {
		useAppStore.getState().setPathname("/note/note-uuid-1")

		await deleteNote({ note: makeNote({ uuid: "note-uuid-1", trash: true }) })

		expect(mockRemoveQueryEverywhere).not.toHaveBeenCalled()

		vi.advanceTimersByTime(3000)

		expect(mockRemoveQueryEverywhere).toHaveBeenCalledTimes(2)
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
