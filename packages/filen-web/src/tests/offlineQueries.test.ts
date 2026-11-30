// The Offline section's queries: local reads of the desktop app's offline store, which run offline and stay off disk,
// refreshed only by the store's own events.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { DesktopOfflineEvent, DesktopOfflineStatus } from "@filen/shared/desktop"

const { offline, listeners } = vi.hoisted(() => ({
	offline: {
		items: vi.fn(() => Promise.resolve({ ok: true, value: [] })),
		listDirectory: vi.fn((_uuid: string) => Promise.resolve({ ok: true, value: [] })),
		search: vi.fn((_query: string, _limit: number) => Promise.resolve({ ok: true, value: [] }))
	},
	listeners: new Set<(event: unknown) => void>()
}))

vi.mock("@/lib/desktop", () => ({ desktopBridge: () => ({ offline }) }))
vi.mock("@/features/offline/lib/offlineStore", () => ({
	onOfflineChanged: (listener: (event: unknown) => void) => {
		listeners.add(listener)

		return () => {
			listeners.delete(listener)
		}
	}
}))

import { noDiskPersister } from "@/queries/persist"
import {
	installOfflineQueryInvalidation,
	offlineDirectoryQueryOptions,
	offlineItemsQueryOptions,
	offlineSearchQueryOptions
} from "@/features/offline/queries/offline"

const NONE = { files: [], directories: [], roots: [] }

function status(syncing: boolean): DesktopOfflineStatus {
	return { items: 1, errors: 0, totalBytes: 0, syncing }
}

function emit(event: DesktopOfflineEvent): void {
	for (const listener of listeners) {
		listener(event)
	}
}

function changed(syncing: boolean, rows = true): DesktopOfflineEvent {
	return { t: "changed", status: status(syncing), added: { ...NONE, files: rows ? ["a"] : [] }, removed: NONE, rows }
}

afterEach(() => {
	vi.useRealTimers()
	vi.clearAllMocks()
	listeners.clear()
})

describe("offline query options", () => {
	it("offline queries run while offline and never persist", () => {
		for (const options of [offlineItemsQueryOptions(), offlineDirectoryQueryOptions("d"), offlineSearchQueryOptions("q", null)]) {
			expect(options.queryKey[0]).toBe("offline")
			expect(options.networkMode).toBe("always")
			expect(options.retry).toBe(false)
			expect(options.staleTime).toBe(Infinity)
			expect(options.persister).toBe(noDiskPersister)
		}
	})

	it("a directory level or a search term is dropped soon after its last reader; the marked items stay", () => {
		expect(offlineDirectoryQueryOptions("d").gcTime).toBe(60_000)
		expect(offlineSearchQueryOptions("q", null).gcTime).toBe(60_000)
		expect(offlineItemsQueryOptions().gcTime).toBeUndefined()
	})

	it("search queries are clamped to the host's limit", async () => {
		const client = new QueryClient()

		await client.query(offlineSearchQueryOptions("x".repeat(300), null))

		expect(offline.search).toHaveBeenCalledWith("x".repeat(255), 200, null)
	})

	it("a scoped search passes its place to the host and asks for the excluded hits on top, capped", async () => {
		const client = new QueryClient()
		const within = { root: "r", path: "a/b" }

		await client.query(offlineSearchQueryOptions("q", within, 30))
		await client.query(offlineSearchQueryOptions("q", within, 1_000))

		expect(offline.search.mock.calls).toEqual([
			["q", 230, within],
			["q", 500, within]
		])
		expect(offlineSearchQueryOptions("q", within).queryKey).not.toEqual(offlineSearchQueryOptions("q", null).queryKey)
	})

	it("a failed read throws its error", async () => {
		const client = new QueryClient()

		offline.listDirectory.mockResolvedValueOnce({ ok: false, error: { code: "unknown", message: "boom" } } as never)

		await expect(client.query(offlineDirectoryQueryOptions("d"))).rejects.toMatchObject({ dto: { message: "boom" } })
	})
})

describe("installOfflineQueryInvalidation", () => {
	let client: QueryClient
	let invalidate: ReturnType<typeof vi.spyOn>

	beforeEach(() => {
		vi.useFakeTimers()
		client = new QueryClient()
		invalidate = vi.spyOn(client, "invalidateQueries").mockResolvedValue()
	})

	it("invalidation coalesces to one per second while syncing", () => {
		const uninstall = installOfflineQueryInvalidation(client)

		for (let round = 0; round < 8; round++) {
			emit(changed(true))
			vi.advanceTimersByTime(120)
		}

		expect(invalidate).toHaveBeenCalledTimes(1)
		vi.advanceTimersByTime(1000)
		expect(invalidate).toHaveBeenCalledTimes(2)
		expect(invalidate).toHaveBeenLastCalledWith({ queryKey: ["offline"] })
		uninstall()
	})

	it("a snapshot or an idle change invalidates at once", () => {
		const uninstall = installOfflineQueryInvalidation(client)

		emit({ t: "snapshot", status: status(true), local: NONE })
		expect(invalidate).toHaveBeenCalledTimes(1)
		emit(changed(false))
		expect(invalidate).toHaveBeenCalledTimes(2)
		emit(changed(false))
		expect(invalidate).toHaveBeenCalledTimes(3)
		uninstall()
	})

	it("a change of status alone invalidates nothing", () => {
		const uninstall = installOfflineQueryInvalidation(client)

		emit(changed(false, false))
		emit(changed(true, false))
		vi.advanceTimersByTime(2000)
		expect(invalidate).not.toHaveBeenCalled()
		uninstall()
	})

	it("uninstalling drops a pending trailing invalidation", () => {
		const uninstall = installOfflineQueryInvalidation(client)

		emit(changed(true))
		emit(changed(true))
		uninstall()
		vi.advanceTimersByTime(2000)
		expect(invalidate).toHaveBeenCalledTimes(1)
		expect(listeners.size).toBe(0)
	})
})
