// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import logger from "@/lib/logger"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const {
	kvStore,
	notesState,
	mockNotesSetContent,
	mockNotesGetContent,
	mockFetchNotesWithContent,
	mockNotesQueryFetch,
	mockCreateExecutableTimeout,
	mockNotesWithContentQueryGet,
	mockNoteContentQueryUpdate,
	mockNoteContentQueryDataUpdatedAt
} = vi.hoisted(() => ({
	mockNoteContentQueryUpdate: vi.fn(),
	mockNoteContentQueryDataUpdatedAt: vi.fn().mockReturnValue(undefined),
	kvStore: new Map<string, unknown>(),
	notesState: {
		inflightContent: {} as Record<
			string,
			{ timestamp: number; content: string; note: { uuid: string }; baseContentHash?: string }[]
		>
	},
	mockNotesSetContent: vi.fn().mockResolvedValue({
		editedTimestamp: BigInt(0)
	}),
	mockNotesGetContent: vi.fn().mockResolvedValue(""),
	mockFetchNotesWithContent: vi.fn().mockResolvedValue([]),
	mockNotesQueryFetch: vi.fn().mockResolvedValue([]),
	mockCreateExecutableTimeout: vi.fn(),
	mockNotesWithContentQueryGet: vi.fn().mockReturnValue(null)
}))

vi.mock("react-native", async () => {
	const listeners = new Map<string, Set<(state: string) => void>>()

	return {
		AppState: {
			addEventListener: vi.fn((type: string, handler: (state: string) => void) => {
				if (!listeners.has(type)) {
					listeners.set(type, new Set())
				}

				listeners.get(type)!.add(handler)

				return {
					remove: () => {
						listeners.get(type)?.delete(handler)
					}
				}
			}),
			_emit: (type: string, nextState: string) => {
				for (const handler of listeners.get(type) ?? []) {
					handler(nextState)
				}
			},
			_reset: () => {
				listeners.clear()
			}
		},
		Platform: {
			OS: "ios",
			select<T>(specifics: { ios?: T; android?: T; default?: T }): T | undefined {
				return specifics["ios"] ?? specifics["default"]
			}
		}
	}
})

vi.mock("@filen/shared", async () => ({
	...(await import("@/tests/mocks/filenShared")),
	createExecutableTimeout: (...args: unknown[]) => mockCreateExecutableTimeout(...args)
}))

vi.mock("@/lib/sqlite", async () => (await import("@/tests/mocks/sqliteKv")).createSqliteKvMock(kvStore))

vi.mock("@/features/notes/store/useNotesInflight.store", async () => {
	const { hasInflightEntries } = await vi.importActual<typeof import("@/features/notes/store/useNotesInflight.store")>(
		"@/features/notes/store/useNotesInflight.store"
	)
	const mockSetInflightContent = vi.fn((fn: unknown) => {
		if (typeof fn === "function") {
			notesState.inflightContent = fn(notesState.inflightContent)
		} else {
			notesState.inflightContent = fn as typeof notesState.inflightContent
		}
	})

	return {
		INFLIGHT_CONTENT_SQLITE_KV_KEY: "inflightNoteContent",
		hasInflightEntries,
		default: {
			getState: () => ({
				inflightContent: notesState.inflightContent,
				setInflightContent: mockSetInflightContent
			})
		}
	}
})

vi.mock("@/features/notes/notes", () => ({
	default: {
		setContent: mockNotesSetContent,
		getContent: mockNotesGetContent
	}
}))

vi.mock("@/features/notes/queries/useNotesQuery", () => ({
	fetchData: mockFetchNotesWithContent,
	notesQueryFetch: mockNotesQueryFetch,
	notesQueryGet: mockNotesWithContentQueryGet
}))

vi.mock("@/features/notes/queries/useNoteContent.query", () => ({
	noteContentQueryUpdate: mockNoteContentQueryUpdate,
	noteContentQueryDataUpdatedAt: mockNoteContentQueryDataUpdatedAt
}))

vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))

// DO NOT mock @/lib/sdkErrors — the real classifier (unwrapSdkError / isNetworkClassError /
// isRetryableAuthError) runs against this faithful @filen/sdk-rs mock so the rejection-bound narrowing is
// exercised end-to-end through the actual sdkErrors.ts code, not a stubbed verdict.
vi.mock("@filen/sdk-rs", async () => {
	const m = await import("@/tests/mocks/sdkErrors")

	return {
		ErrorKind: m.ErrorKind,
		FilenSdkError: m.FilenSdkError
	}
})

// sdkErrors.ts imports @/lib/i18n at module load (used only by the human-readable formatter, not
// the classifiers under test) — provide a trivial stand-in so the module evaluates.
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

import { ErrorKind, sdkErrorState, asSdkError } from "@/tests/mocks/sdkErrors"
import { Sync, SyncHost, sync as singletonSync } from "@/features/notes/components/sync"
import { hashNoteContent, MAX_NON_RETRYABLE_REJECTIONS } from "@filen/shared"
import { hasPendingNotePush, isOwnNotePush, rememberNotePush } from "@/features/notes/pushEchoes"
import sqlite from "@/lib/sqlite"
import alerts from "@/lib/alerts"
import events from "@/lib/events"
import useAppStore from "@/stores/useApp.store"
import { AppState } from "react-native"
import { render } from "@testing-library/react"
import React from "react"
import type { InflightContent } from "@/features/notes/store/useNotesInflight.store"

const KV_KEY = "inflightNoteContent"

function mockNote(uuid: string) {
	return { uuid } as InflightContent[string][number]["note"]
}

// Resolves once the restore is over, its reconcile included.
async function createSync(): Promise<Sync> {
	const sync = new Sync()
	const restore = vi.spyOn(sync as unknown as { restoreFromDisk: () => Promise<void> }, "restoreFromDisk")

	sync.start()

	await restore.mock.results[0]?.value

	return sync
}

describe("Sync (Notes)", () => {
	beforeEach(() => {
		kvStore.clear()
		notesState.inflightContent = {}
		mockNotesSetContent.mockClear()
		mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(0) })
		mockNotesGetContent.mockReset()
		mockNotesGetContent.mockResolvedValue("")
		mockFetchNotesWithContent.mockClear()
		mockFetchNotesWithContent.mockResolvedValue([])
		mockNotesQueryFetch.mockReset()
		mockNotesQueryFetch.mockResolvedValue([])
		mockCreateExecutableTimeout.mockClear()
		mockNotesWithContentQueryGet.mockReturnValue(null)
		mockNoteContentQueryUpdate.mockClear()
		mockNoteContentQueryDataUpdatedAt.mockClear()
		mockNoteContentQueryDataUpdatedAt.mockReturnValue(undefined)
		sdkErrorState.innerOf.clear()
		vi.mocked(alerts.error).mockClear()
		vi.mocked(alerts.normal).mockClear()
		vi.mocked(sqlite.kvAsync.get).mockClear()
		vi.mocked(sqlite.kvAsync.set).mockClear()
		vi.mocked(sqlite.kvAsync.remove).mockClear()
		;(AppState as unknown as { _reset: () => void })._reset()
		;(AppState as unknown as { currentState: string }).currentState = "active"
		useAppStore.setState({ biometricUnlocked: true })
	})

	describe("restoreFromDisk", () => {
		// Headless reconnect safety: setup() attaches the reconnect listener in background runs,
		// but SyncHost (the only caller of start()) never mounts headless, so start() never runs
		// and initPromise never resolves. A reconnect-kicked sync() must NO-OP on the started guard
		// instead of awaiting Promise.all([mutex, initPromise]) forever (which held the mutex and
		// wedged every future pass for the process).
		it("sync() before start() resolves instead of hanging on initPromise (headless reconnect)", async () => {
			const { onlineManager } = await import("@tanstack/react-query")
			const spy = vi.spyOn(onlineManager, "isOnline").mockReturnValue(true)

			try {
				const headlessSync = new Sync()

				const outcome = await Promise.race([
					(headlessSync as unknown as { sync: () => Promise<void> }).sync().then(() => "resolved"),
					new Promise<string>(resolve => setTimeout(() => resolve("hung"), 200))
				])

				expect(outcome).toBe("resolved")
				expect(mockNotesSetContent).not.toHaveBeenCalled()
			} finally {
				spy.mockRestore()
			}
		})

		it("loads inflight content from disk and sets store", async () => {
			const note = mockNote("note-1")

			kvStore.set(KV_KEY, {
				"note-1": [{ timestamp: 5000, content: "hello", note }]
			})

			// Cloud still has the OLD content, so the inflight edit must survive
			// reconciliation (content differs). The list is metadata-only now — cloud
			// content is fetched per-note via getContent.
			mockFetchNotesWithContent.mockResolvedValue([{ uuid: "note-1", editedTimestamp: BigInt(1000) }])
			mockNotesGetContent.mockResolvedValue("old-cloud")

			await createSync()

			expect(notesState.inflightContent["note-1"]).toHaveLength(1)
			expect(notesState.inflightContent["note-1"]![0]!.content).toBe("hello")
		})

		it("prunes entries for notes that no longer exist in cloud", async () => {
			kvStore.set(KV_KEY, {
				"deleted-note": [{ timestamp: 5000, content: "gone", note: mockNote("deleted-note") }]
			})

			mockFetchNotesWithContent.mockResolvedValue([])

			await createSync()

			expect(notesState.inflightContent["deleted-note"]).toBeUndefined()
		})

		it("prunes a disk entry whose content already equals the cloud content", async () => {
			// On the restore path: a disk-seeded inflight entry is
			// dropped ONLY when its content matches the freshly-fetched cloud
			// content (already synced) — never via a cross-clock timestamp compare.
			kvStore.set(KV_KEY, {
				"note-1": [{ timestamp: 5000, content: "already-synced", note: mockNote("note-1") }]
			})

			mockFetchNotesWithContent.mockResolvedValue([{ uuid: "note-1", editedTimestamp: BigInt(9999) }])
			mockNotesGetContent.mockResolvedValue("already-synced")

			await createSync()

			expect(notesState.inflightContent["note-1"]).toBeUndefined()
		})

		it("keeps a disk entry whose content differs from the cloud even when the cloud edited-timestamp is newer", async () => {
			// The previous timestamp-based prune dropped this entry (cloud
			// editedTimestamp > local timestamp). Content differs, so it must
			// survive — it is a genuine unsynced edit.
			kvStore.set(KV_KEY, {
				"note-1": [{ timestamp: 1000, content: "unsynced-local", note: mockNote("note-1") }]
			})

			mockFetchNotesWithContent.mockResolvedValue([{ uuid: "note-1", editedTimestamp: BigInt(999999) }])
			mockNotesGetContent.mockResolvedValue("different-cloud")

			await createSync()

			expect(notesState.inflightContent["note-1"]).toHaveLength(1)
			expect(notesState.inflightContent["note-1"]![0]!.content).toBe("unsynced-local")
		})

		it("hydrates the store from disk WITHOUT a network call when offline", async () => {
			const { onlineManager } = await import("@tanstack/react-query")
			const spy = vi.spyOn(onlineManager, "isOnline").mockReturnValue(false)

			// beforeEach resets the resolved value but not the call count / a leaked
			// implementation; this assertion is about THIS restore's network calls.
			mockFetchNotesWithContent.mockReset()
			mockFetchNotesWithContent.mockResolvedValue([])

			try {
				kvStore.set(KV_KEY, {
					"note-1": [{ timestamp: 5000, content: "offline-pending", note: mockNote("note-1") }]
				})

				await createSync()

				// Store hydrated purely from disk, no cloud fetch attempted.
				expect(mockFetchNotesWithContent).not.toHaveBeenCalled()
				expect(notesState.inflightContent["note-1"]).toHaveLength(1)
				expect(notesState.inflightContent["note-1"]![0]!.content).toBe("offline-pending")
			} finally {
				spy.mockRestore()
			}
		})

		it("functional merge keeps an edit typed during the fetch window", async () => {
			// Simulate an edit landing in the store WHILE the cloud fetch is in
			// flight: the blind-replace structure would obliterate it; the
			// functional merge must keep the fresher store edit.
			kvStore.set(KV_KEY, {
				"note-1": [{ timestamp: 1000, content: "from-disk", note: mockNote("note-1") }]
			})

			mockFetchNotesWithContent.mockImplementation(async () => {
				// An edit is typed (newer local timestamp) during the fetch window.
				notesState.inflightContent = {
					"note-1": [{ timestamp: 5000, content: "typed-during-fetch", note: mockNote("note-1") }]
				}

				return [{ uuid: "note-1", editedTimestamp: BigInt(2000) }]
			})
			mockNotesGetContent.mockResolvedValue("from-disk")

			await createSync()

			// The fresher store edit survives both the merge and the
			// content-equality reconcile (its content differs from cloud).
			expect(notesState.inflightContent["note-1"]).toHaveLength(1)
			expect(notesState.inflightContent["note-1"]![0]!.content).toBe("typed-during-fetch")
		})

		it("an offline reconcile failure does not undo the disk hydration", async () => {
			kvStore.set(KV_KEY, {
				"note-1": [{ timestamp: 5000, content: "pending", note: mockNote("note-1") }]
			})

			// Online, but the cloud fetch throws — hydration must already be done
			// and must NOT be rolled back. setContent also fails (the kicked sync
			// can't reach the server either), so the hydrated entry stays put.
			mockFetchNotesWithContent.mockRejectedValue(new Error("network down"))
			mockNotesSetContent.mockRejectedValue(new Error("network down"))

			await createSync()

			// sync() is kicked after restore — let it settle (it fails, keeping the entry).
			await new Promise(resolve => setTimeout(resolve, 0))

			expect(notesState.inflightContent["note-1"]).toHaveLength(1)
			expect(notesState.inflightContent["note-1"]![0]!.content).toBe("pending")
		})

		it("handles empty disk gracefully", async () => {
			await createSync()

			expect(notesState.inflightContent).toEqual({})
		})

		it("triggers sync when restored data exists", async () => {
			kvStore.set(KV_KEY, {
				"note-1": [{ timestamp: 5000, content: "pending", note: mockNote("note-1") }]
			})

			mockFetchNotesWithContent.mockResolvedValue([{ uuid: "note-1", editedTimestamp: BigInt(1000) }])
			mockNotesGetContent.mockResolvedValue("old-cloud")
			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(6000) })

			await createSync()

			// sync() is fire-and-forget after restore — wait for it to settle
			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).toHaveBeenCalled()
		})

		it("removes note entirely when all entries match cloud content after reconcile", async () => {
			kvStore.set(KV_KEY, {
				"note-1": [
					{ timestamp: 500, content: "synced", note: mockNote("note-1") },
					{ timestamp: 800, content: "synced", note: mockNote("note-1") }
				]
			})

			mockFetchNotesWithContent.mockResolvedValue([{ uuid: "note-1", editedTimestamp: BigInt(1000) }])
			mockNotesGetContent.mockResolvedValue("synced")

			await createSync()

			expect(notesState.inflightContent["note-1"]).toBeUndefined()
			expect(Object.keys(notesState.inflightContent)).toHaveLength(0)
		})

		it("handles mixed data: some notes valid, some pruned", async () => {
			kvStore.set(KV_KEY, {
				"note-valid": [{ timestamp: 5000, content: "keep", note: mockNote("note-valid") }],
				"note-deleted": [{ timestamp: 5000, content: "remove", note: mockNote("note-deleted") }],
				"note-synced": [{ timestamp: 500, content: "synced", note: mockNote("note-synced") }]
			})

			mockFetchNotesWithContent.mockResolvedValue([
				{ uuid: "note-valid", editedTimestamp: BigInt(1000) },
				{ uuid: "note-synced", editedTimestamp: BigInt(1000) }
			])
			mockNotesGetContent.mockImplementation(async (params: { note: { uuid: string } }) =>
				params.note.uuid === "note-valid" ? "old-cloud" : "synced"
			)

			await createSync()

			expect(notesState.inflightContent["note-valid"]).toHaveLength(1)
			expect(notesState.inflightContent["note-deleted"]).toBeUndefined()
			expect(notesState.inflightContent["note-synced"]).toBeUndefined()
		})

		it("resolves init even on failure", async () => {
			vi.mocked(sqlite.kvAsync.get).mockRejectedValueOnce(new Error("disk error"))

			const sync = await createSync()

			// flushToDisk awaits initPromise — if init didn't resolve, this would hang
			await sync.flushToDisk({})
		})

		describe("while the reconcile waits on the network", () => {
			const drafts = {
				"note-a": [{ timestamp: 5000, content: "drafted offline", note: mockNote("note-a") }]
			}
			const typed = {
				"note-b": [{ timestamp: 6000, content: "typed now", note: mockNote("note-b") }]
			}

			async function startReconciling() {
				const { Semaphore } = await vi.importActual<typeof import("@filen/shared")>("@filen/shared")
				const list = Promise.withResolvers<{ uuid: string }[]>()

				kvStore.set(KV_KEY, drafts)
				mockFetchNotesWithContent.mockReturnValue(list.promise)
				mockNotesGetContent.mockResolvedValue("cloud")

				const sync = new Sync()

				// The mutex is what keeps passes back, and this file's mock of it is a no-op.
				Object.assign(sync, { mutex: new Semaphore(1) })

				return { sync, list }
			}

			it("an edit reaches the disk beside the restored drafts, and nothing is pushed until the reconcile ends", async () => {
				const { sync, list } = await startReconciling()

				sync.start()
				await vi.waitFor(() => expect(mockFetchNotesWithContent).toHaveBeenCalled())

				notesState.inflightContent = { ...notesState.inflightContent, ...typed }

				expect(await sync.flushToDisk(notesState.inflightContent as unknown as InflightContent)).toBe(true)
				expect(kvStore.get(KV_KEY)).toEqual({ ...drafts, ...typed })

				sync.executeNow()
				await new Promise(resolve => setTimeout(resolve, 0))

				expect(mockNotesSetContent).not.toHaveBeenCalled()

				list.resolve([{ uuid: "note-a" }, { uuid: "note-b" }])
				await vi.waitFor(() => expect(mockNotesSetContent).toHaveBeenCalledTimes(2))
			})

			it("a flush asked for before the drafts were read never writes a queue without them", async () => {
				const { sync, list } = await startReconciling()

				sync.start()
				notesState.inflightContent = typed

				expect(await sync.flushToDisk(typed)).toBe(true)

				for (const [, written] of vi.mocked(sqlite.kvAsync.set).mock.calls) {
					expect(written).toEqual({ ...drafts, ...typed })
				}

				expect(kvStore.get(KV_KEY)).toEqual({ ...drafts, ...typed })

				list.resolve([])
			})
		})
	})

	describe("flushToDisk", () => {
		it("writes inflight content to sqlite and reports success", async () => {
			const sync = await createSync()
			const data = {
				"note-1": [{ timestamp: 1000, content: "hello", note: mockNote("note-1") }]
			}

			const flushed = await sync.flushToDisk(data)

			expect(flushed).toBe(true)
			expect(kvStore.get(KV_KEY)).toEqual(data)
		})

		it("waits for init before flushing", async () => {
			// flushToDisk awaits initPromise — start() must be called first
			const sync = new Sync()

			sync.start()

			const data = {
				"note-1": [{ timestamp: 1000, content: "hello", note: mockNote("note-1") }]
			}

			await sync.flushToDisk(data)

			expect(kvStore.get(KV_KEY)).toEqual(data)
		})

		it("removes sqlite key when content is empty", async () => {
			kvStore.set(KV_KEY, { "note-1": [] })

			const sync = await createSync()

			await sync.flushToDisk({})

			expect(kvStore.has(KV_KEY)).toBe(false)
		})

		it("catches write errors and reports them as `false` — does not throw", async () => {
			const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			try {
				const sync = await createSync()

				vi.mocked(sqlite.kvAsync.set).mockRejectedValueOnce(new Error("write failed"))

				vi.mocked(logger.error).mockClear()

				const flushed = await sync.flushToDisk({
					"note-1": [{ timestamp: 1000, content: "hello", note: mockNote("note-1") }]
				})

				// flushToDisk must not propagate the error — it reports failure as `false`
				// so component call sites can alert (sync-internal callers ignore it).
				expect(flushed).toBe(false)
				expect(logger.error).toHaveBeenCalled()
			} finally {
				consoleSpy.mockRestore()
			}
		})

		it("discardInflight drops only that note's edits and persists the rest, reporting the flush", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "stale", note: mockNote("note-1") }],
				"note-2": [{ timestamp: 2000, content: "keep", note: mockNote("note-2") }]
			}

			const flushed = await sync.discardInflight("note-1")

			expect(flushed).toBe(true)
			expect(notesState.inflightContent["note-1"]).toBeUndefined()
			expect(notesState.inflightContent["note-2"]).toHaveLength(1)
			expect(kvStore.get(KV_KEY)).toEqual({
				"note-2": [{ timestamp: 2000, content: "keep", note: mockNote("note-2") }]
			})
		})

		it("writes only the remaining entries after a partial sync failure", async () => {
			const sync = await createSync()

			// Prime inflight with two notes; note-1 will fail, note-2 will succeed.
			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "will-fail", note: mockNote("note-1") }],
				"note-2": [{ timestamp: 1000, content: "will-succeed", note: mockNote("note-2") }]
			}

			mockNotesSetContent.mockRejectedValueOnce(new Error("upload failed")).mockResolvedValueOnce({ editedTimestamp: BigInt(2000) })

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			vi.mocked(sqlite.kvAsync.set).mockClear()
			vi.mocked(sqlite.kvAsync.remove).mockClear()

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			// note-1 failed and must still be on disk; note-2 was cleaned and not written back.
			const written = kvStore.get(KV_KEY) as InflightContent | undefined

			expect(written).toBeDefined()
			expect(written!["note-1"]).toHaveLength(1)
			expect(written!["note-2"]).toBeUndefined()
		})
	})

	describe("sync", () => {
		it("uploads most recent content per note", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [
					{ timestamp: 1000, content: "old", note: mockNote("note-1") },
					{ timestamp: 2000, content: "latest", note: mockNote("note-1") }
				]
			}

			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(3000) })

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			// Wait for async sync to complete
			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).toHaveBeenCalledWith({
				note: mockNote("note-1"),
				content: "latest",
				signal: expect.any(AbortSignal),
				contentHash: hashNoteContent("latest")
			})
		})

		it("writes the pushed content into the note content query cache with dataUpdatedAt PRESERVED (editor reseed after drain paints the typed text, no remount)", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "typed text", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(2000) })
			mockNoteContentQueryDataUpdatedAt.mockReturnValue(424242)

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNoteContentQueryUpdate).toHaveBeenCalledTimes(1)
			expect(mockNoteContentQueryUpdate).toHaveBeenCalledWith({
				params: {
					uuid: "note-1"
				},
				updater: "typed text",
				dataUpdatedAt: 424242
			})
		})

		it("preserves a dataUpdatedAt of 0 (never-fetched offline-opened editor) — a falsy-number regression here would remount the editor on first push", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "typed text", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(2000) })
			mockNoteContentQueryDataUpdatedAt.mockReturnValue(0)

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNoteContentQueryUpdate).toHaveBeenCalledWith({
				params: {
					uuid: "note-1"
				},
				updater: "typed text",
				dataUpdatedAt: 0
			})
		})

		it("does NOT touch the note content query cache when the push fails", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "typed text", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockRejectedValue(new Error("network down"))

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNoteContentQueryUpdate).not.toHaveBeenCalled()
		})

		it("removes synced entries from store", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "hello", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(2000) })

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(notesState.inflightContent["note-1"]).toBeUndefined()
		})

		it("an edit typed DURING the in-flight setContent survives the prune (even when editedTimestamp >= it)", async () => {
			// Regression: the prune must remove only the entry actually
			// pushed (by its LOCAL timestamp = syncedUpTo), never everything at or
			// below the SERVER editedTimestamp. We push V1 (timestamp 1000) and,
			// while setContent is in flight, inject V2 (timestamp 1500). The server
			// responds with editedTimestamp 2000 (>= V2). Under the old
			// server-clock prune V2 (1500 <= 2000) was discarded; with the
			// local-clock prune (> 1000) V2 must survive.
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "V1", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockImplementation(async () => {
				// V2 is typed during the round trip (newer local timestamp, but still
				// below the server editedTimestamp).
				notesState.inflightContent = {
					"note-1": [
						{ timestamp: 1500, content: "V2", note: mockNote("note-1") },
						{ timestamp: 1000, content: "V1", note: mockNote("note-1") }
					]
				}

				return { editedTimestamp: BigInt(2000) }
			})

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			// V1 (== syncedUpTo) was pruned; V2 (typed during the round trip) survives.
			expect(notesState.inflightContent["note-1"]).toHaveLength(1)
			expect(notesState.inflightContent["note-1"]![0]!.content).toBe("V2")
		})

		it("handles partial upload failures via Promise.allSettled", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "will-fail", note: mockNote("note-1") }],
				"note-2": [{ timestamp: 1000, content: "will-succeed", note: mockNote("note-2") }]
			}

			mockNotesSetContent.mockRejectedValueOnce(new Error("upload failed")).mockResolvedValueOnce({ editedTimestamp: BigInt(2000) })

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			// note-2 was synced successfully and removed
			expect(notesState.inflightContent["note-2"]).toBeUndefined()

			// note-1 failed but remains in store for retry
			expect(notesState.inflightContent["note-1"]).toHaveLength(1)
		})

		const timeoutImpl = (cb: () => void) => ({
			id: null,
			execute: vi.fn(() => cb()),
			cancel: vi.fn()
		})

		it("KEEPS the inflight entry on the FIRST non-network SDK error (bounded retry — no first-failure data loss)", async () => {
			// A transient `ErrorKind.Server` (the kind of every API error without one of its own)
			// on a WRITABLE note must NOT lose the edit on the first failure. The real classifier
			// runs: unwrap → truthy, network-class → false, auth → false → bounded retry path.
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "writable-edit", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockRejectedValue(asSdkError(new Error("transient server error"), ErrorKind.Server))
			mockCreateExecutableTimeout.mockImplementation(timeoutImpl)

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			// Kept for retry after a single Server rejection (1/3).
			expect(notesState.inflightContent["note-1"]).toHaveLength(1)
			expect(notesState.inflightContent["note-1"]![0]!.content).toBe("writable-edit")
		})

		it("drops the inflight entry only after MAX_NON_RETRYABLE_REJECTIONS consecutive non-network SDK errors (un-wedges a genuine permission rejection)", async () => {
			// A genuine read-only / permission rejection keeps surfacing the catch-all Server
			// error. After N consecutive attempts the entry is DROPPED so the content query
			// re-enables (enabled: !hasInflightContent) instead of wedging forever.
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "read-only-edit", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockRejectedValue(asSdkError(new Error("forbidden"), ErrorKind.Server))
			mockCreateExecutableTimeout.mockImplementation(timeoutImpl)

			// Fire sync MAX times; on each of the first N-1 the entry survives, on the Nth it drops.
			for (let attempt = 1; attempt <= MAX_NON_RETRYABLE_REJECTIONS; attempt++) {
				sync.executeNow()

				await new Promise(resolve => setTimeout(resolve, 0))

				if (attempt < MAX_NON_RETRYABLE_REJECTIONS) {
					expect(notesState.inflightContent["note-1"]).toHaveLength(1)
				}
			}

			// Dropped after N consecutive non-retryable rejections — query can re-enable.
			expect(notesState.inflightContent["note-1"]).toBeUndefined()
		})

		it("tells the user once when an edit is dropped, not on the rejections before", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "too large", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockRejectedValue(asSdkError(new Error("invalid"), ErrorKind.Server, "invalid_params"))

			for (let attempt = 1; attempt <= MAX_NON_RETRYABLE_REJECTIONS; attempt++) {
				expect(alerts.error).not.toHaveBeenCalled()

				sync.executeNow()

				await new Promise(resolve => setTimeout(resolve, 0))
			}

			expect(alerts.error).toHaveBeenCalledExactlyOnceWith("note_edit_not_synced")
		})

		it("the dropped-edit notice waits for the unlock, and never shows after a logout meanwhile", async () => {
			const sync = await createSync()
			const dropEdit = async () => {
				notesState.inflightContent = {
					"note-1": [{ timestamp: 1000, content: "rejected", note: mockNote("note-1") }]
				}

				for (let attempt = 1; attempt <= MAX_NON_RETRYABLE_REJECTIONS; attempt++) {
					sync.executeNow()

					await new Promise(resolve => setTimeout(resolve, 0))
				}

				expect(notesState.inflightContent["note-1"]).toBeUndefined()
			}

			mockNotesSetContent.mockRejectedValue(asSdkError(new Error("forbidden"), ErrorKind.Server))
			useAppStore.setState({ biometricUnlocked: false })

			await dropEdit()
			expect(alerts.error).not.toHaveBeenCalled()

			useAppStore.getState().setBiometricUnlocked(true)
			await new Promise(resolve => setTimeout(resolve, 0))
			expect(alerts.error).toHaveBeenCalledTimes(1)

			useAppStore.setState({ biometricUnlocked: false })
			await dropEdit()
			sync.cancel()
			useAppStore.getState().setBiometricUnlocked(true)
			await new Promise(resolve => setTimeout(resolve, 0))
			expect(alerts.error).toHaveBeenCalledTimes(1)
		})

		it("a rejection that arrives after the pass was aborted shows nothing", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "rejected", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockRejectedValue(asSdkError(new Error("forbidden"), ErrorKind.Server))

			for (let attempt = 1; attempt < MAX_NON_RETRYABLE_REJECTIONS; attempt++) {
				sync.executeNow()

				await new Promise(resolve => setTimeout(resolve, 0))
			}

			mockNotesSetContent.mockImplementation(async () => {
				sync.cancel()

				throw asSdkError(new Error("forbidden"), ErrorKind.Server)
			})

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(alerts.error).not.toHaveBeenCalled()
		})

		it.each(["internal_error", "rate_limited"])("a %s answer never counts toward the drop bound, nor resets it", async serverCode => {
			const sync = await createSync()
			const pass = async () => {
				sync.executeNow()

				await new Promise(resolve => setTimeout(resolve, 0))
			}

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "keep-me", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockRejectedValue(asSdkError(new Error("forbidden"), ErrorKind.Server))

			for (let attempt = 1; attempt < MAX_NON_RETRYABLE_REJECTIONS; attempt++) {
				await pass()
			}

			mockNotesSetContent.mockRejectedValue(asSdkError(new Error("server"), ErrorKind.Server, serverCode))

			for (let attempt = 0; attempt <= MAX_NON_RETRYABLE_REJECTIONS; attempt++) {
				await pass()
			}

			expect(notesState.inflightContent["note-1"]).toHaveLength(1)
			expect(alerts.error).not.toHaveBeenCalled()

			mockNotesSetContent.mockRejectedValue(asSdkError(new Error("forbidden"), ErrorKind.Server))
			await pass()

			expect(notesState.inflightContent["note-1"]).toBeUndefined()

			sync.cancel()
		})

		it("KEEPS the inflight entry on an Unauthenticated SDK error (re-auth-recoverable — never counted toward the drop bound)", async () => {
			// Feeds a REAL Unauthenticated-kind error through the actual sdkErrors classifier.
			// api_key_not_found → ErrorKind.Unauthenticated; a writable edit must survive (it will
			// succeed once the session refreshes) and must NOT be dropped even after many attempts.
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "edit-during-reauth", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockRejectedValue(asSdkError(new Error("api_key_not_found"), ErrorKind.Unauthenticated))
			mockCreateExecutableTimeout.mockImplementation(timeoutImpl)

			// Far more than MAX rejections — the auth error must never advance the drop bound.
			for (let attempt = 0; attempt < MAX_NON_RETRYABLE_REJECTIONS + 2; attempt++) {
				sync.executeNow()

				await new Promise(resolve => setTimeout(resolve, 0))
			}

			expect(notesState.inflightContent["note-1"]).toHaveLength(1)
			expect(notesState.inflightContent["note-1"]![0]!.content).toBe("edit-during-reauth")
		})

		it("keeps the inflight entry indefinitely on a network-class SDK error (still retryable)", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "transient", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockRejectedValue(asSdkError(new Error("network down"), ErrorKind.Reqwest))
			mockCreateExecutableTimeout.mockImplementation(timeoutImpl)

			// Even past the bound, a network-class error must never be counted toward the drop.
			for (let attempt = 0; attempt < MAX_NON_RETRYABLE_REJECTIONS + 1; attempt++) {
				sync.executeNow()

				await new Promise(resolve => setTimeout(resolve, 0))
			}

			expect(notesState.inflightContent["note-1"]).toHaveLength(1)
		})

		it("a successful sync between failures RESETS the rejection counter (no premature drop)", async () => {
			// One Server failure (count 1), then a success drains the note. A subsequent fresh edit
			// that fails again must start a fresh count — never inherit the earlier failure.
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "v1", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockRejectedValueOnce(asSdkError(new Error("server"), ErrorKind.Server))
			mockCreateExecutableTimeout.mockImplementation(timeoutImpl)

			sync.executeNow()
			await new Promise(resolve => setTimeout(resolve, 0))

			expect(notesState.inflightContent["note-1"]).toHaveLength(1) // 1/3, kept

			// Now succeed — drains the note and clears its counter.
			mockNotesSetContent.mockResolvedValueOnce({ editedTimestamp: BigInt(2000) })
			sync.executeNow()
			await new Promise(resolve => setTimeout(resolve, 0))

			expect(notesState.inflightContent["note-1"]).toBeUndefined()

			// A fresh edit fails once more — must be KEPT (fresh count 1/3, not inheriting the prior 1).
			notesState.inflightContent = {
				"note-1": [{ timestamp: 3000, content: "v2", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockRejectedValueOnce(asSdkError(new Error("server again"), ErrorKind.Server))
			sync.executeNow()
			await new Promise(resolve => setTimeout(resolve, 0))

			expect(notesState.inflightContent["note-1"]).toHaveLength(1)
		})

		it("keeps the inflight entry when setContent rejects with a non-SDK error (e.g. abort)", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "keep-me", note: mockNote("note-1") }]
			}

			// Not an SDK error at all (innerOf has no entry → hasInner false) → keep for retry.
			mockNotesSetContent.mockRejectedValue(new Error("not an sdk error"))
			mockCreateExecutableTimeout.mockImplementation(timeoutImpl)

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(notesState.inflightContent["note-1"]).toHaveLength(1)
		})

		// Content sent under a type the note no longer has is refused like a note that is gone.
		describe("a note retyped elsewhere with no event", () => {
			const retypedNote = (noteType: string) => ({ uuid: "note-1", noteType }) as unknown as ReturnType<typeof mockNote>
			const refusal = () => asSdkError(new Error("note not found"), ErrorKind.Server, "note_not_found")
			const pass = async (sync: Sync) => {
				sync.executeNow()

				await new Promise(resolve => setTimeout(resolve, 0))
			}
			const queueEdit = () => {
				notesState.inflightContent = {
					"note-1": [{ timestamp: 1000, content: "typed", note: retypedNote("text") }]
				}
			}

			beforeEach(() => {
				mockNotesWithContentQueryGet.mockReturnValue([retypedNote("text")])
			})

			it("is pushed again under its new type after one list read, with the type it was typed in", async () => {
				const sync = await createSync()

				queueEdit()
				mockNotesQueryFetch.mockResolvedValue([retypedNote("md")])
				mockNotesSetContent.mockRejectedValueOnce(refusal())

				await pass(sync)

				expect(mockNotesQueryFetch).toHaveBeenCalledTimes(1)
				expect(mockNotesSetContent.mock.calls.map(([params]) => [params.note.noteType, params.contentType])).toEqual([
					["text", "text"],
					["md", "text"]
				])
				expect(notesState.inflightContent["note-1"]).toBeUndefined()
				expect(alerts.error).not.toHaveBeenCalled()
			})

			it("counts no strike for the refusal the new type answered", async () => {
				const sync = await createSync()

				queueEdit()
				mockNotesQueryFetch.mockResolvedValue([retypedNote("md")])

				for (let attempt = 0; attempt < 2 * MAX_NON_RETRYABLE_REJECTIONS; attempt++) {
					mockNotesSetContent.mockRejectedValueOnce(refusal()).mockRejectedValueOnce(new Error("network"))

					await pass(sync)
				}

				expect(notesState.inflightContent["note-1"]).toHaveLength(1)

				sync.cancel()
			})

			it.each([
				["still has the type it was sent under", async () => [retypedNote("text")]],
				["does not list it", async () => []],
				["fails", async () => Promise.reject(new Error("network"))]
			])("is dropped after the bound as before when the read %s", async (_name, read) => {
				const sync = await createSync()

				queueEdit()
				mockNotesQueryFetch.mockImplementation(read)
				mockNotesSetContent.mockRejectedValue(refusal())

				for (let attempt = 1; attempt <= MAX_NON_RETRYABLE_REJECTIONS; attempt++) {
					expect(notesState.inflightContent["note-1"]).toHaveLength(1)

					await pass(sync)
				}

				expect(notesState.inflightContent["note-1"]).toBeUndefined()
				expect(mockNotesSetContent).toHaveBeenCalledTimes(MAX_NON_RETRYABLE_REJECTIONS)
				expect(alerts.error).toHaveBeenCalledTimes(1)
			})

			describe("the echoes it waits for", () => {
				const hash = hashNoteContent("typed")
				// As the real setContent: the push is recorded before it is sent.
				const setContent =
					(...outcomes: (() => void)[]) =>
					async ({ note, contentHash }: { note: { uuid: string }; contentHash: string }) => {
						rememberNotePush(note.uuid, contentHash)
						outcomes.shift()?.()

						return { editedTimestamp: BigInt(0) }
					}
				const refused = () => {
					throw refusal()
				}

				beforeEach(() => {
					while (isOwnNotePush("note-1", hash)) {
						// Drops what an earlier test left.
					}
				})

				it("are only the one of the push that landed", async () => {
					const sync = await createSync()

					queueEdit()
					mockNotesQueryFetch.mockResolvedValue([retypedNote("md")])
					mockNotesSetContent.mockImplementation(setContent(refused))

					await pass(sync)

					expect(mockNotesSetContent).toHaveBeenCalledTimes(2)
					expect(isOwnNotePush("note-1", hash)).toBe(true)
					expect(hasPendingNotePush("note-1")).toBe(false)
				})

				it("are none after a refused push, sent again or not", async () => {
					const sync = await createSync()

					for (const listed of ["text", "md"]) {
						queueEdit()
						mockNotesQueryFetch.mockResolvedValue([retypedNote(listed)])
						mockNotesSetContent.mockImplementation(setContent(refused, refused))

						await pass(sync)

						expect(hasPendingNotePush("note-1")).toBe(false)
					}
				})

				it("include the one of a push that failed on the way, which may have landed", async () => {
					const sync = await createSync()

					queueEdit()
					mockNotesSetContent.mockImplementation(
						setContent(() => {
							throw asSdkError(new Error("network down"), ErrorKind.Reqwest)
						})
					)

					await pass(sync)

					expect(hasPendingNotePush("note-1")).toBe(true)

					sync.cancel()
				})
			})

			it("reads no list for a failure the next attempt can fix", async () => {
				const sync = await createSync()

				queueEdit()
				mockNotesSetContent.mockRejectedValue(asSdkError(new Error("network down"), ErrorKind.Reqwest))

				await pass(sync)

				expect(mockNotesQueryFetch).not.toHaveBeenCalled()

				sync.cancel()
			})

			it("is not pushed again when its edits were discarded or a prompt opened during the read", async () => {
				const sync = await createSync()

				for (const interrupt of [() => void sync.discardInflight("note-1"), () => void sync.hold("note-1")]) {
					queueEdit()
					mockNotesSetContent.mockClear()
					mockNotesSetContent.mockRejectedValueOnce(refusal())
					mockNotesQueryFetch.mockImplementationOnce(async () => {
						interrupt()

						return [retypedNote("md")]
					})

					await pass(sync)

					expect(mockNotesSetContent).toHaveBeenCalledTimes(1)
				}

				expect(alerts.error).not.toHaveBeenCalled()
			})

			it("reads no list, and reports nothing, for a note whose edits were discarded during the push", async () => {
				const sync = await createSync()

				queueEdit()
				mockNotesSetContent.mockImplementationOnce(async () => {
					void sync.discardInflight("note-1")

					throw refusal()
				})

				await pass(sync)

				expect(mockNotesQueryFetch).not.toHaveBeenCalled()
				expect(alerts.error).not.toHaveBeenCalled()
			})
		})

		it("discardInflight resets the strike count when inflight is cleared OUTSIDE a sync pass (remote-edit reload / restoreFromHistory)", async () => {
			// Regression: the rejection counter is keyed by the stable note uuid and only reset
			// by the start-of-pass cleanup loop when inflight is empty AT sync entry. The remote-edit
			// reload and restoreFromHistory clear a note's inflight WITHOUT kicking a sync, so unless
			// discardInflight resets it the stale count leaks into the next editing session and drops
			// a fresh edit after a single failure instead of MAX_NON_RETRYABLE_REJECTIONS.
			const sync = await createSync()

			mockCreateExecutableTimeout.mockImplementation(timeoutImpl)

			// Accumulate MAX - 1 strikes on note-1 (kept for retry each time).
			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "v1", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockRejectedValue(asSdkError(new Error("server"), ErrorKind.Server))

			for (let attempt = 1; attempt < MAX_NON_RETRYABLE_REJECTIONS; attempt++) {
				sync.executeNow()

				await new Promise(resolve => setTimeout(resolve, 0))

				expect(notesState.inflightContent["note-1"]).toHaveLength(1)
			}

			// The reload / restore path clears this note's inflight out-of-band AND resets its strikes.
			await sync.discardInflight("note-1")

			// A fresh editing session for the SAME note fails once — it must be KEPT (fresh count
			// 1/MAX), never inherit the pre-clear strikes.
			notesState.inflightContent = {
				"note-1": [{ timestamp: 3000, content: "v2", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockRejectedValueOnce(asSdkError(new Error("server again"), ErrorKind.Server))

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(notesState.inflightContent["note-1"]).toHaveLength(1)
			expect(notesState.inflightContent["note-1"]![0]!.content).toBe("v2")
		})

		it("skips when store is empty", async () => {
			const sync = await createSync()

			notesState.inflightContent = {}

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).not.toHaveBeenCalled()
		})

		it("skips notes with empty contents array", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": []
			}

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).not.toHaveBeenCalled()
		})

		it("uses the live note from query cache when available", async () => {
			// If the note's metadata changed (e.g. type change via socket) between
			// the render-time snapshot stored in inflightContent and the debounce
			// flush, sync() must use the live cache entry, not the stale snapshot.
			const staleNote = { uuid: "note-1", noteType: "text" }
			const liveNote = { uuid: "note-1", noteType: "richtext" }

			mockNotesWithContentQueryGet.mockReturnValue([liveNote])

			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "hello", note: staleNote as unknown as ReturnType<typeof mockNote> }]
			}

			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(2000) })

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			// setContent must have been called with the live note, not the stale snapshot
			expect(mockNotesSetContent).toHaveBeenCalledWith(
				expect.objectContaining({ note: liveNote })
			)
		})

		it("falls back to the inflight snapshot when note is absent from cache", async () => {
			// If the note was concurrently deleted (cache returns null / note not found),
			// sync() must fall back to the inflight snapshot rather than dropping the entry.
			const snapshotNote = { uuid: "note-1" }

			mockNotesWithContentQueryGet.mockReturnValue([]) // note not in cache

			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "content", note: snapshotNote as ReturnType<typeof mockNote> }]
			}

			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(2000) })

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).toHaveBeenCalledWith(
				expect.objectContaining({ note: snapshotNote })
			)
		})

		it("falls back to the inflight snapshot when notesWithContentQueryGet returns null", async () => {
			const snapshotNote = { uuid: "note-1" }

			mockNotesWithContentQueryGet.mockReturnValue(null) // cache not yet populated

			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "cold-start", note: snapshotNote as ReturnType<typeof mockNote> }]
			}

			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(2000) })

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).toHaveBeenCalledWith(
				expect.objectContaining({ note: snapshotNote })
			)
		})

		it("skips uploading when device is offline", async () => {
			const { onlineManager } = await import("@tanstack/react-query")
			const spy = vi.spyOn(onlineManager, "isOnline").mockReturnValue(false)

			try {
				const sync = await createSync()

				notesState.inflightContent = {
					"note-1": [{ timestamp: 1000, content: "hello", note: mockNote("note-1") }]
				}

				mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
					id: null,
					execute: vi.fn(() => cb()),
					cancel: vi.fn()
				}))

				sync.syncDebounced()
				sync.executeNow()

				await new Promise(resolve => setTimeout(resolve, 0))

				expect(mockNotesSetContent).not.toHaveBeenCalled()
			} finally {
				spy.mockRestore()
			}
		})

		it("syncs multiple notes in parallel", async () => {
			const sync = await createSync()
			const uploadedNotes: string[] = []

			mockNotesSetContent.mockImplementation(async ({ note }: { note: { uuid: string } }) => {
				uploadedNotes.push(note.uuid)

				return { editedTimestamp: BigInt(5000) }
			})

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "content-1", note: mockNote("note-1") }],
				"note-2": [{ timestamp: 1000, content: "content-2", note: mockNote("note-2") }],
				"note-3": [{ timestamp: 1000, content: "content-3", note: mockNote("note-3") }]
			}

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(uploadedNotes.sort()).toEqual(["note-1", "note-2", "note-3"])
			expect(Object.keys(notesState.inflightContent)).toHaveLength(0)
		})

		it("flushes final state to disk after sync", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "hello", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(2000) })
			vi.mocked(sqlite.kvAsync.set).mockClear()
			vi.mocked(sqlite.kvAsync.remove).mockClear()

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			// After syncing, the empty state is flushed (key removed)
			expect(sqlite.kvAsync.remove).toHaveBeenCalledWith(KV_KEY)
		})

		// An aborted pass must NEVER write the queue back to disk. Logout aborts in-flight
		// sync (Phase 2) and later wipes SQLite (Phase 6) — a late flush would resurrect the
		// previous account's plaintext queue after the wipe. Mirrors the chats sync fix.
		it("does NOT flush to disk when the pass was aborted", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "hello", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockImplementation(async () => {
				// Abort mid-flight (e.g. logout) — the push itself fails with the abort.
				sync.cancel()

				throw new Error("aborted mid-flight")
			})

			vi.mocked(sqlite.kvAsync.set).mockClear()
			vi.mocked(sqlite.kvAsync.remove).mockClear()

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(sqlite.kvAsync.set).not.toHaveBeenCalled()
			expect(sqlite.kvAsync.remove).not.toHaveBeenCalled()
		})

		it("skips upload of subsequent entries when signal is already aborted before sync starts", async () => {
			// This exercises the per-entry `if (signal.aborted) { return }` guard inside sync().
			// We pre-abort by calling cancel() before sync() has a chance to iterate entries.
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "first", note: mockNote("note-1") }],
				"note-2": [{ timestamp: 1000, content: "second", note: mockNote("note-2") }],
				"note-3": [{ timestamp: 1000, content: "third", note: mockNote("note-3") }]
			}

			// Make the first setContent call abort the controller so that
			// subsequent entries see signal.aborted === true before their guard.
			let callCount = 0

			mockNotesSetContent.mockImplementation(async ({ signal }: { signal: AbortSignal }) => {
				callCount++

				if (callCount === 1) {
					// Abort immediately so remaining entries in the allSettled loop
					// see signal.aborted === true before their individual checks.
					sync.cancel()

					// Returning a valid response so the first entry itself is handled.
					return { editedTimestamp: BigInt(5000) }
				}

				if (signal.aborted) {
					throw new DOMException("Aborted", "AbortError")
				}

				return { editedTimestamp: BigInt(5000) }
			})

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			// Because abort is checked per-entry before calling setContent,
			// at most 1 call (the one that triggered cancel) must have reached setContent.
			// Entries guarded by signal.aborted===true return early without calling setContent.
			expect(mockNotesSetContent).toHaveBeenCalledTimes(1)
		})
	})

	// Local edits ALWAYS win — the push is unconditional, the
	// conflict machinery only DETECTS that a push buried newer remote work and toasts once,
	// so the overwrite is never silent ("users won't know history has it" is the failure
	// being prevented).
	describe("overwrite-conflict detection", () => {
		it("pushes anyway (local wins) and toasts ONCE per pass when the cloud moved past the session base", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [
					{
						timestamp: 1000,
						content: "local-wins",
						note: mockNote("note-1"),
						baseContentHash: hashNoteContent("base-content")
					}
				]
			}

			// Cloud moved past the base AND differs from what we push → conflict.
			mockNotesGetContent.mockResolvedValue("newer-remote-content")
			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(2000) })

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			// The push still happened with the local content (local wins, never blocked)…
			expect(mockNotesSetContent).toHaveBeenCalledWith(expect.objectContaining({ content: "local-wins" }))
			// …the queue drained…
			expect(notesState.inflightContent["note-1"]).toBeUndefined()
			// …and exactly ONE toast fired (deduped per note per pass), pointing at history.
			expect(alerts.normal).toHaveBeenCalledTimes(1)
			expect(alerts.normal).toHaveBeenCalledWith("note_overwrote_newer_remote_changes")
		})

		it("does not toast when the cloud still equals the session base (no conflict)", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [
					{
						timestamp: 1000,
						content: "local-edit",
						note: mockNote("note-1"),
						baseContentHash: hashNoteContent("base-content")
					}
				]
			}

			mockNotesGetContent.mockResolvedValue("base-content")
			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(2000) })

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).toHaveBeenCalledWith(expect.objectContaining({ content: "local-edit" }))
			expect(alerts.normal).not.toHaveBeenCalled()
		})

		it("does not toast when the cloud already equals the content being pushed", async () => {
			// E.g. our own previous push landed but the prune was interrupted — re-pushing
			// identical content overwrites nothing.
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [
					{
						timestamp: 1000,
						content: "same-as-cloud",
						note: mockNote("note-1"),
						baseContentHash: hashNoteContent("older-base")
					}
				]
			}

			mockNotesGetContent.mockResolvedValue("same-as-cloud")
			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(2000) })

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).toHaveBeenCalled()
			expect(alerts.normal).not.toHaveBeenCalled()
		})

		it("legacy entries without a base hash push WITHOUT the conflict check (one-time grace)", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "restored-from-old-version", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(2000) })

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			// No cloud peek, no toast — the push itself still went out.
			expect(mockNotesGetContent).not.toHaveBeenCalled()
			expect(alerts.normal).not.toHaveBeenCalled()
			expect(mockNotesSetContent).toHaveBeenCalledWith(expect.objectContaining({ content: "restored-from-old-version" }))
			expect(notesState.inflightContent["note-1"]).toBeUndefined()
		})

		it("a failed cloud peek still pushes and stays silent (availability beats the toast)", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [
					{
						timestamp: 1000,
						content: "push-me-regardless",
						note: mockNote("note-1"),
						baseContentHash: hashNoteContent("base-content")
					}
				]
			}

			mockNotesGetContent.mockRejectedValue(new Error("peek failed"))
			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(2000) })

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).toHaveBeenCalledWith(expect.objectContaining({ content: "push-me-regardless" }))
			expect(notesState.inflightContent["note-1"]).toBeUndefined()
			expect(alerts.normal).not.toHaveBeenCalled()
			expect(alerts.error).not.toHaveBeenCalled()
		})

		it("entries typed during the round trip inherit the pushed content's hash as their new base", async () => {
			// Otherwise the NEXT pass would fetch our own push as "cloud", compare it against
			// the stale session base and toast a false conflict on every pause-resume cycle.
			const sync = await createSync()

			const staleBase = hashNoteContent("base-content")

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "V1", note: mockNote("note-1"), baseContentHash: staleBase }]
			}

			mockNotesGetContent.mockResolvedValue("base-content")

			mockNotesSetContent.mockImplementation(async () => {
				// V2 is typed during the setContent round trip.
				notesState.inflightContent = {
					"note-1": [
						{ timestamp: 1500, content: "V2", note: mockNote("note-1"), baseContentHash: staleBase },
						{ timestamp: 1000, content: "V1", note: mockNote("note-1"), baseContentHash: staleBase }
					]
				}

				return { editedTimestamp: BigInt(2000) }
			})

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			// V1 pruned; V2 survives with the pushed content's hash as its refreshed base.
			expect(notesState.inflightContent["note-1"]).toHaveLength(1)
			expect(notesState.inflightContent["note-1"]![0]!.content).toBe("V2")
			expect(notesState.inflightContent["note-1"]![0]!.baseContentHash).toBe(hashNoteContent("V1"))
		})

		it("an aborted pass never toasts", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [
					{
						timestamp: 1000,
						content: "local-wins",
						note: mockNote("note-1"),
						baseContentHash: hashNoteContent("base-content")
					}
				]
			}

			mockNotesGetContent.mockResolvedValue("newer-remote-content")

			mockNotesSetContent.mockImplementation(async () => {
				// The push itself lands, but the pass is aborted (e.g. logout) before the toast.
				sync.cancel()

				return { editedTimestamp: BigInt(2000) }
			})

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).toHaveBeenCalled()
			expect(alerts.normal).not.toHaveBeenCalled()
		})
	})

	describe("a push that reached the server but lost its answer", () => {
		const base = hashNoteContent("base")
		const lostAnswer = () => asSdkError(new Error("network down"), ErrorKind.Reqwest)
		const refusal = () => asSdkError(new Error("rejected"), ErrorKind.Server, "invalid_params")
		const handedOver = vi.fn()
		let cloud = "base"
		let sync: Sync
		let unsubscribe: () => void = () => undefined

		const type = (timestamp: number, content: string, baseContentHash = base) => {
			notesState.inflightContent = { "note-1": [{ timestamp, content, note: mockNote("note-1"), baseContentHash }] }
		}
		const pass = async () => {
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))
		}
		// The next push reaches the cloud, and its answer is lost on the way back.
		const loseNextAnswer = () => {
			mockNotesSetContent.mockImplementationOnce(async ({ content }: { content: string }) => {
				cloud = content

				throw lostAnswer()
			})
		}

		beforeEach(async () => {
			cloud = "base"
			handedOver.mockClear()
			mockNotesGetContent.mockImplementation(async () => cloud)
			mockNotesSetContent.mockReset()
			mockNotesSetContent.mockImplementation(async ({ content }: { content: string }) => {
				cloud = content

				return { editedTimestamp: BigInt(0) }
			})
			sync = await createSync()

			const subscription = events.subscribe("noteContentEdited", handedOver)

			unsubscribe = () => subscription.remove()
		})

		afterEach(() => {
			unsubscribe()
			sync.cancel()
			mockNotesSetContent.mockReset()
		})

		it("is no edit made elsewhere to what was typed on it: pushed over in silence", async () => {
			loseNextAnswer()
			type(1000, "first")
			await pass()

			expect(notesState.inflightContent["note-1"]).toHaveLength(1)

			type(2000, "first, more")
			await pass()

			expect(cloud).toBe("first, more")
			expect(notesState.inflightContent["note-1"]).toBeUndefined()
			expect(alerts.normal).not.toHaveBeenCalled()
		})

		it("is not handed to the open editor as someone else's edit", async () => {
			const detach = sync.attachEditor("note-1")

			loseNextAnswer()
			type(1000, "first")
			await pass()

			type(2000, "first, more")
			await pass()

			expect(handedOver).not.toHaveBeenCalled()
			expect(cloud).toBe("first, more")
			expect(alerts.normal).not.toHaveBeenCalled()

			detach()
		})

		it("is recognised whichever of several such pushes the cloud holds", async () => {
			loseNextAnswer()
			type(1000, "first")
			await pass()

			mockNotesSetContent.mockRejectedValueOnce(lostAnswer())
			type(2000, "second")
			await pass()

			expect(cloud).toBe("first")

			type(3000, "third")
			await pass()

			expect(cloud).toBe("third")
			expect(alerts.normal).not.toHaveBeenCalled()
		})

		it("does not hide an edit made elsewhere since", async () => {
			const detach = sync.attachEditor("note-1")

			loseNextAnswer()
			type(1000, "first")
			await pass()

			cloud = "theirs"
			type(2000, "first, more")
			await pass()

			expect(handedOver).toHaveBeenCalledExactlyOnceWith({ noteUuid: "note-1", content: "theirs" })
			expect(cloud).toBe("theirs")

			detach()
		})

		it("is only known to the edits typed on it, not to ones on another base or older", async () => {
			const known = (timestamp: number, baseContentHash?: string) =>
				sync.typedOnPush("note-1", { timestamp, baseContentHash }, hashNoteContent("first"))

			loseNextAnswer()
			type(1000, "first")
			await pass()

			expect(known(2000, base)).toBe(true)
			expect(known(2000, "other")).toBe(false)
			expect(known(1000, base)).toBe(false)
			expect(known(2000)).toBe(false)
		})

		it("a refused push is not one, and leaves an earlier one of the same text known", async () => {
			const first = hashNoteContent("first")

			mockNotesSetContent.mockRejectedValueOnce(refusal())
			type(1000, "first")
			await pass()

			expect(sync.typedOnPush("note-1", { timestamp: 2000, baseContentHash: base }, first)).toBe(false)

			loseNextAnswer()
			await pass()
			mockNotesSetContent.mockRejectedValueOnce(refusal())
			await pass()

			expect(sync.typedOnPush("note-1", { timestamp: 2000, baseContentHash: base }, first)).toBe(true)
		})

		describe("is forgotten once", () => {
			const known = () => sync.typedOnPush("note-1", { timestamp: 5000, baseContentHash: base }, hashNoteContent("first"))

			beforeEach(async () => {
				loseNextAnswer()
				type(1000, "first")
				await pass()

				expect(known()).toBe(true)
			})

			it("a push lands", async () => {
				type(2000, "second")
				await pass()

				expect(known()).toBe(false)
			})

			it("the edits are discarded", async () => {
				await sync.discardInflight("note-1")

				expect(known()).toBe(false)
			})

			it("the edits are dropped after repeated rejections", async () => {
				mockNotesSetContent.mockRejectedValue(refusal())

				for (let attempt = 0; attempt < MAX_NON_RETRYABLE_REJECTIONS; attempt++) {
					await pass()
				}

				expect(notesState.inflightContent["note-1"]).toBeUndefined()
				expect(known()).toBe(false)
			})

			it("a pass finds the note's outbox empty", async () => {
				notesState.inflightContent = {}
				await pass()

				expect(known()).toBe(false)
			})

			it("the sync is cancelled", () => {
				sync.cancel()

				expect(known()).toBe(false)
			})
		})

		describe("over a newer version from elsewhere", () => {
			// Nobody has the note open, so the push goes over theirs, and its answer is lost before the user is told.
			beforeEach(async () => {
				cloud = "theirs"
				loseNextAnswer()
				type(1000, "first")
				await pass()

				expect(cloud).toBe("first")
				expect(alerts.normal).not.toHaveBeenCalled()
			})

			it("tells it once the text typed on it lands, and only then", async () => {
				type(2000, "first, more")
				await pass()

				expect(alerts.normal).toHaveBeenCalledExactlyOnceWith("note_overwrote_newer_remote_changes")

				type(3000, "and more", hashNoteContent("first, more"))
				await pass()

				expect(alerts.normal).toHaveBeenCalledTimes(1)
			})

			it("tells it when the cloud already holds what is left to push", async () => {
				await pass()

				expect(alerts.normal).toHaveBeenCalledTimes(1)
			})

			it("tells it with the note open in an editor, which has nothing to answer", async () => {
				const detach = sync.attachEditor("note-1")

				type(2000, "first, more")
				await pass()

				expect(handedOver).not.toHaveBeenCalled()
				expect(alerts.normal).toHaveBeenCalledTimes(1)

				detach()
			})

			it("tells it when the peek fails", async () => {
				mockNotesGetContent.mockRejectedValueOnce(new Error("peek failed"))
				type(2000, "first, more")
				await pass()

				expect(cloud).toBe("first, more")
				expect(alerts.normal).toHaveBeenCalledTimes(1)
			})

			it("still tells it after further lost answers", async () => {
				loseNextAnswer()
				type(2000, "second")
				await pass()

				expect(alerts.normal).not.toHaveBeenCalled()

				type(3000, "third")
				await pass()

				expect(cloud).toBe("third")
				expect(alerts.normal).toHaveBeenCalledTimes(1)
			})

			it("is not told again after Keep mine, whose edits still know their own push", async () => {
				const kept = hashNoteContent("theirs, more")

				sync.keptMine("note-1", kept)
				type(2000, "first, more", kept)
				await pass()

				expect(cloud).toBe("first, more")
				expect(alerts.normal).not.toHaveBeenCalled()
			})
		})
	})

	describe("hold (remote-edit prompt open)", () => {
		it("a pass leaves a held note alone and pushes the others; releasing schedules its push", async () => {
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "mine", note: mockNote("note-1") }],
				"note-2": [{ timestamp: 1000, content: "other", note: mockNote("note-2") }]
			}

			const held = sync.hold("note-1")

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).toHaveBeenCalledTimes(1)
			expect(mockNotesSetContent).toHaveBeenCalledWith(expect.objectContaining({ content: "other" }))
			expect(notesState.inflightContent["note-1"]).toHaveLength(1)

			mockCreateExecutableTimeout.mockClear()
			held.release()
			held.release()

			expect(mockCreateExecutableTimeout).toHaveBeenCalledTimes(1)
		})

		it("a hold taken during the conflict peek stops the push", async () => {
			const sync = await createSync()
			let peeked: (value: string) => void = () => undefined

			mockNotesGetContent.mockImplementationOnce(() => new Promise<string>(resolve => (peeked = resolve)))

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "mine", note: mockNote("note-1"), baseContentHash: hashNoteContent("base") }]
			}

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			const held = sync.hold("note-1")

			peeked("theirs")

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).not.toHaveBeenCalled()
			expect(notesState.inflightContent["note-1"]).toHaveLength(1)

			held.release()
		})

		it("settled waits for a push already sent, and its cache write, before resolving", async () => {
			const sync = await createSync()
			let landed: (value: unknown) => void = () => undefined

			mockNotesSetContent.mockImplementationOnce(() => new Promise(resolve => (landed = resolve)))

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "mine", note: mockNote("note-1") }]
			}

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).toHaveBeenCalledTimes(1)

			const held = sync.hold("note-1")
			let settled = false

			void held.settled.then(() => {
				settled = true
			})

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(settled).toBe(false)

			landed({ editedTimestamp: BigInt(2000) })

			await held.settled

			expect(settled).toBe(true)
			expect(mockNoteContentQueryUpdate).toHaveBeenCalledWith(expect.objectContaining({ updater: "mine" }))
			expect(notesState.inflightContent["note-1"]).toBeUndefined()

			held.release()
		})

		it("settled waits for a pass still in its conflict peek, which then pushes nothing", async () => {
			const sync = await createSync()
			let peeked: (value: string) => void = () => undefined

			mockNotesGetContent.mockImplementationOnce(() => new Promise<string>(resolve => (peeked = resolve)))

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "mine", note: mockNote("note-1"), baseContentHash: hashNoteContent("base") }]
			}

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			const held = sync.hold("note-1")
			let settled = false

			void held.settled.then(() => {
				settled = true
			})

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(settled).toBe(false)

			peeked("theirs")

			await held.settled

			expect(mockNotesSetContent).not.toHaveBeenCalled()

			held.release()
		})

		it("Keep mine over a pass caught in its peek: the next pass pushes on the new base, with no overwrite warning", async () => {
			const sync = await createSync()
			let peeked: (value: string) => void = () => undefined

			mockNotesGetContent.mockImplementationOnce(() => new Promise<string>(resolve => (peeked = resolve)))

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "mine", note: mockNote("note-1"), baseContentHash: hashNoteContent("base") }]
			}

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			const held = sync.hold("note-1")

			peeked("theirs")

			await held.settled

			// Keep mine: the edits rebase onto their version.
			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "mine", note: mockNote("note-1"), baseContentHash: hashNoteContent("theirs") }]
			}
			mockNotesGetContent.mockResolvedValue("theirs")
			held.release()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).toHaveBeenCalledTimes(1)
			expect(mockNotesSetContent).toHaveBeenCalledWith(expect.objectContaining({ content: "mine" }))
			expect(alerts.normal).not.toHaveBeenCalled()
		})

		it("an entry its outbox no longer holds after the peek (discarded) is not pushed", async () => {
			const sync = await createSync()
			let peeked: (value: string) => void = () => undefined

			mockNotesGetContent.mockImplementationOnce(() => new Promise<string>(resolve => (peeked = resolve)))

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "mine", note: mockNote("note-1"), baseContentHash: hashNoteContent("base") }]
			}

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			notesState.inflightContent = {}
			peeked("theirs")

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).not.toHaveBeenCalled()
		})

		it("typing during the peek on the same base pushes the newest entry, with no second peek", async () => {
			const sync = await createSync()
			let peeked: (value: string) => void = () => undefined

			mockNotesGetContent.mockImplementationOnce(() => new Promise<string>(resolve => (peeked = resolve)))

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "mine", note: mockNote("note-1"), baseContentHash: hashNoteContent("base") }]
			}

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1001, content: "mine, more", note: mockNote("note-1"), baseContentHash: hashNoteContent("base") }]
			}
			peeked("base")

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesGetContent).toHaveBeenCalledTimes(1)
			expect(mockNotesSetContent).toHaveBeenCalledTimes(1)
			expect(mockNotesSetContent).toHaveBeenCalledWith(expect.objectContaining({ content: "mine, more" }))
			expect(notesState.inflightContent["note-1"]).toBeUndefined()
		})

		it("an edit made elsewhere under an open editor's edits goes to that editor, never pushed over", async () => {
			const sync = await createSync()
			const handedOver = vi.fn()
			const subscription = events.subscribe("noteContentEdited", handedOver)
			const detach = sync.attachEditor("note-1")

			mockNotesGetContent.mockResolvedValue("theirs")

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "mine", note: mockNote("note-1"), baseContentHash: hashNoteContent("base") }]
			}

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(handedOver).toHaveBeenCalledWith({ noteUuid: "note-1", content: "theirs" })
			expect(mockNotesSetContent).not.toHaveBeenCalled()
			expect(alerts.normal).not.toHaveBeenCalled()
			expect(notesState.inflightContent["note-1"]).toHaveLength(1)

			// Closed, the note is pushed over it with the overwrite toast, as before.
			detach()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).toHaveBeenCalledTimes(1)
			expect(alerts.normal).toHaveBeenCalledTimes(1)

			subscription.remove()
		})

		it("the overwrite toast waits for the unlock, and never shows from the lock screen", async () => {
			const sync = await createSync()

			useAppStore.setState({ biometricUnlocked: false })
			mockNotesGetContent.mockResolvedValue("theirs")
			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "mine", note: mockNote("note-1"), baseContentHash: hashNoteContent("base") }]
			}

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).toHaveBeenCalledTimes(1)
			expect(alerts.normal).not.toHaveBeenCalled()

			useAppStore.getState().setBiometricUnlocked(true)

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(alerts.normal).toHaveBeenCalledTimes(1)
		})

		it("the last editor closing over an unanswered hand-off schedules a pass, which pushes over it", async () => {
			const sync = await createSync()
			const detachFirst = sync.attachEditor("note-1")
			const detachSecond = sync.attachEditor("note-1")

			mockNotesGetContent.mockResolvedValue("theirs")
			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "mine", note: mockNote("note-1"), baseContentHash: hashNoteContent("base") }]
			}

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).not.toHaveBeenCalled()

			mockCreateExecutableTimeout.mockClear()

			detachFirst()

			expect(mockCreateExecutableTimeout).not.toHaveBeenCalled()

			detachSecond()
			detachSecond()

			expect(mockCreateExecutableTimeout).toHaveBeenCalledTimes(1)
		})

		it("a peek abandoned under a hold is not remembered", async () => {
			const sync = await createSync()
			let peeked: (value: string) => void = () => undefined

			mockNotesGetContent.mockImplementationOnce(() => new Promise<string>(resolve => (peeked = resolve)))
			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "mine", note: mockNote("note-1"), baseContentHash: hashNoteContent("base") }]
			}

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			const held = sync.hold("note-1")

			peeked("theirs")
			await held.settled

			expect(sync.peekedSince("note-1", 0)).toBe(false)

			held.release()
		})

		it("remembers when a note's conflict peek began", async () => {
			const sync = await createSync()
			const before = Date.now()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "mine", note: mockNote("note-1"), baseContentHash: hashNoteContent("base") }]
			}
			mockNotesGetContent.mockResolvedValue("base")

			expect(sync.peekedSince("note-1", 0)).toBe(false)

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(sync.peekedSince("note-1", before)).toBe(true)
			expect(sync.peekedSince("note-1", Date.now() + 1000)).toBe(false)
		})

		it("settled resolves at once when nothing is being pushed, and after a failed push too", async () => {
			const sync = await createSync()
			const idle = sync.hold("note-1")

			await idle.settled
			idle.release()

			let failed: (error: Error) => void = () => undefined

			mockNotesSetContent.mockImplementationOnce(() => new Promise((_, reject) => (failed = reject)))

			notesState.inflightContent = {
				"note-2": [{ timestamp: 1000, content: "mine", note: mockNote("note-2") }]
			}

			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			const held = sync.hold("note-2")

			failed(new Error("offline"))

			await held.settled

			expect(notesState.inflightContent["note-2"]).toHaveLength(1)

			held.release()
		})
	})

	describe("re-driving a failed push (backoff timer)", () => {
		let sync: Sync

		beforeEach(async () => {
			sync = await createSync()
			vi.useFakeTimers()
			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "mine", note: mockNote("note-1") }]
			}
		})

		afterEach(async () => {
			sync.cancel()
			vi.useRealTimers()
			;(AppState as unknown as { currentState: string }).currentState = "active"
			const { onlineManager } = await import("@tanstack/react-query")

			onlineManager.setOnline(true)
		})

		async function pass(): Promise<void> {
			sync.executeNow()
			await vi.advanceTimersByTimeAsync(0)
		}

		it("waits 30s, 2m, then every 10m between re-drives", async () => {
			mockNotesSetContent.mockRejectedValue(new Error("network"))

			await pass()

			expect(mockNotesSetContent).toHaveBeenCalledTimes(1)

			await vi.advanceTimersByTimeAsync(29_999)
			expect(mockNotesSetContent).toHaveBeenCalledTimes(1)
			await vi.advanceTimersByTimeAsync(1)
			expect(mockNotesSetContent).toHaveBeenCalledTimes(2)

			await vi.advanceTimersByTimeAsync(119_999)
			expect(mockNotesSetContent).toHaveBeenCalledTimes(2)
			await vi.advanceTimersByTimeAsync(1)
			expect(mockNotesSetContent).toHaveBeenCalledTimes(3)

			await vi.advanceTimersByTimeAsync(599_999)
			expect(mockNotesSetContent).toHaveBeenCalledTimes(3)
			await vi.advanceTimersByTimeAsync(1)
			expect(mockNotesSetContent).toHaveBeenCalledTimes(4)

			await vi.advanceTimersByTimeAsync(600_000)
			expect(mockNotesSetContent).toHaveBeenCalledTimes(5)
			// One timer for the whole sync.
			expect(vi.getTimerCount()).toBe(1)
		})

		it("goes back to 30s after any push lands, and stops once nothing failed", async () => {
			mockNotesSetContent.mockImplementation(({ note }: { note: { uuid: string } }) =>
				note.uuid === "note-1" ? Promise.reject(new Error("network")) : Promise.resolve({ editedTimestamp: BigInt(0) })
			)

			await pass()
			await vi.advanceTimersByTimeAsync(30_000)
			// Now at 2m. Another note's push lands meanwhile.
			notesState.inflightContent = {
				...notesState.inflightContent,
				"note-2": [{ timestamp: 1000, content: "other", note: mockNote("note-2") }]
			}
			await pass()
			mockNotesSetContent.mockClear()

			await vi.advanceTimersByTimeAsync(30_000)
			expect(mockNotesSetContent).toHaveBeenCalledTimes(1)
			expect(mockNotesSetContent).toHaveBeenCalledWith(expect.objectContaining({ content: "mine" }))

			// note-1 lands: nothing failed, no timer.
			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(0) })
			await pass()
			expect(vi.getTimerCount()).toBe(0)
		})

		it("never runs while the app is in the background", async () => {
			mockNotesSetContent.mockRejectedValue(new Error("network"))

			await pass()
			;(AppState as unknown as { currentState: string }).currentState = "background"
			await vi.advanceTimersByTimeAsync(30_000)

			expect(mockNotesSetContent).toHaveBeenCalledTimes(1)

			// A pass run from the background schedules nothing.
			await pass()
			expect(vi.getTimerCount()).toBe(0)
		})

		it("never runs while offline", async () => {
			const { onlineManager } = await import("@tanstack/react-query")

			mockNotesSetContent.mockRejectedValue(new Error("network"))

			await pass()
			onlineManager.setOnline(false)
			await vi.advanceTimersByTimeAsync(30_000)

			expect(mockNotesSetContent).toHaveBeenCalledTimes(1)
			expect(vi.getTimerCount()).toBe(0)
		})

		it("sets no timer when nothing failed", async () => {
			await pass()

			expect(mockNotesSetContent).toHaveBeenCalledTimes(1)
			expect(vi.getTimerCount()).toBe(0)
		})

		it("never re-drives a rejection counted toward the drop bound", async () => {
			mockNotesSetContent.mockRejectedValue(asSdkError(new Error("forbidden"), ErrorKind.Server))

			await pass()

			expect(vi.getTimerCount()).toBe(0)
		})

		it("re-drives a push the server answered with a fault of its own", async () => {
			mockNotesSetContent.mockRejectedValue(asSdkError(new Error("fault"), ErrorKind.Server, "internal_error"))

			await pass()
			await vi.advanceTimersByTimeAsync(30_000)

			expect(mockNotesSetContent).toHaveBeenCalledTimes(2)
		})

		it("is cleared when the app goes to the background, and when the sync host unmounts", async () => {
			vi.useRealTimers()

			const host = render(React.createElement(SyncHost))

			await (singletonSync as unknown as { initPromise: Promise<void> }).initPromise
			vi.useFakeTimers()
			mockNotesSetContent.mockRejectedValue(new Error("network"))

			singletonSync.executeNow()
			await vi.advanceTimersByTimeAsync(0)

			expect(vi.getTimerCount()).toBe(1)

			;(AppState as unknown as { currentState: string }).currentState = "background"
			;(AppState as unknown as { _emit: (type: string, state: string) => void })._emit("change", "background")
			await vi.advanceTimersByTimeAsync(0)

			expect(vi.getTimerCount()).toBe(0)

			;(AppState as unknown as { currentState: string }).currentState = "active"
			;(AppState as unknown as { _emit: (type: string, state: string) => void })._emit("change", "active")
			await vi.advanceTimersByTimeAsync(0)

			expect(vi.getTimerCount()).toBe(1)

			host.unmount()

			expect(vi.getTimerCount()).toBe(0)

			singletonSync.cancel()
		})

		it("is cleared on logout", async () => {
			mockNotesSetContent.mockRejectedValue(new Error("network"))

			await pass()
			expect(vi.getTimerCount()).toBe(1)

			sync.cancel()
			expect(vi.getTimerCount()).toBe(0)

			await vi.advanceTimersByTimeAsync(600_000)
			expect(mockNotesSetContent).toHaveBeenCalledTimes(1)
		})
	})

	describe("syncDebounced / executeNow", () => {
		it("cancels previous timeout on new call", async () => {
			const cancelFn = vi.fn()

			mockCreateExecutableTimeout.mockReturnValue({
				id: null,
				execute: vi.fn(),
				cancel: cancelFn
			})

			const sync = await createSync()

			sync.syncDebounced()
			sync.syncDebounced()

			expect(cancelFn).toHaveBeenCalledTimes(1)
			expect(mockCreateExecutableTimeout).toHaveBeenCalledTimes(2)
		})

		it("executeNow fires the pending sync callback", async () => {
			const executeFn = vi.fn()

			mockCreateExecutableTimeout.mockReturnValue({
				id: null,
				execute: executeFn,
				cancel: vi.fn()
			})

			const sync = await createSync()

			sync.syncDebounced()
			sync.executeNow()

			expect(executeFn).toHaveBeenCalledTimes(1)
		})

		it("executeNow falls through to a direct sync() call when no debounce is queued (reconnect path)", async () => {
			// Source comment: "Fall through to a direct sync() when no debounce is queued.
			// This catches the cold-start + offline + reconnect case."
			// When syncTimeout is null, executeNow must invoke sync() directly.
			const sync = await createSync()

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "reconnect-content", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(2000) })

			// No syncDebounced() called — syncTimeout is null.
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			// The direct sync() path must have uploaded the inflight note.
			expect(mockNotesSetContent).toHaveBeenCalledWith({
				note: mockNote("note-1"),
				content: "reconnect-content",
				signal: expect.any(AbortSignal),
				contentHash: hashNoteContent("reconnect-content")
			})
			// And cleaned it from the store after success.
			expect(notesState.inflightContent["note-1"]).toBeUndefined()
		})

		it("cancel() aborts the signal that is already threaded into setContent", async () => {
			const sync = await createSync()
			let observedSignal: AbortSignal | undefined

			mockNotesSetContent.mockImplementation(async ({ signal }: { signal: AbortSignal }) => {
				observedSignal = signal
				sync.cancel()

				return { editedTimestamp: BigInt(2000) }
			})

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "hello", note: mockNote("note-1") }]
			}

			mockCreateExecutableTimeout.mockImplementation((cb: () => void) => ({
				id: null,
				execute: vi.fn(() => cb()),
				cancel: vi.fn()
			}))

			sync.syncDebounced()
			sync.executeNow()

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(observedSignal).toBeDefined()
			expect(observedSignal?.aborted).toBe(true)
		})
	})

	describe("SyncHost component", () => {
		it("registers an AppState change listener on mount", () => {
			// SyncHost's useEffect wires AppState.addEventListener("change", ...)
			const addEventListenerSpy = vi.spyOn(AppState, "addEventListener")

			const { unmount } = render(React.createElement(SyncHost))

			expect(addEventListenerSpy).toHaveBeenCalledWith("change", expect.any(Function))

			unmount()
			addEventListenerSpy.mockRestore()
		})

		it("calls executeNow when AppState transitions to active", async () => {
			const appStateEmitter = AppState as unknown as { _emit: (type: string, state: string) => void }

			// Mount SyncHost so its useEffect registers the listener.
			const { unmount } = render(React.createElement(SyncHost))

			// Prime inflight content so we can observe whether sync fired.
			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "bg-content", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(2000) })

			// Simulate foreground transition.
			appStateEmitter._emit("change", "active")

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).toHaveBeenCalled()

			unmount()
		})

		it("calls executeNow when AppState transitions to background", async () => {
			// sync.tsx:221 fires executeNow for BOTH 'background' and 'active'.
			// A regression that narrows the condition to === 'active' only would
			// be undetected without this branch.
			const appStateEmitter = AppState as unknown as { _emit: (type: string, state: string) => void }

			const { unmount } = render(React.createElement(SyncHost))

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "bg-content", note: mockNote("note-1") }]
			}

			mockNotesSetContent.mockResolvedValue({ editedTimestamp: BigInt(2000) })

			// Simulate the app moving to the background (e.g. user pressing home).
			appStateEmitter._emit("change", "background")

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).toHaveBeenCalled()

			unmount()
		})

		it("does not call executeNow for unhandled AppState transitions (e.g. inactive)", async () => {
			// Only 'active' and 'background' are handled; other states (e.g. 'inactive')
			// must not trigger a sync.
			const appStateEmitter = AppState as unknown as { _emit: (type: string, state: string) => void }

			const { unmount } = render(React.createElement(SyncHost))

			notesState.inflightContent = {
				"note-1": [{ timestamp: 1000, content: "inactive-content", note: mockNote("note-1") }]
			}

			appStateEmitter._emit("change", "inactive")

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(mockNotesSetContent).not.toHaveBeenCalled()

			unmount()
		})

		it("removes AppState listener on unmount", () => {
			const removeListenerSpy = vi.fn()

			vi.mocked(AppState.addEventListener).mockReturnValueOnce({ remove: removeListenerSpy })

			const { unmount } = render(React.createElement(SyncHost))

			unmount()

			expect(removeListenerSpy).toHaveBeenCalledTimes(1)
		})
	})
})
