import { create } from "zustand"
import { onlineManager, replaceEqualDeep } from "@tanstack/react-query"
import type { DesktopOfflineEvent, DesktopOfflineStatus, DesktopOfflineUuids } from "@filen/shared/desktop"
import { desktopBridge } from "@/lib/desktop"
import { sdkApi } from "@/lib/sdk/client"
import { log } from "@/lib/log"
import {
	setThumbnailOfflineSource,
	thumbnailOfflineChanged,
	thumbnailOfflineModeChanged,
	thumbnailOfflineReplaced
} from "@/lib/sdk/thumbnailSdk"

// files: stored file copies; directories: every directory of a marked tree; roots: the marked items.
export interface OfflineMarks {
	readonly files: ReadonlySet<string>
	readonly directories: ReadonlySet<string>
	readonly roots: ReadonlySet<string>
}

interface OfflineState {
	// The store's latest status; null until its first snapshot, and always in a browser.
	status: DesktopOfflineStatus | null
	// Bumped whenever a uuid set changed.
	version: number
}

type OfflineSet = keyof DesktopOfflineUuids

// This page's mirror of the desktop app's offline store (DesktopOffline). The uuid sets are mutable and held here, as
// they may hold 100 000 uuids; the store holds only what renders read.
const sets = { files: new Set<string>(), directories: new Set<string>(), roots: new Set<string>() } satisfies Record<
	OfflineSet,
	Set<string>
>
const KINDS: readonly OfflineSet[] = ["files", "directories", "roots"]
// A new object per version over the same sets, so whatever a render derived from the marks of one version is not
// kept for the next.
let marks: OfflineMarks = { ...sets }
const listeners = new Set<(event: DesktopOfflineEvent) => void>()
let loaded = false

export const useOfflineStore = create<OfflineState>(() => ({ status: null, version: 0 }))

function posted(call: Promise<void>): void {
	call.catch((e: unknown) => {
		log.warn("offline", "stored files not posted to the SDK worker", e)
	})
}

function apply(event: DesktopOfflineEvent): void {
	let changed = true

	if (event.t === "snapshot") {
		for (const kind of KINDS) {
			sets[kind].clear()

			for (const uuid of event.local[kind]) {
				sets[kind].add(uuid)
			}
		}

		posted(sdkApi.setOfflineFiles(event.local.files))
		thumbnailOfflineReplaced(event.local.files)
	} else {
		changed = false

		for (const kind of KINDS) {
			for (const uuid of event.removed[kind]) {
				sets[kind].delete(uuid)
			}

			for (const uuid of event.added[kind]) {
				sets[kind].add(uuid)
			}

			changed ||= event.removed[kind].length > 0 || event.added[kind].length > 0
		}

		if (event.added.files.length > 0 || event.removed.files.length > 0) {
			posted(sdkApi.changeOfflineFiles(event.added.files, event.removed.files))
			thumbnailOfflineChanged(event.added.files, event.removed.files)
		}
	}

	if (changed) {
		marks = { ...sets }
	}

	useOfflineStore.setState(state => ({
		status: replaceEqualDeep(state.status, event.status),
		version: changed ? state.version + 1 : state.version
	}))

	for (const listener of listeners) {
		listener(event)
	}
}

// Starts following the desktop app's offline store, once per page; nothing in a browser.
export function loadOffline(): void {
	const offline = desktopBridge()?.offline

	if (offline === undefined || loaded) {
		return
	}

	loaded = true
	setThumbnailOfflineSource({
		files: () => sets.files,
		size: () => sets.files.size,
		offline: () => !onlineManager.isOnline()
	})
	onlineManager.subscribe(online => {
		thumbnailOfflineModeChanged(!online)
	})
	offline.onEvents(apply)
}

// undefined in a browser.
export function offlineMarks(): OfflineMarks | undefined {
	return desktopBridge() === undefined ? undefined : marks
}

// The two hooks below read the module's sets, not the state: zustand reruns a selector on every state change (a
// version bump), and re-renders only when its answer changed.

// For menus: re-renders whenever a set changed (a version gets marks of its own).
export function useOfflineMarks(): OfflineMarks | undefined {
	return useOfflineStore(() => offlineMarks())
}

// For rows: re-renders only when this uuid's membership flips.
export function useOfflineHas(set: OfflineSet, uuid: string): boolean {
	return useOfflineStore(() => sets[set].has(uuid))
}

export function useOfflineStatus(): DesktopOfflineStatus | null {
	return useOfflineStore(state => state.status)
}

// Whether the store holds this file's copy on disk.
export function isStoredFile(uuid: string): boolean {
	return sets.files.has(uuid)
}

// Every event after it was applied: `rows` says whether what shows the store's rows must be re-read.
export function onOfflineChanged(listener: (event: DesktopOfflineEvent) => void): () => void {
	listeners.add(listener)

	return () => {
		listeners.delete(listener)
	}
}
