import type { DirMeta, FileMeta } from "@filen/sdk-rs"
import { narrowItem, withFavorited, type DriveItem } from "@/features/drive/lib/item"
import { stepPreviewIndex } from "@/features/drive/lib/preview.logic"
import { type PreviewRevision } from "@/features/preview/lib/remoteChange.logic"
import { usePreviewUnsavedGuardStore } from "@/features/preview/store/usePreviewUnsavedGuard"
import { createListenerSet } from "@/lib/listenerSet"

// The seam that keeps an OPEN preview pager in sync with realtime drive mutations from ANOTHER device.
// The pager reads a frozen DriveItem[] snapshot held in the dialog host's own React state (taken at
// open time), so a socket cache-patch to the listing query never reaches it — this module is the missing
// wire. The drive socket handler EMITS one of these events for a mutation that touches an item; the dialog
// host SUBSCRIBES and folds the event into its frozen snapshot with the pure reducer below. Modelled on
// filen-mobile's gallery driveItemUpdated / driveItemRemoved subscribers, over the web's frozen-snapshot
// pager instead of a live store. Emitting with no open preview is a silent no-op (zero listeners).

// Removed: the item left this listing (trash / move-out / permanent-delete) — drop
// it from the pager (advance to a neighbour, or close once it was the only slot). Moved: a file left for
// another directory; the same for a directory's listing, except that the overlay keeps a file with unsaved
// edits open on its new location, while a listing that keeps the row (recents, favorites, links, the shared
// roots, photos, search results) keeps the slot, in the new directory. Restored: an item came back out of the
// trash, which the trash's own pager drops like a removal. FileMeta / FolderMeta: a rename (or other metadata change) — merge the new meta into the
// frozen item so the header title updates in place. The two meta arms stay split because FileMeta and
// DirMeta are indistinguishable at runtime (same `{ type: "decoded", … }` wrapper) — the emitter knows
// which family fired. Revised (a newer version of a file, saved elsewhere or restored) and resync (the
// socket came back after a drop, so revisions may have been missed) leave the pager alone: the overlay
// answers them itself (usePreviewRemoteChanges), as the answer depends on its unsaved edits.
export type PreviewReconcileEvent =
	| { type: "removed"; uuid: string }
	| { type: "restored"; uuid: string }
	| { type: "moved"; item: DriveItem }
	| { type: "revised"; revision: PreviewRevision }
	| { type: "resync" }
	| { type: "fileMeta"; uuid: string; meta: FileMeta }
	| { type: "folderMeta"; uuid: string; meta: DirMeta }
	| { type: "favorited"; uuid: string; favorited: boolean }

export interface PreviewPagerState {
	items: DriveItem[]
	index: number
}

// At most one subscriber in practice (the single mounted dialog host), but a Set keeps the contract
// symmetric with the socket registry and tolerates a StrictMode double-subscribe.
const listeners = createListenerSet<PreviewReconcileEvent>("preview.reconcile")

// Subscribe the open preview to reconcile events; returns the unsubscribe fn. Called from the dialog
// host's mount effect.
export const subscribePreviewReconcile = listeners.subscribe

const emit = listeners.emit

// What was emitted while the listing changes of the same socket events still wait to land (queries/drive.ts).
let unlanded: PreviewReconcileEvent[] = []

// Runs one socket event's handler, keeping what it emits until `onceLanded` runs its callback.
export function keepPreviewEventsUntil(onceLanded: (landed: () => void) => void, run: () => void): void {
	const unsubscribe = listeners.subscribe(event => {
		unlanded.push(event)
	})

	try {
		run()
	} finally {
		unsubscribe()
		onceLanded(() => {
			unlanded = []
		})
	}
}

// For a preview that just opened: its rows came from listings the kept events have not reached.
export function replayUnlandedPreviewEvents(): void {
	for (const event of [...unlanded]) {
		emit(event)
	}
}

export function emitPreviewItemRemoved(uuid: string): void {
	emit({ type: "removed", uuid })
}

// A restore out of the trash: the trash's pager drops the item, and an overlay asking about the file's
// deletion can stop asking.
export function emitPreviewItemRestored(uuid: string): void {
	emit({ type: "restored", uuid })
}

export function emitPreviewItemMoved(item: DriveItem): void {
	emit({ type: "moved", item })
}

export function emitPreviewFileRevised(revision: PreviewRevision): void {
	emit({ type: "revised", revision })
}

export function emitPreviewResync(): void {
	emit({ type: "resync" })
}

export function emitPreviewFileMetaChanged(uuid: string, meta: FileMeta): void {
	emit({ type: "fileMeta", uuid, meta })
}

export function emitPreviewFolderMetaChanged(uuid: string, meta: DirMeta): void {
	emit({ type: "folderMeta", uuid, meta })
}

// A favorite set or cleared anywhere: the pager's slot and the header's star follow it.
export function emitPreviewFavoriteChanged(uuid: string, favorited: boolean): void {
	emit({ type: "favorited", uuid, favorited })
}

// Drops the item carrying `uuid` and keeps the same item visible: an earlier slot's removal
// shifts everything left by one, so the anchor steps back one; removing the current (or a later) slot
// leaves the anchor where it is, clamped to the new last slot. Returns null when the removed slot was the
// only one left (the host closes the preview). An absent uuid leaves the state untouched — this event is
// for a different listing's item. Mirrors filen-mobile's driveItemRemoved anchor math.
function removeItem(state: PreviewPagerState, uuid: string): PreviewPagerState | null {
	const removedIndex = state.items.findIndex(item => item.data.uuid === uuid)

	if (removedIndex === -1) {
		return state
	}

	const remaining = state.items.filter((_, itemIndex) => itemIndex !== removedIndex)

	if (remaining.length === 0) {
		return null
	}

	const anchored = removedIndex < state.index ? state.index - 1 : state.index

	return { items: remaining, index: Math.max(0, Math.min(anchored, remaining.length - 1)) }
}

// Merges fresh file meta into the matching OWNED-file item and re-narrows so the derived name /
// undecryptable flag reflect the rename. Only the base "file" arm is rebuildable from `{ ...data, meta }`
// (a shared arm carries extra sharing context this sparse event can't reconstruct) — the same arm
// restriction the listing-cache patch uses, so a shared item's rename updates neither surface, staying
// consistent. The state itself comes back when no slot matched, so the host skips its re-render.
function patchMeta(state: PreviewPagerState, uuid: string, patch: (item: DriveItem) => DriveItem | null): PreviewPagerState {
	const matched = state.items.findIndex(item => item.data.uuid === uuid)
	const current = state.items[matched]

	if (current === undefined) {
		return state
	}

	const next = patch(current)

	if (next === null) {
		return state
	}

	return { items: state.items.with(matched, next), index: state.index }
}

// `item` in the directory `moved` is in now, changed in nothing else. Null when it is there already, or for any but the
// owned-file arm (patchMeta): a shared root row's parent is not its directory.
export function withMovedParent(item: DriveItem, moved: DriveItem): DriveItem | null {
	return item.type === "file" && item.data.parent !== moved.data.parent ? narrowItem({ ...item.data, parent: moved.data.parent }) : null
}

// The uuid of the slot on screen while it holds unsaved edits. A removal of that slot is the overlay's to
// answer (it asks what to do with the edits, or follows a moved file), so the pager keeps it meanwhile.
export function previewProtectedUuid(state: PreviewPagerState): string | null {
	const item = state.items[state.index]

	return usePreviewUnsavedGuardStore.getState().dirty && item !== undefined ? item.data.uuid : null
}

// Pure fold of one reconcile event into the pager state — the dialog host runs this inside its
// setActiveDialog updater, with previewProtectedUuid's answer. Returns null only when a removal emptied
// the pager (close the preview); otherwise the next state, which is `state` itself when the event
// changes nothing here (most events are about files the pager does not hold). `keepsMoved`: the listing the
// pager was opened from keeps a moved file's row (movedRowChange), so the slot stays.
export function reconcilePreviewSources(
	state: PreviewPagerState,
	event: PreviewReconcileEvent,
	protectedUuid: string | null = null,
	keepsMoved = false
): PreviewPagerState | null {
	switch (event.type) {
		case "removed":
		case "restored":
			return event.uuid === protectedUuid ? state : removeItem(state, event.uuid)
		case "moved":
			if (event.item.data.uuid === protectedUuid) {
				return state
			}

			return keepsMoved
				? patchMeta(state, event.item.data.uuid, item => withMovedParent(item, event.item))
				: removeItem(state, event.item.data.uuid)
		case "revised":
		case "resync":
			return state
		case "fileMeta":
			return patchMeta(state, event.uuid, item => (item.type === "file" ? narrowItem({ ...item.data, meta: event.meta }) : null))
		case "folderMeta":
			return patchMeta(state, event.uuid, item => (item.type === "directory" ? narrowItem({ ...item.data, meta: event.meta }) : null))
		case "favorited":
			return patchMeta(state, event.uuid, item => {
				const next = withFavorited(item, event.favorited)

				return next === item ? null : next
			})
	}
}

// The slice of a dialog host's state the pager lives in: while `kind` is "preview", `items` is the frozen
// snapshot taken at open time and `index` the slot on screen.
export interface PreviewDialogFields {
	kind: string
	items: DriveItem[]
	index?: number
}

// Folds one event into an open preview dialog, returning `prev` itself when nothing changed so the host
// skips its re-render. A no-op on any other dialog.
function foldPreviewDialog<D extends PreviewDialogFields>(
	prev: D | null,
	event: PreviewReconcileEvent,
	guardUnsaved: boolean,
	keepsMoved: boolean
): D | null {
	if (prev?.kind !== "preview" || prev.index === undefined) {
		return prev
	}

	const state = { items: prev.items, index: prev.index }
	const next = reconcilePreviewSources(state, event, guardUnsaved ? previewProtectedUuid(state) : null, keepsMoved)

	if (next === null) {
		return null
	}

	if (next === state) {
		return prev
	}

	return { ...prev, items: next.items, index: next.index }
}

// A remote mutation from the reconcile bus: a trash/delete, or a move out of the listing, advances the pager
// (or closes it once the last slot goes) unless the slot on screen holds unsaved edits, which the overlay answers itself, and a
// rename re-derives the header title.
export function reconcilePreviewDialog<D extends PreviewDialogFields>(
	prev: D | null,
	event: PreviewReconcileEvent,
	keepsMoved = false
): D | null {
	return foldPreviewDialog(prev, event, true, keepsMoved)
}

// Drops the slot the overlay's own item menu just trashed, deleted or restored: the same position then
// shows the next sibling (clamped to the new last slot), or the preview closes once it was the only one.
// Keyed by uuid on purpose: the server echoes this mutation back over the socket, before or after this
// local call, and removing by uuid makes whichever runs second find nothing, where removing by index
// would drop the neighbour's slot instead.
export function removePreviewDialogItem<D extends PreviewDialogFields>(prev: D | null, uuid: string): D | null {
	return foldPreviewDialog(prev, { type: "removed", uuid }, false, false)
}

// Steps the open preview by one sibling, without wrapping.
export function stepPreviewDialog<D extends PreviewDialogFields>(prev: D | null, delta: number): D | null {
	if (prev?.kind !== "preview" || prev.index === undefined) {
		return prev
	}

	const current = prev.items[prev.index]

	if (!current) {
		return prev
	}

	return { ...prev, index: stepPreviewIndex(current.data.uuid, prev.items, delta) }
}
