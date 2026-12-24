// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import type { Dir } from "@filen/sdk-rs"
import type { DirectoryRouteState } from "@/features/drive/lib/directoryRoute"
import { testUuid } from "@/tests/support/uuid"
import { mockDir } from "@/tests/fixtures/sdk"

const { resolveDirectoryRoute, restoreDirectory, kvGet, kvSet } = vi.hoisted(() => ({
	resolveDirectoryRoute: vi.fn<(path: string[], fresh: boolean) => Promise<DirectoryRouteState>>(),
	restoreDirectory: vi.fn<(dir: Dir) => Promise<Dir>>(),
	kvGet: vi.fn(() => Promise.resolve(null)),
	kvSet: vi.fn(() => Promise.resolve())
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { resolveDirectoryRoute, restoreDirectory } }))
vi.mock("@/lib/storage/leader", () => ({ acquireStorage: () => Promise.resolve({ role: "leader" as const, api: { kvGet, kvSet } }) }))
vi.mock("@/queries/client", async () => {
	const { QueryClient } = await import("@tanstack/react-query")
	const { QUERY_DEFAULTS } = await import("@/queries/clientDefaults")
	const { persister } = await import("@/queries/persist")

	// The production defaults, persister included; nothing is collected mid-test.
	return {
		queryClient: new QueryClient({
			defaultOptions: { queries: { ...QUERY_DEFAULTS, gcTime: Infinity, persister: persister.persisterFn } }
		})
	}
})

import { queryClient } from "@/queries/client"
import { queryClientWrapper } from "@/tests/testQueryClient"
import { narrowItem } from "@/features/drive/lib/item"
import { restoreItems } from "@/features/drive/lib/actions"
import { useDirectoryRoute } from "@/features/drive/hooks/useDirectoryRoute"

const A = testUuid("a")
const B = testUuid("b")
const C = testUuid("c")
const TRASHED = mockDir({ uuid: B, parent: "trash" })

function open(path: string[]) {
	return renderHook(() => useDirectoryRoute("drive", path, false), { wrapper: queryClientWrapper(queryClient) })
}

async function settle(ms = 0): Promise<void> {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms)
	})
}

beforeEach(() => {
	vi.useFakeTimers()
	queryClient.clear()
	restoreDirectory.mockResolvedValue(mockDir({ uuid: B, parent: A }))
})

afterEach(() => {
	cleanup()
	vi.useRealTimers()
	vi.clearAllMocks()
})

describe("useDirectoryRoute", () => {
	it("keeps its verdict off disk", async () => {
		resolveDirectoryRoute.mockResolvedValue({ kind: "trashed", dir: TRASHED })

		const { result } = open([A, B])

		await settle(1000)

		expect(result.current).toEqual({ kind: "trashed", dir: TRASHED })
		expect(kvGet).not.toHaveBeenCalled()
		expect(kvSet).not.toHaveBeenCalled()
	})

	it("asks once for a chain that holds", async () => {
		resolveDirectoryRoute.mockResolvedValue({ kind: "ok" })

		const first = open([A, B])

		await settle()
		first.unmount()

		const second = open([A, B])

		await settle()

		expect(second.result.current).toEqual({ kind: "ok" })
		expect(resolveDirectoryRoute).toHaveBeenCalledOnce()
	})

	it("asks again on the next visit for a directory that was in the trash", async () => {
		resolveDirectoryRoute.mockResolvedValueOnce({ kind: "trashed", dir: TRASHED })

		const first = open([A, B])

		await settle()
		first.unmount()
		resolveDirectoryRoute.mockResolvedValue({ kind: "ok" })

		const second = open([A, B])

		await settle()

		expect(second.result.current).toEqual({ kind: "ok" })
	})

	// The Trash page, and a restore made on another device, which ends in the same patch.
	it("asks again, once, when directories are restored while the page is open", async () => {
		resolveDirectoryRoute.mockResolvedValueOnce({ kind: "trashed", dir: TRASHED })

		const { result } = open([A, B])

		await settle()
		resolveDirectoryRoute.mockResolvedValue({ kind: "ok" })
		await act(async () => {
			await restoreItems([narrowItem(TRASHED), narrowItem(mockDir({ uuid: C, parent: "trash" }))])
		})
		await settle(1000)

		expect(result.current).toEqual({ kind: "ok" })
		expect(resolveDirectoryRoute).toHaveBeenCalledTimes(2)
	})

	it("keeps saying that a directory is in the trash when asking again fails", async () => {
		resolveDirectoryRoute.mockResolvedValueOnce({ kind: "trashed", dir: TRASHED })

		const first = open([A, B])

		await settle()
		first.unmount()
		resolveDirectoryRoute.mockRejectedValue(new Error("offline"))

		const second = open([A, B])

		await settle()

		expect(resolveDirectoryRoute).toHaveBeenCalledTimes(2)
		expect(second.result.current).toEqual({ kind: "trashed", dir: TRASHED })
	})

	it("reports nothing when the check fails", async () => {
		resolveDirectoryRoute.mockRejectedValue(new Error("offline"))

		const { result } = open([A, B])

		await settle()

		expect(result.current).toBeNull()
	})

	it("never hands out a held corrected chain before it is asked again: the directory may have moved back", async () => {
		resolveDirectoryRoute.mockResolvedValueOnce({ kind: "moved", path: [C, B] })

		const first = open([A, B])

		await settle()
		expect(first.result.current).toEqual({ kind: "moved", path: [C, B] })
		first.unmount()
		resolveDirectoryRoute.mockResolvedValue({ kind: "ok" })

		const second = open([A, B])

		expect(second.result.current).toBeUndefined()

		await settle()

		expect(second.result.current).toEqual({ kind: "ok" })
	})
})
