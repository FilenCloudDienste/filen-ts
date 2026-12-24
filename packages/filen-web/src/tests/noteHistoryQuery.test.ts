// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderHook } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { Note, NoteHistory } from "@filen/sdk-rs"
import { mockNote } from "@/tests/fixtures/notes"

const { getNoteHistory, kvGet, kvSet } = vi.hoisted(() => ({
	getNoteHistory: vi.fn<(note: Note) => Promise<NoteHistory[]>>(),
	kvGet: vi.fn(() => Promise.resolve(null)),
	kvSet: vi.fn(() => Promise.resolve())
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { getNoteHistory } }))
vi.mock("@/lib/storage/leader", () => ({ acquireStorage: () => Promise.resolve({ role: "leader" as const, api: { kvGet, kvSet } }) }))

import { persister } from "@/queries/persist"
import { QUERY_DEFAULTS } from "@/queries/clientDefaults"
import { queryClientWrapper } from "@/tests/testQueryClient"
import { noteHistoryQueryKey, useNoteHistoryQuery } from "@/features/notes/queries/noteHistory"

const NOTE = mockNote()
const HISTORY: NoteHistory[] = [{ id: 1n, content: "old version", preview: "old", editedTimestamp: 1n, editorId: 7n, noteType: "text" }]

beforeEach(() => {
	vi.useFakeTimers()
	getNoteHistory.mockResolvedValue(HISTORY)
})

afterEach(() => {
	vi.useRealTimers()
	vi.clearAllMocks()
})

describe("useNoteHistoryQuery", () => {
	it("keeps the versions off disk and out of memory soon after the dialog closes", async () => {
		// The production defaults, persister included.
		const client = new QueryClient({ defaultOptions: { queries: { ...QUERY_DEFAULTS, persister: persister.persisterFn } } })
		const { result, unmount } = renderHook(() => useNoteHistoryQuery(NOTE), { wrapper: queryClientWrapper(client) })

		await vi.waitFor(() => {
			expect(result.current.data).toBe(HISTORY)
		})
		await vi.advanceTimersByTimeAsync(1000)

		expect(kvGet).not.toHaveBeenCalled()
		expect(kvSet).not.toHaveBeenCalled()

		unmount()
		await vi.advanceTimersByTimeAsync(1000)
		expect(client.getQueryData(noteHistoryQueryKey(NOTE.uuid))).toBe(HISTORY)

		await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
		expect(client.getQueryState(noteHistoryQueryKey(NOTE.uuid))).toBeUndefined()
	})
})
