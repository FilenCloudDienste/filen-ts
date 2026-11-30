import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { onlineManager } from "@tanstack/react-query"

// An imperative network read answers now: a fetch online; offline, held data however stale, or a rejection at once
// when nothing is held. Never a wait paused until the connection returns, which would hang the awaiting action and
// any lock it holds.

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
import {
	driveListingQueryKey,
	directorySizeQueryKey,
	directorySizeQueryOptions,
	itemInfoQueryKey,
	itemPathQueryKey
} from "@/features/drive/queries/drive"
import { takenNamesInDirectory } from "@/features/drive/lib/nameTaken"
import { NOTES_QUERY_KEY, notesQueryRead } from "@/features/notes/queries/notes"
import { CONTACTS_QUERY_KEY, contactsQueryRead } from "@/features/contacts/queries/contacts"
import { CHATS_QUERY_KEY, chatsQueryFetch } from "@/features/chats/queries/chats"
import { itemPath } from "@/features/assistant/tools/drive"
import { mockChat, mockDirItem } from "@/tests/fixtures/sdk"
import { testUuid } from "@/tests/support/uuid"

const KEY = ["queryNow", "probe"] as const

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

	it("offline with nothing held, rejects at once with a network-class error", async () => {
		onlineManager.setOnline(false)

		const queryFn = vi.fn(() => Promise.resolve("fresh"))

		await expect(queryNow({ queryKey: KEY, queryFn })).rejects.toSatisfy(isOffline)
		expect(isNetworkClassError(OFFLINE_QUERY_ERROR)).toBe(true)
		expect(queryFn).not.toHaveBeenCalled()
	})

	it("offline, answers from held stale data with select applied and starts no fetch", async () => {
		queryClient.setQueryData(KEY, "stale", { updatedAt: 0 })
		onlineManager.setOnline(false)

		const queryFn = vi.fn(() => Promise.resolve("fresh"))

		await expect(queryNow({ queryKey: KEY, queryFn, staleTime: 0 })).resolves.toBe("stale")
		await expect(queryNow({ queryKey: KEY, queryFn, staleTime: 0, select: data => `${data}!` })).resolves.toBe("stale!")
		expect(queryFn).not.toHaveBeenCalled()
		expect(queryClient.getQueryState(KEY)?.fetchStatus).toBe("idle")
	})

	it("offline, answers from held invalidated data", async () => {
		queryClient.setQueryData(KEY, "held")
		await queryClient.invalidateQueries({ queryKey: KEY })
		onlineManager.setOnline(false)

		const queryFn = vi.fn(() => Promise.resolve("fresh"))

		await expect(queryNow({ queryKey: KEY, queryFn, staleTime: Infinity })).resolves.toBe("held")
		expect(queryFn).not.toHaveBeenCalled()
	})

	it("offline, a read opting out of held data rejects at once even with data held", async () => {
		queryClient.setQueryData(KEY, "held")
		onlineManager.setOnline(false)

		const queryFn = vi.fn(() => Promise.resolve("fresh"))

		await expect(queryNow({ queryKey: KEY, queryFn, staleTime: Infinity }, { useHeldOffline: false })).rejects.toSatisfy(isOffline)
		expect(queryFn).not.toHaveBeenCalled()
	})

	it("online, a stale read fetches as query() does", async () => {
		queryClient.setQueryData(KEY, "stale", { updatedAt: 0 })

		const queryFn = vi.fn(() => Promise.resolve("fresh"))

		await expect(queryNow({ queryKey: KEY, queryFn, staleTime: 0 })).resolves.toBe("fresh")
		expect(queryFn).toHaveBeenCalledTimes(1)
	})

	it("offline, a local query (networkMode always) still runs", async () => {
		onlineManager.setOnline(false)

		await expect(queryNow({ queryKey: KEY, queryFn: () => Promise.resolve("local"), networkMode: "always" })).resolves.toBe("local")
	})
})

describe("imperative reads offline with nothing held reject fast instead of waiting", () => {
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

// Rows restored from disk at boot are stale by time; every one below is too, so query() would fetch.
describe("imperative reads offline answer from held stale data", () => {
	const dir = mockDirItem({ uuid: testUuid("held-dir") })

	beforeEach(() => {
		onlineManager.setOnline(false)
	})

	it("a drive listing", async () => {
		const held = [dir]
		queryClient.setQueryData(driveListingQueryKey({ variant: "drive", uuid: testUuid("dir") }), held, { updatedAt: 0 })

		await expect(readDriveListing(testUuid("dir"))).resolves.toBe(held)
	})

	it("a directory's taken names", async () => {
		queryClient.setQueryData(driveListingQueryKey({ variant: "drive", uuid: testUuid("dir") }), [dir], { updatedAt: 0 })

		const taken = await takenNamesInDirectory(testUuid("dir"))

		expect(taken.size).toBe(1)
	})

	it("the notes list", async () => {
		const held: Awaited<ReturnType<typeof notesQueryRead>> = []
		queryClient.setQueryData(NOTES_QUERY_KEY, held, { updatedAt: 0 })

		await expect(notesQueryRead()).resolves.toBe(held)
	})

	it("the contacts lists", async () => {
		const held = { contacts: [], blocked: [] }
		queryClient.setQueryData(CONTACTS_QUERY_KEY, held, { updatedAt: 0 })

		await expect(contactsQueryRead()).resolves.toBe(held)
	})

	it("the chats list", async () => {
		const held = [mockChat({ uuid: testUuid("chat") })]
		queryClient.setQueryData(CHATS_QUERY_KEY, held, { updatedAt: 0 })

		await expect(chatsQueryFetch()).resolves.toBe(held)
		expect(sdk.listChats).not.toHaveBeenCalled()
	})

	it("an item's info", async () => {
		queryClient.setQueryData(itemInfoQueryKey(file.data.uuid), { path: "/a.txt", ancestors: [] }, { updatedAt: 0 })

		await expect(itemPath(file)).resolves.toBe("/a.txt")
		expect(sdk.getItemPath).not.toHaveBeenCalled()
	})

	it("a directory's size", async () => {
		const held = { size: 5n, files: 1n, dirs: 0n }
		queryClient.setQueryData(directorySizeQueryKey(dir.data.uuid), held, { updatedAt: 0 })

		await expect(queryNow(directorySizeQueryOptions(dir))).resolves.toBe(held)
	})

	it("except open containing directory, which never navigates a held ancestor chain", async () => {
		queryClient.setQueryData(itemPathQueryKey(file.data.uuid), { ancestors: [] }, { updatedAt: 0 })

		const outcome = await resolveContainingDirectoryTarget(defaultRevealDeps, file)

		expect(outcome.status === "error" ? isNetworkClassError(outcome.dto) : false).toBe(true)
		expect(sdk.getItemPath).not.toHaveBeenCalled()
	})
})
