// @vitest-environment happy-dom

// A read of a listing that changed nothing keeps the listing's array, and must still renew the directory sizes the size
// sort works with: the real sort hook, size query and row sharing over a real QueryClient.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const h = vi.hoisted(() => ({ getDirSize: vi.fn() }))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/lib/time", () => ({ intlLanguage: "en-US" }))
vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))
vi.mock("@/queries/client", async () => await (await import("@/tests/mocks/queryClient")).createQueryClientMock())
vi.mock("@/lib/cache", () => ({ default: { directoryUuidToAnyNormalDir: new Map() } }))
vi.mock("@/lib/auth", () => ({ default: { getSdkClients: async () => ({ authedSdkClient: { getDirSize: h.getDirSize } }) } }))
vi.mock("@/features/offline/offline", () => ({ default: {} }))
vi.mock("@/features/drive/driveSelectors", () => ({
	isDirectoryItem: (item: { type: string }) => item.type === "directory",
	isFileItem: (item: { type: string }) => item.type === "file"
}))
vi.mock("@/features/drive/utils", () => ({ directorySizeTypeForDrivePath: () => "normal" }))

import { renderHook, cleanup, waitFor, act } from "@testing-library/react"
import { useQuery } from "@tanstack/react-query"
import { queryClient } from "@/queries/client"
import { DRIVE_ITEMS_QUERY_KEY, shareDriveListing } from "@/queries/driveRowSharing"
import { useSortedDriveItems } from "@/features/drive/hooks/useSortedDriveItems"
import { DIRECTORY_SIZE_SERVER_CACHE_MS } from "@/features/drive/queries/useDirectorySize.query"
import type { DriveItem } from "@/types"

const directory = (uuid: string) =>
	({ type: "directory", data: { uuid, size: 0n, timestamp: 1n, decryptedMeta: { name: uuid } } }) as unknown as DriveItem

const sizes = new Map<string, bigint>()

function renderScreen() {
	return renderHook(() => {
		const listing = useQuery(
			{ queryKey: [DRIVE_ITEMS_QUERY_KEY, { path: { type: "drive", uuid: null } }], queryFn: async () => [directory("a"), directory("b")] },
			queryClient
		)

		return {
			listing,
			sorted: useSortedDriveItems({
				items: listing.data,
				drivePathType: "drive",
				sort: "sizeDesc",
				keepOrder: false,
				readAt: listing.dataUpdatedAt
			})
		}
	})
}

describe("the size sort after a re-read that changed no row", () => {
	beforeEach(() => {
		queryClient.clear()
		queryClient.setQueryDefaults([DRIVE_ITEMS_QUERY_KEY], { structuralSharing: shareDriveListing })
		sizes.set("a", 10n).set("b", 5n)
		h.getDirSize.mockReset().mockImplementation(async (dir: { inner: [{ inner: [{ uuid: string }] }] }) => ({
			size: sizes.get(dir.inner[0].inner[0].uuid),
			files: 1n,
			dirs: 0n
		}))
	})

	afterEach(() => {
		cleanup()
		vi.restoreAllMocks()
	})

	it("asks again for sizes the server no longer caches, and only for those", async () => {
		const { result } = renderScreen()
		const order = () => result.current.sorted.map(item => item.data.uuid)

		await waitFor(() => expect(order()).toEqual(["a", "b"]))
		await waitFor(() => expect(queryClient.isFetching()).toBe(0))
		expect(h.getDirSize).toHaveBeenCalledTimes(2)

		const held = result.current.listing.data

		sizes.set("b", 5000n)

		await act(async () => {
			await result.current.listing.refetch()
		})

		expect(h.getDirSize).toHaveBeenCalledTimes(2)

		const later = Date.now() + DIRECTORY_SIZE_SERVER_CACHE_MS + 1

		vi.spyOn(Date, "now").mockImplementation(() => later)

		await act(async () => {
			await result.current.listing.refetch()
		})

		await waitFor(() => expect(order()).toEqual(["b", "a"]))
		expect(result.current.listing.data).toBe(held)
		expect(h.getDirSize).toHaveBeenCalledTimes(4)
	})
})
