import { beforeEach, describe, expect, it, vi } from "vitest"
import type { StorageApi } from "@/workers/db.worker"
import { fakeOpfs, type FakeOpfs } from "@/tests/support/fakeOpfs"

// A failed open must not cost the database. The library's own browser build and its real OPFS pool run here over an
// in-memory file system: what it does with the pool's files when an install fails is the point.

const mocks = vi.hoisted(() => ({ expose: vi.fn(), builds: 0 }))

vi.mock("comlink", () => ({ expose: mocks.expose }))
vi.mock("@/lib/log", () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@sqlite.org/sqlite-wasm", async () => {
	const { readFile } = await import("node:fs/promises")
	const dist = new URL("../../node_modules/@sqlite.org/sqlite-wasm/dist/", import.meta.url)
	const wasmBinary = await readFile(new URL("sqlite3.wasm", dist))

	return {
		// Each worker loads a module of its own, and the library remembers a failed install per module.
		default: async () => {
			const url = `${new URL("index.mjs", dist).href}?worker=${String(++mocks.builds)}`
			const { default: init } = (await import(/* @vite-ignore */ url)) as { default: (options: object) => Promise<unknown> }

			return init({ wasmBinary })
		}
	}
})

const POOL_FILES = 4

let opfs: FakeOpfs

// A page load: a fresh worker over the files the last one left.
async function openWorker(): Promise<StorageApi> {
	vi.resetModules()
	mocks.expose.mockClear()
	await import("@/workers/db.worker")

	const api = mocks.expose.mock.calls[0]?.[0] as StorageApi

	await api.open()

	return api
}

beforeEach(() => {
	opfs = fakeOpfs()

	for (const [name, value] of Object.entries(opfs.globals)) {
		vi.stubGlobal(name, value)
	}

	vi.stubGlobal("navigator", { storage: opfs.storage })
	vi.stubGlobal("self", globalThis)
	vi.stubGlobal("location", { href: "https://localhost/" })
})

describe("db.worker open over a pool that fails to install", () => {
	it("keeps the rows of a database whose files could not all be opened, for the next open", async () => {
		await (await openWorker()).kvSet("session", "kept")

		// The probe opens each file once before the install does.
		opfs.failHandles(call => call === POOL_FILES + 1)
		await expect(openWorker()).rejects.toMatchObject({ name: "OpfsUnavailableError" })

		opfs.failHandles(() => false)
		expect(await (await openWorker()).kvGet("session")).toBe("kept")
	})

	it("recovers on the next open from a first install that made only some of the pool's files", async () => {
		// The first file is created, its handle fails: the pool is left with one file, too few for a database and its journal.
		opfs.failHandles(call => call === 1)
		await expect(openWorker()).rejects.toMatchObject({ name: "OpfsUnavailableError" })

		opfs.failHandles(() => false)

		const api = await openWorker()

		await api.kvSet("session", "written")
		expect(await api.kvGet("session")).toBe("written")
	})
})
