import { beforeEach, describe, expect, it, vi } from "vitest"
import { BLOCK_BYTES } from "@filen/shared/videos"
import type { LogEntry } from "@/lib/log"
import {
	SW_DOWNLOAD_PREFIX,
	SW_ERROR_NO_CLIENT,
	SW_MSG_BUILD,
	SW_MSG_INIT_CLIENT,
	SW_MSG_REGISTER_DOWNLOAD,
	SW_MSG_REGISTER_PREVIEW,
	SW_MSG_REGISTER_ZIP_DOWNLOAD,
	SW_MSG_WATCH_DOWNLOAD,
	SW_MSG_LOG,
	SW_MSG_REREGISTER,
	SW_MSG_STREAM_GONE,
	SW_LOGOUT_REFUSAL_MS,
	SW_MSG_LOGOUT,
	SW_PREVIEW_BUCKET_PLAYER,
	SW_REREGISTER_ANSWER_MS,
	SW_REREGISTER_DONE_MS
} from "@/lib/sw/protocol"

// sw.ts's own log lines: its instance, a stream that failed and a request it could not serve. `self` and the SDK are
// faked as in swClientLifecycle.test.ts; the SDK's stream fails with `streamError`.

// The real logger: these tests read the worker's ring.
vi.mock("@/lib/log", async () => await vi.importActual("@/lib/log"))

const sdk = vi.hoisted(() => ({
	streamError: null as Error | null,
	// A stream the test settles by hand.
	deferred: null as PromiseWithResolvers<undefined> | null,
	// The onNetworkState the last zip stream was handed.
	zipNet: undefined as ((state: { type: string }) => void) | undefined
}))

vi.mock("@filen/sdk-rs/service-worker/sdk-rs.js", () => ({
	default: () => Promise.resolve(),
	setNetworkOnline: () => undefined,
	fromStringified: () => ({
		free: () => undefined,
		downloadFileToWriter: () =>
			sdk.deferred?.promise ?? (sdk.streamError === null ? Promise.resolve() : Promise.reject(sdk.streamError)),
		downloadItemsToZip: (
			_items: unknown,
			_writer: unknown,
			_progress: unknown,
			_managedFuture: unknown,
			onNetworkState?: (state: { type: string }) => void
		) => {
			sdk.zipNet = onNetworkState

			return sdk.deferred?.promise ?? Promise.resolve()
		}
	})
}))

type Listener = (event: unknown) => void

let listeners: Map<string, Listener>
// The worker's window clients, by client id.
let windows: Map<string, { id: string; postMessage: (data: unknown, transfer?: MessagePort[]) => void }>
let dump: () => LogEntry[]
// Where this load's lines start: the real logger's ring outlives a module reset.
let base = 0

async function loadSw(): Promise<void> {
	listeners = new Map()
	windows = new Map()
	vi.stubGlobal("self", {
		location: { origin: "https://app.test" },
		addEventListener: (type: string, listener: Listener) => {
			listeners.set(type, listener)
		},
		skipWaiting: () => Promise.resolve(),
		clients: {
			claim: () => Promise.resolve(),
			matchAll: () => Promise.resolve([...windows.values()]),
			get: (id: string) => Promise.resolve(windows.get(id))
		}
	})
	vi.resetModules()
	await import("@/sw/sw")

	// The worker's own copy of the logger, fresh with the module graph.
	const { log } = await import("@/lib/log")

	dump = log.dump
	base = dump().length - 1
}

// A message from the window `clientId`: its answer, once what the worker holds the event open for has settled too.
async function messageFrom(clientId: string, data: unknown): Promise<unknown> {
	const held: Promise<unknown>[] = []
	const answer = new Promise(resolve => {
		listeners.get("message")?.({
			data,
			source: { id: clientId },
			ports: [{ postMessage: resolve }],
			waitUntil: (promise: Promise<unknown>) => {
				held.push(promise)
			}
		})
	})
	const answered = await answer

	await Promise.all(held)

	return answered
}

function message(data: unknown): Promise<unknown> {
	return new Promise(resolve => {
		listeners.get("message")?.({ data, ports: [{ postMessage: resolve }], waitUntil: () => undefined })
	})
}

function get(
	id: string,
	range?: string,
	signal?: AbortSignal,
	clientId = ""
): { response?: Response | Promise<Response>; settled: Promise<unknown> } {
	const answered: { response?: Response | Promise<Response>; settled: Promise<unknown> } = { settled: Promise.resolve() }

	listeners.get("fetch")?.({
		clientId,
		request: {
			url: `https://app.test${SW_DOWNLOAD_PREFIX}${id}`,
			method: "GET",
			mode: "no-cors",
			headers: new Headers(range === undefined ? {} : { Range: range }),
			...(signal === undefined ? {} : { signal })
		},
		respondWith: (value: Response | Promise<Response>) => {
			answered.response = value
		},
		waitUntil: (promise: Promise<unknown>) => {
			answered.settled = promise
		}
	})

	return answered
}

// The response, once the worker has given it.
async function answer(id: string, range?: string, clientId = ""): Promise<Response | undefined> {
	return await get(id, range, undefined, clientId).response
}

function swLines(prefix: string): string[] {
	return dump()
		.slice(base)
		.map(entry => entry.msg)
		.filter(msg => msg.startsWith(prefix))
}

async function registerPreview(id: string, size = 1_000): Promise<void> {
	await message({ type: SW_MSG_INIT_CLIENT, blob: {} })
	await message({
		type: SW_MSG_REGISTER_PREVIEW,
		id,
		file: {},
		name: "a.mp3",
		size,
		contentType: "audio/mpeg",
		bucket: SW_PREVIEW_BUCKET_PLAYER
	})
}

beforeEach(async () => {
	sdk.streamError = null
	sdk.deferred = null
	sdk.zipNet = undefined
	await loadSw()
})

describe("sw.ts zip downloads", () => {
	it("tells the page's watcher where the SDK holds a zip on the network, and when it moves again", async () => {
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })
		await message({ type: SW_MSG_REGISTER_ZIP_DOWNLOAD, id: "z1", items: [], name: "a.zip" })

		const statuses: unknown[] = []

		listeners.get("message")?.({
			data: { type: SW_MSG_WATCH_DOWNLOAD, id: "z1" },
			ports: [{ postMessage: (status: unknown) => void statuses.push(status), close: () => undefined }],
			waitUntil: () => undefined
		})

		sdk.deferred = Promise.withResolvers()

		const response = await answer("z1")

		expect(response?.status).toBe(200)
		await vi.waitFor(() => {
			expect(sdk.zipNet).toBeTypeOf("function")
		})

		sdk.zipNet?.({ type: "waitingForNetwork" })

		expect(statuses.at(-1)).toMatchObject({ type: "progress", retry: "waitingForNetwork" })

		sdk.zipNet?.({ type: "resumed" })

		expect(statuses.at(-1)).toMatchObject({ type: "progress" })
		expect(statuses.at(-1)).not.toHaveProperty("retry")

		sdk.deferred.resolve(undefined)
	})
})

describe("sw.ts instance", () => {
	it("logs its start and names itself in every ack, its build answer and its version", async () => {
		const [started] = swLines("sw started id=")
		const id = started?.slice("sw started id=".length)

		expect(id).toMatch(/^[0-9a-f]{8}$/)

		const instance = { instance: id, startedAt: expect.any(Number) as unknown }

		expect(await message({ type: SW_MSG_INIT_CLIENT, blob: {} })).toEqual({ ok: true, ...instance })
		expect(await message({ type: SW_MSG_REGISTER_DOWNLOAD, id: "d1", file: {}, name: "a", size: 1 })).toEqual({ ok: true, ...instance })
		// The build answer may come from a waiting worker: it names no instance, as the page would read it as its own.
		expect(await message({ type: SW_MSG_BUILD })).toEqual({ build: null })

		let response: Response | undefined

		listeners.get("fetch")?.({
			request: { url: "https://app.test/__sw/version", method: "GET", mode: "cors", headers: new Headers() },
			respondWith: (value: Response) => {
				response = value
			}
		})

		expect(await response?.json()).toMatchObject(instance)
	})

	it("names itself in a registration refused for want of a session", async () => {
		expect(await message({ type: SW_MSG_REGISTER_DOWNLOAD, id: "d1", file: {}, name: "a", size: 1 })).toMatchObject({
			ok: false,
			error: SW_ERROR_NO_CLIENT,
			instance: expect.stringMatching(/^[0-9a-f]{8}$/) as unknown
		})
	})
})

describe("sw.ts stream failures", () => {
	it("logs a preview stream that failed, with the id's head, the range and the SDK's error", async () => {
		await registerPreview("0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d")

		const error = new Error("request failed")

		error.name = "Reqwest"
		sdk.streamError = error

		const { settled } = get("0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", "bytes=100-199")

		await settled

		expect(swLines("preview stream failed")).toEqual([
			"preview stream failed id=0a1b2c3d range=100-199/1000 err=Reqwest: request failed"
		])
	})

	it("logs nothing for a stream the browser cancelled, without relying on the request's signal", async () => {
		await registerPreview("p1")
		sdk.deferred = Promise.withResolvers<undefined>()

		const { response, settled } = get("p1", "bytes=0-9")

		// A seek: the element drops the body; the SDK's next write then fails.
		await (await response)?.body?.cancel()
		sdk.deferred.reject(new Error("writer closed"))
		await settled.catch(() => undefined)

		expect(swLines("preview stream failed")).toEqual([])
	})

	it("logs at most ten failed streams a minute, and the rest in one line once the minute ends", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })

		try {
			await registerPreview("p1")
			sdk.streamError = new Error("boom")

			for (let i = 0; i < 15; i++) {
				await get("p1", "bytes=0-9").settled
			}

			expect(swLines("preview stream failed")).toHaveLength(10)
			expect(swLines("stream failed: +")).toEqual([])

			await vi.advanceTimersByTimeAsync(60_000)
			expect(swLines("stream failed: +")).toEqual(["stream failed: +5 more held back"])
		} finally {
			vi.useRealTimers()
		}
	})

	it("hands its lines to its pages too, whose rings outlive its restart", async () => {
		const page = openPage("window-1", () => undefined)

		await answer("0a1b2c3d", "bytes=0-1", "window-1")

		await vi.waitFor(() => {
			expect(page.logs).toContainEqual(
				expect.objectContaining({
					type: SW_MSG_LOG,
					level: "warn",
					msg: expect.stringMatching(/^not found id=0a1b2c3d /) as unknown
				})
			)
		})
	})
})

describe("sw.ts requests it cannot serve", () => {
	it("logs an unknown id with what it held and whether it has a session, capped", async () => {
		await answer("0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", "bytes=0-1")

		expect(swLines("not found")).toEqual(["not found id=0a1b2c3d entry=none client=none entries=0 mode=no-cors"])

		for (let i = 0; i < 20; i++) {
			await answer("x", "bytes=0-1")
		}

		expect(swLines("not found")).toHaveLength(10)
	})

	it("starts again under another id holding nothing, so a registration from before is unknown", async () => {
		await registerPreview("p1")

		const [before] = swLines("sw started")

		await loadSw()
		await answer("p1", "bytes=0-1")

		const [after] = swLines("sw started")

		expect(after).toBeDefined()

		expect(after).not.toBe(before)
		expect(swLines("not found")).toEqual(["not found id=p1 entry=none client=none entries=0 mode=no-cors"])
	})
})

// A page in window `clientId` that answers the worker's re-registration asks with `onAsk`; what else the worker posts
// it is kept in `posted`.
interface Ask {
	id: string
	session: boolean
	instance?: string
}

function openPage(clientId: string, onAsk: (ask: Ask, port: MessagePort) => void): { posted: unknown[]; logs: unknown[] } {
	const posted: unknown[] = []
	const logs: unknown[] = []

	windows.set(clientId, {
		id: clientId,
		postMessage: (data, transfer) => {
			const port = transfer?.[0]

			if (typeof data === "object" && data !== null && "type" in data && data.type === SW_MSG_REREGISTER && port !== undefined) {
				onAsk(
					{
						id: "id" in data && typeof data.id === "string" ? data.id : "",
						session: "session" in data && data.session === true,
						...("instance" in data && typeof data.instance === "string" ? { instance: data.instance } : {})
					},
					port
				)

				return
			}

			if (typeof data === "object" && data !== null && "type" in data && data.type === SW_MSG_LOG) {
				logs.push(data)

				return
			}

			posted.push(data)
		}
	})

	return { posted, logs }
}

function registration(id: string): Record<string, unknown> {
	return {
		type: SW_MSG_REGISTER_PREVIEW,
		id,
		file: {},
		name: "a.mp3",
		size: 1_000,
		contentType: "audio/mpeg",
		bucket: SW_PREVIEW_BUCKET_PLAYER
	}
}

describe("sw.ts registrations it lost", () => {
	it("holds a request for an id it does not know while its page registers it again, then serves it", async () => {
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })

		const asks: Ask[] = []

		openPage("window-1", (ask, port) => {
			asks.push(ask)
			port.postMessage({ state: "healing" })
			void message(registration(ask.id)).then(() => {
				port.postMessage({ state: "done", ok: true })
			})
		})

		const response = await answer("p1", "bytes=0-9", "window-1")

		expect(response?.status).toBe(206)
		expect(asks).toMatchObject([{ id: "p1", session: true }])
		// Healed: the page logs it, not the worker.
		expect(swLines("re-registration asked")).toEqual([])
	})

	it("says it has no session, so the page hands it over before registering again", async () => {
		openPage("window-1", (ask, port) => {
			port.postMessage({ state: "healing" })

			void (async () => {
				if (!ask.session) {
					await message({ type: SW_MSG_INIT_CLIENT, blob: {} })
				}

				await message(registration(ask.id))
				port.postMessage({ state: "done", ok: true })
			})()
		})

		expect((await answer("p1", "bytes=0-9", "window-1"))?.status).toBe(206)
	})

	it("serves a playing element's next range after a restart: the page hands the session and the id over again", async () => {
		// Before: the session and the track's registration, served.
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })
		await message(registration("p1"))
		expect((await answer("p1", "bytes=0-9"))?.status).toBe(206)

		const [before] = swLines("sw started")

		// The browser stopped the worker (an event held past its limit, or idle) and started it again for the next range.
		await loadSw()

		const asks: Ask[] = []

		openPage("window-1", (ask, port) => {
			asks.push(ask)
			port.postMessage({ state: "healing" })

			void (async () => {
				await message({ type: SW_MSG_INIT_CLIENT, blob: {} })
				await message(registration(ask.id))
				port.postMessage({ state: "done", ok: true })
			})()
		})

		expect((await answer("p1", "bytes=10-19", "window-1"))?.status).toBe(206)
		expect(asks).toMatchObject([{ id: "p1", session: false }])
		expect(`sw started id=${String(asks[0]?.instance)}`).not.toBe(before)
	})

	it("asks every window when the request names none, and answers 404 once none owns the id", async () => {
		const first = openPage("window-1", (_ask, port) => {
			port.postMessage({ state: "unknown" })
		})

		openPage("window-2", (_ask, port) => {
			port.postMessage({ state: "unknown" })
		})

		expect((await answer("p1", "bytes=0-9"))?.status).toBe(404)
		await vi.waitFor(() => {
			expect(first.posted).toMatchObject([{ type: SW_MSG_STREAM_GONE, id: "p1", session: false }])
		})
	})

	it("answers 404 when the page does not answer in time (a page older than the ask)", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			openPage("window-1", () => undefined)

			let status: number | undefined
			const pending = answer("p1", "bytes=0-9", "window-1").then(response => {
				status = response?.status
			})

			await vi.advanceTimersByTimeAsync(SW_REREGISTER_ANSWER_MS - 1)
			expect(status).toBeUndefined()
			await vi.advanceTimersByTimeAsync(1)
			await pending
			expect(status).toBe(404)
		} finally {
			vi.useRealTimers()
		}
	})

	it("answers 404 when the page's registration fails", async () => {
		openPage("window-1", (_ask, port) => {
			port.postMessage({ state: "healing" })
			port.postMessage({ state: "done", ok: false })
		})

		expect((await answer("p1", "bytes=0-9", "window-1"))?.status).toBe(404)
	})

	it("adopts a handed-over session under the message event, so the worker is not stopped meanwhile", () => {
		const waitUntil = vi.fn()

		listeners.get("message")?.({ data: { type: SW_MSG_INIT_CLIENT, blob: {} }, ports: [], waitUntil })

		expect(waitUntil).toHaveBeenCalledTimes(1)
		expect(waitUntil.mock.calls[0]?.[0]).toBeInstanceOf(Promise)
	})
})

describe("sw.ts preview pieces", () => {
	it("answers an open-ended range of audio with one SDK chunk and of video with four", async () => {
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })

		const size = 20 * BLOCK_BYTES

		await message({ ...registration("a1"), size })
		await message({ ...registration("v1"), size, name: "a.mp4", contentType: "video/mp4" })

		expect((await answer("a1", "bytes=0-"))?.headers.get("Content-Range")).toBe(`bytes 0-${String(BLOCK_BYTES - 1)}/${String(size)}`)
		expect((await answer("v1", "bytes=0-"))?.headers.get("Content-Range")).toBe(
			`bytes 0-${String(4 * BLOCK_BYTES - 1)}/${String(size)}`
		)
	})
})

describe("sw.ts re-registration edges", () => {
	it("asks the page once for every request of the id waiting on it", async () => {
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })

		let asks = 0
		let reply: MessagePort | undefined

		openPage("window-1", (_ask, port) => {
			asks++
			reply = port
			port.postMessage({ state: "healing" })
		})

		const responses = [
			answer("p1", "bytes=0-9", "window-1"),
			answer("p1", "bytes=10-19", "window-1"),
			answer("p1", "bytes=20-29", "window-1")
		]

		await vi.waitFor(() => {
			expect(reply).toBeDefined()
		})
		await message(registration("p1"))
		reply?.postMessage({ state: "done", ok: true })

		expect((await Promise.all(responses)).map(response => response?.status)).toEqual([206, 206, 206])
		expect(asks).toBe(1)
	})

	it("never holds a navigation: a download's 204 comes at once, with no page asked", () => {
		const asked = vi.fn()

		openPage("window-1", asked)

		let response: Response | Promise<Response> | undefined

		listeners.get("fetch")?.({
			clientId: "window-1",
			request: { url: `https://app.test${SW_DOWNLOAD_PREFIX}d1`, method: "GET", mode: "navigate", headers: new Headers() },
			respondWith: (value: Response | Promise<Response>) => {
				response = value
			},
			waitUntil: () => undefined
		})

		expect(response instanceof Response && response.status).toBe(204)
		expect(asked).not.toHaveBeenCalled()
	})

	it("waits past the first answer's bound once the page is healing, up to the bound for its last", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			openPage("window-1", (_ask, port) => {
				port.postMessage({ state: "healing" })
			})

			let status: number | undefined
			const pending = answer("p1", "bytes=0-9", "window-1").then(response => {
				status = response?.status
			})

			// The page's "healing" crosses a real message port: let it land before the clock moves.
			for (let i = 0; i < 10; i++) {
				await new Promise(resolve => setImmediate(resolve))
			}

			await vi.advanceTimersByTimeAsync(SW_REREGISTER_ANSWER_MS + 1_000)
			expect(status).toBeUndefined()
			await vi.advanceTimersByTimeAsync(SW_REREGISTER_DONE_MS - 1_000)
			await pending
			expect(status).toBe(404)
		} finally {
			vi.useRealTimers()
		}
	})

	it("answers 404 when the page released the id while registering it again", async () => {
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })
		openPage("window-1", (ask, port) => {
			port.postMessage({ state: "healing" })
			void message(registration(ask.id)).then(() => {
				port.postMessage({ state: "done", ok: false })
			})
		})

		expect((await answer("p1", "bytes=0-9", "window-1"))?.status).toBe(404)
	})

	it("refuses a session handover and a heal from the windows open at a sign-out, and takes them again later", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })

		try {
			const asked = vi.fn()

			// Open at the sign-out: the tab that signed out, and another that has not heard of it yet.
			openPage("window-1", asked)
			await messageFrom("signing-out", { type: SW_MSG_LOGOUT })

			expect(await messageFrom("window-1", { type: SW_MSG_INIT_CLIENT, blob: {} })).toEqual({ ok: false, error: "signed out" })
			expect(await messageFrom("signing-out", { type: SW_MSG_INIT_CLIENT, blob: {} })).toEqual({ ok: false, error: "signed out" })
			expect((await answer("p1", "bytes=0-9", "window-1"))?.status).toBe(404)
			expect(asked).not.toHaveBeenCalled()

			// The signed-out tab reloaded and signs in again at once: a new client, not refused.
			expect(await messageFrom("reloaded", { type: SW_MSG_INIT_CLIENT, blob: {} })).toMatchObject({ ok: true })

			vi.setSystemTime(Date.now() + SW_LOGOUT_REFUSAL_MS)
			expect(await messageFrom("window-1", { type: SW_MSG_INIT_CLIENT, blob: {} })).toMatchObject({ ok: true })
		} finally {
			vi.useRealTimers()
		}
	})

	it("refuses nothing after a sign-in's own wipe of an interrupted sign-out", async () => {
		await messageFrom("signing-in", { type: SW_MSG_LOGOUT, refuse: false })

		expect(await messageFrom("signing-in", { type: SW_MSG_INIT_CLIENT, blob: {} })).toMatchObject({ ok: true })
	})

	it("answers with the piece size the page declared, clamped to whole SDK chunks", async () => {
		await message({ type: SW_MSG_INIT_CLIENT, blob: {} })

		const size = 20 * BLOCK_BYTES

		// Audio stored as video (a voice note's video/3gpp): the player declares two chunks.
		await message({ ...registration("v1"), size, contentType: "video/3gpp", pieceBytes: 2 * BLOCK_BYTES + 5 })
		await message({ ...registration("a1"), size, pieceBytes: 64 * BLOCK_BYTES })
		await message({ ...registration("a2"), size, pieceBytes: 10 })

		const end = async (id: string) => (await answer(id, "bytes=0-"))?.headers.get("Content-Range")

		expect(await end("v1")).toBe(`bytes 0-${String(2 * BLOCK_BYTES - 1)}/${String(size)}`)
		expect(await end("a1")).toBe(`bytes 0-${String(4 * BLOCK_BYTES - 1)}/${String(size)}`)
		expect(await end("a2")).toBe(`bytes 0-${String(BLOCK_BYTES - 1)}/${String(size)}`)
	})
})
