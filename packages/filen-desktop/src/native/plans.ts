import type {
	IgnoredPath,
	JsSyncPlan,
	PlannedAction,
	PlannedConflict,
	PlannedNodeKind,
	SyncDeletionDecisionOutcome,
	SyncFailure,
	SyncFailureStep,
	SyncGuardReason,
	SyncKnownProblem,
	SyncPassReport,
	SyncProblemCause,
	SyncPlanSummary,
	SyncScanGap,
	UnsyncablePath
} from "@filen/sdk-rs"
import type {
	DesktopSyncActionKind,
	DesktopSyncConflict,
	DesktopSyncDeletionDecision,
	DesktopSyncHeldReason,
	DesktopSyncIgnored,
	DesktopSyncNodeKind,
	DesktopSyncPlanAction,
	DesktopSyncPlanList,
	DesktopSyncPlanPage,
	DesktopSyncRefusal,
	DesktopSyncProblem,
	DesktopSyncProblemCause,
	DesktopSyncScanGap,
	DesktopSyncSkippedSymlink,
	DesktopSyncUnsyncable,
	DesktopSyncUnsyncableReason
} from "@filen/shared/desktop"
import type { NativePlanSummary } from "../shared/nativeProtocol.ts"
import type { NativeSdk } from "./addon.ts"
import { clip, clipPath } from "./errors.ts"

export const PLAN_TTL_MS = 300_000

export interface PlanRegistry {
	put(plan: JsSyncPlan): string
	// Keeps the plan alive another TTL; null once it expired or was released.
	get(planId: string): JsSyncPlan | null
	release(planId: string): void
	releaseAll(): void
}

// The dry runs main holds by id. A plan's lists live in native memory until it is released, so one nothing asked for
// within the TTL is released; ids main still holds are then answered `planExpired`.
export function createPlanRegistry(ttlMs = PLAN_TTL_MS): PlanRegistry {
	const plans = new Map<string, { plan: JsSyncPlan; timer: NodeJS.Timeout }>()
	let nextId = 0

	function expire(planId: string): NodeJS.Timeout {
		const timer = setTimeout(() => {
			release(planId)
		}, ttlMs)

		timer.unref()

		return timer
	}

	function release(planId: string): void {
		const entry = plans.get(planId)

		if (entry !== undefined) {
			plans.delete(planId)
			clearTimeout(entry.timer)
			entry.plan.release()
		}
	}

	return {
		put: plan => {
			const planId = String(++nextId)

			plans.set(planId, { plan, timer: expire(planId) })

			return planId
		},
		get: planId => {
			const entry = plans.get(planId)

			if (entry === undefined) {
				return null
			}

			clearTimeout(entry.timer)
			entry.timer = expire(planId)

			return entry.plan
		},
		release,
		releaseAll: () => {
			for (const planId of [...plans.keys()]) {
				release(planId)
			}
		}
	}
}

const count = (value: bigint): number => Number(value)

const ACTION_KINDS: Record<PlannedAction["kind"]["tag"], DesktopSyncActionKind> = {
	UploadFile: "upload",
	DownloadFile: "download",
	CreateRemoteDir: "createRemoteDirectory",
	CreateLocalDir: "createLocalDirectory",
	MoveRemote: "moveRemote",
	MoveLocal: "moveLocal",
	TrashRemote: "trashRemote",
	DeleteLocal: "deleteLocal",
	AdoptBaseline: "adoptBaseline"
}

const HELD_REASONS: Record<SyncGuardReason["tag"], DesktopSyncHeldReason> = {
	ScanIncomplete: "scanIncomplete",
	FirstSyncWithDeletions: "firstSyncWithDeletions",
	RemoteUnconverged: "remoteUnconverged",
	RemoteEmptied: "remoteEmptied",
	ExceededThreshold: "exceededThreshold",
	RestoreUnfinished: "restoreUnfinished"
}

const DELETION_DECISIONS: Record<SyncDeletionDecisionOutcome["tag"], DesktopSyncDeletionDecision> = {
	ApprovalRefused: "approvalRefused",
	ApprovalPartial: "approvalPartial",
	RestoreRefused: "restoreRefused"
}

// A directory that syncs under another path (a symlink to a directory inside the root, or to one outside that another
// link leads to, or a directory below such a link) is no issue and is listed apart from the paths that cannot be synced.
type SymlinkPath = UnsyncablePath & { reason: Extract<UnsyncablePath["reason"], { tag: "LocalAlias" }> }
type IssuePath = UnsyncablePath & { reason: Exclude<UnsyncablePath["reason"], { tag: "LocalAlias" }> }

export function isSymlink(path: UnsyncablePath): path is SymlinkPath {
	return path.reason.tag === "LocalAlias"
}

export function isIssue(path: UnsyncablePath): path is IssuePath {
	return path.reason.tag !== "LocalAlias"
}

const UNSYNCABLE_REASONS: Record<IssuePath["reason"]["tag"], DesktopSyncUnsyncableReason> = {
	InvalidName: "invalidName",
	RepeatedFailure: "repeatedFailure",
	RemoteUndecodable: "remoteUndecodable",
	RemoteInvalidName: "remoteInvalidName",
	RemoteNameNotStorable: "remoteNameNotStorable",
	RemoteBrokenParent: "remoteBrokenParent",
	LocalNameCollision: "localNameCollision",
	RemoteNameCollision: "remoteNameCollision",
	RemoteContentHashMismatch: "remoteContentHashMismatch"
}

function nodeKind(sdk: NativeSdk, node: PlannedNodeKind): DesktopSyncNodeKind {
	return node === sdk.PlannedNodeKind.Dir ? "directory" : "file"
}

export function toAction(sdk: NativeSdk, action: PlannedAction): DesktopSyncPlanAction {
	const { kind } = action

	return {
		relPath: clipPath(action.relPath),
		kind: ACTION_KINDS[kind.tag],
		to: kind.tag === "MoveRemote" || kind.tag === "MoveLocal" ? clipPath(kind.inner.to) : null,
		node: nodeKind(sdk, action.node),
		size: action.size === undefined ? null : count(action.size)
	}
}

export function toConflict(sdk: NativeSdk, conflict: PlannedConflict): DesktopSyncConflict {
	return {
		relPath: clipPath(conflict.relPath),
		local: conflict.local === undefined ? null : nodeKind(sdk, conflict.local),
		remote: conflict.remote === undefined ? null : nodeKind(sdk, conflict.remote)
	}
}

function unsyncableDetail(reason: IssuePath["reason"]): string | null {
	switch (reason.tag) {
		case "InvalidName":
			return reason.inner.detail
		case "RepeatedFailure":
			return reason.inner.lastError
		case "RemoteInvalidName":
			return reason.inner.name
		case "RemoteNameNotStorable":
			return reason.inner.detail
		case "RemoteContentHashMismatch":
			return reason.inner.lastError
		default:
			return null
	}
}

export function toUnsyncable(path: IssuePath): DesktopSyncUnsyncable {
	const detail = unsyncableDetail(path.reason)

	return { relPath: clipPath(path.relPath), reason: UNSYNCABLE_REASONS[path.reason.tag], detail: detail === null ? null : clip(detail) }
}

// By the enum's member names, so a cause a newer SDK adds fails the typecheck here.
const PROBLEM_CAUSES: Record<keyof typeof SyncProblemCause, DesktopSyncProblemCause> = {
	AccessDenied: "accessDenied",
	FileInUse: "fileInUse",
	WriteRefused: "writeRefused",
	ReadOnlyDisk: "readOnlyDisk",
	FileChanging: "fileChanging",
	LinkUnusable: "linkUnusable",
	OutsideLink: "outsideLink",
	NameNotAllowed: "nameNotAllowed",
	NameCollision: "nameCollision",
	NameUnusableHere: "nameUnusableHere",
	RemoteItemUnreadable: "remoteItemUnreadable",
	ContentMismatch: "contentMismatch",
	ServerError: "serverError",
	IgnoreLineInvalid: "ignoreLineInvalid",
	IgnoreFileUnusable: "ignoreFileUnusable",
	SyncFolderUnavailable: "syncFolderUnavailable",
	CloudFolderMissing: "cloudFolderMissing",
	DeviceFull: "deviceFull",
	AccountFull: "accountFull",
	ServerUnreachable: "serverUnreachable",
	CertificateRejected: "certificateRejected",
	SignedOut: "signedOut",
	DriveBusy: "driveBusy",
	CloudLoading: "cloudLoading",
	Internal: "internal",
	Unknown: "unknown"
}

// The addon owns the enum's numbers, so the cause is found by its member's name. One an addon newer than these
// typings sends is "unknown".
export function problemCause(sdk: NativeSdk, cause: SyncProblemCause): DesktopSyncProblemCause {
	for (const [name, value] of Object.entries(sdk.SyncProblemCause)) {
		if (value === cause && Object.hasOwn(PROBLEM_CAUSES, name)) {
			return PROBLEM_CAUSES[name as keyof typeof SyncProblemCause]
		}
	}

	return "unknown"
}

export function toProblem(sdk: NativeSdk, known: SyncKnownProblem): DesktopSyncProblem {
	const { problem } = known

	return {
		key: clip(known.key),
		relPath: clipPath(problem.relPath),
		cause: problemCause(sdk, problem.cause),
		detail: clip(problem.detail),
		retryPending: known.retryPending
	}
}

// The engine reports the target relative to the root.
export function toSkippedSymlink(path: SymlinkPath): DesktopSyncSkippedSymlink {
	return { relPath: clipPath(path.relPath), target: clipPath(path.reason.inner.target) }
}

// How many of `list` are symlinks.
export function symlinkCount(list: readonly UnsyncablePath[]): number {
	let found = 0

	for (const path of list) {
		if (isSymlink(path)) {
			found++
		}
	}

	return found
}

// How many unsyncable paths are issues, and how many directory symlinks.
export interface UnsyncableSplit {
	unsyncable: number
	skippedSymlinks: number
}

// A report lists only the first ENGINE_PAGE of its unsyncable paths: whether some are past its list.
export function truncatedUnsyncable(report: SyncPassReport): boolean {
	return report.unsyncableTotal > BigInt(report.unsyncable.length)
}

// The split of all a report's unsyncable paths, which the engine counts over its whole list.
export function reportSplit(report: SyncPassReport): UnsyncableSplit {
	return {
		unsyncable: count(report.unsyncableTotal - report.unsyncableLocalAliasTotal),
		skippedSymlinks: count(report.unsyncableLocalAliasTotal)
	}
}

// How many of a report's unsyncable issues are none of the problems the engine lists for its pass, mirroring sdk-rs's
// listing of them (`ReadProblems::list_failures` in filen-sdk-rs/src/sync_engine/problem/mod.rs, as of 0.5.50): a path
// that failed again and again (`RepeatedFailure`) is left out under a directory that failed in the pass, whose problem
// covers it. Failed there means an action that failed, also for an outage, or a path failing again and again itself;
// not one whose failure halted the pass on a full side, which the engine keeps apart (`pass_halt` in
// sync_engine/apply/mod.rs: an error of kind MaxStorageReached, or an IO error of a full disk or quota). A failure for
// a full account (AccountFull) always halts. One for a full disk (DeviceFull) halts too, except when the engine's own
// database found the disk full, which fails only its path: both are IO errors to JS, so the report's halt
// (LocalStorageFull) tells them apart. Every other issue is listed, at most merged with another one at its path; a
// LocalAlias is no issue. The engine reads its own lists whole, the host only the report's first ENGINE_PAGE failures
// and unsyncable paths: what is past them counts as listed.
export function unlistedUnsyncable(sdk: NativeSdk, report: SyncPassReport): number {
	const repeated = report.unsyncable.filter(path => path.reason.tag === "RepeatedFailure")

	if (repeated.length === 0) {
		return 0
	}

	const steps = sdk.SyncFailureStep
	const actionSteps = new Set<SyncFailureStep>([
		steps.Upload,
		steps.Download,
		steps.CreateRemoteDir,
		steps.CreateLocalDir,
		steps.MoveRemote,
		steps.MoveLocal,
		steps.TrashRemote,
		steps.DeleteLocal,
		steps.AdoptBaseline
	])
	const failed = new Set(repeated.map(path => path.relPath))
	const diskFull = report.halted === sdk.HaltReason.LocalStorageFull
	const fullSide = (failure: SyncFailure) =>
		failure.cause === sdk.SyncProblemCause.AccountFull || (diskFull && failure.cause === sdk.SyncProblemCause.DeviceFull)

	for (const failure of report.failures) {
		if (actionSteps.has(failure.step) && !fullSide(failure)) {
			failed.add(failure.relPath)
		}
	}

	return repeated.filter(path => properAncestors(path.relPath).some(ancestor => failed.has(ancestor))).length
}

// `a/b/c`'s `a` and `a/b`: never the pair's root, as the engine walks them.
function properAncestors(relPath: string): string[] {
	const found: string[] = []

	for (let at = relPath.indexOf("/"); at !== -1; at = relPath.indexOf("/", at + 1)) {
		found.push(relPath.slice(0, at))
	}

	return found
}

// The split of the paths a report lists.
export function listedSplit(report: SyncPassReport): UnsyncableSplit {
	const symlinks = symlinkCount(report.unsyncable)

	return { unsyncable: report.unsyncable.length - symlinks, skippedSymlinks: symlinks }
}

// The page from `offset` of the entries `keep` admits, read in place.
export function keptPage<T, U extends T>(list: readonly T[], keep: (entry: T) => entry is U, offset: number, limit: number): U[] {
	const page: U[] = []
	let skipped = 0

	for (const entry of list) {
		if (page.length >= limit) {
			break
		}

		if (!keep(entry)) {
			continue
		}

		if (skipped < offset) {
			skipped++
		} else {
			page.push(entry)
		}
	}

	return page
}

// The engine's page limit.
export const ENGINE_PAGE = 1000

// Where in a plan's unsyncable list its symlinks are, ascending; read once per plan.
const symlinkIndices = new WeakMap<JsSyncPlan, readonly number[]>()

function planSymlinks(plan: JsSyncPlan): readonly number[] {
	const known = symlinkIndices.get(plan)

	if (known !== undefined) {
		return known
	}

	const found: number[] = []
	const total = count(plan.summary().unsyncableTotal)

	for (let offset = 0; offset < total; offset += ENGINE_PAGE) {
		const page = plan.unsyncable(BigInt(offset), BigInt(ENGINE_PAGE))

		for (const [index, path] of page.entries()) {
			if (isSymlink(path)) {
				found.push(offset + index)
			}
		}

		if (page.length < ENGINE_PAGE) {
			break
		}
	}

	symlinkIndices.set(plan, found)

	return found
}

// The split over all of a plan's unsyncable paths.
export function planSplit(plan: JsSyncPlan): UnsyncableSplit {
	const symlinks = planSymlinks(plan).length

	return { unsyncable: count(plan.summary().unsyncableTotal) - symlinks, skippedSymlinks: symlinks }
}

// Where the `nth` (from 0) entry that is no symlink sits in the whole list.
function issueIndex(symlinks: readonly number[], nth: number): number {
	let index = nth

	for (const at of symlinks) {
		if (at > index) {
			break
		}

		index++
	}

	return index
}

// The plan's unsyncable entries `keep` admits from list index `first` through `last`, read in engine-sized spans.
function planSpan<U extends UnsyncablePath>(plan: JsSyncPlan, first: number, last: number, keep: (path: UnsyncablePath) => path is U): U[] {
	const kept: U[] = []

	for (let offset = first; offset <= last; offset += ENGINE_PAGE) {
		const page = plan.unsyncable(BigInt(offset), BigInt(Math.min(ENGINE_PAGE, last - offset + 1)))

		for (const path of page) {
			if (keep(path)) {
				kept.push(path)
			}
		}

		if (page.length === 0) {
			break
		}
	}

	return kept
}

const GAP_CAUSES: Record<SyncScanGap["cause"]["tag"], DesktopSyncScanGap["cause"]> = {
	Unreadable: "unreadable",
	ChangedDuringScan: "changedDuringScan",
	NonUtf8Name: "nonUtf8Name"
}

export function toScanGap(gap: SyncScanGap): DesktopSyncScanGap {
	const { cause } = gap

	return {
		relPath: clipPath(gap.relPath),
		cause: GAP_CAUSES[cause.tag],
		kind: cause.tag === "Unreadable" ? clip(cause.inner.kind) : null
	}
}

export function toIgnored(path: IgnoredPath): DesktopSyncIgnored {
	const { level } = path

	return {
		relPath: clipPath(path.relPath),
		level: level.tag === "Default" ? "default" : level.tag === "User" ? "user" : "file",
		dir: level.tag === "File" ? clipPath(level.inner.dir) : null,
		pattern: clip(path.pattern),
		tracked: path.tracked
	}
}

export function heldReason(guard: SyncGuardReason | undefined): DesktopSyncHeldReason | null {
	return guard === undefined ? null : HELD_REASONS[guard.tag]
}

export function deletionDecision(outcome: SyncDeletionDecisionOutcome): DesktopSyncDeletionDecision {
	return DELETION_DECISIONS[outcome.tag]
}

export function refusal(sdk: NativeSdk, reason: SyncPlanSummary["refused"]): DesktopSyncRefusal | null {
	if (reason === undefined) {
		return null
	}

	return reason === sdk.RefuseReason.RemoteCollision ? "remoteCollision" : "localCollision"
}

export function toSummary(sdk: NativeSdk, plan: JsSyncPlan): NativePlanSummary {
	const summary = plan.summary()
	const split = planSplit(plan)

	return {
		actions: count(summary.actionsTotal),
		uploadBytes: count(summary.uploadBytes),
		downloadBytes: count(summary.downloadBytes),
		heldDeletions: count(summary.heldDeletions),
		heldReason: heldReason(summary.heldReason),
		conflicts: count(summary.conflictsTotal),
		...split,
		ignored: count(summary.ignoredTotal),
		refused: refusal(sdk, summary.refused),
		passToken: summary.passToken ?? null
	}
}

// One page of one of a plan's lists.
export function planPage(sdk: NativeSdk, plan: JsSyncPlan, list: DesktopSyncPlanList, offset: number, limit: number): DesktopSyncPlanPage {
	const summary = plan.summary()
	const from = BigInt(offset)
	const size = BigInt(limit)

	switch (list) {
		case "actions":
			return { list, total: count(summary.actionsTotal), entries: plan.actions(from, size).map(action => toAction(sdk, action)) }
		case "held":
			return { list, total: count(summary.heldTotal), entries: plan.held(from, size).map(action => toAction(sdk, action)) }
		case "conflicts":
			return { list, total: count(summary.conflictsTotal), entries: plan.conflicts(from, size).map(entry => toConflict(sdk, entry)) }
		case "unsyncable": {
			const symlinks = planSymlinks(plan)
			const total = count(summary.unsyncableTotal) - symlinks.length
			const end = Math.min(offset + limit, total)

			return {
				list,
				total,
				entries:
					offset < end
						? planSpan(plan, issueIndex(symlinks, offset), issueIndex(symlinks, end - 1), isIssue).map(toUnsyncable)
						: []
			}
		}
		case "skippedSymlinks": {
			const symlinks = planSymlinks(plan)
			const first = symlinks[offset]
			const last = symlinks[Math.min(offset + limit, symlinks.length) - 1]

			return {
				list,
				total: symlinks.length,
				entries: first === undefined || last === undefined ? [] : planSpan(plan, first, last, isSymlink).map(toSkippedSymlink)
			}
		}
		case "ignored":
			return { list, total: count(summary.ignoredTotal), entries: plan.ignored(from, size).map(toIgnored) }
	}
}
