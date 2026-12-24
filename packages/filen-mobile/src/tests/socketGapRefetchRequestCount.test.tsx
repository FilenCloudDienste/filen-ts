// @vitest-environment happy-dom

// Request counts of the lists a socket gap (a background, a dropped socket) leaves stale, against a REAL
// QueryClient and socket store with the SDK boundary spied: each screen mounts the hooks its component does.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const h = vi.hoisted(() => ({
	sdk: {
		root: () => ({ uuid: "root" }),
		listDir: vi.fn(),
		listFavorites: vi.fn(),
		listDirRecursive: vi.fn(),
		listDirRecursiveWithPaths: vi.fn(),
		listNotes: vi.fn(),
		listNoteTags: vi.fn(),
		listIncomingContactRequests: vi.fn(),
		listOutgoingContactRequests: vi.fn()
	},
	sessionActive: true,
	refetchOnceWritten: vi.fn(),
	cacheDriveItem: vi.fn(),
	appState: new Set<(state: string) => void>(),
	focus: null as unknown as import("react").Context<boolean>
}))

vi.mock("react-native", () => ({
	AppState: {
		currentState: "active",
		addEventListener: (_type: string, handler: (state: string) => void) => {
			h.appState.add(handler)

			return { remove: () => h.appState.delete(handler) }
		}
	}
}))

vi.mock("expo-router", async () => {
	const { createContext, useContext, useEffect } = await import("react")

	h.focus = createContext(true)

	return {
		useLocalSearchParams: vi.fn(),
		useNavigation: vi.fn(),
		useFocusEffect: (effect: () => (() => void) | undefined) => {
			const focused = useContext(h.focus)

			useEffect(() => (focused ? effect() : undefined), [effect, focused])
		}
	}
})

vi.mock("@filen/sdk-rs", async () => ({ ...(await import("@/tests/mocks/sdkRs")), ErrorKind: {} }))
vi.mock("@/lib/auth", () => ({
	default: { getSdkClients: async () => ({ authedSdkClient: h.sdk }), isSessionActive: () => h.sessionActive }
}))
vi.mock("@/lib/cache", () => ({
	default: {
		rootUuid: "root",
		directoryUuidToAnyNormalDir: { get: (uuid: string) => (uuid === "uncached" ? undefined : { uuid }) },
		uuidToAnyDriveItem: { get: () => undefined },
		cacheDriveItem: h.cacheDriveItem,
		cacheNewFile: vi.fn(),
		cacheNewNormalDir: vi.fn()
	}
}))
vi.mock("@/features/cameraUpload/cameraUpload", () => ({
	default: { getConfig: async () => ({ enabled: true, remoteDir: { inner: [{ uuid: "camera" }] } }) }
}))
vi.mock("@/features/copy/copyRunner", () => ({ default: { refetchOnceWritten: h.refetchOnceWritten } }))
vi.mock("@/features/drive/clipboard", () => ({ cachedParentOf: vi.fn() }))
vi.mock("@/features/drive/socketCreateBatcher", () => ({ default: { flushNow: vi.fn() } }))
vi.mock("@/features/offline/offline", () => ({ default: { listFiles: async () => [], listDirectories: async () => ({ directories: [], files: [] }) } }))
vi.mock("@/features/drive/utils", () => ({ linkPasswordState: vi.fn(), linkedRootOf: vi.fn() }))
vi.mock("@/lib/sdkErrors", () => ({ unwrapSdkError: vi.fn() }))
vi.mock("@/hooks/useDrivePath", () => ({ DRIVE_PATH_TYPES: ["drive", "favorites", "offline", "photos"] }))
vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapParentUuid: () => null,
	unwrapFileMeta: (file: unknown) => file,
	unwrapDirMeta: (dir: unknown) => dir,
	unwrappedFileIntoDriveItem: (file: { uuid: string }) => ({ type: "file", data: file }),
	unwrappedDirIntoDriveItem: (dir: { uuid: string }) => ({ type: "directory", data: dir })
}))
vi.mock("@/queries/client", async () => ({
	...(await (await import("@/tests/mocks/queryClient")).createQueryClientMock({ trackServerReads: true })),
	preserveArrayIdentity: (_prev: unknown, next: unknown) => next
}))

import { render, cleanup, act } from "@testing-library/react"
import { QueryClientProvider, onlineManager } from "@tanstack/react-query"
import { type ReactNode } from "react"
import queryClient from "@/queries/client"
import useSocketStore from "@/stores/useSocket.store"
import { noteSocketDataEvent } from "@/queries/socketSession"
import useRefetchAfterSocketGap from "@/hooks/useRefetchAfterSocketGap"
import useNotesQuery, { BASE_QUERY_KEY as NOTES_KEY, notesQueryGet, notesQueryPatch, notesQueryReadForNewNote } from "@/features/notes/queries/useNotesQuery"
import useNotesTagsQuery, { BASE_QUERY_KEY as TAGS_KEY, notesTagsQueryUpdate } from "@/features/notes/queries/useNotesTags.query"
import useContactRequestsQuery, {
	BASE_QUERY_KEY as REQUESTS_KEY,
	contactRequestsQueryUpdate
} from "@/features/contacts/queries/useContactRequests.query"
import useDriveItemsQuery, {
	driveItemsQueryFindFileInNormalParent,
	driveItemsQueryGet,
	driveItemsQueryKey,
	driveItemsQueryMarkAllStale,
	driveItemsQueryMoveFileInPhotos,
	driveItemsQueryRemoveDirectoryFromPhotos,
	driveItemsQueryRestoreDirectoryToPhotos,
	driveItemsQueryRefetchAfterSocketGap,
	driveItemsQueryUpdate,
	driveItemsQueryUpsertManyForNormalParent,
	driveItemsQueryUpsertManyIntoPhotos
} from "@/features/drive/queries/useDriveItems.query"
import useDriveListingGapRefetch from "@/features/drive/hooks/useDriveListingGapRefetch"
import { listCameraUploadRemote, remoteListingPosition } from "@/features/cameraUpload/remoteListing"
import type { DrivePath } from "@/hooks/useDrivePath"
import type { AnyNormalDir } from "@filen/sdk-rs"
import type { DriveItem, Note, NoteTag } from "@/types"

const MINUTE = 60_000
const cameraDir = { inner: [{ uuid: "camera" }] } as unknown as AnyNormalDir

const Notes = () => {
	const notes = useNotesQuery()
	const tags = useNotesTagsQuery()

	useRefetchAfterSocketGap({
		reads: [
			{ queryKey: [NOTES_KEY], read: notes.refetch },
			{ queryKey: [TAGS_KEY], read: tags.refetch }
		]
	})

	return null
}

const Badge = () => {
	const requests = useContactRequestsQuery()

	useRefetchAfterSocketGap({ reads: [{ queryKey: [REQUESTS_KEY], read: requests.refetch, minAgeMs: MINUTE }] })

	return null
}

const Listing = ({ path, enabled = true }: { path: DrivePath; enabled?: boolean }) => {
	useDriveItemsQuery({ path }, { enabled })
	useDriveListingGapRefetch(path, enabled)

	return null
}

const drive = (uuid: string | null) => <Listing path={{ type: "drive", uuid }} />
const photos = <Listing path={{ type: "photos", uuid: "camera" }} />

function tree(...screens: [ReactNode, boolean][]) {
	return (
		<QueryClientProvider client={queryClient}>
			{screens.map(([screen, focused], index) => (
				<h.focus.Provider
					key={index}
					value={focused}
				>
					{screen}
				</h.focus.Provider>
			))}
		</QueryClientProvider>
	)
}

async function settle(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 15))
	})
}

async function mount(...screens: [ReactNode, boolean][]) {
	const view = render(tree(...screens))

	await settle()

	return async (...next: [ReactNode, boolean][]) => {
		view.rerender(tree(...next))
		await settle()
	}
}

function pass(ms: number): void {
	vi.setSystemTime(Date.now() + ms)
}

function connect(): void {
	act(() => useSocketStore.getState().setState("connected"))
}

function drop(): void {
	act(() => useSocketStore.getState().setState("disconnected"))
}

function appState(...states: string[]): void {
	for (const state of states) {
		for (const handler of h.appState) {
			handler(state)
		}
	}
}

// iOS can report "inactive" in between.
function foreground(): void {
	appState("background", "inactive", "active")
}

// Leaves the app for a while and comes back; the socket is up a second after.
async function backgroundStay(ms = 10 * MINUTE): Promise<void> {
	pass(MINUTE)
	drop()
	pass(ms)
	foreground()
	pass(1000)
	connect()
	await settle()
}

const photosParams = { path: { type: "photos" as const, uuid: "camera" } }
const row = (uuid: string) => ({ type: "file", data: { uuid } }) as unknown as DriveItem
const uuidsIn = (params: Parameters<typeof driveItemsQueryGet>[0]) => driveItemsQueryGet(params)?.map(item => item.data.uuid)

// Holds the next call of `spy` until the returned function answers it.
function holdNext(spy: ReturnType<typeof vi.fn>): (value: unknown) => Promise<void> {
	let resolve = (_value: unknown) => {}

	spy.mockImplementationOnce(() => new Promise(r => (resolve = r)))

	return async value => {
		resolve(value)
		await settle()
	}
}

const listed = () => h.sdk.listDir.mock.calls.map(([dir]) => (dir as { uuid?: string; inner?: [{ uuid: string }] }).uuid ?? "root")

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000_000_000 })
	queryClient.clear()
	useSocketStore.setState({ state: "disconnected", connectedAt: 0, disconnectedAt: 0 })

	for (const spy of Object.values(h.sdk)) {
		if (vi.isMockFunction(spy)) {
			spy.mockReset().mockResolvedValue([])
		}
	}

	for (const spy of [h.sdk.listDir, h.sdk.listFavorites, h.sdk.listDirRecursive, h.sdk.listDirRecursiveWithPaths]) {
		spy.mockResolvedValue({ dirs: [], files: [] })
	}

	h.sdk.listNotes.mockResolvedValue([{ uuid: "n1", encryptionKey: "k", title: "server" }])
	h.refetchOnceWritten.mockReset().mockReturnValue(false)
	h.sessionActive = true
})

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
	vi.useRealTimers()
})

describe("cold start", () => {
	it("a mount read the socket's first connection follows is the only one", async () => {
		await mount([drive(null), true], [<Notes key="n" />, true])
		pass(3000)
		connect()
		await settle()

		expect(h.sdk.listDir).toHaveBeenCalledTimes(1)
		expect(h.sdk.listNotes).toHaveBeenCalledTimes(1)
		expect(h.sdk.listNoteTags).toHaveBeenCalledTimes(1)
	})

	it("a list read by a background launch hours earlier is read again on the first connection", async () => {
		await mount([drive(null), true], [<Notes key="n" />, true])
		pass(120 * MINUTE)
		connect()
		await settle()

		expect(h.sdk.listDir).toHaveBeenCalledTimes(2)
		expect(h.sdk.listNotes).toHaveBeenCalledTimes(2)
	})
})

describe("drive listings", () => {
	it("reads the focused listing once per gap, and the ones behind it only when they regain focus", async () => {
		const show = await mount([drive(null), false], [drive("sub"), true])

		connect()
		await settle()
		h.sdk.listDir.mockClear()

		await backgroundStay()

		expect(listed()).toEqual(["sub"])

		await show([drive(null), true])

		expect(listed()).toEqual(["sub", "root"])

		await show([drive(null), false])
		await show([drive(null), true])

		expect(listed()).toEqual(["sub", "root"])
	})

	it("a patch to a hidden listing doesn't make it look read", async () => {
		const show = await mount([drive(null), false])

		connect()
		await backgroundStay()
		driveItemsQueryUpdate({
			params: { path: { type: "drive", uuid: null } },
			updater: prev => [...prev, { type: "file", data: { uuid: "patched" } } as unknown as DriveItem]
		})
		h.sdk.listDir.mockClear()

		await show([drive(null), true])

		expect(h.sdk.listDir).toHaveBeenCalledTimes(1)
		expect(driveItemsQueryGet({ path: { type: "drive", uuid: null } })).toEqual([])
	})

	it("a dropped socket in the foreground counts as a gap", async () => {
		await mount([<Listing key="f" path={{ type: "favorites", uuid: null }} />, true])
		connect()
		pass(MINUTE)
		act(() => useSocketStore.getState().setState("reconnecting"))
		connect()
		await settle()

		expect(h.sdk.listFavorites).toHaveBeenCalledTimes(2)
	})

	it("an online flip and the reconnect share one read, whichever comes first", async () => {
		await mount([drive(null), true])
		connect()

		for (const socketFirst of [true, false]) {
			h.sdk.listDir.mockClear()
			pass(MINUTE)
			drop()
			onlineManager.setOnline(false)
			pass(MINUTE)

			if (socketFirst) {
				connect()
				onlineManager.setOnline(true)
			} else {
				onlineManager.setOnline(true)
				await settle()
				pass(2000)
				connect()
			}

			await settle()

			expect(h.sdk.listDir).toHaveBeenCalledTimes(1)
		}
	})

	it("joins the flip's read of a list whose offline read failed", async () => {
		await mount([drive(null), true])
		connect()
		pass(MINUTE)
		drop()
		h.sdk.listDir.mockRejectedValueOnce(new Error("offline"))
		await act(async () => {
			await queryClient.refetchQueries()
		})
		h.sdk.listDir.mockClear()
		onlineManager.setOnline(false)
		pass(MINUTE)
		onlineManager.setOnline(true)
		connect()
		await settle()

		expect(h.sdk.listDir).toHaveBeenCalledTimes(1)
	})

	it("leaves a listing a copy writes into to the copy's own refetch", async () => {
		await mount([drive("sub"), true])
		connect()
		h.refetchOnceWritten.mockReturnValue(true)
		h.sdk.listDir.mockClear()

		await backgroundStay()

		expect(h.refetchOnceWritten).toHaveBeenCalledExactlyOnceWith({ type: "drive", uuid: "sub" })
		expect(h.sdk.listDir).not.toHaveBeenCalled()
	})

	it("an upload, a rename and a trash landing during the read stay on top of its older snapshot", async () => {
		const sub = { path: { type: "drive" as const, uuid: "sub" } }
		const snapshot = { dirs: [], files: [{ uuid: "kept" }, { uuid: "renamed" }, { uuid: "trashed" }] }

		h.sdk.listDir.mockResolvedValue(snapshot)
		await mount([drive("sub"), true])
		connect()

		const answer = holdNext(h.sdk.listDir)

		await backgroundStay()
		driveItemsQueryUpsertManyForNormalParent({ parentUuid: "sub", items: [row("uploaded")] })
		driveItemsQueryUpdate({
			params: sub,
			updater: prev => prev.map(item => (item.data.uuid === "renamed" ? ({ ...item, name: "new" } as unknown as DriveItem) : item))
		})
		driveItemsQueryUpdate({ params: sub, updater: prev => prev.filter(item => item.data.uuid !== "trashed") })
		h.cacheDriveItem.mockClear()

		const seen = new Set<string>()
		const unsubscribe = queryClient.getQueryCache().subscribe(() => seen.add(String(uuidsIn(sub))))

		await answer({ ...snapshot, files: [...snapshot.files, { uuid: "remote" }] })
		unsubscribe()

		expect(uuidsIn(sub)).toEqual(["kept", "renamed", "remote", "uploaded"])
		expect(driveItemsQueryGet(sub)?.[1]).toMatchObject({ name: "new" })
		// The snapshot never shows without the writes, and its older rows don't stay in the uuid caches.
		expect([...seen].filter(uuids => uuids.includes("trashed") || !uuids.includes("uploaded"))).toEqual([])
		expect(h.cacheDriveItem.mock.calls.map(([item]) => (item as DriveItem).data.uuid)).toEqual(
			expect.arrayContaining(["renamed", "uploaded"])
		)
		expect(h.sdk.listDir).toHaveBeenCalledTimes(2)

		// Applied once: a later read shows the server's state.
		await act(async () => {
			await queryClient.refetchQueries()
		})

		expect(uuidsIn(sub)).toEqual(["kept", "renamed", "trashed"])
	})

	it("a first read under way across the gap shows its answer, then the listing is read once more", async () => {
		const sub = { path: { type: "drive" as const, uuid: "sub" } }

		connect()

		const answer = holdNext(h.sdk.listDir)

		await mount([drive("sub"), true])
		await backgroundStay()
		pass(MINUTE)
		drop()
		connect()
		await settle()

		expect(h.sdk.listDir).toHaveBeenCalledTimes(1)

		const answerAgain = holdNext(h.sdk.listDir)

		await answer({ dirs: [], files: [{ uuid: "old" }] })

		expect(uuidsIn(sub)).toEqual(["old"])

		await answerAgain({ dirs: [], files: [{ uuid: "old" }, { uuid: "remote" }] })

		expect(uuidsIn(sub)).toEqual(["old", "remote"])
		expect(h.sdk.listDir).toHaveBeenCalledTimes(2)
	})

	it("a first read under way across the gap isn't followed by another once its screen is gone", async () => {
		connect()

		const answer = holdNext(h.sdk.listDir)
		const show = await mount([drive("sub"), true])

		await backgroundStay()
		await show()
		await answer({ dirs: [], files: [] })

		expect(h.sdk.listDir).toHaveBeenCalledTimes(1)
	})

	it("the write survives a preview's read of the same directory too", async () => {
		const sub = { path: { type: "drive" as const, uuid: "sub" } }

		await mount([drive("sub"), true])
		pass(MINUTE)
		connect()

		const answer = holdNext(h.sdk.listDir)
		const found = driveItemsQueryFindFileInNormalParent("sub", "stable", undefined)

		await settle()
		driveItemsQueryUpsertManyForNormalParent({ parentUuid: "sub", items: [row("uploaded")] })
		await answer({ dirs: [], files: [] })
		await found

		expect(uuidsIn(sub)).toEqual(["uploaded"])
	})

	it("never reads the offline listing for it", async () => {
		await mount([<Listing key="o" path={{ type: "offline", uuid: null }} />, true])
		connect()
		await backgroundStay()

		expect(h.refetchOnceWritten).not.toHaveBeenCalled()
	})
})

describe("photos", () => {
	it("takes over the walk camera upload's foreground pass started", async () => {
		await mount([photos, true])
		connect()
		h.sdk.listDirRecursiveWithPaths.mockClear()
		pass(MINUTE)
		drop()
		pass(10 * MINUTE)

		const passPosition = remoteListingPosition()

		h.sdk.listDirRecursiveWithPaths.mockResolvedValue({ dirs: [], files: [{ file: { uuid: "p1" } }] })
		foreground()

		const uploadPass = listCameraUploadRemote({ remoteDir: cameraDir, since: passPosition })

		pass(1000)
		connect()
		await settle()
		await uploadPass

		expect(h.sdk.listDirRecursiveWithPaths).toHaveBeenCalledTimes(1)
		expect(driveItemsQueryGet({ path: { type: "photos", uuid: "camera" } })).toHaveLength(1)
	})

	// The biometric prompt makes the app inactive and active again, without a background in between.
	it("still takes over that walk after the app was only inactive", async () => {
		await mount([photos, true])
		connect()
		h.sdk.listDirRecursiveWithPaths.mockClear()
		pass(MINUTE)
		drop()
		pass(10 * MINUTE)

		const passPosition = remoteListingPosition()

		foreground()

		const uploadPass = listCameraUploadRemote({ remoteDir: cameraDir, since: passPosition })

		pass(900)
		appState("inactive", "active")
		pass(100)
		connect()
		await settle()
		await uploadPass

		expect(h.sdk.listDirRecursiveWithPaths).toHaveBeenCalledTimes(1)
	})

	it("walks once itself when no pass did, and a later refetch walks afresh", async () => {
		await mount([photos, true])
		connect()
		h.sdk.listDirRecursiveWithPaths.mockClear()

		await backgroundStay()

		expect(h.sdk.listDirRecursiveWithPaths).toHaveBeenCalledTimes(1)

		await act(async () => {
			await queryClient.invalidateQueries({ refetchType: "active" })
		})

		expect(h.sdk.listDirRecursiveWithPaths).toHaveBeenCalledTimes(2)
	})

	it("doesn't take over a walk from before the socket dropped", async () => {
		await mount([photos, true])
		connect()
		pass(MINUTE)
		await listCameraUploadRemote({ remoteDir: cameraDir })
		h.sdk.listDirRecursiveWithPaths.mockClear()
		drop()
		connect()
		await settle()

		expect(h.sdk.listDirRecursiveWithPaths).toHaveBeenCalledTimes(1)
	})

	// Camera upload's foreground pass: its walk settles, then what it uploads patches the grid.
	async function walkThenUpload(): Promise<void> {
		const position = remoteListingPosition()

		foreground()
		await listCameraUploadRemote({ remoteDir: cameraDir, since: position })
		pass(3000)
		h.sdk.listDirRecursiveWithPaths.mockResolvedValue({ dirs: [], files: [{ file: { uuid: "uploaded" } }, { file: { uuid: "remote" } }] })
		driveItemsQueryUpdate({ params: photosParams, updater: prev => [...prev, row("uploaded")] })
	}

	it("a hidden grid focused after an upload walks afresh instead of taking over the walk before it", async () => {
		const show = await mount([photos, false])

		connect()
		pass(MINUTE)
		drop()
		pass(10 * MINUTE)
		connect()
		await walkThenUpload()
		await show([photos, true])

		expect(uuidsIn(photosParams)).toEqual(["uploaded", "remote"])
	})

	it("a socket back only after the first upload doesn't roll it back", async () => {
		await mount([photos, true])
		connect()
		pass(MINUTE)
		drop()
		pass(10 * MINUTE)
		await walkThenUpload()
		connect()
		await settle()

		expect(uuidsIn(photosParams)).toEqual(["uploaded", "remote"])
	})

	it("uploads and a trash landing during its walk stay, without a second walk", async () => {
		h.sdk.listDirRecursiveWithPaths.mockResolvedValue({ dirs: [], files: [{ file: { uuid: "trashed" } }] })
		await mount([photos, true])
		connect()
		h.sdk.listDirRecursiveWithPaths.mockClear()

		const answer = holdNext(h.sdk.listDirRecursiveWithPaths)

		await backgroundStay()

		for (const uuid of ["first", "second"]) {
			driveItemsQueryUpdate({ params: photosParams, updater: prev => [...prev, row(uuid)] })
		}

		driveItemsQueryUpdate({ params: photosParams, updater: prev => prev.filter(item => item.data.uuid !== "trashed") })
		await answer({ dirs: [], files: [{ file: { uuid: "trashed" } }] })

		expect(uuidsIn(photosParams)).toEqual(["first", "second"])
		expect(h.sdk.listDirRecursiveWithPaths).toHaveBeenCalledTimes(1)
	})

	it("an upload landing during the grid's first walk isn't lost", async () => {
		const answer = holdNext(h.sdk.listDirRecursiveWithPaths)

		await mount([photos, true])
		driveItemsQueryUpsertManyIntoPhotos([{ parentUuid: "camera", item: row("uploaded") }])
		await settle()

		expect(driveItemsQueryGet(photosParams)).toBeUndefined()

		await answer({ dirs: [], files: [{ file: { uuid: "remote" } }] })

		expect(uuidsIn(photosParams)).toEqual(["remote", "uploaded"])
	})

	it.each([
		["a socket event", () => noteSocketDataEvent()],
		["an upload", () => driveItemsQueryUpdate({ params: photosParams, updater: prev => [...prev, row("uploaded")] })]
	])("a hidden grid doesn't walk again on focus because %s landed during its walk", async (_name, during) => {
		// As restored from an earlier launch.
		queryClient.setQueryData(driveItemsQueryKey(photosParams), [])

		const answer = holdNext(h.sdk.listDirRecursiveWithPaths)
		const show = await mount([photos, false])

		pass(1000)
		connect()
		during()
		await answer({ dirs: [], files: [] })
		pass(MINUTE)
		await show([photos, true])

		expect(h.sdk.listDirRecursiveWithPaths).toHaveBeenCalledTimes(1)
	})

	// The tab is mounted at launch and reads its listing once it is opened, when camera upload may be walking already.
	describe("opened after camera upload started its walk", () => {
		const unopened = (
			<Listing
				path={{ type: "photos", uuid: "camera" }}
				enabled={false}
			/>
		)
		const walks = () => h.sdk.listDirRecursiveWithPaths.mock.calls.length
		const restore = () => queryClient.setQueryData(driveItemsQueryKey(photosParams), [row("p1")], { updatedAt: Date.now() - MINUTE })
		const walk = () => listCameraUploadRemote({ remoteDir: cameraDir, since: remoteListingPosition() })

		let day = 0

		// Past the patches of every test before: the module remembers when the last one was.
		beforeEach(() => pass(++day * 24 * 60 * MINUTE))

		it("takes over that walk, but not again for a refetch", async () => {
			restore()

			const show = await mount([unopened, true])
			const answer = holdNext(h.sdk.listDirRecursiveWithPaths)
			const uploadPass = walk()

			pass(2000)
			await show([photos, true])

			expect(walks()).toBe(1)

			await answer({ dirs: [], files: [{ file: { uuid: "p1" } }, { file: { uuid: "p2" } }] })
			await uploadPass

			expect(uuidsIn(photosParams)).toEqual(["p1", "p2"])
			expect(walks()).toBe(1)

			await act(async () => {
				await queryClient.refetchQueries()
			})

			expect(walks()).toBe(2)
		})

		it("takes over a walk that just finished", async () => {
			restore()

			const show = await mount([unopened, true])

			await walk()
			pass(3000)
			await show([photos, true])

			expect(walks()).toBe(1)
		})

		it("takes over a walk followed by a restore outside the tree", async () => {
			restore()

			const show = await mount([unopened, true])

			await walk()
			pass(1000)
			driveItemsQueryRestoreDirectoryToPhotos({ dirUuid: "docs", parentUuid: "root" })
			await settle()
			await show([photos, true])

			expect(walks()).toBe(1)
		})

		it("walks afresh for a refetch while the taken over walk is under way", async () => {
			restore()

			const show = await mount([unopened, true])
			const answer = holdNext(h.sdk.listDirRecursiveWithPaths)
			const uploadPass = walk()

			await show([photos, true])
			h.sdk.listDirRecursiveWithPaths.mockResolvedValue({ dirs: [], files: [{ file: { uuid: "fresh" } }] })
			await act(async () => {
				await queryClient.refetchQueries()
			})
			await answer({ dirs: [], files: [] })
			await uploadPass

			expect(uuidsIn(photosParams)).toEqual(["fresh"])
			expect(walks()).toBe(2)
		})

		it.each([
			["an upload", restore, () => driveItemsQueryUpdate({ params: photosParams, updater: prev => [...prev, row("uploaded")] })],
			// The walk still lists it, and nothing would take it away again.
			[
				"a trash of a photo the grid doesn't hold",
				restore,
				() => driveItemsQueryUpdate({ params: photosParams, updater: prev => prev })
			],
			// A grid that was never read takes no patch, so nothing tells of the upload.
			[
				"an upload the unread grid didn't take",
				() => {},
				() => driveItemsQueryUpsertManyIntoPhotos([{ parentUuid: "camera", item: row("uploaded") }])
			],
			// Whether it lies below the camera upload root is not known, so no patch adds it.
			[
				"an upload into a directory that isn't cached",
				restore,
				() => driveItemsQueryUpsertManyIntoPhotos([{ parentUuid: "uncached", item: row("uploaded") }])
			],
			[
				"a file moved into a directory that isn't cached",
				restore,
				() =>
					driveItemsQueryMoveFileInPhotos({
						item: { type: "file", data: { uuid: "moved", parent: "uncached" } } as unknown as Extract<DriveItem, { type: "file" }>,
						previousParentUuid: "root",
						updater: prev => prev
					})
			],
			[
				"a directory moved into the tree",
				restore,
				() => driveItemsQueryRemoveDirectoryFromPhotos({ dirUuid: "album", newParentUuid: "camera", previousParentUuid: "root" })
			],
			[
				"a directory restored into the tree",
				restore,
				() => driveItemsQueryRestoreDirectoryToPhotos({ dirUuid: "album", parentUuid: "camera" })
			],
			[
				"a restore of the camera upload directory",
				restore,
				() => driveItemsQueryRestoreDirectoryToPhotos({ dirUuid: "camera", parentUuid: "root" })
			],
			["a socket gap", restore, () => (drop(), connect())],
			// Changes that reached no patch only mark the grid stale.
			["a drive event that couldn't be read", restore, () => driveItemsQueryMarkAllStale()],
			["a copy into it that missed socket events", restore, () => driveItemsQueryRefetchAfterSocketGap("camera")]
		])("walks afresh when the walk was followed by %s", async (_name, before, after) => {
			before()

			const show = await mount([unopened, true])

			connect()
			await walk()
			pass(1000)
			after()
			await settle()
			await show([photos, true])

			expect(walks()).toBe(2)
		})
	})

	it("doesn't walk while hidden", async () => {
		await mount([photos, false])
		connect()
		h.sdk.listDirRecursiveWithPaths.mockClear()

		await backgroundStay()

		expect(h.sdk.listDirRecursiveWithPaths).not.toHaveBeenCalled()
	})
})

describe("notes", () => {
	const note = (uuid: string) => ({ uuid, encryptionKey: "k", title: uuid })
	const shown = () => notesQueryGet()?.map(({ title }) => title)

	it("reads the list and its tags on focus, not while the tab is hidden", async () => {
		const show = await mount([<Notes key="n" />, false])

		connect()
		await backgroundStay()

		expect(h.sdk.listNotes).toHaveBeenCalledTimes(1)

		await show([<Notes key="n" />, true])

		expect(h.sdk.listNotes).toHaveBeenCalledTimes(2)
		expect(h.sdk.listNoteTags).toHaveBeenCalledTimes(2)
	})

	it("a write landing during a read isn't reverted by it, nor read again for", async () => {
		await mount([<Notes key="n" />, true])
		connect()
		h.sdk.listNotes.mockClear()

		const answer = holdNext(h.sdk.listNotes)

		await backgroundStay()

		const seen: (string | undefined)[] = []
		const unsubscribe = queryClient.getQueryCache().subscribe(() => seen.push(notesQueryGet()?.[0]?.title))

		notesQueryPatch("n1", () => ({ title: "renamed" }) as Partial<Note>)
		await answer([
			{ uuid: "n1", encryptionKey: "k", title: "server" },
			{ uuid: "n2", encryptionKey: "k", title: "remote" }
		])
		unsubscribe()

		expect(new Set(seen)).toEqual(new Set(["renamed"]))
		expect(notesQueryGet()?.map(note => note.uuid)).toEqual(["n1", "n2"])
		expect(h.sdk.listNotes).toHaveBeenCalledTimes(1)
	})

	it.each([
		["first", undefined],
		["later", [{ uuid: "n1", title: "restored" }]]
	])("notes created during the list's %s read don't hold it back, and share the one after it", async (_name, restored) => {
		if (restored) {
			queryClient.setQueryData([NOTES_KEY], restored)
		}

		const answer = holdNext(h.sdk.listNotes)

		await mount([<Notes key="n" />, true])

		const answerAgain = holdNext(h.sdk.listNotes)

		for (const uuid of ["n2", "n3", "n4", "n5"]) {
			void notesQueryReadForNewNote(uuid)
			await settle()
		}

		notesQueryPatch("n1", () => ({ title: "renamed" }) as Partial<Note>)

		expect(h.sdk.listNotes).toHaveBeenCalledTimes(1)

		await answer([note("n1"), note("n2")])

		expect(shown()).toEqual(["renamed", "n2"])
		expect(h.sdk.listNotes).toHaveBeenCalledTimes(2)

		await answerAgain(["n1", "n2", "n3", "n4", "n5"].map(note))

		expect(shown()).toEqual(["n1", "n2", "n3", "n4", "n5"])
		expect(h.sdk.listNotes).toHaveBeenCalledTimes(2)
	})

	it("notes created during the read for a new one are read for once more, unless it lists them", async () => {
		await mount([<Notes key="n" />, true])
		h.sdk.listNotes.mockClear()

		const answers = [holdNext(h.sdk.listNotes)]

		void notesQueryReadForNewNote("n2")
		await settle()
		answers.push(holdNext(h.sdk.listNotes))
		void notesQueryReadForNewNote("n3")
		void notesQueryReadForNewNote("n4")
		await answers[0]?.([note("n2"), note("n3")])

		expect(shown()).toEqual(["n2", "n3"])
		expect(h.sdk.listNotes).toHaveBeenCalledTimes(2)

		void notesQueryReadForNewNote("n5")
		await answers[1]?.(["n2", "n3", "n4", "n5"].map(note))

		expect(shown()).toEqual(["n2", "n3", "n4", "n5"])
		expect(h.sdk.listNotes).toHaveBeenCalledTimes(2)
	})

	it("a new note no read lists is asked for once, also after a failed one", async () => {
		await mount([<Notes key="n" />, true])
		h.sdk.listNotes.mockClear()

		await act(() => notesQueryReadForNewNote("gone"))

		expect(h.sdk.listNotes).toHaveBeenCalledTimes(1)

		h.sdk.listNotes.mockRejectedValueOnce(new Error("offline"))
		await act(() => notesQueryReadForNewNote("n2"))

		expect(h.sdk.listNotes).toHaveBeenCalledTimes(2)

		h.sdk.listNotes.mockResolvedValue([note("n2")])
		await act(() => notesQueryReadForNewNote("n2"))

		expect(h.sdk.listNotes).toHaveBeenCalledTimes(3)
		expect(shown()).toEqual(["n2"])
	})

	// The row this account had before it was removed from the note says nothing about what the read brought.
	it("a note listed from before is read for again after the read under way, once", async () => {
		await mount([<Notes key="n" />, true])
		queryClient.setQueryData([NOTES_KEY], [note("n1"), { ...note("shared"), title: "before" }])
		h.sdk.listNotes.mockClear()

		const answer = holdNext(h.sdk.listNotes)

		connect()
		await backgroundStay()

		expect(h.sdk.listNotes).toHaveBeenCalledTimes(1)

		const answerAgain = holdNext(h.sdk.listNotes)

		void notesQueryReadForNewNote("shared")
		await settle()
		await answer([note("n1"), { ...note("shared"), title: "before" }])

		expect(h.sdk.listNotes).toHaveBeenCalledTimes(2)

		await answerAgain([note("n1"), { ...note("shared"), title: "after" }])

		expect(shown()).toEqual(["n1", "after"])
		expect(h.sdk.listNotes).toHaveBeenCalledTimes(2)
	})

	it("a logout during the list's read ends the reading for new notes", async () => {
		const answer = holdNext(h.sdk.listNotes)

		await mount([<Notes key="n" />, true])

		const reading = notesQueryReadForNewNote("n2")

		h.sessionActive = false
		await answer([])
		await reading

		expect(h.sdk.listNotes).toHaveBeenCalledTimes(1)

		h.sessionActive = true
		await act(() => notesQueryReadForNewNote("n3"))

		expect(h.sdk.listNotes).toHaveBeenCalledTimes(2)
	})

	it("a new note reads a list stamped ahead of a clock set back", async () => {
		await mount([<Notes key="n" />, true])
		queryClient.setQueryData([NOTES_KEY], [{ uuid: "n1", title: "ahead" }], { updatedAt: Date.now() + 60 * MINUTE })
		h.sdk.listNotes.mockClear()

		await act(() => notesQueryReadForNewNote("n2"))

		expect(h.sdk.listNotes).toHaveBeenCalledTimes(1)
		expect(shown()).toEqual(["server"])
		expect(queryClient.getQueryState([NOTES_KEY])).toMatchObject({ fetchStatus: "idle", isInvalidated: false })
	})

	it("a socket event during the hidden tab's first read doesn't make its focus read again", async () => {
		const answer = holdNext(h.sdk.listNotes)
		const show = await mount([<Notes key="n" />, false])

		connect()
		noteSocketDataEvent()
		await answer([])
		pass(MINUTE)
		await show([<Notes key="n" />, true])

		expect(h.sdk.listNotes).toHaveBeenCalledTimes(1)
	})

	it("a tag created and one deleted during the tags read stay so", async () => {
		const tag = (uuid: string) => ({ uuid, name: uuid }) as unknown as NoteTag

		h.sdk.listNoteTags.mockResolvedValue([tag("kept"), tag("deleted")])
		await mount([<Notes key="n" />, true])
		connect()
		h.sdk.listNoteTags.mockClear()

		const answer = holdNext(h.sdk.listNoteTags)

		await backgroundStay()
		notesTagsQueryUpdate({ updater: prev => [...prev.filter(t => t.uuid !== "created"), tag("created")] })
		notesTagsQueryUpdate({ updater: prev => prev.filter(t => t.uuid !== "deleted") })
		await answer([tag("kept"), tag("deleted")])

		expect(queryClient.getQueryData<NoteTag[]>([TAGS_KEY])?.map(t => t.uuid)).toEqual(["kept", "created"])
		expect(h.sdk.listNoteTags).toHaveBeenCalledTimes(1)
	})
})

describe("contact requests badge", () => {
	it("reads after a gap, but not again within its minimum age", async () => {
		await mount([<Badge key="b" />, true])
		connect()
		await backgroundStay()

		expect(h.sdk.listIncomingContactRequests).toHaveBeenCalledTimes(2)

		pass(5000)
		drop()
		pass(5000)
		connect()
		await settle()

		expect(h.sdk.listIncomingContactRequests).toHaveBeenCalledTimes(2)
	})

	it("a request answered during the read doesn't come back", async () => {
		h.sdk.listIncomingContactRequests.mockResolvedValue([{ uuid: "answered" }])
		await mount([<Badge key="b" />, true])
		connect()

		const answer = holdNext(h.sdk.listIncomingContactRequests)

		await backgroundStay()
		contactRequestsQueryUpdate({
			updater: prev => ({ ...prev, incoming: prev.incoming.filter(request => request.uuid !== "answered") })
		})
		await answer([{ uuid: "answered" }, { uuid: "new" }])

		expect(queryClient.getQueryData([REQUESTS_KEY])).toEqual({ incoming: [{ uuid: "new" }], outgoing: [] })
	})

	it("a check held back by the minimum age is made up on the next focus", async () => {
		const show = await mount([<Badge key="b" />, true])

		connect()
		pass(20_000)
		drop()
		pass(20_000)
		connect()
		await settle()

		expect(h.sdk.listIncomingContactRequests).toHaveBeenCalledTimes(1)

		pass(MINUTE)
		await show([<Badge key="b" />, false])
		await show([<Badge key="b" />, true])

		expect(h.sdk.listIncomingContactRequests).toHaveBeenCalledTimes(2)
	})

	it("a check held back by the minimum age runs once that has passed, without a focus change", async () => {
		await mount([<Badge key="b" />, true])
		connect()
		pass(20_000)
		drop()
		pass(20_000)
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now() })
		connect()

		const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

		await advance(19_000)

		expect(h.sdk.listIncomingContactRequests).toHaveBeenCalledTimes(1)

		await advance(2000)

		expect(h.sdk.listIncomingContactRequests).toHaveBeenCalledTimes(2)

		await advance(5 * MINUTE)

		expect(h.sdk.listIncomingContactRequests).toHaveBeenCalledTimes(2)
	})

	it("a held back check doesn't outlive the focus", async () => {
		const show = await mount([<Badge key="b" />, true])

		connect()
		pass(20_000)
		drop()
		pass(20_000)
		connect()
		await show([<Badge key="b" />, false])
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now() })
		await act(async () => void (await vi.advanceTimersByTimeAsync(5 * MINUTE)))

		expect(h.sdk.listIncomingContactRequests).toHaveBeenCalledTimes(1)
	})
})
