import type { File as SdkFile } from "@filen/sdk-rs"
import { refuseOffline } from "@/lib/refuseOffline"
import { hashKey } from "@tanstack/react-query"
import { sumBytes } from "@filen/shared"
import { sdkApi } from "@/lib/sdk/client"
import { runOp, type VoidActionOutcome } from "@/lib/actions/outcome"
import { toastSummary } from "@/lib/actions/bulkToast"
import { retryFailedRuns } from "@/features/transfers/lib/retry"
import { toastTransferStarted } from "@/features/transfers/lib/transferStartToast"
import { openProgressChannel } from "@/features/transfers/lib/progressChannel"
import { asErrorDTO, type ErrorDTO } from "@/lib/sdk/errors"
import { queryClient } from "@/queries/client"
import { cachedQueriesWithPrefix } from "@/queries/patch"
import { asDirectoryOrFile, narrowItem, type DriveItem } from "@/features/drive/lib/item"
import {
	DIRECTORY_SIZE_STALE_TIME,
	DRIVE_LISTING_KEY_PREFIX,
	directorySizeQueryKey,
	findCachedListingItem,
	normalizeParentUuid,
	queueListingCreate
} from "@/features/drive/queries/drive"
import { accountQueryGet, fetchAccountFresh, markAccountStale } from "@/queries/account"
import { openStorageFull } from "@/features/shell/store/useReminderStore"
import {
	useTransfersStore,
	type FailedDirectory,
	type RetryOrigin,
	type Transfer,
	type TransfersStore,
	type UploadBatchRef,
	type UploadBatchTotals
} from "@/features/transfers/store/useTransfersStore"
import { networkFailureTime, settleTransferFailure } from "@/features/transfers/lib/settle"
import { logTransferFailure } from "@/features/transfers/lib/diagnostics"
import {
	defaultHeicUploadDeps,
	heicUploadConversionEnabled,
	isHeicUploadCandidate,
	renameToJpg,
	withConvertedHeic
} from "@/features/drive/lib/heicUpload"
import { warmUploadThumbnail } from "@/features/drive/lib/thumbGenerators"
import { holdUploadEchoes } from "@/features/drive/lib/uploadEchoes"
import { addAccountStorageUsed, ensureUploadQuota } from "@/features/drive/lib/quota"
import { claimUploadName } from "@/features/drive/lib/uploadClaims"
import { claimUnconvertedName, findNameConflicts, namesHeldIn, resolveNames, withClaims } from "@/features/drive/lib/nameConflicts"
import { askNameConflicts } from "@/features/drive/lib/nameConflictAsk"
import { fileNamed, namedForUpload } from "@/features/drive/lib/uploadNames"

// Injected collaborators so a single upload attempt is unit-testable without a worker or a query
// client — mirrors runCreateDirectory's shape (features/drive/lib/createDirectory.ts). `store` needs `remove`
// too now: a Cancelled rejection drops the row entirely (mirrors runDownload). `cancel` is what
// quotaStopFailure (reached from runUpload's catch) uses to stop the batch's other in-flight files once the server
// refused one for storage. Progress
// reaches the store on its own, through the worker's one progress channel (progressChannel.ts); `runId`
// names the directory run whose stop and pause the file shares.
export interface RunUploadDeps {
	upload: (parentUuid: string | null, transferId: string, file: File, runId?: string) => Promise<SdkFile>
	cancel?: (transferId: string) => void
	store: Pick<TransfersStore, "add" | "settle" | "setItem" | "remove" | "startRunFile" | "settleRunFile"> &
		Partial<Pick<TransfersStore, "setRetry">>
	// Splices the landed file into its parent listing (queueListingCreate: batched with the other
	// creates, its own socket echo included).
	patchCreated: (parentUuid: string | null, item: DriveItem) => void
	// Optional (mirrors `cancel` above), and unused by runUpload itself: the batch callers
	// (startUploads, runDirectoryUpload) invoke it once after their whole fan-out rather than once per
	// file, see invalidateUploadedDirectorySizes. Tests that don't care about sizes simply omit it.
	invalidateDirectorySizes?: typeof invalidateUploadedDirectorySizes
	// Optional for the same DI reason: the account's storage used moved (see queries/account.ts's
	// markAccountStale).
	markAccountStale?: () => void
	// Optional for the same DI reason: the cached storage used, bumped so the next quota pre-flight
	// counts this upload (see quota.ts's addAccountStorageUsed).
	addStorageUsed?: (bytes: bigint) => void
	// Optional for the same DI reason: turns the bytes still in hand into this file's
	// thumbnail instead of letting the listing download them straight back. Synchronous and
	// fire-and-forget by contract — see warmUploadThumbnail (thumbGenerators.ts) for why.
	warmThumbnail?: (uploaded: SdkFile, file: File) => void
	// Optional for the same DI reason: holds the socket echoes of the file's name in its directory until the
	// upload settled, so its own result lands the row and that warm claims the thumbnail first (uploadEchoes.ts).
	// Returns the release, called once the upload settled either way.
	holdEchoes?: (parentUuid: string | null, name: string) => () => void
}

export type UploadOutcome = VoidActionOutcome | { status: "cancelled" }

// One batch's reaction to the server refusing a file for storage. The server judges each file against a
// storage-used figure that lags behind parallel uploads, so once one is refused the rest are stopped too:
// each file still uploading or waiting ends as an error row carrying that refusal (never removed like a
// cancel), so the list of what did not upload survives.
export interface QuotaStop {
	refusal: ErrorDTO | undefined
	readonly inFlight: Set<string>
}

export function newQuotaStop(): QuotaStop {
	return { refusal: undefined, inFlight: new Set() }
}

export function isStorageRefusal(dto: ErrorDTO): boolean {
	return dto.kind === "MaxStorageReached"
}

// A plain upload's row, as runUpload adds it; startUploads adds a whole selection's in one write.
export function uploadRow(file: File, parentUuid: string | null, batch: UploadBatchRef | undefined): Omit<Transfer, "paused"> {
	return {
		id: crypto.randomUUID(),
		direction: "upload",
		name: file.name,
		size: file.size,
		bytesTransferred: 0,
		status: "uploading",
		parentUuid,
		startedAt: Date.now(),
		...(batch !== undefined ? { batch } : {})
	}
}

// One upload attempt: register it in the transfers store, stream it through the injected `upload` op (its
// progress reaches the store through the worker's progress channel), then settle the store and — only on
// success — patch the destination listing so the new file appears without a refetch. `Cancelled` (the
// SDK's abort rejection kind — see sdk.worker.ts's uploadFile) removes the row entirely rather than
// leaving a finished entry behind (mobile parity: an aborted transfer has no history). Never throws;
// LABEL-FIRST via runOp/asErrorDTO, mirroring every VoidActionOutcome helper in
// features/drive/lib/actions.ts and features/contacts/lib/actions.ts, plus a "cancelled" arm so a summary
// never counts a cancelled file as uploaded.
// A file of a directory run gets no row: it moves its run's, and only a failure leaves one of its own,
// named `name` (its path in the picked tree). `counted` is the size its run was sized with for it; `row`
// is a row startUploads already added.
export async function runUpload(
	deps: RunUploadDeps,
	args: {
		parentUuid: string | null
		file: File
		batch?: UploadBatchRef | undefined
		counted?: number
		name?: string
		row?: Omit<Transfer, "paused">
		// Plain files of one batch share it (startUploads).
		quotaStop?: QuotaStop
		// How a re-run started (retryActions.ts), kept on its failed row's payload.
		origin?: RetryOrigin | undefined
	}
): Promise<UploadOutcome> {
	const { parentUuid, file, batch } = args

	if (batch?.directoryName !== undefined) {
		return runRunFileUpload(deps, { ...args, batch })
	}

	const row = args.row ?? uploadRow(file, parentUuid, batch)
	const { id } = row

	if (args.row === undefined) {
		deps.store.add(row, args.counted)
	}

	const stop = args.quotaStop

	// Refused before it started: nothing to upload against a full account.
	if (stop?.refusal !== undefined) {
		logTransferFailure(id, stop.refusal)
		deps.store.settle(id, "error", stop.refusal)
		deps.store.setRetry?.(id, { kind: "upload", file, ...args.origin })

		return { status: "error", dto: stop.refusal }
	}

	stop?.inFlight.add(id)

	return await withEchoesHeld(deps, parentUuid, file, async () => {
		let uploaded: SdkFile
		try {
			uploaded = await runOp(deps.upload(parentUuid, id, file))
		} catch (e) {
			stop?.inFlight.delete(id)

			const failure = quotaStopFailure(deps, stop, asErrorDTO(e))

			return settleTransferFailure(deps.store, id, failure, { kind: "upload", file, ...args.origin })
				? { status: "cancelled" }
				: { status: "error", dto: failure }
		}

		stop?.inFlight.delete(id)

		deps.store.settle(id, "done")
		deps.store.setItem(id, narrowItem(uploaded))
		landUpload(deps, parentUuid, uploaded, file)

		return { status: "success" }
	})
}

// Runs one file's upload with the socket echoes of its name held (RunUploadDeps.holdEchoes), released once it
// settled: after its own result landed the row, or after it failed.
async function withEchoesHeld(
	deps: Pick<RunUploadDeps, "holdEchoes">,
	parentUuid: string | null,
	file: File,
	upload: () => Promise<UploadOutcome>
): Promise<UploadOutcome> {
	const release = deps.holdEchoes?.(parentUuid, file.name)

	try {
		return await upload()
	} finally {
		release?.()
	}
}

// The first storage refusal stops the batch's other files (their aborts reject as Cancelled, read back here
// as that refusal); any other failure is the file's own.
function quotaStopFailure(deps: RunUploadDeps, stop: QuotaStop | undefined, dto: ErrorDTO): ErrorDTO {
	if (stop === undefined) {
		return dto
	}

	if (stop.refusal !== undefined && dto.kind === "Cancelled") {
		return stop.refusal
	}

	if (stop.refusal === undefined && isStorageRefusal(dto)) {
		stop.refusal = dto

		for (const other of stop.inFlight) {
			deps.cancel?.(other)
		}
	}

	return dto
}

// A run's files share its stop and pause controls, so a storage stop cancels the run by its id.
async function runRunFileUpload(
	deps: RunUploadDeps,
	args: {
		parentUuid: string | null
		file: File
		batch: UploadBatchRef
		counted?: number
		name?: string
		quotaStop?: QuotaStop
		origin?: RetryOrigin | undefined
	}
): Promise<UploadOutcome> {
	const { parentUuid, file, batch } = args
	const id = crypto.randomUUID()
	const stop = args.quotaStop

	deps.store.startRunFile({ id, batchId: batch.id, size: file.size, ...(args.counted === undefined ? {} : { counted: args.counted }) })

	if (stop?.refusal !== undefined) {
		logTransferFailure(id, stop.refusal)
		deps.store.settleRunFile(id, "error", stop.refusal, { name: args.name ?? file.name, parentUuid, file })

		return { status: "error", dto: stop.refusal }
	}

	stop?.inFlight.add(batch.id)

	return await withEchoesHeld(deps, parentUuid, file, async () => {
		let uploaded: SdkFile
		try {
			uploaded = await runOp(deps.upload(parentUuid, id, file, batch.id))
		} catch (e) {
			const dto = quotaStopFailure(deps, stop, asErrorDTO(e))

			if (dto.kind === "Cancelled") {
				deps.store.settleRunFile(id, "cancelled")

				return { status: "cancelled" }
			}

			const networkFailedAt = networkFailureTime(dto, args.origin ?? {})

			logTransferFailure(id, dto)
			deps.store.settleRunFile(id, "error", dto, {
				name: args.name ?? file.name,
				parentUuid,
				file,
				...(networkFailedAt === undefined ? {} : { networkFailedAt })
			})

			return { status: "error", dto }
		}

		deps.store.settleRunFile(id, "done")
		landUpload(deps, parentUuid, uploaded, file)

		return { status: "success" }
	})
}

// What a landed file changes: its listing, the account's storage used, and (with the browser File still in hand) its
// thumbnail. The desktop app's native uploads have no File (nativeTransfers.ts).
export function landUpload(
	deps: Pick<RunUploadDeps, "patchCreated" | "markAccountStale" | "addStorageUsed" | "warmThumbnail">,
	parentUuid: string | null,
	uploaded: SdkFile,
	file?: File
): void {
	// BEFORE the listing patch, and that ordering is the whole point: patching the row in makes its
	// tile ask for a thumbnail on the very next commit, so the warm has to have claimed the uuid by
	// then or the tile starts downloading the file this upload just sent. Sequenced after the upload
	// itself resolved (never overlapped with it) — both read the same browser File, and while
	// Blob.stream() does hand out a fresh reader per call, there is no reason to have the SDK read the
	// same local file twice at once.
	if (file !== undefined) {
		deps.warmThumbnail?.(uploaded, file)
	}

	deps.patchCreated(parentUuid, narrowItem(uploaded))
	deps.markAccountStale?.()
	deps.addStorageUsed?.(uploaded.size)
}

// Marks every cached recursive size an upload batch moved: the target directory, each ancestor a cached
// listing can name (walked through the listing cache, no request), and every directory the batch
// created (all descendants of the target, so they need no walk of their own). dirSize entries have no
// observers (useDriveDirectorySizes prefetches), so a plain invalidation only marks them stale; one that
// is a row of a listing on screen is refetched at once instead, or that row keeps its pre-upload size
// (for a directory the batch created, the near-empty size prefetched the moment it was patched in).
// The rest refetch when a listing showing them next mounts. A size read within DIRECTORY_SIZE_STALE_TIME is left as it
// is: the server answers from its own cache for that long, so reading it again would only restart the wait.
export function invalidateUploadedDirectorySizes(parentUuid: string | null, createdDirectoryUuids: readonly string[] = []): void {
	const targets = new Set<string>(createdDirectoryUuids)

	for (let uuid = parentUuid; uuid !== null && !targets.has(uuid);) {
		targets.add(uuid)

		const item = findCachedListingItem(uuid)

		uuid = item === undefined ? null : asDirectoryOrFile(item).data.parent
	}

	// Only sizes something cached: a directory the batch created that no listing showed has none.
	const queryCache = queryClient.getQueryCache()
	const now = Date.now()

	for (const uuid of targets) {
		const cached = queryCache.get(hashKey(directorySizeQueryKey(uuid)))

		if (cached === undefined || now - cached.state.dataUpdatedAt < DIRECTORY_SIZE_STALE_TIME) {
			targets.delete(uuid)
		}
	}

	if (targets.size === 0) {
		return
	}

	const displayed = new Set<string>()

	for (const query of cachedQueriesWithPrefix(DRIVE_LISTING_KEY_PREFIX).filter(query => query.isActive())) {
		for (const item of queryClient.getQueryData<DriveItem[]>(query.queryKey) ?? []) {
			if (targets.delete(item.data.uuid)) {
				displayed.add(item.data.uuid)
			}
		}
	}

	// One pass over the query cache per refetch type, however many directories the batch touched.
	for (const [uuids, refetchType] of [
		[displayed, "all"],
		[targets, "active"]
	] as const) {
		if (uuids.size > 0) {
			void queryClient.invalidateQueries({ predicate: query => isDirectorySizeKeyIn(query.queryKey, uuids), refetchType })
		}
	}
}

function isDirectorySizeKeyIn(queryKey: readonly unknown[], uuids: ReadonlySet<string>): boolean {
	const [scope, kind] = directorySizeQueryKey("")
	const uuid = queryKey[2]

	return queryKey[0] === scope && queryKey[1] === kind && typeof uuid === "string" && uuids.has(uuid)
}

// The real wiring behind RunUploadDeps.upload: crosses to the sdk worker, its progress coming back through
// the worker's one progress channel (opened ahead of the op, see progressChannel.ts).
// `cancel` mirrors defaultDownloadDeps.cancel (download.ts): fire-and-forget straight to the worker, used to stop
// a batch's other files after a storage refusal (quotaStopFailure). `useTransfersStore.getState()` grabs the store's ACTIONS once — they're
// stable references for the store's entire lifetime (zustand never reassigns them), so reading them
// here at module scope is safe as non-render orchestration code, unlike reading state itself outside
// a selector hook. Exported so uploadDirectory.ts's own defaultDirectoryUploadDeps can reuse this
// exact wiring for its per-file uploads instead of re-declaring it.
export const defaultUploadDeps: RunUploadDeps = {
	upload: (parentUuid, id, file, runId) => {
		openProgressChannel()

		return sdkApi.uploadFile(parentUuid, id, file, runId)
	},
	cancel: id => {
		void sdkApi.cancelTransfer(id)
	},
	store: useTransfersStore.getState(),
	patchCreated: queueListingCreate,
	invalidateDirectorySizes: invalidateUploadedDirectorySizes,
	markAccountStale,
	addStorageUsed: addAccountStorageUsed,
	warmThumbnail: warmUploadThumbnail,
	holdEchoes: holdUploadEchoes
}

// The run side of the transfers store's upload runs (UploadBatch), which the target directory's listing
// shows while they run. Injected into the directory upload; plain uploads use it directly.
export interface UploadBatchControl {
	// Sized at `totals` from the start, so its row shows the whole size and time left at once. A directory
	// run started `scanning` is sized again once its walk is done.
	start: (ref: UploadBatchRef, totals: UploadBatchTotals, options?: { scanning: boolean }) => void
	isCancelled: (id: string) => boolean
	// `skippedBytes`: the size of the files among the items, which the run was sized with.
	fail: (id: string, count: number, error?: ErrorDTO, skippedBytes?: number) => void
	// A directory that failed, with what is below it, on a row it is retried from (failRunDirectory). Its items are
	// counted by `fail`.
	failDirectory?: (id: string, path: string, directory: FailedDirectory, error: ErrorDTO, networkFailedAt?: number) => void
	// Files the run was sized with that a merge leaves out (their names taken).
	skip?: (id: string, count: number, bytes: number) => void
	// A directory run's top-level directory exists: its row's "Show in directory" opens it.
	created: (id: string, item: DriveItem) => void
	end: (id: string) => void
}

export const uploadBatchControl: UploadBatchControl = {
	start: (ref, totals, options) => {
		const fresh = useTransfersStore.getState().uploadBatches[ref.id] === undefined

		useTransfersStore.getState().startUploadBatch(ref, totals, options)

		// Ahead of any file of it, so a pause or stop made meanwhile holds for all of them.
		if (fresh && ref.directoryName !== undefined) {
			void sdkApi.openTransferRun(ref.id)
		}
	},
	isCancelled: id => useTransfersStore.getState().uploadBatches[id]?.cancelled === true,
	fail: (id, count, error, skippedBytes) => {
		useTransfersStore.getState().failUploadBatchItems(id, count, error, skippedBytes)
	},
	failDirectory: (id, path, directory, error, networkFailedAt) => {
		useTransfersStore.getState().failRunDirectory(id, path, directory, error, networkFailedAt)
	},
	skip: (id, count, bytes) => {
		useTransfersStore.getState().skipUploadBatchItems(id, count, bytes)
	},
	created: (id, item) => {
		useTransfersStore.getState().setItem(id, item)
	},
	end: id => {
		const directoryRun = useTransfersStore.getState().uploadBatches[id]?.ref.directoryName !== undefined

		useTransfersStore.getState().endUploadBatch(id)

		if (directoryRun) {
			void sdkApi.releaseJob(id)
		}
	}
}

// Runs that never got to upload, their walk failed or the quota blocked them: they leave with their rows.
export function discardUploadRuns(ids: ReadonlySet<string>): void {
	if (ids.size === 0) {
		return
	}

	useTransfersStore.getState().discardUploadBatches(ids)

	for (const id of ids) {
		void sdkApi.releaseJob(id)
	}
}

// A new run into `parentUuid`. Keyed to the listing that shows it, which names the root null: a drop on
// the sidebar's root names it by uuid. `id`: a native run's own (nativeTransfers.ts).
export function newUploadBatchRef(parentUuid: string | null, directoryName?: string, id: string = crypto.randomUUID()): UploadBatchRef {
	const listingParentUuid = normalizeParentUuid(parentUuid, accountQueryGet()?.rootDirUuid ?? "")

	return {
		id,
		parentUuid: listingParentUuid,
		...(directoryName !== undefined ? { directoryName } : {})
	}
}

// A name a conflict gave an upload (Keep both): `from` is the name its check planned for it (a HEIC file's ".jpg"
// once converted), `to` the one it uploads under.
export interface UploadRename {
	from: string
	to: string
}

// The names a file's check settled. `unconverted`: a HEIC file's in case it goes up as it is, its check having been for
// the converted name (claimUnconvertedName).
export interface UploadNames {
	rename?: UploadRename | undefined
	unconverted?: string | undefined
}

// `file` under the name its conflict gave it, once it carries the name its check planned (a HEIC file only when
// converted). Blob parts are referenced, never copied.
function withUploadName(file: File, rename: UploadRename | undefined): File {
	return rename?.from === file.name ? fileNamed(file, rename.to) : file
}

// `prepared`, what withConvertedHeic made of `file`, under the name it uploads as.
export function withPreparedName(file: File, prepared: File, names: UploadNames): File {
	return names.unconverted !== undefined && prepared === file
		? fileNamed(file, names.unconverted)
		: withUploadName(prepared, names.rename)
}

// One file of a batch: the names it uploads under, and the release of their claims (uploadClaims.ts).
interface PlannedUpload extends UploadNames {
	file: File
	release: () => void
}

// Uploads picked or dropped files into `parentUuid`. Their names are checked first against what the directory holds
// (its listing from the cache, read once when none is current) and what other uploads of this tab are about to create
// there, and against each other: the files clashing with nothing start at once, the others once the user answered the
// conflict prompt for them (Replace makes a new version, Keep both a numbered name, Skip leaves one out). Without a
// listing to check against (none held, none readable) every file starts as picked. Offline, nothing starts. A name the
// SDK refuses uploads under its encoded form, and the OS's junk is left out (uploadNames.ts). `origin` is how a re-run
// started (retryActions.ts).
export async function startUploads(picked: File[], parentUuid: string | null, origin?: RetryOrigin): Promise<void> {
	if (picked.length === 0 || refuseOffline()) {
		return
	}

	// The names, the conversion preference and the target's names are read together.
	const [files, convertHeic, held] = await Promise.all([
		namedForUpload(picked),
		heicUploadConversionEnabled(defaultHeicUploadDeps, picked),
		namesHeldIn(parentUuid)
	])

	if (files.length === 0) {
		return
	}

	const candidates = files.map(file => ({
		name: convertHeic && isHeicUploadCandidate(file) ? renameToJpg(file.name) : file.name,
		isDirectory: false
	}))
	// Synchronous from the claims read to the claims made: no other check can pass in between.
	const conflicts = held === null ? [] : findNameConflicts(candidates, withClaims(held, parentUuid))
	const releases = candidates.map(candidate => claimUploadName(parentUuid, candidate.name, "file"))
	const conflicting = new Set(conflicts.map(conflict => conflict.index))
	const clean: PlannedUpload[] = []

	const plan = (file: File, release: () => void, rename?: UploadRename): PlannedUpload => {
		if (!convertHeic || !isHeicUploadCandidate(file)) {
			return { file, rename, release }
		}

		const unconverted = claimUnconvertedName(held, parentUuid, file.name, rename !== undefined)

		return {
			file,
			rename,
			unconverted: unconverted.name,
			release: () => {
				release()
				unconverted.release()
			}
		}
	}

	for (const [index, file] of files.entries()) {
		const release = releases[index]

		if (release !== undefined && !conflicting.has(index)) {
			clean.push(plan(file, release))
		}
	}

	const resolved = async (): Promise<void> => {
		if (held === null || conflicts.length === 0) {
			return
		}

		const answer = await askNameConflicts({ operation: "upload", parentUuid, conflicts })
		const names = resolveNames({ candidates, held, conflicts, answer })
		const planned: PlannedUpload[] = []

		for (const { index } of conflicts) {
			const file = files[index]
			const candidate = candidates[index]
			const release = releases[index]
			const name = names[index]

			if (file === undefined || candidate === undefined || release === undefined || name === undefined) {
				continue
			}

			if (name.action === "skip") {
				release()
			} else if (name.action === "rename") {
				release()
				planned.push(plan(file, claimUploadName(parentUuid, name.name, "file"), { from: candidate.name, to: name.name }))
			} else {
				planned.push(plan(file, release))
			}
		}

		await uploadBatch(planned, parentUuid, convertHeic, origin)
	}

	await Promise.all([uploadBatch(clean, parentUuid, convertHeic, origin), resolved()])
}

// Fan out every file in parallel — no JS queue/semaphore: the SDK's own Tower layer throttles actual
// upload concurrency (CLAUDE.md rule: never reimplement concurrency/retry limits in JS). Each file is
// fully independent (its own transfer row, its own outcome), so one failing upload never blocks or
// cancels the rest. The rows of the files that need no conversion land in one store write. Ends in one
// summary toast. Each file's claim is released once it settled.
async function uploadBatch(
	planned: readonly PlannedUpload[],
	parentUuid: string | null,
	convertHeic: boolean,
	origin: RetryOrigin | undefined
): Promise<void> {
	if (planned.length === 0) {
		return
	}

	const files = planned.map(entry => withUploadName(entry.file, entry.rename))
	const bytes = sumBytes(files.map(file => file.size))

	// The whole selection or nothing: a partial start would leave an arbitrary subset uploaded. Sized
	// before HEIC conversion, so the server stays the judge of a near-exact fit.
	if (!(await ensureUploadQuota(bytes))) {
		for (const entry of planned) {
			entry.release()
		}

		return
	}

	const batch = newUploadBatchRef(parentUuid)

	uploadBatchControl.start(batch, { files: files.length, bytes: Number(bytes) })
	toastTransferStarted({ direction: "upload", name: files[0]?.name ?? "", count: files.length, noun: "files" })

	const rows = files.map(file => (convertHeic && isHeicUploadCandidate(file) ? undefined : uploadRow(file, parentUuid, batch)))
	const quotaStop = newQuotaStop()

	useTransfersStore.getState().addMany(rows.filter(row => row !== undefined))

	const outcomes = await Promise.all(
		files.map(async (file, index): Promise<UploadOutcome> => {
			const row = rows[index]
			const entry = planned[index]

			try {
				if (row !== undefined) {
					return await runUpload(defaultUploadDeps, { parentUuid, file, batch, row, quotaStop, origin })
				}

				return await withConvertedHeic(
					defaultHeicUploadDeps.convert,
					file,
					convertHeic,
					async prepared => {
						// Cancelled from the listing while this one was still being prepared.
						if (uploadBatchControl.isCancelled(batch.id)) {
							return { status: "cancelled" }
						}

						return await runUpload(defaultUploadDeps, {
							parentUuid,
							file: withPreparedName(file, prepared, entry ?? {}),
							batch,
							counted: file.size,
							quotaStop,
							origin
						})
					},
					() => uploadBatchControl.isCancelled(batch.id) || quotaStop.refusal !== undefined
				)
			} finally {
				entry?.release()
			}
		})
	)

	uploadBatchControl.end(batch.id)
	const succeeded = outcomes.filter(outcome => outcome.status === "success").length
	const failed = outcomes.filter(outcome => outcome.status === "error").length

	if (succeeded > 0) {
		defaultUploadDeps.invalidateDirectorySizes?.(parentUuid)
	}

	toastSummary(
		succeeded,
		failed,
		{
			complete: "transfers:transfersUploadSummaryComplete",
			withFailures: "transfers:transfersUploadSummaryCompleteWithFailures"
		},
		{ retry: failed > 0 ? retryFailedRuns(new Set([batch.id]), startUploadsAgain) : undefined }
	)

	if (quotaStop.refusal !== undefined) {
		reactToStorageRefusal()
	}
}

// A summary's Retry failed: the failed files into the directory each went to, as a new run.
export function startUploadsAgain(files: File[], parentUuid: string | null): void {
	void startUploads(files, parentUuid)
}

// Once per batch or run the server refused for storage, after it ended: one account read (the figure the
// server answered from lags, so a read per refused file would only repeat it) and the storage-full dialog.
export function reactToStorageRefusal(): void {
	fetchAccountFresh().catch(() => undefined)
	openStorageFull()
}
