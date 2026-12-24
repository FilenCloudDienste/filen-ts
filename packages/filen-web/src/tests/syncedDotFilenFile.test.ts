import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { File, SocketEvent } from "@filen/sdk-rs"
import type { SyncedFileCodec, SyncedFileSdk } from "@/lib/syncedDotFilenFile"
import { driveEvent, driveFile, hexUuid } from "@/tests/support/videoDrive"

// The syncing itself, against a drive whose socket events arrive as the server sends them: an upload's own echo
// before the upload answers, and the directory known only once this session found or created it.

const { handlers, forgotten } = vi.hoisted(() => ({
	handlers: new Map<string, Set<(event: SocketEvent) => void>>(),
	forgotten: new Set<() => void>()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/lib/sdk/socket", () => ({
	registerSocketHandler: (type: string, handler: (event: SocketEvent) => void) => {
		const registered = handlers.get(type) ?? new Set()

		registered.add(handler)
		handlers.set(type, registered)

		return () => registered.delete(handler)
	}
}))
vi.mock("@/lib/dotFilen", () => ({
	dotFilenSubdirUuid: () => null,
	findDotFilenSubdir: () => Promise.resolve(null),
	getDotFilenSubdir: () => Promise.resolve("office"),
	noteDotFilenFile: () => undefined,
	onDotFilenSubdirForgotten: (_name: string, listener: () => void) => {
		forgotten.add(listener)

		return () => forgotten.delete(listener)
	}
}))

const { SyncedDotFilenFile } = await import("@/lib/syncedDotFilenFile")
const { registerSyncedFileSocketHandlers } = await import("@/lib/dotFilenDirectory")

const DIR = "00000000-0000-4000-8000-0000000000f7"
const NAME = "entries.v1.json"

type Doc = Record<string, number>
type DriveEvent = Extract<SocketEvent, { type: "drive" }>

const CODEC: SyncedFileCodec<Doc> = {
	fileName: NAME,
	maxBytes: 1024,
	scope: "test",
	empty: () => ({}),
	parse: text => JSON.parse(text) as Doc,
	isNewerFormat: () => false,
	serialize: doc => JSON.stringify(doc),
	merge: (a, b) => ({ ...a, ...b }),
	same: (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort())
}

const set =
	(key: string) =>
	(doc: Doc): Doc =>
		doc[key] === 1 ? doc : { ...doc, [key]: 1 }

function dispatch(event: SocketEvent): void {
	for (const handler of handlers.get(event.type) ?? []) handler(event)
}

function fakeDrive(initial?: Doc) {
	let exists = initial !== undefined
	let known: string | null = null
	let head: { file: File; doc: Doc } | undefined
	let timestamp = 0
	const requests: string[] = []

	const put = (doc: Doc): File => {
		const file = driveFile(DIR, NAME, { timestamp: ++timestamp, size: 10 })

		exists = true
		head = { file, doc }

		return file
	}

	if (initial !== undefined) put(initial)

	const drive = {
		requests,
		stored: () => head?.doc,
		// With versioning off, the server trashes the version a save replaces, before it tells of the new one.
		versioning: true,
		failUpload: false,
		// Runs once the server stored an upload and told of it, before the upload answers.
		beforeAnswer: (): void => undefined,
		put,
		fileNew: (file: File): DriveEvent => driveEvent(1n, { type: "fileNew", file }),
		sdk: {
			dir: () => {
				requests.push("dir")
				exists = true
				known = DIR

				return Promise.resolve(DIR)
			},
			findDir: () => {
				requests.push("find")
				known = exists ? DIR : null

				return Promise.resolve(known)
			},
			knownDir: () => known,
			noteSystemFile: () => undefined,
			listDirectory: () => {
				requests.push("list")

				return Promise.resolve(head === undefined ? [] : [head.file])
			},
			download: () => {
				requests.push("download")

				return Promise.resolve(new TextEncoder().encode(JSON.stringify(head?.doc ?? {})))
			},
			upload: async (_parent: string, bytes: Uint8Array) => {
				requests.push("upload")
				await Promise.resolve()

				const replaced = head?.file
				const file = put(JSON.parse(new TextDecoder().decode(bytes)) as Doc)

				if (replaced !== undefined && !drive.versioning) dispatch(trash(replaced))

				dispatch(drive.fileNew(file))
				drive.beforeAnswer()
				await Promise.resolve()

				if (drive.failUpload) throw new Error("deadline")

				return file
			}
		} satisfies SyncedFileSdk
	}

	return drive
}

function trash(file: File): DriveEvent {
	return driveEvent(1n, { type: "fileTrash", uuid: file.uuid } as DriveEvent["inner"])
}

function connected(drive: ReturnType<typeof fakeDrive>) {
	const store = new SyncedDotFilenFile<Doc>(drive.sdk, CODEC)

	registerSyncedFileSocketHandlers("office", store)

	return store
}

const QUIET_MS = 60_000

describe("SyncedDotFilenFile", () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
		handlers.clear()
		forgotten.clear()
	})

	it.each([true, false])("its own save echoing back before the upload answers reads nothing (versioning %s)", async versioning => {
		const drive = fakeDrive({ base: 1 })
		const store = connected(drive)

		drive.versioning = versioning
		store.subscribe(() => undefined)
		await store.load()
		drive.requests.length = 0

		await store.change(set("a"))
		await store.change(set("b"))
		await vi.advanceTimersByTimeAsync(QUIET_MS)

		expect(drive.requests).toEqual(["upload", "upload"])
		expect(drive.stored()).toEqual({ base: 1, a: 1, b: 1 })
	})

	it("reads again once after another session saved during an upload, before or after its own echo", async () => {
		const drive = fakeDrive({ base: 1 })
		const store = connected(drive)

		store.subscribe(() => undefined)
		await store.load()
		drive.requests.length = 0
		drive.beforeAnswer = () => {
			drive.beforeAnswer = () => undefined
			dispatch(drive.fileNew(drive.put({ base: 1, elsewhere: 1 })))
		}

		await store.change(set("a"))
		await vi.advanceTimersByTimeAsync(QUIET_MS)

		expect(store.value()).toEqual({ base: 1, elsewhere: 1, a: 1 })
		expect(drive.stored()).toEqual({ base: 1, elsewhere: 1, a: 1 })
		// The one read, and the merged document written back.
		expect(drive.requests).toEqual(["upload", "find", "list", "download", "upload"])

		drive.requests.length = 0

		const saving = store.change(set("b"))

		// The upload is out, nothing stored yet.
		await vi.waitFor(() => {
			expect(drive.requests).toEqual(["upload"])
		})
		dispatch(drive.fileNew(driveFile(DIR, NAME)))
		await saving
		await vi.advanceTimersByTimeAsync(QUIET_MS)
		expect(drive.requests).toEqual(["upload", "find", "list", "download"])
	})

	it("reads again after a failed upload the server stored all the same", async () => {
		const drive = fakeDrive({ base: 1 })
		const store = connected(drive)

		store.subscribe(() => undefined)
		await store.load()
		drive.requests.length = 0
		drive.failUpload = true

		await expect(store.change(set("a"))).rejects.toThrow("deadline")
		drive.failUpload = false
		await vi.advanceTimersByTimeAsync(QUIET_MS)

		expect(drive.requests).toEqual(["upload", "find", "list", "download"])
		expect(store.syncedValue()).toEqual({ base: 1, a: 1 })
	})

	it("drops the events of an upload a sign-out overtook", async () => {
		const drive = fakeDrive({ base: 1 })
		const store = connected(drive)

		store.subscribe(() => undefined)
		await store.load()
		drive.beforeAnswer = () => {
			drive.beforeAnswer = () => undefined
			dispatch(drive.fileNew(drive.put({ base: 1, elsewhere: 1 })))
			store.reset()
			// The next session reads at once, while the old upload is still out.
			void store.load()
		}
		await store.change(set("a"))
		await vi.advanceTimersByTimeAsync(QUIET_MS)
		expect(drive.requests).toEqual(["find", "list", "download", "upload", "find", "list", "download"])

		// And hears of saves elsewhere.
		dispatch(drive.fileNew(drive.put({ base: 1, later: 1 })))
		await vi.advanceTimersByTimeAsync(QUIET_MS)
		expect(store.value()).toEqual({ base: 1, elsewhere: 1, later: 1 })
	})

	it("uploads nothing for an account that signed out while the directory was looked up", async () => {
		const drive = fakeDrive()
		const store = connected(drive)

		await store.load()
		vi.spyOn(drive.sdk, "dir").mockImplementationOnce(() => {
			store.reset()

			return Promise.resolve(DIR)
		})
		await store.change(set("a"))
		expect(drive.requests).toEqual(["find"])

		// Nor does it leave the next session deaf.
		drive.put({ elsewhere: 1 })
		await store.load()
		store.subscribe(() => undefined)
		dispatch(drive.fileNew(drive.put({ elsewhere: 1, later: 1 })))
		await vi.advanceTimersByTimeAsync(QUIET_MS)
		expect(store.value()).toEqual({ elsewhere: 1, later: 1 })
	})

	it("hears of the first save elsewhere though the directory did not exist when it looked", async () => {
		const drive = fakeDrive()
		const store = connected(drive)

		await store.load()
		expect(store.value()).toEqual({})

		// Unrelated files change nothing.
		dispatch(drive.fileNew(driveFile(hexUuid(), "photo.jpg")))
		await store.load()
		expect(drive.requests).toEqual(["find"])

		dispatch(drive.fileNew(drive.put({ elsewhere: 1 })))
		await store.change(set("a"))
		expect(drive.stored()).toEqual({ elsewhere: 1, a: 1 })
	})

	it("shows the first save elsewhere to whoever listens", async () => {
		const drive = fakeDrive()
		const store = connected(drive)

		store.subscribe(() => undefined)
		await store.load()
		dispatch(drive.fileNew(drive.put({ elsewhere: 1 })))
		await vi.advanceTimersByTimeAsync(QUIET_MS)
		expect(store.value()).toEqual({ elsewhere: 1 })
	})

	it("repeating a change whose upload failed uploads it", async () => {
		const drive = fakeDrive({ base: 1 })
		const store = connected(drive)
		const heard = vi.fn()

		await store.load()
		vi.spyOn(drive.sdk, "upload").mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"))
		await expect(store.change(set("a"))).rejects.toThrow("offline")
		store.subscribe(heard)
		await expect(store.change(set("a"))).rejects.toThrow("offline")
		await store.change(set("a"))
		expect(store.syncedValue()).toEqual({ base: 1, a: 1 })
		expect(drive.stored()).toEqual({ base: 1, a: 1 })
		// Nothing changed for whoever listens.
		expect(heard).not.toHaveBeenCalled()

		drive.requests.length = 0
		await store.change(set("a"))
		expect(drive.requests).toEqual([])
	})

	it("repeating a change made before a first read that failed uploads it", async () => {
		const drive = fakeDrive({ base: 1 })
		const store = connected(drive)

		vi.spyOn(drive.sdk, "findDir").mockRejectedValueOnce(new Error("offline"))
		await expect(store.change(set("a"))).rejects.toThrow("offline")
		await store.change(set("a"))
		expect(drive.stored()).toEqual({ base: 1, a: 1 })
	})

	describe("when the socket drops", () => {
		it("reads once the socket is back, so a save during the gap is not missed", async () => {
			const drive = fakeDrive({ base: 1 })
			const store = connected(drive)

			store.subscribe(() => undefined)
			await store.load()
			// The first connect of a session ends no gap.
			dispatch({ type: "authSuccess" })
			await vi.advanceTimersByTimeAsync(QUIET_MS)
			drive.requests.length = 0

			dispatch({ type: "reconnecting" })
			await vi.advanceTimersByTimeAsync(5_000)
			expect(drive.requests).toEqual([])

			drive.put({ base: 1, elsewhere: 1 })
			dispatch({ type: "authSuccess" })
			await vi.advanceTimersByTimeAsync(QUIET_MS)
			expect(drive.requests).toEqual(["find", "list", "download"])
			expect(store.value()).toEqual({ base: 1, elsewhere: 1 })

			await store.change(set("a"))
			expect(drive.stored()).toEqual({ base: 1, elsewhere: 1, a: 1 })
		})

		it("reads again after the gap though the file was read during it", async () => {
			const drive = fakeDrive({ base: 1 })
			const store = connected(drive)

			await store.load()
			drive.put({ base: 1, before: 1 })
			dispatch({ type: "reconnecting" })
			await store.load()
			expect(store.value()).toEqual({ base: 1, before: 1 })

			drive.put({ base: 1, before: 1, during: 1 })
			dispatch({ type: "authSuccess" })
			await store.change(set("a"))
			expect(drive.stored()).toEqual({ base: 1, before: 1, during: 1, a: 1 })
		})

		it("keeps the planned retry of a read that failed", async () => {
			const drive = fakeDrive({ base: 1 })
			const store = connected(drive)

			store.subscribe(() => undefined)
			vi.spyOn(drive.sdk, "findDir").mockRejectedValueOnce(new Error("offline"))
			await expect(store.load()).rejects.toThrow("offline")
			dispatch({ type: "reconnecting" })
			await vi.advanceTimersByTimeAsync(5_000)
			expect(store.value()).toEqual({ base: 1 })
		})
	})

	it("reads at once after an event that could not be read, or when the directory is forgotten, until unregistered", async () => {
		const drive = fakeDrive({ base: 1 })
		const store = new SyncedDotFilenFile<Doc>(drive.sdk, CODEC)
		const unregister = registerSyncedFileSocketHandlers("office", store)

		store.subscribe(() => undefined)
		await store.load()
		drive.requests.length = 0
		dispatch({ type: "driveMalformed", driveMessageId: 1n, error: "x" } as SocketEvent)
		await vi.advanceTimersByTimeAsync(500)
		expect(drive.requests).toEqual(["find", "list", "download"])

		for (const listener of forgotten) listener()

		await vi.advanceTimersByTimeAsync(500)
		expect(drive.requests).toHaveLength(6)

		unregister()
		expect(forgotten.size).toBe(0)
		expect([...handlers.values()].every(registered => registered.size === 0)).toBe(true)
	})
})
