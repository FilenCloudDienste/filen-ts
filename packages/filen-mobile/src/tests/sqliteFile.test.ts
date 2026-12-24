import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

vi.mock("@/constants", async () => await import("@/tests/mocks/constants"))

const PAGE_SIZE = 8192
const MARKER = "decrypted-file-name"
const FILE_SUFFIXES = ["", "-wal", "-shm", "-journal"]

let directory = ""

const dbPath = () => path.join(directory, "sqlite.db")

// op-sqlite puts the primary result code on the error, node:sqlite the extended one.
function withCode<T>(fn: () => T): T {
	try {
		return fn()
	} catch (err) {
		throw Object.assign(new Error((err as Error).message), { code: ((err as { errcode?: number }).errcode ?? 0) & 0xff })
	}
}

// op-sqlite's surface as sqlite.ts uses it, over a real file.
vi.mock("@op-engineering/op-sqlite", () => ({
	open: () => {
		const db = new DatabaseSync(dbPath())
		const query = (sql: string, params: unknown[] = []) =>
			withCode(() => db.prepare(sql).all(...(params as string[])) as Record<string, unknown>[])

		openHandles.push(db)

		return {
			execute: async (sql: string, params?: unknown[]) => {
				if (params) {
					query(sql, params)
				} else {
					// The pragma rejects a directory that does not exist, and the mocked cache directory does not.
					withCode(() => db.exec(sql.replace(/(?<=PRAGMA temp_store_directory = ')[^']*/, () => directory)))
				}

				return { rows: [], rowsAffected: 0 }
			},
			executeRaw: async (sql: string, params?: unknown[]) => ({
				rawRows: query(sql, params).map(row => Object.values(row)),
				columnNames: [],
				rowsAffected: 0
			}),
			executeBatch: async (commands: [string, unknown[]][]) => {
				db.exec("BEGIN")

				for (const [sql, params] of commands) {
					query(sql, params)
				}

				db.exec("COMMIT")
			},
			delete: () => {
				db.close()

				for (const suffix of FILE_SUFFIXES) {
					rmSync(dbPath() + suffix, { force: true })
				}
			}
		}
	}
}))

const openHandles: DatabaseSync[] = []

function closeHandles(): void {
	for (const db of openHandles.splice(0)) {
		if (db.isOpen) {
			db.close()
		}
	}
}

async function createSqlite() {
	const { default: instance } = await import("@/lib/sqlite")

	return new (instance.constructor as new () => typeof instance)()
}

// A killed process never closes its connection, which would checkpoint: continue on a copy of its files.
function continueAfterKill(): void {
	const copy = mkdtempSync(path.join(tmpdir(), "filen-sqlite-"))

	for (const suffix of ["", "-wal"]) {
		copyFileSync(dbPath() + suffix, path.join(copy, "sqlite.db" + suffix))
	}

	closeHandles()
	rmSync(directory, { recursive: true, force: true })

	directory = copy
}

function readDatabaseFiles(): Buffer {
	return Buffer.concat([readFileSync(dbPath()), readFileSync(`${dbPath()}-wal`)])
}

function markersOnDisk(): number {
	return FILE_SUFFIXES.filter(suffix => existsSync(dbPath() + suffix)).reduce(
		(count, suffix) => count + readFileSync(dbPath() + suffix, "latin1").split(MARKER).length - 1,
		0
	)
}

// Shipped builds switched to WAL first, which left auto_vacuum at 0 for the life of the file.
function createLegacyDatabase(rows: [string, string][]): void {
	const db = new DatabaseSync(dbPath())

	db.exec(
		`PRAGMA page_size = ${PAGE_SIZE}; PRAGMA journal_mode = WAL; PRAGMA auto_vacuum = INCREMENTAL; PRAGMA secure_delete = FAST; ` +
			"CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) WITHOUT ROWID; BEGIN"
	)

	const insert = db.prepare("INSERT INTO kv (key, value) VALUES (?, ?)")

	for (const [key, value] of rows) {
		insert.run(key, value)
	}

	db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)")
	db.close()
}

function numberedRows(prefix: string, count: number): [string, string][] {
	return Array.from({ length: count }, (_, index) => [`${prefix}${String(index).padStart(5, "0")}`, JSON.stringify(MARKER.repeat(20))])
}

function zeroPages(isTarget: (page: Buffer, pageNumber: number) => boolean): number {
	const file = readFileSync(dbPath())
	let zeroed = 0

	for (let offset = 0; offset < file.length; offset += PAGE_SIZE) {
		const page = file.subarray(offset, offset + PAGE_SIZE)

		if (isTarget(page, offset / PAGE_SIZE + 1)) {
			page.fill(0)
			zeroed++
		}
	}

	writeFileSync(dbPath(), file)

	return zeroed
}

async function pragma(sqlite: Awaited<ReturnType<typeof createSqlite>>, name: string): Promise<unknown> {
	return (await (await sqlite.openDb()).executeRaw(`PRAGMA ${name}`)).rawRows[0]?.[0]
}

describe("sqlite on a real file", () => {
	beforeEach(() => {
		directory = mkdtempSync(path.join(tmpdir(), "filen-sqlite-"))
	})

	afterEach(() => {
		closeHandles()
		rmSync(directory, { recursive: true, force: true })
	})

	describe("wipe", () => {
		it("leaves no plaintext and no free pages in a database this version created", async () => {
			const sqlite = await createSqlite()

			await sqlite.init()

			expect(await pragma(sqlite, "auto_vacuum")).toBe(2)
			expect(await pragma(sqlite, "page_size")).toBe(PAGE_SIZE)

			for (const [key, value] of numberedRows("reactQuery_v2:", 500)) {
				await sqlite.kvAsync.set(key, value)
			}

			expect(markersOnDisk()).toBeGreaterThan(500)

			await sqlite.clearAsync()

			expect(markersOnDisk()).toBe(0)
			expect(await pragma(sqlite, "auto_vacuum")).toBe(2)
			expect(await pragma(sqlite, "freelist_count")).toBe(0)
		})

		it("leaves no plaintext in a database created with the old statement order", async () => {
			createLegacyDatabase(numberedRows("reactQuery_v2:", 2000))

			const sizeBefore = statSync(dbPath()).size
			const sqlite = await createSqlite()

			await sqlite.init()

			// A full vacuum copies the whole database, so one that still holds rows waits for its wipe.
			expect(await pragma(sqlite, "auto_vacuum")).toBe(0)

			await sqlite.clearAsync()

			expect(markersOnDisk()).toBe(0)
			expect(statSync(dbPath()).size).toBeLessThan(sizeBefore / 10)
			expect(await pragma(sqlite, "auto_vacuum")).toBe(2)
		})

		it("truncates the write-ahead log when the vacuum fails", async () => {
			const sqlite = await createSqlite()
			const db = await sqlite.openDb()
			const execute = db.execute.bind(db)
			const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})

			await sqlite.kvAsync.set("key", MARKER)

			db.execute = async (sql, params) => {
				if (sql.includes("VACUUM")) {
					throw new Error("cannot VACUUM")
				}

				return await execute(sql, params)
			}

			await expect(sqlite.clearAsync()).resolves.toBeUndefined()

			expect(statSync(`${dbPath()}-wal`).size).toBe(0)
			expect(consoleError).toHaveBeenCalled()

			consoleError.mockRestore()
		})

		it.each([
			["before the vacuum", "DELETE FROM kv"],
			["before the checkpoint", "DELETE FROM kv; VACUUM"]
		])("finishes on the next open when the app was killed %s", async (_name, statements) => {
			const interrupted = await createSqlite()

			for (const [key, value] of numberedRows("reactQuery_v2:", 500)) {
				await interrupted.kvAsync.set(key, value)
			}

			const db = await interrupted.openDb()

			await db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
			await db.execute(statements)

			continueAfterKill()

			expect(markersOnDisk()).toBeGreaterThan(0)

			await (await createSqlite()).init()

			expect(markersOnDisk()).toBe(0)
		})

		it("scrubs what an earlier version's wipe left behind on the next open", async () => {
			createLegacyDatabase(numberedRows("reactQuery_v2:", 2000))

			const legacy = new DatabaseSync(dbPath())

			legacy.exec("DELETE FROM kv; PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE)")
			legacy.close()

			expect(markersOnDisk()).toBeGreaterThan(0)

			const sqlite = await createSqlite()

			await sqlite.init()

			expect(markersOnDisk()).toBe(0)
			expect(await pragma(sqlite, "auto_vacuum")).toBe(2)
		})
	})

	it("writes nothing when it opens a file that holds rows, so a full disk does not stop the start", async () => {
		const sqlite = await createSqlite()

		for (const [key, value] of numberedRows("reactQuery_v2:", 500)) {
			await sqlite.kvAsync.set(key, value)
		}

		// The first run over new rows stores their statistics.
		await (await sqlite.openDb()).execute("PRAGMA optimize = 0x10002")

		continueAfterKill()

		const before = readDatabaseFiles()
		const reopened = await createSqlite()

		await reopened.init()

		expect(await pragma(reopened, "auto_vacuum")).toBe(2)
		expect(readDatabaseFiles().equals(before)).toBe(true)
	})

	describe("damaged file", () => {
		const rows: [string, string][] = [
			...numberedRows("cameraUpload:hashes:", 1000),
			["inflightChatMessages", '"unsent"'],
			["notesOffline:marked:note", '"marked"'],
			...numberedRows("reactQuery_v2:", 1000),
			["zzz", '"last"']
		]

		it.each([
			["header", 1],
			["kv root", 2]
		])("starts empty when the %s page is unreadable", async (_name, target) => {
			createLegacyDatabase(rows)

			zeroPages((_page, pageNumber) => pageNumber === target)

			const sqlite = await createSqlite()

			await sqlite.init()

			expect(await sqlite.kvAsync.get("inflightChatMessages")).toBeNull()

			await sqlite.kvAsync.set("key", "value")

			expect(await sqlite.kvAsync.get("key")).toBe("value")
			expect(await pragma(sqlite, "integrity_check")).toBe("ok")
		})

		it("keeps the readable rows outside the query cache when it replaces the file", async () => {
			createLegacyDatabase(rows)

			expect(zeroPages(page => page.includes("cameraUpload:hashes:00000"))).toBe(1)

			const sqlite = await createSqlite()

			await sqlite.init()

			expect(await sqlite.kvAsync.get("inflightChatMessages")).toBe("unsent")
			expect(await sqlite.kvAsync.get("notesOffline:marked:note")).toBe("marked")
			expect(await sqlite.kvAsync.get("zzz")).toBe("last")
			expect(await sqlite.kvAsync.get("cameraUpload:hashes:00999")).not.toBeNull()
			expect(await sqlite.kvAsync.get("reactQuery_v2:00999")).toBeNull()
			expect(await pragma(sqlite, "integrity_check")).toBe("ok")
		})

		it("keeps every readable row when fewer rows than one salvage read lie next to the damage", async () => {
			const expected = [
				["inflightChatMessages", "unsent"],
				["inflightNoteContent", "unsaved"],
				...Array.from({ length: 6 }, (_, index) => [`notesOffline:marked:${index}`, "marked"])
			] as [string, string][]

			createLegacyDatabase([
				...numberedRows("backgroundRunLog:", 30),
				...expected.map(([key, value]): [string, string] => [key, JSON.stringify(value)]),
				...numberedRows("reactQuery_v2:", 400)
			])

			expect(zeroPages(page => page.includes("backgroundRunLog:00000"))).toBe(1)

			const sqlite = await createSqlite()

			await sqlite.init()

			for (const [key, value] of expected) {
				expect(await sqlite.kvAsync.get(key)).toBe(value)
			}

			expect(await sqlite.kvAsync.get("backgroundRunLog:00000")).toBeNull()
		})

		it("keeps the file when one page of the query cache is unreadable", async () => {
			createLegacyDatabase(rows)

			expect(zeroPages(page => page.includes("reactQuery_v2:00500"))).toBe(1)

			const sqlite = await createSqlite()

			await sqlite.init()

			expect(await sqlite.kvAsync.get("inflightChatMessages")).toBe("unsent")
			expect(await sqlite.kvAsync.get("reactQuery_v2:00000")).not.toBeNull()
		})

		it("wipes a file whose damaged page makes the delete fail", async () => {
			createLegacyDatabase(rows)
			zeroPages(page => page.includes("reactQuery_v2:00500"))

			const sqlite = await createSqlite()

			await sqlite.init()
			await sqlite.clearAsync()

			expect(markersOnDisk()).toBe(0)
			expect(await sqlite.kvAsync.get("inflightChatMessages")).toBeNull()

			await sqlite.kvAsync.set("key", "value")

			expect(await sqlite.kvAsync.get("key")).toBe("value")
		})
	})
})
