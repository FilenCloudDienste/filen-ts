import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Remote } from "comlink"
import type { Dir, DirsAndFiles, ListenerHandle, SocketEvent, StringifiedClient } from "@filen/sdk-rs"
import type { SdkWorkerApi } from "@/workers/sdk.worker"

// The worker's realtime socket listener against a stand-in client: one listener at a time, freed whenever the client
// it belongs to goes (another client made live, a sign-out), and every event handed on to the page's callback. The
// worker's own consumers (the shared walks, the Videos index) hear of a gap too, one a client swap makes included.
const { exposed, makeClient } = vi.hoisted(() => {
	function makeClient() {
		const handles: { free: ReturnType<typeof vi.fn> }[] = []
		let listener: ((event: SocketEvent) => void) | null = null

		return {
			handles,
			emit: (event: SocketEvent) => listener?.(event),
			addEventListener: vi.fn((next: (event: SocketEvent) => void): Promise<Pick<ListenerHandle, "free">> => {
				const handle = { free: vi.fn() }

				listener = next
				handles.push(handle)

				return Promise.resolve(handle)
			}),
			root: vi.fn(() => ({ uuid: "00000000-0000-4000-8000-000000000000" })),
			listDirRecursive: vi.fn(() => Promise.resolve<DirsAndFiles>({ dirs: [], files: [] })),
			getDirOptional: vi.fn<(uuid: string) => Promise<Dir | undefined>>(),
			getItemPath: vi.fn<(item: Dir) => Promise<{ path: string; ancestors: Dir[] }>>(),
			getLastEventIds: vi.fn(() => Promise.resolve({ drive: 7n })),
			waitForLockReleases: vi.fn(() => Promise.resolve()),
			free: vi.fn()
		}
	}

	return { exposed: new Map<"api", unknown>(), makeClient }
})

let nextClient = makeClient()

vi.mock("@filen/sdk-rs", () => ({
	default: vi.fn(),
	initThreadPool: vi.fn(),
	UnauthClient: { from_config: () => ({ free: vi.fn(), fromStringified: () => nextClient }) }
}))

vi.mock("comlink", () => ({
	expose: (api: unknown) => {
		exposed.set("api", api)
	},
	proxy: (value: unknown) => value,
	transfer: (value: unknown) => value
}))

// Node has no OPFS.
vi.mock("@/workers/videoIndex/snapshotStore", () => ({
	opfsSnapshotStore: {
		readSlot: () => Promise.resolve(null),
		readGenerations: () => Promise.resolve([null, null]),
		write: () => Promise.resolve(),
		readWatermark: () => Promise.resolve(null),
		writeWatermark: () => Promise.resolve(),
		remove: () => Promise.resolve()
	},
	opfsCatalogStore: {
		readSlot: () => Promise.resolve(null),
		readGenerations: () => Promise.resolve([null, null]),
		write: () => Promise.resolve()
	}
}))

await import("@/workers/sdk.worker")

const api = exposed.get("api") as Remote<SdkWorkerApi>
const BLOB = {} as StringifiedClient
const DRIVE_ROOT = "00000000-0000-4000-8000-000000000000"

function directory(uuid: Dir["uuid"], parent: Dir["parent"], name: string): Dir {
	return { uuid, parent, color: "default", timestamp: 1n, favorited: false, meta: { type: "decoded", data: { name } } }
}

beforeEach(() => {
	nextClient = makeClient()
})

afterEach(async () => {
	await api.logout()
})

describe("sdk worker socket listener", () => {
	it("frees the earlier listener when the socket is subscribed again", async () => {
		const client = nextClient
		await api.injectClient(BLOB)

		await api.subscribeToSocket(vi.fn())
		await api.subscribeToSocket(vi.fn())

		const [first, second] = client.handles

		expect(client.handles).toHaveLength(2)
		expect(first?.free).toHaveBeenCalledOnce()
		expect(second?.free).not.toHaveBeenCalled()
	})

	it("frees the outgoing client's listener once when another client is made live", async () => {
		const outgoing = nextClient
		await api.injectClient(BLOB)
		await api.subscribeToSocket(vi.fn())

		nextClient = makeClient()
		await api.injectClient(BLOB)

		expect(outgoing.handles).toHaveLength(1)
		expect(outgoing.handles[0]?.free).toHaveBeenCalledOnce()

		// Not again once the page unsubscribes: the handle went with its client.
		await api.unsubscribeFromSocket()

		expect(outgoing.handles[0]?.free).toHaveBeenCalledOnce()
	})

	it("frees a handle that arrives only after a newer subscription, and hands on nothing more from it", async () => {
		const client = nextClient
		const late = { free: vi.fn() }
		const lateEvents = vi.fn()
		let resolveLate: () => void = () => undefined
		let emitLate: (event: SocketEvent) => void = () => undefined

		await api.injectClient(BLOB)
		client.addEventListener.mockImplementationOnce(next => {
			emitLate = next

			return new Promise(resolve => {
				resolveLate = () => {
					resolve(late)
				}
			})
		})

		const first = api.subscribeToSocket(lateEvents)

		await api.subscribeToSocket(vi.fn())
		resolveLate()
		await first
		emitLate({ type: "unsubscribed" })

		expect(late.free).toHaveBeenCalledOnce()
		expect(lateEvents).not.toHaveBeenCalled()
		expect(client.handles[0]?.free).not.toHaveBeenCalled()

		await api.unsubscribeFromSocket()

		expect(client.handles[0]?.free).toHaveBeenCalledOnce()
	})

	it("frees a handle that arrives after the page unsubscribed, or after another client was made live", async () => {
		for (const interrupt of [() => api.unsubscribeFromSocket(), () => api.injectClient(BLOB)]) {
			const client = nextClient
			const late = { free: vi.fn() }
			let resolveLate: () => void = () => undefined

			await api.injectClient(BLOB)
			client.addEventListener.mockImplementationOnce(
				() =>
					new Promise(resolve => {
						resolveLate = () => {
							resolve(late)
						}
					})
			)

			const subscribed = api.subscribeToSocket(vi.fn())

			nextClient = makeClient()
			await interrupt()
			resolveLate()
			await subscribed

			expect(late.free).toHaveBeenCalledOnce()
		}
	})

	it("ends the reuse of a walk made before another client was made live", async () => {
		await api.injectClient(BLOB)
		await api.subscribeToSocket(vi.fn())
		await api.listPhotosRecursive(DRIVE_ROOT)

		const adopted = makeClient()

		nextClient = adopted
		await api.injectClient(BLOB)
		await api.listPhotosRecursive(DRIVE_ROOT)

		expect(adopted.listDirRecursive).toHaveBeenCalledOnce()
	})

	it("checks the Videos index again once a client made live in its place connects, and not on a first connect", async () => {
		const outgoing = nextClient

		await api.injectClient(BLOB)
		await api.videoIndexConfigure([{ uuid: DRIVE_ROOT, type: "movies", enabled: true }])
		await api.videoIndexCheck()
		await api.subscribeToSocket(vi.fn())

		const readBefore = outgoing.getLastEventIds.mock.calls.length

		outgoing.emit({ type: "authSuccess" })

		expect(outgoing.getLastEventIds).toHaveBeenCalledTimes(readBefore)

		const adopted = makeClient()

		nextClient = adopted
		await api.injectClient(BLOB)
		await api.subscribeToSocket(vi.fn())

		expect(adopted.getLastEventIds).not.toHaveBeenCalled()

		adopted.emit({ type: "authSuccess" })

		await vi.waitFor(() => {
			expect(adopted.getLastEventIds).toHaveBeenCalled()
		})
	})

	it("resolves a root's chain from the server's own copy of it after a gap, which may have hidden its move and rename", async () => {
		const client = nextClient
		const [root, before, after] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
		const server = new Map<string, Dir>([
			[root, directory(root, before, "Photos")],
			[before, directory(before, DRIVE_ROOT, "Before")],
			[after, directory(after, DRIVE_ROOT, "After")]
		])
		const chainNames = async () => (await api.directoryRootChain(root))?.map(link => link.name) ?? null

		client.getDirOptional.mockImplementation(uuid => Promise.resolve(server.get(uuid)))
		client.getItemPath.mockImplementation(item => {
			const parent = server.get(item.parent)

			return Promise.resolve({ path: "", ancestors: parent === undefined ? [] : [parent] })
		})
		await api.injectClient(BLOB)
		await api.subscribeToSocket(vi.fn())
		client.emit({ type: "authSuccess" })

		expect(await chainNames()).toEqual(["", "Before", "Photos"])
		expect(await chainNames()).toEqual(["", "Before", "Photos"])
		expect(client.getDirOptional).toHaveBeenCalledOnce()

		client.emit({ type: "reconnecting" })
		server.set(root, directory(root, after, "Renamed"))
		client.emit({ type: "authSuccess" })

		expect(await chainNames()).toEqual(["", "After", "Renamed"])
		expect(await chainNames()).toEqual(["", "After", "Renamed"])
		expect(client.getDirOptional).toHaveBeenCalledTimes(2)

		client.emit({ type: "reconnecting" })
		server.set(root, directory(root, "trash", "Renamed"))
		client.emit({ type: "authSuccess" })

		expect(await chainNames()).toBeNull()
	})

	it("frees the listener once on sign-out", async () => {
		const client = nextClient
		await api.injectClient(BLOB)
		await api.subscribeToSocket(vi.fn())

		await api.logout()

		expect(client.handles).toHaveLength(1)
		expect(client.handles[0]?.free).toHaveBeenCalledOnce()

		await api.unsubscribeFromSocket()

		expect(client.handles[0]?.free).toHaveBeenCalledOnce()
	})

	it("hands every event on to the page, the reconnect and drive events included", async () => {
		const client = nextClient
		const onEvent = vi.fn()
		await api.injectClient(BLOB)
		await api.subscribeToSocket(onEvent)

		const events = [
			{ type: "drive", driveMessageId: 1n, inner: { type: "fileTrash", uuid: "00000001-0000-4000-8000-000000000000" } },
			{ type: "reconnecting" },
			{ type: "authSuccess" },
			{ type: "authFailed" }
		] as SocketEvent[]

		for (const event of events) client.emit(event)

		expect(onEvent.mock.calls).toEqual(events.map(event => [event]))
	})
})
