import { beforeEach, describe, expect, it, vi } from "vitest"
import {
	SW_DOWNLOAD_PREFIX,
	SW_ERROR_NO_CLIENT,
	SW_MSG_ACTIVE_STREAMS,
	SW_MSG_INIT_CLIENT,
	SW_MSG_LOGOUT,
	SW_MSG_REGISTER_DOWNLOAD,
	SW_MSG_REGISTER_PREVIEW,
	SW_MSG_RELEASE_PREVIEW,
	SW_MSG_LOG,
	SW_MSG_REREGISTER,
	SW_MSG_PREVIEW_STATUS,
	SW_MSG_PREVIEW_DELIVERED,
	SW_SKIP_WAITING_MESSAGE
} from "@/lib/sw/protocol"

// sw.ts is a ServiceWorkerGlobalScope module: it registers its listeners on `self` at import and pulls
// the SW-hosted wasm SDK. Both are faked here — `self` captures the listeners, the SDK hands out fake
// Clients whose streams the test settles by hand — and each test imports a fresh copy of the module.

interface FakeClient {
	id: number
	free: ReturnType<typeof vi.fn>
	finishStream: () => void
}

const sdk = vi.hoisted(() => ({
	init: { current: (): Promise<void> => Promise.resolve() },
	clients: [] as FakeClient[]
}))

vi.mock("@filen/sdk-rs/service-worker/sdk-rs.js", () => ({
	default: () => sdk.init.current(),
	setNetworkOnline: () => undefined,
	fromStringified: () => {
		let finish: () => void = () => undefined
		const streamDone = new Promise<void>(resolve => {
			finish = resolve
		})
		const client = {
			id: sdk.clients.length,
			free: vi.fn(),
			finishStream: () => {
				finish()
			},
			downloadFileToWriter: () => streamDone
		}

		sdk.clients.push(client)

		return client
	}
}))

type Listener = (event: unknown) => void

let listeners: Map<string, Listener>
// What the worker posted to its window clients.
let posted: unknown[] = []
let skipWaiting = vi.fn(() => Promise.resolve())

async function loadSw(): Promise<void> {
	listeners = new Map()
	posted = []
	skipWaiting = vi.fn(() => Promise.resolve())
	vi.stubGlobal("self", {
		location: { origin: "https://app.test" },
		addEventListener: (type: string, listener: Listener) => {
			listeners.set(type, listener)
		},
		skipWaiting,
		clients: {
			claim: () => Promise.resolve(),
			// A window that registered none of the ids the worker asks it to register again.
			matchAll: () =>
				Promise.resolve([
					{
						postMessage: (data: unknown, transfer?: MessagePort[]) => {
							if (typeof data === "object" && data !== null && "type" in data && data.type === SW_MSG_REREGISTER) {
								transfer?.[0]?.postMessage({ state: "unknown" })

								return
							}

							// The worker's own log lines are not what these tests watch.
							if (typeof data === "object" && data !== null && "type" in data && data.type === SW_MSG_LOG) {
								return
							}

							posted.push(data)
						}
					}
				])
		}
	})
	vi.resetModules()
	await import("@/sw/sw")
}

function message(data: unknown): Promise<unknown> {
	return new Promise(resolve => {
		listeners.get("message")?.({ data, ports: [{ postMessage: resolve }], waitUntil: () => undefined })
	})
}

// Starts a streaming GET of a registered download and returns the promise its waitUntil keeps alive.
function streamDownload(id: string): Promise<unknown> {
	let pump: Promise<unknown> = Promise.resolve()

	listeners.get("fetch")?.({
		request: { url: `https://app.test${SW_DOWNLOAD_PREFIX}${id}`, method: "GET", mode: "cors", headers: new Headers() },
		respondWith: () => undefined,
		waitUntil: (p: Promise<unknown>) => {
			pump = p
		}
	})

	return pump
}

async function registerDownload(id: string): Promise<unknown> {
	return message({ type: SW_MSG_REGISTER_DOWNLOAD, id, file: {}, name: "a.bin", size: 10 })
}

beforeEach(async () => {
	sdk.clients.length = 0
	sdk.init.current = () => Promise.resolve()
	await loadSw()
})

describe("sw.ts Client lifecycle", () => {
	it("keeps a replaced Client alive until the stream borrowing it ends, then frees it", async () => {
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })
		await registerDownload("d1")

		const pump = streamDownload("d1")

		expect(await message({ type: SW_MSG_INIT_CLIENT, blob: {} })).toMatchObject({ ok: true })

		const [first, second] = sdk.clients

		expect(first?.free).not.toHaveBeenCalled()

		first?.finishStream()
		await pump

		expect(first?.free).toHaveBeenCalledTimes(1)
		expect(second?.free).not.toHaveBeenCalled()
	})

	it("frees a replaced Client straight away when no stream borrows it", async () => {
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })

		expect(sdk.clients[0]?.free).toHaveBeenCalledTimes(1)
	})

	it("installs the new Client and still wipes on logout even when freeing the old one throws", async () => {
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })
		sdk.clients[0]?.free.mockImplementation(() => {
			throw new Error("attempted to take ownership of Rust value while it was borrowed")
		})

		expect(await message({ type: SW_MSG_INIT_CLIENT, blob: {} })).toMatchObject({ ok: true })

		sdk.clients[1]?.free.mockImplementation(() => {
			throw new Error("boom")
		})

		await registerDownload("d1")
		expect(await message({ type: SW_MSG_LOGOUT })).toMatchObject({ ok: true })
		expect(await registerDownload("d2")).toMatchObject({ ok: false, error: SW_ERROR_NO_CLIENT })
	})

	it("defers a logout's free of a streaming Client to the stream's end", async () => {
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })
		await registerDownload("d1")

		const pump = streamDownload("d1")

		await message({ type: SW_MSG_LOGOUT })

		const [client] = sdk.clients

		expect(client?.free).not.toHaveBeenCalled()

		client?.finishStream()
		await pump

		expect(client?.free).toHaveBeenCalledTimes(1)
	})

	it("never installs a session handed over before a logout that landed while the SDK was loading", async () => {
		let finishInit: () => void = () => undefined

		sdk.init.current = () =>
			new Promise<void>(resolve => {
				finishInit = resolve
			})

		const adopted = message({ type: SW_MSG_INIT_CLIENT, blob: {} })

		expect(await message({ type: SW_MSG_LOGOUT })).toMatchObject({ ok: true })

		finishInit()

		expect(await adopted).toMatchObject({ ok: false })
		expect(sdk.clients).toHaveLength(0)
		expect(await registerDownload("d1")).toMatchObject({ ok: false, error: SW_ERROR_NO_CLIENT })
	})

	it("reports its running streams to the page and activates on SKIP_WAITING without a count of its own", async () => {
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })
		await registerDownload("d1")

		expect(await message({ type: SW_MSG_ACTIVE_STREAMS })).toEqual({ active: 0 })

		const pump = streamDownload("d1")

		expect(await message({ type: SW_MSG_ACTIVE_STREAMS })).toEqual({ active: 1 })

		// The page decides from the active worker's count; the one told to activate does.
		listeners.get("message")?.({ data: { type: SW_SKIP_WAITING_MESSAGE }, ports: [] })
		expect(skipWaiting).toHaveBeenCalledTimes(1)

		sdk.clients[0]?.finishStream()
		await pump

		expect(await message({ type: SW_MSG_ACTIVE_STREAMS })).toEqual({ active: 0 })
	})

	it("loads the SDK again on the next handover after a failed load", async () => {
		const init = vi.fn((): Promise<void> => Promise.reject(new Error("failed to fetch sdk-rs_bg.wasm")))

		sdk.init.current = init

		expect(await message({ type: SW_MSG_INIT_CLIENT, blob: {} })).toEqual({ ok: false, error: "failed to fetch sdk-rs_bg.wasm" })

		init.mockImplementation(() => Promise.resolve())

		expect(await message({ type: SW_MSG_INIT_CLIENT, blob: {} })).toMatchObject({ ok: true })
		expect(init).toHaveBeenCalledTimes(2)
		expect(await registerDownload("d1")).toMatchObject({ ok: true })
	})
})

// The status a GET of a registered id answers with, without streaming its body.
async function status(id: string): Promise<number | null> {
	let response: Response | Promise<Response> | null = null

	listeners.get("fetch")?.({
		clientId: "",
		request: { url: `https://app.test${SW_DOWNLOAD_PREFIX}${id}`, method: "GET", mode: "no-cors", headers: new Headers() },
		respondWith: (value: Response | Promise<Response>) => {
			response = value
		},
		waitUntil: () => undefined
	})

	return (await (response as Response | Promise<Response> | null))?.status ?? null
}

describe("sw.ts preview release", () => {
	it("drops a released preview registration, and nothing a download registered", async () => {
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })
		await message({ type: SW_MSG_REGISTER_PREVIEW, id: "p1", file: {}, name: "a.mp4", size: 10, contentType: "video/mp4" })
		await registerDownload("d1")

		listeners.get("message")?.({ data: { type: SW_MSG_RELEASE_PREVIEW, id: "p1" }, ports: [] })
		listeners.get("message")?.({ data: { type: SW_MSG_RELEASE_PREVIEW, id: "d1" }, ports: [] })

		expect(await status("p1")).toBe(404)
		expect(await status("d1")).not.toBe(404)
	})

	it("answers a status query for a session preview from its registry", async () => {
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })
		await message({ type: SW_MSG_REGISTER_PREVIEW, id: "p1", file: {}, name: "a.mp4", size: 10, contentType: "video/mp4" })

		expect(await message({ type: SW_MSG_PREVIEW_STATUS, id: "p1" })).toMatchObject({ status: "present" })

		listeners.get("message")?.({ data: { type: SW_MSG_RELEASE_PREVIEW, id: "p1" }, ports: [] })

		expect(await message({ type: SW_MSG_PREVIEW_STATUS, id: "p1" })).toMatchObject({ status: "missing" })
	})
})

// Starts a GET of registered id `id` (optionally ranged) and returns the promise its waitUntil keeps alive.
function fetchPreview(id: string, range?: string): Promise<unknown> {
	let pump: Promise<unknown> = Promise.resolve()

	listeners.get("fetch")?.({
		request: {
			url: `https://app.test${SW_DOWNLOAD_PREFIX}${id}`,
			method: "GET",
			mode: "no-cors",
			headers: new Headers(range === undefined ? {} : { Range: range })
		},
		respondWith: () => undefined,
		waitUntil: (p: Promise<unknown>) => {
			pump = p
		}
	})

	return pump
}

describe("sw.ts preview delivery", () => {
	it("acknowledges a session preview whose stream wrote the file's last byte, and no ranged part or download", async () => {
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })
		await message({ type: SW_MSG_REGISTER_PREVIEW, id: "p1", file: {}, name: "a.heic", size: 10, contentType: "image/heic" })
		await registerDownload("d1")

		const part = fetchPreview("p1", "bytes=0-4")
		const whole = fetchPreview("p1")
		const download = streamDownload("d1")

		sdk.clients[0]?.finishStream()
		await Promise.all([part, whole, download])

		expect(posted).toEqual([{ type: SW_MSG_PREVIEW_DELIVERED, id: "p1" }])
	})

	it("acknowledges nothing for a stream that failed", async () => {
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })
		await message({ type: SW_MSG_REGISTER_PREVIEW, id: "p1", file: {}, name: "a.heic", size: 10, contentType: "image/heic" })

		const client = sdk.clients[0]

		if (client === undefined) {
			throw new Error("no client")
		}

		Object.assign(client, { downloadFileToWriter: () => Promise.reject(new Error("network")) })
		await fetchPreview("p1")

		expect(posted).toEqual([])
	})
})
