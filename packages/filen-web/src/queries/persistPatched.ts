import type { Query } from "@tanstack/react-query"
import { queryClient } from "@/queries/client"
import { persister } from "@/queries/persist"
import { readSignOutPending } from "@/lib/signOutPending"

export interface PatchedQueryWriter {
	// Writes the query once its patches pause.
	later: (query: Query) => void
	// Writes it at once, a read under way included (it writes again when it lands, its replay holding this patch).
	now: (query: Query) => void
	// Whether every patched query is on disk: none waiting for its pause, none being written.
	allWritten: () => boolean
	discard: () => void
}

// The persister writes a query's row only after its read: one patched since would come back from disk as it was
// read, until the first read after the next boot lands. Serializing a long listing blocks the main thread, so a
// patched query is written only once patches have paused for `idleMs`, one query per task, and at once when the
// page is hidden or left, which may be the last chance (that write is async and can die with the page). Never
// once a sign-out started: its wipe must not be undone.
export function createPatchedQueryWriter(idleMs: number): PatchedQueryWriter {
	// Each patched query not yet written, with the data its latest patch left.
	const unwritten = new Map<Query, unknown>()
	let timer: ReturnType<typeof setTimeout> | undefined
	let flushBound = false
	// Writes issued and not yet answered by the kv store (its setItem never rejects).
	let inFlight = 0

	function write(query: Query): void {
		inFlight++
		void persister.persistQuery(query).finally(() => {
			inFlight--
		})
	}

	// One removed meanwhile (a sign-out, a dropped listing) stays gone, and data a read replaced was written by
	// that read.
	function stillUnwritten(query: Query, data: unknown): boolean {
		return queryClient.getQueryCache().get(query.queryHash) === query && query.state.data === data
	}

	function writeIdle(): void {
		timer = undefined

		if (readSignOutPending()) {
			unwritten.clear()

			return
		}

		let wrote = false

		for (const [query, data] of unwritten) {
			if (!stillUnwritten(query, data)) {
				unwritten.delete(query)
			} else if (query.state.fetchStatus !== "fetching") {
				unwritten.delete(query)
				write(query)

				wrote = true

				break
			}
			// Else its read under way writes the data, patches included, or fails and leaves it to the next pass.
		}

		if (unwritten.size > 0) {
			timer = setTimeout(writeIdle, wrote ? 0 : idleMs)
		}
	}

	function writeAll(): void {
		if (unwritten.size === 0) {
			return
		}

		clearTimeout(timer)
		timer = undefined

		const pending = [...unwritten]

		unwritten.clear()

		if (readSignOutPending()) {
			return
		}

		for (const [query, data] of pending) {
			// A read under way too: the page may not live to see it land.
			if (stillUnwritten(query, data)) {
				write(query)
			}
		}
	}

	return {
		later: query => {
			unwritten.set(query, query.state.data)
			clearTimeout(timer)
			timer = setTimeout(writeIdle, idleMs)

			if (!flushBound && typeof document !== "undefined") {
				flushBound = true

				window.addEventListener("pagehide", writeAll)
				document.addEventListener("visibilitychange", () => {
					if (document.visibilityState === "hidden") {
						writeAll()
					}
				})
			}
		},
		now: query => {
			unwritten.delete(query)

			if (!readSignOutPending()) {
				write(query)
			}
		},
		allWritten: () => unwritten.size === 0 && inFlight === 0,
		discard: () => {
			clearTimeout(timer)
			timer = undefined
			unwritten.clear()
		}
	}
}
