// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react"
import { QueryClientProvider, onlineManager, useQuery } from "@tanstack/react-query"
import { stringifyEnvelope } from "@filen/shared/session"

// The production client (its kv persister as every query's default), offline: a network query pauses without a
// request and shows what was restored from disk, while a query that only reads locally still runs. Only the kv
// worker api is faked, at the leader election, so the persister and restore run through their real paths.

const { fakeStore, reads, fakeApi, driveRootUuid } = vi.hoisted(() => {
	const fakeStore = new Map<string, string>()
	const reads = { count: 0 }
	const fakeApi = {
		kvGet: (key: string) => {
			reads.count++
			return Promise.resolve(fakeStore.get(key) ?? null)
		},
		kvSet: (key: string, value: string) => {
			fakeStore.set(key, value)
			return Promise.resolve()
		},
		kvDelete: (key: string) => {
			fakeStore.delete(key)
			return Promise.resolve()
		},
		kvEntriesPage: (prefix: string, after: string | null, limit: number) =>
			Promise.resolve(
				[...fakeStore.entries()]
					.filter(([k]) => k.startsWith(prefix) && (after === null || k > after))
					.sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
					.slice(0, limit)
			)
	}

	return { fakeStore, reads, fakeApi, driveRootUuid: vi.fn(() => Promise.resolve("root-uuid")) }
})

vi.mock("@/lib/storage/leader", () => ({
	acquireStorage: () => Promise.resolve({ role: "leader" as const, api: fakeApi })
}))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: { driveRootUuid } }))

import "@/lib/i18n"
import { queryClient } from "@/queries/client"
import { PERSIST_PREFIX, restorePersistedQueries } from "@/queries/persist"
import { PendingState } from "@/components/pendingState"
import { useSortPreferencesQuery } from "@/features/drive/queries/drive"
import { DRIVE_ROOT_UUID_QUERY_KEY, warmDriveRootUuid } from "@/queries/driveRoot"
import { queryClientWrapper } from "@/tests/testQueryClient"

const KEY = ["offline", "listing"] as const

// A fresh, current-buster row as the persister itself writes it.
function persistRow(queryKey: readonly unknown[], data: unknown): void {
	const queryHash = JSON.stringify(queryKey)

	fakeStore.set(
		`${PERSIST_PREFIX}-${queryHash}`,
		stringifyEnvelope({
			buster: PERSIST_PREFIX,
			queryHash,
			queryKey,
			state: { data, dataUpdatedAt: Date.now() - 60_000, status: "success" }
		})
	)
}

function Listing({ queryFn }: { queryFn: () => Promise<string> }) {
	const query = useQuery({ queryKey: KEY, queryFn, staleTime: 0 })

	return query.status === "pending" ? (
		<PendingState
			fetchStatus={query.fetchStatus}
			size="lg"
		/>
	) : (
		<span>{query.data}</span>
	)
}

function renderListing(queryFn: () => Promise<string>) {
	return render(
		<QueryClientProvider client={queryClient}>
			<Listing queryFn={queryFn} />
		</QueryClientProvider>
	)
}

beforeEach(() => {
	fakeStore.clear()
	reads.count = 0
	queryClient.clear()
})

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
})

describe("the production query client offline", () => {
	it("a query restored at boot renders its data offline and sends nothing", async () => {
		persistRow(KEY, "held listing")
		await restorePersistedQueries(queryClient)

		const queryFn = vi.fn(() => Promise.resolve("fresh listing"))

		onlineManager.setOnline(false)
		renderListing(queryFn)

		expect(screen.getByText("held listing")).toBeTruthy()
		expect(screen.queryByText("Unavailable offline")).toBeNull()
		expect(queryClient.getQueryState(KEY)?.fetchStatus).toBe("paused")
		expect(queryFn).not.toHaveBeenCalled()

		act(() => {
			onlineManager.setOnline(true)
		})

		expect(await screen.findByText("fresh listing")).toBeTruthy()
		expect(queryFn).toHaveBeenCalledTimes(1)
	})

	it("a query with no data pauses offline: Unavailable offline, no queryFn call, no disk read", async () => {
		const queryFn = vi.fn(() => Promise.resolve("fresh listing"))

		onlineManager.setOnline(false)
		renderListing(queryFn)

		expect(await screen.findByText("Unavailable offline")).toBeTruthy()
		expect(queryClient.getQueryState(KEY)?.fetchStatus).toBe("paused")
		expect(queryFn).not.toHaveBeenCalled()
		expect(reads.count).toBe(0)
	})

	it("a local query (a kv preference) still runs offline", async () => {
		onlineManager.setOnline(false)

		const view = renderHook(() => useSortPreferencesQuery(), { wrapper: queryClientWrapper(queryClient) })

		await waitFor(() => {
			expect(view.result.current.status).toBe("success")
		})
		expect(view.result.current.fetchStatus).toBe("idle")
	})

	it("boot's drive root warm-up resolves offline instead of waiting for the network", async () => {
		onlineManager.setOnline(false)

		await warmDriveRootUuid()

		expect(driveRootUuid).toHaveBeenCalledTimes(1)
		expect(queryClient.getQueryData(DRIVE_ROOT_UUID_QUERY_KEY)).toBe("root-uuid")
	})
})
