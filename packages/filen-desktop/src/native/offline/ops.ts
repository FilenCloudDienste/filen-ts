import type { DesktopOfflineEntry, DesktopOfflineItem } from "@filen/shared/desktop"
import {
	type NativeOpArgs,
	type NativeOpResult,
	type OfflineOp,
	offlineEntrySchema,
	offlineItemSchema
} from "../../shared/nativeProtocol.ts"
import { TransferCommitError } from "../transferErrors.ts"
import type { OfflineEngine } from "./engine.ts"

export type OfflineOpHandlers = { [K in OfflineOp]: (args: NativeOpArgs<K>) => Promise<NativeOpResult<K>> }

// The offline calls on the engine, `started` being its start(). Async throughout, so a synchronous throw (the store
// unavailable) becomes the call's rejection. Reads answer hostUnavailable until the start opened the store (or found
// none), never an empty answer that only means "not read yet"; marks and the rest queue behind the start.
export function offlineOps(engine: OfflineEngine, started: Promise<void>, log: { warn(message: string): void }): OfflineOpHandlers {
	let readable = false

	// Main refuses a whole reply over one row its schema rejects, and restarts the host; such a row is left out here.
	function fitting<T extends DesktopOfflineEntry | DesktopOfflineItem>(rows: T[], allows: (row: T) => boolean, what: string): T[] {
		const fit = rows.filter(allows)

		if (fit.length < rows.length) {
			log.warn(`offline: ${rows.length - fit.length} ${what} left out of a reply: not valid for the protocol`)
		}

		return fit
	}

	const entries = (rows: DesktopOfflineEntry[]): DesktopOfflineEntry[] => fitting(rows, row => offlineEntrySchema.allows(row), "entries")

	void started.then(() => {
		readable = true
	})

	function requireStarted(): void {
		if (!readable) {
			throw new TransferCommitError("hostUnavailable", "offline store starting")
		}
	}

	return {
		offlineMark: async args => {
			engine.mark(args.items)

			return null
		},
		offlineCancel: async args => {
			engine.cancel(args.ids)

			return null
		},
		offlineUnmark: async args => {
			await engine.unmark(args.uuids)

			return null
		},
		offlineItems: async () => {
			requireStarted()

			return { items: fitting(engine.items(), row => offlineItemSchema.allows(row), "items") }
		},
		offlineList: async args => {
			requireStarted()

			const listed = engine.list(args.uuid)

			return listed === null ? { missing: true } : { entries: entries(listed) }
		},
		offlineSearch: async args => {
			requireStarted()

			return { entries: entries(engine.search(args.query, args.limit, args.within)) }
		},
		offlineSyncNow: async () => {
			engine.syncNow()

			return null
		},
		offlineRetry: async args => {
			engine.retry(args.uuids)

			return null
		},
		offlineRemoveAll: async () => {
			await engine.removeAll()

			return null
		},
		offlineMissing: async args => {
			engine.missing(args.uuid)

			return null
		}
	}
}
