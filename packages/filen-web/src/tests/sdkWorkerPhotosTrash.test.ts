import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Remote } from "comlink"
import type { AnyDirWithContext, Dir, DirsAndFiles, DriveEvent, ParentUuid, SocketEvent, StringifiedClient, UuidStr } from "@filen/sdk-rs"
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
		getItemPath: vi.fn<(item: Dir) => Promise<{ ancestors: Dir[] }>>(),
		trashDir: vi.fn<(item: Dir) => Promise<Dir>>(),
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
let emit: (event: SocketEvent) => void

function dir(uuid: UuidStr, parent: ParentUuid, name = "Dir"): Dir {
	return { uuid, parent, color: "default", timestamp: 1n, favorited: false, meta: { type: "decoded", data: { name } } }
}

function driveEvent(inner: DriveEvent): SocketEvent {
	return { type: "drive", driveMessageId: 1n, inner }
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
	fakeClient.trashDir.mockImplementation(held => Promise.resolve({ ...held, parent: "trash" }))
	// The SDK walks up from the parent of the directory it is given.
	fakeClient.getItemPath.mockImplementation(held => {
		const ancestors: Dir[] = []

		for (let uuid = held.parent as UuidStr; uuid !== DRIVE_ROOT; uuid = parents.get(uuid) as UuidStr) {
			ancestors.unshift(dir(uuid, parents.get(uuid) ?? "trash", `Name of ${uuid}`))
		}

		return Promise.resolve({ ancestors })
	})
	fakeClient.addEventListener.mockImplementation(callback => {
		emit = callback

		return Promise.resolve({ free: vi.fn() })
	})
	await api.subscribeToSocket(() => undefined)

	// The root's first walk caches it, and the event ends that walk's reuse.
	await api.listPhotosRecursive(photos)
	emit(driveEvent({ type: "folderTrash", parent: DRIVE_ROOT, uuid: media }))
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

describe("a root trashed in this tab and changed elsewhere", () => {
	it("is walked and has its path again once it is restored", async () => {
		await api.trashDirectory(dir(photos, media))
		emit(driveEvent({ type: "folderRestore", dir: dir(photos, media, "Photos") }))

		await expect(api.listPhotosRecursive(photos)).resolves.toMatchObject({ dirs: [], files: [] })
		expect(await api.directoryRootChain(photos)).toEqual([
			{ uuid: DRIVE_ROOT, name: "" },
			{ uuid: media, name: `Name of ${media}` },
			{ uuid: photos, name: "Photos" }
		])
		expect(fakeClient.getDirOptional).not.toHaveBeenCalled()
	})

	it("is asked of the server once before it is given up, when the restore's event was missed", async () => {
		await api.trashDirectory(dir(photos, media))

		await expect(api.listPhotosRecursive(photos)).resolves.toMatchObject({ dirs: [], files: [] })
		expect(await api.directoryRootChain(photos)).not.toBeNull()
		expect(fakeClient.getDirOptional).toHaveBeenCalledOnce()
	})

	it("is still not found when the server has it in the trash too", async () => {
		parents.set(photos, "trash")
		await api.trashDirectory(dir(photos, media))

		await expect(api.listPhotosRecursive(photos)).rejects.toMatchObject({ message: `${DIRECTORY_NOT_FOUND_PREFIX}${photos}` })
		expect(await api.directoryRootChain(photos)).toBeNull()
		expect(fakeClient.listDirRecursive).not.toHaveBeenCalled()
	})
})

describe("directoryRootChain after a change made elsewhere", () => {
	it("follows a move and a rename without reading the directory again", async () => {
		const other = crypto.randomUUID()

		parents.set(other, DRIVE_ROOT)
		emit(driveEvent({ type: "folderMove", dir: dir(photos, other, "Photos") }))
		emit(driveEvent({ type: "folderMetadataChanged", uuid: photos, meta: { type: "decoded", data: { name: "Pictures" } } }))

		expect((await api.directoryRootChain(photos))?.slice(1)).toEqual([
			{ uuid: other, name: `Name of ${other}` },
			{ uuid: photos, name: "Pictures" }
		])
		expect(fakeClient.getDirOptional).not.toHaveBeenCalled()
	})

	it("reads the directory again once events were missed, and only then", async () => {
		const other = crypto.randomUUID()

		parents.set(other, DRIVE_ROOT)
		parents.set(photos, other)
		emit({ type: "reconnecting" })
		emit({ type: "authSuccess" })

		expect((await api.directoryRootChain(photos))?.[1]?.uuid).toBe(other)
		await api.directoryRootChain(photos)
		expect(fakeClient.getDirOptional).toHaveBeenCalledOnce()
	})
})
