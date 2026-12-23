import type { File as SdkFile } from "@filen/sdk-rs"
import { toast } from "sonner"
import type { DesktopTransfer, DesktopTransferEvent, DesktopUploadParent } from "@filen/shared/desktop"
import { parseEnvelope } from "@filen/shared/session"
import { isNetworkClassErrorKind } from "@filen/shared"
import { desktopBridge } from "@/lib/desktop"
import { log } from "@/lib/log"
import { noteConnectivityEvidence } from "@/lib/sdk/sessionHealth"
import { i18n } from "@/lib/i18n"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { accountQueryGet } from "@/queries/account"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { findCachedListingItem } from "@/features/drive/queries/drive"
import { defaultUploadDeps, invalidateUploadedDirectorySizes, landUpload, newUploadBatchRef } from "@/features/drive/lib/upload"
import { toastTransferStarted } from "@/features/transfers/lib/transferStartToast"
import { errorDtoOf, rowOf, uploadParentOf } from "@/features/transfers/lib/nativeTransfers.logic"
import { logNativeTransferFailure } from "@/features/transfers/lib/diagnostics"
import { hostTurnsChanged } from "@/features/desktop/lib/fileTurns"
import {
	NATIVE_FAILURE_TOAST_ID,
	markAutoRestartedNative,
	nativeFeedChanged,
	takeAutoRestartedNative,
	toastNativeFailure
} from "@/features/transfers/lib/nativeHost"
import {
	isActiveTransfer,
	transferById,
	useTransfersStore,
	type NativeTransfersChange,
	type RetryOrigin,
	type Transfer,
	type TransferRetry,
	type UploadBatchRef
} from "@/features/transfers/store/useTransfersStore"

// The desktop app's native transfers in the page's transfers store: main runs them in its native host and reports
// every change as an event (snapshot first), which lands in the store in one update. Native uploads are open-in-app
// saves, plain files; manual uploads run on the page. One call's uploads form one group and one upload run.

interface Group {
	direction: DesktopTransfer["direction"]
	// One call's rows share it; only the page's own ("page") can be retried, main keeps nothing for the rest.
	origin: DesktopTransfer["origin"]
	// The listing's parent, null for the root.
	listingParent: string | null
	// The plain run of the group's files.
	run: UploadBatchRef | undefined
	pending: Set<string>
	succeeded: number
	failed: number
	storageFull: boolean
}

const groups = new Map<string, Group>()
// Row id → its group.
const groupOf = new Map<string, string>()
let unsubscribe: (() => void) | null = null

function stop(): void {
	unsubscribe?.()
	unsubscribe = null
	nativeFeedChanged(false)
	groups.clear()
	groupOf.clear()
}

// Idempotent; the returned stop ends the feed for whoever started it.
export function startNativeTransfersFeed(): () => void {
	const bridge = desktopBridge()

	if (bridge === undefined) {
		return () => undefined
	}

	unsubscribe ??= bridge.transfers.onEvents(applyNativeEvent)
	nativeFeedChanged(true)

	return stop
}

function storeRow(id: string): Transfer | undefined {
	return transferById(useTransfersStore.getState().transfers, id)
}

// Registers the row in its group, the group first when new.
function joinGroup(transfer: DesktopTransfer): Group {
	let group = groups.get(transfer.group)

	if (group === undefined) {
		group = {
			direction: transfer.direction,
			origin: transfer.origin,
			listingParent: newUploadBatchRef(transfer.parentUuid).parentUuid,
			run: undefined,
			pending: new Set(),
			succeeded: 0,
			failed: 0,
			storageFull: false
		}
		groups.set(transfer.group, group)
	}

	group.pending.add(transfer.id)
	groupOf.set(transfer.id, transfer.group)

	return group
}

// The runs and rows `transfers` add to the store, and their groups registered.
function planAdded(transfers: readonly DesktopTransfer[]): Pick<NativeTransfersChange, "runs" | "add"> {
	const runs: NonNullable<NativeTransfersChange["runs"]>[number][] = []
	const add: Transfer[] = []
	const plain = new Map<string, { group: Group; files: number; bytes: number; transferred: number }>()

	for (const transfer of transfers) {
		const group = joinGroup(transfer)

		if (transfer.direction === "download") {
			add.push({ ...rowOf(transfer, undefined), paused: transfer.paused })

			continue
		}

		group.run ??= { ...newUploadBatchRef(transfer.parentUuid, undefined, transfer.group), native: true }

		const sized = plain.get(transfer.group) ?? { group, files: 0, bytes: 0, transferred: 0 }

		sized.files++
		sized.bytes += transfer.size
		sized.transferred += transfer.bytes
		plain.set(transfer.group, sized)
		add.push({ ...rowOf(transfer, group.run), paused: transfer.paused })
	}

	for (const { group, files, bytes, transferred } of plain.values()) {
		if (group.run !== undefined) {
			runs.push({ ref: group.run, totals: { files, bytes }, transferred })
		}
	}

	return { runs, add }
}

function toastDragStarts(transfers: readonly DesktopTransfer[]): void {
	const counts = new Map<string, { name: string; count: number }>()

	for (const transfer of transfers) {
		if (transfer.origin === "drag") {
			const start = counts.get(transfer.group) ?? { name: transfer.name, count: 0 }

			start.count++
			counts.set(transfer.group, start)
		}
	}

	for (const { name, count } of counts.values()) {
		toastTransferStarted({ direction: "download", name, count, noun: "items" })
	}
}

// The group's end, after the store update. Downloads say only that some failed; an open-in-app copy's download toasts
// nothing. Only open-in-app saves upload natively, and their open and Needs attention answer for them: the group ends
// quietly, its listing's sizes refreshed and a refused save marking the account stale.
function endGroup(group: Group): void {
	if (group.direction === "download") {
		if (group.failed > 0 && group.origin !== "open") {
			toast.error(
				i18n.t("transfers:transfersDownloadSummaryCompleteWithFailures", { count: group.succeeded, failed: group.failed }),
				{ id: NATIVE_FAILURE_TOAST_ID }
			)
		}

		return
	}

	if (group.succeeded > 0) {
		invalidateUploadedDirectorySizes(group.listingParent)
	}

	if (group.storageFull) {
		defaultUploadDeps.markAccountStale?.()
	}
}

// Removes ended rows from their groups; returns the groups that ended and the plain runs to end with them.
function leaveGroups(ids: Iterable<string>): { ended: Group[]; runs: string[] } {
	const ended: Group[] = []
	const runs: string[] = []

	for (const id of ids) {
		const groupId = groupOf.get(id)
		const group = groupId === undefined ? undefined : groups.get(groupId)

		groupOf.delete(id)

		if (groupId === undefined || group === undefined || !group.pending.delete(id) || group.pending.size > 0) {
			continue
		}

		groups.delete(groupId)
		ended.push(group)

		if (group.run !== undefined) {
			runs.push(group.run.id)
		}
	}

	return { ended, runs }
}

// Main reports only a file upload's File (directories upload on the page).
function decoded(uploaded: string | undefined): SdkFile | undefined {
	if (uploaded === undefined) {
		return undefined
	}

	try {
		const value = parseEnvelope(uploaded)

		return typeof value === "object" && value !== null && "uuid" in value && typeof value.uuid === "string"
			? (value as SdkFile)
			: undefined
	} catch (e) {
		log.warn("transfers.native", "unreadable uploaded item", e)

		return undefined
	}
}

function applySnapshot(transfers: readonly DesktopTransfer[]): void {
	const listed = new Set(transfers.map(transfer => transfer.id))
	const drop = new Set<string>()

	for (const row of useTransfersStore.getState().transfers) {
		if (row.native === true && isActiveTransfer(row.status) && !listed.has(row.id)) {
			drop.add(row.id)
		}
	}

	const fresh: DesktopTransfer[] = []
	const known: DesktopTransfer[] = []

	for (const transfer of transfers) {
		const row = storeRow(transfer.id)

		if (row === undefined) {
			fresh.push(transfer)

			continue
		}

		known.push(transfer)

		// A restarted feed lost its groups; their active rows rejoin them.
		if (!groupOf.has(transfer.id) && isActiveTransfer(row.status)) {
			const group = joinGroup(transfer)

			if (transfer.direction === "upload") {
				group.run ??= row.batch
			}
		}
	}

	const planned = planAdded(fresh)
	const { ended, runs } = leaveGroups(drop)

	useTransfersStore.getState().applyNativeChange({
		drop,
		...planned,
		progress: known.map(transfer => ({ id: transfer.id, size: transfer.size, bytes: transfer.bytes })),
		paused: new Map(known.map(transfer => [transfer.id, transfer.paused])),
		end: runs
	})

	for (const group of ended) {
		endGroup(group)
	}
}

function applySettled(event: Extract<DesktopTransferEvent, { t: "settled" }>): void {
	const row = storeRow(event.id)
	const groupId = groupOf.get(event.id)
	const group = groupId === undefined ? undefined : groups.get(groupId)
	const autoRestarted = takeAutoRestartedNative(event.id)

	// An SDK failure is news about the network; one of the host's own (a local path, a stopped host) is not.
	if (event.outcome === "error" && event.error?.kind !== undefined) {
		noteConnectivityEvidence({ ...errorDtoOf(event.error), species: "sdk", kind: event.error.kind })
	}

	if (row === undefined || !isActiveTransfer(row.status)) {
		leaveGroups([event.id])

		return
	}

	const retry: TransferRetry | undefined =
		event.outcome === "error" && group?.origin === "page"
			? { kind: "native", id: event.id, ...(autoRestarted ? { autoRestarted: true as const } : {}) }
			: undefined
	const networkFailedAt = retry !== undefined && !autoRestarted && isNetworkClassErrorKind(event.error?.kind) ? Date.now() : undefined

	const error = event.error === undefined ? undefined : errorDtoOf(event.error)

	if (event.outcome === "error" || event.outcome === "completedWithErrors") {
		logNativeTransferFailure(event.id, event.outcome === "completedWithErrors", event.error)
	}
	const landed = event.outcome === "done" || event.outcome === "completedWithErrors"
	const uploaded = row.direction === "upload" && landed ? decoded(event.uploaded) : undefined
	const item: DriveItem | undefined = uploaded === undefined ? undefined : narrowItem(uploaded)
	const listingParent = row.batch?.parentUuid ?? null

	if (group !== undefined) {
		// An offline mark without an error stored every file its listing gave: its row says some entries were left out.
		const stored = group.origin === "offline" && event.outcome === "completedWithErrors" && event.error === undefined

		if (event.outcome === "done" || stored) {
			group.succeeded++
		} else if (event.outcome !== "cancelled") {
			group.failed++
		}

		group.storageFull ||= event.error?.code === "storageFull"
	}

	const { ended, runs } = leaveGroups([event.id])

	useTransfersStore.getState().applyNativeChange({
		settle: {
			id: event.id,
			status: event.outcome,
			...(error === undefined ? {} : { error }),
			...(item === undefined ? {} : { item }),
			...(retry === undefined ? {} : { retry }),
			...(networkFailedAt === undefined ? {} : { networkFailedAt })
		},
		end: runs
	})

	if (uploaded !== undefined) {
		landUpload(defaultUploadDeps, listingParent, uploaded)
	}

	for (const endedGroup of ended) {
		endGroup(endedGroup)
	}
}

// One event, one store update (and what follows it outside the store).
export function applyNativeEvent(event: DesktopTransferEvent): void {
	switch (event.t) {
		case "snapshot":
			applySnapshot(event.transfers)
			break
		case "added":
			useTransfersStore
				.getState()
				.applyNativeChange(planAdded(event.transfers.filter(transfer => storeRow(transfer.id) === undefined)))
			toastDragStarts(event.transfers)
			break
		case "progress":
			useTransfersStore.getState().applyNativeProgress(event.updates)
			break
		case "paused":
			useTransfersStore.getState().setPausedMany(new Set(event.ids), event.paused)
			break
		case "settled":
			applySettled(event)
			break
		case "turns":
			hostTurnsChanged(event.hostDown)
			break
	}
}

// Runs failed native rows again through main, which kept their sources; the new rows arrive as events. A re-issued row
// leaves the list, one main kept nothing for keeps its error without Retry. `origin`: lib/autoRestart.ts's restart,
// whose new rows are not restarted again.
export async function retryNativeTransfers(rows: readonly Transfer[], origin?: RetryOrigin): Promise<void> {
	const bridge = desktopBridge()
	const ids = rows.flatMap(row => (row.status === "error" && row.retry?.kind === "native" ? [row.retry.id] : []))

	if (bridge === undefined || ids.length === 0) {
		return
	}

	let result: Awaited<ReturnType<typeof bridge.transfers.retry>>

	try {
		result = await bridge.transfers.retry(ids)
	} catch (e) {
		toast.error(errorLabel(e))

		return
	}

	if (!result.ok) {
		toastNativeFailure(result.error)

		return
	}

	const skipped = new Set(result.value.skipped.flatMap(index => ids[index] ?? []))
	const retried = new Set(ids.filter(id => !skipped.has(id)))
	const store = useTransfersStore.getState()

	if (retried.size > 0) {
		store.removeMany(retried)
	}

	if (skipped.size > 0) {
		store.dropRetry(skipped)
	}

	if (origin?.autoRestarted === true) {
		markAutoRestartedNative(result.value.ids)
	}
}

// Failed offline-store rows: the store re-checks their items (DesktopOffline.retry, the Offline section's Retry), and the
// rows leave the list once it took them; main kept nothing to re-issue them from.
export async function retryOfflineRows(rows: readonly Transfer[]): Promise<void> {
	const offline = desktopBridge()?.offline
	const ids = new Set<string>()
	const uuids = new Set<string>()

	for (const row of rows) {
		if (row.status === "error" && row.offlineItem !== undefined) {
			ids.add(row.id)
			uuids.add(row.offlineItem)
		}
	}

	if (offline === undefined || uuids.size === 0) {
		return
	}

	let result: Awaited<ReturnType<typeof offline.retry>>

	try {
		result = await offline.retry([...uuids])
	} catch (e) {
		toast.error(errorLabel(e))

		return
	}

	if (!result.ok) {
		toastNativeFailure(result.error)

		return
	}

	useTransfersStore.getState().removeMany(ids)
}

// "Upload to Filen…" (Needs attention): the directory an open-in-app copy uploads natively into, null for the root
// (the account's root directory); null, said, while that is unknown.
export function uploadParent(parentUuid: string | null): DesktopUploadParent | null {
	const uuid = parentUuid ?? accountQueryGet()?.rootDirUuid

	if (uuid === undefined) {
		toastNativeFailure({ code: "invalidItem" })

		return null
	}

	return uploadParentOf(uuid, findCachedListingItem(uuid))
}
