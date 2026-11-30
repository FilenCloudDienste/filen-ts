import type { NativeOpArgs, NativeOpResult, OfflineOp } from "../../shared/nativeProtocol.ts"
import { TransferCommitError } from "../transferErrors.ts"
import type { OfflineEngine } from "./engine.ts"

export type OfflineOpHandlers = { [K in OfflineOp]: (args: NativeOpArgs<K>) => Promise<NativeOpResult<K>> }

// The offline calls on the engine, `started` being its start(). Async throughout, so a synchronous throw (the store
// unavailable) becomes the call's rejection. Reads answer hostUnavailable until the start opened the store (or found
// none), never an empty answer that only means "not read yet"; marks and the rest queue behind the start.
export function offlineOps(engine: OfflineEngine, started: Promise<void>): OfflineOpHandlers {
	let readable = false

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

			return { items: engine.items() }
		},
		offlineList: async args => {
			requireStarted()

			const entries = engine.list(args.uuid)

			return entries === null ? { missing: true } : { entries }
		},
		offlineSearch: async args => {
			requireStarted()

			return { entries: engine.search(args.query, args.limit) }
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
