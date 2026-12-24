import { create } from "zustand"
import { useShallow } from "zustand/shallow"
import { replaceEqualDeep } from "@tanstack/react-query"
import type { DesktopSync, DesktopSyncHostState, DesktopSyncImportNote, DesktopSyncOverview, DesktopSyncPair } from "@filen/shared/desktop"
import { desktopBridge } from "@/lib/desktop"
import { log } from "@/lib/log"
import { aggregateSyncState, type SyncAggregate } from "@/features/sync/lib/syncStatus.logic"

interface SyncState {
	// The shell's latest overview; null until it answered, and always in a browser.
	overview: DesktopSyncOverview | null
	// Where the pairs whose id changed are now, by each id they had.
	followedIds: ReadonlyMap<string, string>
	// The add-pair dialog, opened from the sidebar or the empty index.
	addPairOpen: boolean
	// The pair the add-pair dialog moves to another cloud directory; null for a plain add.
	replaceTarget: ReplaceRemoteTarget | null
}

// A pair whose cloud directory was deleted, as the dialog that moves it to another one needs it: main keeps its local
// directory, mode and name.
export interface ReplaceRemoteTarget {
	pairId: string
}

// This page's mirror of the shell's sync overview. Each push is structurally shared with the one before it, so
// an unchanged pair (or host) keeps its object and a selector on it re-renders nothing while another pair syncs.
export const useSyncStore = create<SyncState>(() => ({
	overview: null,
	followedIds: new Map(),
	addPairOpen: false,
	replaceTarget: null
}))

function sameRoot(a: string, b: string): boolean {
	return a.toLowerCase() === b.toLowerCase()
}

// The followed ids after this push. The engine taking a pair, or losing it in a reset, changes the pair's id: the new id
// comes in the push the old one goes in, with the same cloud directory. A pair listed before is never the one that went,
// though one the engine refused can share its cloud directory. The local directory only decides between several matches,
// since it can change to its real path along with the id.
function followIds(
	followedIds: ReadonlyMap<string, string>,
	before: readonly DesktopSyncPair[],
	after: readonly DesktopSyncPair[]
): ReadonlyMap<string, string> {
	const idsAfter = new Set(after.map(pair => pair.id))
	const gone = before.filter(pair => !idsAfter.has(pair.id))

	// A new pair can take an earlier id without any pair going.
	if (gone.length === 0 && !after.some(pair => followedIds.has(pair.id))) {
		return followedIds
	}

	const idsBefore = new Set(before.map(pair => pair.id))
	const added = after.filter(pair => !idsBefore.has(pair.id))
	const moved = new Map<string, string>()

	for (const pair of gone) {
		const candidates = added.filter(entry => sameRoot(entry.remoteRoot, pair.remoteRoot))
		const contested = candidates.length > 1 || gone.some(entry => entry !== pair && sameRoot(entry.remoteRoot, pair.remoteRoot))
		const successor = contested ? candidates.find(entry => sameRoot(entry.localRoot, pair.localRoot)) : candidates[0]

		if (successor !== undefined) {
			moved.set(pair.id, successor.id)
		}
	}

	const next = new Map<string, string>()

	// Earlier ids lead straight to the current one; an id in use again (a reset engine counts afresh) is that pair's.
	for (const [id, target] of followedIds) {
		const current = moved.get(target) ?? target

		if (!idsAfter.has(id) && idsAfter.has(current)) {
			next.set(id, current)
		}
	}

	for (const [id, target] of moved) {
		next.set(id, target)
	}

	return next
}

function apply(overview: DesktopSyncOverview): void {
	useSyncStore.setState(state => ({
		overview: replaceEqualDeep(state.overview, overview),
		followedIds: followIds(state.followedIds, state.overview?.pairs ?? [], overview.pairs)
	}))
}

let loaded = false

// Starts following the shell's overview, once per page. Listening is what keeps the shell forwarding it.
export function loadSync(): void {
	const sync = desktopBridge()?.sync

	if (sync === undefined || loaded) {
		return
	}

	loaded = true
	sync.onOverview(apply)

	// onOverview calls back right away only with an overview the preload already holds.
	sync.overview().then(
		overview => {
			if (useSyncStore.getState().overview === null) {
				apply(overview)
			}
		},
		(error: unknown) => {
			log.warn("sync", "overview could not be read", error)
		}
	)
}

// The bridge's sync namespace. The Sync section renders only with the bridge (its route redirects otherwise).
export function syncApi(): DesktopSync {
	const sync = desktopBridge()?.sync

	if (sync === undefined) {
		throw new Error("Sync needs the desktop app")
	}

	return sync
}

export function openAddPair(): void {
	useSyncStore.setState({ addPairOpen: true, replaceTarget: null })
}

export function openReplaceRemoteRoot(target: ReplaceRemoteTarget): void {
	useSyncStore.setState({ addPairOpen: true, replaceTarget: target })
}

export function closeAddPair(): void {
	useSyncStore.setState({ addPairOpen: false, replaceTarget: null })
}

export function useSyncHost(): DesktopSyncHostState | null {
	return useSyncStore(state => state.overview?.host ?? null)
}

export function useSyncImportNote(): DesktopSyncImportNote | null {
	return useSyncStore(state => state.overview?.importNote ?? null)
}

// null while the first overview is in flight.
export function useSyncPairIds(): string[] | null {
	return useSyncStore(useShallow(state => state.overview?.pairs.map(pair => pair.id) ?? null))
}

export function useSyncPair(pairId: string): DesktopSyncPair | undefined {
	return useSyncStore(state => state.overview?.pairs.find(pair => pair.id === pairId))
}

// The id the pair once listed as `pairId` has now; undefined when it has none, or kept its own.
export function useFollowedPairId(pairId: string | null | undefined): string | undefined {
	return useSyncStore(state => (typeof pairId === "string" ? state.followedIds.get(pairId) : undefined))
}

export function useSyncAggregate(): SyncAggregate | null {
	return useSyncStore(state => aggregateSyncState(state.overview))
}
