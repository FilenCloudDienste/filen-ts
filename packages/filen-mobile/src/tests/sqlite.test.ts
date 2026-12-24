import { vi, describe, it, expect, beforeEach } from "vitest"
import { mockDb, open } from "@/tests/mocks/opSqlite"

vi.mock("@op-engineering/op-sqlite", async () => await import("@/tests/mocks/opSqlite"))

vi.mock("@/lib/utils", () => ({}))

vi.mock("@/lib/paths", () => ({
	normalizeFilePathForSdk: (path: string) => path.trim().replace(/^file:\/+/, "/")
}))

vi.mock("@/constants", async () => await import("@/tests/mocks/constants"))

// In-memory store backing the op-sqlite mock. The real sqlite lib uses one-shot
// db.execute / db.executeRaw (no shared prepared statements), so the mock parses
// the handful of SQL patterns the kv layer issues and operates on this Map.
const store = new Map<string, string>()

const stripWildcard = (param: unknown): string => (param as string).replace(/%$/, "")

const executeImpl = async (query: string, params?: unknown[]) => {
	if (query.startsWith("INSERT")) {
		store.set(params![0] as string, params![1] as string)

		return { rows: [], insertId: 1, rowsAffected: 1 }
	}

	if (query.startsWith("DELETE FROM kv WHERE key =")) {
		const existed = store.delete(params![0] as string)

		return { rows: [], insertId: undefined, rowsAffected: existed ? 1 : 0 }
	}

	if (query.startsWith("DELETE FROM kv WHERE key >=")) {
		const lower = params![0] as string
		const upper = params![1] as string
		let rowsAffected = 0

		for (const key of [...store.keys()]) {
			if (key >= lower && key < upper) {
				store.delete(key)
				rowsAffected++
			}
		}

		return { rows: [], insertId: undefined, rowsAffected }
	}

	if (query.startsWith("DELETE FROM kv")) {
		const rowsAffected = store.size

		store.clear()

		return { rows: [], insertId: undefined, rowsAffected }
	}

	return { rows: [], insertId: undefined, rowsAffected: 0 }
}

const executeRawRowsImpl = async (query: string, params?: unknown[]) => {
	if (query.startsWith("SELECT value")) {
		const value = store.get(params![0] as string)

		return value !== undefined ? [[value]] : []
	}

	if (query.startsWith("SELECT key, value")) {
		const prefix = stripWildcard(params![0])

		return [...store.entries()].filter(([key]) => key.startsWith(prefix))
	}

	if (query.startsWith("SELECT key FROM kv WHERE key LIKE")) {
		const prefix = stripWildcard(params![0])

		return [...store.keys()].filter(key => key.startsWith(prefix)).map(key => [key])
	}

	return []
}

// op-sqlite 17: executeRaw resolves to { rawRows, columnNames, rowsAffected }.
const executeRawImpl = async (query: string, params?: unknown[]) => ({
	rawRows: await executeRawRowsImpl(query, params),
	columnNames: [] as string[],
	rowsAffected: 0
})

// Shared module references that survive across tests without resetModules.
// We import them once at the top level — they stay consistent with what
// sqlite.ts imports (same module evaluation, same object references).
let sqliteModule: typeof import("@/lib/sqlite") | null = null
let storageRootsModule: typeof import("@/lib/storageRoots") | null = null
let expoFsModule: typeof import("@/tests/mocks/expoFileSystem") | null = null

type Sqlite = any

async function getModules() {
	if (!sqliteModule) {
		sqliteModule = await import("@/lib/sqlite")
		storageRootsModule = await import("@/lib/storageRoots")
		expoFsModule = await import("@/tests/mocks/expoFileSystem")
	}

	return { sqliteModule, storageRootsModule: storageRootsModule!, expoFsModule: expoFsModule! }
}

async function createSqlite(): Promise<Sqlite> {
	const { sqliteModule } = await getModules()

	return new (sqliteModule!.default.constructor as new () => Sqlite)()
}

// Clear the op-sqlite store between tests; also clear the expo-file-system
// backing map so Directory.exists returns false for a freshly created instance.
async function resetAll() {
	vi.clearAllMocks()
	store.clear()
	mockDb.execute.mockImplementation(executeImpl)
	mockDb.executeRaw.mockImplementation(executeRawImpl)
	open.mockReturnValue(mockDb)

	const { expoFsModule } = await getModules()

	expoFsModule.fs.clear()
}

describe("Sqlite", () => {
	beforeEach(async () => {
		await resetAll()
	})

	describe("init", () => {
		it("calls open, runs INIT_QUERIES, and creates the kv table", async () => {
			const sqlite = await createSqlite()

			await sqlite.init()

			expect(open).toHaveBeenCalledTimes(1)
			expect(open).toHaveBeenCalledWith({
				name: "sqlite.db",
				location: expect.any(String)
			})

			const execArg = mockDb.execute.mock.calls.map(call => call[0] as string).join("; ")

			expect(execArg).toContain("PRAGMA journal_mode = WAL")
			expect(execArg).toContain("CREATE TABLE IF NOT EXISTS kv")
			expect(execArg).toContain("PRAGMA optimize")
			expect(execArg).not.toContain("foreign_keys")
		})

		it("is idempotent — calling init twice only opens db once", async () => {
			const sqlite = await createSqlite()

			await sqlite.init()
			await sqlite.init()

			expect(open).toHaveBeenCalledTimes(1)
		})

		it("creates the SQLITE_DB_FILE_DIRECTORY when it does not exist", async () => {
			// expoFsModule.fs is cleared in beforeEach, so Directory.exists === false
			// on any URI not yet present in the map. The spy must be set before init().
			const sqlite = await createSqlite()
			const { storageRootsModule } = await getModules()
			const dir = storageRootsModule.SQLITE_DB_FILE_DIRECTORY
			const createSpy = vi.spyOn(dir, "create")

			await sqlite.init()

			expect(createSpy).toHaveBeenCalledWith({ idempotent: true, intermediates: true })
		})
	})

	describe("openDb", () => {
		it("returns db after init", async () => {
			const sqlite = await createSqlite()
			const db = await sqlite.openDb()

			expect(db).toBe(mockDb)
		})

		it("throws if db is null after init", async () => {
			const sqlite = await createSqlite()

			;(sqlite as any).initDone = true
			;(sqlite as any).db = null

			await expect(sqlite.openDb()).rejects.toThrow("SQLite database not initialized")
		})
	})

	describe("kvAsync.set", () => {
		it("returns the insertId from execute", async () => {
			const sqlite = await createSqlite()
			const result = await sqlite.kvAsync.set("test-key", "test-value")

			expect(result).toBe(1)
		})

		it("returns null for null value", async () => {
			const sqlite = await createSqlite()
			const result = await sqlite.kvAsync.set("key", null)

			expect(result).toBeNull()
		})

		it("returns null for undefined value", async () => {
			const sqlite = await createSqlite()
			const result = await sqlite.kvAsync.set("key", undefined)

			expect(result).toBeNull()
		})

		it("returns null when insertId is undefined (insertId ?? null coercion)", async () => {
			const sqlite = await createSqlite()

			// The INIT_QUERIES batch is the first execute() call; replace the mock
			// with one that returns insertId: undefined specifically for INSERT queries.
			// All other calls (PRAGMA, etc.) fall through to the real executeImpl via
			// the default implementation already on mockDb.execute.
			const originalImpl = mockDb.execute.getMockImplementation()!

			mockDb.execute.mockImplementation(async (query: string, params?: unknown[]) => {
				if (query.startsWith("INSERT")) {
					return { rows: [], insertId: undefined, rowsAffected: 1 }
				}

				return originalImpl(query, params)
			})

			const result = await sqlite.kvAsync.set("any-key", "any-value")

			expect(result).toBeNull()
		})
	})

	describe("kvAsync.get", () => {
		it("returns null for missing key", async () => {
			const sqlite = await createSqlite()
			const result = await sqlite.kvAsync.get("nonexistent")

			expect(result).toBeNull()
		})

		it("returns the deserialized value for an existing key", async () => {
			const sqlite = await createSqlite()

			await sqlite.kvAsync.set("existing-key", { foo: "bar", n: 42 })
			const result = await sqlite.kvAsync.get("existing-key")

			expect(result).toEqual({ foo: "bar", n: 42 })
		})

		it("rejects when the stored value is corrupt and cannot be deserialized", async () => {
			const sqlite = await createSqlite()

			// Inject raw corrupt data directly into the backing store, bypassing
			// set() so the serializer never processes it.
			store.set("corrupt-key", "}{not valid json at all")

			await expect(sqlite.kvAsync.get("corrupt-key")).rejects.toThrow()
		})
	})

	describe("kvAsync.remove", () => {
		it("removes the key", async () => {
			const sqlite = await createSqlite()

			await sqlite.kvAsync.set("doomed-key", "value")
			await sqlite.kvAsync.remove("doomed-key")

			expect(await sqlite.kvAsync.get("doomed-key")).toBeNull()
		})
	})

	describe("clearAsync", () => {
		it("removes all entries from the store", async () => {
			const sqlite = await createSqlite()

			await sqlite.kvAsync.set("one", "1")
			await sqlite.kvAsync.set("two", "2")

			await sqlite.clearAsync()

			expect(store.size).toBe(0)
		})
	})

	// Defense-in-depth for the logout wipe: an aborted sync's late INSERT that
	// started BEFORE clearAsync() but executes AFTER it must be discarded, never
	// re-INSERTed into the just-emptied kv. Mirrors cache.ts's clearGeneration pattern.
	describe("kv clear-generation guard", () => {
		it("discards a write that started before clearAsync and lands after it", async () => {
			const sqlite = await createSqlite()

			await sqlite.init()

			// Stall the write's openDb call so the wipe can land in between.
			const originalOpenDb = sqlite.openDb.bind(sqlite)
			let releaseStalledOpen!: () => void
			const stalledOpenGate = new Promise<void>(resolve => {
				releaseStalledOpen = resolve
			})
			let openCalls = 0

			sqlite.openDb = vi.fn().mockImplementation(async () => {
				openCalls++

				if (openCalls === 1) {
					await stalledOpenGate
				}

				return await originalOpenDb()
			})

			// The write captures its generation, serializes, then stalls on openDb.
			const writePromise = sqlite.kvAsync.set("stale-key", "stale-value")

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(openCalls).toBe(1)

			// The wipe lands while the write is stalled.
			await sqlite.clearAsync()

			releaseStalledOpen()

			const result = await writePromise

			// The superseded write is discarded silently.
			expect(result).toBeNull()
			expect(await sqlite.kvAsync.get("stale-key")).toBeNull()
		})

		it("normal writes after a wipe are unaffected", async () => {
			const sqlite = await createSqlite()

			await sqlite.clearAsync()
			await sqlite.kvAsync.set("fresh-key", "fresh-value")

			expect(await sqlite.kvAsync.get("fresh-key")).toBe("fresh-value")
		})

		it("the generation survives multiple clears — a write stalled across two wipes is still discarded", async () => {
			const sqlite = await createSqlite()

			await sqlite.init()

			const originalOpenDb = sqlite.openDb.bind(sqlite)
			let releaseStalledOpen!: () => void
			const stalledOpenGate = new Promise<void>(resolve => {
				releaseStalledOpen = resolve
			})
			let openCalls = 0

			sqlite.openDb = vi.fn().mockImplementation(async () => {
				openCalls++

				if (openCalls === 1) {
					await stalledOpenGate
				}

				return await originalOpenDb()
			})

			const writePromise = sqlite.kvAsync.set("stale-key", "stale-value")

			await new Promise(resolve => setTimeout(resolve, 0))

			// Two wipes — the generation keeps advancing, never resets.
			await sqlite.clearAsync()
			await sqlite.clearAsync()

			releaseStalledOpen()

			expect(await writePromise).toBeNull()
			expect(await sqlite.kvAsync.get("stale-key")).toBeNull()

			// And the store still accepts new writes afterwards.
			await sqlite.kvAsync.set("post-wipe", "ok")

			expect(await sqlite.kvAsync.get("post-wipe")).toBe("ok")
		})
	})

	describe("init error propagation", () => {
		it("propagates error from open() through init()", async () => {
			open.mockImplementationOnce(() => {
				throw new Error("disk full")
			})

			const sqlite = await createSqlite()

			await expect(sqlite.init()).rejects.toThrow("disk full")
		})

		it("openDb() rejects (does not busy-loop) when init persistently fails", async () => {
			vi.useFakeTimers()

			try {
				// open() always throws, so init() can never set initDone — openDb()
				// must give up after bounded retries instead of spinning forever.
				open.mockImplementation(() => {
					throw new Error("disk full")
				})

				const sqlite = await createSqlite()
				const openPromise = sqlite.openDb()

				// Surface the eventual rejection; drain backoff timers so the bounded
				// retry loop runs to exhaustion rather than hanging the test.
				const assertion = expect(openPromise).rejects.toThrow("disk full")

				await vi.runAllTimersAsync()
				await assertion

				// open() was attempted multiple times (bounded retry), not once and not unbounded.
				expect(open.mock.calls.length).toBeGreaterThan(1)
			} finally {
				vi.useRealTimers()
			}
		})
	})

	describe("damaged database recovery", () => {
		const sqliteError = (message: string, code: number) => Object.assign(new Error(`statement execution error: ${message}`), { code })

		const failExecute = (isTarget: (query: string) => boolean, error: Error, times: number = Number.POSITIVE_INFINITY) => {
			let failures = 0

			mockDb.execute.mockImplementation(async (query: string, params?: unknown[]) => {
				if (isTarget(query) && failures < times) {
					failures++

					throw error
				}

				return await executeImpl(query, params)
			})
		}

		it.each([
			["SQLITE_CORRUPT", 11],
			["SQLITE_NOTADB", 26]
		])("replaces the file once when the init statements fail with %s", async (_name, code) => {
			failExecute(query => query.includes("CREATE TABLE"), sqliteError("damaged", code), 1)

			const sqlite = await createSqlite()

			await sqlite.init()

			expect(mockDb.delete).toHaveBeenCalledTimes(1)
			expect(open).toHaveBeenCalledTimes(2)

			await sqlite.kvAsync.set("after", "reset")

			expect(await sqlite.kvAsync.get("after")).toBe("reset")
		})

		it("rejects after one replacement when the new file fails too, and a later init starts over", async () => {
			failExecute(query => query.includes("CREATE TABLE"), sqliteError("damaged", 11), 2)

			const sqlite = await createSqlite()

			await expect(sqlite.init()).rejects.toMatchObject({ code: 11 })

			expect(mockDb.delete).toHaveBeenCalledTimes(1)
			expect(open).toHaveBeenCalledTimes(2)

			await expect(sqlite.init()).resolves.toBeUndefined()
		})

		it("reopens when the damaged file is already gone", async () => {
			failExecute(query => query.includes("CREATE TABLE"), sqliteError("damaged", 11), 1)
			mockDb.delete.mockImplementationOnce(() => {
				throw new Error("op-sqlite: db file not found")
			})

			const sqlite = await createSqlite()

			await expect(sqlite.init()).resolves.toBeUndefined()

			expect(open).toHaveBeenCalledTimes(2)
		})

		it("reports a wipe's replacement and its failed delete without the logger, which logout has purged", async () => {
			const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
			const sqlite = await createSqlite()

			await sqlite.init()
			failExecute(query => query === "DELETE FROM kv", sqliteError("damaged", 11), 1)
			mockDb.delete.mockImplementationOnce(() => {
				throw new Error("op-sqlite: db file not found")
			})

			await sqlite.clearAsync()

			const reported = consoleError.mock.calls.map(call => JSON.stringify(call)).join("\n")

			consoleError.mockRestore()

			expect(reported).toContain("statement execution error: damaged")
			expect(reported).toContain("op-sqlite: db file not found")
		})

		it("opens the file again after a wipe could not reopen it", async () => {
			const sqlite = await createSqlite()

			await sqlite.init()
			failExecute(query => query === "DELETE FROM kv", sqliteError("damaged", 11), 1)
			open.mockImplementationOnce(() => {
				throw new Error("cannot open")
			})

			await expect(sqlite.clearAsync()).rejects.toThrow("cannot open")

			await sqlite.kvAsync.set("after", "wipe")

			expect(await sqlite.kvAsync.get("after")).toBe("wipe")
		})

		it.each([
			["SQLITE_BUSY", 5],
			["SQLITE_IOERR", 10],
			["SQLITE_FULL", 13]
		])("keeps the file and rejects on %s", async (_name, code) => {
			failExecute(query => query.includes("CREATE TABLE"), sqliteError("database disk image is malformed", code))

			const sqlite = await createSqlite()

			await expect(sqlite.init()).rejects.toMatchObject({ code })

			expect(mockDb.delete).not.toHaveBeenCalled()
			expect(open).toHaveBeenCalledTimes(1)
		})

		it("opens and keeps the rows when only the optimize pass hits a damaged page", async () => {
			store.set("inflightChatMessages", "{}")
			failExecute(query => query.includes("PRAGMA optimize"), sqliteError("damaged", 11))

			const sqlite = await createSqlite()

			await expect(sqlite.init()).resolves.toBeUndefined()

			expect(mockDb.delete).not.toHaveBeenCalled()
			expect(store.has("inflightChatMessages")).toBe(true)
		})
	})

	describe("round-trip via execute/executeRaw", () => {
		it("set then get preserves the value through serializer", async () => {
			const sqlite = await createSqlite()

			await sqlite.kvAsync.set("roundtrip", { numbers: [1, 2, 3], nested: { ok: true } })
			const result = await sqlite.kvAsync.get("roundtrip")

			expect(result).toEqual({ numbers: [1, 2, 3], nested: { ok: true } })
		})

		it("set then get preserves string values", async () => {
			const sqlite = await createSqlite()

			await sqlite.kvAsync.set("greeting", "hello world")
			const result = await sqlite.kvAsync.get("greeting")

			expect(result).toBe("hello world")
		})
	})

	describe("removeByPrefixRange", () => {
		it("removes exactly the prefix range (RANGE predicate) and leaves neighbors", async () => {
			const sqlite = await createSqlite()

			await sqlite.kvAsync.set("cache:v1:a", "one")
			await sqlite.kvAsync.set("cache:v1:b", "two")
			await sqlite.kvAsync.set("cache:v2:c", "three")
			await sqlite.kvAsync.set("cache:v0:d", "zero")

			await sqlite.kvAsync.removeByPrefixRange("cache:v1:")

			expect(await sqlite.kvAsync.get("cache:v1:a")).toBeNull()
			expect(await sqlite.kvAsync.get("cache:v1:b")).toBeNull()
			expect(await sqlite.kvAsync.get("cache:v2:c")).toBe("three")
			expect(await sqlite.kvAsync.get("cache:v0:d")).toBe("zero")
		})
	})

	describe("private DB location (app-group container → private sandbox)", () => {
		it("anchors the DB off the shared container on iOS", async () => {
			const { storageRootsModule } = await getModules()

			expect(storageRootsModule.SQLITE_DB_FILE_DIRECTORY.uri).not.toContain("shared")
		})

		it("init() opens at the private location", async () => {
			const sqlite = await createSqlite()

			await sqlite.init()

			const openCalls = open.mock.calls as unknown as { name: string; location: string }[][]
			const openArgs = openCalls[0]![0]!

			expect(openArgs.location).not.toContain("shared")
			expect(openArgs.location).toContain("sqlite/v1")
		})
	})
})

describe("prefixUpperBound", () => {
	it("increments the final character to form an exclusive upper bound", async () => {
		const { prefixUpperBound } = await import("@/lib/kvScan")

		expect(prefixUpperBound("cache:v1:foo:")).toBe("cache:v1:foo;")
		expect(prefixUpperBound("reactQuery_v1:")).toBe("reactQuery_v1;")
	})

	it("captures exactly the keys sharing the prefix under BINARY ordering", async () => {
		const { prefixUpperBound } = await import("@/lib/kvScan")
		const prefix = "cache:v1:foo:"
		const upper = prefixUpperBound(prefix)
		const keys = ["cache:v1:foo:1", "cache:v1:foo:2", "cache:v1:foobar:1", "cache:v1:fon:1", "cache:v1:foo:"]
		const matched = keys.filter(key => key >= prefix && key < upper)

		expect(matched.sort()).toEqual(["cache:v1:foo:", "cache:v1:foo:1", "cache:v1:foo:2"].sort())
	})

	it("rejects prefixes that cannot form a valid exclusive upper bound", async () => {
		const { prefixUpperBound } = await import("@/lib/kvScan")

		expect(() => prefixUpperBound("")).toThrow()
		expect(() => prefixUpperBound("abc\uffff")).toThrow()
	})
})
