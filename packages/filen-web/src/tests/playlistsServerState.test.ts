import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { onlineManager } from "@tanstack/react-query"
import type { File as SdkFile, UuidStr } from "@filen/sdk-rs"
import type { Playlist, PlaylistFile } from "@filen/shared"
import { narrowItem } from "@/features/drive/lib/item"
import { ErrorWithDTO } from "@/lib/sdk/errors"
import { mockSharedFile, ownedFileItem, receiverRole, sharerRole } from "@/tests/fixtures/sdk"
import { sdkErrorDTO } from "@/tests/support/sdkError"
import { testUuid } from "@/tests/support/uuid"

// Playlist writes and track checks against a server that holds the files, across page loads (a fresh module graph
// over the same kv rows).

const DOT_FILEN_UUID = testUuid("dotfilen")
const PLAYLISTS_DIR_UUID = testUuid("playlistsdir")

const { sdk, kv } = vi.hoisted(() => ({
	sdk: {
		createDirectory: vi.fn(),
		findDirectoryUuid: vi.fn(),
		listDirectory: vi.fn(),
		downloadFileBytes: vi.fn(),
		uploadFileBytes: vi.fn(),
		getFile: vi.fn(),
		readFileBytesRange: vi.fn(),
		getLastDriveEventId: vi.fn(),
		deleteFilePermanently: vi.fn()
	},
	kv: { store: null as unknown as ReturnType<typeof import("@/tests/support/memoryKv").memoryKv> }
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: sdk }))
vi.mock("@/lib/storage/adapter", async () => {
	kv.store = (await import("@/tests/support/memoryKv")).memoryKv()

	return kv.store.kv
})
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))

interface ServerFile {
	uuid: UuidStr
	name: string
	body: string
}

let server: ServerFile[]
let uploads: Playlist[]
let driveEventId: bigint
// Track uuids v3/file does not return, and the ones whose data is still there.
let unowned: Set<string>
let readable: Set<string>
let versions: number

function put(playlist: unknown, name: string): SdkFile {
	const file: ServerFile = { uuid: testUuid(`version${String(++versions)}`), name, body: JSON.stringify(playlist) }

	server = [...server.filter(other => other.name !== name), file]
	driveEventId++

	return sdkFile(file)
}

// Another device's save.
function saveElsewhere(playlist: Playlist): SdkFile {
	return put(playlist, `${playlist.uuid}.json`)
}

function sdkFile(file: ServerFile): SdkFile {
	return {
		uuid: file.uuid,
		stableUUID: undefined,
		meta: { type: "decoded", data: { name: file.name, mime: "application/json", modified: 0n, size: 0n, key: "k", version: 2 } },
		parent: PLAYLISTS_DIR_UUID,
		size: 0n,
		favorited: false,
		region: "r",
		bucket: "b",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: false
	}
}

function track(uuid: string, playlistUuid: string, overrides: Partial<PlaylistFile> = {}): PlaylistFile {
	return {
		uuid,
		name: `${uuid}.mp3`,
		mime: "audio/mpeg",
		size: 1,
		bucket: "b",
		key: "k",
		version: 2,
		chunks: 1,
		region: "r",
		playlist: playlistUuid,
		...overrides
	}
}

function playlist(uuid: string, tracks: readonly (string | PlaylistFile)[], updated = 1000): Playlist {
	return {
		uuid,
		name: uuid,
		created: 1000,
		updated,
		files: tracks.map(entry => (typeof entry === "string" ? track(entry, uuid) : entry))
	}
}

function trackUuids(value: Playlist | undefined): string[] | undefined {
	return value?.files.map(file => file.uuid)
}

function requests() {
	return {
		list: sdk.listDirectory.mock.calls.length,
		download: sdk.downloadFileBytes.mock.calls.length,
		getFile: sdk.getFile.mock.calls.length,
		probe: sdk.readFileBytesRange.mock.calls.length
	}
}

// A page load: every module-level memo is gone, the server and the kv rows stay.
async function pageLoad({ socketLive = true }: { socketLive?: boolean } = {}) {
	vi.resetModules()

	const [lib, queries, sockets, session, client] = await Promise.all([
		import("@/features/audio/lib/playlists"),
		import("@/features/audio/queries/playlists"),
		import("@/features/audio/lib/socketHandlers"),
		import("@/lib/sdk/socketSession"),
		import("@/queries/client")
	])

	client.queryClient.clear()

	if (socketLive) {
		session.socketAuthenticated()
	}

	return { ...lib, ...queries, ...sockets, ...session }
}

type App = Awaited<ReturnType<typeof pageLoad>>

// Another device's delete of the file.
function reportDeleted(app: App, uuid: UuidStr): void {
	server = server.filter(file => file.uuid !== uuid)
	app.handlePlaylistsDriveEvent({
		type: "drive",
		inner: { type: "fileDeletedPermanent", uuid, stableUUID: testUuid("stable"), versioned: false },
		driveMessageId: 0n
	})
}

// Lets a detached pass (a task after the read, then its awaited checks, lock and kv writes) run to the end.
async function settle(): Promise<void> {
	for (let task = 0; task < 10; task++) {
		await new Promise(resolve => setTimeout(resolve, 0))
	}
}

beforeEach(() => {
	vi.clearAllMocks()
	// Null until a module graph first asks for the adapter.
	;(kv.store as typeof kv.store | null)?.rows.clear()

	server = []
	uploads = []
	driveEventId = 100n
	unowned = new Set()
	readable = new Set()
	versions = 0

	sdk.findDirectoryUuid.mockImplementation((parent: string | null) =>
		Promise.resolve(parent === null ? DOT_FILEN_UUID : PLAYLISTS_DIR_UUID)
	)
	sdk.listDirectory.mockImplementation(() => Promise.resolve({ dirs: [], files: server.map(sdkFile) }))
	sdk.downloadFileBytes.mockImplementation((file: SdkFile) => {
		const held = server.find(other => other.uuid === file.uuid)

		return held === undefined ? Promise.reject(new Error("gone")) : Promise.resolve(new TextEncoder().encode(held.body))
	})
	sdk.uploadFileBytes.mockImplementation((_dir: string, bytes: Uint8Array, name: string) => {
		const saved = JSON.parse(new TextDecoder().decode(bytes)) as Playlist

		uploads.push(saved)

		return Promise.resolve(put(saved, name))
	})
	sdk.getFile.mockImplementation((uuid: string) => Promise.resolve(unowned.has(uuid) ? undefined : { uuid }))
	sdk.readFileBytesRange.mockImplementation((file: { uuid: string }) =>
		readable.has(file.uuid)
			? Promise.resolve(new Uint8Array(1))
			: Promise.reject(new ErrorWithDTO(sdkErrorDTO("FileChunkNotFound", "404")))
	)
	sdk.getLastDriveEventId.mockImplementation(() => Promise.resolve(driveEventId))
	sdk.deleteFilePermanently.mockImplementation((file: SdkFile) => {
		server = server.filter(other => other.uuid !== file.uuid)

		return Promise.resolve()
	})
})

afterEach(async () => {
	onlineManager.setOnline(true)
	vi.useRealTimers()
	// A pass still out would count towards the next test.
	await settle()
})

// The first test loads every module, which takes seconds among the full suite.
describe("an edit on a list that may be out of date", { timeout: 30_000 }, () => {
	it("keeps tracks added elsewhere since a socket event reported them", async () => {
		const shown = playlist("p", ["a", "b"])

		saveElsewhere(shown)

		const app = await pageLoad()

		await app.playlistsQueryRead()

		const file = saveElsewhere(playlist("p", ["a", "b", "c"], 2000))

		app.handlePlaylistsDriveEvent({ type: "drive", inner: { type: "fileNew", file }, driveMessageId: 0n })
		await app.removeTracksFromPlaylistAction(shown, ["a"])

		expect(trackUuids(uploads[0])).toEqual(["b", "c"])
	})

	it("keeps them under a restored cache whose refetch is still out", async () => {
		const restored = playlist("p", ["a"])

		saveElsewhere(playlist("p", ["a", "b", "c"], 2000))

		const app = await pageLoad()
		let releaseRefetch: () => void = () => undefined

		app.playlistsQueryUpsert(restored)
		sdk.listDirectory.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					releaseRefetch = () => {
						resolve({ dirs: [], files: server.map(sdkFile) })
					}
				})
		)

		const refetch = app.playlistsQueryRead()

		await vi.waitFor(() => {
			expect(sdk.listDirectory).toHaveBeenCalledTimes(1)
		})
		await app.renamePlaylistAction(restored, "Renamed")
		releaseRefetch()
		await refetch

		expect(uploads[0]?.name).toBe("Renamed")
		expect(trackUuids(uploads[0])).toEqual(["a", "b", "c"])
	})

	it("keeps them when another playlist's save lands while it waits", async () => {
		const shown = playlist("p", ["a"])

		saveElsewhere(playlist("p", ["a", "b"], 2000))
		saveElsewhere(playlist("other", ["x"]))

		const app = await pageLoad()

		app.playlistsQueryUpsert(shown)

		let releaseDownload: () => void = () => undefined
		const download = sdk.downloadFileBytes.getMockImplementation()

		sdk.downloadFileBytes.mockImplementationOnce(async (file: SdkFile) => {
			await new Promise<void>(resolve => {
				releaseDownload = resolve
			})

			return (await download?.(file)) as Uint8Array
		})

		const edit = app.renamePlaylistAction(shown, "Renamed")

		await vi.waitFor(() => {
			expect(sdk.downloadFileBytes).toHaveBeenCalledTimes(1)
		})
		await app.renamePlaylistAction(playlist("other", ["x"]), "Other renamed")
		releaseDownload()
		await edit

		expect(uploads.map(saved => [saved.name, trackUuids(saved)])).toEqual([
			["Other renamed", ["x"]],
			["Renamed", ["a", "b"]]
		])
	})

	it("fails without writing when the playlist's file cannot be read", async () => {
		const shown = playlist("p", ["a"])

		saveElsewhere(playlist("p", ["a", "b"], 2000))
		sdk.downloadFileBytes.mockRejectedValue(sdkErrorDTO("Reqwest", "network"))

		const app = await pageLoad()

		app.playlistsQueryUpsert(shown)

		await expect(app.renamePlaylistAction(shown, "Renamed")).rejects.toMatchObject({ kind: "Reqwest" })
		expect(uploads).toEqual([])
	})

	it("fails without writing when the file holds no playlist", async () => {
		put({ not: "a playlist" }, "p.json")

		const app = await pageLoad()

		await expect(app.renamePlaylistAction(playlist("p", ["a"]), "Renamed")).rejects.toBeInstanceOf(Error)
		expect(uploads).toEqual([])
	})

	it("does not bring back a playlist deleted elsewhere", async () => {
		const shown = playlist("p", ["a"])
		const app = await pageLoad()

		app.playlistsQueryUpsert(shown)

		await expect(app.renamePlaylistAction(shown, "Renamed")).rejects.toMatchObject({ dto: { kind: "FileNotFound" } })
		expect(uploads).toEqual([])
	})

	it("rejects offline instead of building on what it holds", async () => {
		const shown = playlist("p", ["a"])
		const app = await pageLoad()

		app.playlistsQueryUpsert(shown)
		onlineManager.setOnline(false)

		await expect(app.renamePlaylistAction(shown, "Renamed")).rejects.toMatchObject({ dto: { kind: "Reqwest" } })
		expect(requests()).toMatchObject({ list: 0, download: 0 })
		expect(uploads).toEqual([])
	})

	it("shows the copy it read when the edit turns out to change nothing", async () => {
		const shown = playlist("p", ["a", "b"])

		saveElsewhere(playlist("p", ["b", "c"], 2000))

		const app = await pageLoad()

		app.playlistsQueryUpsert(shown)
		await app.removeTracksFromPlaylistAction(shown, ["a"])

		expect(uploads).toEqual([])
		expect(app.playlistsQueryGet()).toMatchObject([{ playlist: { files: [{ uuid: "b" }, { uuid: "c" }] } }])
	})

	it("asks nothing while the list is synced", async () => {
		const shown = playlist("p", ["a", "b"])

		saveElsewhere(shown)

		const app = await pageLoad()

		await app.playlistsQueryRead()
		await app.renamePlaylistAction(shown, "Renamed")
		await app.removeTracksFromPlaylistAction(shown, ["a"])

		expect(requests()).toMatchObject({ list: 1, download: 1 })
		expect(uploads[1]).toMatchObject({ name: "Renamed", files: [{ uuid: "b" }] })
	})

	// The first list read of a page opened on the playlists starts before the socket is up, and nothing repeats it.
	it("lists once for several edits when the list was read before the socket was live", async () => {
		const shown = playlist("p", ["a", "b", "c"])

		saveElsewhere(shown)

		const app = await pageLoad({ socketLive: false })

		await app.playlistsQueryRead()
		app.socketAuthenticated()
		await app.movePlaylistTrackAction(shown, "c", -1)
		await app.movePlaylistTrackAction(shown, "c", -1)
		await app.renamePlaylistAction(shown, "Renamed")

		expect(requests()).toMatchObject({ list: 2, download: 1 })
		expect(uploads.map(trackUuids)).toEqual([
			["a", "c", "b"],
			["c", "a", "b"],
			["c", "a", "b"]
		])

		// Anything reported, or a gap in what is reported, and the next edit looks again.
		const file = saveElsewhere(playlist("p", ["c", "a", "b", "d"], 2000))

		app.handlePlaylistsDriveEvent({ type: "drive", inner: { type: "fileNew", file }, driveMessageId: 0n })
		await app.removeTracksFromPlaylistAction(shown, ["a"])
		expect(trackUuids(uploads.at(-1))).toEqual(["c", "b", "d"])

		saveElsewhere(playlist("p", ["c", "b", "d", "e"], 3000))
		app.socketDropped()
		app.socketAuthenticated()
		await app.removeTracksFromPlaylistAction(shown, ["b"])
		expect(trackUuids(uploads.at(-1))).toEqual(["c", "d", "e"])
		expect(requests()).toMatchObject({ list: 4, download: 3 })
	})

	// The file it read was never listed for this tab, so nothing would tie its deletion to a playlist.
	it.each([
		[
			"did not upload",
			(app: App, shown: Playlist) => {
				sdk.uploadFileBytes.mockRejectedValueOnce(sdkErrorDTO("Reqwest", "network"))

				return app.renamePlaylistAction(shown, "Renamed")
			}
		],
		["changed nothing", (app: App, shown: Playlist) => app.movePlaylistTrackAction(shown, "a", -1)]
	])("does not bring back a playlist deleted elsewhere after an edit that %s", async (_, firstEdit) => {
		const shown = playlist("p", ["a", "b"])

		saveElsewhere(shown)

		const app = await pageLoad()

		await app.playlistsQueryRead()

		const file = saveElsewhere(playlist("p", ["a", "b", "c"], 2000))

		app.handlePlaylistsDriveEvent({ type: "drive", inner: { type: "fileNew", file }, driveMessageId: 0n })
		await firstEdit(app, shown).catch(() => null)
		expect(uploads).toEqual([])

		reportDeleted(app, file.uuid)

		await expect(app.renamePlaylistAction(shown, "Renamed")).rejects.toMatchObject({ dto: { kind: "FileNotFound" } })
		expect(uploads).toEqual([])
	})

	it("does not bring back one whose last save here landed while the list was being read", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })

		const shown = playlist("p", ["a"])

		saveElsewhere(shown)

		const app = await pageLoad()

		await app.playlistsQueryRead()
		// Past the backstop, so the list is read again while still synced.
		vi.setSystemTime(Date.now() + app.PLAYLISTS_STALE_TIME + 1)

		const listed = server.map(sdkFile)
		let release: () => void = () => undefined

		sdk.listDirectory.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					release = () => {
						resolve({ dirs: [], files: listed })
					}
				})
		)

		const read = app.playlistsQueryRead().catch(() => null)

		await vi.waitFor(() => {
			expect(sdk.listDirectory).toHaveBeenCalledTimes(2)
		})
		await app.renamePlaylistAction(shown, "Renamed")
		release()
		await read
		await settle()

		const saved = server[0]

		expect(saved).toBeDefined()

		if (saved !== undefined) {
			reportDeleted(app, saved.uuid)
		}

		await expect(app.renamePlaylistAction(shown, "Again")).rejects.toMatchObject({ dto: { kind: "FileNotFound" } })
		expect(uploads).toHaveLength(1)
	})

	it("looks again once the list was read, which may hold a save whose event is still to come", async () => {
		const shown = playlist("p", ["a", "b"])

		saveElsewhere(shown)

		const app = await pageLoad({ socketLive: false })

		await app.playlistsQueryRead()
		app.socketAuthenticated()
		await app.renamePlaylistAction(shown, "Renamed")

		const file = saveElsewhere(playlist("p", ["a", "b", "c"], 2000))

		saveElsewhere(playlist("q", ["x"]))

		// The other playlist fails to download, so the list this read gives does not count as synced.
		const download = sdk.downloadFileBytes.getMockImplementation()

		sdk.downloadFileBytes.mockImplementation(async (read: SdkFile) => {
			if (read.uuid !== file.uuid) {
				throw new Error("blip")
			}

			return (await download?.(read)) as Uint8Array
		})
		await app.playlistsQueryRead()
		app.handlePlaylistsDriveEvent({ type: "drive", inner: { type: "fileNew", file }, driveMessageId: 0n })
		await app.removeTracksFromPlaylistAction(shown, ["a"])

		expect(trackUuids(uploads.at(-1))).toEqual(["b", "c"])
	})

	it("lists before every edit while the socket is down", async () => {
		const shown = playlist("p", ["a", "b"])

		saveElsewhere(shown)

		const app = await pageLoad({ socketLive: false })

		await app.renamePlaylistAction(shown, "Renamed")
		saveElsewhere(playlist("p", ["a", "b", "c"], 2000))
		await app.removeTracksFromPlaylistAction(shown, ["a"])

		expect(trackUuids(uploads.at(-1))).toEqual(["b", "c"])
	})

	it("downloads none of this tab's own saves again", async () => {
		const app = await pageLoad()
		const created = await app.createPlaylist("Mix")

		await app.addTracksToPlaylistAction(created, [ownedFileItem("a.mp3", "audio/mpeg", { uuid: testUuid("a") })])
		await app.renamePlaylistAction(created, "Renamed")

		expect(requests()).toMatchObject({ list: 1, download: 0 })
		expect(uploads.at(-1)).toMatchObject({ name: "Renamed", files: [{ uuid: testUuid("a") }] })
	})

	it("does not bring back a playlist created here and deleted elsewhere before it was ever listed", async () => {
		const app = await pageLoad()

		await app.playlistsQueryRead()

		const created = await app.createPlaylist("Mix")

		for (const { uuid } of server) {
			reportDeleted(app, uuid)
		}

		await expect(app.renamePlaylistAction(created, "Renamed")).rejects.toMatchObject({ dto: { kind: "FileNotFound" } })
		expect(uploads).toHaveLength(1)
	})
})

describe("movePlaylistTrackAction", () => {
	async function moves(uuid: string, steps: readonly (-1 | 1)[]) {
		const shown = playlist("p", ["a", "b", "c", "d"])

		saveElsewhere(shown)

		const app = await pageLoad()

		await app.playlistsQueryRead()

		// Every press sees the list from before the first save.
		return Promise.all(steps.map(step => app.movePlaylistTrackAction(shown, uuid, step)))
	}

	it("moves one row per press, pressed again before the first save lands", async () => {
		await moves("d", [-1, -1])

		expect(uploads.map(trackUuids)).toEqual([
			["a", "b", "d", "c"],
			["a", "d", "b", "c"]
		])
	})

	it("composes a press the other way", async () => {
		await moves("d", [-1, 1])

		expect(trackUuids(uploads.at(-1))).toEqual(["a", "b", "c", "d"])
	})

	it("changes nothing past either end or for a track that is gone", async () => {
		await expect(moves("a", [-1])).resolves.toEqual([null])
		await expect(moves("d", [1])).resolves.toEqual([null])
		await expect(moves("gone", [1])).resolves.toEqual([null])
		expect(uploads).toEqual([])
	})
})

describe("tracks another account holds", () => {
	it("marks a track shared with the user, and only that", async () => {
		const app = await pageLoad()
		const created = await app.createPlaylist("Mix")
		const shared = (name: string, role: ReturnType<typeof sharerRole>) =>
			narrowItem(
				mockSharedFile({
					uuid: testUuid(name),
					sharingRole: role,
					meta: {
						type: "decoded",
						data: { name: `${name}.mp3`, mime: "audio/mpeg", modified: 0n, size: 1n, key: "k", version: 2 }
					}
				})
			)

		await app.addTracksToPlaylistAction(created, [
			ownedFileItem("own.mp3", "audio/mpeg", { uuid: testUuid("own") }),
			shared("in", sharerRole(1, "a@filen.io")),
			shared("out", receiverRole(2, "b@filen.io"))
		])

		expect(uploads.at(-1)?.files.map(file => [file.uuid, file.shared])).toEqual([
			[testUuid("own"), undefined],
			[testUuid("in"), true],
			[testUuid("out"), undefined]
		])
	})

	it("asks nothing about a marked track", async () => {
		saveElsewhere(playlist("p", [track("shared", "p", { shared: true })]))
		unowned.add("shared")

		const app = await pageLoad()

		await app.fetchPlaylistEntries()
		await settle()

		expect(requests()).toMatchObject({ getFile: 0, probe: 0 })
		expect(uploads).toEqual([])
	})

	it("keeps an unmarked one whose data is still there, and reads it only once", async () => {
		saveElsewhere(playlist("p", ["shared", "dead"]))
		unowned.add("shared").add("dead")
		readable.add("shared")

		const app = await pageLoad()

		await app.fetchPlaylistEntries()
		await settle()

		expect(uploads.map(trackUuids)).toEqual([["shared"]])
		expect(requests()).toMatchObject({ getFile: 2, probe: 2 })
		expect(sdk.readFileBytesRange).toHaveBeenCalledWith(
			expect.objectContaining({ uuid: "shared", bucket: "b", region: "r", chunks: 1n }),
			0,
			1,
			expect.any(String)
		)

		const next = await pageLoad()

		await next.fetchPlaylistEntries()
		await settle()

		expect(requests()).toMatchObject({ getFile: 2, probe: 2 })
		expect(uploads).toHaveLength(1)
	})

	it("reads one again a day later, as deleted data can outlive its file, and then never again", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		saveElsewhere(playlist("p", ["shared", "deleted"]))
		unowned.add("shared").add("deleted")
		readable.add("shared").add("deleted")

		const load = async (): Promise<void> => {
			const app = await pageLoad()

			await app.fetchPlaylistEntries()
			await settle()
		}

		await load()
		driveEventId++
		await load()

		expect(requests().probe).toBe(2)
		expect(uploads).toEqual([])

		readable.delete("deleted")
		vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000)
		await load()

		expect(requests().probe).toBe(4)
		expect(uploads.map(trackUuids)).toEqual([["shared"]])

		vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000)
		await load()

		expect(requests().probe).toBe(4)
	})

	it("reads a track once when a second read of the list asks about it meanwhile", async () => {
		saveElsewhere(playlist("p", ["shared"]))
		unowned.add("shared")

		const app = await pageLoad()
		let release: () => void = () => undefined

		sdk.readFileBytesRange.mockImplementation(
			() =>
				new Promise(resolve => {
					release = () => {
						resolve(new Uint8Array(1))
					}
				})
		)
		await app.fetchPlaylistEntries()
		await settle()
		saveElsewhere(playlist("q", ["shared"]))
		await app.fetchPlaylistEntries()
		await settle()
		release()
		await settle()

		expect(requests()).toMatchObject({ getFile: 2, probe: 1 })
	})

	it("reads one track at a time, each under a token of its own", async () => {
		let running = 0
		let peak = 0

		saveElsewhere(playlist("p", ["a", "b", "c"]))
		unowned.add("a").add("b").add("c")
		sdk.readFileBytesRange.mockImplementation(async () => {
			running++
			peak = Math.max(peak, running)
			await new Promise(resolve => setTimeout(resolve, 0))
			running--

			return new Uint8Array(1)
		})

		const app = await pageLoad()

		await app.fetchPlaylistEntries()
		await vi.waitFor(() => {
			expect(requests().probe).toBe(3)
		})

		expect(peak).toBe(1)
		expect(new Set(sdk.readFileBytesRange.mock.calls.map(call => call[3] as string)).size).toBe(3)
	})

	const DEAD = new ErrorWithDTO(sdkErrorDTO("FileChunkNotFound", "404"))

	it("cleans up the copy saved elsewhere while the tracks were checked, not the one it checked", async () => {
		saveElsewhere(playlist("p", ["a", "dead"]))
		unowned.add("dead")

		const app = await pageLoad()

		sdk.readFileBytesRange.mockImplementationOnce(() => {
			const file = saveElsewhere(playlist("p", ["a", "dead", "b"], 2000))

			app.handlePlaylistsDriveEvent({ type: "drive", inner: { type: "fileNew", file }, driveMessageId: 0n })

			return Promise.reject(DEAD)
		})
		await app.playlistsQueryRead()
		await settle()

		expect(requests().probe).toBe(1)
		expect(uploads.map(trackUuids)).toEqual([["a", "b"]])
		expect(app.playlistsQueryGet()).toMatchObject([{ playlist: { files: [{ uuid: "a" }, { uuid: "b" }] } }])
	})

	it("does so when the list was read before the socket was live, so nothing reported the save", async () => {
		saveElsewhere(playlist("p", ["a", "dead"]))
		unowned.add("dead")

		const app = await pageLoad({ socketLive: false })

		sdk.readFileBytesRange.mockImplementationOnce(() => {
			saveElsewhere(playlist("p", ["a", "dead", "b"], 2000))

			return Promise.reject(DEAD)
		})
		await app.playlistsQueryRead()
		await settle()

		expect(uploads.map(trackUuids)).toEqual([["a", "b"]])
	})

	it("does so when the save is reported before the first check is out", async () => {
		saveElsewhere(playlist("p", ["a", "dead"]))
		unowned.add("dead")

		const app = await pageLoad()

		await app.playlistsQueryRead()

		const file = saveElsewhere(playlist("p", ["a", "dead", "b"], 2000))

		app.handlePlaylistsDriveEvent({ type: "drive", inner: { type: "fileNew", file }, driveMessageId: 0n })

		expect(requests().getFile).toBe(0)

		await settle()

		expect(uploads.map(trackUuids)).toEqual([["a", "b"]])
	})

	it("keeps an edit made here meanwhile on a playlist last saved by a clock that runs ahead", async () => {
		const shown = playlist("p", ["a", "dead", "b"], Date.now() + 60 * 60 * 1000)

		saveElsewhere(shown)
		unowned.add("dead")

		const app = await pageLoad()

		sdk.readFileBytesRange.mockImplementationOnce(async () => {
			await app.addTracksToPlaylistAction(shown, [ownedFileItem("n.mp3", "audio/mpeg", { uuid: testUuid("n") })])

			throw DEAD
		})
		await app.playlistsQueryRead()
		await settle()

		expect(uploads.map(trackUuids)).toEqual([
			["a", "dead", "b", testUuid("n")],
			["a", "b", testUuid("n")]
		])
		// Synced throughout: the cleanup needs no listing of its own.
		expect(requests().list).toBe(1)
	})

	it("does not bring back a playlist deleted elsewhere while its tracks were checked", async () => {
		saveElsewhere(playlist("p", ["a", "dead"]))
		unowned.add("dead")

		const app = await pageLoad({ socketLive: false })

		sdk.readFileBytesRange.mockImplementationOnce(() => {
			server = []

			return Promise.reject(DEAD)
		})
		await app.playlistsQueryRead()
		await settle()

		expect(requests().probe).toBe(1)
		expect(uploads).toEqual([])
	})

	it("keeps a track whose read fails any other way, and one without data to read", async () => {
		saveElsewhere(playlist("p", ["flaky", track("empty", "p", { size: 0, chunks: 0 })]))
		unowned.add("flaky").add("empty")
		sdk.readFileBytesRange.mockRejectedValue(sdkErrorDTO("Reqwest", "network"))

		const app = await pageLoad()

		await app.fetchPlaylistEntries()
		await settle()

		expect(requests().probe).toBe(1)
		expect(uploads).toEqual([])
	})
})

describe("across page loads", () => {
	async function load(): Promise<void> {
		const app = await pageLoad()

		await app.fetchPlaylistEntries()
		await settle()
	}

	const DAY_MS = 24 * 60 * 60 * 1000

	function checkedTracks(): string[] {
		return sdk.getFile.mock.calls.map(call => call[0] as string)
	}

	it("neither downloads an unchanged playlist nor checks its tracks again", async () => {
		saveElsewhere(playlist("p", ["a", "b"]))

		await load()
		await load()

		expect(requests()).toEqual({ list: 2, download: 1, getFile: 2, probe: 0 })
	})

	it("keeps what was found when the page closes before the last check", async () => {
		saveElsewhere(playlist("p", ["a"]))
		saveElsewhere(playlist("q", ["shared", "slow"]))
		unowned.add("shared").add("slow")
		sdk.readFileBytesRange.mockImplementation((file: { uuid: string }) =>
			file.uuid === "slow" ? new Promise(() => undefined) : Promise.resolve(new Uint8Array(1))
		)

		await load()
		await load()

		expect(checkedTracks()).toEqual(["a", "shared", "slow", "slow"])
		expect(sdk.readFileBytesRange.mock.calls.map(call => (call[0] as { uuid: string }).uuid)).toEqual(["shared", "slow", "slow"])
	})

	it("checks a playlist once a day, whatever changes in the drive", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })

		const start = Date.now()

		saveElsewhere(playlist("p", ["a"]))

		await load()
		driveEventId++
		vi.setSystemTime(start + DAY_MS - 1)
		await load()

		expect(requests()).toMatchObject({ download: 1, getFile: 1 })
		expect(sdk.getLastDriveEventId).not.toHaveBeenCalled()

		vi.setSystemTime(start + DAY_MS)
		await load()

		expect(requests()).toMatchObject({ download: 1, getFile: 2 })
	})

	it("does not check a playlist again within the day because it was saved", async () => {
		saveElsewhere(playlist("p", ["a"]))
		await load()

		saveElsewhere(playlist("p", ["a", "b"], 2000))
		await load()

		expect(requests()).toMatchObject({ download: 2, getFile: 1 })
	})

	it("keeps a time for each playlist", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })

		const start = Date.now()

		saveElsewhere(playlist("p", ["a"]))
		await load()

		vi.setSystemTime(start + DAY_MS / 2)
		saveElsewhere(playlist("q", ["b"]))
		await load()

		expect(checkedTracks()).toEqual(["a", "b"])

		vi.setSystemTime(start + DAY_MS)
		await load()

		expect(checkedTracks()).toEqual(["a", "b", "a"])

		vi.setSystemTime(start + (DAY_MS / 2) * 3)
		await load()

		expect(checkedTracks()).toEqual(["a", "b", "a", "b"])
	})

	it("checks again when the clock was set back since", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		saveElsewhere(playlist("p", ["a"]))

		await load()
		vi.setSystemTime(Date.now() - DAY_MS)
		await load()

		expect(requests().getFile).toBe(2)
	})

	it("counts a check whose cleanup uploaded", async () => {
		saveElsewhere(playlist("p", ["a", "dead"]))
		unowned.add("dead")

		await load()
		await load()

		expect(uploads.map(trackUuids)).toEqual([["a"]])
		expect(checkedTracks()).toEqual(["a", "dead"])
	})

	it("does not count one that cleaned up but left a track unanswered", async () => {
		saveElsewhere(playlist("p", ["flaky", "dead"]))
		unowned.add("dead")
		sdk.getFile.mockImplementationOnce(() => Promise.reject(new Error("blip")))

		await load()
		await load()

		expect(uploads.map(trackUuids)).toEqual([["flaky"]])
		expect(checkedTracks()).toEqual(["flaky", "dead", "flaky"])
	})

	it("does not count checks that failed, nor a cleanup that did not upload", async () => {
		saveElsewhere(playlist("p", ["flaky"]))
		saveElsewhere(playlist("q", ["dead"]))
		unowned.add("dead")
		sdk.getFile.mockImplementationOnce(() => Promise.reject(new Error("blip")))
		sdk.uploadFileBytes.mockRejectedValueOnce(new Error("blip"))

		await load()
		await load()

		expect(checkedTracks().sort()).toEqual(["dead", "dead", "flaky", "flaky"])
		expect(uploads.map(trackUuids)).toEqual([[]])
	})

	it("checks again over a row of another shape", async () => {
		saveElsewhere(playlist("p", ["a"]))
		await load()

		kv.store.rows.set("audio.v1.playlists.checks", { checked: { p: { event: 1n, at: Date.now() } }, foreign: {} })
		await load()
		await load()

		expect(requests().getFile).toBe(2)
	})

	it("drops the rows of a file that left the listing, and downloads a stored one that no longer parses", async () => {
		saveElsewhere(playlist("p", ["a"]))
		saveElsewhere(playlist("q", ["b"]))
		await load()

		const [p, q] = server
		const rowOf = (file: ServerFile | undefined) => [...kv.store.rows.keys()].find(key => key.endsWith(String(file?.uuid)))
		const rowP = rowOf(p)

		expect(rowP).toBeDefined()
		expect(rowOf(q)).toBeDefined()

		server = server.filter(file => file !== q)
		kv.store.rows.set(String(rowP), { uuid: "p", files: "damaged" })
		await load()

		expect(rowOf(q)).toBeUndefined()
		expect(requests().download).toBe(3)
		expect(kv.store.rows.get(String(rowP))).toEqual(playlist("p", ["a"]))
	})
})
