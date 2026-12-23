import { describe, expect, it } from "vitest"
import { type } from "arktype"
import { type DesktopMountsError, type DesktopMountsStats, type DesktopTransferError, type DesktopVfsTuning } from "@filen/shared/desktop"
import { TRANSFER_KBPS_MAX } from "@filen/shared/transferPresets"
import { FILES_AT_ONCE, SPEED } from "./nativeFakes.ts"
import {
	fromNativeSchema,
	isOfflineOp,
	isTransfersOp,
	markItemSchema,
	mountsErrorSchema,
	NATIVE_OPS,
	type NativeMountsDesired,
	type NativeOp,
	opArgs,
	opError,
	opResult,
	SYNC_TRANSFERS_KEPT,
	toNativeSchema,
	transferErrorSchema,
	vfsTuningSchema
} from "../shared/nativeProtocol.ts"

const UUID = "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e9f0a2b"

function accepts(schema: (value: unknown) => unknown, value: unknown): boolean {
	return !(schema(value) instanceof type.errors)
}

const runtime = {
	id: "1",
	localRoot: "/Users/u/Documents",
	remoteRoot: UUID,
	mode: "twoWay",
	paused: false,
	syncing: true,
	progress: { done: 1, total: 4 },
	transfers: [{ relPath: "a.txt", direction: "upload", bytes: 10, total: 20 }],
	lastSyncedAt: null,
	retrying: false,
	retryId: 0,
	retryOutcome: null,
	problemsRevision: null,
	lastError: null,
	issues: { conflicts: 0, heldDeletions: 2, unsyncable: 0, unsyncableUnlisted: 0, skippedSymlinks: 1, failed: 0 },
	degraded: { local: null, remote: null },
	stage: null,
	halted: null,
	refused: null
}

const TUNING: DesktopVfsTuning = { cacheMaxGiB: 32, cacheMinFreeGiB: 16, cacheMaxAgeHours: 720, dirCacheSeconds: 15 }

const BASIC = { kind: "basic", user: "filen-0a1b2c3d", password: "Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0" } as const

const DESIRED: NativeMountsDesired = {
	binary: { path: "/app/rclone/rclone", sha256: "a".repeat(64) },
	stateDir: "/data/mounts/1/state",
	cacheDir: "/data/mounts/1/cache",
	logFile: null,
	tuning: TUNING,
	drive: { mountPoint: "/Users/u/Filen", readOnly: false },
	serves: [
		{ protocol: "webdav", host: "127.0.0.1", port: 1900, auth: BASIC, tls: null, readOnly: false },
		{
			protocol: "s3",
			host: "192.168.1.20",
			port: 1800,
			auth: { kind: "s3", accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: "a".repeat(40) },
			tls: { cert: "/data/mounts/1/tls/s3.crt", key: "/data/mounts/1/tls/s3.key", fingerprint: "AA:BB" },
			readOnly: true
		},
		{ protocol: "sftp", host: "::1", port: 2022, auth: BASIC, tls: null, readOnly: false },
		{ protocol: "nfs", host: "localhost", port: 2049, auth: { kind: "none" }, tls: null, readOnly: false }
	]
}

const STATUS = {
	roles: [
		{ role: "drive", state: "running", error: null },
		{ role: "webdav", state: "error", error: { code: "portInUse" } }
	],
	uploads: { pending: 2, errored: 0 }
}

const STATS: DesktopMountsStats = {
	transfers: [{ name: "Documents/a.pdf", bytes: 10, total: 20, speed: 5 }],
	uploadsInProgress: 1,
	uploadsQueued: 3
}

const MOUNTS_ARGS = {
	mountsApply: { desired: DESIRED },
	mountsStatus: {},
	mountsStats: {},
	driveLetters: {},
	cacheUsage: { dir: "/data/mounts/1/cache" },
	clearCache: { stateDir: "/data/mounts/1/state", dir: "/data/mounts/1/cache" },
	quiesceLegacy: { binDir: "/data/rclone/bin", mountPoints: ["/tmp/filen"] },
	drainCache: { binary: DESIRED.binary, stateDir: "/data/mounts/1/drain", dir: "/data/rclone-cache/webdav", timeoutMs: 1_800_000 }
}

const TRANSFER_ID = "6b1e9d2c-4a3f-4e5b-8c7d-0f1a2b3c4d5e"
const LISTING_ID = "8c2f0e3d-5b4a-4f6c-9d8e-1a2b3c4d5e6f"
const FILE_REF = { variant: "AnyFile.File", value: '{"uuid":"x"}' }
const DIR_REF = { variant: "AnyNormalDir.Dir", value: '{"uuid":"y"}' }

const SPECS = {
	downloadFile: { id: TRANSFER_ID, t: "downloadFile", file: FILE_REF, path: "/Users/u/Downloads/a.txt", conflict: "keepBoth" },
	downloadDirectory: { id: TRANSFER_ID, t: "downloadDirectory", dir: DIR_REF, path: "/Users/u/Downloads/d" },
	downloadOfflineDirectory: {
		id: TRANSFER_ID,
		t: "downloadOfflineDirectory",
		dir: { variant: "AnyDirWithContext.Normal.Dir", value: '{"uuid":"y"}' },
		uuid: LISTING_ID,
		path: "/Users/u/Downloads/d"
	},
	downloadListed: { id: TRANSFER_ID, t: "downloadListed", listingId: LISTING_ID, index: 3, path: "/tmp/drag/a.txt" },
	downloadStored: { id: TRANSFER_ID, t: "downloadStored", uuid: LISTING_ID, path: "/tmp/open/s-abc123/a.txt" },
	uploadFile: { id: TRANSFER_ID, t: "uploadFile", path: "/Users/u/a.txt", parent: DIR_REF }
}

const TRANSFER_ARGS = {
	transfersStart: { specs: Object.values(SPECS) },
	transfersCancel: { ids: [TRANSFER_ID] },
	transfersPause: { ids: [TRANSFER_ID], paused: true },
	transfersListTree: { listingId: LISTING_ID, items: [{ ref: DIR_REF, name: "d" }], maxEntries: 2000 },
	transfersReleaseTree: { listingId: LISTING_ID },
	transfersTakeTurn: { id: TRANSFER_ID, paused: false },
	transfersReleaseTurns: { ids: [TRANSFER_ID] },
	transfersPauseTurn: { id: TRANSFER_ID, paused: true },
	transfersOpenResolve: { stableUuid: LISTING_ID, openedUuid: TRANSFER_ID },
	transfersFreeName: { parent: DIR_REF, name: "a.txt", style: "editedCopy" }
}

const SHARED_DIR_REF = { variant: "AnyDirWithContext.Shared.Dir", value: '{"uuid":"s"}' }
const MARK_ITEM = { kind: "file", ref: FILE_REF, name: "a.txt", size: 10, parent: null }

const OFFLINE_ARGS = {
	offlineMark: { items: [{ ...MARK_ITEM, uuid: TRANSFER_ID, id: TRANSFER_ID }] },
	offlineCancel: { ids: [TRANSFER_ID] },
	offlineUnmark: { uuids: [UUID] },
	offlineItems: {},
	offlineList: { uuid: UUID },
	offlineSearch: { query: "a", limit: 500, within: null },
	offlineSyncNow: {},
	offlineRetry: { uuids: [UUID] },
	offlineRemoveAll: {},
	offlineMissing: { uuid: UUID }
}

// One valid call per op.
const ARGS: { [K in NativeOp]: unknown } = {
	listPairs: {},
	preparePair: { requestId: UUID, localRoot: "/Users/u/Documents", remoteRoot: UUID, mode: "localBackup" },
	cancelPrepare: { requestId: UUID },
	preparationPage: { preparationId: "1", list: "loops", offset: 0, limit: 1000 },
	releasePreparation: { preparationId: "1" },
	confirmPair: { preparationId: "1" },
	addPair: { localRoot: "/Users/u/Documents", remoteRoot: UUID, mode: "localBackup" },
	removePair: { pairId: "1" },
	checkReplacement: { pairId: "1", remoteRoot: UUID },
	pause: { pairId: "1" },
	resume: { pairId: "1" },
	setMode: { pairId: "1", mode: "twoWay", backlog: "adoptDestination" },
	requestPass: { pairId: "1" },
	awaitConverged: { pairId: "1" },
	evaluatePlan: { pairId: "1", check: true },
	planPage: { planId: "p1", list: "held", offset: 0, limit: 1000 },
	releasePlan: { planId: "p1" },
	conflicts: { pairId: "1", offset: 0, limit: 200 },
	resolveConflict: { pairId: "1", relPath: "d/a.txt", resolution: "keepBoth" },
	resolveConflicts: { pairId: "1", resolution: "keepLocal", relPaths: ["a.txt"] },
	heldDeletions: { pairId: "1" },
	approveDeletions: { pairId: "1", passToken: "token" },
	restoreDeletions: { pairId: "1", passToken: "token" },
	retryPath: { pairId: "1", relPath: "d/a.txt" },
	retryAll: { pairId: "1" },
	problems: { pairId: "1", offset: 0, limit: 1 },
	unsyncablePaths: { pairId: "1", offset: 0, limit: 1000 },
	skippedSymlinks: { pairId: "1", offset: 0, limit: 1000 },
	setMigratedGuard: { pairId: "1" },
	ignoredPaths: { pairId: "1", offset: 0, limit: 1 },
	userIgnore: {},
	setUserIgnore: { text: ".*\n!/.filenignore\n" },
	defaultIgnore: {},
	...MOUNTS_ARGS,
	...TRANSFER_ARGS,
	...OFFLINE_ARGS
}

const call = (op: string, args: unknown) => ({ t: "call", id: 7, op, args })

describe("toNativeSchema", () => {
	it("accepts every message kind", () => {
		expect(
			accepts(toNativeSchema, {
				t: "init",
				addonPath: "/app/native/sdk-rs.node",
				dir: "/data/sync-engine/1",
				session: "{}",
				logLevel: "Info",
				holdRemotes: [UUID],
				macAddonPath: "/app/native/filen-mac.node",
				speed: SPEED,
				filesAtOnce: FILES_AT_ONCE,
				offlineDir: "/data/offline/1",
				openCopiesDir: "/data/open-copies"
			})
		).toBe(true)
		expect(
			accepts(toNativeSchema, {
				t: "init",
				addonPath: "/app/native/sdk-rs.node",
				dir: "/data/sync-engine/1",
				session: "{}",
				logLevel: "Info",
				holdRemotes: [],
				macAddonPath: null,
				speed: SPEED,
				filesAtOnce: FILES_AT_ONCE,
				offlineDir: "/data/offline/1",
				openCopiesDir: "/data/open-copies"
			})
		).toBe(true)
		expect(accepts(toNativeSchema, { t: "subscribe", overview: true, mounts: false })).toBe(true)
		expect(accepts(toNativeSchema, { t: "shutdown" })).toBe(true)
		expect(accepts(toNativeSchema, { t: "reconnectSocket" })).toBe(true)
		expect(accepts(toNativeSchema, { t: "reconnectSocket", force: true })).toBe(false)
		expect(accepts(toNativeSchema, { t: "network", online: false })).toBe(true)
		expect(accepts(toNativeSchema, { t: "network", online: true })).toBe(true)
		expect(accepts(toNativeSchema, { t: "network" })).toBe(false)
		expect(accepts(toNativeSchema, { t: "network", online: "false" })).toBe(false)
		expect(accepts(toNativeSchema, { t: "network", online: true, extra: 1 })).toBe(false)
		expect(accepts(toNativeSchema, { t: "speed", speed: SPEED, filesAtOnce: FILES_AT_ONCE })).toBe(true)

		for (const op of Object.keys(NATIVE_OPS) as NativeOp[]) {
			expect(accepts(toNativeSchema, call(op, ARGS[op])), op).toBe(true)
			expect(accepts(opArgs(op), ARGS[op]), op).toBe(true)
		}
	})

	it("rejects unknown op / extra keys / numeric pairId", () => {
		expect(accepts(toNativeSchema, call("deleteEverything", {}))).toBe(false)
		expect(accepts(toNativeSchema, { ...call("pause", { pairId: "1" }), extra: 1 })).toBe(false)
		expect(accepts(toNativeSchema, call("pause", { pairId: "1", extra: 1 }))).toBe(false)
		expect(accepts(toNativeSchema, call("evaluatePlan", { pairId: "1", check: { overwrites: true } }))).toBe(false)
		expect(accepts(toNativeSchema, { t: "shutdown", now: true })).toBe(false)
		expect(accepts(toNativeSchema, call("pause", { pairId: 1 }))).toBe(false)
		expect(accepts(toNativeSchema, call("pause", { pairId: "1n" }))).toBe(false)
		expect(accepts(toNativeSchema, call("pause", { pairId: "-1" }))).toBe(false)
		expect(accepts(toNativeSchema, call("pause", { pairId: "123456789012345678901" }))).toBe(false)
		expect(accepts(toNativeSchema, call("addPair", { localRoot: "/x", remoteRoot: "not-a-uuid", mode: "twoWay" }))).toBe(false)
		// What the SDK accepts as a cloud directory need not be RFC 4122.
		expect(
			accepts(
				toNativeSchema,
				call("addPair", { localRoot: "/x", remoteRoot: "8d3e1a2b-0000-0000-0000-000000000000", mode: "twoWay" })
			)
		).toBe(true)
		expect(accepts(toNativeSchema, call("addPair", { localRoot: "/x", remoteRoot: UUID, mode: "mirror" }))).toBe(false)
		expect(accepts(toNativeSchema, call("planPage", { planId: "p1", list: "held", offset: 0, limit: 1001 }))).toBe(false)
		expect(accepts(toNativeSchema, { ...call("pause", { pairId: "1" }), id: 1.5 })).toBe(false)
		expect(
			accepts(toNativeSchema, {
				t: "init",
				addonPath: "/a",
				dir: "/d",
				session: "",
				logLevel: "Info",
				holdRemotes: [],
				macAddonPath: null,
				speed: SPEED,
				filesAtOnce: FILES_AT_ONCE,
				offlineDir: "/data/offline/1",
				openCopiesDir: "/data/open-copies"
			})
		).toBe(false)
		expect(
			accepts(toNativeSchema, {
				t: "init",
				addonPath: "/a",
				dir: "/d",
				session: "{}",
				logLevel: "Info",
				holdRemotes: ["/x"],
				macAddonPath: null,
				speed: SPEED,
				filesAtOnce: FILES_AT_ONCE,
				offlineDir: "/data/offline/1",
				openCopiesDir: "/data/open-copies"
			})
		).toBe(false)
		expect(accepts(toNativeSchema, { t: "init", addonPath: "/a", dir: "/d", session: "{}", logLevel: "Trace" })).toBe(false)
		expect(accepts(toNativeSchema, { t: "init", addonPath: "/a", dir: "/d", session: "{}", logLevel: "Info", holdRemotes: [] })).toBe(
			false
		)
		expect(
			accepts(toNativeSchema, {
				t: "init",
				addonPath: "/a",
				dir: "/d",
				session: "{}",
				logLevel: "Info",
				holdRemotes: [],
				macAddonPath: "",
				speed: SPEED,
				filesAtOnce: FILES_AT_ONCE,
				offlineDir: "/data/offline/1",
				openCopiesDir: "/data/open-copies"
			})
		).toBe(false)
	})

	it("speed takes an offered preset and whole KB/s from 0 to the maximum, both clients, nothing else", () => {
		const speed = (sync: unknown, transfers: unknown = SPEED.transfers) =>
			accepts(toNativeSchema, { t: "speed", speed: { sync, transfers }, filesAtOnce: FILES_AT_ONCE })
		const client = (overrides: Record<string, unknown>) => ({ ...SPEED.sync, ...overrides })

		expect(speed(client({ preset: "maximum", customConcurrency: 48, uploadKbps: TRANSFER_KBPS_MAX, downloadKbps: 1 }))).toBe(true)
		expect(speed(client({ preset: "turbo" }))).toBe(false)
		expect(speed(client({ preset: "custom", customConcurrency: 1 }))).toBe(true)
		expect(speed(client({ customConcurrency: 0 }))).toBe(false)
		expect(speed(client({ customConcurrency: 161 }))).toBe(false)
		expect(speed(client({ customConcurrency: 2.5 }))).toBe(false)
		expect(speed(client({ uploadKbps: -1 }))).toBe(false)
		expect(speed(client({ uploadKbps: 1.5 }))).toBe(false)
		expect(speed(client({ downloadKbps: TRANSFER_KBPS_MAX + 1 }))).toBe(false)
		expect(speed(client({ downloadKbps: "0" }))).toBe(false)
		expect(speed(client({ extra: 1 }))).toBe(false)
		expect(accepts(toNativeSchema, { t: "speed", speed: { sync: SPEED.sync }, filesAtOnce: FILES_AT_ONCE })).toBe(false)
		expect(accepts(toNativeSchema, { t: "speed", speed: { ...SPEED, mounts: SPEED.sync }, filesAtOnce: FILES_AT_ONCE })).toBe(false)
		expect(accepts(toNativeSchema, { t: "speed", speed: SPEED, filesAtOnce: FILES_AT_ONCE, extra: 1 })).toBe(false)

		const { speed: _omitted, ...withoutSpeed } = {
			t: "init",
			addonPath: "/a",
			dir: "/d",
			session: "{}",
			logLevel: "Info",
			holdRemotes: [],
			macAddonPath: null,
			speed: SPEED,
			filesAtOnce: FILES_AT_ONCE,
			offlineDir: "/data/offline/1",
			openCopiesDir: "/data/open-copies"
		}

		expect(accepts(toNativeSchema, withoutSpeed)).toBe(false)
	})

	it("speed and init carry both clients' resolved files-at-once caps, whole numbers from 0 to 2^32 - 1", () => {
		const speed = (filesAtOnce: unknown) => accepts(toNativeSchema, { t: "speed", speed: SPEED, filesAtOnce })
		const init = {
			t: "init",
			addonPath: "/a",
			dir: "/d",
			session: "{}",
			logLevel: "Info",
			holdRemotes: [],
			macAddonPath: null,
			speed: SPEED,
			filesAtOnce: FILES_AT_ONCE,
			offlineDir: "/data/offline/1",
			openCopiesDir: "/data/open-copies"
		}
		const { filesAtOnce: _omitted, ...withoutFilesAtOnce } = init

		expect(speed({ sync: 0, transfers: 10 })).toBe(true)
		expect(speed({ sync: 0xffff_ffff, transfers: 1 })).toBe(true)
		expect(speed({ sync: 2 ** 32, transfers: 1 })).toBe(false)
		expect(speed({ sync: -1, transfers: 1 })).toBe(false)
		expect(speed({ sync: 1.5, transfers: 1 })).toBe(false)
		expect(speed({ sync: 3 })).toBe(false)
		expect(speed({ ...FILES_AT_ONCE, mounts: 3 })).toBe(false)
		expect(accepts(toNativeSchema, { t: "speed", speed: SPEED })).toBe(false)
		expect(accepts(toNativeSchema, init)).toBe(true)
		expect(accepts(toNativeSchema, withoutFilesAtOnce)).toBe(false)
		expect(accepts(toNativeSchema, { ...init, filesAtOnce: { sync: "3", transfers: 3 } })).toBe(false)
	})

	it("init requires the offline and open-copies directories", () => {
		const init = {
			t: "init",
			addonPath: "/app/native/sdk-rs.node",
			dir: "/data/sync-engine/1",
			session: "{}",
			logLevel: "Info",
			holdRemotes: [],
			macAddonPath: null,
			speed: SPEED,
			filesAtOnce: FILES_AT_ONCE,
			offlineDir: "/data/offline/1",
			openCopiesDir: "/data/open-copies"
		}
		const { offlineDir: _omitted, ...withoutOfflineDir } = init

		expect(accepts(toNativeSchema, init)).toBe(true)
		expect(toNativeSchema(withoutOfflineDir)).toBeInstanceOf(type.errors)
		expect(accepts(toNativeSchema, { ...init, offlineDir: "" })).toBe(false)
		expect(accepts(toNativeSchema, { ...init, offlineDir: "/data/off\0line" })).toBe(false)
		expect(accepts(toNativeSchema, { ...init, offlineDir: null })).toBe(false)

		const { openCopiesDir: _dropped, ...withoutOpenCopies } = init

		expect(toNativeSchema(withoutOpenCopies)).toBeInstanceOf(type.errors)
		expect(accepts(toNativeSchema, { ...init, openCopiesDir: "" })).toBe(false)
	})

	it("relPath rejects NUL and > 4096", () => {
		const retry = (relPath: string) => accepts(toNativeSchema, call("retryPath", { pairId: "1", relPath }))

		expect(retry("d/a.txt")).toBe(true)
		expect(retry("a".repeat(4096))).toBe(true)
		expect(retry("a".repeat(4097))).toBe(false)
		expect(retry("d/a\0.txt")).toBe(false)
		expect(retry("")).toBe(false)
		expect(accepts(toNativeSchema, call("resolveConflict", { pairId: "1", relPath: "a\0", resolution: "keepLocal" }))).toBe(false)
	})
})

describe("fromNativeSchema", () => {
	it("accepts every message kind", () => {
		const messages = [
			{
				t: "ready",
				pairs: [
					{ id: "1", localRoot: "/Users/u/Documents", remoteRoot: UUID, mode: "twoWay", paused: true, firstPassCompleted: false }
				],
				reset: false
			},
			{ t: "reply", id: 1, ok: true, value: null },
			{ t: "reply", id: 1, ok: false, error: { code: "invalidIgnore", line: 3 } },
			{ t: "reply", id: 1, ok: false, error: { code: "localRootNested", pairId: "2", message: "nested" } },
			{ t: "reply", id: 1, ok: false, error: { code: "resolutionRefused" } },
			{ t: "overview", pairs: [runtime] },
			{ t: "overview", pairs: [{ ...runtime, stage: { kind: "waitingForCloud" }, halted: "offline", refused: "localCollision" }] },
			{
				t: "overview",
				pairs: [
					{
						...runtime,
						stage: { kind: "indexing", entries: 9, filesToHash: 3, bytesToHash: 30, filesHashed: 1, bytesHashed: 10 }
					}
				]
			},
			{ t: "overview", pairs: [{ ...runtime, halted: "remoteRootDeleted" }] },
			...["approvalRefused", "approvalPartial", "restoreRefused"].map(deletionDecision => ({
				t: "overview",
				pairs: [{ ...runtime, deletionDecision }]
			})),
			{ t: "aggregate", state: "attention", syncing: false },
			{ t: "aggregate", state: "offline", syncing: false },
			{ t: "passEnded", pairId: "1" },
			{
				t: "activity",
				entries: [
					{ pairId: "1", at: 1, kind: "movedLocal", relPath: "a", to: "b" },
					{ pairId: "1", at: 2, kind: "passCompleted" }
				]
			},
			{ t: "authRevoked" },
			{ t: "fatal", reason: "baselineInUse" },
			{ t: "stopped" }
		]

		for (const message of messages) {
			expect(accepts(fromNativeSchema, message), message.t).toBe(true)
		}
	})

	it("rejects unknown kinds, codes and extra keys", () => {
		expect(accepts(fromNativeSchema, { t: "progress" })).toBe(false)
		expect(accepts(fromNativeSchema, { t: "stopped", code: 0 })).toBe(false)
		expect(accepts(fromNativeSchema, { t: "reply", id: 1, ok: false, error: { code: "boom" } })).toBe(false)
		expect(accepts(fromNativeSchema, { t: "reply", id: 1, ok: true, value: null, error: { code: "unknown" } })).toBe(false)
		expect(accepts(fromNativeSchema, { t: "overview", pairs: [{ ...runtime, id: 1 }] })).toBe(false)
		expect(accepts(fromNativeSchema, { t: "overview", pairs: [{ ...runtime, secret: "x" }] })).toBe(false)
		expect(accepts(fromNativeSchema, { t: "overview", pairs: [{ ...runtime, deletionDecision: "approved" }] })).toBe(false)
		expect(accepts(fromNativeSchema, { t: "activity", entries: [{ pairId: "1", at: 1, kind: "passCompleted", relPath: "a\0" }] })).toBe(
			false
		)
	})
})

describe("overview transfers", () => {
	it("carries at most the transfers a pass can run at once", () => {
		const transfers = (count: number) =>
			Array.from({ length: count }, (_, index) => ({ relPath: `f${String(index)}`, direction: "download", bytes: 0, total: 1 }))

		expect(accepts(fromNativeSchema, { t: "overview", pairs: [{ ...runtime, transfers: transfers(SYNC_TRANSFERS_KEPT) }] })).toBe(true)
		expect(accepts(fromNativeSchema, { t: "overview", pairs: [{ ...runtime, transfers: transfers(SYNC_TRANSFERS_KEPT + 1) }] })).toBe(
			false
		)
	})
	it("carries a transfer's retry state, and only a known one", () => {
		const withRetry = (retry: unknown) =>
			accepts(fromNativeSchema, {
				t: "overview",
				pairs: [{ ...runtime, transfers: [{ relPath: "a.txt", direction: "upload", bytes: 0, total: 1, retry }] }]
			})

		expect(withRetry("retrying")).toBe(true)
		expect(withRetry("waitingForNetwork")).toBe(true)
		expect(withRetry("resumed")).toBe(false)
		expect(withRetry(null)).toBe(false)
	})
})

describe("transfer progress events", () => {
	const progress = (patch: Record<string, unknown>) =>
		accepts(fromNativeSchema, { t: "transfers", events: [{ k: "progress", id: TRANSFER_ID, size: 10, bytes: 1, ...patch }] })

	it("carries an optional, known retry state", () => {
		expect(progress({})).toBe(true)
		expect(progress({ retry: "retrying" })).toBe(true)
		expect(progress({ retry: "waitingForNetwork" })).toBe(true)
		expect(progress({ retry: "ended" })).toBe(false)
		expect(progress({ retry: null })).toBe(false)
	})
})

describe("opResult", () => {
	it("checks a reply's value against the op it answers", () => {
		expect(accepts(opResult("addPair"), { pairId: "5" })).toBe(true)
		expect(accepts(opResult("addPair"), { pairId: 5 })).toBe(false)
		expect(accepts(opResult("pause"), null)).toBe(true)
		expect(accepts(opResult("awaitConverged"), false)).toBe(true)
		expect(accepts(opResult("awaitConverged"), null)).toBe(false)
		expect(accepts(opResult("evaluatePlan"), { status: "unconverged" })).toBe(true)
		expect(
			accepts(opResult("evaluatePlan"), {
				status: "ok",
				planId: "p1",
				summary: {
					actions: 3,
					uploadBytes: 10,
					downloadBytes: 0,
					heldDeletions: 1,
					heldReason: "firstSyncWithDeletions",
					conflicts: 0,
					unsyncable: 0,
					skippedSymlinks: 1,
					ignored: 2,
					refused: null,
					passToken: "token"
				},
				check: { uploads: 1, downloads: 0, overwrites: { files: 1, bytes: 10 } }
			})
		).toBe(true)
		expect(
			accepts(opResult("planPage"), { list: "conflicts", total: 1, entries: [{ relPath: "a", local: "file", remote: null }] })
		).toBe(true)
		expect(accepts(opResult("planPage"), { list: "skippedSymlinks", total: 1, entries: [{ relPath: "link", target: "real" }] })).toBe(
			true
		)
		expect(accepts(opResult("skippedSymlinks"), { total: 1, entries: [{ relPath: "link", target: "real" }] })).toBe(true)
		expect(accepts(opResult("skippedSymlinks"), null)).toBe(true)
		// A symlink is listed apart, never as an unsyncable path.
		expect(
			accepts(opResult("unsyncablePaths"), { total: 1, entries: [{ relPath: "link", reason: "localAlias", detail: "real" }] })
		).toBe(false)
		expect(
			accepts(opResult("conflicts"), {
				total: 1,
				entries: [{ relPath: "a", local: "file", remote: "directory", resolutions: ["keepRemote", "keepBoth"] }]
			})
		).toBe(true)
		expect(accepts(opResult("conflicts"), { total: 1, entries: [{ relPath: "a", local: "file", remote: null }] })).toBe(false)
		expect(
			accepts(opResult("conflicts"), {
				total: 1,
				entries: [{ relPath: "a", local: "file", remote: null, resolutions: ["keepEither"] }]
			})
		).toBe(false)
		expect(
			accepts(opResult("planPage"), {
				list: "held",
				total: 1,
				entries: [{ relPath: "a", local: "file", remote: null }]
			})
		).toBe(false)

		const problem = { key: "k", relPath: "", cause: "serverUnreachable", detail: "timed out", retryPending: false }
		const problems = (entry: Record<string, unknown>, page: Record<string, unknown> = {}) =>
			accepts(opResult("problems"), { total: 1, more: false, revision: "3", entries: [entry], ...page })

		expect(problems(problem)).toBe(true)
		expect(problems({ ...problem, cause: "somethingNew" })).toBe(false)
		expect(problems({ ...problem, message: "x" })).toBe(false)
		expect(problems(problem, { revision: 3 })).toBe(false)
		expect(problems(problem, { more: undefined })).toBe(false)
	})
})

describe("mounts", () => {
	const apply = (desired: unknown) => accepts(toNativeSchema, call("mountsApply", { desired }))
	const withServe = (patch: Record<string, unknown>, index = 0) =>
		apply({ ...DESIRED, serves: DESIRED.serves.map((serve, at) => (at === index ? { ...serve, ...patch } : serve)) })

	it("accepts every mounts message", () => {
		expect(apply({ ...DESIRED, drive: null, serves: [] })).toBe(true)
		expect(withServe({ host: "0.0.0.0" })).toBe(true)
		expect(withServe({ host: "fd00::5" })).toBe(true)

		for (const message of [
			{ t: "mounts", status: STATUS },
			{ t: "mounts", status: { roles: [], uploads: null } },
			{ t: "mountsStats", stats: STATS },
			{ t: "reply", id: 1, ok: false, error: { code: "fuseMissing" } },
			{ t: "reply", id: 1, ok: false, error: { code: "unknown", message: "rclone exited" } }
		]) {
			expect(accepts(fromNativeSchema, message), message.t).toBe(true)
		}

		expect(accepts(opResult("mountsApply"), STATUS)).toBe(true)
		expect(accepts(opResult("driveLetters"), ["D", "X", "Z"])).toBe(true)
		expect(accepts(opResult("quiesceLegacy"), { stopped: 1, unmounted: ["/tmp/filen"] })).toBe(true)
		expect(accepts(opResult("drainCache"), { pending: 0, errored: 0 })).toBe(true)
	})

	it("rejects an implicit address / port 0 / credentials with ':'", () => {
		expect(withServe({ host: "" })).toBe(false)
		expect(withServe({ host: ":1900" })).toBe(false)
		expect(withServe({ host: "my-mac.local" })).toBe(false)
		expect(withServe({ port: 0 })).toBe(false)
		expect(withServe({ port: 65536 })).toBe(false)
		expect(withServe({ auth: { ...BASIC, user: "a:b" } })).toBe(false)
		expect(withServe({ auth: { ...BASIC, password: "pa:ss" } })).toBe(false)
		expect(withServe({ auth: { ...BASIC, password: "pass\nword" } })).toBe(false)
		expect(withServe({ auth: { ...BASIC, password: "" } })).toBe(false)
		// Every protocol but nfs needs its own kind of credentials.
		expect(withServe({ auth: { kind: "none" } })).toBe(false)
		expect(withServe({ auth: BASIC }, 1)).toBe(false)
		expect(withServe({ auth: { kind: "s3", accessKeyId: "short", secretAccessKey: "a".repeat(40) } }, 1)).toBe(false)
		expect(withServe({ auth: { kind: "s3", accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: "a,b".repeat(8) } }, 1)).toBe(false)
		// nfs has no authentication, so it listens on loopback only.
		expect(withServe({ host: "192.168.1.20" }, 3)).toBe(false)
		expect(withServe({ auth: BASIC }, 3)).toBe(false)
		// TLS only where the protocol is HTTP.
		expect(withServe({ tls: { cert: "/c", key: "/k", fingerprint: "AA:BB" } })).toBe(true)
		expect(withServe({ tls: { cert: "/c", key: "/k", fingerprint: "AA:BB" } }, 2)).toBe(false)
		expect(apply({ ...DESIRED, serves: [DESIRED.serves[0], DESIRED.serves[0]] })).toBe(false)
		expect(apply({ ...DESIRED, binary: { path: "/r", sha256: "XYZ" } })).toBe(false)
		expect(apply({ ...DESIRED, tuning: { ...TUNING, cacheMaxGiB: 0 } })).toBe(false)
		expect(apply({ ...DESIRED, extra: true })).toBe(false)
		expect(accepts(toNativeSchema, call("quiesceLegacy", { binDir: "", mountPoints: [] }))).toBe(false)
		expect(
			accepts(fromNativeSchema, { t: "mounts", status: { ...STATUS, roles: [{ role: "dlna", state: "off", error: null }] } })
		).toBe(false)
		expect(accepts(opResult("driveLetters"), ["C"])).toBe(false)
		expect(accepts(toNativeSchema, { t: "subscribe", overview: true })).toBe(false)
	})

	it("an op's errors are its family's", () => {
		expect(accepts(opError("mountsApply"), { code: "portInUse" })).toBe(true)
		expect(accepts(opError("mountsApply"), { code: "pairNotFound" })).toBe(false)
		expect(accepts(opError("pause"), { code: "portInUse" })).toBe(false)
		expect(accepts(opError("pause"), { code: "hostUnavailable" })).toBe(true)
	})

	it("pinned types match the bridge", () => {
		const error: DesktopMountsError = { code: "driveLetterInUse", message: "X:" }

		expect(accepts(mountsErrorSchema, error)).toBe(true)
		expect(accepts(vfsTuningSchema, TUNING)).toBe(true)
		expect(accepts(opResult("mountsStats"), STATS)).toBe(true)
	})
})

describe("transfers", () => {
	const start = (specs: unknown[]) => accepts(toNativeSchema, call("transfersStart", { specs }))
	const spec = (kind: keyof typeof SPECS, patch: Record<string, unknown>) => start([{ ...SPECS[kind], ...patch }])
	const TREE_ENTRY = { segments: ["d", "a.txt"], directory: false, size: 10, mtimeMs: 1762819200000, listIndex: 0, source: 0 }

	it("accepts each transfer spec kind", () => {
		for (const value of Object.values(SPECS)) {
			expect(start([value]), value.t).toBe(true)
		}

		for (const op of Object.keys(TRANSFER_ARGS) as (keyof typeof TRANSFER_ARGS)[]) {
			expect(isTransfersOp(op), op).toBe(true)
		}

		expect(isTransfersOp("pause")).toBe(false)
		expect(isTransfersOp("mountsApply")).toBe(false)
	})

	it("refuses an uploadDirectory spec", () => {
		expect(start([{ id: TRANSFER_ID, t: "uploadDirectory", path: "/Users/u/d", parent: DIR_REF, name: "d" }])).toBe(false)
	})

	it("downloadOfflineDirectory takes a directory ref and refuses a file ref", () => {
		for (const variant of ["AnyDirWithContext.Normal.Dir", "AnyDirWithContext.Shared.Dir", "AnyDirWithContext.Shared.Root"]) {
			expect(spec("downloadOfflineDirectory", { dir: { variant, value: '{"uuid":"y"}' } }), variant).toBe(true)
		}

		for (const variant of [
			"AnyFile.File",
			"AnyFile.Shared",
			"AnyNormalDir.Dir",
			"AnyDirWithContext.Normal.Root",
			"AnyDirWithContext.Linked.Dir"
		]) {
			expect(spec("downloadOfflineDirectory", { dir: { variant, value: '{"uuid":"y"}' } }), variant).toBe(false)
		}

		expect(spec("downloadOfflineDirectory", { uuid: "y" })).toBe(false)
		expect(spec("downloadOfflineDirectory", { path: "Downloads/d" })).toBe(false)
		expect(spec("downloadOfflineDirectory", { conflict: "keepBoth" })).toBe(false)
	})

	it("downloadFile accepts offline: true and nothing else there", () => {
		expect(spec("downloadFile", { offline: true })).toBe(true)

		for (const offline of [false, "true", 1, null]) {
			expect(spec("downloadFile", { offline }), String(offline)).toBe(false)
		}

		expect(spec("downloadDirectory", { offline: true })).toBe(false)
		expect(spec("downloadListed", { offline: true })).toBe(false)
	})

	it("only downloadFile takes interactive: true, and nothing else there", () => {
		expect(spec("downloadFile", { interactive: true })).toBe(true)
		expect(spec("downloadFile", { interactive: true, offline: true })).toBe(true)

		for (const interactive of [false, "true", 1, null]) {
			expect(spec("downloadFile", { interactive }), String(interactive)).toBe(false)
		}

		for (const t of ["downloadDirectory", "downloadListed", "downloadStored", "uploadFile"] as const) {
			expect(spec(t, { interactive: true }), t).toBe(false)
		}
	})

	it("rejects a relative path, a NUL in a path, an unknown key, a non-uuid id", () => {
		expect(spec("downloadFile", { path: "Downloads/a.txt" })).toBe(false)
		expect(spec("uploadFile", { path: "./a.txt" })).toBe(false)
		expect(spec("downloadFile", { path: "/Users/u/a\0.txt" })).toBe(false)
		expect(spec("uploadFile", { extra: true })).toBe(false)
		expect(spec("downloadFile", { id: "1" })).toBe(false)
		expect(spec("downloadListed", { listingId: "l1" })).toBe(false)
		expect(spec("downloadFile", { conflict: "skip" })).toBe(false)
		expect(spec("uploadFile", { name: "" })).toBe(false)
		expect(start([])).toBe(false)
		expect(accepts(toNativeSchema, call("transfersCancel", { ids: [] }))).toBe(false)
		expect(accepts(toNativeSchema, call("transfersCancel", { ids: ["x"] }))).toBe(false)
		expect(accepts(toNativeSchema, call("transfersPause", { ids: [TRANSFER_ID] }))).toBe(false)
	})

	it("uploadFile accepts a name and refuses an empty one; downloadStored takes a uuid and a path only", () => {
		expect(spec("uploadFile", { name: "a (edited copy).txt" })).toBe(true)
		expect(spec("uploadFile", { name: "x".repeat(1024) })).toBe(true)
		expect(spec("uploadFile", { name: "" })).toBe(false)
		expect(spec("uploadFile", { name: "x".repeat(1025) })).toBe(false)
		expect(spec("downloadStored", { uuid: "y" })).toBe(false)
		expect(spec("downloadStored", { path: "open/a.txt" })).toBe(false)
		expect(spec("downloadStored", { conflict: "replace" })).toBe(false)
		expect(spec("downloadStored", { file: FILE_REF })).toBe(false)
		expect(spec("downloadStored", { offline: true })).toBe(false)
	})

	it("a settled event carries the uploaded file's uuid and stable uuid", () => {
		const settled = (extra: Record<string, unknown>) => ({
			t: "transfers",
			events: [{ k: "settled", id: TRANSFER_ID, outcome: "done", ...extra }]
		})

		expect(accepts(fromNativeSchema, settled({ uploadedUuid: LISTING_ID, uploadedStableUuid: "stable-1" }))).toBe(true)
		expect(accepts(fromNativeSchema, settled({ uploadedUuid: "x" }))).toBe(false)
		expect(accepts(fromNativeSchema, settled({ uploadedStableUuid: "" }))).toBe(false)
	})

	it("rejects more than 10000 specs", () => {
		const specs = Array.from({ length: 10_000 }, () => SPECS.downloadListed)

		expect(start(specs)).toBe(true)
		expect(start([...specs, SPECS.downloadListed])).toBe(false)
	})

	it("rejects an SDK value over 8 KiB", () => {
		expect(spec("downloadFile", { file: { ...FILE_REF, value: "x".repeat(8192) } })).toBe(true)
		expect(spec("downloadFile", { file: { ...FILE_REF, value: "x".repeat(8193) } })).toBe(false)
		expect(spec("downloadFile", { file: { ...FILE_REF, value: "" } })).toBe(false)
	})

	it("rejects specs whose SDK values sum past 16 MiB", () => {
		const big = { ...SPECS.downloadFile, file: { ...FILE_REF, value: "x".repeat(8192) } }
		const fits = Array.from({ length: 2048 }, () => big)

		expect(start(fits)).toBe(true)
		expect(start([...fits, SPECS.uploadFile])).toBe(false)
	})

	it("rejects listing items whose SDK values sum past 16 MiB", () => {
		const item = { ref: { ...DIR_REF, value: "x".repeat(8192) }, name: "d" }
		const list = (items: unknown[]) => accepts(toNativeSchema, call("transfersListTree", { ...TRANSFER_ARGS.transfersListTree, items }))
		const fits = Array.from({ length: 2048 }, () => item)

		expect(list(fits)).toBe(true)
		expect(list([...fits, { ...item, ref: DIR_REF }])).toBe(false)
	})

	it("rejects an unknown SDK variant", () => {
		expect(spec("downloadFile", { file: { ...FILE_REF, variant: "AnyFile.Folder" } })).toBe(false)
		expect(spec("uploadFile", { parent: { ...DIR_REF, extra: 1 } })).toBe(false)
	})

	it("opError routes transfer ops to the transfer error schema", () => {
		expect(accepts(opError("transfersStart"), { code: "localFull", kind: "Io", message: "disk full" })).toBe(true)
		expect(accepts(opError("transfersStart"), { code: "pairNotFound" })).toBe(false)
		expect(accepts(opError("transfersStart"), { code: "unknown", kind: "x".repeat(65) })).toBe(false)
		expect(accepts(opError("pause"), { code: "localFull" })).toBe(false)
		expect(accepts(opError("mountsApply"), { code: "storageFull" })).toBe(false)
	})

	it("a transfers reply error parses with the transfer error schema", () => {
		const error: DesktopTransferError = { code: "storageFull", kind: "StorageFull" }

		expect(accepts(transferErrorSchema, error)).toBe(true)
		expect(accepts(fromNativeSchema, { t: "reply", id: 1, ok: false, error })).toBe(true)
		expect(accepts(fromNativeSchema, { t: "reply", id: 1, ok: false, error: { code: "interrupted" } })).toBe(true)
	})

	it("fromNativeSchema accepts a transfers batch with a progress and a settled event", () => {
		expect(
			accepts(fromNativeSchema, {
				t: "transfers",
				events: [
					{ k: "progress", id: TRANSFER_ID, size: 20, bytes: 10 },
					{ k: "settled", id: TRANSFER_ID, outcome: "done", savedPath: "/Users/u/Downloads/a (1).txt" },
					{ k: "settled", id: TRANSFER_ID, outcome: "done", uploaded: '{"uuid":"x"}' },
					{ k: "settled", id: TRANSFER_ID, outcome: "error", error: { code: "localDenied" } }
				]
			})
		).toBe(true)
		expect(accepts(fromNativeSchema, { t: "transfers", events: [] })).toBe(true)
		expect(
			accepts(fromNativeSchema, {
				t: "transfers",
				events: [{ k: "progress", id: TRANSFER_ID, size: 20, bytes: 10, files: { done: 1, failed: 0 } }]
			})
		).toBe(false)
		expect(
			accepts(fromNativeSchema, { t: "transfers", events: [{ k: "settled", id: TRANSFER_ID, outcome: "done", savedPath: "a.txt" }] })
		).toBe(false)
	})

	it('rejects outcome "paused"', () => {
		expect(accepts(fromNativeSchema, { t: "transfers", events: [{ k: "settled", id: TRANSFER_ID, outcome: "paused" }] })).toBe(false)
	})

	it("rejects an uploaded value over 8 KiB", () => {
		const settled = (uploaded: string) => ({ t: "transfers", events: [{ k: "settled", id: TRANSFER_ID, outcome: "done", uploaded }] })

		expect(accepts(fromNativeSchema, settled("x".repeat(8192)))).toBe(true)
		expect(accepts(fromNativeSchema, settled("x".repeat(8193)))).toBe(false)
	})

	it("transfersListTree accepts entries or tooMany and rejects both", () => {
		const result = opResult("transfersListTree")

		expect(
			accepts(result, { entries: [TREE_ENTRY, { ...TREE_ENTRY, segments: ["d"], directory: true, mtimeMs: null, listIndex: null }] })
		).toBe(true)
		expect(accepts(result, { tooMany: 12_000 })).toBe(true)
		expect(accepts(result, { entries: [], tooMany: 1 })).toBe(false)
		expect(accepts(result, { entries: [{ ...TREE_ENTRY, segments: [] }] })).toBe(false)
		expect(accepts(toNativeSchema, call("transfersListTree", { ...TRANSFER_ARGS.transfersListTree, maxEntries: 10_001 }))).toBe(false)
		expect(accepts(toNativeSchema, call("transfersListTree", { ...TRANSFER_ARGS.transfersListTree, items: [] }))).toBe(false)
	})

	it("transfersOpenResolve takes a lineage and answers a located head or a gone verdict", () => {
		const resolve = (args: Record<string, unknown>) =>
			accepts(toNativeSchema, call("transfersOpenResolve", { ...TRANSFER_ARGS.transfersOpenResolve, ...args }))
		const result = opResult("transfersOpenResolve")
		const located = {
			verdict: "same",
			uuid: TRANSFER_ID,
			name: "a.txt",
			size: 3,
			modified: 4,
			parent: { uuid: LISTING_ID, ref: DIR_REF }
		}

		expect(resolve({})).toBe(true)
		expect(resolve({ openedUuid: "x" })).toBe(false)
		expect(resolve({ stableUuid: "" })).toBe(false)
		expect(resolve({ extra: 1 })).toBe(false)
		expect(accepts(result, located)).toBe(true)
		expect(accepts(result, { ...located, verdict: "newer" })).toBe(true)
		expect(accepts(result, { ...located, parent: { uuid: LISTING_ID, ref: { ...DIR_REF, variant: "AnyNormalDir.Root" } } })).toBe(true)
		expect(accepts(result, { ...located, parent: { uuid: LISTING_ID, ref: FILE_REF } })).toBe(false)
		expect(accepts(result, { ...located, name: "" })).toBe(false)
		expect(accepts(result, { ...located, size: -1 })).toBe(false)
		expect(accepts(result, { ...located, modified: undefined })).toBe(false)
		// A file older than 1970.
		expect(accepts(result, { ...located, modified: -86_400_000 })).toBe(true)
		expect(accepts(result, { ...located, modified: -(2 ** 53) })).toBe(false)
		expect(accepts(result, { verdict: "fileGone" })).toBe(true)
		expect(accepts(result, { verdict: "parentGone" })).toBe(true)
		expect(accepts(result, { verdict: "fileGone", uuid: TRANSFER_ID })).toBe(false)
		expect(accepts(result, { verdict: "offline" })).toBe(false)
	})

	it("transfersFreeName takes an upload parent and a style", () => {
		const free = (args: Record<string, unknown>) =>
			accepts(toNativeSchema, call("transfersFreeName", { ...TRANSFER_ARGS.transfersFreeName, ...args }))

		expect(free({})).toBe(true)
		expect(free({ style: "keepBoth" })).toBe(true)
		expect(free({ parent: { ...DIR_REF, variant: "AnyNormalDir.Root" } })).toBe(true)
		expect(free({ parent: { ...DIR_REF, variant: "AnyDirWithContext.Normal.Dir" } })).toBe(false)
		expect(free({ style: "replace" })).toBe(false)
		expect(free({ name: "" })).toBe(false)
		expect(accepts(opResult("transfersFreeName"), { name: "a (edited copy).txt" })).toBe(true)
		expect(accepts(opResult("transfersFreeName"), { name: "" })).toBe(false)
	})

	it("a tree entry needs listIndex", () => {
		const { listIndex: _listIndex, ...entry } = TREE_ENTRY

		expect(accepts(opResult("transfersListTree"), { entries: [entry] })).toBe(false)
	})
})

describe("offline", () => {
	const mark = (items: Record<string, unknown>[]) =>
		accepts(toNativeSchema, call("offlineMark", { items: items.map(item => ({ id: TRANSFER_ID, uuid: TRANSFER_ID, ...item })) }))
	const UUIDS = { files: [], directories: [], roots: [] }
	const STATUS = { items: 1, errors: 0, totalBytes: 10, syncing: false }
	const offline = (added: unknown, removed: unknown = UUIDS) => ({
		t: "offline",
		snapshot: true,
		final: true,
		rows: true,
		status: STATUS,
		added,
		removed
	})

	it("accepts one call per offline op", () => {
		for (const [op, args] of Object.entries(OFFLINE_ARGS)) {
			expect(accepts(toNativeSchema, call(op, args)), op).toBe(true)
		}
	})

	it("offlineMark takes own files, own directories and shared items", () => {
		expect(mark([MARK_ITEM])).toBe(true)
		expect(mark([{ ...MARK_ITEM, kind: "directory", ref: { ...DIR_REF, variant: "AnyDirWithContext.Normal.Dir" } }])).toBe(true)
		expect(mark([{ ...MARK_ITEM, kind: "directory", ref: SHARED_DIR_REF }])).toBe(true)
		expect(mark([{ ...MARK_ITEM, kind: "directory", ref: { ...SHARED_DIR_REF, variant: "AnyDirWithContext.Shared.Root" } }])).toBe(true)
		expect(mark([{ ...MARK_ITEM, ref: { ...FILE_REF, variant: "AnyFile.Shared" }, parent: SHARED_DIR_REF }])).toBe(true)
		expect(
			mark([
				{
					...MARK_ITEM,
					ref: { ...FILE_REF, variant: "AnyFile.Shared" },
					parent: { ...SHARED_DIR_REF, variant: "AnyDirWithContext.Shared.Root" }
				}
			])
		).toBe(true)
		expect(mark([{ ...MARK_ITEM, ref: { ...FILE_REF, variant: "AnyFile.Shared" } }])).toBe(true)
	})

	it("offlineMark takes a file inside a shared-with-me directory", () => {
		expect(mark([{ ...MARK_ITEM, parent: SHARED_DIR_REF }])).toBe(true)
	})

	it("offlineMark refuses the drive root, linked items and a non-shared parent", () => {
		expect(mark([{ ...MARK_ITEM, kind: "directory", ref: { ...DIR_REF, variant: "AnyDirWithContext.Normal.Root" } }])).toBe(false)
		expect(mark([{ ...MARK_ITEM, kind: "directory", ref: { ...DIR_REF, variant: "AnyNormalDir.Root" } }])).toBe(false)
		expect(mark([{ ...MARK_ITEM, kind: "directory", ref: DIR_REF }])).toBe(false)
		expect(mark([{ ...MARK_ITEM, kind: "directory", ref: { ...DIR_REF, variant: "AnyDirWithContext.Linked.Dir" } }])).toBe(false)
		expect(mark([{ ...MARK_ITEM, ref: { ...FILE_REF, variant: "AnyFile.Linked" } }])).toBe(false)
		expect(mark([{ ...MARK_ITEM, parent: { ...DIR_REF, variant: "AnyDirWithContext.Normal.Dir" } }])).toBe(false)
		expect(mark([{ ...MARK_ITEM, kind: "directory", ref: SHARED_DIR_REF, parent: SHARED_DIR_REF }])).toBe(false)
		expect(mark([{ ...MARK_ITEM, kind: "directory" }])).toBe(false)
		expect(mark([{ ...MARK_ITEM, ref: SHARED_DIR_REF }])).toBe(false)
		expect(mark([{ ...MARK_ITEM, name: "" }])).toBe(false)
		expect(mark([{ ...MARK_ITEM, extra: 1 }])).toBe(false)
		expect(mark([{ ...MARK_ITEM, id: "1" }])).toBe(false)
		// Main passes the page's uuid on for the host to check against the ref.
		expect(mark([{ ...MARK_ITEM, uuid: "1" }])).toBe(false)
		expect(accepts(toNativeSchema, call("offlineMark", { items: [{ ...MARK_ITEM, id: TRANSFER_ID }] }))).toBe(false)
		expect(accepts(toNativeSchema, call("offlineMark", { items: [] }))).toBe(false)
	})

	it("offlineMark refuses SDK values past 16 MiB, refs and parents together", () => {
		const big = { variant: "AnyFile.File", value: "x".repeat(8192) }
		const fits = Array.from({ length: 1024 }, () => ({
			...MARK_ITEM,
			ref: big,
			parent: { ...SHARED_DIR_REF, value: "x".repeat(8192) }
		}))

		expect(mark(fits)).toBe(true)
		expect(mark([...fits, MARK_ITEM])).toBe(false)
	})

	it("markItemSchema checks one bridge item, with its uuid and without a row id", () => {
		const item = { ...MARK_ITEM, uuid: UUID }

		expect(accepts(markItemSchema, item)).toBe(true)
		expect(accepts(markItemSchema, { ...item, parent: SHARED_DIR_REF })).toBe(true)
		expect(accepts(markItemSchema, MARK_ITEM)).toBe(false)
		expect(accepts(markItemSchema, { ...item, uuid: "not-a-uuid" })).toBe(false)
		expect(accepts(markItemSchema, { ...item, id: TRANSFER_ID })).toBe(false)
		expect(accepts(markItemSchema, { ...item, ref: { ...FILE_REF, variant: "AnyFile.Linked" } })).toBe(false)
	})

	it("offline ops report transfer errors", () => {
		expect(opError("offlineMark")).toBe(transferErrorSchema)
		expect(opError("offlineSearch")).toBe(transferErrorSchema)
	})

	it("isOfflineOp tells offline ops apart", () => {
		for (const op of Object.keys(OFFLINE_ARGS) as (keyof typeof OFFLINE_ARGS)[]) {
			expect(isOfflineOp(op), op).toBe(true)
			expect(isTransfersOp(op), op).toBe(false)
		}

		expect(isOfflineOp("offlineItems")).toBe(true)
		expect(isOfflineOp("transfersStart")).toBe(false)
		expect(isOfflineOp("listPairs")).toBe(false)
	})

	it("an offline message holds at most 20 000 uuids", () => {
		const uuids = (length: number) => Array.from({ length }, () => UUID)

		expect(accepts(fromNativeSchema, offline({ files: uuids(15_000), directories: [], roots: uuids(5000) }))).toBe(true)
		expect(accepts(fromNativeSchema, offline({ files: uuids(15_000), directories: [], roots: uuids(5001) }))).toBe(false)
		expect(
			accepts(
				fromNativeSchema,
				offline({ files: uuids(10_000), directories: [], roots: [] }, { files: [], directories: uuids(10_001), roots: [] })
			)
		).toBe(false)
		expect(accepts(fromNativeSchema, offline({ ...UUIDS, files: ["x"] }))).toBe(false)
		expect(accepts(fromNativeSchema, { ...offline(UUIDS), final: undefined })).toBe(false)
		expect(accepts(fromNativeSchema, { ...offline(UUIDS), status: { ...STATUS, extra: 1 } })).toBe(false)
	})

	it("a delta over 20 000 uuids spans messages, final on the last", () => {
		const uuids = (length: number) => Array.from({ length }, () => UUID)
		const delta = (final: boolean, added: unknown, removed: unknown) => ({ ...offline(added, removed), snapshot: false, final })
		const round = [
			delta(false, { files: uuids(20_000), directories: [], roots: [] }, UUIDS),
			delta(false, UUIDS, { files: uuids(12_000), directories: uuids(8000), roots: [] }),
			delta(true, { files: uuids(1), directories: [], roots: [] }, { ...UUIDS, roots: uuids(1) })
		]

		for (const message of round) {
			expect(accepts(fromNativeSchema, message)).toBe(true)
		}

		expect(accepts(fromNativeSchema, delta(false, { files: uuids(20_001), directories: [], roots: [] }, UUIDS))).toBe(false)
	})

	it("a snapshot message never carries removed", () => {
		expect(accepts(fromNativeSchema, offline(UUIDS, { ...UUIDS, files: [UUID] }))).toBe(false)
		expect(accepts(fromNativeSchema, { ...offline(UUIDS, { ...UUIDS, roots: [UUID] }), final: false })).toBe(false)
		expect(accepts(fromNativeSchema, { ...offline({ ...UUIDS, files: [UUID] }), final: false })).toBe(true)
		expect(accepts(fromNativeSchema, { ...offline(UUIDS, { ...UUIDS, files: [UUID] }), snapshot: false })).toBe(true)
	})

	it("every offline message says whether rows changed; a snapshot always does", () => {
		const { rows: _rows, ...withoutRows } = offline(UUIDS)

		expect(accepts(fromNativeSchema, withoutRows)).toBe(false)
		expect(accepts(fromNativeSchema, { ...offline(UUIDS), rows: false })).toBe(false)
		expect(accepts(fromNativeSchema, { ...offline(UUIDS), snapshot: false, rows: false })).toBe(true)
		expect(accepts(fromNativeSchema, { ...offline(UUIDS), snapshot: false, rows: true })).toBe(true)
	})

	it("offlineSearch refuses an empty query and a limit above 500", () => {
		const search = (args: unknown) => accepts(toNativeSchema, call("offlineSearch", args))

		const within = { root: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", path: "docs" }

		expect(search({ query: "x".repeat(255), limit: 1, within: null })).toBe(true)
		expect(search({ query: "a", limit: 1, within })).toBe(true)
		expect(search({ query: "a", limit: 1 })).toBe(false)
		expect(search({ query: "a", limit: 1, within: { root: "x", path: "" } })).toBe(false)
		expect(search({ query: "", limit: 10, within: null })).toBe(false)
		expect(search({ query: "x".repeat(256), limit: 10, within: null })).toBe(false)
		expect(search({ query: "a", limit: 501, within: null })).toBe(false)
		expect(search({ query: "a", limit: 0, within: null })).toBe(false)
	})

	it("offline results carry items, entries or missing", () => {
		const entry = {
			uuid: UUID,
			root: UUID,
			parentUuid: null,
			kind: "file",
			name: "a.txt",
			path: "",
			size: 10,
			mime: "text/plain",
			lastModified: 1762819200000,
			created: null,
			timestamp: 1762819200000,
			color: null,
			stableUuid: UUID,
			stored: true
		}
		const item = {
			uuid: UUID,
			kind: "directory",
			scope: "shared",
			name: "d",
			parentUuid: UUID,
			markedAt: 1762819200000,
			state: "error",
			error: { code: "localFull" },
			size: 10,
			files: 2,
			storedFiles: 1,
			stableUuid: null
		}

		expect(accepts(opResult("offlineItems"), { items: [item] })).toBe(true)
		expect(accepts(opResult("offlineItems"), { items: [{ ...item, state: "paused" }] })).toBe(false)
		expect(accepts(opResult("offlineItems"), { items: [{ ...item, state: "ready", error: null }] })).toBe(true)
		expect(accepts(opResult("offlineItems"), { items: [{ ...item, state: "error", error: null }] })).toBe(false)
		expect(accepts(opResult("offlineItems"), { items: [{ ...item, state: "ready" }] })).toBe(false)
		expect(accepts(opResult("offlineItems"), { items: [{ ...item, state: "downloading" }] })).toBe(false)
		expect(accepts(opResult("offlineList"), { entries: [entry] })).toBe(true)
		expect(accepts(opResult("offlineList"), { missing: true })).toBe(true)
		expect(accepts(opResult("offlineList"), { entries: [], missing: true })).toBe(false)
		expect(accepts(opResult("offlineList"), { entries: [{ ...entry, stored: undefined }] })).toBe(false)
		expect(accepts(opResult("offlineSearch"), { entries: Array.from({ length: 500 }, () => entry) })).toBe(true)
		expect(accepts(opResult("offlineSearch"), { entries: Array.from({ length: 501 }, () => entry) })).toBe(false)
	})
})
