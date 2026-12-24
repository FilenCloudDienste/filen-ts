import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ImageEditRecipe, SourceInfo } from "@/features/preview/imageEdit/types"

// renderClient.ts over real Comlink and a fake worker: a worker that breaks or is torn down rejects the calls in
// flight, ends its own sessions (whose calls never touch the released proxy) and gives its hold back, and a later
// session gets a healthy worker.

const h = vi.hoisted(() => ({ RenderCtor: vi.fn(), recoverIfNewerBuild: vi.fn() }))

vi.mock("@/features/preview/imageEdit/worker/render.worker.ts?worker", () => ({ default: h.RenderCtor }))
vi.mock("@/lib/appUpdate", () => ({ recoverIfNewerBuild: h.recoverIfNewerBuild }))

const IDLE_MS = 30_000
const RECIPE = {} as ImageEditRecipe
const INFO = {} as SourceInfo
const CAPABILITIES = { webgl2: true, maxTextureSize: 4096, canEncodeWebp: true }
const EXPORT_META = { exif: null, icc: null, hasAlpha: false, webpLossless: false }

interface CallMessage {
	id: string
	type: string
	path?: string[]
}

// Answers a call at once, unless its method is in `silent`.
class FakeWorker extends EventTarget {
	public readonly calls: string[] = []
	public readonly silent = new Set<string>()
	public terminated = false

	public postMessage(message: CallMessage): void {
		const method = message.path?.[0]

		if (method === undefined) {
			return
		}

		this.calls.push(method)

		if (this.silent.has(method)) {
			return
		}

		const value = method === "open" ? this.calls.filter(call => call === "open").length : method === "probe" ? CAPABILITIES : undefined

		queueMicrotask(() => {
			this.dispatchEvent(new MessageEvent("message", { data: { id: message.id, type: "RAW", value } }))
		})
	}

	public terminate(): void {
		this.terminated = true
	}
}

let workers: FakeWorker[] = []
// What the next workers leave unanswered.
let silentFromStart: string[] = []

function worker(index: number): FakeWorker {
	const found = workers[index]

	if (found === undefined) {
		throw new Error(`no worker ${String(index)}`)
	}

	return found
}

async function flush(): Promise<void> {
	for (let i = 0; i < 40; i++) {
		await Promise.resolve()
	}
}

// How a call stands: a call to a dead worker that is never settled stays "pending".
async function settled(call: Promise<unknown>): Promise<unknown> {
	const outcome: { value: unknown } = { value: "pending" }

	call.then(
		() => {
			outcome.value = "resolved"
		},
		(error: unknown) => {
			outcome.value = error
		}
	)
	await flush()

	return outcome.value
}

async function load() {
	vi.resetModules()

	return await import("@/features/preview/imageEdit/renderClient")
}

beforeEach(() => {
	vi.useFakeTimers()
	workers = []
	silentFromStart = []
	h.recoverIfNewerBuild.mockClear()
	h.RenderCtor.mockImplementation(function Render() {
		const created = new FakeWorker()

		for (const method of silentFromStart) {
			created.silent.add(method)
		}

		workers.push(created)

		return created
	})
})

afterEach(() => {
	vi.useRealTimers()
})

describe("openEditSession", () => {
	it("rejects when the worker fails to start, and opens on a healthy one next", async () => {
		const { openEditSession } = await load()

		silentFromStart = ["open", "probe"]

		const first = openEditSession()

		await flush()
		worker(0).dispatchEvent(new Event("error"))

		expect(await settled(first)).toBeInstanceOf(Error)
		expect(worker(0).terminated).toBe(true)
		expect(h.recoverIfNewerBuild).toHaveBeenCalledTimes(1)

		silentFromStart = []

		const second = openEditSession()

		expect(await settled(second)).toBe("resolved")
		expect(workers).toHaveLength(2)

		// The failed open left no hold behind: closing the second session lets its worker idle out.
		const { session, capabilities } = await second

		expect(capabilities).toMatchObject(CAPABILITIES)
		session.close()
		await vi.advanceTimersByTimeAsync(IDLE_MS)
		expect(worker(1).terminated).toBe(true)
	})

	it("asks a new worker for the capabilities after the probe alone was lost", async () => {
		const { openEditSession } = await load()

		silentFromStart = ["probe"]

		const first = openEditSession()

		await flush()
		worker(0).dispatchEvent(new Event("messageerror"))
		expect(await settled(first)).toBeInstanceOf(Error)

		silentFromStart = []
		expect(await settled(openEditSession())).toBe("resolved")
		expect(worker(1).calls).toContain("probe")
	})

	it("rejects every call in flight when the worker breaks, and tells the session's editor", async () => {
		const { openEditSession } = await load()
		const { session } = await openEditSession()
		const lost = session.lost

		if (lost === undefined) {
			throw new Error("no loss signal")
		}

		for (const method of ["attach", "load", "filterThumbnails", "export"]) {
			worker(0).silent.add(method)
		}

		const calls = [
			session.attach(new ArrayBuffer(0) as unknown as OffscreenCanvas, 100, 100, 1),
			session.load({ kind: "blob", blob: new Blob([]) }, INFO),
			session.filterThumbnails(RECIPE, 96),
			session.export(RECIPE, { mime: "image/jpeg", quality: 1 }, EXPORT_META)
		]

		expect(await Promise.all(calls.map(settled))).toEqual(["pending", "pending", "pending", "pending"])
		expect(await settled(lost)).toBe("pending")
		worker(0).dispatchEvent(new Event("error"))

		for (const outcome of await Promise.all(calls.map(settled))) {
			expect(outcome).toBeInstanceOf(Error)
		}

		expect(await settled(lost)).toBe("resolved")
	})

	it("keeps a session of a lost worker inert", async () => {
		const { openEditSession } = await load()
		const { session } = await openEditSession()

		worker(0).dispatchEvent(new Event("error"))

		expect(() => {
			session.render(RECIPE, { compare: false })
			session.resize(10, 10, 1)
			session.close()
		}).not.toThrow()
		expect(await settled(session.export(RECIPE, { mime: "image/jpeg", quality: 1 }, EXPORT_META))).toBeInstanceOf(Error)
		expect(worker(0).calls).toEqual(["open", "probe"])
	})

	it("leaves a session on the replacement worker open", async () => {
		const { openEditSession } = await load()
		const { session: old } = await openEditSession()

		worker(0).dispatchEvent(new Event("error"))

		const { session } = await openEditSession()

		old.close()
		worker(0).dispatchEvent(new Event("error"))
		await vi.advanceTimersByTimeAsync(IDLE_MS * 2)

		expect(worker(1).terminated).toBe(false)
		expect(await settled(session.export(RECIPE, { mime: "image/jpeg", quality: 1 }, EXPORT_META))).toBe("resolved")
	})

	it("keeps an idle worker for a while after its session closed, then ends it", async () => {
		const { openEditSession } = await load()
		const { session } = await openEditSession()

		session.close()
		await vi.advanceTimersByTimeAsync(IDLE_MS - 1)
		expect(worker(0).terminated).toBe(false)

		await vi.advanceTimersByTimeAsync(1)
		expect(worker(0).terminated).toBe(true)
	})
})

describe("releaseImageEditWorker", () => {
	it("ends the worker at once: a call in flight is cancelled, never reported as a loss", async () => {
		const { openEditSession, releaseImageEditWorker } = await load()
		const { session } = await openEditSession()

		worker(0).silent.add("export")

		const exporting = session.export(RECIPE, { mime: "image/jpeg", quality: 1 }, EXPORT_META)

		await flush()
		releaseImageEditWorker()

		expect(worker(0).terminated).toBe(true)
		expect(await settled(exporting)).toMatchObject({ name: "AbortError" })
		expect(await settled(session.lost ?? Promise.resolve())).toBe("pending")
		expect(() => {
			session.close()
		}).not.toThrow()
	})

	it("ends an idle worker too, and does nothing without one", async () => {
		const { openEditSession, releaseImageEditWorker } = await load()

		releaseImageEditWorker()

		const { session } = await openEditSession()

		session.close()
		releaseImageEditWorker()
		expect(worker(0).terminated).toBe(true)
	})
})
