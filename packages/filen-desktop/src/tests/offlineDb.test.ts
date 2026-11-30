import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
	OFFLINE_MIGRATIONS,
	OFFLINE_SCHEMA_VERSION,
	openOfflineDb,
	type OfflineDb,
	type OfflineEntryRow,
	type OfflineItemRow
} from "../native/offline/db.ts"
import { offlineDbPath, offlineFilePath, offlineFilesDir, offlineStagingDir } from "../shared/offlineLayout.ts"

let dir = ""
let file = ""
let open: OfflineDb[] = []

const log = { warn: vi.fn<(message: string) => void>() }

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "offline-db-"))
	file = offlineDbPath(dir)
	open = []
})

afterEach(() => {
	for (const db of open) {
		db.close()
	}

	fs.rmSync(dir, { recursive: true, force: true })
})

function openDb(): OfflineDb {
	const opened = openOfflineDb(file, log)

	if (!opened.ok) {
		throw new Error(opened.reason)
	}

	open.push(opened.db)

	return opened.db
}

function probe(sql: string): unknown {
	const db = new DatabaseSync(file)

	try {
		const row = db.prepare(sql).get()

		return row === undefined ? undefined : Object.values(row)[0]
	} finally {
		db.close()
	}
}

function item(uuid: string, patch: Partial<OfflineItemRow> = {}): OfflineItemRow {
	return {
		uuid,
		kind: "directory",
		scope: "own",
		parentUuid: "remote-parent",
		context: null,
		name: uuid,
		markedAt: 1,
		state: "ready",
		error: null,
		size: 0,
		files: 0,
		storedFiles: 0,
		stableUuid: null,
		...patch
	}
}

function entry(uuid: string, root: string, patch: Partial<OfflineEntryRow> = {}): OfflineEntryRow {
	return {
		uuid,
		root,
		parent: root,
		kind: "file",
		name: uuid,
		nameKey: uuid,
		path: uuid,
		size: 0,
		mime: null,
		lastModified: null,
		created: null,
		timestamp: 1,
		color: null,
		stableUuid: null,
		present: false,
		...patch
	}
}

// A directory item with its root entry.
function putTree(db: OfflineDb, uuid: string, parent = "remote-parent"): void {
	db.putItem(item(uuid, { parentUuid: parent }))
	db.upsertEntries([entry(uuid, uuid, { kind: "directory", parent, path: "" })])
}

describe("openOfflineDb", () => {
	test("opens in WAL with the schema version", () => {
		openDb()

		expect(probe("PRAGMA journal_mode")).toBe("wal")
		expect(probe("PRAGMA user_version")).toBe(OFFLINE_SCHEMA_VERSION)
		expect(OFFLINE_MIGRATIONS.length).toBe(OFFLINE_SCHEMA_VERSION)
	})

	test("the entries table has a nullable stable_uuid column", () => {
		const db = openDb()
		const raw = new DatabaseSync(file)
		const column = raw
			.prepare("PRAGMA table_info(entries)")
			.all()
			.find(row => row["name"] === "stable_uuid")

		raw.close()
		expect(column?.["type"]).toBe("TEXT")
		expect(column?.["notnull"]).toBe(0)

		putTree(db, "d")
		db.upsertEntries([entry("f", "d", { stableUuid: "s1" }), entry("sub", "d", { kind: "directory", stableUuid: null })])

		expect(db.entry("f")?.stableUuid).toBe("s1")
		expect(db.entry("sub")?.stableUuid).toBeNull()
	})

	test("an older schema version is migrated and keeps its rows", () => {
		const first = openDb()

		putTree(first, "d")
		first.upsertEntries([entry("f", "d", { stableUuid: "s1" })])
		first.close()
		open = []

		const migrations = [...OFFLINE_MIGRATIONS, (db: DatabaseSync) => db.exec("ALTER TABLE items ADD COLUMN extra TEXT")]
		const opened = openOfflineDb(file, log, { migrations, version: 2 })

		expect(opened.ok).toBe(true)

		if (!opened.ok) {
			return
		}

		open.push(opened.db)
		expect(opened.db.item("d")?.uuid).toBe("d")
		expect(opened.db.item("d")?.stableUuid).toBeNull()
		expect(opened.db.entry("f")?.stableUuid).toBe("s1")
		opened.db.close()
		open = []
		expect(probe("PRAGMA user_version")).toBe(2)
		expect(probe("SELECT COUNT(*) FROM pragma_table_info('items') WHERE name = 'extra'")).toBe(1)
		expect(log.warn).not.toHaveBeenCalled()
	})

	test("a newer schema version is left untouched and refused", () => {
		const seed = new DatabaseSync(file)

		seed.exec("CREATE TABLE later (id TEXT); INSERT INTO later VALUES ('x'); PRAGMA user_version = 99")
		seed.close()

		const before = fs.readFileSync(file)

		expect(openOfflineDb(file, log)).toEqual({ ok: false, reason: "newerSchema" })
		expect(fs.readFileSync(file).equals(before)).toBe(true)
		expect(fs.existsSync(file + "-wal")).toBe(false)
		expect(log.warn).not.toHaveBeenCalled()
	})

	test("a file that is not a database is wiped on the first statement", () => {
		fs.writeFileSync(file, "garbage")
		fs.mkdirSync(offlineFilesDir(dir))
		fs.writeFileSync(offlineFilePath(dir, "u1"), "bytes")
		fs.mkdirSync(path.join(offlineStagingDir(dir), "row"), { recursive: true })

		const db = openDb()

		expect(db.items()).toEqual([])
		expect(fs.existsSync(offlineFilesDir(dir))).toBe(false)
		expect(fs.existsSync(offlineStagingDir(dir))).toBe(false)
		expect(log.warn).toHaveBeenCalledTimes(1)
		expect(log.warn).toHaveBeenCalledWith("offline: store reset (corrupt)")
		expect(probe("PRAGMA user_version")).toBe(OFFLINE_SCHEMA_VERSION)
	})
})

describe("OfflineDb", () => {
	test("items round-trip with their error and the root entry's stable uuid", () => {
		const db = openDb()

		db.putItem(
			item("f", {
				kind: "file",
				scope: "shared",
				context: "ctx",
				state: "error",
				error: { code: "localFull" },
				stableUuid: "ignored"
			})
		)
		db.upsertEntries([entry("f", "f", { parent: "remote-parent", path: "", stableUuid: "s1" })])

		expect(db.item("f")).toEqual(
			item("f", { kind: "file", scope: "shared", context: "ctx", state: "error", error: { code: "localFull" }, stableUuid: "s1" })
		)

		db.setItemState("f", "ready", null)
		expect(db.item("f")?.state).toBe("ready")
		expect(db.item("f")?.error).toBeNull()
		expect(db.item("missing")).toBeUndefined()
	})

	test("putItem on an existing item keeps its entries", () => {
		const db = openDb()

		putTree(db, "d")
		db.upsertEntries([entry("f", "d")])
		db.putItem(item("d", { name: "renamed" }))

		expect(db.item("d")?.name).toBe("renamed")
		expect(db.entry("f")?.root).toBe("d")
	})

	test("deleting an item cascades to its entries", () => {
		const db = openDb()

		putTree(db, "d")
		db.upsertEntries([entry("f", "d")])
		db.deleteItem("d")

		expect(db.item("d")).toBeUndefined()
		expect(db.entry("d")).toBeUndefined()
		expect(db.entry("f")).toBeUndefined()
	})

	test("dropItemRow removes the item but keeps entries already re-rooted to another item", () => {
		const db = openDb()

		putTree(db, "a")
		putTree(db, "b")
		db.upsertEntries([entry("f", "a")])
		db.upsertEntries([entry("f", "b"), entry("a", "b", { kind: "directory", parent: "b", path: "a" })])
		db.dropItemRow("a")

		expect(db.item("a")).toBeUndefined()
		expect(db.entry("f")?.root).toBe("b")
		expect(db.entry("a")?.root).toBe("b")
	})

	test("dropItemRow refuses an item that still roots entries", () => {
		const db = openDb()

		putTree(db, "a")
		db.upsertEntries([entry("f", "a")])

		expect(() => db.dropItemRow("a")).toThrow("still roots entries")
		expect(db.item("a")?.uuid).toBe("a")
		expect(db.entry("f")?.root).toBe("a")
		expect(() => db.dropItemRow("missing")).not.toThrow()
	})

	test("rootOf finds the tree of any entry; itemsWithParent finds roots and standalone files by remote parent", () => {
		const db = openDb()

		putTree(db, "d", "p1")
		db.putItem(item("s", { kind: "file", parentUuid: "p1" }))
		db.upsertEntries([entry("s", "s", { parent: "p1", path: "" })])
		putTree(db, "other", "p2")
		db.upsertEntries([entry("sub", "d", { kind: "directory" }), entry("f", "d", { parent: "sub" })])

		expect(db.rootOf("f")).toBe("d")
		expect(db.rootOf("d")).toBe("d")
		expect(db.rootOf("nope")).toBeUndefined()
		expect(
			db
				.itemsWithParent("p1")
				.map(row => row.uuid)
				.sort()
		).toEqual(["d", "s"])
		expect(db.itemsWithParent("p3")).toEqual([])
	})

	test("standaloneByNameKey finds a standalone file of one parent by its name key", () => {
		const db = openDb()

		db.putItem(item("s", { kind: "file", parentUuid: "p1" }))
		db.upsertEntries([entry("s", "s", { parent: "p1", path: "", nameKey: "a.txt" })])
		putTree(db, "d", "p1")
		db.updateEntry("d", { nameKey: "a.txt" })

		expect(db.standaloneByNameKey("p1", "a.txt")?.uuid).toBe("s")
		expect(db.standaloneByNameKey("p1", "b.txt")).toBeUndefined()
		expect(db.standaloneByNameKey("p2", "a.txt")).toBeUndefined()
	})

	test("children lists one directory's entries", () => {
		const db = openDb()

		putTree(db, "d")
		db.upsertEntries([entry("sub", "d", { kind: "directory" }), entry("f1", "d", { parent: "sub" }), entry("f2", "d")])

		expect(
			db
				.children("sub")
				.map(row => row.uuid)
				.sort()
		).toEqual(["f1"])
		expect(
			db
				.children("d")
				.map(row => row.uuid)
				.sort()
		).toEqual(["f2", "sub"])
		expect(db.treeEntries("d").size).toBe(4)
		expect(db.entryUuids()).toEqual(new Set(["d", "sub", "f1", "f2"]))
	})

	test("updateEntry changes only the given fields, null included", () => {
		const db = openDb()

		putTree(db, "d")
		db.upsertEntries([entry("f", "d", { mime: "text/plain", color: "blue", lastModified: 5, created: 4 })])
		db.updateEntry("f", { name: "n", nameKey: "n", mime: null })

		expect(db.entry("f")).toEqual(entry("f", "d", { name: "n", nameKey: "n", mime: null, color: "blue", lastModified: 5, created: 4 }))
	})

	test("search matches a substring of the name key and honours the limit; an empty key matches nothing", () => {
		const db = openDb()

		putTree(db, "d")
		db.upsertEntries([entry("a", "d", { nameKey: "ärger.txt" }), entry("b", "d", { nameKey: "report.pdf" })])

		expect(db.search("rger", 10, null).map(row => row.uuid)).toEqual(["a"])
		expect(db.search("t", 1, null).length).toBe(1)
		expect(db.search("", 10, null)).toEqual([])
	})

	test("a scoped search applies the tree and path before the limit, never matching the place itself", () => {
		const db = openDb()

		putTree(db, "big")
		putTree(db, "small")
		db.upsertEntries(Array.from({ length: 300 }, (_, i) => entry(`big-${String(i)}`, "big", { nameKey: `match-${String(i)}` })))
		db.upsertEntries([
			entry("sub", "small", { kind: "directory", path: "match", nameKey: "match" }),
			...Array.from({ length: 5 }, (_, i) =>
				entry(`small-${String(i)}`, "small", { parent: "sub", path: `match/match-${String(i)}`, nameKey: `match-${String(i)}` })
			),
			// A sibling whose path only starts like the directory's.
			entry("other", "small", { path: "matcher", nameKey: "matcher" })
		])

		expect(db.search("match", 200, null)).toHaveLength(200)
		expect(
			db
				.search("match", 200, { root: "small", path: "match" })
				.map(row => row.uuid)
				.sort()
		).toEqual(["small-0", "small-1", "small-2", "small-3", "small-4"])
		expect(db.search("match", 200, { root: "small", path: "" }).map(row => row.uuid)).toHaveLength(7)
		expect(db.search("match", 3, { root: "small", path: "match" })).toHaveLength(3)
	})

	test("refreshItemTotals counts files, stored files and stored bytes", () => {
		const db = openDb()

		putTree(db, "d")
		db.upsertEntries([
			entry("f1", "d", { size: 10, present: true }),
			entry("f2", "d", { size: 20, present: true }),
			entry("f3", "d", { size: 30, present: false })
		])
		db.refreshItemTotals("d")

		expect(db.item("d")).toMatchObject({ files: 3, storedFiles: 2, size: 30 })

		db.setPresent("f3", true)
		db.deleteEntries(["f1"])
		db.refreshItemTotals("d")
		expect(db.item("d")).toMatchObject({ files: 2, storedFiles: 2, size: 50 })
	})

	test("presentFilesPage pages stored files by uuid", () => {
		const db = openDb()

		putTree(db, "d")
		db.upsertEntries([
			entry("f1", "d", { size: 1, present: true }),
			entry("f2", "d", { size: 2, present: true }),
			entry("f3", "d", { size: 3, present: true }),
			entry("f4", "d", { size: 4, present: false })
		])

		const first = db.presentFilesPage("", 2)

		expect(first).toEqual([
			{ uuid: "f1", size: 1 },
			{ uuid: "f2", size: 2 }
		])
		expect(db.presentFilesPage("f2", 2)).toEqual([{ uuid: "f3", size: 3 }])
	})

	test("snapshot lists stored files, directories and roots; totals counts items, errors and bytes", () => {
		const db = openDb()

		putTree(db, "d")
		db.upsertEntries([
			entry("sub", "d", { kind: "directory" }),
			entry("f1", "d", { size: 10, present: true }),
			entry("f2", "d", { size: 5, present: false })
		])
		db.refreshItemTotals("d")
		db.putItem(item("s", { kind: "file", state: "error", error: { code: "storageFull" } }))
		db.upsertEntries([entry("s", "s", { path: "", parent: "remote-parent", size: 7, present: true })])
		db.refreshItemTotals("s")

		const snapshot = db.snapshot()

		expect(snapshot.files.sort()).toEqual(["f1", "s"])
		expect(snapshot.directories.sort()).toEqual(["d", "sub"])
		expect(snapshot.roots.sort()).toEqual(["d", "s"])
		expect(db.totals()).toEqual({ items: 2, errors: 1, totalBytes: 17 })
	})

	test("meta values round-trip and delete", () => {
		const db = openDb()

		expect(db.getMeta("driveMessageId")).toBeUndefined()
		db.setMeta("driveMessageId", "12345678901234567890")
		db.setMeta("driveMessageId", "12345678901234567891")
		expect(db.getMeta("driveMessageId")).toBe("12345678901234567891")
		db.deleteMeta("driveMessageId")
		expect(db.getMeta("driveMessageId")).toBeUndefined()
	})

	test("a full database surfaces SQLITE_FULL from a transaction, not a failed rollback", () => {
		openDb().close()
		open = []

		// A cap on this connection's database size, set through the test-only migration seam.
		const cap = (db: DatabaseSync) => db.exec("PRAGMA max_page_count = 20")
		const opened = openOfflineDb(file, log, { migrations: [...OFFLINE_MIGRATIONS, cap], version: 2 })

		if (!opened.ok) {
			throw new Error(opened.reason)
		}

		open.push(opened.db)
		putTree(opened.db, "d")

		const rows = Array.from({ length: 2000 }, (_, index) => entry(`f${index}`, "d", { name: "x".repeat(200) }))
		const failure: unknown = (() => {
			try {
				opened.db.upsertEntries(rows)
			} catch (error) {
				return error
			}

			return undefined
		})()

		expect(failure).toMatchObject({ errcode: 13 })
		expect(opened.db.entry("f0")).toBeUndefined()
		expect(opened.db.transaction(() => 7)).toBe(7)
	})

	test("a full database during a migration surfaces SQLITE_FULL and keeps the old version", () => {
		openDb().close()
		open = []

		const fill = (db: DatabaseSync) => {
			db.exec("PRAGMA max_page_count = 20; CREATE TABLE filler (value TEXT)")

			const insert = db.prepare("INSERT INTO filler VALUES (?)")

			for (let index = 0; index < 2000; index++) {
				insert.run("x".repeat(200))
			}
		}
		const failure: unknown = (() => {
			try {
				openOfflineDb(file, log, { migrations: [...OFFLINE_MIGRATIONS, fill], version: 2 })
			} catch (error) {
				return error
			}

			return undefined
		})()

		expect(failure).toMatchObject({ errcode: 13 })
		expect(probe("PRAGMA user_version")).toBe(OFFLINE_SCHEMA_VERSION)
		expect(probe("SELECT COUNT(*) FROM sqlite_master WHERE name = 'filler'")).toBe(0)
	})

	test("a throwing transaction rolls back", () => {
		const db = openDb()

		expect(() =>
			db.transaction(() => {
				putTree(db, "d")
				db.setMeta("lastOwnCheckAt", "1")
				throw new Error("boom")
			})
		).toThrow("boom")
		expect(db.item("d")).toBeUndefined()
		expect(db.getMeta("lastOwnCheckAt")).toBeUndefined()
		expect(db.transaction(() => 7)).toBe(7)
	})

	test("clear empties every table", () => {
		const db = openDb()

		putTree(db, "d")
		db.upsertEntries([entry("f", "d")])
		db.setMeta("lastSharedCheckAt", "2")
		db.clear()

		expect(db.items()).toEqual([])
		expect(db.entryUuids().size).toBe(0)
		expect(db.getMeta("lastSharedCheckAt")).toBeUndefined()
	})
})
