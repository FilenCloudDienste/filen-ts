// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryObserver, type Query } from "@tanstack/react-query"
import type { Dir, File, NormalDirsAndFiles, SocketEvent, UuidStr } from "@filen/sdk-rs"
import { testUuid } from "@/tests/support/uuid"

// A photos listing changed in place reaches disk: the persister writes its row only after a walk, so without this
// a reload shows the photos of the last walk until the next one is through, and offline for good. Serializing a
// large library blocks the main thread, so it is written once its changes pause, or when the page is hidden.

const hooks = vi.hoisted(() => ({
	persisted: [] as { query: Query; uuids: string[] }[],
	signOut: false,
	listPhotosRecursive: vi.fn<() => Promise<NormalDirsAndFiles>>()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { listPhotosRecursive: hooks.listPhotosRecursive } }))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("@/queries/persist", () => ({
	persister: {
		persistQuery: (query: Query) => {
			hooks.persisted.push({
				query,
				uuids: (query.state.data as { photos: { data: { uuid: string } }[] }).photos.map(photo => photo.data.uuid)
			})

			return Promise.resolve()
		}
	},
	removeQueriesAndPersisted: (
		client: { removeQueries: (filters: { queryKey: readonly unknown[] }) => void },
		queryKey: readonly unknown[]
	) => {
		client.removeQueries({ queryKey })
	}
}))
vi.mock("@/lib/signOutPending", () => ({ readSignOutPending: () => hooks.signOut }))

const { queryClient } = await import("@/queries/client")
const { forgetPhotosListings, photosListingQueryOptions, photosListingQueryUpdate } = await import("@/features/photos/queries/photos")
const { handleDriveEvent } = await import("@/features/drive/lib/socketHandlers")
const { socketAuthenticated } = await import("@/lib/sdk/socketSession")

const PHOTO = testUuid("photo")
const OTHER = testUuid("other")

let rootCounter = 0
let root: UuidStr

function file(uuid: UuidStr, name = "photo.jpg"): File {
	return {
		uuid,
		stableUUID: undefined,
		parent: root,
		size: 1n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: { type: "decoded", data: { name, mime: "image/jpeg", modified: 1_700_000_000_000n, size: 1n, key: "k", version: 2 } }
	}
}

function fire(inner: Extract<SocketEvent, { type: "drive" }>["inner"]): void {
	handleDriveEvent({ type: "drive", inner, driveMessageId: 0n })
}

function trash(uuid: UuidStr): void {
	fire({ type: "fileTrash", uuid, stableUUID: uuid, newUUID: undefined })
}

function setVisibility(state: DocumentVisibilityState): void {
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state })
	document.dispatchEvent(new Event("visibilitychange"))
}

// Mounts the root's listing and lets its walk land; returns the unmount.
async function mountRead(): Promise<() => void> {
	const unmount = new QueryObserver(queryClient, photosListingQueryOptions(root)).subscribe(() => undefined)

	await vi.advanceTimersByTimeAsync(0)
	expect(hooks.listPhotosRecursive).toHaveBeenCalledTimes(1)

	return unmount
}

// Past the window changes collect in, and the pause after them.
async function pause(): Promise<void> {
	await vi.advanceTimersByTimeAsync(60_000)
}

beforeEach(() => {
	vi.useFakeTimers()
	hooks.persisted = []
	hooks.signOut = false
	queryClient.clear()
	socketAuthenticated()

	rootCounter++
	root = testUuid(`root${String(rootCounter)}`)
	hooks.listPhotosRecursive.mockReset()
	hooks.listPhotosRecursive.mockImplementation(() => Promise.resolve({ dirs: [] as Dir[], files: [file(PHOTO), file(OTHER)] }))
})

afterEach(async () => {
	await pause()
	vi.useRealTimers()
})

describe("a photos listing changed in place", () => {
	it("is written once arrivals pause, however many came", async () => {
		await mountRead()

		for (let i = 0; i < 20; i++) {
			fire({ type: "fileNew", file: file(testUuid(`arrival${String(i)}`), `arrival${String(i)}.jpg`) })
			await vi.advanceTimersByTimeAsync(1_000)
		}

		expect(hooks.persisted).toEqual([])
		await pause()

		expect(hooks.persisted).toHaveLength(1)
		expect(hooks.persisted[0]?.uuids).toHaveLength(22)
		expect(hooks.listPhotosRecursive).toHaveBeenCalledTimes(1)
	})

	it("is written after removals while unmounted", async () => {
		const unmount = await mountRead()

		unmount()
		trash(PHOTO)
		await pause()

		expect(hooks.persisted.map(write => write.uuids)).toEqual([[OTHER]])
	})

	it("is written after a rename, but not after one that changes nothing", async () => {
		await mountRead()

		const meta = file(PHOTO, "renamed.jpg").meta

		fire({ type: "fileMetadataChanged", uuid: PHOTO, metadata: meta })
		await pause()
		expect(hooks.persisted).toHaveLength(1)

		fire({ type: "fileMetadataChanged", uuid: PHOTO, metadata: meta })
		await pause()
		expect(hooks.persisted).toHaveLength(1)
	})

	it("is still written when a favorite or a change from the grid follows before the pause", async () => {
		await mountRead()

		trash(PHOTO)
		fire({ type: "itemFavorite", item: { type: "file", ...file(OTHER), favorited: true } })
		await pause()
		expect(hooks.persisted.map(write => write.uuids)).toEqual([[OTHER]])

		photosListingQueryUpdate(root, () => [])
		await pause()
		expect(hooks.persisted.map(write => write.uuids)).toEqual([[OTHER], []])
	})

	it("is written at once when the page is hidden or left", async () => {
		await mountRead()

		trash(PHOTO)
		setVisibility("hidden")
		expect(hooks.persisted.map(write => write.uuids)).toEqual([[OTHER]])
		setVisibility("visible")

		photosListingQueryUpdate(root, () => [])
		window.dispatchEvent(new Event("pagehide"))
		expect(hooks.persisted).toHaveLength(2)

		await pause()
		expect(hooks.persisted).toHaveLength(2)
	})

	it("is not written once a sign-out started, nor once its root was removed", async () => {
		await mountRead()

		trash(PHOTO)
		hooks.signOut = true
		setVisibility("hidden")
		await pause()
		setVisibility("visible")
		expect(hooks.persisted).toEqual([])

		hooks.signOut = false
		trash(OTHER)
		forgetPhotosListings([root])
		await pause()
		expect(hooks.persisted).toEqual([])
	})
})
