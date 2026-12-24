import { isDeepStrictEqual } from "node:util"
import type * as Napi from "@filen/sdk-rs"
import type { DesktopOfflineUuids, DesktopTransferError } from "@filen/shared/desktop"
import {
	classifyParentLookup,
	filesByNameKey,
	isGoneListingErrorKind,
	isGoneOrTrashed,
	isListingDegraded,
	isNetworkClassErrorKind,
	isTlsVerificationErrorKind,
	sharedRootFilesByNameKey,
	shareIdentityFromRole,
	vanishedFileVerdict
} from "@filen/shared/offlineRules"
import { classifyTransfer, errorKindName, isCancelled } from "../transferErrors.ts"
import type { OfflineDb, OfflineEntryRow, OfflineItemRow } from "./db.ts"
import { contextDir, contextSharer, listingRows, rootDirRow, sharerContext, standaloneRow, storedOwnDir } from "./entries.ts"
import { decodedFileMeta, napiTime, parentUuidOf } from "./events.ts"
import type { OfflineFeed } from "./feed.ts"
import type { OfflineFiles } from "./files.ts"
import type { OfflineDownloadClient, OfflineListClient, OfflineSdk } from "./sdk.ts"

// Keeping marked items current: listings on the sync client, applied to SQLite, downloads on the transfers client one
// file at a time. Identity is the uuid (@filen/shared/offlineRules); nothing is deleted on a degraded listing, an
// undecryptable entry or a failure that is not a certain "gone".

export interface ReconcileDeps {
	db: OfflineDb
	sync: OfflineListClient
	transfers: OfflineDownloadClient
	files: OfflineFiles
	feed: OfflineFeed
	sdk: OfflineSdk
	signal: AbortSignal
	log: { info(message: string): void; warn(message: string): void }
	onAuthFailed(): void
}

export type ReconcileOutcome = "done" | "offline"

type Failure =
	| { kind: "offline" }
	| { kind: "cancelled" }
	// The directory is gone or no longer readable by this account (a listing only).
	| { kind: "gone" }
	| { kind: "stop"; error: DesktopTransferError }
	| { kind: "failed"; error: DesktopTransferError }

type Called<T> = { ok: true; value: T } | { ok: false; failure: Failure }

interface Pass {
	deps: ReconcileDeps
	future: Napi.ManagedFuture
}

// A listed tree whose rows and downloads are applied; what it judged gone is deleted once the pass settles.
interface Listed {
	root: string
	vanished: string[]
	error: DesktopTransferError | null
}

function emptyUuids(): DesktopOfflineUuids {
	return { files: [], directories: [], roots: [] }
}

function describe(error: DesktopTransferError): string {
	return `${error.code}${error.kind === undefined ? "" : ` (${error.kind})`}`
}

function sameEntry(a: OfflineEntryRow, b: OfflineEntryRow): boolean {
	return (
		a.root === b.root &&
		a.parent === b.parent &&
		a.kind === b.kind &&
		a.name === b.name &&
		a.nameKey === b.nameKey &&
		a.path === b.path &&
		a.size === b.size &&
		a.mime === b.mime &&
		a.lastModified === b.lastModified &&
		a.created === b.created &&
		a.timestamp === b.timestamp &&
		a.color === b.color &&
		a.stableUuid === b.stableUuid
	)
}

function nameOf(entry: OfflineEntryRow): string | null {
	return entry.name === "" ? null : entry.name
}

function isSharedRootTarget(target: Napi.AnyDirWithContext): boolean {
	return target.tag === "Shared" && target.inner[0].dir.tag === "Root"
}

function judge(deps: ReconcileDeps, error: unknown, listing: boolean): Failure {
	if (deps.signal.aborted) {
		return { kind: "cancelled" }
	}

	const kind = errorKindName(deps.sdk, error)

	if (kind === "Cancelled" || isCancelled(deps.sdk, error)) {
		return { kind: "cancelled" }
	}

	if (isNetworkClassErrorKind(kind) || isTlsVerificationErrorKind(kind)) {
		return { kind: "offline" }
	}

	if (listing && isGoneListingErrorKind(kind)) {
		return { kind: "gone" }
	}

	const classified = classifyTransfer(deps.sdk, error)

	if (classified.code === "unauthenticated") {
		deps.onAuthFailed()
	}

	return classified.code === "localFull" || classified.code === "storageFull"
		? { kind: "stop", error: classified }
		: { kind: "failed", error: classified }
}

async function call<T>(deps: ReconcileDeps, work: () => Promise<T>, listing = true): Promise<Called<T>> {
	try {
		return { ok: true, value: await work() }
	} catch (error) {
		return { ok: false, failure: judge(deps, error, listing) }
	}
}

// One pass's SDK abort, tied to the job's signal.
async function withPass(deps: ReconcileDeps, work: (pass: Pass) => Promise<ReconcileOutcome>): Promise<ReconcileOutcome> {
	if (deps.signal.aborted) {
		return "done"
	}

	const controller = new deps.sdk.ManagedAbortController()
	const abort = (): void => controller.abort()

	deps.signal.addEventListener("abort", abort)

	try {
		return await work({ deps, future: { abortSignal: controller.signal(), pauseSignal: undefined, interactive: undefined } })
	} finally {
		deps.signal.removeEventListener("abort", abort)
	}
}

function itemError(deps: ReconcileDeps, uuid: string, error: DesktopTransferError): void {
	const { db, feed, log } = deps

	log.warn(`offline: ${uuid} failed: ${describe(error)}`)

	const before = db.item(uuid)

	if (before === undefined) {
		return
	}

	db.setItemState(uuid, "error", error)

	// Read back, so both errors went through the store: the same failure again changes nothing.
	if (!isDeepStrictEqual(before, db.item(uuid))) {
		feed.touched()
	}
}

// Deletes the items with every row and copy they hold.
async function removeItems(deps: ReconcileDeps, uuids: readonly string[]): Promise<void> {
	const { db } = deps
	const removed = emptyUuids()
	const copies: string[] = []

	db.transaction(() => {
		for (const uuid of uuids) {
			if (db.item(uuid) === undefined) {
				continue
			}

			for (const entry of db.treeEntries(uuid).values()) {
				if (entry.kind === "directory") {
					removed.directories.push(entry.uuid)
				} else {
					copies.push(entry.uuid)

					if (entry.present) {
						removed.files.push(entry.uuid)
					}
				}
			}

			removed.roots.push(uuid)
			db.deleteItem(uuid)
		}
	})

	if (removed.roots.length === 0) {
		return
	}

	deps.log.info(`offline: ${removed.roots.join(", ")} removed (gone remotely)`)
	// The feed tells SQLite, which changed already, whether the copies go or not.
	deps.feed.removed(removed)
	await deps.files.remove(copies)
}

// files/<uuid>.part on the transfers client, then under its uuid; null once stored. A copy already of the size is kept.
async function download(pass: Pass, file: Napi.AnyFile, uuid: string, size: number): Promise<Failure | null> {
	const { deps } = pass

	if (await deps.files.holds(uuid, size)) {
		return null
	}

	try {
		await deps.transfers.downloadFileToPath(file, deps.files.partPath(uuid), undefined, pass.future)

		if (deps.signal.aborted) {
			await deps.files.removePart(uuid)

			return { kind: "cancelled" }
		}

		await deps.files.commit(uuid, size)

		return null
	} catch (error) {
		await deps.files.removePart(uuid)

		return judge(deps, error, false)
	}
}

// A failed lookup or listing of a tree: "offline", or nothing more this pass (removed, cancelled, the item's error).
async function failedTree(deps: ReconcileDeps, root: string, failure: Failure, goneRemoves: boolean): Promise<"offline" | "skip"> {
	switch (failure.kind) {
		case "offline":
			return "offline"
		case "cancelled":
			return "skip"
		case "gone":
			if (goneRemoves) {
				await removeItems(deps, [root])
			} else {
				itemError(deps, root, { code: "unknown", kind: "FolderNotFound" })
			}

			return "skip"
		case "stop":
		case "failed":
			itemError(deps, root, failure.error)

			return "skip"
	}
}

// The root's decoded metadata on its item and root entry; undecryptable metadata keeps both.
function updateRoot(deps: ReconcileDeps, item: OfflineItemRow, entry: OfflineEntryRow, dir: Napi.Dir): void {
	const { db } = deps
	const row = rootDirRow(dir)

	if (row === null) {
		return
	}

	const next: OfflineEntryRow = { ...row, present: entry.present }
	let changed = false

	db.transaction(() => {
		if (db.item(item.uuid) === undefined) {
			return
		}

		if (!sameEntry(entry, next)) {
			db.upsertEntries([next])
			changed = true
		}

		if (item.name !== next.name || item.parentUuid !== next.parent) {
			db.putItem({ ...item, name: next.name, parentUuid: next.parent })
			changed = true
		}
	})

	if (changed) {
		deps.feed.touched()
	}
}

// The listing target of a tree, after the root (and an own root's parent) checks of a full pass.
async function treeTarget(
	pass: Pass,
	item: OfflineItemRow,
	entry: OfflineEntryRow,
	full: boolean,
	sharedRoot: Napi.SharedRootDirsAndFiles | null
): Promise<Napi.AnyDirWithContext | "offline" | "skip"> {
	const { deps } = pass
	const { sync, signal } = deps
	const root = item.uuid

	if (item.scope === "shared") {
		if (item.context === null) {
			return "skip"
		}

		const target = contextDir(item.context)

		// A shared root's revocation is certain only from the shared-with-me root listing.
		if (isSharedRootTarget(target) && (sharedRoot !== null || full)) {
			let listed = sharedRoot

			if (listed === null) {
				const result = await call(deps, () => sync.listInSharedRoot({ signal }))

				if (!result.ok) {
					return failedTree(deps, root, result.failure, false)
				}

				listed = result.value
			}

			if (!listed.dirs.some(dir => dir.inner.uuid === root)) {
				await removeItems(deps, [root])

				return "skip"
			}
		}

		return target
	}

	if (!full) {
		return storedOwnDir(entry)
	}

	const found = await call(deps, () => sync.getDirOptional(root, { signal }))

	if (!found.ok) {
		return failedTree(deps, root, found.failure, true)
	}

	if (isGoneOrTrashed(found.value)) {
		await removeItems(deps, [root])

		return "skip"
	}

	const dir = found.value

	updateRoot(deps, item, entry, dir)

	const parent = parentUuidOf(dir.parent)

	if (parent !== null && parent !== sync.root().uuid) {
		const above = await call(deps, () => sync.getDirOptional(parent, { signal }))

		if (!above.ok) {
			return failedTree(deps, root, above.failure, false)
		}

		if (classifyParentLookup(above.value, false) === "trashContained") {
			await removeItems(deps, [root])

			return "skip"
		}
	}

	return { tag: "Normal", inner: [{ tag: "Dir", inner: [dir] }] }
}

// Lists one tree and applies it: changed rows (re-rooting what another tree held, absorbing marked items found in
// it), then the downloads. What is gone is judged here and deleted in settleTree.
async function listTree(
	pass: Pass,
	root: string,
	full: boolean,
	sharedRoot: Napi.SharedRootDirsAndFiles | null
): Promise<Listed | "offline" | "skip"> {
	const { deps } = pass
	const { db, sync, feed, signal } = deps
	const item = db.item(root)
	const rootEntry = db.entry(root)

	if (item === undefined || item.kind !== "directory" || rootEntry === undefined) {
		return "skip"
	}

	const target = await treeTarget(pass, item, rootEntry, full, sharedRoot)

	if (target === "offline" || target === "skip" || signal.aborted) {
		return target === "offline" ? "offline" : "skip"
	}

	let scanErrors = 0
	const result = await call(deps, () =>
		sync.listDirRecursiveWithPaths(
			target,
			undefined,
			{
				onErrors: errors => {
					scanErrors += errors.length
				}
			},
			{ signal }
		)
	)

	if (!result.ok) {
		return failedTree(deps, root, result.failure, true)
	}

	if (signal.aborted) {
		return "skip"
	}

	const { dirs, files: listedFiles, uuids } = listingRows(root, result.value)
	let unreadable = 0

	for (const listed of listedFiles) {
		if (listed.row === null) {
			unreadable += 1
		}
	}

	const degraded = isListingDegraded({ scanErrors, unreadableListedFiles: unreadable })

	if (degraded) {
		deps.log.info(`offline: ${root}: ${String(scanErrors)} entries not listed, ${String(unreadable)} unreadable; nothing deleted`)
	}

	const stored = db.treeEntries(root)
	const changed: OfflineEntryRow[] = []
	const added = emptyUuids()
	// Marked items listed here, with their path in this tree.
	const absorbed = new Map<string, string>()
	// Other trees entries were re-rooted from (moved into this one).
	const moved = new Set<string>()
	const pending: { row: OfflineEntryRow; file: Napi.File }[] = []
	const fileRows: OfflineEntryRow[] = []

	const take = (row: OfflineEntryRow): void => {
		const prev = stored.get(row.uuid) ?? db.entry(row.uuid)

		row.present = prev?.present ?? false

		if (prev === undefined) {
			if (row.kind === "directory") {
				added.directories.push(row.uuid)
			}
		} else if (prev.root !== root && prev.root === prev.uuid) {
			absorbed.set(prev.uuid, row.path)
		} else if (prev.root !== root) {
			moved.add(prev.root)
		}

		if (prev === undefined || !sameEntry(prev, row)) {
			changed.push(row)
		}
	}

	for (const row of dirs) {
		take(row)
	}

	for (const { file, row } of listedFiles) {
		if (row !== null) {
			take(row)
			fileRows.push(row)

			if (!row.present) {
				pending.push({ row, file })
			}
		}
	}

	const applied = db.transaction(() => {
		if (db.item(root) === undefined) {
			return false
		}

		db.upsertEntries(changed)

		for (const [uuid, at] of absorbed) {
			if (db.item(uuid) === undefined) {
				continue
			}

			// What the listing did not show (metadata that did not decode) keeps its place below the absorbed root.
			const left = [...db.treeEntries(uuid).values()].map(entry => ({
				...entry,
				root,
				path: entry.path === "" ? at : `${at}/${entry.path}`
			}))

			db.upsertEntries(left)
			db.dropItemRow(uuid)
		}

		for (const other of moved) {
			if (!absorbed.has(other) && db.item(other) !== undefined) {
				db.refreshItemTotals(other)
			}
		}

		return true
	})

	if (!applied) {
		return "skip"
	}

	if (absorbed.size > 0) {
		feed.removed({ roots: [...absorbed.keys()] })
	}

	// Renames, moves and re-roots change rows the uuid sets do not show.
	if (changed.length > 0) {
		feed.touched()
	}

	let stop: DesktopTransferError | null = null
	let firstFailure: DesktopTransferError | null = null

	try {
		for (const { row, file } of pending) {
			if (signal.aborted) {
				return "skip"
			}

			const failure = await download(pass, { tag: "File", inner: [file] }, row.uuid, row.size)

			if (failure === null) {
				if (signal.aborted || db.item(root) === undefined) {
					return "skip"
				}

				db.setPresent(row.uuid, true)
				row.present = true
				added.files.push(row.uuid)

				continue
			}

			switch (failure.kind) {
				case "offline":
					return "offline"
				case "cancelled":
				case "gone":
					return "skip"
				case "stop":
					stop = failure.error
					deps.log.warn(`offline: ${root} stopped at ${row.uuid}: ${describe(failure.error)}`)
					break
				case "failed":
					firstFailure ??= failure.error
					deps.log.warn(`offline: ${row.uuid} not stored: ${describe(failure.error)}`)
					continue
			}

			break
		}
	} finally {
		feed.added(added)
	}

	const vanished: string[] = []

	if (!degraded) {
		const byParent = new Map<string | null, OfflineEntryRow[]>()
		const byName = new Map<string | null, Map<string, OfflineEntryRow>>()

		for (const row of fileRows) {
			const siblings = byParent.get(row.parent)

			if (siblings === undefined) {
				byParent.set(row.parent, [row])
			} else {
				siblings.push(row)
			}
		}

		for (const entry of stored.values()) {
			if (entry.uuid === root || uuids.has(entry.uuid)) {
				continue
			}

			if (entry.kind === "directory") {
				vanished.push(entry.uuid)

				continue
			}

			let names = byName.get(entry.parent)

			if (names === undefined) {
				names = filesByNameKey(byParent.get(entry.parent) ?? [], row => row.name)
				byName.set(entry.parent, names)
			}

			const verdict = vanishedFileVerdict({ uuid: entry.uuid, name: nameOf(entry) }, names, row => row.uuid, {
				followable: false,
				degraded
			})

			// A new version replaces the old copy only once it is stored.
			if (verdict.kind === "remove" || (verdict.kind === "adopt" && verdict.match.present)) {
				vanished.push(entry.uuid)
			}
		}
	}

	return { root, vanished, error: stop ?? firstFailure }
}

// Deletes what a listed tree judged gone (unless another tree took it meanwhile), then its totals and state.
async function settleTree(pass: Pass, listed: Listed): Promise<void> {
	const { db, files, feed } = pass.deps
	const removed = emptyUuids()
	const copies: string[] = []
	let changed = false

	const settled = db.transaction(() => {
		const before = db.item(listed.root)

		if (before === undefined) {
			return false
		}

		const gone: string[] = []

		for (const uuid of listed.vanished) {
			const entry = db.entry(uuid)

			if (entry === undefined || entry.root !== listed.root) {
				continue
			}

			gone.push(uuid)

			if (entry.kind === "directory") {
				removed.directories.push(uuid)
			} else {
				copies.push(uuid)

				if (entry.present) {
					removed.files.push(uuid)
				}
			}
		}

		db.deleteEntries(gone)
		db.refreshItemTotals(listed.root)
		db.setItemState(listed.root, listed.error === null ? "ready" : "error", listed.error)
		changed = !isDeepStrictEqual(before, db.item(listed.root))

		return true
	})

	if (!settled) {
		return
	}

	feed.removed(removed)

	if (changed) {
		feed.touched()
	}

	await files.remove(copies)
}

// Lists every tree, then settles them: an entry that moved from one tree into another listed later in the same pass
// is re-rooted by that listing before the first one's deletes run, so its copy is kept.
async function runTrees(
	pass: Pass,
	roots: readonly string[],
	full: boolean,
	sharedRoot: Napi.SharedRootDirsAndFiles | null
): Promise<ReconcileOutcome> {
	const listed: Listed[] = []

	for (const root of roots) {
		if (pass.deps.signal.aborted) {
			return "done"
		}

		const step = await listTree(pass, root, full, sharedRoot)

		if (step === "offline") {
			return "offline"
		}

		if (step !== "skip") {
			listed.push(step)
		}
	}

	for (const one of listed) {
		if (pass.deps.signal.aborted) {
			return "done"
		}

		await settleTree(pass, one)
	}

	return "done"
}

// A lookup or listing for standalone files that failed: "offline", or each file's error (or removal when gone).
async function failedFiles(
	deps: ReconcileDeps,
	items: readonly OfflineItemRow[],
	failure: Failure,
	goneRemoves: boolean
): Promise<ReconcileOutcome> {
	switch (failure.kind) {
		case "offline":
			return "offline"
		case "cancelled":
			return "done"
		case "gone":
			if (goneRemoves) {
				await removeItems(
					deps,
					items.map(item => item.uuid)
				)
			}

			return "done"
		case "stop":
		case "failed":
			for (const item of items) {
				itemError(deps, item.uuid, failure.error)
			}

			return "done"
	}
}

// Downloads a standalone file's copy and marks the item ready.
async function storeFile(pass: Pass, item: OfflineItemRow, file: Napi.AnyFile, size: number): Promise<ReconcileOutcome> {
	const { db, files, feed, signal } = pass.deps
	const failure = await download(pass, file, item.uuid, size)

	if (failure !== null) {
		return failedFiles(pass.deps, [item], failure, false)
	}

	if (signal.aborted || db.item(item.uuid) === undefined) {
		await files.remove([item.uuid])

		return "done"
	}

	db.transaction(() => {
		db.setPresent(item.uuid, true)
		db.refreshItemTotals(item.uuid)
		db.setItemState(item.uuid, "ready", null)
	})
	feed.added({ files: [item.uuid] })

	return "done"
}

// A standalone file still listed: its decoded metadata (and its sharer, which items of older versions lack), then its
// copy when missing.
async function keepFile(
	pass: Pass,
	item: OfflineItemRow,
	entry: OfflineEntryRow,
	listed: ListedStandalone,
	row: OfflineEntryRow | null
): Promise<ReconcileOutcome> {
	const { db, feed } = pass.deps

	if (row !== null) {
		const next: OfflineEntryRow = { ...row, present: entry.present }
		const context = listed.sharer === null ? item.context : sharerContext(listed.sharer)
		let changed = false

		db.transaction(() => {
			if (db.item(item.uuid) === undefined) {
				return
			}

			if (!sameEntry(entry, next)) {
				db.upsertEntries([next])
				changed = true
			}

			if (item.name !== next.name || item.context !== context) {
				db.putItem({ ...item, name: next.name, context })
				changed ||= item.name !== next.name
			}
		})

		if (changed) {
			feed.touched()
		}
	}

	if (!entry.present) {
		return storeFile(pass, item, listed.any, row?.size ?? entry.size)
	}

	if (item.state !== "ready") {
		db.setItemState(item.uuid, "ready", null)
		feed.touched()
	}

	return "done"
}

// A file a parent (or the shared-with-me root) listed: its value, how it downloads, its stableUuid (own only) and its
// sharer's user id (at the shared root only).
interface ListedStandalone {
	file: Pick<Napi.File, "uuid" | "meta" | "size" | "timestamp">
	any: Napi.AnyFile
	stableUuid: string | null
	sharer: bigint | null
}

// A new version of a standalone file (new uuid; same name key and parent in a listing, sharedRootVersions at the shared
// root, any name and `parent` when followed): stored first, then it replaces the old.
async function adoptFile(
	pass: Pass,
	item: OfflineItemRow,
	entry: OfflineEntryRow,
	listed: ListedStandalone,
	parent: string | null = item.parentUuid
): Promise<ReconcileOutcome> {
	const { deps } = pass
	const { db, files, feed, signal } = deps
	const match = listed.file
	const row = standaloneRow(match, parent, item.scope === "own" ? listed.stableUuid : null)

	if (row === null) {
		return "done"
	}

	// Already stored as its own item or inside a tree: the old copy goes once that one is stored.
	const existing = db.entry(match.uuid)

	if (existing !== undefined) {
		if (existing.present) {
			await removeItems(deps, [item.uuid])
		}

		return "done"
	}

	const failure = await download(pass, listed.any, match.uuid, row.size)

	if (failure !== null) {
		return failedFiles(deps, [item], failure, false)
	}

	const replaced =
		!signal.aborted &&
		db.transaction(() => {
			if (db.item(item.uuid) === undefined) {
				return false
			}

			db.putItem({ ...item, uuid: match.uuid, parentUuid: parent, name: row.name, state: "ready", error: null })
			db.upsertEntries([{ ...row, present: true }])
			db.deleteItem(item.uuid)
			db.refreshItemTotals(match.uuid)

			return true
		})

	if (!replaced) {
		await files.remove([match.uuid])

		return "done"
	}

	feed.removed({ roots: [item.uuid], files: entry.present ? [item.uuid] : [] })
	feed.added({ roots: [match.uuid], files: [match.uuid] })
	await files.remove([item.uuid])

	return "done"
}

// The current file behind a stored own one, undefined when it is gone. By lineage: a lookup by uuid answers a superseded
// version as if it were alive, with its old name and parent. A row without a stableUuid takes it from that answer.
async function currentFile(deps: ReconcileDeps, uuid: string, stableUuid: string | null): Promise<Napi.File | undefined> {
	const { sync, signal } = deps

	if (stableUuid !== null) {
		return sync.getFileByStableUuidOptional(stableUuid, { signal })
	}

	const file = await sync.getFileOptional(uuid, { signal })

	return isGoneOrTrashed(file) || file.stableUuid === undefined ? file : sync.getFileByStableUuidOptional(file.stableUuid, { signal })
}

// A new version of an own standalone file that was also renamed or moved, under its own parent. A parent directory in
// the trash takes the copy with it; one that does not resolve keeps the old copy.
async function adoptHead(pass: Pass, item: OfflineItemRow, entry: OfflineEntryRow, file: Napi.File): Promise<ReconcileOutcome> {
	const { deps } = pass
	const { sync, signal } = deps
	const parent = parentUuidOf(file.parent)

	if (parent === null) {
		return "done"
	}

	if (parent !== sync.root().uuid) {
		const found = await call(deps, () => sync.getDirOptional(parent, { signal }), false)

		if (!found.ok) {
			return failedFiles(deps, [item], found.failure, false)
		}

		switch (classifyParentLookup(found.value, false)) {
			case "trashContained":
				await removeItems(deps, [item.uuid])

				return "done"
			case "unresolvable":
				deps.log.warn(`offline: the new version of ${item.uuid} was not stored: its parent directory does not resolve`)

				return "done"
			case "alive":
				break
		}
	}

	const [listed] = listedFiles([file], true)

	return listed === undefined ? "done" : adoptFile(pass, item, entry, listed, parent)
}

// An own standalone file its parent no longer lists (or a parent that could not be listed): its current version decides.
async function follow(pass: Pass, item: OfflineItemRow, entry: OfflineEntryRow): Promise<ReconcileOutcome> {
	const { deps } = pass
	const { db } = deps
	const found = await call(deps, () => currentFile(deps, item.uuid, entry.stableUuid), false)

	if (!found.ok) {
		return failedFiles(deps, [item], found.failure, false)
	}

	if (isGoneOrTrashed(found.value)) {
		await removeItems(deps, [item.uuid])

		return "done"
	}

	const file = found.value

	if (file.uuid !== item.uuid) {
		return adoptHead(pass, item, entry, file)
	}

	const parent = parentUuidOf(file.parent) ?? item.parentUuid
	const row = standaloneRow(file, parent, file.stableUuid ?? null)
	const next: OfflineEntryRow = row === null ? { ...entry, parent } : { ...row, present: entry.present }

	let changed = false

	// Alive elsewhere: its new parent is listed on the next touch.
	db.transaction(() => {
		if (db.item(item.uuid) === undefined) {
			return
		}

		if (!sameEntry(entry, next)) {
			db.upsertEntries([next])
			changed = true
		}

		if (item.parentUuid !== parent || item.name !== next.name) {
			db.putItem({ ...item, parentUuid: parent, name: next.name })
			changed = true
		}
	})

	if (changed) {
		deps.feed.touched()
	}

	return "done"
}

// The files of a normal directory listing (own or inside a share), downloaded as normal files.
function listedFiles(files: readonly Napi.File[], own: boolean): ListedStandalone[] {
	return files.map(file => ({
		file,
		any: { tag: "File", inner: [file] },
		stableUuid: own ? (file.stableUuid ?? null) : null,
		sharer: null
	}))
}

function listedName(listed: ListedStandalone): string | null {
	return decodedFileMeta(listed.file.meta)?.name ?? null
}

// By name key, what can be the new version of a file gone from the shared-with-me root: its sharer's only file of that
// name, uploaded no earlier than the stored one.
function sharedRootVersions(
	item: OfflineItemRow,
	entry: OfflineEntryRow,
	listed: readonly ListedStandalone[]
): Map<string, ListedStandalone> {
	const file = { name: nameOf(entry), sharer: contextSharer(item.context) }
	const byName = sharedRootFilesByNameKey(listed, file, listedName, one => one.sharer)

	for (const [key, one] of byName) {
		if ((napiTime(one.file.timestamp) ?? 0) < entry.timestamp) {
			byName.delete(key)
		}
	}

	return byName
}

// Applies one parent's listing (null: it could not be listed, own files are followed by uuid) to its standalone files.
async function applyFiles(
	pass: Pass,
	items: readonly OfflineItemRow[],
	listed: readonly ListedStandalone[] | null,
	followable: boolean
): Promise<ReconcileOutcome> {
	const { deps } = pass
	const { db, signal } = deps
	const byUuid = new Map<string, ListedStandalone>()
	let degraded = false

	for (const one of listed ?? []) {
		byUuid.set(one.file.uuid, one)

		if (decodedFileMeta(one.file.meta) === null) {
			degraded = true
		}
	}

	const byName = filesByNameKey(listed ?? [], listedName)

	for (const item of items) {
		if (signal.aborted) {
			return "done"
		}

		const entry = db.entry(item.uuid)

		if (entry === undefined || db.item(item.uuid) === undefined) {
			continue
		}

		const one = byUuid.get(item.uuid)
		let outcome: ReconcileOutcome = "done"

		if (one !== undefined) {
			const row = standaloneRow(one.file, item.parentUuid, item.scope === "own" ? one.stableUuid : null)

			outcome = await keepFile(pass, item, entry, one, row)
		} else if (listed === null) {
			outcome = followable ? await follow(pass, item, entry) : "done"
		} else {
			const versions = item.scope === "shared" && item.parentUuid === null ? sharedRootVersions(item, entry, listed) : byName
			const verdict = vanishedFileVerdict({ uuid: item.uuid, name: nameOf(entry) }, versions, match => match.file.uuid, {
				followable,
				lineageKnown: entry.stableUuid !== null,
				degraded
			})

			switch (verdict.kind) {
				case "adopt":
					outcome = await adoptFile(pass, item, entry, verdict.match)
					break
				case "followByUuid":
					outcome = await follow(pass, item, entry)
					break
				case "remove":
					await removeItems(deps, [item.uuid])
					break
				case "keep":
					break
			}
		}

		if (outcome === "offline") {
			return "offline"
		}
	}

	return "done"
}

async function ownParent(pass: Pass, parent: string, items: readonly OfflineItemRow[]): Promise<ReconcileOutcome> {
	const { deps } = pass
	const { sync, signal } = deps
	const accountRoot = sync.root()
	let dir: Napi.AnyNormalDir | null = null

	if (parent === accountRoot.uuid) {
		dir = { tag: "Root", inner: [accountRoot] }
	} else {
		const found = await call(deps, () => sync.getDirOptional(parent, { signal }))

		if (!found.ok) {
			return failedFiles(deps, items, found.failure, false)
		}

		const verdict = classifyParentLookup(found.value, false)

		if (verdict === "trashContained") {
			await removeItems(
				deps,
				items.map(item => item.uuid)
			)

			return "done"
		}

		if (verdict === "alive" && found.value !== undefined) {
			dir = { tag: "Dir", inner: [found.value] }
		}
	}

	let listed: ListedStandalone[] | null = null

	if (dir !== null) {
		const target = dir
		const result = await call(deps, () => sync.listDir(target, { signal }))

		if (result.ok) {
			listed = listedFiles(result.value.files, true)
		} else if (result.failure.kind !== "gone") {
			return failedFiles(deps, items, result.failure, false)
		}
	}

	if (signal.aborted) {
		return "done"
	}

	return applyFiles(pass, items, listed, true)
}

async function sharedParent(pass: Pass, items: readonly OfflineItemRow[]): Promise<ReconcileOutcome> {
	const { deps } = pass
	const { sync, signal } = deps
	const context = items[0]?.context ?? null

	if (context === null) {
		return "done"
	}

	const target = contextDir(context)

	if (target.tag !== "Shared") {
		return "done"
	}

	const result = await call(deps, () => sync.listSharedDir(target.inner[0].dir, target.inner[0].shareInfo, { signal }))

	if (!result.ok) {
		return failedFiles(deps, items, result.failure, true)
	}

	if (signal.aborted) {
		return "done"
	}

	return applyFiles(pass, items, listedFiles(result.value.files, false), false)
}

async function parentPass(pass: Pass, parent: string): Promise<ReconcileOutcome> {
	const files = pass.deps.db.itemsWithParent(parent).filter(item => item.kind === "file")
	const own = files.filter(item => item.scope === "own")
	const shared = files.filter(item => item.scope === "shared")

	if (own.length > 0 && (await ownParent(pass, parent, own)) === "offline") {
		return "offline"
	}

	if (shared.length > 0 && !pass.deps.signal.aborted && (await sharedParent(pass, shared)) === "offline") {
		return "offline"
	}

	return "done"
}

// Lists one marked tree (own or shared) and applies it. `full`: also checks the root itself (and, own, its parent).
export function reconcileTree(deps: ReconcileDeps, root: string, full: boolean): Promise<ReconcileOutcome> {
	return withPass(deps, pass => runTrees(pass, [root], full, null))
}

// Lists one parent directory and applies it to every standalone file marked in it.
export function reconcileParent(deps: ReconcileDeps, parent: string): Promise<ReconcileOutcome> {
	return withPass(deps, pass => parentPass(pass, parent))
}

// Every own tree in full, then every unique own standalone parent.
export function reconcileOwn(deps: ReconcileDeps): Promise<ReconcileOutcome> {
	return withPass(deps, async pass => {
		const own = deps.db.items().filter(item => item.scope === "own")
		const trees = own.filter(item => item.kind === "directory").map(item => item.uuid)

		if ((await runTrees(pass, trees, true, null)) === "offline") {
			return "offline"
		}

		const parents = new Set<string>()

		for (const item of own) {
			if (item.kind === "file" && item.parentUuid !== null) {
				parents.add(item.parentUuid)
			}
		}

		for (const parent of parents) {
			if (deps.signal.aborted) {
				return "done"
			}

			if ((await parentPass(pass, parent)) === "offline") {
				return "offline"
			}
		}

		return "done"
	})
}

// Lists every shared item: listInSharedRoot once when a shared root item or a file at the shared root exists, each
// shared tree, each unique shared parent.
export function reconcileShared(deps: ReconcileDeps): Promise<ReconcileOutcome> {
	return withPass(deps, async pass => {
		const { db, sync, signal } = deps
		const shared = db.items().filter(item => item.scope === "shared")
		const rootFiles = shared.filter(item => item.kind === "file" && item.parentUuid === null)
		const trees = shared.filter(item => item.kind === "directory")

		if (shared.length === 0) {
			return "done"
		}

		const needRoot = rootFiles.length > 0 || trees.some(item => item.context !== null && isSharedRootTarget(contextDir(item.context)))
		let sharedRoot: Napi.SharedRootDirsAndFiles | null = null

		if (needRoot) {
			const result = await call(deps, () => sync.listInSharedRoot({ signal }))

			if (result.ok) {
				sharedRoot = result.value
			} else if (result.failure.kind === "offline") {
				return "offline"
			} else if (result.failure.kind === "cancelled") {
				return "done"
			} else {
				// Revocation is not judged from a failed listing; the trees still list.
				deps.log.warn(`offline: shared root not listed: ${result.failure.kind}`)
			}
		}

		// Files at the shared-with-me root: a share follows new versions, so what sharedRootVersions finds is adopted, and a
		// degraded listing removes nothing.
		if (sharedRoot !== null && rootFiles.length > 0) {
			const listed = sharedRoot.files.map((file): ListedStandalone => ({
				file,
				any: { tag: "Shared", inner: [file] },
				stableUuid: null,
				sharer: shareIdentityFromRole(file.sharingRole)?.userId ?? null
			}))

			if ((await applyFiles(pass, rootFiles, listed, false)) === "offline") {
				return "offline"
			}
		}

		const roots = trees.map(item => item.uuid)

		if ((await runTrees(pass, roots, sharedRoot !== null, sharedRoot)) === "offline") {
			return "offline"
		}

		const parents = new Set<string>()

		for (const item of shared) {
			if (item.kind === "file" && item.parentUuid !== null) {
				parents.add(item.parentUuid)
			}
		}

		for (const parent of parents) {
			if (signal.aborted) {
				return "done"
			}

			if ((await parentPass(pass, parent)) === "offline") {
				return "offline"
			}
		}

		return "done"
	})
}

// Stats every stored file, a page of 1000 at a time; a missing or wrong-sized copy becomes absent, one transaction per
// page.
export async function verifyDisk(deps: ReconcileDeps): Promise<void> {
	const { db, files, feed, signal } = deps
	const roots = new Set<string>()
	const gone: string[] = []
	let after = ""

	// The page's missing copies as absent, together.
	function absent(missing: readonly string[]): void {
		if (missing.length === 0) {
			return
		}

		db.transaction(() => {
			for (const uuid of missing) {
				const root = db.rootOf(uuid)

				db.setPresent(uuid, false)

				if (root !== undefined) {
					roots.add(root)
				}
			}
		})
		gone.push(...missing)
	}

	// The item totals of what went missing, and the pages told.
	function settle(): void {
		if (gone.length > 0) {
			db.transaction(() => {
				for (const root of roots) {
					db.refreshItemTotals(root)
				}
			})
			deps.log.info(`offline: ${String(gone.length)} stored copies missing`)
			feed.removed({ files: gone })
		}
	}

	// Keeps what was found while another error is on its way: a failure here is logged, never thrown over that one.
	function keeping(work: () => void): void {
		try {
			work()
		} catch (error) {
			deps.log.warn(`offline: missing copies not recorded: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	try {
		for (;;) {
			const page = db.presentFilesPage(after, 1000)
			const missing: string[] = []
			let aborted = false

			try {
				for (const copy of page) {
					if (signal.aborted) {
						aborted = true

						break
					}

					if (!(await files.holds(copy.uuid, copy.size))) {
						missing.push(copy.uuid)
					}
				}
			} catch (error) {
				keeping(() => absent(missing))

				throw error
			}

			absent(missing)

			if (aborted) {
				break
			}

			const last = page.at(-1)

			if (last === undefined || page.length < 1000) {
				break
			}

			after = last.uuid
		}
	} catch (error) {
		keeping(settle)

		throw error
	}

	settle()
}
