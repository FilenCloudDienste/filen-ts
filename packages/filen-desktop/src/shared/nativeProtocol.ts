import { type, type Type } from "arktype"
import path from "node:path"
import {
	DESKTOP_SYNC_PROBLEM_CAUSES,
	type DesktopMountsError,
	type DesktopMountsErrorCode,
	type DesktopMountsRole,
	type DesktopMountsRoleState,
	type DesktopMountsStats,
	type DesktopOfflineEntry,
	type DesktopOfflineItem,
	type DesktopOfflineMarkItem,
	type DesktopOfflineStatus,
	type DesktopOfflineUuids,
	type DesktopSdkRef,
	type DesktopServeProtocol,
	type DesktopSyncActivity,
	type DesktopSyncActivityKind,
	type DesktopSyncConflict,
	type DesktopSyncConflictResolved,
	type DesktopSyncDeletionDecision,
	type DesktopSyncError,
	type DesktopSyncErrorCode,
	type DesktopSyncHeldConflict,
	type DesktopSyncHeldDeletions,
	type DesktopSyncHeldReason,
	type DesktopSyncIgnored,
	type DesktopSyncIssueCounts,
	type DesktopSyncMode,
	type DesktopSyncPlanAction,
	type DesktopSyncPlanList,
	type DesktopSyncPlanPage,
	type DesktopSyncPlanSummary,
	type DesktopSyncResolution,
	type DesktopSyncProblem,
	type DesktopSyncProblemPage,
	type DesktopSyncRetryOutcome,
	type DesktopSyncScanGap,
	type DesktopSyncSkippedSymlink,
	type DesktopSyncStage,
	type DesktopSyncSurvey,
	type DesktopSyncSurveyEntry,
	type DesktopSyncSurveyList,
	type DesktopSyncTransfer,
	type DesktopSyncUnsyncable,
	type DesktopClientSpeed,
	type DesktopSpeed,
	type DesktopOfflineSearchWithin,
	type DesktopTransferError,
	type DesktopFileTurn,
	type DesktopTransferKind,
	type DesktopVfsTuning,
	DESKTOP_OFFLINE_PATH_MAX,
	DESKTOP_OFFLINE_SEARCH_MAX,
	DESKTOP_OFFLINE_UUID_RE,
	markItemVariantValid,
	OFFLINE_QUERY_MAX
} from "@filen/shared/desktop"
import type { TransferRetryState } from "@filen/shared/transferRetry"
import { DESKTOP_SHELL_STRING_MAX_LENGTH } from "@filen/shared/desktopShellStrings"
import { DESKTOP_WEB_CUSTOM_CONCURRENCY_MAX, TRANSFER_KBPS_MAX, TRANSFER_PERFORMANCE_CHOICES } from "@filen/shared/transferPresets"
import { SESSION_BLOB_MAX_LENGTH, TRANSFER_ITEMS_MAX } from "./channels.ts"
import { pinned, tagged } from "./schema.ts"

// The messages between main and the native host (the utility process that owns the sync engine), validated on both
// ends. Plain JSON-safe values only: pair ids travel as decimal strings, bigints exist only inside the host.

const noNul = (value: string): boolean => !value.includes("\0")

// The engine's u64 pair id.
export const pairIdSchema = type(/^(?:0|[1-9]\d{0,19})$/)

// The engine's u64 revision of a pair's problems.
const revisionSchema = type(/^(?:0|[1-9]\d{0,19})$/)

// A sync pair's cloud directory uuid as the SDK accepts it: created by another client, it need not be RFC 4122. In any
// case, as `string.uuid` accepted it before, so no record stored then is dropped.
export const sdkUuidSchema = type(new RegExp(DESKTOP_OFFLINE_UUID_RE.source, "i"))

export const countSchema = type("0 <= number.integer <= 9007199254740991")

// A path inside a pair, relative to its root ("" is the root).
const relPathSchema = type("string <= 4096").narrow(noNul)

// A relPath an operation acts on: never the root.
export const relPathArgSchema = type("0 < string <= 4096").narrow(noNul)

// An absolute local path main resolved itself.
export const localPathSchema = type("0 < string <= 32767").narrow(noNul)

// The longest message or name the protocol carries; the host clips what it reports to it.
export const TEXT_MAX = 4096

const textSchema = type.string.atMostLength(TEXT_MAX)

// The longest SDK error kind name a transfer error carries.
export const ERROR_KIND_MAX = 64

export const syncModeSchema = pinned<DesktopSyncMode>()(
	type("'twoWay' | 'localToRemote' | 'remoteToLocal' | 'localBackup' | 'remoteBackup'")
)

const heldReasonSchema = pinned<DesktopSyncHeldReason>()(
	type("'scanIncomplete' | 'firstSyncWithDeletions' | 'remoteUnconverged' | 'remoteEmptied' | 'exceededThreshold' | 'restoreUnfinished'")
)

export const planListSchema = pinned<DesktopSyncPlanList>()(
	type("'actions' | 'held' | 'conflicts' | 'unsyncable' | 'skippedSymlinks' | 'ignored'")
)

const nodeKindSchema = type("'file' | 'directory'")

const errorCodeSchema = pinned<DesktopSyncErrorCode>()(
	type.enumerated(
		"hostUnavailable",
		"timeout",
		"unauthenticated",
		"pairNotFound",
		"planExpired",
		"rootExpired",
		"rootRefused",
		"localRootMissing",
		"binMissing",
		"localRootUnsupported",
		"localRootChanged",
		"remoteRootMissing",
		"localRootInUse",
		"localRootNested",
		"localRootContains",
		"remoteRootInUse",
		"remoteRootNested",
		"remoteRootContains",
		"modeConflict",
		"invalidIgnore",
		"resolutionRefused",
		"preparationExpired",
		"canceled",
		"unknown"
	)
)

const activityKindSchema = pinned<DesktopSyncActivityKind>()(
	type.enumerated(
		"uploaded",
		"downloaded",
		"createdRemoteDirectory",
		"createdLocalDirectory",
		"trashedRemote",
		"deletedLocal",
		"movedRemote",
		"movedLocal",
		"binned",
		"failed",
		"conflict",
		"deletionsHeld",
		"passFailed",
		"passCompleted"
	)
)

export const nativeErrorSchema = pinned<DesktopSyncError>()(
	type({ code: errorCodeSchema, "pairId?": pairIdSchema, "line?": "number.integer >= 1", "message?": textSchema, "+": "reject" })
)

export type NativeError = DesktopSyncError

const pairFields = {
	id: pairIdSchema,
	localRoot: localPathSchema,
	remoteRoot: sdkUuidSchema,
	mode: syncModeSchema,
	paused: "boolean"
} as const

// A pair as the engine holds it. `firstPassCompleted`: a pass of it completed cleanly (persisted by the engine).
const nativePairSchema = type({ ...pairFields, firstPassCompleted: "boolean", "+": "reject" })

export type NativePair = typeof nativePairSchema.infer

// The transfers a pair reports: every one in flight. A pass moves at most the client's concurrency of files at once (16
// chunks by default, the SDK's JsClientConfig.concurrency), so the cap only drops a transfer whose end went unreported.
export const SYNC_TRANSFERS_KEPT = 16

// Where the SDK holds a transfer on the network (TransferRetryState).
const retryStateSchema = pinned<TransferRetryState>()(type("'retrying' | 'waitingForNetwork'"))

const transferSchema = pinned<DesktopSyncTransfer>()(
	type({
		relPath: relPathSchema,
		direction: "'upload' | 'download'",
		bytes: countSchema,
		total: countSchema,
		"retry?": retryStateSchema,
		"+": "reject"
	})
)

const issueCountsSchema = pinned<DesktopSyncIssueCounts>()(
	type({
		conflicts: countSchema,
		heldDeletions: countSchema,
		unsyncable: countSchema,
		unsyncableUnlisted: countSchema,
		skippedSymlinks: countSchema,
		failed: countSchema,
		"+": "reject"
	})
)

const stageSchema = pinned<DesktopSyncStage>()(
	type({ kind: "'waitingForCloud'", "+": "reject" }).or({
		kind: "'indexing'",
		entries: countSchema,
		filesToHash: countSchema,
		bytesToHash: countSchema,
		filesHashed: countSchema,
		bytesHashed: countSchema,
		"+": "reject"
	})
)

const refusalSchema = type("'remoteCollision' | 'localCollision'")

const retryOutcomeSchema = pinned<DesktopSyncRetryOutcome>()(type("'resolved' | 'remaining' | 'failed'"))

const deletionDecisionSchema = pinned<DesktopSyncDeletionDecision>()(type("'approvalRefused' | 'approvalPartial' | 'restoreRefused'"))

// A pair plus what the host knows live about it.
const nativePairRuntimeSchema = type({
	...pairFields,
	syncing: "boolean",
	progress: type({ done: countSchema, total: countSchema, "+": "reject" }).or("null"),
	transfers: transferSchema.array().atMostLength(SYNC_TRANSFERS_KEPT),
	lastSyncedAt: countSchema.or("null"),
	lastError: textSchema.or("null"),
	retrying: "boolean",
	retryId: countSchema,
	retryOutcome: retryOutcomeSchema.or("null"),
	problemsRevision: revisionSchema.or("null"),
	issues: issueCountsSchema,
	degraded: type({ local: textSchema.or("null"), remote: textSchema.or("null"), "+": "reject" }),
	stage: stageSchema.or("null"),
	halted: type("'localStorageFull' | 'remoteStorageFull' | 'offline' | 'certificateUnverified' | 'remoteRootDeleted' | null"),
	refused: refusalSchema.or("null"),
	"deletionDecision?": deletionDecisionSchema,
	"+": "reject"
})

export type NativePairRuntime = typeof nativePairRuntimeSchema.infer

// Main numbers the entries (`seq`).
export type NativeActivity = Omit<DesktopSyncActivity, "seq">

const nativeActivitySchema = pinned<NativeActivity>()(
	type({
		pairId: pairIdSchema,
		at: countSchema,
		kind: activityKindSchema,
		"relPath?": relPathSchema,
		"to?": relPathSchema,
		"detail?": textSchema,
		"+": "reject"
	})
)

const planSummaryFields = {
	actions: countSchema,
	uploadBytes: countSchema,
	downloadBytes: countSchema,
	heldDeletions: countSchema,
	heldReason: heldReasonSchema.or("null"),
	conflicts: countSchema,
	unsyncable: countSchema,
	skippedSymlinks: countSchema,
	ignored: countSchema,
	refused: refusalSchema.or("null")
} as const

// The summary plus the token that approves the deletions the plan holds.
export interface NativePlanSummary extends DesktopSyncPlanSummary {
	passToken: string | null
}

export const passTokenSchema = type("0 < string <= 256")

export const planSummarySchema = pinned<DesktopSyncPlanSummary>()(type({ ...planSummaryFields, "+": "reject" }))

const nativePlanSummarySchema = pinned<NativePlanSummary>()(
	type({ ...planSummaryFields, passToken: passTokenSchema.or("null"), "+": "reject" })
)

const planActionSchema = pinned<DesktopSyncPlanAction>()(
	type({
		relPath: relPathSchema,
		kind: "'upload' | 'download' | 'createRemoteDirectory' | 'createLocalDirectory' | 'moveRemote' | 'moveLocal' | 'trashRemote' | 'deleteLocal' | 'adoptBaseline'",
		to: relPathSchema.or("null"),
		node: nodeKindSchema,
		size: countSchema.or("null"),
		"+": "reject"
	})
)

const conflictSchema = pinned<DesktopSyncConflict>()(
	type({ relPath: relPathSchema, local: nodeKindSchema.or("null"), remote: nodeKindSchema.or("null"), "+": "reject" })
)

export const resolutionSchema = pinned<DesktopSyncResolution>()(type("'keepLocal' | 'keepRemote' | 'keepBoth'"))

// A held conflict with the resolutions the engine allows for it.
const heldConflictSchema = pinned<DesktopSyncHeldConflict>()(
	type({
		relPath: relPathSchema,
		local: nodeKindSchema.or("null"),
		remote: nodeKindSchema.or("null"),
		resolutions: resolutionSchema.array().atMostLength(3),
		"+": "reject"
	})
)

const conflictResolvedSchema = pinned<DesktopSyncConflictResolved>()(
	type({ quarantined: relPathSchema.or("null"), keptAs: relPathSchema.or("null"), "+": "reject" })
)

const unsyncableSchema = pinned<DesktopSyncUnsyncable>()(
	type({
		relPath: relPathSchema,
		reason: "'invalidName' | 'repeatedFailure' | 'remoteUndecodable' | 'remoteInvalidName' | 'remoteNameNotStorable' | 'remoteBrokenParent' | 'localNameCollision' | 'remoteNameCollision' | 'remoteContentHashMismatch'",
		detail: textSchema.or("null"),
		"+": "reject"
	})
)

const skippedSymlinkSchema = pinned<DesktopSyncSkippedSymlink>()(type({ relPath: relPathSchema, target: relPathSchema, "+": "reject" }))

const ignoredSchema = pinned<DesktopSyncIgnored>()(
	type({
		relPath: relPathSchema,
		level: "'default' | 'user' | 'file'",
		dir: relPathSchema.or("null"),
		pattern: textSchema,
		tracked: "boolean",
		"+": "reject"
	})
)

const planPageSchema = pinned<DesktopSyncPlanPage>()(
	type.or(
		{ list: "'actions' | 'held'", total: countSchema, entries: planActionSchema.array(), "+": "reject" },
		{ list: "'conflicts'", total: countSchema, entries: conflictSchema.array(), "+": "reject" },
		{ list: "'unsyncable'", total: countSchema, entries: unsyncableSchema.array(), "+": "reject" },
		{ list: "'skippedSymlinks'", total: countSchema, entries: skippedSymlinkSchema.array(), "+": "reject" },
		{ list: "'ignored'", total: countSchema, entries: ignoredSchema.array(), "+": "reject" }
	)
)

const problemSchema = pinned<DesktopSyncProblem>()(
	type({
		key: textSchema,
		relPath: relPathSchema,
		cause: type.enumerated(...DESKTOP_SYNC_PROBLEM_CAUSES),
		detail: textSchema,
		retryPending: "boolean",
		"+": "reject"
	})
)

const problemPageSchema = pinned<DesktopSyncProblemPage>()(
	type({ total: countSchema, more: "boolean", revision: revisionSchema, entries: problemSchema.array(), "+": "reject" })
)

const scanGapSchema = pinned<DesktopSyncScanGap>()(
	type({
		relPath: relPathSchema,
		cause: "'unreadable' | 'changedDuringScan' | 'nonUtf8Name'",
		kind: textSchema.or("null"),
		"+": "reject"
	})
)

const heldDeletionsSchema = pinned<DesktopSyncHeldDeletions>()(
	type({
		passToken: passTokenSchema.or("null"),
		reason: heldReasonSchema.or("null"),
		total: countSchema,
		entries: planActionSchema.array(),
		gaps: scanGapSchema.array().atMostLength(100),
		gapsTotal: countSchema,
		"+": "reject"
	})
)

export const planIdSchema = type("0 < string <= 64")

// A prepare under way, named by the page that asked for it.
export const requestIdSchema = type("string.uuid")

export const preparationIdSchema = type("0 < string <= 64")

export const surveyListSchema = pinned<DesktopSyncSurveyList>()(
	type("'outsideDirectories' | 'loops' | 'unreadable' | 'collisions' | 'invalidNames'")
)

const surveySchema = pinned<DesktopSyncSurvey>()(
	type({
		complete: "boolean",
		remoteUnverified: "boolean",
		directories: countSchema,
		files: countSchema,
		bytes: countSchema,
		outsideDirectories: countSchema,
		otherDeviceDirectories: countSchema,
		loops: countSchema,
		unreadable: countSchema,
		collisions: countSchema,
		invalidNames: countSchema,
		ignored: countSchema,
		ruleErrors: countSchema,
		"+": "reject"
	})
)

const surveyEntrySchema = pinned<DesktopSyncSurveyEntry>()(type({ relPath: relPathSchema, detail: textSchema.or("null"), "+": "reject" }))

// The engine pages at most 1000 entries at a time.
const pageLimitSchema = type("1 <= number.integer <= 1000")

// An ignore text: the engine allows 1 MiB per rule file.
export const ignoreTextSchema = type("string <= 1048576")

const noArgs = type({ "+": "reject" })
const pairArgs = type({ pairId: pairIdSchema, "+": "reject" })
const pageArgs = type({ pairId: pairIdSchema, offset: countSchema, limit: pageLimitSchema, "+": "reject" })
const done = type("null")

// What evaluatePlan found. `check` (only when asked for): the first-run guard's scan of the plan's actions. The summary's
// action count includes the adoptions that transfer nothing, so the scan counts the uploads and downloads, and
// `overwrites` the transfers that replace a file their destination holds.
const evaluationSchema = type({ status: "'unconverged'", "+": "reject" }).or({
	status: "'ok'",
	planId: planIdSchema,
	summary: nativePlanSummarySchema,
	check: type({
		uploads: countSchema,
		downloads: countSchema,
		overwrites: type({ files: countSchema, bytes: countSchema, "+": "reject" }),
		"+": "reject"
	}).or("null"),
	"+": "reject"
})

// Every engine call main can make, with its arguments and result.
export const SYNC_OPS = {
	listPairs: { args: noArgs, result: nativePairSchema.array() },
	// Checks a new pair's directory, posting prepareProgress; confirmPair adds it. The engine's token stays in the host.
	preparePair: {
		args: type({
			requestId: requestIdSchema,
			localRoot: localPathSchema,
			remoteRoot: sdkUuidSchema,
			mode: syncModeSchema,
			"+": "reject"
		}),
		result: type({ preparationId: preparationIdSchema, survey: surveySchema, "+": "reject" })
	},
	// Nothing for a request that is not under way.
	cancelPrepare: { args: type({ requestId: requestIdSchema, "+": "reject" }), result: done },
	preparationPage: {
		args: type({
			preparationId: preparationIdSchema,
			list: surveyListSchema,
			offset: countSchema,
			limit: pageLimitSchema,
			"+": "reject"
		}),
		result: type({ total: countSchema, entries: surveyEntrySchema.array(), "+": "reject" })
	},
	releasePreparation: { args: type({ preparationId: preparationIdSchema, "+": "reject" }), result: done },
	// Adds the pair; confirming again answers with the same one.
	confirmPair: {
		args: type({ preparationId: preparationIdSchema, "+": "reject" }),
		result: type({ pairId: pairIdSchema, "+": "reject" })
	},
	// Checks and adds at once, for a pair the user agreed to before: as slow as preparePair, and canceled (cancelPrepare)
	// by its `requestId`.
	addPair: {
		args: type({
			"requestId?": requestIdSchema,
			localRoot: localPathSchema,
			remoteRoot: sdkUuidSchema,
			mode: syncModeSchema,
			"+": "reject"
		}),
		result: type({ pairId: pairIdSchema, "+": "reject" })
	},
	removePair: { args: pairArgs, result: done },
	// Refuses (remoteRootMissing, remoteRootInUse/Nested/Contains) what addPair would refuse `remoteRoot` for once
	// `pairId` is removed, checked while that pair still stands.
	checkReplacement: { args: type({ pairId: pairIdSchema, remoteRoot: sdkUuidSchema, "+": "reject" }), result: done },
	pause: { args: pairArgs, result: done },
	resume: { args: pairArgs, result: done },
	// `backlog`: what happens to the changes a backup mode kept from the destination; null when leaving no backup mode.
	setMode: {
		args: type({ pairId: pairIdSchema, mode: syncModeSchema, backlog: "'propagate' | 'adoptDestination' | null", "+": "reject" }),
		result: done
	},
	requestPass: { args: pairArgs, result: done },
	// Whether the cache has read the pair's cloud directory, waiting a while for it.
	awaitConverged: { args: pairArgs, result: type("boolean") },
	evaluatePlan: {
		args: type({ pairId: pairIdSchema, "check?": "boolean", "+": "reject" }),
		result: evaluationSchema
	},
	planPage: {
		args: type({ planId: planIdSchema, list: planListSchema, offset: countSchema, limit: pageLimitSchema, "+": "reject" }),
		result: planPageSchema
	},
	releasePlan: { args: type({ planId: planIdSchema, "+": "reject" }), result: done },
	conflicts: { args: pageArgs, result: type({ total: countSchema, entries: heldConflictSchema.array(), "+": "reject" }) },
	// The result is where the copy that lost went: keepRemote's bin path, or the path keepBoth kept it at.
	resolveConflict: {
		args: type({
			pairId: pairIdSchema,
			relPath: relPathArgSchema,
			resolution: resolutionSchema,
			"+": "reject"
		}),
		result: conflictResolvedSchema
	},
	// Resolves the given conflicts one after another, a path that fails left in place.
	resolveConflicts: {
		args: type({
			pairId: pairIdSchema,
			resolution: resolutionSchema,
			relPaths: relPathArgSchema.array().moreThanLength(0).atMostLength(1000),
			"+": "reject"
		}),
		result: type({ resolved: countSchema, failed: countSchema, "+": "reject" })
	},
	heldDeletions: { args: pairArgs, result: heldDeletionsSchema },
	approveDeletions: { args: type({ pairId: pairIdSchema, passToken: passTokenSchema, "+": "reject" }), result: done },
	restoreDeletions: { args: type({ pairId: pairIdSchema, passToken: passTokenSchema, "+": "reject" }), result: done },
	retryPath: { args: type({ pairId: pairIdSchema, relPath: relPathArgSchema, "+": "reject" }), result: done },
	// Clears every failure streak, then asks for a pass.
	retryAll: { args: pairArgs, result: done },
	// What the engine remembers is wrong with the pair, read from memory.
	problems: { args: pageArgs, result: problemPageSchema },
	// From the last pass's report (the first 1000); null before this host saw one.
	unsyncablePaths: {
		args: pageArgs,
		result: type({ total: countSchema, entries: unsyncableSchema.array(), "+": "reject" }).or("null")
	},
	// The same report's directories that sync under another path, which are no unsyncable paths.
	skippedSymlinks: {
		args: pageArgs,
		result: type({ total: countSchema, entries: skippedSymlinkSchema.array(), "+": "reject" }).or("null")
	},
	// Holds every deletion until a clean pass of the pair applied or held none; then the engine's default comes back.
	setMigratedGuard: { args: pairArgs, result: done },
	ignoredPaths: { args: pageArgs, result: type({ total: countSchema, entries: ignoredSchema.array(), "+": "reject" }) },
	userIgnore: { args: noArgs, result: ignoreTextSchema },
	setUserIgnore: { args: type({ text: ignoreTextSchema, "+": "reject" }), result: done },
	defaultIgnore: { args: noArgs, result: textSchema.array() }
} as const

// Mounts. Every role serves the whole drive; the host runs one rclone for all of them and reconciles it to the last
// desired state main sent.

export const SERVE_PROTOCOLS = ["webdav", "s3", "ftp", "sftp", "http", "restic", "nfs"] as const satisfies readonly DesktopServeProtocol[]

export const serveProtocolSchema = pinned<DesktopServeProtocol>()(type.enumerated(...SERVE_PROTOCOLS))

const roleSchema = pinned<DesktopMountsRole>()(type.enumerated("drive", ...SERVE_PROTOCOLS))

const roleStateSchema = pinned<DesktopMountsRoleState>()(type("'off' | 'starting' | 'running' | 'stopping' | 'error'"))

// The protocols that can serve over https: the HTTP-based ones.
export const HTTPS_PROTOCOLS: ReadonlySet<DesktopServeProtocol> = new Set(["webdav", "s3", "http", "restic"])

const mountsErrorCodeSchema = pinned<DesktopMountsErrorCode>()(
	type.enumerated(
		"hostUnavailable",
		"fuseMissing",
		"mountPointInvalid",
		"mountPointNotEmpty",
		"mountPointInUse",
		"driveLetterInUse",
		"portInUse",
		"addressUnavailable",
		"authRequired",
		"uploadsPending",
		"unsupportedProtocol",
		"binaryInvalid",
		"unauthenticated",
		"timeout",
		"mountPointExpired",
		"credentialsInvalid",
		"credentialsWeak",
		"acknowledgementRequired",
		"driveUnmounted",
		"daemonUnstable",
		"unknown"
	)
)

export const mountsErrorSchema = pinned<DesktopMountsError>()(type({ code: mountsErrorCodeSchema, "message?": textSchema, "+": "reject" }))

export type NativeMountsError = DesktopMountsError

export const vfsTuningSchema = pinned<DesktopVfsTuning>()(
	type({
		cacheMaxGiB: "1 <= number.integer <= 65536",
		cacheMinFreeGiB: "0 <= number.integer <= 65536",
		cacheMaxAgeHours: "1 <= number.integer <= 87600",
		dirCacheSeconds: "1 <= number.integer <= 86400",
		"+": "reject"
	})
)

// The old client's tuning.
export const DEFAULT_TUNING: DesktopVfsTuning = { cacheMaxGiB: 32, cacheMinFreeGiB: 16, cacheMaxAgeHours: 720, dirCacheSeconds: 15 }

// An explicit listen address: an IP literal or "localhost", never empty (rclone would bind every interface).
export const listenHostSchema = type("string.ip").or("'localhost'")

export function isLoopbackHost(host: string): boolean {
	return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

export const portSchema = type("1 <= number.integer <= 65535")

// rclone splits basic credentials at ":" and its s3 key pair at ",".
const credentialTextSchema = type("0 < string <= 256").narrow(value => !/[:\p{Cc}]/u.test(value))

export const basicAuthSchema = type({ kind: "'basic'", user: credentialTextSchema, password: credentialTextSchema, "+": "reject" })

export const s3AuthSchema = type({
	kind: "'s3'",
	accessKeyId: /^[A-Za-z0-9]{16,128}$/,
	secretAccessKey: /^[A-Za-z0-9+/=_-]{16,128}$/,
	"+": "reject"
})

const serveAuthSchema = type.or(basicAuthSchema, s3AuthSchema, { kind: "'none'", "+": "reject" })

export type NativeServeAuth = typeof serveAuthSchema.infer

// The credentials a protocol takes: none for nfs, which has no authentication and only ever listens on loopback.
export function authKindOf(protocol: DesktopServeProtocol): NativeServeAuth["kind"] {
	return protocol === "nfs" ? "none" : protocol === "s3" ? "s3" : "basic"
}

const serveSchema = type({
	protocol: serveProtocolSchema,
	host: listenHostSchema,
	port: portSchema,
	auth: serveAuthSchema,
	// `fingerprint` tells a replaced certificate from the one before it at the same paths.
	tls: type({ cert: localPathSchema, key: localPathSchema, fingerprint: "0 < string <= 256", "+": "reject" }).or("null"),
	readOnly: "boolean",
	"+": "reject"
}).narrow(
	(serve, ctx) =>
		(serve.auth.kind === authKindOf(serve.protocol) || ctx.mustBe(`${serve.protocol} credentials`)) &&
		(serve.auth.kind !== "none" || isLoopbackHost(serve.host) || ctx.mustBe("a loopback address")) &&
		(serve.tls === null || HTTPS_PROTOCOLS.has(serve.protocol) || ctx.mustBe("served without tls"))
)

export type NativeServe = typeof serveSchema.infer

// The bundled rclone; `sha256` is checked where nothing re-signs the binary (Linux).
const binarySchema = type({ path: localPathSchema, sha256: type(/^[0-9a-f]{64}$/).or("null"), "+": "reject" })

const desiredSchema = type({
	binary: binarySchema,
	stateDir: localPathSchema,
	cacheDir: localPathSchema,
	logFile: localPathSchema.or("null"),
	tuning: vfsTuningSchema,
	drive: type({ mountPoint: localPathSchema, readOnly: "boolean", "+": "reject" }).or("null"),
	serves: serveSchema
		.array()
		.narrow(
			(serves, ctx) => new Set(serves.map(serve => serve.protocol)).size === serves.length || ctx.mustBe("one entry per protocol")
		),
	"+": "reject"
})

// Everything the host should run; anything running that this does not name is stopped.
export type NativeMountsDesired = typeof desiredSchema.infer

const nativeMountsStatusSchema = type({
	roles: type({ role: roleSchema, state: roleStateSchema, error: mountsErrorSchema.or("null"), "+": "reject" }).array(),
	// null while no rclone runs.
	uploads: type({ pending: countSchema, errored: countSchema, "+": "reject" }).or("null"),
	"+": "reject"
})

export type NativeMountsStatus = typeof nativeMountsStatusSchema.infer

const mountsStatsSchema = pinned<DesktopMountsStats>()(
	type({
		transfers: type({ name: textSchema, bytes: countSchema, total: countSchema, speed: countSchema, "+": "reject" }).array(),
		uploadsInProgress: countSchema,
		uploadsQueued: countSchema,
		"+": "reject"
	})
)

// A Windows drive letter the drive may take; A-C are never offered.
export const driveLetterSchema = type(/^[D-Z]$/)

const dirArgs = type({ dir: localPathSchema, "+": "reject" })

// rclone refuses to clear a cache the daemon on `stateDir` runs on.
const clearCacheArgs = type({ stateDir: localPathSchema, dir: localPathSchema, "+": "reject" })

// The calls that drive rclone. `quiesceLegacy` stops the old client's rclone and unmounts its stale mount; `drainCache`
// runs a temporary rclone on an old cache until its uploads finished or the timeout passed.
export const MOUNTS_OPS = {
	mountsApply: { args: type({ desired: desiredSchema, "+": "reject" }), result: nativeMountsStatusSchema },
	mountsStatus: { args: noArgs, result: nativeMountsStatusSchema },
	mountsStats: { args: noArgs, result: mountsStatsSchema },
	driveLetters: { args: noArgs, result: driveLetterSchema.array() },
	cacheUsage: { args: dirArgs, result: type({ usedBytes: countSchema, freeBytes: countSchema, "+": "reject" }) },
	clearCache: { args: clearCacheArgs, result: done },
	quiesceLegacy: {
		args: type({ binDir: localPathSchema, mountPoints: localPathSchema.array().atMostLength(16), "+": "reject" }),
		result: type({ stopped: countSchema, unmounted: localPathSchema.array(), "+": "reject" })
	},
	drainCache: {
		args: type({
			binary: binarySchema,
			stateDir: localPathSchema,
			dir: localPathSchema,
			timeoutMs: "1000 <= number.integer <= 7200000",
			"+": "reject"
		}),
		result: type({ pending: countSchema, errored: countSchema, "+": "reject" })
	}
} as const

export const transferIdSchema = type("string.uuid")

// A file's whole-life id (napi StableUuid).
export const stableUuidSchema = type("0 < string <= 64")

// A download is staged as `<stem>.filendl` beside its target: ours under the transfer id, the SDK's own temp under the
// file's uuid. The SDK picks its temp's suffix, so this is an external contract and not ours to rename.
export const STAGING_EXT = ".filendl"

// A uuid in any case: a staging name's stem.
export const UUID_STEM = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function stagingName(stem: string): string {
	return `${stem}${STAGING_EXT}`
}

// A uuid-stem `.filendl` name, the suffix in any case.
export function isStagingName(name: string): boolean {
	const stem = name.length - STAGING_EXT.length

	return stem > 0 && name.slice(stem).toLowerCase() === STAGING_EXT && UUID_STEM.test(name.slice(0, stem))
}

export const listingIdSchema = type("string.uuid")

const transferIdsArgs = type({ ids: transferIdSchema.array().moreThanLength(0).atMostLength(TRANSFER_ITEMS_MAX), "+": "reject" })

const turnArgs = type({ id: transferIdSchema, paused: "boolean", "+": "reject" })

// What the host answers a take: all of a page's but hostDown, which only main knows.
export type HostFileTurn = Exclude<DesktopFileTurn, "hostDown">

// An absolute local path on the host's platform.
export const absolutePathSchema = localPathSchema.narrow(value => path.isAbsolute(value))

// A stringifyEnvelope of a wasm-shaped SDK value (a File or Dir is under 2 KiB). It carries file keys: never logged.
export const SDK_VALUE_MAX_LENGTH = 8192

const sdkWireSchema = type("string > 0").atMostLength(SDK_VALUE_MAX_LENGTH)

export const sdkRefSchema = pinned<DesktopSdkRef>()(
	type({
		variant: type.enumerated(
			"AnyFile.File",
			"AnyFile.Shared",
			"AnyFile.Linked",
			"AnyNormalDir.Dir",
			"AnyNormalDir.Root",
			"AnyDirWithContext.Normal.Dir",
			"AnyDirWithContext.Normal.Root",
			"AnyDirWithContext.Shared.Dir",
			"AnyDirWithContext.Shared.Root",
			"AnyDirWithContext.Linked.Dir",
			"AnyDirWithContext.Linked.Root"
		),
		value: sdkWireSchema,
		"+": "reject"
	})
)

export const transferErrorSchema = pinned<DesktopTransferError>()(
	type({
		code: type.enumerated(
			"hostUnavailable",
			"timeout",
			"unauthenticated",
			"interrupted",
			"invalidItem",
			"localMissing",
			"localDenied",
			"localFull",
			"localInUse",
			"storageFull",
			"unknown"
		),
		"kind?": type.string.atMostLength(ERROR_KIND_MAX),
		"message?": textSchema,
		"+": "reject"
	})
)

const transferConflictSchema = type("'replace' | 'keepBoth'")

// An upload parent: a directory of the user's drive, or the account root.
const normalDirRefSchema = type({
	variant: type.enumerated("AnyNormalDir.Dir", "AnyNormalDir.Root"),
	value: sdkWireSchema,
	"+": "reject"
})

// A directory the offline store can hold: an own directory, or one shared with the user.
const offlineDirRefSchema = type({
	variant: type.enumerated("AnyDirWithContext.Normal.Dir", "AnyDirWithContext.Shared.Dir", "AnyDirWithContext.Shared.Root"),
	value: sdkWireSchema,
	"+": "reject"
})

// downloadDirectory: the host creates a free name (keep both). downloadOfflineDirectory: the same, copied from the
// offline store where it holds `uuid` current, else downloadDirectory. downloadListed: a file of a held listing,
// written over what is there (temp directories only). downloadStored: the offline store's copy of file `uuid`, never
// downloaded, written over what is there (temp directories only). uploadFile: under `name` when given, else the local
// one.
const transferSpecSchema = type.or(
	{
		id: transferIdSchema,
		t: "'downloadFile'",
		file: sdkRefSchema,
		path: absolutePathSchema,
		conflict: transferConflictSchema,
		// The offline store holds the file: the host copies its own stored copy, else downloads it.
		"offline?": "true",
		// Open-in-app: the SDK runs it ahead of bulk transfers and outside the files-at-once cap.
		"interactive?": "true",
		"+": "reject"
	},
	{ id: transferIdSchema, t: "'downloadDirectory'", dir: sdkRefSchema, path: absolutePathSchema, "+": "reject" },
	{
		id: transferIdSchema,
		t: "'downloadOfflineDirectory'",
		dir: offlineDirRefSchema,
		uuid: type(DESKTOP_OFFLINE_UUID_RE),
		path: absolutePathSchema,
		"+": "reject"
	},
	{
		id: transferIdSchema,
		t: "'downloadListed'",
		listingId: listingIdSchema,
		index: countSchema,
		path: absolutePathSchema,
		"+": "reject"
	},
	{
		id: transferIdSchema,
		t: "'downloadStored'",
		uuid: type(DESKTOP_OFFLINE_UUID_RE),
		path: absolutePathSchema,
		"+": "reject"
	},
	{
		id: transferIdSchema,
		t: "'uploadFile'",
		path: absolutePathSchema,
		parent: sdkRefSchema,
		"name?": "0 < string <= 1024",
		"+": "reject"
	}
)

export type NativeTransferSpec = typeof transferSpecSchema.infer

export const TRANSFER_SDK_MAX_LENGTH = 16 * 1024 ** 2

export function specSdkLength(spec: NativeTransferSpec): number {
	switch (spec.t) {
		case "downloadFile":
			return spec.file.value.length
		case "downloadDirectory":
		case "downloadOfflineDirectory":
			return spec.dir.value.length
		case "downloadListed":
		case "downloadStored":
			return 0
		case "uploadFile":
			return spec.parent.value.length
	}
}

// One call's SDK values together, from the lengths already checked: no second walk.
export function sdkValuesFit<T>(items: readonly T[], length: (item: T) => number, max = TRANSFER_SDK_MAX_LENGTH): boolean {
	let total = 0

	for (const item of items) {
		total += length(item)
	}

	return total <= max
}

// Items in host calls of at most TRANSFER_ITEMS_MAX items and TRANSFER_SDK_MAX_LENGTH of SDK values each (usually one).
export function hostBatches<T>(items: readonly T[], length: (item: T) => number): T[][] {
	const result: T[][] = []
	let batch: T[] = []
	let total = 0

	for (const item of items) {
		const size = length(item)

		if (batch.length === TRANSFER_ITEMS_MAX || (batch.length > 0 && total + size > TRANSFER_SDK_MAX_LENGTH)) {
			result.push(batch)
			batch = []
			total = 0
		}

		batch.push(item)
		total += size
	}

	result.push(batch)

	return result
}

// segments: raw remote names, the dragged item's name first. listIndex: the file's index in the held listing, null
// for directories and for top-level file items (downloaded by ref). source: the index of the dragged item.
export const treeEntrySchema = type({
	segments: "string[] > 0",
	directory: "boolean",
	size: countSchema,
	mtimeMs: countSchema.or("null"),
	listIndex: countSchema.or("null"),
	source: countSchema,
	"+": "reject"
})

export type NativeTreeEntry = typeof treeEntrySchema.infer

// SDK values of at most 16 MiB together. These narrows take the value alone: one that also takes arktype's context
// makes every check of its schema collect errors as it goes, ~20 times slower jitless on a 10k-item call.
function specsFit(args: { specs: NativeTransferSpec[] }): boolean {
	return sdkValuesFit(args.specs, specSdkLength)
}

function listItemsFit(args: { items: { ref: DesktopSdkRef }[] }): boolean {
	return sdkValuesFit(args.items, item => item.ref.value.length)
}

// The calls that run drive transfers on real paths. transfersListTree lists each directory item once
// (listDirRecursiveWithPaths); the host keeps the files under `listingId` until released or restarted.
export const TRANSFER_OPS = {
	transfersStart: {
		args: type({ specs: transferSpecSchema.array().moreThanLength(0).atMostLength(TRANSFER_ITEMS_MAX), "+": "reject" }).narrow(
			specsFit
		),
		result: done
	},
	transfersCancel: { args: transferIdsArgs, result: done },
	transfersPause: { args: transferIdsArgs.merge({ paused: "boolean" }), result: done },
	transfersListTree: {
		args: type({
			listingId: listingIdSchema,
			items: type({ ref: sdkRefSchema, name: "0 < string <= 1024", "+": "reject" })
				.array()
				.moreThanLength(0)
				.atMostLength(TRANSFER_ITEMS_MAX),
			maxEntries: "1 <= number.integer <= 10000",
			"+": "reject"
		}).narrow(listItemsFit),
		result: type.or(
			{ entries: treeEntrySchema.array().atMostLength(TRANSFER_ITEMS_MAX), "+": "reject" },
			{ tooMany: countSchema, "+": "reject" }
		)
	},
	transfersReleaseTree: { args: type({ listingId: listingIdSchema, "+": "reject" }), result: done },
	// A turn among the transfers client's files at once for one of the page's uploads (takeFileTurn), by a uuid the
	// page picked: answered once had, once released before that (or given back by the host's stop), or at once by an
	// addon without turns. Held until released or the host stops; `paused` holds no place, and a resume takes one at once.
	transfersTakeTurn: {
		args: turnArgs,
		result: type({ turn: pinned<HostFileTurn>()(type("'held' | 'released' | 'unsupported'")), "+": "reject" })
	},
	transfersReleaseTurns: { args: transferIdsArgs, result: done },
	transfersPauseTurn: { args: turnArgs, result: done },
	// Where an open copy's file is now, by its lineage: the head (same as opened, or newer) with its current name, size,
	// modification time (ms) and parent, or gone. A gone head is fileGone; parentGone is a live head whose directory is gone or trashed.
	transfersOpenResolve: {
		args: type({ stableUuid: stableUuidSchema, openedUuid: type(DESKTOP_OFFLINE_UUID_RE), "+": "reject" }),
		result: type.or(
			{
				verdict: "'same' | 'newer'",
				uuid: type(DESKTOP_OFFLINE_UUID_RE),
				name: "0 < string <= 1024",
				size: countSchema,
				// Negative before 1970.
				modified: "-9007199254740991 <= number.integer <= 9007199254740991",
				parent: type({ uuid: type(DESKTOP_OFFLINE_UUID_RE), ref: normalDirRefSchema, "+": "reject" }),
				"+": "reject"
			},
			{ verdict: "'fileGone' | 'parentGone'", "+": "reject" }
		)
	},
	// A free name for `name` in `parent` (one listing): an edited copy's or the drive's keep-both one.
	transfersFreeName: {
		args: type({ parent: normalDirRefSchema, name: "0 < string <= 1024", style: "'editedCopy' | 'keepBoth'", "+": "reject" }),
		result: type({ name: "0 < string <= 1024", "+": "reject" })
	}
} as const

// Items kept on this machine for offline use (the host's offline store).

// All uuids of one `offline` message together.
export const OFFLINE_UUIDS_MAX = 20_000

// What the SDK accepts as a uuid; uploaded by another client, it need not be RFC 4122.
const storeUuidSchema = type(DESKTOP_OFFLINE_UUID_RE)

const storeUuidsSchema = storeUuidSchema.array().moreThanLength(0).atMostLength(TRANSFER_ITEMS_MAX)

const transferKindSchema = pinned<DesktopTransferKind>()(type("'file' | 'directory'"))

const markItemFields = {
	kind: transferKindSchema,
	ref: sdkRefSchema,
	name: "0 < string <= 1024",
	size: countSchema,
	parent: sdkRefSchema.or("null"),
	"+": "reject"
} as const

// One item to mark as the bridge IPC checks it: with its uuid, which main keeps on the item's transfers row. The op
// passes it on, and the host refuses an item whose ref names another uuid.
export const markItemSchema = pinned<DesktopOfflineMarkItem>()(
	type({ ...markItemFields, uuid: storeUuidSchema }).narrow(markItemVariantValid)
)

export function markItemSdkLength(item: { ref: DesktopSdkRef; parent: DesktopSdkRef | null }): number {
	return item.ref.value.length + (item.parent === null ? 0 : item.parent.value.length)
}

// Takes the value alone, as specsFit does.
function markItemsFit(args: { items: { ref: DesktopSdkRef; parent: DesktopSdkRef | null }[] }): boolean {
	return sdkValuesFit(args.items, markItemSdkLength)
}

// Takes the item alone, as specsFit does.
function itemErrorMatchesState(item: { state: DesktopOfflineItem["state"]; error: DesktopTransferError | null }): boolean {
	return (item.state === "error") === (item.error !== null)
}

export const offlineItemSchema = pinned<DesktopOfflineItem>()(
	type({
		uuid: storeUuidSchema,
		kind: transferKindSchema,
		scope: "'own' | 'shared'",
		name: textSchema,
		parentUuid: storeUuidSchema.or("null"),
		markedAt: countSchema,
		state: "'downloading' | 'ready' | 'error'",
		error: transferErrorSchema.or("null"),
		size: countSchema,
		files: countSchema,
		storedFiles: countSchema,
		stableUuid: stableUuidSchema.or("null"),
		"+": "reject"
	}).narrow(itemErrorMatchesState)
)

export const offlineEntrySchema = pinned<DesktopOfflineEntry>()(
	type({
		uuid: storeUuidSchema,
		root: storeUuidSchema,
		parentUuid: storeUuidSchema.or("null"),
		kind: transferKindSchema,
		name: textSchema,
		path: type.string.atMostLength(DESKTOP_OFFLINE_PATH_MAX),
		size: countSchema,
		mime: textSchema.or("null"),
		lastModified: countSchema.or("null"),
		created: countSchema.or("null"),
		timestamp: countSchema,
		color: textSchema.or("null"),
		stableUuid: stableUuidSchema.or("null"),
		stored: "boolean",
		"+": "reject"
	})
)

export const offlineStatusSchema = pinned<DesktopOfflineStatus>()(
	type({ items: countSchema, errors: countSchema, totalBytes: countSchema, syncing: "boolean", "+": "reject" })
)

const offlineUuidListSchema = storeUuidSchema.array().atMostLength(OFFLINE_UUIDS_MAX)

export const offlineUuidsSchema = pinned<DesktopOfflineUuids>()(
	type({ files: offlineUuidListSchema, directories: offlineUuidListSchema, roots: offlineUuidListSchema, "+": "reject" })
)

export const offlineSearchWithinSchema = pinned<DesktopOfflineSearchWithin>()(
	type({ root: storeUuidSchema, path: type.string.atMostLength(DESKTOP_OFFLINE_PATH_MAX), "+": "reject" })
)

const offlineUuidArgs = type({ uuid: storeUuidSchema, "+": "reject" })

const offlineUuidsArgs = type({ uuids: storeUuidsSchema, "+": "reject" })

// The calls on the offline store. offlineMark starts one transfers row per item (`id`); offlineCancel cancels such rows,
// which unmarks their items. offlineMissing: main found a stored copy gone from disk.
export const OFFLINE_OPS = {
	offlineMark: {
		args: type({
			// Built from the fields, not markItemSchema.merge: merge drops the narrow.
			// `uuid`: the page's, which names main's transfers row; the host checks it against the ref.
			items: type({ ...markItemFields, uuid: storeUuidSchema, id: transferIdSchema })
				.narrow(markItemVariantValid)
				.array()
				.moreThanLength(0)
				.atMostLength(TRANSFER_ITEMS_MAX),
			"+": "reject"
		}).narrow(markItemsFit),
		result: done
	},
	offlineCancel: { args: transferIdsArgs, result: done },
	offlineUnmark: { args: offlineUuidsArgs, result: done },
	// Neither offlineItems nor offlineList pages: every item, every child of the directory (a trusted host's reply).
	offlineItems: { args: noArgs, result: type({ items: offlineItemSchema.array(), "+": "reject" }) },
	offlineList: {
		args: offlineUuidArgs,
		result: type.or({ entries: offlineEntrySchema.array(), "+": "reject" }, { missing: "true", "+": "reject" })
	},
	offlineSearch: {
		args: type({
			query: type.string.moreThanLength(0).atMostLength(OFFLINE_QUERY_MAX),
			limit: type.number.divisibleBy(1).atLeast(1).atMost(DESKTOP_OFFLINE_SEARCH_MAX),
			within: offlineSearchWithinSchema.or("null"),
			"+": "reject"
		}),
		result: type({ entries: offlineEntrySchema.array().atMostLength(DESKTOP_OFFLINE_SEARCH_MAX), "+": "reject" })
	},
	offlineSyncNow: { args: noArgs, result: done },
	offlineRetry: { args: offlineUuidsArgs, result: done },
	offlineRemoveAll: { args: noArgs, result: done },
	offlineMissing: { args: offlineUuidArgs, result: done }
} as const

export const NATIVE_OPS = { ...SYNC_OPS, ...MOUNTS_OPS, ...TRANSFER_OPS, ...OFFLINE_OPS } as const

export type SyncOp = keyof typeof SYNC_OPS

export type MountsOp = keyof typeof MOUNTS_OPS

export type TransfersOp = keyof typeof TRANSFER_OPS

export type OfflineOp = keyof typeof OFFLINE_OPS

export type NativeOp = keyof typeof NATIVE_OPS

export function isMountsOp(op: NativeOp): op is MountsOp {
	return Object.hasOwn(MOUNTS_OPS, op)
}

export function isTransfersOp(op: NativeOp): op is TransfersOp {
	return Object.hasOwn(TRANSFER_OPS, op)
}

export function isOfflineOp(op: NativeOp): op is OfflineOp {
	return Object.hasOwn(OFFLINE_OPS, op)
}

const transferEventSchema = type({
	k: "'progress'",
	id: transferIdSchema,
	size: countSchema,
	bytes: countSchema,
	// Absent while it moves.
	"retry?": retryStateSchema,
	"+": "reject"
}).or({
	k: "'settled'",
	id: transferIdSchema,
	outcome: "'done' | 'completedWithErrors' | 'error' | 'cancelled'",
	"error?": transferErrorSchema,
	// The created File of an upload, wasm-shaped.
	"uploaded?": sdkWireSchema,
	// The uploaded file's uuid and whole-life id, also when `uploaded` was left out.
	"uploadedUuid?": transferIdSchema,
	"uploadedStableUuid?": stableUuidSchema,
	// Where a download landed when the host picked the name.
	"savedPath?": absolutePathSchema,
	"+": "reject"
})

export type NativeTransferEvent = typeof transferEventSchema.infer

// One host message per feed round.
export const TRANSFER_EVENTS_MAX = 20_000

export type NativeOpArgs<K extends NativeOp> = (typeof NATIVE_OPS)[K]["args"]["infer"]

export type NativeOpResult<K extends NativeOp> = (typeof NATIVE_OPS)[K]["result"]["infer"]

export function opArgs<K extends NativeOp>(op: K): (typeof NATIVE_OPS)[K]["args"] {
	return NATIVE_OPS[op].args
}

export function opResult<K extends NativeOp>(op: K): (typeof NATIVE_OPS)[K]["result"] {
	return NATIVE_OPS[op].result
}

// What a failed call may report: a mounts call its own codes, a transfers or offline call the transfer ones, an engine
// call the sync ones.
export function opError(op: NativeOp): Type<DesktopSyncError> | Type<DesktopMountsError> | Type<DesktopTransferError> {
	if (isMountsOp(op)) {
		return mountsErrorSchema
	}

	return isTransfersOp(op) || isOfflineOp(op) ? transferErrorSchema : nativeErrorSchema
}

const opSchema = type.enumerated(...(Object.keys(NATIVE_OPS) as NativeOp[]))

export const callIdSchema = countSchema

const kbpsSchema = type.number.divisibleBy(1).atLeast(0).atMost(TRANSFER_KBPS_MAX)

const clientSpeedSchema = pinned<DesktopClientSpeed>()(
	type({
		preset: type.enumerated(...TRANSFER_PERFORMANCE_CHOICES),
		customConcurrency: type.number.divisibleBy(1).atLeast(1).atMost(DESKTOP_WEB_CUSTOM_CONCURRENCY_MAX),
		uploadKbps: kbpsSchema,
		downloadKbps: kbpsSchema,
		"+": "reject"
	})
)

// Both clients' speed, as main stores it and the host applies it.
export const speedSchema = pinned<DesktopSpeed>()(type({ sync: clientSpeedSchema, transfers: clientSpeedSchema, "+": "reject" }))

// The files-at-once cap each client runs with, as main resolves it from the prefs (filesAtOnceOf); 0 is no cap. The host
// never sees an override or Auto.
export interface NativeFilesAtOnce {
	sync: number
	transfers: number
}

// The SDK takes the cap as a u32.
const filesAtOnceCapSchema = type.number.divisibleBy(1).atLeast(0).atMost(0xffff_ffff)

const filesAtOnceSchema = pinned<NativeFilesAtOnce>()(type({ sync: filesAtOnceCapSchema, transfers: filesAtOnceCapSchema, "+": "reject" }))

// What both clients run with: their speed and their files-at-once cap, always sent together.
export interface NativeSpeed {
	speed: DesktopSpeed
	filesAtOnce: NativeFilesAtOnce
}

export interface NativeInit {
	t: "init"
	addonPath: string
	// The user's engine directory: baseline.db and cache.db.
	dir: string
	// The vault's session blob; it never travels in the environment or argv.
	session: string
	logLevel: "Info" | "Debug"
	// The remote roots of the pairs main holds back (preparing or in review): paused before any watch starts.
	holdRemotes: string[]
	// filen-mac.node on macOS (it quarantines downloads); null elsewhere and when the build has none.
	macAddonPath: string | null
	// What both clients are built with; later changes come as `speed`.
	speed: DesktopSpeed
	filesAtOnce: NativeFilesAtOnce
	// The user's offline store directory, which main created.
	offlineDir: string
	// The open-copies root: downloadStored writes only into its session directories.
	openCopiesDir: string
}

// The text the host's chat and contact notifications need, in the UI language (main's shell strings).
export interface NativeNotificationLabels {
	undecryptableChat: string
	soloFallback: string
	undecryptableMessage: string
	contactRequestTitle: string
}

// Which notifications the host raises; both off stops its socket listener. Off while the app is locked.
export interface NativeNotificationsConfig {
	chat: boolean
	contact: boolean
	labels: NativeNotificationLabels
}

// What a clicked notification opens: the chat, or the contact requests.
export type NativeNotificationTarget = { kind: "chat"; chat: string } | { kind: "contactRequest"; uuid: string }

export type NativeCall = { [K in NativeOp]: { t: "call"; id: number; op: K; args: NativeOpArgs<K> } }[NativeOp]

// `overview`: the sync runtime; `mounts`: mounts stats at 1 Hz. `reconnectSocket`: the network may be back, so the
// client's socket cuts a reconnect backoff short; no reply. `speed`: the user changed the clients' speed or files at
// once, applied live.
// `network`: whether the device has a network interface, for the SDK's transfers (process-global); no reply.
export type ToNative =
	| NativeInit
	| NativeCall
	| { t: "subscribe"; overview: boolean; mounts: boolean }
	| { t: "reconnectSocket" }
	| { t: "network"; online: boolean }
	| { t: "speed"; speed: DesktopSpeed; filesAtOnce: NativeFilesAtOnce }
	| { t: "notifications"; config: NativeNotificationsConfig }
	| { t: "notificationsStale" }
	| { t: "shutdown" }

const initSchema = pinned<NativeInit>()(
	type({
		t: "'init'",
		addonPath: localPathSchema,
		dir: localPathSchema,
		session: type("string > 0").atMostLength(SESSION_BLOB_MAX_LENGTH),
		logLevel: "'Info' | 'Debug'",
		holdRemotes: sdkUuidSchema.array(),
		macAddonPath: localPathSchema.or("null"),
		speed: speedSchema,
		filesAtOnce: filesAtOnceSchema,
		offlineDir: localPathSchema,
		openCopiesDir: localPathSchema,
		"+": "reject"
	})
)

const labelSchema = type("string").atMostLength(DESKTOP_SHELL_STRING_MAX_LENGTH)

const notificationsConfigSchema = pinned<NativeNotificationsConfig>()(
	type({
		chat: "boolean",
		contact: "boolean",
		labels: {
			undecryptableChat: labelSchema,
			soloFallback: labelSchema,
			undecryptableMessage: labelSchema,
			contactRequestTitle: labelSchema,
			"+": "reject"
		},
		"+": "reject"
	})
)

// A chat or contact request uuid.
const notificationIdSchema = type("0 < string <= 64").narrow(noNul)

const notificationTargetSchema = pinned<NativeNotificationTarget>()(
	type.or(
		{ kind: "'chat'", chat: notificationIdSchema, "+": "reject" },
		{ kind: "'contactRequest'", uuid: notificationIdSchema, "+": "reject" }
	)
)

// Bounds what main hands the OS; the host truncates the message text itself.
export const NOTIFICATION_TEXT_MAX_LENGTH = 4096

const notificationTextSchema = type("string").atMostLength(NOTIFICATION_TEXT_MAX_LENGTH)

// Takes the call alone, as specsFit does.
function validOpArguments(call: { op: NativeOp; args: unknown }): boolean {
	const args: Type<unknown> = NATIVE_OPS[call.op].args

	return args.allows(call.args)
}

const callSchema = type({ t: "'call'", id: callIdSchema, op: opSchema, args: "unknown", "+": "reject" }).narrow(validOpArguments)

export const toNativeSchema = tagged<ToNative>()({
	init: initSchema,
	call: callSchema.as<NativeCall>(),
	subscribe: type({ t: "'subscribe'", overview: "boolean", mounts: "boolean", "+": "reject" }),
	reconnectSocket: type({ t: "'reconnectSocket'", "+": "reject" }),
	network: type({ t: "'network'", online: "boolean", "+": "reject" }),
	speed: type({ t: "'speed'", speed: speedSchema, filesAtOnce: filesAtOnceSchema, "+": "reject" }),
	notifications: type({ t: "'notifications'", config: notificationsConfigSchema, "+": "reject" }),
	notificationsStale: type({ t: "'notificationsStale'", "+": "reject" }),
	shutdown: type({ t: "'shutdown'", "+": "reject" })
})

export type NativeAggregate = "idle" | "syncing" | "offline" | "attention"

// Why the host gave up before it was ready.
export type NativeFatalReason = "addonLoad" | "session" | "baselineInUse" | "open"

// The offline store's uuids, in rounds: a round is one or more messages, the last one `final: true`, and the next
// message starts the next round. Main applies a round only at its final message, with that message's status, so a
// round over OFFLINE_UUIDS_MAX spans messages whichever kind it is. `snapshot: true` on every message of a snapshot round
// (replace everything with the round's `added`; never a `removed`); `snapshot: false` on every message of a delta round.
// A round never spans host processes: main drops a round it holds in part when the host exits or a new one starts, so a
// new host's first message starts a round. A host never changes the flag mid-round; main drops the pending round when
// one does (a snapshot message drops a pending delta, a delta message a pending snapshot). A starting host may post
// before `ready`; main takes those messages like any other. `rows`: the store's rows changed (a uuid added or removed,
// or a row changed in place: a rename, a move, a re-root, an item's state, error or totals), so a page re-reads what it
// shows; false when only the status changed. The same on every message of a round, and true on every message of a
// snapshot round.
export interface NativeOfflineMessage {
	t: "offline"
	snapshot: boolean
	final: boolean
	rows: boolean
	status: DesktopOfflineStatus
	added: DesktopOfflineUuids
	removed: DesktopOfflineUuids
}

// Takes the message alone, as specsFit does.
function offlineMessageFits(message: {
	snapshot: boolean
	rows: boolean
	added: DesktopOfflineUuids
	removed: DesktopOfflineUuids
}): boolean {
	const { added, removed } = message
	const removedCount = removed.files.length + removed.directories.length + removed.roots.length

	if (message.snapshot && (removedCount > 0 || !message.rows)) {
		return false
	}

	return added.files.length + added.directories.length + added.roots.length + removedCount <= OFFLINE_UUIDS_MAX
}

const offlineMessageSchema = pinned<NativeOfflineMessage>()(
	type({
		t: "'offline'",
		snapshot: "boolean",
		final: "boolean",
		rows: "boolean",
		status: offlineStatusSchema,
		added: offlineUuidsSchema,
		removed: offlineUuidsSchema,
		"+": "reject"
	}).narrow(offlineMessageFits)
)

// A reply's `value` is checked against `opResult` of the call it answers.
export type FromNative =
	| { t: "ready"; pairs: NativePair[]; reset: boolean }
	| { t: "reply"; id: number; ok: true; value: unknown }
	| { t: "reply"; id: number; ok: false; error: NativeError | NativeMountsError | DesktopTransferError }
	| { t: "overview"; pairs: NativePairRuntime[] }
	// `syncing`: a pass runs in any pair, or waits to (for the cloud listing, reading the local tree), also while `state`
	// says attention, offline or idle. Quit and restart ask while it is true.
	| { t: "aggregate"; state: NativeAggregate; syncing: boolean }
	| { t: "activity"; entries: NativeActivity[] }
	| { t: "passEnded"; pairId: string }
	| { t: "prepareProgress"; requestId: string; entries: number }
	| { t: "mounts"; status: NativeMountsStatus }
	| { t: "mountsStats"; stats: DesktopMountsStats }
	| { t: "transfers"; events: NativeTransferEvent[] }
	| NativeOfflineMessage
	| { t: "notification"; target: NativeNotificationTarget; title: string; body: string }
	| { t: "authRevoked" }
	| { t: "fatal"; reason: NativeFatalReason }
	| { t: "stopped" }

export const fromNativeSchema = tagged<FromNative>()({
	ready: type({ t: "'ready'", pairs: nativePairSchema.array(), reset: "boolean", "+": "reject" }),
	reply: type.or(
		{ t: "'reply'", id: callIdSchema, ok: "true", value: "unknown", "+": "reject" },
		{
			t: "'reply'",
			id: callIdSchema,
			ok: "false",
			error: type.or(nativeErrorSchema, mountsErrorSchema, transferErrorSchema),
			"+": "reject"
		}
	),
	overview: type({ t: "'overview'", pairs: nativePairRuntimeSchema.array(), "+": "reject" }),
	aggregate: type({ t: "'aggregate'", state: "'idle' | 'syncing' | 'offline' | 'attention'", syncing: "boolean", "+": "reject" }),
	activity: type({ t: "'activity'", entries: nativeActivitySchema.array(), "+": "reject" }),
	passEnded: type({ t: "'passEnded'", pairId: pairIdSchema, "+": "reject" }),
	prepareProgress: type({ t: "'prepareProgress'", requestId: requestIdSchema, entries: countSchema, "+": "reject" }),
	mounts: type({ t: "'mounts'", status: nativeMountsStatusSchema, "+": "reject" }),
	mountsStats: type({ t: "'mountsStats'", stats: mountsStatsSchema, "+": "reject" }),
	transfers: type({ t: "'transfers'", events: transferEventSchema.array().atMostLength(TRANSFER_EVENTS_MAX), "+": "reject" }),
	offline: offlineMessageSchema,
	notification: type({
		t: "'notification'",
		target: notificationTargetSchema,
		title: notificationTextSchema,
		body: notificationTextSchema,
		"+": "reject"
	}),
	authRevoked: type({ t: "'authRevoked'", "+": "reject" }),
	fatal: type({ t: "'fatal'", reason: "'addonLoad' | 'session' | 'baselineInUse' | 'open'", "+": "reject" }),
	stopped: type({ t: "'stopped'", "+": "reject" })
})
