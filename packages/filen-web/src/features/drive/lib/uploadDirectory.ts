import { toast } from "sonner"
import { refuseOffline } from "@/lib/refuseOffline"
import { dirnameOf, isOsJunkName, nameCollisionKey, pathSegmentDepth, sumBytes } from "@filen/shared"
import { PROGRESS_THROTTLE_MS, throttle } from "@filen/shared/throttle"
import { errorLabel } from "@/lib/i18n/errorLabel"
import type { ErrorDTO } from "@/lib/sdk/errors"
import { fileNamed, remoteNameMap } from "@/features/drive/lib/uploadNames"
import { toastTransferStarted } from "@/features/transfers/lib/transferStartToast"
import { i18n } from "@/lib/i18n"
import { log } from "@/lib/log"
import { toastSummary } from "@/lib/actions/bulkToast"
import { retryFailedRuns } from "@/features/transfers/lib/retry"
import { sdkApi } from "@/lib/sdk/client"
import { runCreateDirectory, type CreateDirectoryDeps } from "@/features/drive/lib/createDirectory"
import type { DriveItem } from "@/features/drive/lib/item"
import { claimUploadName } from "@/features/drive/lib/uploadClaims"
import { findNameConflicts, namesHeldIn, resolveNames, withClaims, type NestedPolicy } from "@/features/drive/lib/nameConflicts"
import { askNameConflicts } from "@/features/drive/lib/nameConflictAsk"
import {
	defaultDirectoryMergeDeps,
	nestedDirectoryDecision,
	nestedFileDecision,
	RunDirectories,
	type DirectoryMergeDeps,
	type NestedDirectoryDecision,
	type RunDirectory
} from "@/features/drive/lib/directoryMerge"
import {
	newQuotaStop,
	reactToStorageRefusal,
	runUpload,
	defaultUploadDeps,
	discardUploadRuns,
	newUploadBatchRef,
	startUploadsAgain,
	uploadBatchControl,
	withUploadName,
	type RunUploadDeps,
	type UploadRename,
	type UploadBatchControl,
	type UploadOutcome
} from "@/features/drive/lib/upload"
import { useTransfersStore, type UploadBatchRef, type UploadBatchTotals } from "@/features/transfers/store/useTransfersStore"
import {
	defaultHeicUploadDeps,
	heicUploadConversionEnabled,
	isHeicUploadName,
	renameToJpg,
	withConvertedHeic,
	type HeicUploadDeps
} from "@/features/drive/lib/heicUpload"
import { batchListingPatches, driveListingQueryUpdate } from "@/features/drive/queries/drive"
import { checkUploadQuota, refuseForQuota } from "@/features/drive/lib/quota"

// Directory upload: pick/drop a whole directory and recreate its sub-directory tree in the current
// listing, uploading every file into its recreated parent. The wasm SDK has no recursive-upload
// primitive, so this module walks the picked tree in JS, creates each sub-directory
// parent-before-child via runCreateDirectory (createDirectory.ts — the RAW worker op only caches
// worker-side, it never patches the query cache, so a created sub-directory would stay invisible
// until a refetch), then fans the files out through runUpload (upload.ts). Each top-level directory is
// one run with one row, which its files move; only a file that fails gets a row of its own.

// ---------------------------------------------------------------------------
// collectDirectoryUploads — normalize both directory-pick shapes into one flat file list (each
// carrying its directory-relative path) plus the unique sub-directory paths to recreate.
// ---------------------------------------------------------------------------

export interface CollectedFile {
	file: File
	relPath: string
	// A top-level file's name from its conflict (Keep both).
	rename?: UploadRename | undefined
}

export interface CollectedDirectoryUpload {
	// Every unique sub-directory path to recreate, INCLUDING empty ones — e.g. picking "myfolder"
	// containing "sub/a.txt" yields ["myfolder", "myfolder/sub"]. Unordered; runDirectoryUpload sorts
	// by depth before creating anything.
	dirs: string[]
	files: CollectedFile[]
	// Entries the browser could not read (a file or sub-directory removed after the drop, an unreadable
	// sub-directory): each is left out, subtree and all, and counted as one failure in the summary.
	skipped: number
}

// The two shapes a directory pick arrives in: a `webkitdirectory` file input's FileList, already
// flattened to File[] by the caller (uploadMenu.tsx) — each File carries its own
// `webkitRelativePath`; or a drag-and-drop's top-level FileSystemEntry list (uploadDropzone.tsx),
// which this module walks itself. Both normalize to the same { dirs, files } shape.
export type DirectoryUploadInput = { kind: "files"; files: File[] } | { kind: "entries"; entries: FileSystemEntry[] }

// A drop's walk as it goes: `onFile` hears of each file it reads, and `isCancelled` names a top-level
// directory whose run was stopped, whose tree the walk then leaves.
export interface DirectoryWalkHooks {
	onFile?: (relPath: string, size: number) => void
	isCancelled?: (topLevel: string) => boolean
}

export async function collectDirectoryUploads(
	input: DirectoryUploadInput,
	hooks: DirectoryWalkHooks = {}
): Promise<CollectedDirectoryUpload> {
	if (input.kind === "files") {
		return collectFromFiles(input.files)
	}

	return collectFromEntries(input.entries, hooks)
}

// A `webkitdirectory` FileList carries no directory entries of its own — only files, each stamped
// with `webkitRelativePath` (e.g. "myfolder/sub/a.txt"). The sub-directory set is every unique
// ancestor of every file's path.
//
// PLATFORM LIMITATION (not fixable from here): a completely empty directory — the top-level pick
// itself, or any nested sub-directory with zero files anywhere in its own subtree — has no file to
// derive its path from, so it is invisible to this API and can't be recreated. The DnD entries path
// below does not share this gap: a FileSystemDirectoryEntry is visited (and so still recorded)
// regardless of whether it turns out to have children.
function collectFromFiles(files: File[]): CollectedDirectoryUpload {
	const dirs = new Set<string>()
	const collected: CollectedFile[] = []

	for (const file of files) {
		const relPath = file.webkitRelativePath

		// The OS's junk is left out, and counted nowhere.
		if (relPath.split("/").some(isOsJunkName)) {
			continue
		}

		collected.push({ file, relPath })

		for (const ancestor of ancestorPaths(relPath)) {
			dirs.add(ancestor)
		}
	}

	return { dirs: [...dirs], files: collected, skipped: 0 }
}

// DnD directory entries carry the real tree structure: `dirs.add` runs for every directory entry
// this reads regardless of whether it has children, so an empty sub-directory is still recreated
// (unlike the FileList path above). One entry the browser fails to read is skipped rather than
// failing the walk, so it never strands the rest of the tree; a directory whose listing fails is not
// recreated as an empty copy. Only when nothing at all was readable does the walk reject, with the
// first error, since there is then no upload to run.
async function collectFromEntries(
	entries: FileSystemEntry[],
	{ onFile, isCancelled }: DirectoryWalkHooks
): Promise<CollectedDirectoryUpload> {
	const dirs = new Set<string>()
	let files: CollectedFile[] = []
	let skipped = 0
	let firstError: { error: unknown } | undefined
	const cancelled = new Set<string>()

	// A stopped run's tree is read no further, and the files already read of it are let go at once.
	function stopped(relPath: string): boolean {
		const top = topLevelOf(relPath) ?? relPath

		if (cancelled.has(top)) {
			return true
		}

		if (isCancelled?.(top) !== true) {
			return false
		}

		cancelled.add(top)
		files = files.filter(entry => (topLevelOf(entry.relPath) ?? entry.relPath) !== top)

		return true
	}

	function skip(relPath: string, e: unknown): void {
		log.warn("upload", "directory walk: skipped unreadable entry", relPath, e)

		skipped += 1
		firstError ??= { error: e }
	}

	async function walk(entry: FileSystemEntry, relPath: string): Promise<void> {
		// The OS's junk is left out, subtree and all, and counted nowhere.
		if (isOsJunkName(entry.name) || stopped(relPath)) {
			return
		}

		if (isDirectoryEntry(entry)) {
			let children: FileSystemEntry[]

			try {
				children = await readAllEntries(entry.createReader())
			} catch (e) {
				skip(relPath, e)

				return
			}

			if (stopped(relPath)) {
				return
			}

			dirs.add(relPath)

			await Promise.all(children.map(child => walk(child, `${relPath}/${child.name}`)))

			return
		}

		if (isFileEntry(entry)) {
			let file: File

			try {
				file = await readFileEntry(entry)
			} catch (e) {
				skip(relPath, e)

				return
			}

			if (stopped(relPath)) {
				return
			}

			files.push({ file, relPath })
			onFile?.(relPath, file.size)
		}
	}

	await Promise.all(entries.map(entry => walk(entry, entry.name)))

	if (dirs.size === 0 && files.length === 0 && firstError !== undefined) {
		throw firstError.error
	}

	return { dirs: [...dirs], files, skipped }
}

// FileSystemEntry's isDirectory/isFile are plain booleans, not literal-typed discriminants — TS
// can't narrow on them by itself, so these two predicates are the cast-free way to get from
// FileSystemEntry to its Directory/File subtype.
function isDirectoryEntry(entry: FileSystemEntry): entry is FileSystemDirectoryEntry {
	return entry.isDirectory
}

function isFileEntry(entry: FileSystemEntry): entry is FileSystemFileEntry {
	return entry.isFile
}

// FileSystemDirectoryReader.readEntries is callback-based AND paginated by spec (a large directory
// can need more than one call) — read until a call returns an empty batch.
function readEntriesBatch(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
	return new Promise((resolve, reject) => {
		reader.readEntries(
			entries => {
				resolve(entries)
			},
			error => {
				reject(error)
			}
		)
	})
}

async function readAllEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
	const all: FileSystemEntry[] = []

	for (;;) {
		const batch = await readEntriesBatch(reader)

		if (batch.length === 0) {
			return all
		}

		all.push(...batch)
	}
}

function readFileEntry(entry: FileSystemFileEntry): Promise<File> {
	return new Promise((resolve, reject) => {
		entry.file(
			file => {
				resolve(file)
			},
			error => {
				reject(error)
			}
		)
	})
}

// The final path segment — the `name` runCreateDirectory creates. Exported alongside dirnameOf for
// import.ts's own reuse.
export function basenameOf(relPath: string): string {
	const index = relPath.lastIndexOf("/")

	return index === -1 ? relPath : relPath.slice(index + 1)
}

// Every proper ancestor path of a relPath (order irrelevant — runDirectoryUpload re-sorts by depth).
function ancestorPaths(relPath: string): string[] {
	const ancestors: string[] = []
	let current = dirnameOf(relPath)

	while (current !== null) {
		ancestors.push(current)
		current = dirnameOf(current)
	}

	return ancestors
}

// ---------------------------------------------------------------------------
// runDirectoryUpload — create the collected sub-directories parent-before-child, uploading every
// file into its recreated parent as soon as that parent exists. Never throws: a sub-directory whose
// parent failed (or was itself skipped) skips its whole subtree — dirs and files alike — recording the
// miss rather than aborting; a single failure never strands the rest of the batch (mirrors
// startUploads' own per-file independence, one level up).
// ---------------------------------------------------------------------------

export interface RunDirectoryUploadDeps {
	createDirectory: CreateDirectoryDeps
	upload: RunUploadDeps
	heic: HeicUploadDeps
	// Optional for the same DI reason as RunUploadDeps' own: one run per top-level directory (and one for
	// the files picked beside them), which the target listing shows as one row each and can cancel. A
	// directory's run is ONE row on the transfers screen too: its files have none unless they fail.
	batches?: UploadBatchControl
	// Optional for the same DI reason: holds the directory creates' listing patches, which land together on
	// the batching timer instead of one listing write per directory.
	batchPatches?: <T>(run: () => Promise<T>) => Promise<T>
	// Optional for the same DI reason: what follows a run the server refused for storage (reactToStorageRefusal).
	onStorageRefusal?: () => void
	// Optional for the same DI reason: the listing of a directory a merge writes into (directoryMerge.ts).
	merge?: DirectoryMergeDeps
}

// The top-level segment of a picked path: the directory a file or sub-directory lands under in the
// target listing, or null for an entry at the top level itself.
function topLevelOf(relPath: string): string | null {
	const index = relPath.indexOf("/")

	return index === -1 ? null : relPath.slice(0, index)
}

// `directoryRuns`: runs startDirectoryUpload already started for top-level directories while they were
// walked, by name. `merges`: the top-level directories merged into the existing directory of their name, by name, with
// that directory's row when a listing held it; below them, `nested` answers every name already taken (directoryMerge.ts).
export async function runDirectoryUpload(
	deps: RunDirectoryUploadDeps,
	args: {
		rootParentUuid: string | null
		dirs: string[]
		files: CollectedFile[]
		skipped?: number
		directoryRuns?: ReadonlyMap<string, UploadBatchRef>
		merges?: ReadonlyMap<string, DriveItem | undefined>
		nested?: NestedPolicy
		// Local name to upload name, for the names the SDK refuses (remoteNameMap). Paths stay local.
		remoteNames?: ReadonlyMap<string, string>
	}
): Promise<void> {
	const { rootParentUuid, dirs, files, skipped = 0 } = args

	if (dirs.length === 0 && files.length === 0 && skipped === 0) {
		return
	}

	const merges = args.merges ?? new Map<string, DriveItem | undefined>()
	const policy = args.nested ?? "replace"
	const remoteNames = args.remoteNames ?? new Map<string, string>()
	const remote = (local: string): string => remoteNames.get(local) ?? local
	const remotePath = (relPath: string): string => (remoteNames.size === 0 ? relPath : relPath.split("/").map(remote).join("/"))
	// Why a directory failed, which every item under it fails with.
	const dirFailures = new Map<string, ErrorDTO>()
	const runDirectories = new RunDirectories(deps.merge ?? defaultDirectoryMergeDeps)
	const rootDirectory = runDirectories.fresh(rootParentUuid)
	// relPath -> the remote directory it settled to: created, merged (listed, see directoryMerge.ts), null when it
	// or an ancestor was skipped by the merge's policy, or undefined when it or an ancestor failed. Each directory
	// waits only for its own parent, and each file only for its own directory, so siblings are created concurrently
	// and uploads start while the rest of the tree is still being created; the SDK throttles the real request
	// concurrency. Registered in depth order so every parent's entry already exists when a child looks it up; a
	// lookup miss can only be a path that was never collected, which resolves straight to failure.
	const dirResults = new Map<string, Promise<RunDirectory | null | undefined>>()
	// Filen names are case-insensitive: two local paths differing only by case name the same remote
	// directory, so the later create waits for the earlier and idempotently matches it instead of
	// racing it. Keyed by the folded path, the value being the last create on that key.
	const nameClaims = new Map<string, Promise<unknown>>()
	const createdUuids: string[] = []
	// Directories merged into without a create: their sizes move too.
	const mergedUuids: string[] = []
	let failedDirs = 0
	const batches = deps.batches
	// Each top-level directory's run, and one for the files picked at the top level. Started before anything
	// is created and sized with all of their files, so the row shows the whole upload while the tree is
	// still being made.
	const directoryRuns = new Map<string, UploadBatchRef>()
	let topLevelFilesRun: UploadBatchRef | undefined

	if (batches !== undefined) {
		for (const relPath of dirs) {
			if (topLevelOf(relPath) === null) {
				directoryRuns.set(relPath, args.directoryRuns?.get(relPath) ?? newUploadBatchRef(rootParentUuid, relPath))
			}
		}

		if (files.some(entry => topLevelOf(entry.relPath) === null)) {
			topLevelFilesRun = newUploadBatchRef(rootParentUuid)
		}

		const totals = new Map<string, UploadBatchTotals>()

		for (const { file, relPath } of files) {
			const top = topLevelOf(relPath)
			const run = top === null ? topLevelFilesRun : directoryRuns.get(top)

			if (run !== undefined) {
				const runTotals = totals.get(run.id) ?? { files: 0, bytes: 0 }

				runTotals.files += 1
				runTotals.bytes += file.size

				totals.set(run.id, runTotals)
			}
		}

		for (const ref of [...directoryRuns.values(), ...(topLevelFilesRun === undefined ? [] : [topLevelFilesRun])]) {
			batches.start(ref, totals.get(ref.id) ?? { files: 0, bytes: 0 })
		}
	}

	// Files the merge's policy leaves out leave their run's totals, a run's in one store write per tick.
	const skips = new Map<string, UploadBatchTotals>()

	function skipFile(run: UploadBatchRef | undefined, size: number): void {
		const skip = batches?.skip

		if (run === undefined || skip === undefined) {
			return
		}

		if (skips.size === 0) {
			queueMicrotask(() => {
				for (const [id, totals] of skips) {
					skip(id, totals.files, totals.bytes)
				}

				skips.clear()
			})
		}

		const totals = skips.get(run.id) ?? { files: 0, bytes: 0 }

		totals.files += 1
		totals.bytes += size

		skips.set(run.id, totals)
	}

	function directoryRunOf(relPath: string): UploadBatchRef | undefined {
		return directoryRuns.get(topLevelOf(relPath) ?? relPath)
	}

	function fileRunOf(relPath: string): UploadBatchRef | undefined {
		const top = topLevelOf(relPath)

		return top === null ? topLevelFilesRun : directoryRuns.get(top)
	}

	function isCancelled(run: UploadBatchRef | undefined): boolean {
		return run !== undefined && batches?.isCancelled(run.id) === true
	}

	function parentOf(relPath: string): Promise<RunDirectory | null | undefined> {
		const parentPath = dirnameOf(relPath)

		return parentPath === null ? rootDirectory : (dirResults.get(parentPath) ?? Promise.resolve(undefined))
	}

	const orderedDirs = [...dirs].sort((a, b) => pathSegmentDepth(a) - pathSegmentDepth(b))

	for (const relPath of orderedDirs) {
		const local = basenameOf(relPath)
		const name = remote(local)
		const claimKey = nameCollisionKey(remotePath(relPath))
		const earlierClaim = nameClaims.get(claimKey)
		const topLevel = topLevelOf(relPath) === null
		const run = directoryRunOf(relPath)

		const created = (async (): Promise<RunDirectory | null | undefined> => {
			const parent = await parentOf(relPath)

			// Cancelled from the listing: nothing more is created, and nothing under it counts as failed.
			if (isCancelled(run)) {
				return undefined
			}

			// Left out with the clash above it.
			if (parent === null) {
				return null
			}

			if (parent === undefined) {
				const reason = dirFailures.get(dirnameOf(relPath) ?? "")

				failedDirs += 1

				if (reason !== undefined) {
					dirFailures.set(relPath, reason)
				}

				if (run !== undefined) {
					batches?.fail(run.id, 1, reason)
				}

				return undefined
			}

			await earlierClaim

			const decision: NestedDirectoryDecision = topLevel
				? merges.has(local)
					? { action: "merge", uuid: merges.get(local)?.data.uuid }
					: { action: "create", name }
				: nestedDirectoryDecision(parent, name, policy)

			if (decision.action === "skip") {
				return null
			}

			// A directory a listing named is written into as it is: no create.
			if (decision.action === "merge" && decision.uuid !== undefined) {
				const existing = merges.get(local)

				if (topLevel && run !== undefined && existing !== undefined) {
					batches?.created(run.id, existing)
				}

				mergedUuids.push(decision.uuid)

				return await runDirectories.merged(decision.uuid)
			}

			const outcome = await runCreateDirectory(deps.createDirectory, parent.uuid, decision.action === "create" ? decision.name : name)

			if (outcome.status === "error") {
				failedDirs += 1
				dirFailures.set(relPath, outcome.dto)

				if (run !== undefined) {
					batches?.fail(run.id, 1, outcome.dto)
				}

				return undefined
			}

			const uuid = outcome.item.data.uuid

			createdUuids.push(uuid)

			if (run !== undefined && topLevel) {
				batches?.created(run.id, outcome.item)
			}

			return await (decision.action === "merge" ? runDirectories.merged(uuid) : runDirectories.fresh(uuid))
		})()

		dirResults.set(relPath, created)
		nameClaims.set(claimKey, created)
	}

	// One preference read for the whole walk (see heicUploadConversionEnabled), started alongside the
	// directory creates; the conversion itself stays inside the fan-out below so a converted file
	// uploads as soon as IT is ready.
	const convertHeic = heicUploadConversionEnabled(
		deps.heic,
		files.map(entry => entry.file)
	)

	// Every create was issued above, and none patches its listing before its first await: the batch holds
	// them all until the tree exists, the files' creates being queued apart (queueListingCreate).
	const batchPatches = deps.batchPatches ?? (run => run())
	// A directory with no file under it is still awaited, so its outcome is counted.
	const directoriesCreated = batchPatches(() => Promise.all(dirResults.values()))

	// Files fan out in parallel — no JS queue/semaphore, same rationale as startUploads: the SDK's own
	// Tower layer throttles real upload concurrency, never reimplemented here.
	const quotaStop = newQuotaStop()
	const [fileOutcomes] = await Promise.all([
		Promise.all(
			files.map(async ({ file: picked, relPath, rename }): Promise<UploadOutcome["status"] | "skipped"> => {
				const file = fileNamed(picked, remote(picked.name))
				const run = fileRunOf(relPath)
				const parent = await parentOf(relPath)

				if (isCancelled(run)) {
					return "cancelled"
				}

				// Its directory was left out with the clash above it.
				if (parent === null) {
					skipFile(run, file.size)

					return "skipped"
				}

				if (parent === undefined) {
					if (run !== undefined) {
						batches?.fail(run.id, 1, dirFailures.get(dirnameOf(relPath) ?? ""), file.size)
					}

					return "error"
				}

				const convert = await convertHeic
				let uploadRename = rename
				let release: (() => void) | undefined

				// A top-level file's name was settled with its conflict, before the run.
				if (dirnameOf(relPath) !== null) {
					const planned = convert && isHeicUploadName(file.name) ? renameToJpg(file.name) : file.name
					const decision = nestedFileDecision(parent, planned, policy)

					if (decision.action === "skip") {
						skipFile(run, file.size)

						return "skipped"
					}

					uploadRename = decision.name === planned ? undefined : { from: planned, to: decision.name }
					release = claimUploadName(parent.uuid, decision.name, "file")
				}

				try {
					// renameToJpg only rewrites file.name; `relPath` is untouched and still resolved the parent above.
					return await withConvertedHeic(deps.heic.convert, file, convert, async prepared => {
						if (isCancelled(run)) {
							return "cancelled"
						}

						return (
							await runUpload(deps.upload, {
								parentUuid: parent.uuid,
								file: withUploadName(prepared, uploadRename),
								batch: run,
								name: relPath,
								quotaStop,
								...(run === undefined ? {} : { counted: file.size })
							})
						).status
					})
				} finally {
					release?.()
				}
			})
		),
		directoriesCreated
	])

	for (const ref of directoryRuns.values()) {
		batches?.end(ref.id)
	}

	if (topLevelFilesRun !== undefined) {
		batches?.end(topLevelFilesRun.id)
	}

	const uploadedFiles = fileOutcomes.filter(status => status === "success").length

	if (createdUuids.length > 0 || uploadedFiles > 0) {
		deps.upload.invalidateDirectorySizes?.(rootParentUuid, mergedUuids.length === 0 ? createdUuids : [...createdUuids, ...mergedUuids])
	}

	const succeeded = createdUuids.length + uploadedFiles
	const failed = failedDirs + skipped + fileOutcomes.filter(status => status === "error").length

	const runIds = new Set([...directoryRuns.values(), ...(topLevelFilesRun === undefined ? [] : [topLevelFilesRun])].map(run => run.id))

	toastSummary(
		succeeded,
		failed,
		{
			complete: "transfers:transfersDirectoryUploadSummaryComplete",
			withFailures: "transfers:transfersDirectoryUploadSummaryCompleteWithFailures"
		},
		{ retry: failed > 0 ? retryFailedRuns(runIds, startUploadsAgain) : undefined }
	)

	if (quotaStop.refusal !== undefined) {
		const react = deps.onStorageRefusal ?? reactToStorageRefusal

		react()
	}
}

// ---------------------------------------------------------------------------
// startDirectoryUpload — the menu/dropzone's one call: collect, then run with the real deps. Mirrors
// startUploads' own collect-then-run-with-real-deps shape (upload.ts), one level up (a whole tree
// instead of a flat file list).
// ---------------------------------------------------------------------------

const defaultDirectoryUploadDeps: RunDirectoryUploadDeps = {
	createDirectory: {
		createDirectory: (parentUuid, name) => sdkApi.createDirectory(parentUuid, name),
		patchListing: driveListingQueryUpdate
	},
	upload: defaultUploadDeps,
	heic: defaultHeicUploadDeps,
	batches: uploadBatchControl,
	batchPatches: batchListingPatches
}

// A drop's top-level directories, each a run whose row shows from the drop on, scanning while its tree is
// walked. A picked directory's files are known at once, so it needs none.
function scanningRuns(input: DirectoryUploadInput, rootParentUuid: string | null): Map<string, UploadBatchRef> {
	const runs = new Map<string, UploadBatchRef>()

	if (input.kind === "entries") {
		for (const entry of input.entries) {
			if (entry.isDirectory && !runs.has(entry.name) && !isOsJunkName(entry.name)) {
				const ref = newUploadBatchRef(rootParentUuid, entry.name)

				runs.set(entry.name, ref)
				uploadBatchControl.start(ref, { files: 0, bytes: 0 }, { scanning: true })
			}
		}
	}

	return runs
}

// Both call sites (uploadMenu.tsx's directory picker, uploadDropzone.tsx's DnD drop) fire this
// off with `void`, and the tree walk below (collectDirectoryUploads) can run for a while on a large
// local directory. A drop's top-level directories show as scanning rows from the start, counting what
// the walk finds; a loading toast says so too, shown the instant the walk starts, replaced in place (same
// `id`, so it's a swap, not a second toast) by the real error toast if the walk itself fails, or by the
// upload-started toast once the (now known) tree starts actually uploading — runDirectoryUpload's own
// success/failure summary toast takes over from there. Nothing is created before the walk is done and the
// quota passed; a run that cannot go on leaves with its row.
export async function startDirectoryUpload(input: DirectoryUploadInput, rootParentUuid: string | null): Promise<void> {
	if (refuseOffline()) {
		return
	}

	const scanningToastId = toast.loading(i18n.t("transfers:transfersScanningDirectory"))
	const scanning = scanningRuns(input, rootParentUuid)
	// The top-level names are checked (and any conflict asked about) while the tree is walked.
	const planning = planTopLevel(rootParentUuid, topLevelCandidates(input))
	const found = new Map<string, UploadBatchTotals>()
	const reportFound = throttle(() => {
		useTransfersStore.getState().updateUploadBatchScans(found)
	}, PROGRESS_THROTTLE_MS)
	let collected: CollectedDirectoryUpload

	try {
		collected = await collectDirectoryUploads(input, {
			onFile: (relPath, size) => {
				const run = scanning.get(topLevelOf(relPath) ?? "")

				if (run === undefined) {
					return
				}

				const totals = found.get(run.id) ?? { files: 0, bytes: 0 }

				totals.files += 1
				totals.bytes += size

				found.set(run.id, totals)
				reportFound()
			},
			isCancelled: topLevel => {
				const run = scanning.get(topLevel)

				return run !== undefined && uploadBatchControl.isCancelled(run.id)
			}
		})
	} catch (e) {
		// A hard walk failure (the browser couldn't even enumerate the dropped/picked tree) — nothing
		// partial to report here, unlike runDirectoryUpload's own per-item failures above.
		reportFound.flush()
		discardUploadRuns(new Set([...scanning.values()].map(run => run.id)))
		toast.error(errorLabel(e), { id: scanningToastId })
		void planning.then(plan => {
			plan.release()
		})

		return
	}

	reportFound.flush()

	const plan = await planning

	try {
		await uploadCollected({ collected, plan, scanning, scanningToastId, rootParentUuid })
	} finally {
		plan.release()
	}
}

// The walked tree uploaded as its top-level conflicts were answered.
async function uploadCollected({
	collected: walked,
	plan,
	scanning,
	scanningToastId,
	rootParentUuid
}: {
	collected: CollectedDirectoryUpload
	plan: TopLevelPlan
	scanning: ReadonlyMap<string, UploadBatchRef>
	scanningToastId: string | number
	rootParentUuid: string | null
}): Promise<void> {
	let collected = walked
	// A run cancelled while it was walked uploads nothing, and a directory the walk could not read (a skip
	// the summary counts) has nothing to upload. A skipped one neither; a renamed one is a run of its new name.
	const readable = new Set(collected.dirs.filter(path => topLevelOf(path) === null))
	const directoryRuns = new Map<string, UploadBatchRef>()
	const left = new Set(plan.skip)
	const dropped = new Set<string>()

	for (const [name, run] of scanning) {
		if (uploadBatchControl.isCancelled(run.id)) {
			left.add(name)
			dropped.add(run.id)
		} else if (readable.has(name) && !plan.skip.has(name) && !plan.directoryRenames.has(name)) {
			directoryRuns.set(name, run)
		} else {
			dropped.add(run.id)
		}
	}

	if (dropped.size > 0) {
		discardUploadRuns(dropped)
	}

	if (left.size > 0) {
		collected = withoutTopLevel(collected, left)
	}

	collected = renameTopLevel(collected, plan)

	if (collected.dirs.length === 0 && collected.files.length === 0 && collected.skipped === 0) {
		toast.dismiss(scanningToastId)

		return
	}

	// Checked before any sub-directory is created, so a blocked upload leaves nothing behind.
	// The names below the top level are resolved alongside the quota check; the plan resolved the top level's.
	const [verdict, nestedNames] = await Promise.all([
		checkUploadQuota(sumBytes(collected.files.map(entry => entry.file.size))),
		remoteNameMap(nestedPathNames(collected))
	])

	if (verdict.status === "exceeds") {
		discardUploadRuns(new Set([...directoryRuns.values()].map(run => run.id)))
		toast.dismiss(scanningToastId)
		refuseForQuota(verdict)

		return
	}

	const topLevel = [...collected.dirs, ...collected.files.map(entry => entry.relPath)].filter(path => topLevelOf(path) === null)

	if (topLevel.length === 0) {
		toast.dismiss(scanningToastId)
	} else {
		toastTransferStarted({ direction: "upload", name: topLevel[0] ?? "", count: topLevel.length, noun: "items" }, scanningToastId)
	}

	await runDirectoryUpload(defaultDirectoryUploadDeps, {
		rootParentUuid,
		...collected,
		directoryRuns,
		merges: plan.merges,
		nested: plan.nested,
		remoteNames: new Map([...plan.remoteNames, ...nestedNames])
	})
}

// Every name of the collected tree below its top level: each directory's path holds its ancestors.
function* nestedPathNames(collected: CollectedDirectoryUpload): Generator<string> {
	for (const relPath of collected.dirs) {
		if (topLevelOf(relPath) !== null) {
			yield basenameOf(relPath)
		}
	}

	for (const entry of collected.files) {
		if (topLevelOf(entry.relPath) !== null) {
			yield entry.file.name
		}
	}
}

// The collected tree without the top-level directories named in `names`.
function withoutTopLevel(collected: CollectedDirectoryUpload, names: ReadonlySet<string>): CollectedDirectoryUpload {
	const kept = (relPath: string): boolean => !names.has(topLevelOf(relPath) ?? relPath)

	return {
		dirs: collected.dirs.filter(kept),
		files: collected.files.filter(entry => kept(entry.relPath)),
		skipped: collected.skipped
	}
}

// The collected tree under the names its top-level conflicts gave: a renamed directory's paths start with its new
// name, a renamed file uploads under its new one.
function renameTopLevel(collected: CollectedDirectoryUpload, plan: TopLevelPlan): CollectedDirectoryUpload {
	if (plan.directoryRenames.size === 0 && plan.fileRenames.size === 0) {
		return collected
	}

	const renamed = (relPath: string): string => {
		const top = topLevelOf(relPath)
		const to = plan.directoryRenames.get(top ?? relPath)

		return to === undefined ? relPath : top === null ? to : `${to}${relPath.slice(top.length)}`
	}

	return {
		dirs: collected.dirs.map(renamed),
		files: collected.files.map(entry => {
			const fileRename = topLevelOf(entry.relPath) === null ? plan.fileRenames.get(entry.relPath) : undefined

			return fileRename === undefined ? { ...entry, relPath: renamed(entry.relPath) } : { ...entry, rename: fileRename }
		}),
		skipped: collected.skipped
	}
}

// One top-level entry of a pick or a drop, as it will be named in the target: a HEIC file's converted name.
interface TopLevelCandidate {
	local: string
	name: string
	isDirectory: boolean
}

// A drop's entries as dropped; a picked directory's one top-level directory (every file's path starts with it).
function topLevelCandidates(input: DirectoryUploadInput): { local: string; isDirectory: boolean }[] {
	if (input.kind === "entries") {
		return input.entries
			.filter(entry => !isOsJunkName(entry.name))
			.map(entry => ({ local: entry.name, isDirectory: entry.isDirectory }))
	}

	const seen = new Map<string, boolean>()

	for (const file of input.files) {
		const top = topLevelOf(file.webkitRelativePath)

		if (!file.webkitRelativePath.split("/").some(isOsJunkName)) {
			seen.set(top ?? file.webkitRelativePath, top !== null)
		}
	}

	return [...seen].map(([local, isDirectory]) => ({ local, isDirectory }))
}

// What the top-level conflicts were answered with, by local name. `release` gives up the claims on the top-level names,
// once the upload ended.
interface TopLevelPlan {
	readonly skip: ReadonlySet<string>
	readonly directoryRenames: ReadonlyMap<string, string>
	readonly fileRenames: ReadonlyMap<string, UploadRename>
	readonly merges: ReadonlyMap<string, DriveItem | undefined>
	readonly nested: NestedPolicy
	// Local name to upload name, for the top-level names that change.
	readonly remoteNames: ReadonlyMap<string, string>
	readonly release: () => void
}

// Checks the top-level names against the target (startUploads' check) and asks about the conflicts. Never throws:
// without a listing to check against, everything uploads as picked.
async function planTopLevel(parentUuid: string | null, entries: { local: string; isDirectory: boolean }[]): Promise<TopLevelPlan> {
	const remoteNames = await remoteNameMap(entries.map(entry => entry.local))
	const named = entries.map(entry => ({ ...entry, remote: remoteNames.get(entry.local) ?? entry.local }))
	const convertHeic = named.some(entry => !entry.isDirectory && isHeicUploadName(entry.remote))
		? await defaultHeicUploadDeps.readPreference().catch(() => false)
		: false
	const candidates: TopLevelCandidate[] = named.map(({ remote, ...entry }) => ({
		...entry,
		name: convertHeic && !entry.isDirectory && isHeicUploadName(remote) ? renameToJpg(remote) : remote
	}))
	const held = await namesHeldIn(parentUuid)
	// Synchronous from the claims read to the claims made: no other check can pass in between.
	const conflicts = held === null ? [] : findNameConflicts(candidates, withClaims(held, parentUuid))
	const releases = candidates.map(candidate => claimUploadName(parentUuid, candidate.name, candidate.isDirectory ? "directory" : "file"))
	const skip = new Set<string>()
	const directoryRenames = new Map<string, string>()
	const fileRenames = new Map<string, UploadRename>()
	const merges = new Map<string, DriveItem | undefined>()
	let nested: NestedPolicy = "replace"

	if (held !== null && conflicts.length > 0) {
		const answer = await askNameConflicts({ operation: "upload", parentUuid, conflicts })
		const names = resolveNames({ candidates, held, conflicts, answer })

		nested = answer?.nested ?? nested

		for (const { index } of conflicts) {
			const candidate = candidates[index]
			const name = names[index]

			if (candidate === undefined || name === undefined) {
				continue
			}

			switch (name.action) {
				case "skip":
					skip.add(candidate.local)
					releases[index]?.()

					break
				case "rename":
					releases[index]?.()
					releases.push(claimUploadName(parentUuid, name.name, candidate.isDirectory ? "directory" : "file"))

					if (candidate.isDirectory) {
						directoryRenames.set(candidate.local, name.name)
					} else {
						fileRenames.set(candidate.local, { from: candidate.name, to: name.name })
					}

					break
				case "merge":
					merges.set(candidate.local, held.get(nameCollisionKey(candidate.name))?.item)

					break
				case "keep":
					break
			}
		}
	}

	return {
		skip,
		directoryRenames,
		fileRenames,
		merges,
		nested,
		remoteNames,
		release: () => {
			for (const release of releases) {
				release()
			}
		}
	}
}
