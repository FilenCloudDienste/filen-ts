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
import { retryFailedRuns, type RetrySettle } from "@/features/transfers/lib/retry"
import { sdkApi } from "@/lib/sdk/client"
import { runCreateDirectory, type CreateDirectoryDeps } from "@/features/drive/lib/createDirectory"
import type { DriveItem } from "@/features/drive/lib/item"
import { claimUploadName } from "@/features/drive/lib/uploadClaims"
import {
	claimUnconvertedName,
	findNameConflicts,
	namesHeldIn,
	nestedPolicyOf,
	resolveNames,
	withClaims,
	type NestedPolicy
} from "@/features/drive/lib/nameConflicts"
import { askNameConflicts } from "@/features/drive/lib/nameConflictAsk"
import {
	defaultDirectoryMergeDeps,
	nestedDirectoryDecision,
	nestedFileDecision,
	nestedUnconvertedDecision,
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
	heicRetryFile,
	newUploadBatchRef,
	startUploadsAgain,
	uploadBatchControl,
	withPreparedName,
	type RunUploadDeps,
	type UploadNames,
	type UploadRename,
	type QuotaStop,
	type UploadBatchControl,
	type UploadOutcome
} from "@/features/drive/lib/upload"
import { networkFailureTime } from "@/features/transfers/lib/settle"
import {
	useTransfersStore,
	type FailedDirectory,
	type RetryOrigin,
	type UploadBatchRef,
	type UploadBatchTotals
} from "@/features/transfers/store/useTransfersStore"
import {
	defaultHeicUploadDeps,
	heicUploadConversionEnabled,
	isHeicUploadName,
	renameToJpg,
	withConvertedHeic,
	type HeicUploadDeps
} from "@/features/drive/lib/heicUpload"
import { batchListingPatches, driveListingQueryUpdate } from "@/features/drive/queries/drive"
import { checkUploadQuota, ensureUploadQuota, refuseForQuota } from "@/features/drive/lib/quota"

// Directory upload: pick/drop a whole directory and recreate its sub-directory tree in the current
// listing, uploading every file into its recreated parent. The wasm SDK has no recursive-upload
// primitive, so this module walks the picked tree in JS, creates each sub-directory
// parent-before-child via runCreateDirectory (createDirectory.ts — the RAW worker op only caches
// worker-side, it never patches the query cache, so a created sub-directory would stay invisible
// until a refetch), then fans the files out through runUpload (upload.ts). Each top-level directory is
// one run with one row, which its files move; only a file that fails, or a directory that fails with all of its tree, gets
// a row of its own.

// A top-level entry's key: the first segment of every path below it, its name unless another entry of the same drop has
// that name (dropped from two directories), told apart by a mark no name can hold. The key addresses the entry in the walk,
// the plan and the runs; pickedPath takes the mark off again for every name that leaves them.
const KEY_MARK = "\u0000"

function topLevelKey(name: string, taken: { has: (key: string) => boolean; size: number }): string {
	return taken.has(name) ? `${name}${KEY_MARK}${String(taken.size)}` : name
}

function topLevelKeys(entries: readonly FileSystemEntry[]): string[] {
	const keys = new Set<string>()

	for (const entry of entries) {
		keys.add(topLevelKey(entry.name, keys))
	}

	return [...keys]
}

function pickedPath(path: string): string {
	const mark = path.indexOf(KEY_MARK)

	if (mark === -1) {
		return path
	}

	const rest = path.indexOf("/", mark)

	return rest === -1 ? path.slice(0, mark) : path.slice(0, mark) + path.slice(rest)
}

// ---------------------------------------------------------------------------
// collectDirectoryUploads — normalize both directory-pick shapes into one flat file list (each
// carrying its directory-relative path) plus the unique sub-directory paths to recreate.
// ---------------------------------------------------------------------------

// `rename` and `unconverted`: a top-level file's names, as its check settled them.
export interface CollectedFile extends UploadNames {
	file: File
	// Its first segment is its top-level entry's key (topLevelKey).
	relPath: string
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
	// `skipped` by the top-level entry they are in, by key.
	skippedIn?: ReadonlyMap<string, number>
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
	const skippedIn = new Map<string, number>()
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
		if (stopped(relPath)) {
			return
		}

		log.warn("upload", "directory walk: skipped unreadable entry", pickedPath(relPath), e)

		const top = topLevelOf(relPath) ?? relPath

		skipped += 1
		skippedIn.set(top, (skippedIn.get(top) ?? 0) + 1)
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

	const keys = topLevelKeys(entries)

	await Promise.all(entries.map((entry, index) => walk(entry, keys[index] ?? entry.name)))

	if (dirs.size === 0 && files.length === 0 && firstError !== undefined) {
		throw firstError.error
	}

	return { dirs: [...dirs], files, skipped, ...(skipped === 0 ? {} : { skippedIn }) }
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

export interface DirectoryTree {
	rootParentUuid: string | null
	dirs: string[]
	files: CollectedFile[]
	skipped?: number
	// Runs startDirectoryUpload already started for top-level directories while they were walked, by key.
	directoryRuns?: ReadonlyMap<string, UploadBatchRef>
	// The top-level directories merged into the existing directory of their name, by key, with that directory's row when a
	// listing held it.
	merges?: ReadonlyMap<string, DriveItem | undefined>
	// What answers every name already taken below them (directoryMerge.ts): one policy, or each directory's own by key.
	nested?: NestedPolicy | ReadonlyMap<string, NestedPolicy>
	// Local name to upload name, for the names the SDK refuses (remoteNameMap). Paths stay local.
	remoteNames?: ReadonlyMap<string, string>
	// How a re-run started (retryActions.ts): an auto-restart's failures are not restarted again.
	origin?: RetryOrigin | undefined
}

export async function runDirectoryUpload(deps: RunDirectoryUploadDeps, tree: DirectoryTree): Promise<void> {
	await runDirectoryUploads(deps, [tree])
}

// Several trees, each into its own directory, as one upload: one summary, one reaction to a storage refusal.
async function runDirectoryUploads(deps: RunDirectoryUploadDeps, picked: readonly DirectoryTree[]): Promise<void> {
	const trees = picked.filter(tree => tree.dirs.length > 0 || tree.files.length > 0 || (tree.skipped ?? 0) > 0)

	if (trees.length === 0) {
		return
	}

	const quotaStop = newQuotaStop()
	const outcomes = await Promise.all(trees.map(tree => uploadTree(deps, tree, quotaStop)))
	const succeeded = outcomes.reduce((sum, outcome) => sum + outcome.succeeded, 0)
	const failed = outcomes.reduce((sum, outcome) => sum + outcome.failed, 0)
	const runIds = new Set(outcomes.flatMap(outcome => outcome.runIds))

	toastSummary(
		succeeded,
		failed,
		{
			complete: "transfers:transfersDirectoryUploadSummaryComplete",
			withFailures: "transfers:transfersDirectoryUploadSummaryCompleteWithFailures"
		},
		{ retry: failed > 0 ? retryFailedRuns(runIds, startUploadsAgain, startDirectoriesAgain) : undefined }
	)

	if (quotaStop.refusal !== undefined) {
		const react = deps.onStorageRefusal ?? reactToStorageRefusal

		react()
	}
}

async function uploadTree(
	deps: RunDirectoryUploadDeps,
	args: DirectoryTree,
	quotaStop: QuotaStop
): Promise<{ succeeded: number; failed: number; runIds: string[] }> {
	const { rootParentUuid, dirs, files, skipped = 0, nested } = args
	const merges = args.merges ?? new Map<string, DriveItem | undefined>()
	// The policy the user answered for the top-level directory a path is in; undefined when none was asked.
	const answeredPolicy = (relPath: string): NestedPolicy | undefined =>
		typeof nested === "string" ? nested : nested?.get(topLevelOf(relPath) ?? relPath)
	const remoteNames = args.remoteNames ?? new Map<string, string>()
	const remote = (local: string): string => remoteNames.get(local) ?? local
	const remotePath = (relPath: string): string => {
		const path = pickedPath(relPath)

		return remoteNames.size === 0 ? path : path.split("/").map(remote).join("/")
	}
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
				directoryRuns.set(relPath, args.directoryRuns?.get(relPath) ?? newUploadBatchRef(rootParentUuid, pickedPath(relPath)))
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

	// What lies directly in each directory, by its path; read only once a directory failed.
	let children: Map<string | null, { dirs: string[]; files: CollectedFile[] }> | undefined

	function childrenOf(relPath: string): { dirs: string[]; files: CollectedFile[] } | undefined {
		if (children === undefined) {
			children = new Map()

			for (const dir of dirs) {
				childrenIn(children, dirnameOf(dir)).dirs.push(dir)
			}

			for (const file of files) {
				childrenIn(children, dirnameOf(file.relPath)).files.push(file)
			}
		}

		return children.get(relPath)
	}

	// Everything below a directory that failed, by path relative to it.
	function subtreeOf(relPath: string): Pick<FailedDirectory, "dirs" | "files"> {
		const from = relPath.length + 1
		const below: string[] = [relPath]
		const filesBelow: { file: File; relPath: string }[] = []

		for (const dir of below) {
			const inside = childrenOf(dir)

			for (const child of inside?.dirs ?? []) {
				below.push(child)
			}

			for (const entry of inside?.files ?? []) {
				filesBelow.push({ file: entry.file, relPath: entry.relPath.slice(from) })
			}
		}

		return { dirs: below.slice(1).map(dir => dir.slice(from)), files: filesBelow }
	}

	// `relPath` could not be created or listed: it fails here, and everything below it with the same reason as its turn
	// comes. The run keeps the whole of it to be run again into `parentUuid`, the directory it was to go into.
	function failDirectory(relPath: string, parentUuid: string | null, name: string, error: ErrorDTO): void {
		const run = directoryRunOf(relPath)

		failedDirs += 1
		dirFailures.set(relPath, error)

		if (run === undefined) {
			return
		}

		batches?.fail(run.id, 1, error)

		if (batches?.failDirectory !== undefined && !isCancelled(run)) {
			batches.failDirectory(
				run.id,
				pickedPath(relPath),
				// Where no conflict was answered, a run again later must not replace what it finds.
				{ parentUuid, name, nested: answeredPolicy(relPath) ?? "keepBoth", remoteNames, ...subtreeOf(relPath) },
				error,
				networkFailureTime(error, args.origin ?? {})
			)
		}
	}

	const orderedDirs = [...dirs].sort((a, b) => pathSegmentDepth(a) - pathSegmentDepth(b))

	for (const relPath of orderedDirs) {
		const local = basenameOf(relPath)
		const name = remote(pickedPath(local))
		const policy = answeredPolicy(relPath) ?? "replace"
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

				const directory = await runDirectories.merged(decision.uuid)

				if (directory.unlisted !== undefined && policy !== "replace") {
					failDirectory(relPath, parent.uuid, name, directory.unlisted)

					return undefined
				}

				mergedUuids.push(decision.uuid)

				return directory
			}

			const createdName = decision.action === "create" ? decision.name : name
			const outcome = await runCreateDirectory(deps.createDirectory, parent.uuid, createdName)

			if (outcome.status === "error") {
				failDirectory(relPath, parent.uuid, createdName, outcome.dto)

				return undefined
			}

			const uuid = outcome.item.data.uuid

			if (run !== undefined && topLevel) {
				batches?.created(run.id, outcome.item)
			}

			const directory = await (decision.action === "merge" ? runDirectories.merged(uuid) : runDirectories.fresh(uuid))

			if (directory.unlisted !== undefined && policy !== "replace") {
				failDirectory(relPath, parent.uuid, createdName, directory.unlisted)

				return undefined
			}

			createdUuids.push(uuid)

			return directory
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
	const [fileOutcomes] = await Promise.all([
		Promise.all(
			files.map(async ({ file: picked, relPath, rename, unconverted }): Promise<UploadOutcome["status"] | "skipped"> => {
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

				const convert = (await convertHeic) && isHeicUploadName(file.name)
				const names: UploadNames = { rename, unconverted }
				const releases: (() => void)[] = []
				// A HEIC file the policy leaves out if it goes up unconverted.
				let skipUnconverted = false

				// A top-level file's name was settled with its conflict, before the run.
				if (dirnameOf(relPath) !== null) {
					const planned = convert ? renameToJpg(file.name) : file.name
					const policy = answeredPolicy(relPath) ?? "replace"
					const decision = nestedFileDecision(parent, planned, policy)

					if (decision.action === "skip") {
						skipFile(run, file.size)

						return "skipped"
					}

					names.rename = decision.name === planned ? undefined : { from: planned, to: decision.name }
					releases.push(claimUploadName(parent.uuid, decision.name, "file"))

					if (convert) {
						const own = nestedUnconvertedDecision(parent, file.name, names.rename !== undefined, policy)

						if (own.action === "skip") {
							skipUnconverted = true
						} else {
							names.unconverted = own.name
							releases.push(claimUploadName(parent.uuid, own.name, "file"))
						}
					}
				}

				try {
					// renameToJpg only rewrites file.name; `relPath` is untouched and still resolved the parent above.
					return await withConvertedHeic(
						deps.heic.convert,
						file,
						convert,
						async prepared => {
							if (isCancelled(run)) {
								return "cancelled"
							}

							// One left unconverted because its batch stopped is refused like the rest, not left out.
							if (skipUnconverted && prepared === file && quotaStop.refusal === undefined) {
								skipFile(run, file.size)

								return "skipped"
							}

							return (
								await runUpload(deps.upload, {
									parentUuid: parent.uuid,
									file: withPreparedName(file, prepared, names),
									batch: run,
									name: pickedPath(relPath),
									source: convert ? heicRetryFile(file, names.rename) : undefined,
									quotaStop,
									origin: args.origin,
									...(run === undefined ? {} : { counted: file.size })
								})
							).status
						},
						() => isCancelled(run) || quotaStop.refusal !== undefined
					)
				} finally {
					for (const release of releases) {
						release()
					}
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

	return {
		succeeded: createdUuids.length + uploadedFiles,
		failed: failedDirs + skipped + fileOutcomes.filter(status => status === "error").length,
		runIds: [...directoryRuns.values(), ...(topLevelFilesRun === undefined ? [] : [topLevelFilesRun])].map(run => run.id)
	}
}

function childrenIn(
	children: Map<string | null, { dirs: string[]; files: CollectedFile[] }>,
	parentPath: string | null
): { dirs: string[]; files: CollectedFile[] } {
	let inside = children.get(parentPath)

	if (inside === undefined) {
		inside = { dirs: [], files: [] }

		children.set(parentPath, inside)
	}

	return inside
}

// ---------------------------------------------------------------------------
// startDirectoryUpload — the menu/dropzone's one call: collect, then run with the real deps. Mirrors
// startUploads' own collect-then-run-with-real-deps shape (upload.ts), one level up (a whole tree
// instead of a flat file list).
// ---------------------------------------------------------------------------

export const defaultDirectoryUploadDeps: RunDirectoryUploadDeps = {
	createDirectory: {
		createDirectory: (parentUuid, name) => sdkApi.createDirectory(parentUuid, name),
		patchListing: driveListingQueryUpdate
	},
	upload: defaultUploadDeps,
	heic: defaultHeicUploadDeps,
	batches: uploadBatchControl,
	batchPatches: batchListingPatches
}

// Runs failed directories again (retryActions.ts, a summary's Retry failed), each into the directory it was to go into and
// under the name decided for it then: nothing is asked again. The directory may exist by now (its create landed and only
// the answer was lost, or it was made since), so unless its files replace anyway it is listed first, as a merge.
// `onStart`: right before its rows appear, never when it is refused.
export async function retryDirectoryUploads(
	directories: readonly FailedDirectory[],
	origin?: RetryOrigin,
	onStart?: () => void
): Promise<void> {
	if (directories.length === 0 || refuseOffline()) {
		return
	}

	const needed = directories.filter(directory => directory.nested !== "skip").flatMap(directory => directory.files)

	if (!(await ensureUploadQuota(sumBytes(needed.map(entry => entry.file.size))))) {
		return
	}

	toastTransferStarted({ direction: "upload", name: directories[0]?.name ?? "", count: directories.length, noun: "items" })

	const releases = directories.map(directory => claimUploadName(directory.parentUuid, directory.name, "directory"))

	try {
		onStart?.()
		await runDirectoryUploads(defaultDirectoryUploadDeps, retryTrees(directories, origin))
	} finally {
		for (const release of releases) {
			release()
		}
	}
}

function startDirectoriesAgain(directories: FailedDirectory[], settle: RetrySettle): Promise<void> {
	return retryDirectoryUploads(directories, undefined, () => {
		settle(true)
	})
}

// One tree per parent, so that two directories naming one remote directory share it as they did in their first run.
function retryTrees(directories: readonly FailedDirectory[], origin: RetryOrigin | undefined): DirectoryTree[] {
	const trees = new Map<string | null, ReturnType<typeof emptyRetryTree>>()

	for (const { parentUuid, name, nested, remoteNames, dirs, files } of directories) {
		const tree = trees.get(parentUuid) ?? emptyRetryTree(parentUuid, origin)
		const key = topLevelKey(name, tree.nested)

		trees.set(parentUuid, tree)
		tree.nested.set(key, nested)
		tree.dirs.push(key)

		if (nested !== "replace") {
			tree.merges.set(key, undefined)
		}

		for (const dir of dirs) {
			tree.dirs.push(`${key}/${dir}`)
		}

		for (const { file, relPath } of files) {
			tree.files.push({ file, relPath: `${key}/${relPath}` })
		}

		for (const [local, remote] of remoteNames) {
			tree.remoteNames.set(local, remote)
		}
	}

	return [...trees.values()]
}

function emptyRetryTree(rootParentUuid: string | null, origin: RetryOrigin | undefined) {
	return {
		rootParentUuid,
		origin,
		dirs: new Array<string>(),
		files: new Array<CollectedFile>(),
		merges: new Map<string, undefined>(),
		nested: new Map<string, NestedPolicy>(),
		remoteNames: new Map<string, string>()
	} satisfies DirectoryTree
}

// A drop's top-level directories, each a run whose row shows from the drop on, scanning while its tree is
// walked. A picked directory's files are known at once, so it needs none.
function scanningRuns(input: DirectoryUploadInput, rootParentUuid: string | null): Map<string, UploadBatchRef> {
	const runs = new Map<string, UploadBatchRef>()

	if (input.kind === "entries") {
		const keys = topLevelKeys(input.entries)

		for (const [index, entry] of input.entries.entries()) {
			if (entry.isDirectory && !isOsJunkName(entry.name)) {
				const ref = newUploadBatchRef(rootParentUuid, entry.name)

				runs.set(keys[index] ?? entry.name, ref)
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

	// Checked before any sub-directory is created, so a blocked upload leaves nothing behind. The files of a directory
	// merged with Skip are left out, as those it already holds need no storage and only its listings tell which: such a
	// merge that does not fit is stopped by the server instead, part of it uploaded.
	// The names below the top level are resolved alongside the quota check; the plan resolved the top level's.
	const needed = collected.files.filter(entry => plan.nested.get(topLevelOf(entry.relPath) ?? "") !== "skip")
	const [verdict, nestedNames] = await Promise.all([
		checkUploadQuota(sumBytes(needed.map(entry => entry.file.size))),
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
		toastTransferStarted(
			{ direction: "upload", name: pickedPath(topLevel[0] ?? ""), count: topLevel.length, noun: "items" },
			scanningToastId
		)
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

// The collected tree without the top-level entries of `keys`, what could not be read of them included.
function withoutTopLevel(collected: CollectedDirectoryUpload, keys: ReadonlySet<string>): CollectedDirectoryUpload {
	const kept = (relPath: string): boolean => !keys.has(topLevelOf(relPath) ?? relPath)
	let skipped = collected.skipped

	for (const key of keys) {
		skipped -= collected.skippedIn?.get(key) ?? 0
	}

	return {
		dirs: collected.dirs.filter(kept),
		files: collected.files.filter(entry => kept(entry.relPath)),
		skipped
	}
}

// The collected tree under the names its top-level conflicts gave: a renamed directory's paths start with its new
// name, a renamed file uploads under its new one, a HEIC file left unconverted under the one settled for that.
function renameTopLevel(collected: CollectedDirectoryUpload, plan: TopLevelPlan): CollectedDirectoryUpload {
	if (plan.directoryRenames.size === 0 && plan.fileRenames.size === 0 && plan.unconverted.size === 0) {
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
			return topLevelOf(entry.relPath) === null
				? { ...entry, rename: plan.fileRenames.get(entry.relPath), unconverted: plan.unconverted.get(entry.relPath) }
				: { ...entry, relPath: renamed(entry.relPath) }
		}),
		skipped: collected.skipped
	}
}

// One top-level entry of a pick or a drop, as it will be named in the target: a HEIC file's converted name.
interface TopLevelCandidate {
	// Its key (topLevelKey).
	local: string
	name: string
	isDirectory: boolean
	// The HEIC file's own name in the target.
	heic?: string
}

// A drop's entries as dropped; a picked directory's one top-level directory (every file's path starts with it).
function topLevelCandidates(input: DirectoryUploadInput): { local: string; isDirectory: boolean }[] {
	if (input.kind === "entries") {
		const keys = topLevelKeys(input.entries)

		return input.entries
			.map((entry, index) => ({ local: keys[index] ?? entry.name, isDirectory: entry.isDirectory }))
			.filter(entry => !isOsJunkName(pickedPath(entry.local)))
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

// What the top-level conflicts were answered with, by key. `release` gives up the claims on the top-level names,
// once the upload ended.
interface TopLevelPlan {
	readonly skip: ReadonlySet<string>
	readonly directoryRenames: ReadonlyMap<string, string>
	readonly fileRenames: ReadonlyMap<string, UploadRename>
	// A HEIC file's name if it goes up unconverted.
	readonly unconverted: ReadonlyMap<string, string>
	readonly merges: ReadonlyMap<string, DriveItem | undefined>
	// Each merge's policy.
	readonly nested: ReadonlyMap<string, NestedPolicy>
	// Local name to upload name, for the top-level names that change.
	readonly remoteNames: ReadonlyMap<string, string>
	readonly release: () => void
}

// Checks the top-level names against the target (startUploads' check) and asks about the conflicts. Never throws:
// without a listing to check against, everything uploads as picked.
async function planTopLevel(parentUuid: string | null, entries: { local: string; isDirectory: boolean }[]): Promise<TopLevelPlan> {
	const remoteNames = await remoteNameMap(entries.map(entry => pickedPath(entry.local)))
	const named = entries.map(entry => {
		const local = pickedPath(entry.local)

		return { ...entry, remote: remoteNames.get(local) ?? local }
	})
	const convertHeic = named.some(entry => !entry.isDirectory && isHeicUploadName(entry.remote))
		? await defaultHeicUploadDeps.readPreference().catch(() => false)
		: false
	const candidates: TopLevelCandidate[] = named.map(({ remote, ...entry }) =>
		convertHeic && !entry.isDirectory && isHeicUploadName(remote)
			? { ...entry, name: renameToJpg(remote), heic: remote }
			: { ...entry, name: remote }
	)
	const held = await namesHeldIn(parentUuid)
	// Synchronous from the claims read to the claims made: no other check can pass in between.
	const conflicts = held === null ? [] : findNameConflicts(candidates, withClaims(held, parentUuid))
	const releases = candidates.map(candidate => claimUploadName(parentUuid, candidate.name, candidate.isDirectory ? "directory" : "file"))
	const skip = new Set<string>()
	const directoryRenames = new Map<string, string>()
	const fileRenames = new Map<string, UploadRename>()
	const unconverted = new Map<string, string>()
	const merges = new Map<string, DriveItem | undefined>()
	const nested = new Map<string, NestedPolicy>()

	const settleUnconverted = (candidate: TopLevelCandidate): void => {
		if (candidate.heic !== undefined) {
			const own = claimUnconvertedName(held, parentUuid, candidate.heic, fileRenames.has(candidate.local))

			unconverted.set(candidate.local, own.name)
			releases.push(own.release)
		}
	}

	const conflicting = new Set(conflicts.map(conflict => conflict.index))

	for (const [index, candidate] of candidates.entries()) {
		if (!conflicting.has(index)) {
			settleUnconverted(candidate)
		}
	}

	if (held !== null && conflicts.length > 0) {
		const answer = await askNameConflicts({ operation: "upload", parentUuid, conflicts })
		const names = resolveNames({ candidates, held, conflicts, answer })

		for (const [position, { index }] of conflicts.entries()) {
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
						settleUnconverted(candidate)
					}

					break
				case "merge":
					merges.set(candidate.local, held.get(nameCollisionKey(candidate.name))?.item)

					if (answer !== null) {
						nested.set(candidate.local, nestedPolicyOf(answer, position))
					}

					break
				case "keep":
					settleUnconverted(candidate)

					break
			}
		}
	}

	return {
		skip,
		directoryRenames,
		fileRenames,
		unconverted,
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
