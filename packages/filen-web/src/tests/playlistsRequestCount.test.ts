// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@testing-library/react"
import { focusManager, onlineManager } from "@tanstack/react-query"
import type { Dir, File as SdkFile, SocketEvent, UuidStr } from "@filen/sdk-rs"

const {
	createDirectory,
	findDirectoryUuid,
	listDirectory,
	downloadFileBytes,
	uploadFileBytes,
	getFile,
	readFileBytesRange,
	getLastDriveEventId,
	subscribeToSocket,
	socket
} = vi.hoisted(() => {
	// The bridge subscribes once per module life, so the callback it hands over is kept here.
	const socket: { emit: (event: SocketEvent) => void } = { emit: () => undefined }

	return {
		createDirectory: vi.fn(),
		findDirectoryUuid: vi.fn(),
		listDirectory: vi.fn(),
		downloadFileBytes: vi.fn(),
		uploadFileBytes: vi.fn(),
		getFile: vi.fn(),
		readFileBytesRange: vi.fn(),
		getLastDriveEventId: vi.fn(),
		subscribeToSocket: vi.fn((callback: (event: SocketEvent) => void) => {
			socket.emit = callback

			return Promise.resolve()
		}),
		socket
	}
})

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		createDirectory,
		findDirectoryUuid,
		listDirectory,
		downloadFileBytes,
		uploadFileBytes,
		getFile,
		readFileBytesRange,
		getLastDriveEventId,
		subscribeToSocket
	}
}))

vi.mock("@/lib/storage/adapter", async () => (await import("@/tests/support/memoryKv")).memoryKv().kv)

// The same instance backs the provider below AND the write path's cache patches.
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))

import { queryClient } from "@/queries/client"
import { queryClientWrapper } from "@/tests/testQueryClient"
import { markPlaylistsUnsynced, PLAYLISTS_QUERY_KEY, PLAYLISTS_STALE_TIME, usePlaylistsQuery } from "@/features/audio/queries/playlists"
import { createPlaylist, forgetPlaylistsDirectory } from "@/features/audio/lib/playlists"
import { handlePlaylistsDriveEvent, registerPlaylistSocketHandlers } from "@/features/audio/lib/socketHandlers"
import { socketBridge } from "@/lib/sdk/socket"
import { socketAuthenticated, socketDropped } from "@/lib/sdk/socketSession"
import { ErrorWithDTO } from "@/lib/sdk/errors"
import { sdkErrorDTO } from "@/tests/support/sdkError"
import { testUuid } from "@/tests/support/uuid"

type DriveEvent = Extract<SocketEvent, { type: "drive" }>["inner"]

const DOT_FILEN_UUID = testUuid("dotfilen")
const PLAYLISTS_DIR_UUID = testUuid("playlistsdir")
const FIRST_PLAYLIST_FILE_UUID = testUuid("pl1")
const PLAYLIST_FILE_UUIDS = [FIRST_PLAYLIST_FILE_UUID, testUuid("pl2"), testUuid("pl3")]
// The first playlist after an edit elsewhere, which rotates its file uuid.
const EDITED_FILE_UUID = testUuid("pl1edited")
const EDITED_FILE_UUIDS = [EDITED_FILE_UUID, testUuid("pl2"), testUuid("pl3")]

function fakeJsonFile(uuid: UuidStr, parent: UuidStr = PLAYLISTS_DIR_UUID): SdkFile {
	return {
		uuid,
		stableUUID: undefined,
		meta: { type: "decoded", data: { name: `${uuid}.json`, mime: "application/json", modified: 0n, size: 0n, key: "k", version: 2 } },
		parent,
		size: 0n,
		favorited: false,
		region: "r",
		bucket: "b",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: false
	}
}

function fakeDir(uuid: UuidStr, name: string, parent: UuidStr): Dir {
	return { uuid, parent, meta: { type: "decoded", data: { name } }, timestamp: 0n, color: "default" } as Dir
}

// Empty track lists keep the once-per-session dead-track check out of the counts.
function playlistBytes(file: SdkFile): Uint8Array {
	return new TextEncoder().encode(JSON.stringify({ uuid: `playlist-${file.uuid}`, name: file.uuid, created: 1, updated: 1, files: [] }))
}

function driveEvent(inner: DriveEvent): Extract<SocketEvent, { type: "drive" }> {
	return { type: "drive", inner, driveMessageId: 0n }
}

const wrapper = queryClientWrapper(queryClient)

function counts() {
	return { list: listDirectory.mock.calls.length, download: downloadFileBytes.mock.calls.length }
}

// useQuery returns a tracked proxy, so the fetch count is read off the client rather than the result.
async function settle(): Promise<void> {
	await waitFor(() => {
		expect(queryClient.isFetching()).toBe(0)
	})
}

async function mountLoaded() {
	const view = renderHook(() => usePlaylistsQuery(), { wrapper })

	await waitFor(() => {
		expect(view.result.current.isSuccess).toBe(true)
	})
	await settle()

	return view
}

async function focus(): Promise<void> {
	act(() => {
		focusManager.setFocused(false)
		focusManager.setFocused(true)
	})
	await settle()
}

async function reconnect(): Promise<void> {
	act(() => {
		onlineManager.setOnline(false)
		onlineManager.setOnline(true)
	})
	await settle()
}

beforeEach(() => {
	queryClient.clear()
	vi.clearAllMocks()

	findDirectoryUuid.mockImplementation((parentUuid: string | null, name: string) =>
		Promise.resolve(name === "playlists" && parentUuid === DOT_FILEN_UUID ? PLAYLISTS_DIR_UUID : DOT_FILEN_UUID)
	)
	listDirectory.mockImplementation(() => Promise.resolve({ dirs: [], files: PLAYLIST_FILE_UUIDS.map(uuid => fakeJsonFile(uuid)) }))
	downloadFileBytes.mockImplementation((file: SdkFile) => Promise.resolve(playlistBytes(file)))
	uploadFileBytes.mockImplementation(() => Promise.resolve(fakeJsonFile(testUuid("ownsave"))))
	getFile.mockImplementation((uuid: string) => Promise.resolve(fakeJsonFile(uuid as UuidStr)))
	// A file the drive no longer lists has no data left either.
	readFileBytesRange.mockImplementation(() => Promise.reject(new ErrorWithDTO(sdkErrorDTO("FileChunkNotFound", "404"))))
	getLastDriveEventId.mockImplementation(() => Promise.resolve(1n))

	// The sync markers and the parsed-playlist memo are module state that outlives a test; each test
	// starts from none, as a page load does, under a live socket.
	forgetPlaylistsDirectory()
	markPlaylistsUnsynced()
	socketAuthenticated()
})

afterEach(() => {
	focusManager.setFocused(undefined)
	onlineManager.setOnline(true)
	vi.useRealTimers()
})

describe("usePlaylistsQuery request counts", () => {
	it("reads the directory once and each playlist once on first mount", async () => {
		await mountLoaded()

		expect(counts()).toEqual({ list: 1, download: 3 })
		// The directory: one find per level, nothing created.
		expect(findDirectoryUuid).toHaveBeenCalledTimes(2)
		expect(createDirectory).not.toHaveBeenCalled()
	})

	it("serves a remount, a window focus and a reconnect from the synced cache", async () => {
		const first = await mountLoaded()

		first.unmount()
		await mountLoaded()
		await focus()
		await reconnect()

		expect(counts()).toEqual({ list: 1, download: 3 })
	})

	it("reads again on focus once the stale window has passed", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		await mountLoaded()

		vi.setSystemTime(Date.now() + PLAYLISTS_STALE_TIME + 1)
		await focus()

		expect(counts()).toEqual({ list: 2, download: 3 })
	})

	it("a read taken while the socket is down is read again on focus, and until it re-authenticates", async () => {
		socketDropped()

		await mountLoaded()
		await focus()

		expect(counts()).toEqual({ list: 2, download: 3 })

		socketAuthenticated()
		await focus()
		await focus()

		expect(counts()).toEqual({ list: 3, download: 3 })
	})

	it("a read a drop interrupts is read again on focus after re-authentication", async () => {
		let releaseListing: () => void = () => undefined

		listDirectory.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					releaseListing = () => {
						resolve({ dirs: [], files: PLAYLIST_FILE_UUIDS.map(uuid => fakeJsonFile(uuid)) })
					}
				})
		)

		renderHook(() => usePlaylistsQuery(), { wrapper })
		await waitFor(() => {
			expect(listDirectory).toHaveBeenCalledTimes(1)
		})

		socketDropped()
		socketAuthenticated()
		releaseListing()
		await settle()
		await focus()

		expect(counts()).toEqual({ list: 2, download: 3 })
	})

	it("a playlist that failed to download is retried on focus even after an earlier clean read", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		await mountLoaded()

		// Only an edited playlist (a new file uuid) is downloaded again, so that is where the failure lands.
		listDirectory.mockImplementation(() => Promise.resolve({ dirs: [], files: EDITED_FILE_UUIDS.map(uuid => fakeJsonFile(uuid)) }))
		downloadFileBytes.mockImplementationOnce(() => Promise.reject(new Error("network blip")))
		vi.setSystemTime(Date.now() + PLAYLISTS_STALE_TIME + 1)
		await focus()
		await focus()

		expect(counts()).toEqual({ list: 3, download: 5 })
	})

	it("still reads once per page load when the cache was restored from disk", async () => {
		queryClient.setQueryData(PLAYLISTS_QUERY_KEY, [])

		await mountLoaded()
		await focus()

		expect(counts()).toEqual({ list: 1, download: 3 })
	})

	it("keeps retrying a playlist whose download failed, as before", async () => {
		downloadFileBytes.mockImplementationOnce(() => Promise.reject(new Error("network blip")))

		await mountLoaded()
		await focus()

		// Only the playlist that failed is downloaded again.
		expect(counts()).toEqual({ list: 2, download: 4 })
	})

	it("downloads a playlist whose bytes do not parse once, and still counts the list as synced", async () => {
		// One file is not JSON, another is JSON in a shape that is not a playlist.
		downloadFileBytes
			.mockImplementationOnce(() => Promise.resolve(new TextEncoder().encode("not json")))
			.mockImplementationOnce(() => Promise.resolve(new TextEncoder().encode(JSON.stringify({ name: 1 }))))

		const first = await mountLoaded()

		expect(first.result.current.data?.map(entry => entry.status)).toEqual(["ok", "degraded", "degraded"])

		first.unmount()
		await mountLoaded()
		await focus()
		await reconnect()

		expect(counts()).toEqual({ list: 1, download: 3 })
	})

	it("downloads an unparsable playlist again only once a later read lists it under a new uuid", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		downloadFileBytes.mockImplementationOnce(() => Promise.resolve(new TextEncoder().encode("not json")))
		await mountLoaded()

		vi.setSystemTime(Date.now() + PLAYLISTS_STALE_TIME + 1)
		await focus()

		// The unparsable file is not downloaded again by the second read.
		expect(counts()).toEqual({ list: 2, download: 3 })

		listDirectory.mockImplementation(() => Promise.resolve({ dirs: [], files: EDITED_FILE_UUIDS.map(uuid => fakeJsonFile(uuid)) }))
		vi.setSystemTime(Date.now() + 2 * (PLAYLISTS_STALE_TIME + 1))
		await focus()

		expect(counts()).toEqual({ list: 3, download: 4 })
	})

	it("downloads a playlist again only once an edit has given its file a new uuid", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		await mountLoaded()

		listDirectory.mockImplementation(() => Promise.resolve({ dirs: [], files: EDITED_FILE_UUIDS.map(uuid => fakeJsonFile(uuid)) }))
		vi.setSystemTime(Date.now() + PLAYLISTS_STALE_TIME + 1)
		await focus()

		expect(counts()).toEqual({ list: 2, download: 4 })
		expect(downloadFileBytes).toHaveBeenLastCalledWith(expect.objectContaining({ uuid: EDITED_FILE_UUID }), expect.any(String), true)
	})

	it("a playlist created elsewhere is read on the next focus, not while the list is open", async () => {
		await mountLoaded()

		act(() => {
			handlePlaylistsDriveEvent(driveEvent({ type: "fileNew", file: fakeJsonFile(testUuid("remote")) }))
		})
		await settle()

		expect(counts()).toEqual({ list: 1, download: 3 })

		await focus()

		expect(counts()).toEqual({ list: 2, download: 3 })
	})

	it("a first playlist created elsewhere before this tab knew the directory is read on the next focus", async () => {
		findDirectoryUuid.mockImplementation((parentUuid: string | null, name: string) =>
			Promise.resolve(name === "playlists" ? undefined : parentUuid === null ? DOT_FILEN_UUID : undefined)
		)

		await mountLoaded()
		await focus()

		// No directory is a clean read: focusing asks nothing while it is still absent.
		expect(findDirectoryUuid).toHaveBeenCalledTimes(2)
		expect(counts()).toEqual({ list: 0, download: 0 })

		findDirectoryUuid.mockImplementation((parentUuid: string | null, name: string) =>
			Promise.resolve(name === "playlists" && parentUuid === DOT_FILEN_UUID ? PLAYLISTS_DIR_UUID : DOT_FILEN_UUID)
		)
		handlePlaylistsDriveEvent(driveEvent({ type: "folderSubCreated", dir: fakeDir(PLAYLISTS_DIR_UUID, "playlists", DOT_FILEN_UUID) }))
		handlePlaylistsDriveEvent(driveEvent({ type: "fileNew", file: fakeJsonFile(testUuid("remote")) }))
		await focus()

		expect(counts()).toEqual({ list: 1, download: 3 })
	})

	it("a directory named like Playlists created outside `.filen` is ignored while the directory is unknown", async () => {
		findDirectoryUuid.mockImplementation((parentUuid: string | null, name: string) =>
			Promise.resolve(name === "playlists" ? undefined : parentUuid === null ? DOT_FILEN_UUID : undefined)
		)

		await mountLoaded()

		handlePlaylistsDriveEvent(
			driveEvent({ type: "folderSubCreated", dir: fakeDir(testUuid("other"), "playlists", testUuid("elsewhere")) })
		)
		await focus()

		expect(findDirectoryUuid).toHaveBeenCalledTimes(2)
	})

	it("lists playlists before checking their tracks, then patches the cleaned row in without reading again", async () => {
		const deadCheck: { release: () => void } = { release: () => undefined }

		downloadFileBytes.mockImplementation((file: SdkFile) =>
			Promise.resolve(
				file.uuid === FIRST_PLAYLIST_FILE_UUID
					? new TextEncoder().encode(
							JSON.stringify({
								uuid: "playlist-tracks",
								name: "Tracks",
								created: 1,
								updated: 1,
								files: ["alive", "dead"].map(uuid => ({
									uuid,
									name: `${uuid}.mp3`,
									mime: "audio/mpeg",
									size: 1,
									bucket: "b",
									key: "k",
									version: 2,
									chunks: 1,
									region: "r",
									playlist: "playlist-tracks"
								}))
							})
						)
					: playlistBytes(file)
			)
		)
		getFile.mockImplementation((uuid: string) =>
			uuid === "dead"
				? new Promise(resolve => {
						deadCheck.release = () => {
							resolve(undefined)
						}
					})
				: Promise.resolve(fakeJsonFile(uuid as UuidStr))
		)

		vi.useFakeTimers({ toFake: ["Date"] })

		const view = await mountLoaded()
		const tracks = () =>
			view.result.current.data?.flatMap(entry =>
				entry.status === "ok" && entry.playlist.uuid === "playlist-tracks" ? entry.playlist.files.map(file => file.uuid) : []
			)

		// The list is out while the checks are still pending.
		expect(tracks()).toEqual(["alive", "dead"])
		await waitFor(() => {
			expect(getFile).toHaveBeenCalledTimes(2)
		})

		act(() => {
			deadCheck.release()
		})
		await waitFor(() => {
			expect(tracks()).toEqual(["alive"])
		})
		await settle()
		await focus()

		// One check per stored track, one cleanup upload, and neither the patch nor its echo reads again.
		expect(uploadFileBytes).toHaveBeenCalledTimes(1)
		expect(counts()).toEqual({ list: 1, download: 3 })

		vi.setSystemTime(Date.now() + PLAYLISTS_STALE_TIME + 1)
		await focus()

		expect(counts()).toEqual({ list: 2, download: 3 })
		expect(tracks()).toEqual(["alive"])
		expect(getFile).toHaveBeenCalledTimes(2)
	})

	it.each<{ name: string; inner: DriveEvent }>([
		{
			name: "trashed",
			inner: { type: "fileTrash", uuid: FIRST_PLAYLIST_FILE_UUID, stableUUID: testUuid("stable"), newUUID: undefined }
		},
		{ name: "deleted", inner: { type: "fileDeletedPermanent", uuid: FIRST_PLAYLIST_FILE_UUID, stableUUID: testUuid("stable") } },
		{ name: "moved out", inner: { type: "fileMove", file: fakeJsonFile(FIRST_PLAYLIST_FILE_UUID, testUuid("elsewhere")) } },
		{ name: "moved in", inner: { type: "fileMove", file: fakeJsonFile(testUuid("incoming")) } },
		{ name: "restored", inner: { type: "fileRestore", file: fakeJsonFile(testUuid("restored")) } }
	])("a playlist file $name elsewhere is read on the next focus", async ({ inner }) => {
		await mountLoaded()

		handlePlaylistsDriveEvent(driveEvent(inner))
		await focus()

		expect(counts()).toEqual({ list: 2, download: 3 })
	})

	it.each<{ name: string; inner: DriveEvent }>([
		{
			name: "a file created in another directory",
			inner: { type: "fileNew", file: fakeJsonFile(testUuid("other"), testUuid("elsewhere")) }
		},
		{
			name: "an old version of a playlist file deleted",
			inner: { type: "fileDeletedPermanent", uuid: FIRST_PLAYLIST_FILE_UUID, stableUUID: undefined }
		},
		{
			name: "an edit retiring a playlist file's old version",
			inner: { type: "fileTrash", uuid: FIRST_PLAYLIST_FILE_UUID, stableUUID: testUuid("stable"), newUUID: testUuid("successor") }
		},
		{
			name: "an unrelated file trashed",
			inner: { type: "fileTrash", uuid: testUuid("unrelated"), stableUUID: testUuid("stable"), newUUID: undefined }
		}
	])("ignores $name", async ({ inner }) => {
		await mountLoaded()

		handlePlaylistsDriveEvent(driveEvent(inner))
		await focus()

		expect(counts()).toEqual({ list: 1, download: 3 })
	})

	it("a save landing mid-read leaves the cache unsynced, so the next focus reads again", async () => {
		let releaseListing: () => void = () => undefined

		listDirectory.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					releaseListing = () => {
						resolve({ dirs: [], files: PLAYLIST_FILE_UUIDS.map(uuid => fakeJsonFile(uuid)) })
					}
				})
		)

		renderHook(() => usePlaylistsQuery(), { wrapper })
		await waitFor(() => {
			expect(listDirectory).toHaveBeenCalledTimes(1)
		})

		await act(async () => {
			await createPlaylist("Road trip")
		})
		releaseListing()
		await settle()
		await focus()

		expect(counts()).toEqual({ list: 2, download: 3 })
	})

	// Through the real bridge, so the registration's categories are what is under test.
	it.each<SocketEvent>([
		{ type: "reconnecting" },
		{ type: "authSuccess" },
		{ type: "driveMalformed", driveMessageId: 0n },
		driveEvent({ type: "fileNew", file: fakeJsonFile(testUuid("remote")) })
	])("a socket $type reaching the registered handlers is read on the next focus", async event => {
		const unregister = registerPlaylistSocketHandlers()

		await socketBridge.start()
		await mountLoaded()

		socket.emit(event)
		await focus()
		unregister()

		expect(counts()).toEqual({ list: 2, download: 3 })
	})

	it("ignores this tab's own save echoing back", async () => {
		await mountLoaded()

		await act(async () => {
			await createPlaylist("Road trip")
		})
		handlePlaylistsDriveEvent(driveEvent({ type: "fileNew", file: fakeJsonFile(testUuid("ownsave")) }))
		await focus()

		expect(uploadFileBytes).toHaveBeenCalledTimes(1)
		expect(counts()).toEqual({ list: 1, download: 3 })
	})
})
