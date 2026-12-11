import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SW_PROTOCOL_VERSION } from "@/lib/sw/protocol"
import { DOWNLOAD_NEEDS_RELOAD } from "@/lib/sdk/errors"

// The stream-download guard over the real version query (register.ts): the controller's version is asked once,
// and every later check of the same controller reads that answer.

function stubController(): void {
	vi.stubGlobal("navigator", { serviceWorker: { controller: {}, ready: Promise.resolve({ active: {} }) } })
	// No File System Access: the service worker's branch.
	vi.stubGlobal("window", {})
}

async function freshModules() {
	vi.resetModules()

	return {
		save: await import("@/features/drive/lib/saveDownload"),
		register: await import("@/lib/sw/register")
	}
}

beforeEach(() => {
	stubController()
})

afterEach(() => {
	vi.unstubAllGlobals()
})

describe("the stream-download guard", () => {
	it("asks this app's worker its version once, then checks without asking", async () => {
		const fetchMock = vi.fn(() => Promise.resolve(Response.json({ v: SW_PROTOCOL_VERSION })))

		vi.stubGlobal("fetch", fetchMock)

		const { save, register } = await freshModules()

		await expect(save.canStreamToSw()).resolves.toBe(true)
		await vi.waitFor(() => {
			expect(register.knownControllerProtocolVersion()).toBe(SW_PROTOCOL_VERSION)
		})

		await expect(save.canStreamToSw()).resolves.toBe(true)
		await expect(save.assertSwStreamable()).resolves.toBeUndefined()
		await expect(save.saveStreamDownload("a.txt")).resolves.toMatchObject({ kind: "sw" })
		expect(fetchMock).toHaveBeenCalledOnce()
	})

	it("refuses the previous web app's worker, whose version route answers the app's page", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve(new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } })))
		)

		const { save } = await freshModules()

		await expect(save.canStreamToSw()).resolves.toBe(false)
		await expect(save.saveStreamDownload("a.txt")).rejects.toMatchObject({ dto: { kind: DOWNLOAD_NEEDS_RELOAD } })
	})

	it("refuses a worker of an older protocol", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve(Response.json({ v: SW_PROTOCOL_VERSION - 1 })))
		)

		const { save } = await freshModules()

		await expect(save.canStreamToSw()).resolves.toBe(false)
		await expect(save.assertSwStreamable()).rejects.toMatchObject({ dto: { kind: DOWNLOAD_NEEDS_RELOAD } })
	})

	it("waits for this app's worker to claim an uncontrolled page, then streams through it", async () => {
		type Listener = () => void
		const listeners = new Set<Listener>()
		const active = { state: "activated", postMessage: vi.fn() }
		const registration = { installing: null, waiting: null, active, addEventListener: vi.fn(), removeEventListener: vi.fn() }
		const serviceWorker = {
			controller: null as typeof active | null,
			ready: Promise.resolve({ active }),
			register: vi.fn(() => Promise.resolve(registration)),
			addEventListener: (_type: string, cb: Listener) => {
				listeners.add(cb)
			},
			removeEventListener: (_type: string, cb: Listener) => {
				listeners.delete(cb)
			}
		}

		vi.stubGlobal("navigator", { serviceWorker })
		vi.stubGlobal("document", { addEventListener: vi.fn() })
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve(Response.json({ v: SW_PROTOCOL_VERSION })))
		)

		const { save, register } = await freshModules()

		register.registerSW(vi.fn())

		const streamable = save.canStreamToSw()

		await vi.waitFor(() => {
			expect(listeners.size).toBe(2)
		})

		serviceWorker.controller = active

		for (const listener of [...listeners]) {
			listener()
		}

		await expect(streamable).resolves.toBe(true)
		expect(listeners.size).toBe(1)
	})
})
