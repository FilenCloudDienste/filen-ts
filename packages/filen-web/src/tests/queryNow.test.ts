import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { onlineManager } from "@tanstack/react-query"

// An imperative network read answers now: held data, a fetch online, or an offline rejection at once. Never a wait
// paused until the connection returns, which would hang the awaiting action and any lock it holds.

const { sdk } = vi.hoisted(() => ({
	sdk: {
		directoryRootChain: vi.fn(() => Promise.resolve(null)),
		getItemPath: vi.fn(() => Promise.resolve(null)),
		listChats: vi.fn(() => Promise.resolve([]))
	}
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: sdk }))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))

import { queryClient } from "@/queries/client"
import { OFFLINE_QUERY_ERROR, queryNow } from "@/queries/queryNow"
import { isNetworkClassError } from "@/lib/sdk/retry"
import { asErrorDTO } from "@/lib/sdk/errors"
import { readDriveListing } from "@/features/assistant/tools/entities"
import { checkDirectoryRoot } from "@/lib/directoryRoots"
import { defaultRevealDeps, resolveContainingDirectoryTarget } from "@/features/drive/lib/reveal"
import { refetchChatsAndMessages } from "@/features/chats/lib/refetchChatsAndMessages"
import { narrowItem } from "@/features/drive/lib/item"
import { testUuid } from "@/tests/support/uuid"

const KEY = ["queryNow", "probe"] as const

function isOffline(error: unknown): boolean {
	return error instanceof Error && asErrorDTO(error) === OFFLINE_QUERY_ERROR
}

beforeEach(() => {
	queryClient.clear()
	vi.clearAllMocks()
})

afterEach(() => {
	onlineManager.setOnline(true)
})

describe("queryNow", () => {
	it("online, behaves as query(): fetches and caches", async () => {
		const queryFn = vi.fn(() => Promise.resolve("fresh"))

		await expect(queryNow({ queryKey: KEY, queryFn })).resolves.toBe("fresh")
		expect(queryFn).toHaveBeenCalledTimes(1)
		expect(queryClient.getQueryData(KEY)).toBe("fresh")
	})

	it("offline, answers from held data query() would return without fetching", async () => {
		queryClient.setQueryData(KEY, "held")
		onlineManager.setOnline(false)

		const queryFn = vi.fn(() => Promise.resolve("fresh"))

		await expect(queryNow({ queryKey: KEY, queryFn, staleTime: Infinity })).resolves.toBe("held")
		expect(queryFn).not.toHaveBeenCalled()
	})

	it("offline with nothing held, or only stale data, rejects at once with a network-class error", async () => {
		onlineManager.setOnline(false)

		const queryFn = vi.fn(() => Promise.resolve("fresh"))

		await expect(queryNow({ queryKey: KEY, queryFn })).rejects.toSatisfy(isOffline)
		expect(isNetworkClassError(OFFLINE_QUERY_ERROR)).toBe(true)

		queryClient.setQueryData(KEY, "stale")

		await expect(queryNow({ queryKey: KEY, queryFn, staleTime: 0 })).rejects.toSatisfy(isOffline)
		expect(queryFn).not.toHaveBeenCalled()
	})

	it("offline, a local query (networkMode always) still runs", async () => {
		onlineManager.setOnline(false)

		await expect(queryNow({ queryKey: KEY, queryFn: () => Promise.resolve("local"), networkMode: "always" })).resolves.toBe("local")
	})
})

describe("imperative reads offline reject fast instead of waiting", () => {
	const file = narrowItem({
		uuid: testUuid("file"),
		stableUUID: undefined,
		parent: testUuid("dir"),
		size: 1n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name: "a.txt", mime: "text/plain", modified: 0n, size: 1n, key: "k", version: 2 } }
	})

	it("an assistant tool's listing read", async () => {
		onlineManager.setOnline(false)

		await expect(readDriveListing(testUuid("dir"))).rejects.toSatisfy(isOffline)
	})

	it("a directory dialog's root check", async () => {
		onlineManager.setOnline(false)

		await expect(checkDirectoryRoot({ uuid: testUuid("dir"), ownDrive: true, roots: [] })).rejects.toSatisfy(isOffline)
		expect(sdk.directoryRootChain).not.toHaveBeenCalled()
	})

	it("open containing directory", async () => {
		onlineManager.setOnline(false)

		const outcome = await resolveContainingDirectoryTarget(defaultRevealDeps, file)

		expect(outcome.status).toBe("error")
		expect(outcome.status === "error" ? isNetworkClassError(outcome.dto) : false).toBe(true)
		expect(sdk.getItemPath).not.toHaveBeenCalled()
	})

	it("the background chats resync settles and releases its mutex", async () => {
		onlineManager.setOnline(false)

		await refetchChatsAndMessages()
		await refetchChatsAndMessages()

		expect(sdk.listChats).not.toHaveBeenCalled()
	})
})
