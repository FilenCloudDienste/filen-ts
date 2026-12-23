import { hashKey } from "@tanstack/react-query"
import { type QueryUpdater } from "@/queries/client"

/**
 * Keeps the writes that land on a query while it is being read. The server's snapshot can predate a local write or a
 * socket event made meanwhile and would revert it, so the patches recorded since the read's start are applied to the
 * snapshot before it reaches the cache. The snapshot may hold a write already: every updater must be safe to apply
 * twice (upserts, maps and filters, never a plain append).
 */
export function createReadPatches<T>() {
	// By the hash of the key: one list per read under way.
	const reads = new Map<string, Set<QueryUpdater<T>[]>>()

	return {
		isReading(queryKey: unknown[]): boolean {
			return reads.size > 0 && reads.has(hashKey(queryKey))
		},
		record(queryKey: unknown[], updater: QueryUpdater<T>): void {
			// Hashed only while something is being read.
			if (reads.size === 0) {
				return
			}

			for (const patches of reads.get(hashKey(queryKey)) ?? []) {
				patches.push(updater)
			}
		},
		// For a write that cannot tell which key it belongs to. It must do nothing to a snapshot it does not concern.
		recordAll(updater: QueryUpdater<T>): void {
			for (const keyReads of reads.values()) {
				for (const patches of keyReads) {
					patches.push(updater)
				}
			}
		},
		async read(queryKey: unknown[], fetchSnapshot: () => Promise<T>): Promise<{ snapshot: T; patched: T }> {
			const hash = hashKey(queryKey)
			const patches: QueryUpdater<T>[] = []
			const keyReads = reads.get(hash) ?? new Set<QueryUpdater<T>[]>()

			keyReads.add(patches)
			reads.set(hash, keyReads)

			try {
				const snapshot = await fetchSnapshot()
				let patched: T = snapshot

				for (const patch of patches) {
					patched = typeof patch === "function" ? (patch as (prev: T) => T)(patched) : patch
				}

				return {
					snapshot,
					patched
				}
			} finally {
				keyReads.delete(patches)

				if (keyReads.size === 0) {
					reads.delete(hash)
				}
			}
		}
	}
}
