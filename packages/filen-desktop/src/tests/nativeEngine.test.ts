import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { JsClient } from "@filen/sdk-rs"
import { clientsFromSession } from "../native/client.ts"
import { openEngine } from "../native/engine.ts"
import { fakeEngine, fakeSdk, NATIVE_SPEED, sdkError } from "./nativeFakes.ts"

const listeners = { cache: { onMessages: () => undefined }, sync: { onEvents: () => undefined, onWatchStatus: () => undefined } }

let dir: string

beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), "filen-native-"))
})

afterEach(() => {
	rmSync(dir, { recursive: true, force: true })
})

function fakeClient(open: () => Promise<unknown>) {
	const order: string[] = []
	const client = {
		configureCache: vi.fn((cachePath: string) => {
			order.push(`cache ${path.basename(cachePath)}`)

			return Promise.resolve()
		}),
		openSyncEngine: vi.fn((dbPath: string) => {
			order.push(`open ${path.basename(dbPath)}`)

			return open()
		})
	}

	return { client, handle: client as unknown as JsClient, order }
}

const mismatch = () =>
	sdkError(fakeSdk.ErrorKind.InvalidState, "schema", {
		tag: "BaselineSchemaMismatch",
		inner: { path: path.join(dir, "baseline.db"), found: 1000n, expected: 3n }
	})

describe("openEngine", () => {
	it("configures the cache before opening", async () => {
		const { engine } = fakeEngine()
		const { handle, order } = fakeClient(() => Promise.resolve(engine))

		await expect(openEngine(fakeSdk, handle, dir, listeners)).resolves.toEqual({ engine, reset: false })
		expect(order).toEqual(["cache cache.db", "open baseline.db"])
	})

	it("schema mismatch resets", async () => {
		for (const file of ["baseline.db", "baseline.db-wal", "baseline.db-shm", "cache.db"]) {
			writeFileSync(path.join(dir, file), "x")
		}

		const { engine } = fakeEngine()
		let opens = 0
		const { client, handle } = fakeClient(() => (opens++ === 0 ? Promise.reject(mismatch()) : Promise.resolve(engine)))

		await expect(openEngine(fakeSdk, handle, dir, listeners)).resolves.toEqual({ engine, reset: true })
		expect(client.openSyncEngine).toHaveBeenCalledTimes(2)
		expect(["baseline.db", "baseline.db-wal", "baseline.db-shm"].some(file => existsSync(path.join(dir, file)))).toBe(false)
		expect(existsSync(path.join(dir, "cache.db"))).toBe(true)
	})

	it("gives up when the new baseline is refused too", async () => {
		const { client, handle } = fakeClient(() => Promise.reject(mismatch()))

		await expect(openEngine(fakeSdk, handle, dir, listeners)).resolves.toMatchObject({ fatal: "open" })
		expect(client.openSyncEngine).toHaveBeenCalledTimes(2)
	})

	it("baseline in use is fatal", async () => {
		writeFileSync(path.join(dir, "baseline.db"), "x")

		const inUse = sdkError(fakeSdk.ErrorKind.Io, "in use", { tag: "BaselineInUse", inner: { path: path.join(dir, "baseline.db") } })
		const { client, handle } = fakeClient(() => Promise.reject(inUse))

		await expect(openEngine(fakeSdk, handle, dir, listeners)).resolves.toMatchObject({ fatal: "baselineInUse" })
		expect(client.openSyncEngine).toHaveBeenCalledTimes(1)
		expect(existsSync(path.join(dir, "baseline.db"))).toBe(true)
	})

	describe("an open that fails without a refusal", () => {
		const PAGE = 8192
		const baseline = () => path.join(dir, "baseline.db")
		const openFailed = () => sdkError(fakeSdk.ErrorKind.Internal, "opening the sync baseline DB")

		// A valid database in WAL mode, as the engine leaves one, of more than ten pages.
		function writeBaseline(): void {
			const db = new DatabaseSync(baseline())

			db.exec(`PRAGMA page_size = ${String(PAGE)}; PRAGMA journal_mode = WAL; PRAGMA user_version = 7;
				CREATE TABLE baseline (path TEXT PRIMARY KEY, data BLOB) WITHOUT ROWID;
				WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
				INSERT INTO baseline SELECT 'file-' || i, zeroblob(1000) FROM n;`)
			db.close()
			expect(readFileSync(baseline()).length).toBeGreaterThan(10 * PAGE)
		}

		// The first open fails, a second one opens.
		function failingOnce() {
			const { engine } = fakeEngine()
			let opens = 0

			return { engine, ...fakeClient(() => (opens++ === 0 ? Promise.reject(openFailed()) : Promise.resolve(engine))) }
		}

		let logged: ReturnType<typeof vi.spyOn>

		beforeEach(() => {
			logged = vi.spyOn(console, "error").mockImplementation(() => undefined)
		})

		afterEach(() => {
			logged.mockRestore()
		})

		it.each([
			[
				"garbage",
				() => {
					writeFileSync(baseline(), "x".repeat(PAGE))
				}
			],
			[
				"zero-filled",
				() => {
					writeFileSync(baseline(), Buffer.alloc(PAGE))
				}
			],
			[
				"intact up to a damaged later page",
				() => {
					writeBaseline()

					const fd = openSync(baseline(), "r+")

					writeSync(fd, Buffer.alloc(PAGE, 0xff), 0, PAGE, 5 * PAGE)
					closeSync(fd)
				}
			]
		])("resets a baseline that is %s", async (_name, damage) => {
			damage()
			writeFileSync(path.join(dir, "baseline.db-lock"), "")
			writeFileSync(path.join(dir, "cache.db"), "x")

			const { client, engine, handle } = failingOnce()

			await expect(openEngine(fakeSdk, handle, dir, listeners)).resolves.toEqual({ engine, reset: true })
			expect(client.openSyncEngine).toHaveBeenCalledTimes(2)
			expect(["", "-wal", "-shm"].some(suffix => existsSync(baseline() + suffix))).toBe(false)
			expect(existsSync(path.join(dir, "baseline.db-lock"))).toBe(true)
			expect(existsSync(path.join(dir, "cache.db"))).toBe(true)
			expect(logged).toHaveBeenCalledTimes(1)
		})

		it("keeps a healthy baseline and stays fatal", async () => {
			writeBaseline()

			const before = readFileSync(baseline())
			const { client, handle } = failingOnce()

			await expect(openEngine(fakeSdk, handle, dir, listeners)).resolves.toMatchObject({ fatal: "open" })
			expect(client.openSyncEngine).toHaveBeenCalledTimes(1)
			expect(readFileSync(baseline()).equals(before)).toBe(true)
			expect(logged).not.toHaveBeenCalled()
		})

		it("stays fatal without a baseline file, and creates none", async () => {
			const { client, handle } = failingOnce()

			await expect(openEngine(fakeSdk, handle, dir, listeners)).resolves.toMatchObject({ fatal: "open" })
			expect(client.openSyncEngine).toHaveBeenCalledTimes(1)
			expect(existsSync(baseline())).toBe(false)
		})

		it("gives up when the open after the reset fails too", async () => {
			writeFileSync(baseline(), "x".repeat(PAGE))

			const { client, handle } = fakeClient(() => Promise.reject(openFailed()))

			await expect(openEngine(fakeSdk, handle, dir, listeners)).resolves.toMatchObject({ fatal: "open" })
			expect(client.openSyncEngine).toHaveBeenCalledTimes(2)
		})
	})
})

describe("clientsFromSession", () => {
	const blob = JSON.stringify({
		email: "user@example.com",
		userId: "$bigint:7n",
		rootUuid: "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e9f0a2b",
		authInfo: "a",
		privateKey: "p",
		apiKey: "k",
		authVersion: 2
	})

	it("refuses a blob that is no session, and keys the SDK cannot parse", () => {
		expect(clientsFromSession(fakeSdk, "not json", "Info", NATIVE_SPEED)).toBeNull()

		const fromStringified = vi.fn(() => {
			throw sdkError(5)
		})
		const sdk = { ...fakeSdk, UnauthJsClient: { fromConfig: () => ({ fromStringified }) } } as unknown as typeof fakeSdk

		expect(clientsFromSession(sdk, blob, "Debug", NATIVE_SPEED)).toBeNull()
		expect(fromStringified).toHaveBeenCalledWith(expect.objectContaining({ userId: 7n }))
	})

	// One UnauthJsClient's clients share its limiters and budget: each client needs its own.
	it("builds each client from its own fromConfig call, with its own speed and files at once", () => {
		const built: { config: unknown; client: object }[] = []
		const fromConfig = vi.fn((config: unknown) => ({
			fromStringified: () => {
				const client = {}

				built.push({ config, client })

				return client
			}
		}))
		const sdk = { ...fakeSdk, UnauthJsClient: { fromConfig } } as unknown as typeof fakeSdk
		const clients = clientsFromSession(sdk, blob, "Info", {
			speed: {
				sync: { preset: "batterySaver", customConcurrency: 48, uploadKbps: 0, downloadKbps: 0 },
				transfers: { preset: "performance", customConcurrency: 48, uploadKbps: 4, downloadKbps: 900 }
			},
			filesAtOnce: { sync: 2, transfers: 10 }
		})

		expect(fromConfig).toHaveBeenCalledTimes(2)
		expect(built.map(entry => entry.config)).toEqual([
			{
				logLevel: fakeSdk.LogLevel.Info,
				concurrency: 12,
				rateLimitPerSec: 64,
				fileIoMemoryBudget: BigInt(8 * 1_048_604),
				uploadBandwidthKilobytesPerSec: 0,
				downloadBandwidthKilobytesPerSec: 0,
				maxConcurrentFiles: 2
			},
			{
				logLevel: fakeSdk.LogLevel.Info,
				concurrency: 96,
				rateLimitPerSec: 320,
				fileIoMemoryBudget: BigInt(64 * 1_048_604),
				// The SDK refuses an upload limit under 16 KB/s at construction.
				uploadBandwidthKilobytesPerSec: 16,
				downloadBandwidthKilobytesPerSec: 900,
				maxConcurrentFiles: 10
			}
		])
		expect(clients?.sync).toBe(built[0]?.client)
		expect(clients?.transfers).toBe(built[1]?.client)
		expect(clients?.sync).not.toBe(clients?.transfers)
	})
})
