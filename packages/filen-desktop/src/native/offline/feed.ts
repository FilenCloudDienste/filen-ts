import type {
	DesktopOfflineStatus,
	DesktopOfflineUuids,
	DesktopTransferError,
	DesktopTransferFiles,
	DesktopTransferOutcome
} from "@filen/shared/desktop"
import {
	type FromNative,
	type NativeOfflineMessage,
	type NativeTransferEvent,
	OFFLINE_UUIDS_MAX,
	TRANSFER_EVENTS_MAX
} from "../../shared/nativeProtocol.ts"
import { FEED_INTERVAL_MS } from "../reducer.ts"

// What the offline store tells main: its rows' progress and outcomes, and its uuids in rounds (see
// NativeOfflineMessage). Everything waiting is posted together, once per interval; nothing is timed while idle.
export interface OfflineFeed {
	progress(id: string, size: number, bytes: number, files: DesktopTransferFiles | null): void
	settled(id: string, outcome: DesktopTransferOutcome, error?: DesktopTransferError): void
	added(uuids: Partial<DesktopOfflineUuids>): void
	removed(uuids: Partial<DesktopOfflineUuids>): void
	// Everything the store holds, replacing what main has; deltas recorded before it are part of it.
	snapshot(local: DesktopOfflineUuids): void
	status(status: DesktopOfflineStatus): void
	// Rows changed without a uuid set changing (a rename, a move, a re-root): a delta round with `rows` set, empty or not.
	touched(): void
	// Drops what waits and posts nothing from then on.
	stop(): void
}

const KINDS = ["files", "directories", "roots"] as const

type Kind = (typeof KINDS)[number]

type UuidSets = Record<Kind, Set<string>>

function emptySets(): UuidSets {
	return { files: new Set(), directories: new Set(), roots: new Set() }
}

function emptyUuids(): DesktopOfflineUuids {
	return { files: [], directories: [], roots: [] }
}

function clampCount(value: number): number {
	return Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER) : 0
}

const IDLE_STATUS: DesktopOfflineStatus = { items: 0, errors: 0, totalBytes: 0, syncing: false }

function sameStatus(a: DesktopOfflineStatus, b: DesktopOfflineStatus): boolean {
	return a.items === b.items && a.errors === b.errors && a.totalBytes === b.totalBytes && a.syncing === b.syncing
}

export function createOfflineFeed(post: (message: FromNative) => void, intervalMs = FEED_INTERVAL_MS): OfflineFeed {
	const progress = new Map<string, NativeTransferEvent>()
	let settles: NativeTransferEvent[] = []
	let added = emptySets()
	let removed = emptySets()
	let snapshot: DesktopOfflineUuids | null = null
	let status = IDLE_STATUS
	let postedStatus: DesktopOfflineStatus | null = null
	// A status differing from the last one posted waits.
	let statusDirty = false
	// Rows changed (a delta, or in place) since the last round: the next delta round says so, owed even with no uuids.
	let rowsDirty = false
	let timer: ReturnType<typeof setTimeout> | null = null
	let stopped = false

	function arm(): void {
		if (timer === null && !stopped) {
			timer = setTimeout(round, intervalMs)
		}
	}

	// One round: the row events, then a snapshot round when one waits, then a delta round when anything changed.
	function round(): void {
		timer = null

		const events = [...progress.values(), ...settles]

		progress.clear()
		settles = []

		for (let start = 0; start < events.length; start += TRANSFER_EVENTS_MAX) {
			post({ t: "transfers", events: events.slice(start, start + TRANSFER_EVENTS_MAX) })
		}

		if (snapshot !== null) {
			const local = snapshot

			snapshot = null
			postRound(true, true, local, emptyUuids())
		}

		const deltas = KINDS.some(kind => added[kind].size + removed[kind].size > 0)

		if (deltas || statusDirty || rowsDirty) {
			const adds = added
			const removes = removed

			added = emptySets()
			removed = emptySets()
			postRound(
				false,
				rowsDirty,
				{ files: [...adds.files], directories: [...adds.directories], roots: [...adds.roots] },
				{ files: [...removes.files], directories: [...removes.directories], roots: [...removes.roots] }
			)
		}
	}

	// A round of messages of at most OFFLINE_UUIDS_MAX uuids each, the last one final; at least one message.
	function postRound(isSnapshot: boolean, rows: boolean, adds: DesktopOfflineUuids, removes: DesktopOfflineUuids): void {
		let message: NativeOfflineMessage = {
			t: "offline",
			snapshot: isSnapshot,
			final: false,
			rows,
			status,
			added: emptyUuids(),
			removed: emptyUuids()
		}
		let size = 0

		for (const [side, lists] of [
			["added", adds],
			["removed", removes]
		] as const) {
			for (const kind of KINDS) {
				const list = lists[kind]

				for (let start = 0; start < list.length;) {
					if (size === OFFLINE_UUIDS_MAX) {
						post(message)
						message = {
							t: "offline",
							snapshot: isSnapshot,
							final: false,
							rows,
							status,
							added: emptyUuids(),
							removed: emptyUuids()
						}
						size = 0
					}

					const take = Math.min(OFFLINE_UUIDS_MAX - size, list.length - start)

					message[side][kind].push(...list.slice(start, start + take))
					size += take
					start += take
				}
			}
		}

		message.final = true
		post(message)
		postedStatus = status
		statusDirty = false

		if (!isSnapshot) {
			rowsDirty = false
		}
	}

	function record(into: UuidSets, from: UuidSets, uuids: Partial<DesktopOfflineUuids>): void {
		let changed = false

		for (const kind of KINDS) {
			for (const uuid of uuids[kind] ?? []) {
				// Added then removed (or the reverse) within one round cancels out.
				if (!from[kind].delete(uuid)) {
					into[kind].add(uuid)
				}

				changed = true
			}
		}

		// Even one that cancels out: the row may differ from the one before (removed, then stored again).
		if (changed) {
			rowsDirty = true
			arm()
		}
	}

	return {
		progress: (id, size, bytes, files) => {
			if (stopped) {
				return
			}

			progress.set(id, { k: "progress", id, size, bytes, files: files === null ? null : { ...files } })
			arm()
		},
		settled: (id, outcome, error) => {
			if (stopped) {
				return
			}

			settles.push({ k: "settled", id, outcome, ...(error === undefined ? {} : { error }) })
			arm()
		},
		added: uuids => {
			if (!stopped) {
				record(added, removed, uuids)
			}
		},
		removed: uuids => {
			if (!stopped) {
				record(removed, added, uuids)
			}
		},
		snapshot: local => {
			if (stopped) {
				return
			}

			snapshot = { files: [...local.files], directories: [...local.directories], roots: [...local.roots] }
			added = emptySets()
			removed = emptySets()
			// Pages re-read on the snapshot: rows changed before it need no delta of their own.
			rowsDirty = false
			arm()
		},
		status: next => {
			if (stopped) {
				return
			}

			// Clamped: a total past what a number holds exactly would fail main's check of every round.
			status = {
				items: clampCount(next.items),
				errors: clampCount(next.errors),
				totalBytes: clampCount(next.totalBytes),
				syncing: next.syncing
			}
			statusDirty = postedStatus === null || !sameStatus(status, postedStatus)

			if (statusDirty) {
				arm()
			}
		},
		touched: () => {
			if (!stopped) {
				rowsDirty = true
				arm()
			}
		},
		stop: () => {
			stopped = true
			rowsDirty = false

			if (timer !== null) {
				clearTimeout(timer)
				timer = null
			}

			progress.clear()
			settles = []
			added = emptySets()
			removed = emptySets()
			snapshot = null
		}
	}
}
