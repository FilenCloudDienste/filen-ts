import { rm } from "node:fs/promises"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { CacheStatusListener, JsClient, SyncEngineListener } from "@filen/sdk-rs"
import type { NativeSdk, SyncEngine } from "./addon.ts"
import { isCorruptError } from "./offline/db.ts"

export type OpenedEngine = { engine: SyncEngine; reset: boolean } | { fatal: "baselineInUse" | "open"; error: unknown }

function refusalOf(sdk: NativeSdk, error: unknown): string | null {
	return sdk.FilenSdkError.hasInner(error) ? (sdk.FilenSdkError.getInner(error).syncRefusal()?.tag ?? null) : null
}

// Whether SQLite itself finds the file damaged. The header's pragmas read only the first page, so the whole file is
// checked; damage comes back as an error or as a row other than "ok". A file that cannot be read now (busy, missing,
// no permission) is not damaged.
function isDamaged(file: string): boolean {
	let db: DatabaseSync | null = null

	try {
		db = new DatabaseSync(file, { readOnly: true })

		return db.prepare("PRAGMA quick_check(1)").get()?.["quick_check"] !== "ok"
	} catch (error) {
		return isCorruptError(error)
	} finally {
		// Open, it would keep the file from being deleted on Windows.
		db?.close()
	}
}

// The cache is configured first (pure storage: no worker, file or request until a root is added), so the engine's
// pairs are announced from the open on. A baseline at another schema version, or a damaged one, is deleted and opened
// anew once, with `reset`: the pairs went with it and main re-adds them from its mirror. A baseline another engine has
// open, and any other failure, is fatal and leaves the file as it is.
export async function openEngine(
	sdk: NativeSdk,
	client: JsClient,
	dir: string,
	listeners: { cache: CacheStatusListener; sync: SyncEngineListener }
): Promise<OpenedEngine> {
	const baseline = path.join(dir, "baseline.db")

	try {
		await client.configureCache(path.join(dir, "cache.db"), listeners.cache)
	} catch (error) {
		return { fatal: "open", error }
	}

	for (let attempt = 0; ; attempt++) {
		try {
			return { engine: await client.openSyncEngine(baseline, listeners.sync), reset: attempt > 0 }
		} catch (error) {
			const refusal = refusalOf(sdk, error)

			if (refusal === "BaselineInUse") {
				return { fatal: "baselineInUse", error }
			}

			const damaged = refusal === null && attempt === 0 && isDamaged(baseline)

			if (attempt > 0 || !(damaged || refusal === "BaselineSchemaMismatch")) {
				return { fatal: "open", error }
			}

			if (damaged) {
				console.error("the sync baseline is damaged: it is made anew")
			}

			// Only the baseline and its SQLite companions; the cache DB is unaffected.
			await Promise.all(["", "-wal", "-shm"].map(suffix => rm(baseline + suffix, { force: true })))
		}
	}
}
