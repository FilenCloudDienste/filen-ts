import { open, type DB, type SQLiteError } from "@op-engineering/op-sqlite"
import { Semaphore, run, runOrThrow } from "@filen/shared"
import { serialize, deserialize } from "@/lib/serializer"
import { normalizeFilePathForSdk } from "@/lib/paths"
import { SQLITE_DB_FILE_NAME, SQLITE_DB_FILE_DIRECTORY } from "@/lib/storageRoots"
import { prefixUpperBound } from "@/lib/kvScan"
import logger from "@/lib/logger"
import * as FileSystem from "expo-file-system"
import { ensureDirectory } from "@/lib/fsUtils"

const OPEN_DB_MAX_ATTEMPTS = 10
const OPEN_DB_BASE_BACKOFF_MS = 100
const OPEN_DB_MAX_BACKOFF_MS = 5000

const uriToPath = (uri: string): string => {
	if (!uri.startsWith("file://")) {
		throw new Error(`expected file:// URI, got ${uri}`)
	}

	return decodeURIComponent(uri.slice("file://".length))
}

export const initQueries = (tmpDir: string): string[] => [
	// No statement here may write to a file that holds rows, or the app cannot start on a full disk. That rules out
	// auto_vacuum, which commits even when the mode is unchanged: compactEmptyKv sets it.
	"PRAGMA page_size = 8192",
	"PRAGMA journal_mode = WAL",
	// "PRAGMA locking_mode = EXCLUSIVE",
	"PRAGMA synchronous = NORMAL",
	"PRAGMA busy_timeout = 15000",

	// ---- heap ceilings (process-wide, not per-connection) ----
	// Advisory cap: once SQLite's total heap crosses this it releases unpinned cache /
	// lookaside instead of growing. Queries still complete correctly.
	"PRAGMA soft_heap_limit = 8388608",
	// Optional hard ceiling: allocations beyond it fail with SQLITE_NOMEM — a catchable
	// error — instead of the OS killing the process. The pragma form can only ever
	// lower it afterwards, never raise it, so pick the number deliberately.
	// "PRAGMA hard_heap_limit = 67108864",

	// Per-connection page cache. kv point-lookups don't need more, and the boot scan is
	// one-pass (served by mmap / OS page cache); a bigger cache just pins heap.
	"PRAGMA cache_size = -2000",

	// Memory-mapped reads cover the boot restore's full-table range scans (file-backed
	// clean pages — evictable, not dirty RSS). INVARIANT: safe only while THIS app is
	// the sole process opening sqlite.db — an mmap'd file truncated by ANOTHER process
	// (our post-wipe vacuum truncates the main file) can SIGBUS its
	// readers; same-process/same-connection truncation is handled by SQLite itself. The
	// FP extension consumes auth.json + its own rusqlite DB, never this file. Revisit
	// before ever pointing a second process at the kv.
	// 64 MiB (was 128): clean mappings don't count toward iOS phys_footprint/jetsam,
	// but they DO inflate RSS/PSS as measured by Android tooling and some OEM killers.
	// This is footprint hygiene, not the OOM fix — restore 128 MiB if scan perf drops.
	// The mapping is per-connection: multiply by N if a pool is ever added.
	"PRAGMA mmap_size = 67108864",

	// FILE, not MEMORY. temp_store=MEMORY puts transient indices (ORDER BY / GROUP BY /
	// DISTINCT without a covering index), materialized subqueries, AND the transient
	// database built by a full VACUUM entirely on the heap — a full VACUUM briefly
	// holds a second copy of the whole database in RAM. (compactEmptyKv only ever vacuums
	// an empty kv, a few pages.)
	// Requires a writable temp dir: the iOS sandbox exports TMPDIR; Android does not,
	// and bare bundled builds fall through to /tmp (doesn't exist) → SQLITE_CANTOPEN on
	// first spill. Hence the directory pragma below (deprecated but functional and
	// process-global; if your build rejects it, set sqlite3_temp_directory via the
	// wrapper's config before opening instead).
	`PRAGMA temp_store_directory = '${uriToPath(tmpDir.replace(/'/g, "''"))}'`,
	"PRAGMA temp_store = FILE",

	"PRAGMA wal_autocheckpoint = 500",
	"PRAGMA journal_size_limit = 16777216",
	"PRAGMA trusted_schema = OFF",
	// FAST zeroes freed pages whenever it costs no extra I/O — near-free insurance that
	// ordinary deletes of decrypted metadata don't linger in free pages. It skips the pages
	// a whole-table delete frees, so the logout wipe rewrites the file (compactEmptyKv).
	"PRAGMA secure_delete = FAST",
	"PRAGMA cell_size_check = OFF",
	"PRAGMA max_page_count = 2147483646",
	"PRAGMA encoding = 'UTF-8'",
	"CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) WITHOUT ROWID"
]

// SQLITE_CORRUPT and SQLITE_NOTADB: the file itself is damaged, so every later open fails the same way.
const DAMAGED_FILE_CODES: readonly (number | undefined)[] = [11, 26]

// Rows of the re-fetchable query cache, of every persister version (see queries/client.ts).
const QUERY_CACHE_KEY_PREFIX = "reactQuery_v"

// Rows per salvage read.
const SALVAGE_PAGE_SIZE = 32

/** Keys per batched IN read — well under the 999-variable floor SQLite guarantees. */
const KV_GET_MANY_CHUNK_SIZE = 256

class Sqlite {
	public db: DB | null = null
	private initDone: boolean = false

	private initMutex: Semaphore = new Semaphore(1)

	// Bumped by every kv wipe (clearAsync). kv writes capture the generation
	// when they start and silently no-op if a wipe landed before their INSERT executed —
	// defense-in-depth so an aborted sync's late
	// `INSERT OR REPLACE` cannot re-INSERT decrypted metadata AFTER the logout Phase 6 wipe.
	private clearGeneration = 0

	// NOTE deliberately NO background-maintenance AppState hook here: running checkpoint/vacuum
	// work right as the app backgrounds is the worst possible timing on iOS — suspension can
	// land mid-write and a held SQLite lock at suspension is a kill (0xdead10cc; observed in
	// production crash logs as pwrite→walWriteOneFrame at kill time). wal_autocheckpoint (set in
	// INIT_QUERIES) keeps the WAL bounded during normal writes, `PRAGMA optimize` runs at open,
	// and the logout wipe performs a full vacuum + WAL truncate (compactEmptyKv).
	// Accepted trade: with no periodic incremental_vacuum, freed pages are recycled internally
	// but only returned to the OS at logout — the DB file parks at its high-water mark.

	public async openDb(): Promise<DB> {
		let attempt = 0

		// Bounded retry with backoff. A persistent init() failure (filesystem
		// permission error, out-of-disk during PRAGMA) must not busy-loop
		// re-entering init() — it surfaces as a rejection after exhausting attempts.
		while (!this.initDone) {
			const result = await run(() => this.init())

			if (!result.success) {
				attempt++

				logger.warn("sqlite", "DB init attempt failed, retrying", { attempt, error: result.error })

				if (attempt >= OPEN_DB_MAX_ATTEMPTS) {
					throw result.error
				}

				await new Promise<void>(resolve => {
					setTimeout(resolve, Math.min(OPEN_DB_BASE_BACKOFF_MS * 2 ** (attempt - 1), OPEN_DB_MAX_BACKOFF_MS))
				})
			}
		}

		if (!this.db) {
			throw new Error("SQLite database not initialized")
		}

		return this.db
	}

	public async init(): Promise<void> {
		await runOrThrow(() =>
			this.initMutex.withPermit(async () => {
				if (this.initDone) {
					return
				}

				let db: DB
				const opened = await run<DB, SQLiteError>(() => this.openAndPrepare())

				if (opened.success) {
					db = opened.data
				} else if (this.db && DAMAGED_FILE_CODES.includes(opened.error.code)) {
					db = await this.replaceDamagedFile(this.db, opened.error, await this.salvageRows(this.db))
				} else {
					throw opened.error
				}

				// Reads data pages the statements above never touch. A damaged one costs the statistics, not the file.
				try {
					await db.execute("PRAGMA optimize = 0x10002")
				} catch (err) {
					logger.warn("sqlite", "PRAGMA optimize failed", { error: err })
				}

				this.initDone = true
			})
		)
	}

	private async openAndPrepare(): Promise<DB> {
		if (!this.db) {
			ensureDirectory(SQLITE_DB_FILE_DIRECTORY)

			// Changing the on-disk database file format requires bumping SQLITE_VERSION in storageRoots.ts.
			this.db = open({
				name: SQLITE_DB_FILE_NAME,
				location: normalizeFilePathForSdk(SQLITE_DB_FILE_DIRECTORY.uri)
			})
		}

		const db = this.db

		await db.execute(initQueries(FileSystem.Paths.cache.uri).join("; "))

		// Also proves the table readable, which CREATE TABLE IF NOT EXISTS does not.
		const isEmpty = (await db.executeRaw("SELECT 1 FROM kv LIMIT 1", [])).rawRows.length === 0

		// Gives a new file its auto_vacuum mode. The wipe that emptied an older one may have been cut off before its vacuum
		// or checkpoint, or come from a version that reclaimed nothing: the previous session's rows are then still in the
		// file. Costs a few pages.
		if (isEmpty) {
			await this.compactEmptyKv(db)
		}

		return db
	}

	// Every later open would fail on the same file. Replaces it once; a failure of the new file rejects.
	// Reports to console.error, which reaches the logger as well: logout purges the logger before its wipe gets here.
	private async replaceDamagedFile(damaged: DB, cause: SQLiteError, salvaged: Map<string, string>): Promise<DB> {
		console.error("sqlite database file is damaged, replacing it", {
			code: cause.code,
			err: String(cause),
			salvagedRows: salvaged.size
		})

		this.db = null

		try {
			damaged.delete()
		} catch (err) {
			// The handle is closed either way. The file is already gone, or opening it again fails as before.
			console.error("sqlite deleting the damaged database file failed", { err: String(err) })
		}

		const db = await this.openAndPrepare()

		if (salvaged.size > 0) {
			try {
				await db.executeBatch(Array.from(salvaged, row => ["INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)", row]))
			} catch (err) {
				console.error("sqlite restoring rows of the damaged database failed", { err: String(err) })
			}
		}

		return db
	}

	// What a damaged file still yields outside the query cache: unsent notes and messages, offline marks, the
	// camera-upload ledger. A walk ends at the first unreadable page, so each key range is then walked from its other end.
	private async salvageRows(db: DB): Promise<Map<string, string>> {
		const rows = new Map<string, string>()
		const ranges: [string, string][] = [
			["", QUERY_CACHE_KEY_PREFIX],
			[prefixUpperBound(QUERY_CACHE_KEY_PREFIX), "\uffff"]
		]

		for (const [lower, upper] of ranges) {
			for (const order of ["ASC", "DESC"] as const) {
				if (await this.salvageRange(db, rows, lower, upper, order)) {
					break
				}
			}
		}

		return rows
	}

	// Whether the walk reached the end of the range or a row that is already salvaged.
	private async salvageRange(db: DB, rows: Map<string, string>, lower: string, upper: string, order: "ASC" | "DESC"): Promise<boolean> {
		let after = lower
		let before = upper
		let limit = SALVAGE_PAGE_SIZE

		for (;;) {
			const read = await run(() =>
				db.executeRaw(`SELECT key, value FROM kv WHERE key > ? AND key < ? ORDER BY key ${order} LIMIT ?`, [after, before, limit])
			)

			if (!read.success) {
				if (limit === 1) {
					return false
				}

				// A read that touches the damaged page yields none of its rows: take those before it one at a time.
				limit = 1

				continue
			}

			const page = read.data.rawRows
			const lastKey = page[page.length - 1]?.[0]

			// A key seen before means the damaged tree loops.
			if (typeof lastKey !== "string" || rows.has(lastKey)) {
				return true
			}

			for (const [key, value] of page) {
				if (typeof key === "string" && typeof value === "string") {
					rows.set(key, value)
				}
			}

			if (order === "ASC") {
				after = lastKey
			} else {
				before = lastKey
			}
		}
	}

	/**
	 * Size profile of the kv store: row count, total octets (keys + values), and the largest
	 * value rows. Diagnostics only — storage-driven OOMs (giant persisted listings) are
	 * invisible in a native crash trace, so boot logs this to make the magnitude readable
	 * from a user's log export. CAST AS BLOB so lengths are bytes, not UTF-8 characters.
	 */
	public async kvStats(): Promise<{ rows: number; totalBytes: number; largest: { key: string; bytes: number }[] }> {
		const db = await this.openDb()
		const totalsRow = (
			await db.executeRaw("SELECT COUNT(*), COALESCE(SUM(LENGTH(CAST(key AS BLOB)) + LENGTH(CAST(value AS BLOB))), 0) FROM kv", [])
		).rawRows[0]
		const largestRows = (
			await db.executeRaw("SELECT key, LENGTH(CAST(value AS BLOB)) FROM kv ORDER BY LENGTH(CAST(value AS BLOB)) DESC LIMIT 3", [])
		).rawRows

		return {
			rows: Number(totalsRow?.[0] ?? 0),
			totalBytes: Number(totalsRow?.[1] ?? 0),
			largest: largestRows.map(row => ({
				key: String(row[0]),
				bytes: Number(row[1] ?? 0)
			}))
		}
	}

	// Rewrites the file without its free pages. A whole-table delete leaves every page of decrypted metadata readable
	// on the freelist, and up to journal_size_limit of older frames in the WAL. VACUUM rather than incremental_vacuum,
	// which does nothing in a file created with auto_vacuum off; the VACUUM also applies the mode set before it.
	// Only for an empty kv: a VACUUM copies every remaining row. Failures never throw, and go to console.error because
	// logout purges the logger before its wipe.
	private async compactEmptyKv(db: DB): Promise<void> {
		for (const query of ["PRAGMA auto_vacuum = INCREMENTAL; VACUUM", "PRAGMA wal_checkpoint(TRUNCATE)"]) {
			try {
				await db.execute(query)
			} catch (err) {
				console.error("sqlite compaction failed", { query, err: String(err) })
			}
		}
	}

	public async clearAsync(): Promise<void> {
		// Bump BEFORE the wipe so any write that captured its generation earlier is already
		// superseded — even one landing while the DELETE is still executing.
		this.clearGeneration++

		const db = await this.openDb()

		const deleted = await run<unknown, SQLiteError>(() => db.execute("DELETE FROM kv"))

		if (deleted.success) {
			await this.compactEmptyKv(db)

			return
		}

		// The delete visits every page, so one that init never read fails it. The rows must go all the same.
		if (!DAMAGED_FILE_CODES.includes(deleted.error.code)) {
			throw deleted.error
		}

		await this.initMutex.withPermit(async () => {
			// Stays unset when the new file fails, so the next openDb starts over.
			this.initDone = false

			await this.replaceDamagedFile(db, deleted.error, new Map())

			this.initDone = true
		})
	}

	public kvAsync = {
		get: async <T>(key: string): Promise<T | null> => {
			const db = await this.openDb()
			// op-sqlite 17: executeRaw returns { rawRows, columnNames, ... } — the row arrays live on .rawRows.
			const result = (await db.executeRaw("SELECT value FROM kv WHERE key = ?", [key])).rawRows
			const row = result[0]

			if (!row) {
				return null
			}

			return deserialize(row[0] as string) as T
		},
		/**
		 * Point-read many keys in one round trip per chunk.
		 *
		 * A caller resolving N keys with `get` pays N native round trips SERIALLY, which is what made
		 * camera upload's background delta gate scale with how much of the library the user had
		 * browsed. Absent keys are simply missing from the result rather than mapped to null, so the
		 * caller distinguishes "no row" without a sentinel.
		 */
		getMany: async <T>(keys: string[]): Promise<Map<string, T>> => {
			const found = new Map<string, T>()

			if (keys.length === 0) {
				return found
			}

			const db = await this.openDb()

			let corrupt = 0

			// Chunked well under SQLITE_MAX_VARIABLE_NUMBER, whose floor across the versions op-sqlite
			// ships is 999 — one oversized IN list would fail the whole read.
			for (let offset = 0; offset < keys.length; offset += KV_GET_MANY_CHUNK_SIZE) {
				const chunk = keys.slice(offset, offset + KV_GET_MANY_CHUNK_SIZE)

				const rows = (await db.executeRaw(`SELECT key, value FROM kv WHERE key IN (${chunk.map(() => "?").join(",")})`, chunk))
					.rawRows

				for (const row of rows) {
					// One corrupt row must not discard the whole batch — the same per-row policy the
					// camera-upload ledger scan applies. A skipped key reads as "not found", which every
					// caller already treats as the safe direction; the scan's own pruning removes it.
					try {
						found.set(row[0] as string, deserialize(row[1] as string) as T)
					} catch {
						corrupt++
					}
				}
			}

			if (corrupt > 0) {
				logger.warn("sqlite", "Skipped corrupt rows in a batched kv read", {
					corrupt,
					requested: keys.length
				})
			}

			return found
		},
		set: async <T>(key: string, value: T): Promise<number | null> => {
			if (value == null) {
				return null
			}

			const generation = this.clearGeneration
			const serialized = serialize(value)
			const db = await this.openDb()

			// A kv wipe (logout) landed after this write started — discard it silently
			// rather than re-INSERTing the row into the just-emptied store.
			if (generation !== this.clearGeneration) {
				return null
			}

			const result = await db.execute("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)", [key, serialized])

			return result.insertId ?? null
		},
		remove: async (key: string): Promise<void> => {
			const db = await this.openDb()

			await db.execute("DELETE FROM kv WHERE key = ?", [key])
		},
		removeByPrefixRange: async (prefix: string): Promise<void> => {
			const db = await this.openDb()

			// RANGE predicate, not LIKE: `key >= prefix AND key < prefixUpperBound(prefix)` is an index
			// SEARCH over the primary key; `key LIKE 'prefix%'` degrades to a full-table scan.
			await db.execute("DELETE FROM kv WHERE key >= ? AND key < ?", [prefix, prefixUpperBound(prefix)])
		}
	}
}

const sqlite = new Sqlite()

export default sqlite
