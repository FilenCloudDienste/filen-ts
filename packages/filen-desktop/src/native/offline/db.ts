import fs from "node:fs"
import path from "node:path"
import { DatabaseSync, type StatementSync } from "node:sqlite"
import { type } from "arktype"
import type { DesktopOfflineSearchWithin, DesktopTransferError } from "@filen/shared/desktop"
import { transferErrorSchema } from "../../shared/nativeProtocol.ts"
import { offlineFilesDir, offlineStagingDir } from "../../shared/offlineLayout.ts"

export const OFFLINE_SCHEMA_VERSION = 1

export type OfflineKind = "file" | "directory"
export type OfflineScope = "own" | "shared"
export type OfflineItemState = "downloading" | "ready" | "error"
export type OfflineMetaKey = "driveMessageId" | "lastOwnCheckAt" | "lastSharedCheckAt"

// A marked item. `size`, `files` and `storedFiles` are kept by refreshItemTotals (`size`: the stored bytes).
// `stableUuid` is read-only: item() and items() join it from the root entry; putItem ignores it.
export interface OfflineItemRow {
	uuid: string
	kind: OfflineKind
	scope: OfflineScope
	parentUuid: string | null
	context: string | null
	name: string
	markedAt: number
	state: OfflineItemState
	error: DesktopTransferError | null
	size: number
	files: number
	storedFiles: number
	stableUuid: string | null
}

// One file or directory of a marked tree (a standalone file is the root entry of its own item). `nameKey` is the
// caller's nameCollisionKey of `name`.
export interface OfflineEntryRow {
	uuid: string
	root: string
	parent: string | null
	kind: OfflineKind
	name: string
	nameKey: string
	path: string
	size: number
	mime: string | null
	lastModified: number | null
	created: number | null
	timestamp: number
	color: string | null
	stableUuid: string | null
	present: boolean
}

export type OfflineEntryPatch = Partial<Pick<OfflineEntryRow, "name" | "nameKey" | "mime" | "lastModified" | "created" | "color">>

export type OfflineDbOpen = { ok: true; db: OfflineDb } | { ok: false; reason: "newerSchema" }

export interface OfflineDb {
	item(uuid: string): OfflineItemRow | undefined
	items(): OfflineItemRow[]
	itemsWithParent(parentUuid: string): OfflineItemRow[]
	putItem(row: OfflineItemRow): void
	setItemState(uuid: string, state: OfflineItemState, error: DesktopTransferError | null): void
	refreshItemTotals(uuid: string): void
	deleteItem(uuid: string): void
	dropItemRow(uuid: string): void
	entry(uuid: string): OfflineEntryRow | undefined
	rootOf(uuid: string): string | undefined
	standaloneByNameKey(parent: string, nameKey: string): OfflineItemRow | undefined
	treeEntries(root: string): Map<string, OfflineEntryRow>
	// The root's entries at the directory path `at` and below it ('' is the whole tree), in one statement.
	subtree(root: string, at: string): OfflineEntryRow[]
	children(parent: string): OfflineEntryRow[]
	// Name-key substring hits; `within`: only entries of that root below its directory path (never the path itself).
	search(key: string, limit: number, within: DesktopOfflineSearchWithin | null): OfflineEntryRow[]
	upsertEntries(rows: readonly OfflineEntryRow[]): void
	updateEntry(uuid: string, patch: OfflineEntryPatch): void
	deleteEntries(uuids: readonly string[]): void
	// Every entry of `fromRoot` below the directory at `fromPath` moves below `toPath` in `toRoot`, in one statement.
	movePaths(fromRoot: string, fromPath: string, toRoot: string, toPath: string): void
	setPresent(uuid: string, present: boolean): void
	presentFilesPage(after: string, limit: number): { uuid: string; size: number }[]
	entryUuids(): Set<string>
	snapshot(): { files: string[]; directories: string[]; roots: string[] }
	totals(): { items: number; errors: number; totalBytes: number }
	getMeta(key: OfflineMetaKey): string | undefined
	setMeta(key: OfflineMetaKey, value: string): void
	deleteMeta(key: OfflineMetaKey): void
	// `run` must be synchronous: a promise would commit before its work.
	transaction<T>(run: () => T): T
	clear(): void
	close(): void
}

export interface OfflineDbOptions {
	migrations: readonly ((db: DatabaseSync) => void)[]
	version: number
}

// OFFLINE_MIGRATIONS[n] migrates user_version n to n + 1; index 0 creates the schema.
export const OFFLINE_MIGRATIONS: readonly ((db: DatabaseSync) => void)[] = [
	db =>
		db.exec(`
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
-- kind 0 file, 1 directory; scope 0 own, 1 shared; state 0 downloading, 1 ready, 2 error.
-- parent_uuid: own items their remote parent directory; shared items the shared directory listing them, NULL at the
-- shared-with-me root. context: shared items only, stringifyEnvelope of the napi AnyDirWithContext a pass lists (a
-- tree its own, a file its parent's); a file at the shared root: its sharer (sharerContext), NULL while unknown.
-- error: JSON DesktopTransferError.
CREATE TABLE items (
	uuid TEXT PRIMARY KEY, kind INTEGER NOT NULL, scope INTEGER NOT NULL, parent_uuid TEXT, context TEXT,
	name TEXT NOT NULL, marked_at INTEGER NOT NULL, state INTEGER NOT NULL, error TEXT,
	size INTEGER NOT NULL DEFAULT 0, files INTEGER NOT NULL DEFAULT 0, stored_files INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX items_parent ON items(parent_uuid) WHERE parent_uuid IS NOT NULL;
-- parent: the directory holding the entry (a root's is its remote parent). path: relative to the root, '' for the root
-- and standalone files. name '' and name_key '' only for an entry never decrypted. color: the wasm DirColor string.
-- stable_uuid: a file's whole-life id (survives content edits), NULL for directories and shared-in files; what a
-- stored copy is found by across content edits.
CREATE TABLE entries (
	uuid TEXT PRIMARY KEY, root TEXT NOT NULL REFERENCES items(uuid) ON DELETE CASCADE, parent TEXT,
	kind INTEGER NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL,
	mime TEXT, last_modified INTEGER, created INTEGER, timestamp INTEGER NOT NULL, color TEXT,
	stable_uuid TEXT, present INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX entries_parent ON entries(parent, name_key);
CREATE INDEX entries_root ON entries(root, kind, present, size);
CREATE INDEX entries_name ON entries(name_key);
`)
]

// Per connection; the first statements after the version read, so a file that is not a database throws here.
const PRAGMAS = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -2048;
PRAGMA journal_size_limit = 4194304;
`

const SQLITE_CORRUPT = 11
const SQLITE_NOTADB = 26

const KINDS = ["file", "directory"] as const
const SCOPES = ["own", "shared"] as const
const STATES = ["downloading", "ready", "error"] as const

type RawItem = {
	uuid: string
	kind: number
	scope: number
	parent_uuid: string | null
	context: string | null
	name: string
	marked_at: number
	state: number
	error: string | null
	size: number
	files: number
	stored_files: number
	stable_uuid: string | null
}

type RawEntry = {
	uuid: string
	root: string
	parent: string | null
	kind: number
	name: string
	name_key: string
	path: string
	size: number
	mime: string | null
	last_modified: number | null
	created: number | null
	timestamp: number
	color: string | null
	stable_uuid: string | null
	present: number
}

const ITEM_COLUMNS = `i.uuid, i.kind, i.scope, i.parent_uuid, i.context, i.name, i.marked_at, i.state, i.error, i.size, i.files,
	i.stored_files, e.stable_uuid`

// An item with its root entry's stable uuid.
const ITEM_SELECT = `SELECT ${ITEM_COLUMNS} FROM items i LEFT JOIN entries e ON e.uuid = i.uuid`

const ENTRY_COLUMNS =
	"uuid, root, parent, kind, name, name_key, path, size, mime, last_modified, created, timestamp, color, stable_uuid, present"

// A SQLite error saying the database file is damaged or not a database.
export function isCorruptError(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("errcode" in error) || typeof error.errcode !== "number") {
		return false
	}

	const primary = error.errcode & 0xff

	return primary === SQLITE_CORRUPT || primary === SQLITE_NOTADB
}

function parseError(text: string | null): DesktopTransferError | null {
	if (text === null) {
		return null
	}

	let value: unknown

	try {
		value = JSON.parse(text)
	} catch {
		return { code: "unknown" }
	}

	const parsed = transferErrorSchema(value)

	return parsed instanceof type.errors ? { code: "unknown" } : parsed
}

function itemOf(raw: RawItem): OfflineItemRow {
	return {
		uuid: raw.uuid,
		kind: KINDS[raw.kind] ?? "file",
		scope: SCOPES[raw.scope] ?? "own",
		parentUuid: raw.parent_uuid,
		context: raw.context,
		name: raw.name,
		markedAt: raw.marked_at,
		state: STATES[raw.state] ?? "error",
		error: parseError(raw.error),
		size: raw.size,
		files: raw.files,
		storedFiles: raw.stored_files,
		stableUuid: raw.stable_uuid
	}
}

function entryOf(raw: RawEntry): OfflineEntryRow {
	return {
		uuid: raw.uuid,
		root: raw.root,
		parent: raw.parent,
		kind: KINDS[raw.kind] ?? "file",
		name: raw.name,
		nameKey: raw.name_key,
		path: raw.path,
		size: raw.size,
		mime: raw.mime,
		lastModified: raw.last_modified,
		created: raw.created,
		timestamp: raw.timestamp,
		color: raw.color,
		stableUuid: raw.stable_uuid,
		present: raw.present !== 0
	}
}

function itemRows(rows: readonly unknown[]): OfflineItemRow[] {
	return rows.map(row => itemOf(row as RawItem))
}

function entryRows(rows: readonly unknown[]): OfflineEntryRow[] {
	return rows.map(row => entryOf(row as RawEntry))
}

// Deletes the database (with its -wal and -shm), files/ and staging/ of the store at `file`.
export function wipeOfflineStore(file: string): void {
	const dir = path.dirname(file)

	for (const target of [file, file + "-wal", file + "-shm", offlineFilesDir(dir), offlineStagingDir(dir)]) {
		fs.rmSync(target, { recursive: true, force: true })
	}
}

function migrate(db: DatabaseSync, from: number, options: OfflineDbOptions): void {
	db.exec("BEGIN IMMEDIATE")

	try {
		for (let version = from; version < options.version; version++) {
			const step = options.migrations[version]

			if (step === undefined) {
				throw new Error(`offline: no migration from schema ${version}`)
			}

			step(db)
			db.exec(`PRAGMA user_version = ${version + 1}`)
		}

		db.exec("COMMIT")
	} catch (error) {
		// SQLite already rolled back on some errors (SQLITE_FULL, some IOERR and CORRUPT); a second ROLLBACK would throw
		// and hide the original error.
		if (db.isTransaction) {
			db.exec("ROLLBACK")
		}

		throw error
	}
}

function openOnce(file: string, options: OfflineDbOptions): OfflineDbOpen {
	const db = new DatabaseSync(file)

	try {
		// Read before anything writes: a newer schema is left byte for byte as it was.
		const row = db.prepare("PRAGMA user_version").get()
		const version = typeof row?.["user_version"] === "number" ? row["user_version"] : 0

		if (version > options.version) {
			db.close()

			return { ok: false, reason: "newerSchema" }
		}

		db.exec(PRAGMAS)

		if (version < options.version) {
			migrate(db, version, options)
		}

		return { ok: true, db: createOfflineDb(db) }
	} catch (error) {
		if (db.isOpen) {
			db.close()
		}

		throw error
	}
}

// Opens the store at `file`. A corrupt file wipes the store (database, files/, staging/) and starts empty; an older
// schema is migrated in one transaction; a newer one is left untouched. `options` is for tests only.
export function openOfflineDb(
	file: string,
	log: { warn(message: string): void },
	options: OfflineDbOptions = { migrations: OFFLINE_MIGRATIONS, version: OFFLINE_SCHEMA_VERSION }
): OfflineDbOpen {
	try {
		return openOnce(file, options)
	} catch (error) {
		if (!isCorruptError(error)) {
			throw error
		}
	}

	wipeOfflineStore(file)
	log.warn("offline: store reset (corrupt)")

	return openOnce(file, options)
}

function createOfflineDb(db: DatabaseSync): OfflineDb {
	const prepare = (sql: string): StatementSync => db.prepare(sql)

	const itemByUuid = prepare(`${ITEM_SELECT} WHERE i.uuid = ?`)
	const allItems = prepare(ITEM_SELECT)
	const itemsByParent = prepare(`${ITEM_SELECT} WHERE i.parent_uuid = ?`)
	const upsertItem = prepare(
		`INSERT INTO items (uuid, kind, scope, parent_uuid, context, name, marked_at, state, error, size, files, stored_files)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (uuid) DO UPDATE SET kind = excluded.kind, scope = excluded.scope, parent_uuid = excluded.parent_uuid,
		context = excluded.context, name = excluded.name, marked_at = excluded.marked_at, state = excluded.state,
		error = excluded.error, size = excluded.size, files = excluded.files, stored_files = excluded.stored_files`
	)
	const updateItemState = prepare("UPDATE items SET state = ?, error = ? WHERE uuid = ?")
	const countTree = prepare(
		`SELECT COUNT(*) AS files, COALESCE(SUM(present), 0) AS stored, COALESCE(SUM(CASE WHEN present THEN size END), 0) AS bytes
		FROM entries WHERE root = ? AND kind = 0`
	)
	const updateTotals = prepare("UPDATE items SET files = ?, stored_files = ?, size = ? WHERE uuid = ?")
	// deleteItem cascades to the entries. dropItemRow's callers re-root them first; one still rooted there refuses it.
	const deleteItemRow = prepare("DELETE FROM items WHERE uuid = ?")
	const dropEmptyItemRow = prepare("DELETE FROM items WHERE uuid = ?1 AND NOT EXISTS (SELECT 1 FROM entries WHERE root = ?1)")
	const entryByUuid = prepare(`SELECT ${ENTRY_COLUMNS} FROM entries WHERE uuid = ?`)
	const rootByUuid = prepare("SELECT root FROM entries WHERE uuid = ?")
	const standaloneByKey = prepare(
		`SELECT ${ITEM_COLUMNS} FROM items i INDEXED BY items_parent JOIN entries e ON e.uuid = i.uuid WHERE i.parent_uuid = ? AND i.kind = 0 AND e.name_key = ? LIMIT 1`
	)
	const entriesByRoot = prepare(`SELECT ${ENTRY_COLUMNS} FROM entries WHERE root = ?`)
	// Binary prefix compare on path, as moveBelow.
	const entriesBelow = prepare(
		`SELECT ${ENTRY_COLUMNS} FROM entries WHERE root = $root
		AND ($at = '' OR path = $at OR substr(path, 1, length($at) + 1) = $at || '/')`
	)
	const entriesByParent = prepare(`SELECT ${ENTRY_COLUMNS} FROM entries WHERE parent = ?`)
	const searchByKey = prepare(`SELECT ${ENTRY_COLUMNS} FROM entries INDEXED BY entries_name WHERE instr(name_key, ?) > 0 LIMIT ?`)
	// One tree's hits below a directory path, the scope applied before the limit (binary prefix compare, as entriesBelow).
	const searchBelow = prepare(
		`SELECT ${ENTRY_COLUMNS} FROM entries INDEXED BY entries_root WHERE root = $root AND path <> ''
		AND ($at = '' OR substr(path, 1, length($at) + 1) = $at || '/') AND instr(name_key, $key) > 0 LIMIT $limit`
	)
	const upsertEntry = prepare(
		`INSERT INTO entries (${ENTRY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (uuid) DO UPDATE SET root = excluded.root, parent = excluded.parent, kind = excluded.kind,
		name = excluded.name, name_key = excluded.name_key, path = excluded.path, size = excluded.size, mime = excluded.mime,
		last_modified = excluded.last_modified, created = excluded.created, timestamp = excluded.timestamp,
		color = excluded.color, stable_uuid = excluded.stable_uuid, present = excluded.present`
	)
	// One statement for every patch: each column changes only when its flag is set, so null can be written too.
	const patchEntry = prepare(
		`UPDATE entries SET
		name = CASE WHEN $setName THEN $name ELSE name END,
		name_key = CASE WHEN $setNameKey THEN $nameKey ELSE name_key END,
		mime = CASE WHEN $setMime THEN $mime ELSE mime END,
		last_modified = CASE WHEN $setLastModified THEN $lastModified ELSE last_modified END,
		created = CASE WHEN $setCreated THEN $created ELSE created END,
		color = CASE WHEN $setColor THEN $color ELSE color END
		WHERE uuid = $uuid`
	)
	const deleteEntry = prepare("DELETE FROM entries WHERE uuid = ?")
	// Binary prefix compare on path (names may hold LIKE wildcards; case variants are other directories).
	const moveBelow = prepare(
		`UPDATE entries SET root = $toRoot, path = $toPath || substr(path, length($fromPath) + 1)
		WHERE root = $fromRoot AND substr(path, 1, length($fromPath) + 1) = $fromPath || '/'`
	)
	const updatePresent = prepare("UPDATE entries SET present = ? WHERE uuid = ?")
	// A keyset page, fully read per call: no cursor stays open across an await, no read transaction pins the WAL.
	const presentPage = prepare("SELECT uuid, size FROM entries WHERE kind = 0 AND present = 1 AND uuid > ? ORDER BY uuid LIMIT ?")
	const allEntryUuids = prepare("SELECT uuid FROM entries")
	const allEntryStates = prepare("SELECT uuid, kind, present FROM entries")
	const allItemUuids = prepare("SELECT uuid FROM items")
	const itemTotals = prepare(
		"SELECT COUNT(*) AS items, COALESCE(SUM(state = 2), 0) AS errors, COALESCE(SUM(size), 0) AS bytes FROM items"
	)
	const metaByKey = prepare("SELECT value FROM meta WHERE key = ?")
	const upsertMeta = prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
	const deleteMetaRow = prepare("DELETE FROM meta WHERE key = ?")

	// Synchronous `run` only: a promise would commit before its work. Joins a running transaction instead of nesting one.
	const transaction = <T>(run: () => T): T => {
		if (db.isTransaction) {
			return run()
		}

		db.exec("BEGIN IMMEDIATE")

		try {
			const result = run()

			db.exec("COMMIT")

			return result
		} catch (error) {
			if (db.isTransaction) {
				db.exec("ROLLBACK")
			}

			throw error
		}
	}

	const item = (uuid: string): OfflineItemRow | undefined => {
		const row = itemByUuid.get(uuid)

		return row === undefined ? undefined : itemOf(row as RawItem)
	}

	return {
		item,
		items: () => itemRows(allItems.all()),
		itemsWithParent: parentUuid => itemRows(itemsByParent.all(parentUuid)),
		putItem: row => {
			upsertItem.run(
				row.uuid,
				KINDS.indexOf(row.kind),
				SCOPES.indexOf(row.scope),
				row.parentUuid,
				row.context,
				row.name,
				row.markedAt,
				STATES.indexOf(row.state),
				row.error === null ? null : JSON.stringify(row.error),
				row.size,
				row.files,
				row.storedFiles
			)
		},
		setItemState: (uuid, state, error) => {
			updateItemState.run(STATES.indexOf(state), error === null ? null : JSON.stringify(error), uuid)
		},
		refreshItemTotals: uuid => {
			const row = countTree.get(uuid) as { files: number; stored: number; bytes: number } | undefined

			updateTotals.run(row?.files ?? 0, row?.stored ?? 0, row?.bytes ?? 0, uuid)
		},
		deleteItem: uuid => {
			deleteItemRow.run(uuid)
		},
		dropItemRow: uuid => {
			if (dropEmptyItemRow.run(uuid).changes === 0 && itemByUuid.get(uuid) !== undefined) {
				throw new Error("offline: dropItemRow on an item that still roots entries")
			}
		},
		entry: uuid => {
			const row = entryByUuid.get(uuid)

			return row === undefined ? undefined : entryOf(row as RawEntry)
		},
		rootOf: uuid => {
			const row = rootByUuid.get(uuid)

			return typeof row?.["root"] === "string" ? row["root"] : undefined
		},
		standaloneByNameKey: (parent, nameKey) => {
			const row = standaloneByKey.get(parent, nameKey)

			return row === undefined ? undefined : itemOf(row as RawItem)
		},
		treeEntries: root => {
			const tree = new Map<string, OfflineEntryRow>()

			for (const row of entriesByRoot.iterate(root)) {
				const entry = entryOf(row as RawEntry)

				tree.set(entry.uuid, entry)
			}

			return tree
		},
		subtree: (root, at) => entryRows(entriesBelow.all({ root, at })),
		children: parent => entryRows(entriesByParent.all(parent)),
		search: (key, limit, within) =>
			key === ""
				? []
				: entryRows(
						within === null ? searchByKey.all(key, limit) : searchBelow.all({ root: within.root, at: within.path, key, limit })
					),
		upsertEntries: rows => {
			transaction(() => {
				for (const row of rows) {
					upsertEntry.run(
						row.uuid,
						row.root,
						row.parent,
						KINDS.indexOf(row.kind),
						row.name,
						row.nameKey,
						row.path,
						row.size,
						row.mime,
						row.lastModified,
						row.created,
						row.timestamp,
						row.color,
						row.stableUuid,
						row.present ? 1 : 0
					)
				}
			})
		},
		updateEntry: (uuid, patch) => {
			patchEntry.run({
				uuid,
				setName: patch.name === undefined ? 0 : 1,
				name: patch.name ?? null,
				setNameKey: patch.nameKey === undefined ? 0 : 1,
				nameKey: patch.nameKey ?? null,
				setMime: patch.mime === undefined ? 0 : 1,
				mime: patch.mime ?? null,
				setLastModified: patch.lastModified === undefined ? 0 : 1,
				lastModified: patch.lastModified ?? null,
				setCreated: patch.created === undefined ? 0 : 1,
				created: patch.created ?? null,
				setColor: patch.color === undefined ? 0 : 1,
				color: patch.color ?? null
			})
		},
		deleteEntries: uuids => {
			transaction(() => {
				for (const uuid of uuids) {
					deleteEntry.run(uuid)
				}
			})
		},
		movePaths: (fromRoot, fromPath, toRoot, toPath) => {
			moveBelow.run({ fromRoot, fromPath, toRoot, toPath })
		},
		setPresent: (uuid, present) => {
			updatePresent.run(present ? 1 : 0, uuid)
		},
		presentFilesPage: (after, limit) => presentPage.all(after, limit) as { uuid: string; size: number }[],
		entryUuids: () => {
			const uuids = new Set<string>()

			for (const row of allEntryUuids.iterate()) {
				uuids.add(row["uuid"] as string)
			}

			return uuids
		},
		snapshot: () => {
			const files: string[] = []
			const directories: string[] = []
			const roots: string[] = []

			for (const row of allEntryStates.iterate()) {
				const uuid = row["uuid"] as string

				if (row["kind"] === 1) {
					directories.push(uuid)
				} else if (row["present"] === 1) {
					files.push(uuid)
				}
			}

			for (const row of allItemUuids.iterate()) {
				roots.push(row["uuid"] as string)
			}

			return { files, directories, roots }
		},
		totals: () => {
			const row = itemTotals.get() as { items: number; errors: number; bytes: number } | undefined

			return { items: row?.items ?? 0, errors: row?.errors ?? 0, totalBytes: row?.bytes ?? 0 }
		},
		getMeta: key => {
			const row = metaByKey.get(key)

			return typeof row?.["value"] === "string" ? row["value"] : undefined
		},
		setMeta: (key, value) => {
			upsertMeta.run(key, value)
		},
		deleteMeta: key => {
			deleteMetaRow.run(key)
		},
		transaction,
		clear: () => {
			transaction(() => {
				db.exec("DELETE FROM entries; DELETE FROM items; DELETE FROM meta")
			})
		},
		close: () => {
			if (db.isOpen) {
				db.close()
			}
		}
	}
}
