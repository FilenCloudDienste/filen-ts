import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { toast } from "sonner"
import { conflictCopyName, decideRevision, driveItemName, fileStem, nameCollisionKey } from "@filen/shared"
import { abortSavePort } from "@filen/shared/savePort"
import { asDirectoryOrFile, isSharedOutFile, narrowItem, withFavorited, type DriveItem } from "@/features/drive/lib/item"
import { type DriveVariant } from "@/features/drive/lib/preferences"
import {
	editedSaveTimes,
	runPreviewSave,
	SaveRefusedError,
	withOwnDirectory,
	type ImageSaveEdits,
	type PresentationSaveEdits,
	type PreviewSaveContent
} from "@/features/drive/lib/previewSave.logic"
import { currentRootUuid } from "@/features/drive/lib/actions"
import { takenNamesInDirectory } from "@/features/drive/lib/nameTaken"
import {
	cachedListing,
	driveListingQueryOptions,
	driveListingQueryUpdate,
	listingRowsVerified,
	normalizeParentUuid,
	type DriveListingParams
} from "@/features/drive/queries/drive"
import {
	emitPreviewFileMetaChanged,
	replayUnlandedPreviewEvents,
	subscribePreviewReconcile,
	withMovedParent,
	type PreviewReconcileEvent
} from "@/features/preview/lib/previewReconcile"
import type { FileMeta } from "@filen/sdk-rs"
import { isRevisionOf, lineageIdOf, settleHeldAcrossSaves, type PreviewRevision } from "@/features/preview/lib/remoteChange.logic"
import { usePreviewCacheScope } from "@/features/preview/lib/accessMode"
import { loadPreviewBytes } from "@/features/preview/lib/previewCache"
import { isOwnSave, recordOwnSave } from "@/features/preview/lib/ownSaves"
import { dropPreviewBuffer, usePreviewUnsavedGuardStore } from "@/features/preview/store/usePreviewUnsavedGuard"
import { queryNow } from "@/queries/queryNow"
import { sdkApi } from "@/lib/sdk/client"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { asErrorDTO, PARENT_NOT_FOUND_PREFIX, type ErrorDTO } from "@/lib/sdk/errors"
import { log } from "@/lib/log"
import { i18n } from "@/lib/i18n"
import type { TextBuffer } from "@/features/preview/lib/textFile"

// What "save mine as new" writes: text or a document's bytes, a deck's streamed save, or an edited image.
export type PreviewEdits = Uint8Array | PresentationSaveEdits | ImageSaveEdits

// The overlay's own changes to the file on screen, whose echoes are not changes made elsewhere.
export type OwnChangeKind = "remove" | "move" | "restore"

// What the overlay asks while the file on screen holds unsaved edits: a newer version of it was saved
// elsewhere (`theirs`), or it was trashed or deleted. `afterSave`: asked once the overlay's own save
// settled, before a spreadsheet reported whether edits made during that save are still unsaved.
export type RemoteChangePrompt =
	| { kind: "revised"; frozenUuid: string; theirs: DriveItem; afterSave?: boolean }
	| { kind: "deleted"; frozenUuid: string }

interface UsePreviewRemoteChangesParams {
	variant: DriveVariant
	// PreviewOverlayProps' own: a moved file's slot stays.
	keepsMoved: boolean
	items: DriveItem[]
	index: number
	// The overlay's per-slot overrides (keyed by each slot's frozen uuid), read and written synchronously:
	// two revisions can arrive before the overlay renders again.
	savedRef: RefObject<ReadonlyMap<string, DriveItem>>
	commitSaved: (frozenUuid: string, item: DriveItem) => void
	contentRef: RefObject<TextBuffer | null>
	// The unsaved edits as they stand: encoded, a deck's save its session streams to an upload, or an edited image.
	readEdits: () => Promise<PreviewEdits | null>
	// Whether the edits on screen would still save if their file were `item`, whose name may say another format.
	savesUnder: (item: DriveItem) => boolean
	onItemRemoved: (frozenUuid: string) => void
}

function isDirty(): boolean {
	return usePreviewUnsavedGuardStore.getState().dirty
}

interface OverlaySnapshot {
	variant: DriveVariant
	keepsMoved: boolean
	items: DriveItem[]
	index: number
	commitSaved: (frozenUuid: string, item: DriveItem) => void
	savesUnder: (item: DriveItem) => boolean
	onItemRemoved: (frozenUuid: string) => void
}

// Where each slot's displayed file sits in the pager, by its displayed uuid and by its lineage id, so an
// event finds its slot without walking a pager that can hold a whole photo library. Rebuilt only when
// the slots or their overrides change (both are replaced, never mutated).
interface SlotIndex {
	items: DriveItem[]
	saved: ReadonlyMap<string, DriveItem>
	byUuid: Map<string, number>
	byStable: Map<string, number>
}

// A trash, delete or move that reached the edited file on screen while the overlay's own save was in flight. The pager
// dropped nothing for it: it keeps the slot holding unsaved edits (previewProtectedUuid).
interface HeldLeaving {
	uuid: string
	moved: DriveItem | null
}

// A slot whose file is being saved: the saves in flight (two can overlap), what each that settled made, and what
// arrived about the file meanwhile, judged once the last one settles. `editsGone`: the editor that held the edits closed
// since (a copy landed, a discard).
interface SlotSaves {
	inFlight: number
	landed: DriveItem[]
	held: PreviewRevision[]
	heldLeaving: HeldLeaving[]
	editsGone: boolean
}

// What the user kept their edits over: another version of the file (`theirs`, as it stands since), or its deletion. `over`
// is the uuid the slot showed then: once it shows another file (a save, a newer version), or that one is the file's
// current version again (forgetKeptOver), this no longer applies. `gone`:
// what the slot would go on to show was trashed or deleted.
interface KeptMine {
	over: string
	theirs: DriveItem | null
	gone: boolean
}

// Everything the socket-driven handlers below reach, all of it stable across renders: they run from a
// subscription made once, reading the overlay's current state through `latest`.
interface RemoteChangeContext {
	latest: RefObject<OverlaySnapshot>
	savedRef: RefObject<ReadonlyMap<string, DriveItem>>
	slots: RefObject<SlotIndex | null>
	// Per slot (frozen uuid), the lineage id of a Shared by me file listed without one, once a newer version told it.
	lineages: RefObject<Map<string, string>>
	// Versions of such a file told without a lineage id either (sharedFileNamed), by uuid, with the slot's frozen uuid: the
	// next version may retire one the slot never showed.
	toldVersions: RefObject<Map<string, string>>
	// Per slot (frozen uuid), what the user kept their edits over, so it is not asked about twice, and is applied once the
	// edits are gone (answerKept).
	kept: RefObject<Map<string, KeptMine>>
	// The overlay's own saves in flight, per slot (frozen uuid): an export can carry on in the background while the user
	// goes on to other files, whose changes never wait for it.
	saves: RefObject<Map<string, SlotSaves>>
	// Displayed uuids this overlay is trashing or deleting, moving, or restoring a version of: their echoes
	// are the user's own doing, never a change made elsewhere.
	ownChanges: RefObject<Map<string, OwnChangeKind>>
	// Socket reconnects seen, and per slot (frozen uuid) the count it was last checked against.
	reconnects: RefObject<number>
	checkedAt: RefObject<Map<string, number>>
	// The prompt as last set, for code that awaits: a newer revision can replace it meanwhile.
	promptRef: RefObject<RemoteChangePrompt | null>
	setPrompt: Dispatch<SetStateAction<RemoteChangePrompt | null>>
}

function displayedOf(ctx: RemoteChangeContext, item: DriveItem | undefined): { frozenUuid: string; displayed: DriveItem } | null {
	if (item === undefined) {
		return null
	}

	const frozenUuid = item.data.uuid

	return { frozenUuid, displayed: ctx.savedRef.current.get(frozenUuid) ?? item }
}

function displayedUuid(ctx: RemoteChangeContext, frozenUuid: string): string {
	return ctx.savedRef.current.get(frozenUuid)?.data.uuid ?? frozenUuid
}

// The lineage id of the file `displayed` in the slot, as listed or learned since.
function slotLineage(ctx: RemoteChangeContext, frozenUuid: string, displayed: DriveItem): string | undefined {
	return lineageIdOf(displayed) ?? (isSharedOutFile(displayed) ? ctx.lineages.current.get(frozenUuid) : undefined)
}

// `revision` is a version of the slot's file. One listed without a stable id is followed by the revision's from here on,
// or by its uuid where that has none either: the uuid the next version retires need not be the one the slot shows (edits
// kept over this one).
function learnLineage(ctx: RemoteChangeContext, slot: { frozenUuid: string; displayed: DriveItem }, revision: PreviewRevision): void {
	const lineage = lineageIdOf(revision.item)

	if (!isSharedOutFile(slot.displayed) || slotLineage(ctx, slot.frozenUuid, slot.displayed) !== undefined) {
		return
	}

	if (lineage === undefined) {
		ctx.toldVersions.current.set(revision.item.data.uuid, slot.frozenUuid)
	} else {
		ctx.lineages.current.set(slot.frozenUuid, lineage)
		ctx.slots.current = null
	}
}

// The slot of the file `revision` replaced a version of, by toldVersions, while its lineage id is still unknown. Not when
// it shows that very version already (restored elsewhere).
function toldSlot(ctx: RemoteChangeContext, revision: PreviewRevision): number | undefined {
	const replaced = revision.previousUuid ?? revision.retiredUuid
	const frozenUuid = replaced === undefined ? undefined : ctx.toldVersions.current.get(replaced)

	if (frozenUuid === undefined) {
		return undefined
	}

	const { items } = ctx.latest.current
	const sourceIndex = items.findIndex(item => item.data.uuid === frozenUuid)
	const slot = displayedOf(ctx, items[sourceIndex])

	return slot !== null &&
		isSharedOutFile(slot.displayed) &&
		slot.displayed.data.uuid !== revision.item.data.uuid &&
		slotLineage(ctx, frozenUuid, slot.displayed) === undefined
		? sourceIndex
		: undefined
}

// By uuid, never by position: the Shared by me root lists a file once per receiver, each row a slot of the same file.
function isOnScreen({ items, index }: OverlaySnapshot, frozenUuid: string): boolean {
	return items[index]?.data.uuid === frozenUuid
}

function slotIndex(ctx: RemoteChangeContext): SlotIndex {
	const items = ctx.latest.current.items
	const saved = ctx.savedRef.current
	const cached = ctx.slots.current

	if (cached?.items === items && cached.saved === saved) {
		return cached
	}

	const byUuid = new Map<string, number>()
	const byStable = new Map<string, number>()

	items.forEach((item, sourceIndex) => {
		const displayed = saved.get(item.data.uuid) ?? item

		byUuid.set(displayed.data.uuid, sourceIndex)

		const lineage = slotLineage(ctx, item.data.uuid, displayed)

		if (lineage !== undefined) {
			byStable.set(lineage, sourceIndex)
		}
	})

	const next = { items, saved, byUuid, byStable }

	ctx.slots.current = next

	return next
}

function takeOwnChange(ctx: RemoteChangeContext, uuid: string, kind: OwnChangeKind): boolean {
	if (ctx.ownChanges.current.get(uuid) !== kind) {
		return false
	}

	ctx.ownChanges.current.delete(uuid)

	return true
}

// The slot `revision` is a newer version of: by lineage id, or by the uuid it replaced.
function revisedSlot(ctx: RemoteChangeContext, revision: PreviewRevision): number | undefined {
	const slots = slotIndex(ctx)
	const stableUuid = lineageIdOf(revision.item)
	const candidates = [
		stableUuid === undefined ? undefined : slots.byStable.get(stableUuid),
		revision.previousUuid === undefined ? undefined : slots.byUuid.get(revision.previousUuid),
		revision.retiredUuid === undefined ? undefined : slots.byUuid.get(revision.retiredUuid)
	]

	const matched = candidates.find(sourceIndex => {
		const slot = sourceIndex === undefined ? null : displayedOf(ctx, slots.items[sourceIndex])

		return slot !== null && isRevisionOf(slot.displayed, revision, slotLineage(ctx, slot.frozenUuid, slot.displayed))
	})

	return matched ?? toldSlot(ctx, revision)
}

// The version `uuid` is current: what the user kept their edits over it for is not, any more. A version restore puts the
// version's own uuid back, which a slot that moved on meanwhile would else show the outdated answer for.
function forgetKeptOver(ctx: RemoteChangeContext, uuid: string): void {
	for (const [frozenUuid, kept] of ctx.kept.current) {
		if (kept.over === uuid) {
			ctx.kept.current.delete(frozenUuid)
		}
	}
}

// `sourceIndex`: the slot, when the caller already matched it.
function handleRevision(
	ctx: RemoteChangeContext,
	revision: PreviewRevision,
	afterSave: boolean,
	sourceIndex = revisedSlot(ctx, revision)
): void {
	const latest = ctx.latest.current
	const slot = sourceIndex === undefined ? null : displayedOf(ctx, latest.items[sourceIndex])

	// Also when no slot takes it: the one showing that version already needs no telling.
	forgetKeptOver(ctx, revision.item.data.uuid)

	// The version on screen was restored over the one being asked about, which is no longer newer.
	if (revision.previousUuid !== undefined) {
		ctx.setPrompt(prev =>
			prev?.kind === "revised" &&
			prev.theirs.data.uuid === revision.previousUuid &&
			displayedUuid(ctx, prev.frozenUuid) === revision.item.data.uuid
				? null
				: prev
		)
	}

	if (slot === null) {
		return
	}

	learnLineage(ctx, slot, revision)

	const saves = ctx.saves.current.get(slot.frozenUuid)
	// A version the user restored here is shown unannounced; over unsaved edits it still asks, as
	// taking it would drop them.
	const ownRestore = revision.previousUuid !== undefined && takeOwnChange(ctx, revision.previousUuid, "restore")
	const decision = decideRevision({
		current: isOnScreen(latest, slot.frozenUuid),
		dirty: isDirty(),
		saving: saves !== undefined,
		keptOver: ctx.kept.current.get(slot.frozenUuid)?.theirs?.data.uuid,
		revisionUuid: revision.item.data.uuid
	})

	switch (decision.type) {
		case "ignore":
			return
		case "hold":
			// Matched already: once judged again, the lineage it told finds the slot.
			saves?.held.push({ ...revision, repeat: false })

			return
		case "ask":
			ctx.setPrompt({ kind: "revised", frozenUuid: slot.frozenUuid, theirs: revision.item, ...(afterSave ? { afterSave } : {}) })

			return
		case "show":
			latest.commitSaved(slot.frozenUuid, revision.item)

			// A version this tab saved before a reload, met again through a listing restored from disk, is the user's own.
			if (decision.announce && !ownRestore && !isOwnSave(revision.item.data.uuid)) {
				toast(i18n.t("preview:previewUpdatedElsewhere"))
			}

			return
	}
}

// A trash, delete or move of a file the preview shows. The pager drops such a slot itself (or, where the listing keeps
// a moved file's row, gives it the new directory), except the one holding unsaved edits (previewProtectedUuid), and a
// slot whose uuid a save here rotated, which it knows by its frozen uuid only; `hostKnows` false (found gone after a
// reconnect, or held during a save) means it dropped nothing. `editorOpen`: the slot's editor still holds what it held, even if that reads clean (undone,
// or a cell entry on its way into the session), so the slot is not dropped while on screen.
function handleLeaving(ctx: RemoteChangeContext, uuid: string, moved: DriveItem | null, hostKnows: boolean, editorOpen = false): void {
	const latest = ctx.latest.current
	const sourceIndex = slotIndex(ctx).byUuid.get(uuid)
	const slot = sourceIndex === undefined ? null : displayedOf(ctx, latest.items[sourceIndex])

	if (slot === null) {
		return
	}

	const dirty = isDirty()
	const edited = isOnScreen(latest, slot.frozenUuid) && (dirty || editorOpen)
	const saves = ctx.saves.current.get(slot.frozenUuid)

	// Judged once the save settles: a save that lands made a new file there, and one that failed still
	// holds the edits this asks about. Asking now would let a Discard drop the slot under the upload.
	if (edited && saves !== undefined) {
		saves.heldLeaving.push({ uuid, moved })

		return
	}

	const own = takeOwnChange(ctx, uuid, moved === null ? "remove" : "move")

	if (edited) {
		if (moved === null) {
			// The user's own trash or delete removes the slot once it returns (onItemRemoved).
			if (!own && dirty) {
				ctx.setPrompt({ kind: "deleted", frozenUuid: slot.frozenUuid })
			} else if (!own) {
				ctx.kept.current.set(slot.frozenUuid, { over: uuid, theirs: null, gone: true })
			}
		} else {
			// Same uuid, so the editor stays mounted; a save now lands in the new directory.
			latest.commitSaved(slot.frozenUuid, moved)

			if (!own) {
				toast(i18n.t("preview:previewMovedElsewhere"))
			}
		}

		return
	}

	if (moved !== null && latest.keepsMoved) {
		// The slot's own override would hide the pager's patch, and a later save would go to the old directory.
		const next = !hostKnows || ctx.savedRef.current.has(slot.frozenUuid) ? withMovedParent(slot.displayed, moved) : null

		if (next !== null) {
			latest.commitSaved(slot.frozenUuid, next)
		}

		return
	}

	if (!hostKnows || slot.frozenUuid !== uuid) {
		latest.onItemRemoved(slot.frozenUuid)
	}
}

// Answers a question nothing of the user's is at stake in any more, as the change would have been without edits: the
// newer version is shown, and a file that is gone leaves the pager.
function showAsked(ctx: RemoteChangeContext, asked: RemoteChangePrompt): void {
	const latest = ctx.latest.current

	ctx.setPrompt(null)

	if (asked.kind === "deleted") {
		latest.onItemRemoved(asked.frozenUuid)

		return
	}

	latest.commitSaved(asked.frozenUuid, asked.theirs)
	toast(i18n.t("preview:previewUpdatedElsewhere"))
}

// The same for what the user kept their edits over, once those edits went: exported to a copy, discarded, or left behind
// with the slot. Not while edits made since are on screen.
function answerKept(ctx: RemoteChangeContext, frozenUuid: string): void {
	const latest = ctx.latest.current
	const kept = ctx.kept.current.get(frozenUuid)
	const onScreen = isOnScreen(latest, frozenUuid)

	if (kept === undefined || (onScreen && isDirty())) {
		return
	}

	ctx.kept.current.delete(frozenUuid)

	if (displayedUuid(ctx, frozenUuid) !== kept.over) {
		return
	}

	if (kept.gone) {
		latest.onItemRemoved(frozenUuid)
	} else if (kept.theirs !== null) {
		latest.commitSaved(frozenUuid, kept.theirs)

		if (onScreen) {
			toast(i18n.t("preview:previewUpdatedElsewhere"))
		}
	}
}

// Follows a version the user kept their edits over, which no slot shows: it is shown as it stands by then.
function updateKept(ctx: RemoteChangeContext, uuid: string, update: (theirs: DriveItem) => Partial<KeptMine>): void {
	for (const [frozenUuid, kept] of ctx.kept.current) {
		if (kept.theirs?.data.uuid === uuid) {
			ctx.kept.current.set(frozenUuid, { ...kept, ...update(kept.theirs) })
		}
	}
}

// `uuid`, a version the user is asked about, kept their edits over, or will be told of once a save settles, changed
// (moved, renamed): it is asked about and shown as it stands now, and edits kept over it go where it is (ownFileBeside).
function changeTheirs(ctx: RemoteChangeContext, uuid: string, change: (theirs: DriveItem) => DriveItem): void {
	ctx.setPrompt(prev => (prev?.kind === "revised" && prev.theirs.data.uuid === uuid ? { ...prev, theirs: change(prev.theirs) } : prev))

	for (const saves of ctx.saves.current.values()) {
		saves.held = saves.held.map(held => (held.item.data.uuid === uuid ? { ...held, item: change(held.item) } : held))
	}

	updateKept(ctx, uuid, theirs => ({ theirs: change(theirs) }))

	for (const [frozenUuid, kept] of ctx.kept.current) {
		if (kept.theirs?.data.uuid !== uuid || displayedUuid(ctx, frozenUuid) !== kept.over) {
			continue
		}

		const mine = displayedOf(
			ctx,
			ctx.latest.current.items.find(item => item.data.uuid === frozenUuid)
		)?.displayed
		const own = mine === undefined ? undefined : ownFileBeside(mine, kept.theirs, ctx.latest.current.savesUnder)

		// Same uuid, so the editor stays mounted.
		if (own !== undefined && own !== mine) {
			ctx.latest.current.commitSaved(frozenUuid, own)
		}
	}
}

// A rename reaches the pager's frozen items (reconcilePreviewSources), but a slot a save or a newer
// version re-pointed shows its override, which is patched here, or a later save would upload under the
// old name as a new file. The owned-file arm only, like the pager's own patch.
function handleFileMeta(ctx: RemoteChangeContext, uuid: string, meta: FileMeta): void {
	for (const [frozenUuid, item] of ctx.savedRef.current) {
		if (item.type === "file" && item.data.uuid === uuid) {
			ctx.latest.current.commitSaved(frozenUuid, narrowItem({ ...item.data, meta }))
		}
	}

	changeTheirs(ctx, uuid, theirs => (theirs.type === "file" ? narrowItem({ ...theirs.data, meta }) : theirs))
}

// The same for a favorite toggled elsewhere: a slot's own override (a save, a toggle here) would hide the pager's patch.
function handleFavorited(ctx: RemoteChangeContext, uuid: string, favorited: boolean): void {
	for (const [frozenUuid, item] of ctx.savedRef.current) {
		if (item.data.uuid === uuid && item.data.favorited !== favorited) {
			ctx.latest.current.commitSaved(frozenUuid, withFavorited(item, favorited))
		}
	}

	changeTheirs(ctx, uuid, theirs => withFavorited(theirs, favorited))
}

// Where a slot's file is looked up, if anywhere. In My Drive: its directory's listing, after each reconnect
// and while that listing is unverified. Elsewhere: only while unverified, the cached listing of the variant
// that holds it (a flat listing's own, a shared directory's, or the shared root's for a file shared on its
// own), as a preview of that variant may also open from elsewhere (a chat's link). `uuids`: the slot's
// frozen and displayed uuids, either of which that listing may hold.
function lookupListing(
	variant: DriveVariant,
	displayed: DriveItem,
	uuids: readonly string[],
	checked: number | undefined,
	reconnects: number
): DriveListingParams | null {
	if (variant === "drive") {
		const params: DriveListingParams = { variant, uuid: normalizeParentUuid(displayed.data.parent, currentRootUuid()) }
		const unread = !listingRowsVerified(params.variant, params.uuid)

		return (checked ?? (unread ? -1 : 0)) < reconnects ? params : null
	}

	if (checked !== undefined) {
		return null
	}

	const candidates = variant === "sharedIn" || variant === "sharedOut" ? [displayed.data.parent, null] : [null]

	for (const uuid of candidates) {
		if (!listingRowsVerified(variant, uuid) && cachedListing(variant, uuid)?.some(row => uuids.includes(row.data.uuid)) === true) {
			return { variant, uuid }
		}
	}

	return null
}

// The file with edits kept over `theirs`, a newer version of it, in that version's directory and under its name: a save
// goes over the file of that name there, so one under the old name would make a second file, or go over another file that
// has that name in the new directory. Its own name stays where the edits could not be saved under the other (`savesUnder`:
// a rename to another format), which would leave them read-only. One shared on its own as the user's own file (its row
// names no directory, and without versioning the server deletes the version it shows within seconds, so a save could not
// look the directory up, withOwnDirectory), as is one of a shared directory it left or was renamed in.
function ownFileBeside(item: DriveItem, theirs: DriveItem, savesUnder: (item: DriveItem) => boolean): DriveItem {
	if (item.type !== "file" && !isSharedOutFile(item)) {
		return item
	}

	const named = namedAs(item.data.meta, theirs)
	const meta = named === item.data.meta || savesUnder(narrowItem({ ...item.data, meta: named })) ? named : item.data.meta

	// Where it is already.
	if (item.type !== "sharedRootFile" && item.data.parent === theirs.data.parent && meta === item.data.meta) {
		return item
	}

	if (item.type === "file") {
		return narrowItem({ ...item.data, parent: theirs.data.parent, meta })
	}

	if (theirs.type !== "file") {
		return item
	}

	const { uuid, size, region, bucket, timestamp, chunks, canMakeThumbnail } = item.data
	const { stableUUID, parent, favorited } = theirs.data

	return narrowItem({ uuid, size, region, bucket, timestamp, chunks, meta, canMakeThumbnail, stableUUID, parent, favorited })
}

// `meta` under the name `theirs` has; the same object where that is its name, or either name is unknown.
function namedAs(meta: FileMeta, theirs: DriveItem): FileMeta {
	const base = asDirectoryOrFile(theirs)

	if (
		meta.type !== "decoded" ||
		base.type !== "file" ||
		base.data.meta.type !== "decoded" ||
		base.data.meta.data.name === meta.data.name
	) {
		return meta
	}

	return { ...meta, data: { ...meta.data, name: base.data.meta.data.name } }
}

// A shared directory lists its files without stable ids: the file there under the name of one no longer listed is its
// newer version, names being unique in a directory and a save going by that name.
function sharedFileNamed(listing: readonly DriveItem[], name: string): DriveItem | undefined {
	const key = nameCollisionKey(name)

	return listing.find(item => item.type === "sharedFile" && nameCollisionKey(driveItemName(item)) === key)
}

// The user's own file as it stands now, wherever it is; undefined once trashed or deleted.
async function currentFile(displayed: DriveItem): Promise<DriveItem | undefined> {
	const lineage = lineageIdOf(displayed)
	const file = await (lineage === undefined ? sdkApi.getFile(displayed.data.uuid) : sdkApi.getFileByStableUuid(lineage))

	return file === undefined || file.parent === "trash" ? undefined : narrowItem(file)
}

// The file on screen is looked up in the listing it came from when that listing's rows are not yet
// verified (restored from disk at boot, not read since): its row may name a version since replaced, which
// the preview would show, and an edit overwrite. In My Drive it is also looked up after a socket drop, once
// per reconnect: a newer version, a rename, or its absence (trashed or moved away meanwhile) is answered as
// the missed event would have been; where a moved file keeps its slot, one request for the file tells which. A slot off screen is looked up when it comes on screen. The lookup joins
// the read under way (the listing's mount read, a reconnect's re-read) or reuses its result. Elsewhere a
// row's absence proves nothing (a recent ages out, a file shared on its own is no longer shared), and a
// listing that rereads on every mount and focus needs no lookup once read.
async function checkCurrentSlot(ctx: RemoteChangeContext): Promise<void> {
	const latest = ctx.latest.current
	const slot = displayedOf(ctx, latest.items[latest.index])
	const reconnects = ctx.reconnects.current

	if (slot === null) {
		return
	}

	const myDrive = latest.variant === "drive"
	const checked = ctx.checkedAt.current.get(slot.frozenUuid)
	const source = lookupListing(latest.variant, slot.displayed, [slot.frozenUuid, slot.displayed.data.uuid], checked, reconnects)

	// Outside My Drive nothing reopens a slot's lookup, so one found needless is not weighed again.
	if (source !== null || !myDrive) {
		ctx.checkedAt.current.set(slot.frozenUuid, reconnects)
	}

	const displayed = slot.displayed

	if (source === null || asDirectoryOrFile(displayed).type !== "file") {
		return
	}

	const uuid = displayed.data.uuid
	const stableUuid = displayed.type === "file" || displayed.type === "sharedFile" ? displayed.data.stableUUID : undefined
	let listing: DriveItem[]

	try {
		listing = await queryNow(driveListingQueryOptions(source.variant, source.uuid))
	} catch (e) {
		log.warn("preview", "looking the file on screen up in its listing failed", e)

		return
	}

	// An event may have moved the slot on meanwhile; that one is newer than this listing.
	if (displayedUuid(ctx, slot.frozenUuid) !== uuid) {
		return
	}

	let found =
		listing.find(
			item =>
				item.data.uuid === uuid ||
				(stableUuid !== undefined && (item.type === "file" || item.type === "sharedFile") && item.data.stableUUID === stableUuid)
		) ?? (displayed.type === "sharedFile" && source.uuid !== null ? sharedFileNamed(listing, driveItemName(displayed)) : undefined)

	let movedAway = false

	if (found === undefined && myDrive && latest.keepsMoved) {
		try {
			found = await currentFile(displayed)
		} catch (e) {
			log.warn("preview", "looking up where the file on screen went failed", e)

			return
		}

		const shown = displayedOf(
			ctx,
			ctx.latest.current.items.find(item => item.data.uuid === slot.frozenUuid)
		)

		if (shown?.displayed.data.uuid !== uuid) {
			return
		}

		// Not when its event arrived meanwhile.
		movedAway = found !== undefined && found.data.parent !== shown.displayed.data.parent
	}

	if (found === undefined) {
		if (myDrive) {
			handleLeaving(ctx, uuid, null, false)
		}

		return
	}

	const foundFile = asDirectoryOrFile(found)

	if (found.data.uuid !== uuid) {
		const current = found

		// One the edits were kept over already, moved or renamed meanwhile.
		if (current.type === "file") {
			changeTheirs(ctx, current.data.uuid, () => current)
		}

		handleRevision(ctx, { item: found, retiredUuid: uuid }, false, slotIndex(ctx).byUuid.get(uuid))

		return
	}

	forgetKeptOver(ctx, uuid)

	if (movedAway) {
		handleLeaving(ctx, uuid, found, false)
	}

	if (foundFile.type === "file" && driveItemName(found) !== driveItemName(displayed)) {
		// Reaches the pager and this overlay's overrides alike.
		emitPreviewFileMetaChanged(uuid, foundFile.data.meta)
	}
}

function handleEvent(ctx: RemoteChangeContext, event: PreviewReconcileEvent): void {
	switch (event.type) {
		case "revised":
			handleRevision(ctx, event.revision, false)

			break
		case "removed":
			handleLeaving(ctx, event.uuid, null, true)
			updateKept(ctx, event.uuid, () => ({ gone: true }))

			break
		case "moved":
			handleLeaving(ctx, event.item.data.uuid, event.item, true)
			changeTheirs(ctx, event.item.data.uuid, () => event.item)

			break
		case "restored":
			// The file whose deletion is being asked about, or held until a save settles, is back.
			for (const saves of ctx.saves.current.values()) {
				saves.heldLeaving = saves.heldLeaving.filter(held => held.moved !== null || held.uuid !== event.uuid)
			}

			for (const [frozenUuid, kept] of ctx.kept.current) {
				if (kept.theirs === null && kept.over === event.uuid) {
					ctx.kept.current.delete(frozenUuid)
				}
			}

			updateKept(ctx, event.uuid, () => ({ gone: false }))

			ctx.setPrompt(prev => (prev?.kind === "deleted" && displayedUuid(ctx, prev.frozenUuid) === event.uuid ? null : prev))

			break
		case "resync":
			ctx.reconnects.current++
			void checkCurrentSlot(ctx)

			break
		case "fileMeta":
			handleFileMeta(ctx, event.uuid, event.meta)

			break
		case "folderMeta":
			break
		case "favorited":
			handleFavorited(ctx, event.uuid, event.favorited)

			break
	}
}

// The file with its directory (withOwnDirectory) and a free name there for a new file holding its edits: `original` when
// `deleted` and nothing took it meanwhile, else a conflicted copy's. The directory's names are read once (its cached
// listing when current), every candidate answered from them.
async function freeNameBeside(
	item: DriveItem,
	original: string,
	deleted: boolean,
	t: TFunction<"preview">
): Promise<{ item: DriveItem; name: string }> {
	const own = await withOwnDirectory(item)

	if (own === undefined) {
		throw new Error(`${PARENT_NOT_FOUND_PREFIX}${item.data.uuid}`)
	}

	const names = await takenNamesInDirectory(normalizeParentUuid(own.data.parent, currentRootUuid()))
	const taken = (candidate: string) => Promise.resolve(names.has(nameCollisionKey(candidate)))
	const name =
		deleted && !(await taken(original))
			? original
			: await conflictCopyName(original, new Date(), args => t("previewConflictCopyName", args), taken)

	return { item: own, name }
}

// The upload behind the hook's saveMineAsNewFile; null when there was nothing to write or the upload
// failed (either already told). Module scope: the React Compiler cannot lower an await inside a
// conditional expression, and would skip the whole hook. `bytes`: a copy of what was uploaded (the upload
// hands its buffer to the SDK worker), kept only where the preview goes on to show the new file. A deck's
// edits are a save its session streams to the upload (never bytes here): its copy opens anew from the drive.
async function writeAsNewFile(
	asked: RemoteChangePrompt,
	item: DriveItem,
	readEdits: () => Promise<PreviewEdits | null>,
	savesUnder: (item: DriveItem) => boolean,
	t: TFunction<"preview">
): Promise<{ item: DriveItem; name: string; bytes: Uint8Array | null } | null> {
	const content = await readEdits()
	const base = asDirectoryOrFile(item)

	// Not offered without a save source; never silent if it gets here anyway.
	if (content === null || base.type !== "file") {
		if (content !== null && "kind" in content && content.kind === "port") {
			await releaseDeckSave(content)
		}

		toast.error(t("previewSaveAsNewFileFailed"))

		return null
	}

	const bytes = asked.kind === "deleted" && !("kind" in content) ? content.slice() : null
	// An image written in another format than the original's is named for it, and typed by that name.
	const extension = "kind" in content && content.kind === "blob" ? content.extension : null

	const rootUuid = currentRootUuid()
	const original = extension === null ? driveItemName(base) : withExtension(driveItemName(base), extension)
	let own: DriveItem
	let name: string

	// A deck's session already writes: a failed read releases it before the failure is told.
	try {
		const beside = await freeNameBeside(
			asked.kind === "revised" ? ownFileBeside(item, asked.theirs, savesUnder) : item,
			original,
			asked.kind === "deleted",
			t
		)

		own = beside.item
		name = beside.name
	} catch (e) {
		if ("kind" in content && content.kind === "port") {
			await releaseDeckSave(content)
		}

		throw e
	}

	const outcome = !("kind" in content)
		? await uploadCopy(own, content, name, rootUuid)
		: content.kind === "port"
			? await uploadDeckCopy(own, content, name, rootUuid)
			: await uploadCopy(own, { blob: content.blob }, name, rootUuid, {
					times: editedSaveTimes(item, Date.now()),
					...(extension === null ? {} : { mime: "" })
				})

	if (outcome.status === "error") {
		if (outcome.dto !== null) {
			toast.error(errorLabel(outcome.dto))
		} else {
			toast.error(t("previewSaveAsNewFileFailed"))
		}

		return null
	}

	return { item: outcome.item, name, bytes }
}

// A deck's save that will not be uploaded: its session's writer, waiting for a pull with no timeout, is aborted (a bare
// close() tells it nothing, and every later save of the deck would wait behind it), and a file it wrote anyway is let go.
async function releaseDeckSave(edits: PresentationSaveEdits): Promise<void> {
	abortSavePort(edits.port, "cancelled")

	const result = await edits.result.catch(() => null)

	if (result?.kind === "written") {
		await edits.abandon?.()
	}
}

// "photo.heic" → "photo.jpg".
function withExtension(name: string, extension: string): string {
	return `${fileStem(name)}.${extension}`
}

type CopyOutcome = { status: "success"; item: DriveItem } | { status: "error"; dto: ErrorDTO | null }

// `extra`: an edited image's times, and "" as its mime when its format is not the original's.
async function uploadCopy(
	item: DriveItem,
	content: PreviewSaveContent,
	name: string,
	rootUuid: string,
	extra?: { times?: { created: bigint; modified: bigint }; mime?: string }
): Promise<CopyOutcome> {
	return await runPreviewSave(
		{
			uploadFileBytes: (parentUuid, data, fileName, mime, options) =>
				sdkApi.uploadFileBytes(parentUuid, data, fileName, mime, options),
			uploadFileFromPort: (parentUuid, port, fileName, mime, options) =>
				sdkApi.uploadFileFromPort(parentUuid, fileName, mime, port, options),
			uploadFileBlob: (parentUuid, blob, fileName, mime, options) =>
				sdkApi.uploadFileFromBlob(parentUuid, blob, fileName, mime, options),
			patchListing: driveListingQueryUpdate,
			rootUuid
		},
		{ item, content, asNewFile: name, ...extra }
	)
}

// A deck's copy: the session writes its whole package (the edits on the file as it opened) to the upload, opened
// only once the session says it writes. The session is not moved onto the copy: the preview reopens on whichever
// file it shows next, and the session closes with the editor that held it.
async function uploadDeckCopy(item: DriveItem, edits: PresentationSaveEdits, name: string, rootUuid: string): Promise<CopyOutcome> {
	const writes = await Promise.race([
		edits.announced,
		edits.result.then(
			() => false,
			() => false
		)
	])

	if (!writes) {
		edits.port.close()
		await edits.result.catch(() => undefined)

		return { status: "error", dto: null }
	}

	const [outcome, result] = await Promise.all([
		uploadCopy(item, { port: edits.port }, name, rootUuid),
		edits.result.catch((e: unknown) => {
			log.error("preview", "the presentation copy failed", e)

			return { kind: "refused" as const }
		})
	])

	// Made a copy, never the new version: a session holding the written file until commit lets it go.
	if (result.kind === "written") {
		await edits.abandon?.()
	}

	if (outcome.status === "error") {
		return outcome
	}

	return result.kind === "written" ? outcome : { status: "error", dto: null }
}

// Keeps an open preview on the latest version of its files, and asks before that would lose unsaved
// edits (the rules are @filen/shared's remoteChange.ts). The overlay reports its own saves (saveStarted /
// saveSettled), so a save from this editor never reads as someone else's.
export function usePreviewRemoteChanges({
	variant,
	keepsMoved,
	items,
	index,
	savedRef,
	commitSaved,
	contentRef,
	readEdits,
	savesUnder,
	onItemRemoved
}: UsePreviewRemoteChangesParams) {
	const { t } = useTranslation("preview")
	const cacheScope = usePreviewCacheScope()
	const [prompt, setPromptState] = useState<RemoteChangePrompt | null>(null)
	const promptRef = useRef<RemoteChangePrompt | null>(null)
	const [pending, setPending] = useState(false)
	// The same, for a second click landing before the render that disables the button.
	const pendingRef = useRef(false)
	// The edits went (editsGone) while they were being written as a new file.
	const goneRef = useRef(false)
	const kept = useRef(new Map<string, KeptMine>())
	const saves = useRef(new Map<string, SlotSaves>())
	// The slot of the save on screen (a save started without a slot), which runs one at a time.
	const savingSlot = useRef<string | null>(null)
	const ownChanges = useRef(new Map<string, OwnChangeKind>())
	const slots = useRef<SlotIndex | null>(null)
	const lineages = useRef(new Map<string, string>())
	const toldVersions = useRef(new Map<string, string>())
	const reconnects = useRef(0)
	const checkedAt = useRef(new Map<string, number>())
	const latest = useRef<OverlaySnapshot>({ variant, keepsMoved, items, index, commitSaved, savesUnder, onItemRemoved })
	const [ctx] = useState<RemoteChangeContext>(() => ({
		latest,
		savedRef,
		slots,
		lineages,
		toldVersions,
		kept,
		saves,
		ownChanges,
		reconnects,
		checkedAt,
		promptRef,
		setPrompt: action => {
			const next = typeof action === "function" ? action(promptRef.current) : action

			promptRef.current = next
			setPromptState(next)
		}
	}))
	const setPrompt = ctx.setPrompt

	useEffect(() => {
		latest.current = { variant, keepsMoved, items, index, commitSaved, savesUnder, onItemRemoved }
	})

	// A prompt belongs to the slot it asks about. One left behind when that slot went (the user's own
	// trash racing its echo, say) is dropped, never shown over the next file, whose buffer it cannot save.
	const currentFrozenUuid = items[index]?.data.uuid ?? null

	if (prompt !== null && prompt.frozenUuid !== currentFrozenUuid) {
		setPrompt(null)
	}

	useEffect(() => {
		const unsubscribe = subscribePreviewReconcile(event => {
			handleEvent(ctx, event)
		})
		// A question asked right after a save of a spreadsheet, whose edits during that save then turned
		// out saved too: nothing of the user's is at stake, so the newer version is shown instead. No other
		// question goes with the bit: a cell entry reads clean from the moment the question takes its focus
		// until the session has it.
		const unsubscribeDirty = usePreviewUnsavedGuardStore.subscribe((state, prev) => {
			const asked = ctx.promptRef.current

			if (prev.dirty && !state.dirty && asked?.kind === "revised" && asked.afterSave === true) {
				showAsked(ctx, asked)
			}
		})

		replayUnlandedPreviewEvents()

		return () => {
			unsubscribe()
			unsubscribeDirty()
		}
	}, [ctx])

	// A slot that comes on screen after a reconnect it missed is looked up then. Declared after the
	// effect that updates `latest`, so it reads this render's slot.
	useEffect(() => {
		if (currentFrozenUuid !== null) {
			void checkCurrentSlot(ctx)
		}
	}, [ctx, currentFrozenUuid])

	// What the user kept their edits over is applied once they step away from the slot (with unsaved edits, only through
	// the discard prompt), after the render that steps, so the pager keeps the slot the user went to: a gone file leaves
	// the pager, a newer version is shown when they come back. Never while it stays on screen with its editor: an undo
	// back to the saved text reads as clean too, and must not drop the slot and its redo history. Under a save still in
	// flight it waits for that save's end.
	useEffect(() => {
		for (const frozenUuid of [...kept.current.keys()]) {
			if (frozenUuid === currentFrozenUuid) {
				continue
			}

			const running = saves.current.get(frozenUuid)

			if (running === undefined) {
				answerKept(ctx, frozenUuid)
			} else {
				running.editsGone = true
			}
		}
	}, [ctx, currentFrozenUuid])

	// Every saveStarted is matched by exactly one saveSettled for the same slot (frozen uuid). Without one, both are the
	// save of the slot on screen as it started.
	function saveStarted(frozenUuid?: string): void {
		if (frozenUuid === undefined) {
			savingSlot.current = currentFrozenUuid
		}

		const slot = frozenUuid ?? currentFrozenUuid

		if (slot === null) {
			return
		}

		const running = saves.current.get(slot)

		if (running === undefined) {
			saves.current.set(slot, { inFlight: 1, landed: [], held: [], heldLeaving: [], editsGone: false })
		} else {
			running.inFlight++
		}
	}

	// `savedItem` is what the save made, null when it made no version of the slot's file (it failed, or wrote a copy).
	// Call it after the overlay has shown `savedItem` (and cleared its dirty bit, where the save left nothing unsaved),
	// so what arrived during the save is judged against both. What arrived about the slot's file is held until its last
	// save in flight settles.
	function saveSettled(savedItem: DriveItem | null, frozenUuid?: string): void {
		if (savedItem !== null) {
			recordOwnSave(savedItem.data.uuid)
		}

		const slot = frozenUuid ?? savingSlot.current
		const running = slot === null ? undefined : saves.current.get(slot)

		if (slot === null || running === undefined) {
			return
		}

		running.inFlight--

		if (savedItem !== null) {
			running.landed.push(savedItem)
		}

		if (running.inFlight > 0) {
			return
		}

		saves.current.delete(slot)

		const settled = settleHeldAcrossSaves(running.held, running.landed)

		if (settled.replaced) {
			toast(t("previewSaveReplacedNewer"))
		}

		for (const revision of settled.newer) {
			handleRevision(ctx, revision, running.landed.length > 0)
		}

		// Against the saved version these no longer match a slot: the file they name is not what it shows.
		for (const event of running.heldLeaving) {
			handleLeaving(ctx, event.uuid, event.moved, false, !running.editsGone)
		}

		if (running.editsGone) {
			answerKept(ctx, slot)
		}
	}

	// The edits on screen went with their editor: exported to a copy, or discarded. A question about them is answered,
	// unless they are being written as a new file from it, which answers it as it ends, and what they were kept over is
	// applied. What a save still in flight holds is judged without them, and what they were kept over waits for its end.
	function editsGone(): void {
		const asked = promptRef.current
		const { items: shown, index: at } = latest.current
		const slot = shown[at]?.data.uuid ?? ""
		const running = saves.current.get(slot)

		if (running !== undefined) {
			running.editsGone = true
		}

		if (asked === null) {
			if (running === undefined) {
				answerKept(ctx, slot)
			}

			return
		}

		if (pendingRef.current) {
			goneRef.current = true

			return
		}

		showAsked(ctx, asked)
	}

	function slotItem(frozenUuid: string): DriveItem | undefined {
		const item = items.find(candidate => candidate.data.uuid === frozenUuid)

		return item === undefined ? undefined : (savedRef.current.get(frozenUuid) ?? item)
	}

	function keepOnScreen(asked: RemoteChangePrompt | null): void {
		if (asked !== null) {
			kept.current.set(asked.frozenUuid, {
				over: displayedUuid(ctx, asked.frozenUuid),
				theirs: asked.kind === "revised" ? asked.theirs : null,
				gone: asked.kind === "deleted"
			})

			const mine = slotItem(asked.frozenUuid)
			const own = mine === undefined || asked.kind === "deleted" ? mine : ownFileBeside(mine, asked.theirs, savesUnder)

			// Same uuid, so the editor stays mounted.
			if (own !== undefined && own !== mine) {
				commitSaved(asked.frozenUuid, own)
			}
		}

		setPrompt(null)
	}

	function keepMine(): void {
		keepOnScreen(prompt)
	}

	function loadTheirs(): void {
		if (prompt?.kind !== "revised") {
			return
		}

		setPrompt(null)
		dropPreviewBuffer(contentRef)
		commitSaved(prompt.frozenUuid, prompt.theirs)
	}

	function discardMine(): void {
		if (prompt?.kind !== "deleted") {
			return
		}

		setPrompt(null)
		dropPreviewBuffer(contentRef)
		onItemRemoved(prompt.frozenUuid)
	}

	// Where a save of the slot goes once its deleted file was kept on screen (an editor refused to write the new file asked
	// for): a new file in its directory, as saveMineAsNewFile's, or why there is none. Never onto the file's own name, which
	// another file may have taken since: that upload would become its new version. Null for any other slot.
	function newFileForGone(frozenUuid: string, item: DriveItem): Promise<{ item: DriveItem; name: string } | { dto: ErrorDTO }> | null {
		const mine = kept.current.get(frozenUuid)

		return mine?.gone === true && mine.over === item.data.uuid
			? freeNameBeside(item, driveItemName(item), true, t).catch((e: unknown) => {
					log.error("preview", "naming a new file for a deleted file's edits failed", e)

					return { dto: asErrorDTO(e) }
				})
			: null
	}

	// Writes the unsaved edits beside the file as a new one: a conflicted copy when the file moved on to
	// another version (which the preview then shows), or the file's own name again when it was deleted and
	// that name is free (the preview then shows the new file).
	async function saveMineAsNewFile(): Promise<void> {
		const asked = prompt
		const item = asked === null ? undefined : slotItem(asked.frozenUuid)

		if (asked === null || item === undefined || pendingRef.current) {
			return
		}

		// Before anything is awaited: reading a spreadsheet's edits takes a while.
		pendingRef.current = true
		setPending(true)

		const outcome = await writeAsNewFile(asked, item, readEdits, savesUnder, t).catch((e: unknown) => {
			// An editor refused to write its edits (text its encoding cannot hold): its reason, not a failure.
			if (e instanceof SaveRefusedError) {
				if (!e.silent) {
					toast.error(t(e.messageKey))
				}

				const shown = promptRef.current

				// What the reason asks for is done in the editor: the question about a deleted file has no answer that leads
				// back to it (one about a newer version has Keep mine), so the edits are kept on screen as they are.
				if (shown?.kind === "deleted" && shown.frozenUuid === asked.frozenUuid) {
					keepOnScreen(shown)
				}

				return null
			}

			log.error("preview", "saving unsaved edits as a new file failed", e)
			toast.error(t("previewSaveAsNewFileFailed"))

			return null
		})

		const gone = goneRef.current

		pendingRef.current = false
		goneRef.current = false
		setPending(false)

		if (outcome === null) {
			if (gone) {
				editsGone()
			}

			return
		}

		// The newest question about the slot, as a revision may have arrived during the upload.
		const newest = promptRef.current?.frozenUuid === asked.frozenUuid ? promptRef.current : asked

		setPrompt(null)
		dropPreviewBuffer(contentRef)

		if (newest.kind === "revised") {
			commitSaved(asked.frozenUuid, newest.theirs)
		} else {
			// The preview reopens on the new file without downloading what it just uploaded.
			if (outcome.bytes !== null) {
				const bytes = outcome.bytes

				void loadPreviewBytes(cacheScope, outcome.item.data.uuid, bytes.byteLength, () => Promise.resolve(bytes))
			}

			commitSaved(asked.frozenUuid, outcome.item)
		}

		toast.success(t("previewSavedAsNewFile", { name: outcome.name }))
	}

	// Around the overlay's own trash, delete, move or version restore of the file on screen (its displayed
	// uuid). The mark is taken by that change's echo, or dropped by the caller when nothing changed.
	function expectOwnChange(uuid: string, kind: OwnChangeKind): void {
		ownChanges.current.set(uuid, kind)
	}

	function forgetOwnChange(uuid: string): void {
		ownChanges.current.delete(uuid)
	}

	return {
		prompt,
		pending,
		saveStarted,
		saveSettled,
		editsGone,
		keepMine,
		loadTheirs,
		discardMine,
		saveMineAsNewFile,
		newFileForGone,
		expectOwnChange,
		forgetOwnChange
	}
}
