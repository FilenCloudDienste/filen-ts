import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Remote } from "comlink"
import type { AnyDirWithContext, Dir, DirsAndFiles, ParentUuid, SocketEvent, StringifiedClient, UuidStr } from "@filen/sdk-rs"
import type { SdkWorkerApi } from "@/workers/sdk.worker"
import { DIRECTORY_NOT_FOUND_PREFIX } from "@/lib/sdk/errors"

// A photos root walked right after a directory was trashed: the trash flags what it held only later, so the walk
// first reads whether the root went with it.

const { exposed, fakeClient } = vi.hoisted(() => ({
	exposed: new Map<"api", unknown>(),
	fakeClient: {
		root: vi.fn(() => ({ uuid: "00000000-0000-4000-8000-000000000000" })),
		listDirRecursive: vi.fn<(dir: AnyDirWithContext, cb: unknown) => Promise<DirsAndFiles>>(),
		addEventListener: vi.fn<(callback: (event: SocketEvent) => void, types: null) => Promise<{ free: () => void }>>(),
		getDirOptional: vi.fn<(uuid: UuidStr) => Promise<Dir | undefined>>(),
		free: vi.fn()
	}
}))

vi.mock("@filen/sdk-rs", () => ({
	default: vi.fn(),
	initThreadPool: vi.fn(),
	UnauthClient: { from_config: () => ({ free: vi.fn(), fromStringified: () => fakeClient }) }
}))

vi.mock("comlink", () => ({
	expose: (api: unknown) => {
		exposed.set("api", api)
	},
	proxy: (value: unknown) => value,
	transfer: (value: unknown) => value
}))

await import("@/workers/sdk.worker")

const api = exposed.get("api") as Remote<SdkWorkerApi>
const DRIVE_ROOT: UuidStr = "00000000-0000-4000-8000-000000000000"

let parents: Map<UuidStr, ParentUuid>
let media: UuidStr
let photos: UuidStr

function dir(uuid: UuidStr, parent: ParentUuid): Dir {
	return { uuid, parent, color: "default", timestamp: 1n, favorited: false, meta: { type: "decoded", data: { name: "Dir" } } }
}

beforeEach(async () => {
	vi.clearAllMocks()
	await api.injectClient("session" as unknown as StringifiedClient)

	// The drive root holds media, which holds the photos root.
	media = crypto.randomUUID()
	photos = crypto.randomUUID()
	parents = new Map<UuidStr, ParentUuid>([
		[media, DRIVE_ROOT],
		[photos, media]
	])
	fakeClient.listDirRecursive.mockResolvedValue({ dirs: [], files: [] })
	fakeClient.getDirOptional.mockImplementation(uuid => {
		const parent = parents.get(uuid)

		return Promise.resolve(parent === undefined ? undefined : dir(uuid, parent))
	})
	fakeClient.addEventListener.mockResolvedValue({ free: vi.fn() })
	await api.subscribeToSocket(() => undefined)

	// The root's first walk caches it, and the event ends that walk's reuse.
	await api.listPhotosRecursive(photos)
	fakeClient.addEventListener.mock.calls[0]?.[0]({
		type: "drive",
		driveMessageId: 1n,
		inner: { type: "folderTrash", parent: DRIVE_ROOT, uuid: media }
	})
	vi.clearAllMocks()
})

describe("listPhotosRecursive after a directory was trashed", () => {
	it("reports a root under it as not found, without listing what the server still shows", async () => {
		parents.set(media, "trash")

		await expect(api.listPhotosRecursive(photos, [media])).rejects.toMatchObject({
			species: "plain",
			message: `${DIRECTORY_NOT_FOUND_PREFIX}${photos}`
		})
		expect(fakeClient.listDirRecursive).not.toHaveBeenCalled()
	})

	it("walks a root that was moved out of it before, whatever the directory cache still says", async () => {
		parents.set(media, "trash")
		parents.set(photos, DRIVE_ROOT)

		await api.listPhotosRecursive(photos, [media])

		expect(fakeClient.listDirRecursive).toHaveBeenCalledTimes(1)
	})

	it("reads the root's ancestors once: a later unrelated trash is judged from the cache", async () => {
		await api.listPhotosRecursive(photos, [crypto.randomUUID()])

		expect(fakeClient.getDirOptional).toHaveBeenCalledTimes(2)
		expect(fakeClient.listDirRecursive).toHaveBeenCalledTimes(1)

		const sibling = crypto.randomUUID()

		expect(await api.isOutsidePhotosRoot(photos, [DRIVE_ROOT], sibling)).toBe(true)
		expect(await api.isOutsidePhotosRoot(photos, [DRIVE_ROOT], media)).toBe(false)
		await api.listPhotosRecursive(photos, [sibling])

		expect(fakeClient.getDirOptional).toHaveBeenCalledTimes(2)
	})
})
