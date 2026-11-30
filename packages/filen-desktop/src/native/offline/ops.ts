import type { NativeOpArgs, NativeOpResult, OfflineOp } from "../../shared/nativeProtocol.ts"
import type { OfflineEngine } from "./engine.ts"

export type OfflineOpHandlers = { [K in OfflineOp]: (args: NativeOpArgs<K>) => Promise<NativeOpResult<K>> }

// The offline calls on the engine. Async throughout, so a synchronous throw (the store unavailable) becomes the
// call's rejection.
export function offlineOps(engine: OfflineEngine): OfflineOpHandlers {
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
		offlineItems: async () => ({ items: engine.items() }),
		offlineList: async args => {
			const entries = engine.list(args.uuid)

			return entries === null ? { missing: true } : { entries }
		},
		offlineSearch: async args => ({ entries: engine.search(args.query, args.limit) }),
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
