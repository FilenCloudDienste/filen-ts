// @vitest-environment happy-dom

// A version restored while the history is being read, against a real QueryClient with the SDK boundary spied.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const sdk = vi.hoisted(() => ({
	getNoteHistory: vi.fn(),
	restoreNoteFromHistory: vi.fn()
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/auth", () => ({ default: { getSdkClients: async () => ({ authedSdkClient: sdk }), currentUserId: () => 7n } }))
vi.mock("@/queries/client", async () => await (await import("@/tests/mocks/queryClient")).createQueryClientMock())
vi.mock("@/features/notes/components/sync", () => ({ sync: { discardInflight: async () => true } }))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@filen/sdk-rs", () => ({ NoteType: { Text: "text", Md: "md", Code: "code", Rich: "rich", Checklist: "checklist" } }))
vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

import { type ReactNode } from "react"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import queryClient from "@/queries/client"
import { notesQueryUpdate } from "@/features/notes/queries/useNotesQuery"
import useNoteHistoryQuery, { noteHistoryQueryKey } from "@/features/notes/queries/useNoteHistory.query"
import { restoreFromHistory } from "@/features/notes/notesLifecycle"
import { makeNote, makeSdkNote } from "@/tests/fixtures/notes"
import { type NoteHistory } from "@/types"

const NOW = 9000
const note = makeNote({ uuid: "note-a", editedTimestamp: 5000n })
const version = (id: bigint, editedTimestamp: bigint) => ({ id, editedTimestamp, editorId: 1n, content: `v${id}` }) as unknown as NoteHistory
const old = version(1n, 3000n)
const newest = version(2n, 5000n)

// Opens the history over its cached rows, restores the old version while the open's read is pending, then lands that read.
async function restoreDuringRead(snapshot: NoteHistory[]) {
	const { promise, resolve } = Promise.withResolvers<NoteHistory[]>()

	notesQueryUpdate({ updater: [note] })
	queryClient.setQueryData(noteHistoryQueryKey({ uuid: note.uuid }), [old, newest])
	sdk.getNoteHistory.mockReturnValueOnce(promise)
	sdk.restoreNoteFromHistory.mockResolvedValueOnce(makeSdkNote(note.uuid, { editedTimestamp: 3000n }))

	const { result } = renderHook(() => useNoteHistoryQuery({ uuid: note.uuid }), {
		wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	})

	await waitFor(() => expect(sdk.getNoteHistory).toHaveBeenCalledOnce())
	await act(async () => {
		await restoreFromHistory({ note, history: old })
	})
	await act(async () => resolve(snapshot))
	await waitFor(() => expect(result.current.isFetching).toBe(false))

	expect(sdk.getNoteHistory).toHaveBeenCalledOnce()

	return result.current.data
}

beforeEach(() => {
	vi.resetAllMocks()
	vi.spyOn(Date, "now").mockReturnValue(NOW)
	queryClient.clear()
})

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

describe("a history read that lands after a restore made meanwhile", () => {
	it("keeps the restored version on top when it was taken before the restore", async () => {
		expect(await restoreDuringRead([old, newest])).toEqual([{ ...old, editedTimestamp: 9000n, editorId: 7n }, newest])
	})

	it("ranks it above a version the cached history did not hold yet", async () => {
		const unseen = version(3n, 9500n)

		expect(await restoreDuringRead([old, newest, unseen])).toEqual([
			{ ...old, editedTimestamp: 9501n, editorId: 7n },
			newest,
			unseen
		])
	})

	it("keeps the server's own dates when it was taken after the restore", async () => {
		const restored = { ...old, editedTimestamp: 8000n, editorId: 7n }
		const later = version(3n, 8500n)

		expect(await restoreDuringRead([newest, restored, later])).toEqual([newest, restored, later])
	})
})

describe("a history nobody shows any more", () => {
	// Tens of MB for a long, much-edited note, while the app keeps every other query.
	it("does not stay in memory for the whole session", async () => {
		const queryKey = noteHistoryQueryKey({ uuid: note.uuid })
		const defaults = queryClient.getDefaultOptions()

		queryClient.setDefaultOptions({ queries: { ...defaults.queries, gcTime: Infinity } })

		try {
			notesQueryUpdate({ updater: [note] })
			sdk.getNoteHistory.mockResolvedValueOnce([old, newest])

			const { result, unmount } = renderHook(() => useNoteHistoryQuery({ uuid: note.uuid }), {
				wrapper: ({ children }: { children: ReactNode }) => (
					<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
				)
			})

			await waitFor(() => expect(result.current.data).toHaveLength(2))

			vi.useFakeTimers()
			unmount()
			vi.advanceTimersByTime(10 * 60 * 1000)

			expect(queryClient.getQueryData(queryKey)).toBeUndefined()
		} finally {
			vi.useRealTimers()
			queryClient.setDefaultOptions(defaults)
		}
	})
})
