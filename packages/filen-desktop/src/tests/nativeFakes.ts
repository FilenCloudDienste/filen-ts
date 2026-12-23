import { vi } from "vitest"
import type {
	AnyDirWithContext,
	ConflictReason,
	ConflictResolution,
	AnyFile,
	AnyNormalDir,
	Dir,
	DirsAndFilesWithPaths,
	File,
	FilenSdkError,
	JsDirDownloadCallback,
	JsFileDownloadCallback,
	JsFileUploadCallback,
	JsRcloneDaemon,
	JsSyncPairPreparation,
	JsSyncPlan,
	ManagedFuture,
	NormalDirsAndFiles,
	DirContentDownloadErrorCallback,
	FileBuilderParamsOptionalName,
	PlannedAction,
	RcloneExit,
	RcloneRefusal,
	RcloneStats,
	SyncConflictPage,
	SyncConflictResolved,
	SyncEventMessage,
	SyncKnownProblem,
	SyncPairInfo,
	SyncPairParams,
	SyncPairPrepareCallback,
	SyncPairSurvey,
	SyncPassEvent,
	SyncPassReport,
	SyncPlanSummary,
	SyncFailure,
	SyncProblemCause,
	SyncProblemPage,
	SyncRefusal,
	SyncSurveyLoop,
	UnsyncablePath
} from "@filen/sdk-rs"
import type { DesktopSpeed } from "@filen/shared/desktop"
import type { NativeSdk, SyncEngine } from "../native/addon.ts"
import type { NativeFilesAtOnce, NativeSpeed } from "../shared/nativeProtocol.ts"
import type { TransferClient, TransferSdk } from "../native/transfers.ts"

// The speed main sends by default: both clients balanced, unlimited.
export const SPEED: DesktopSpeed = {
	sync: { preset: "balanced", customConcurrency: 48, uploadKbps: 0, downloadKbps: 0 },
	transfers: { preset: "balanced", customConcurrency: 48, uploadKbps: 0, downloadKbps: 0 }
}

// The files-at-once caps of balanced on Auto.
export const FILES_AT_ONCE: NativeFilesAtOnce = { sync: 3, transfers: 3 }

// What the host's clients run with by default, as the supervisor and the applier take it.
export const NATIVE_SPEED: NativeSpeed = { speed: SPEED, filesAtOnce: FILES_AT_ONCE }

// The addon's values the host reads, with the napi enums' numbers.
class FakeInner {
	readonly #kind: number
	readonly #message: string
	readonly #refusal: SyncRefusal | undefined
	readonly #rcloneRefusal: RcloneRefusal | undefined

	constructor(kind: number, message: string, refusal: SyncRefusal | undefined, rcloneRefusal?: RcloneRefusal) {
		this.#kind = kind
		this.#message = message
		this.#refusal = refusal
		this.#rcloneRefusal = rcloneRefusal
	}

	kind(): number {
		return this.#kind
	}

	innerMessage(): string {
		return this.#message
	}

	message(): string {
		return `Error of kind ${String(this.#kind)}: ${this.#message}`
	}

	// Its Display: the tests' message stands for it.
	toString(): string {
		return this.#message
	}

	syncRefusal(): SyncRefusal | undefined {
		return this.#refusal
	}

	rcloneRefusal(): RcloneRefusal | undefined {
		return this.#rcloneRefusal
	}
}

class FakeThrown extends Error {
	readonly inner: FakeInner

	constructor(inner: FakeInner) {
		super("FilenSdkError")
		this.inner = inner
	}
}

export const fakeSdk = {
	ErrorKind: {
		Server: 0,
		Unauthenticated: 1,
		Reqwest: 2,
		Io: 6,
		InvalidState: 8,
		Cancelled: 13,
		FolderNotFound: 20,
		WrongPassword: 21,
		MaxStorageReached: 22,
		StaleState: 28,
		TlsVerification: 38
	},
	SyncMode: { LocalToRemote: 0, RemoteToLocal: 1, TwoWay: 2, LocalBackup: 3, RemoteBackup: 4 },
	Backlog: { Propagate: 0, AdoptDestination: 1 },
	ConflictResolution: { KeepLocal: 0, KeepRemote: 1, KeepBoth: 2 },
	LogLevel: { Off: 0, Error: 1, Warn: 2, Info: 3, Debug: 4, Trace: 5 },
	PauseMode: { Suspend: 0, Cancel: 1 },
	PlannedNodeKind: { Dir: 0, File: 1 },
	PlannedTransfer: { Create: 0, Replace: 1 },
	HaltReason: { LocalStorageFull: 0, RemoteStorageFull: 1, RemoteUnavailable: 2, Unauthenticated: 3 },
	RefuseReason: { RemoteCollision: 0, LocalCollision: 1 },
	TransferDirection: { Upload: 0, Download: 1 },
	WatchState: { Running: 0, Paused: 1, Stopped: 2, PairRemoved: 3 },
	SyncFailureStep: {
		Upload: 0,
		Download: 1,
		CreateRemoteDir: 2,
		CreateLocalDir: 3,
		MoveRemote: 4,
		MoveLocal: 5,
		TrashRemote: 6,
		DeleteLocal: 7,
		AdoptBaseline: 8,
		DriveLock: 9,
		ReadPlan: 10,
		RecordWritten: 11,
		RecordOutcome: 12,
		LocalScan: 13,
		IgnoreRules: 14,
		ForgetMismatch: 15,
		ForgetFailures: 16,
		UntrackIgnored: 17,
		FirstPass: 18,
		Restore: 19,
		EndRestore: 20,
		RecordConflict: 21,
		Pass: 22,
		Watch: 23,
		ProtectedLinks: 24
	},
	ServeProtocol: { Webdav: 0, S3: 1, Ftp: 2, Sftp: 3, Http: 4, Restic: 5, Nfs: 6 },
	// nativeFakeSdk.test.ts holds these to the typings' numbers.
	SyncProblemCause: {
		AccessDenied: 0,
		FileInUse: 1,
		WriteRefused: 2,
		ReadOnlyDisk: 3,
		FileChanging: 4,
		LinkUnusable: 5,
		OutsideLink: 6,
		NameNotAllowed: 7,
		NameCollision: 8,
		NameUnusableHere: 9,
		RemoteItemUnreadable: 10,
		ContentMismatch: 11,
		ServerError: 12,
		IgnoreLineInvalid: 13,
		IgnoreFileUnusable: 14,
		SyncFolderUnavailable: 15,
		CloudFolderMissing: 16,
		DeviceFull: 17,
		AccountFull: 18,
		ServerUnreachable: 19,
		CertificateRejected: 20,
		SignedOut: 21,
		DriveBusy: 22,
		CloudLoading: 23,
		Internal: 24,
		Unknown: 25
	},
	FilenSdkError: {
		hasInner: (error: unknown) => error instanceof FakeThrown,
		getInner: (error: FakeThrown) => error.inner
	},
	// Through a call: the class is declared below.
	get ManagedAbortController() {
		return FakeManagedAbortController
	},
	defaultSyncIgnorePatterns: () => [".DS_Store"],
	init: () => undefined
} as unknown as NativeSdk

// ConflictReason.Diverged: the addon owns the enum's values.
export const DIVERGED: ConflictReason = 0

// What an SDK call throws.
export function sdkError(kind: number, message = "", refusal?: SyncRefusal): Error {
	return new FakeThrown(new FakeInner(kind, message, refusal))
}

// What a transfer callback hands over: the FilenSdkError itself, not thrown.
export function sdkErrorValue(kind: number, message = ""): FilenSdkError {
	return new FakeInner(kind, message, undefined) as unknown as FilenSdkError
}

// A pass's typed failure at `relPath` ("" for the pass), its error of `kind` saying `message`; by default a pass that
// failed outright.
export function syncFailure(kind: number, message = "", relPath = "", step: number = fakeSdk.SyncFailureStep.Pass): SyncFailure {
	return { relPath, step, cause: 0, error: sdkErrorValue(kind, message), isWorded: false } as unknown as SyncFailure
}

// An SDK error as the real one reads: its Display and its inner message.
export function readErrorValue(display: string, inner?: string): FilenSdkError {
	return {
		kind: () => fakeSdk.ErrorKind.Io,
		toString: () => display,
		innerMessage: () => inner,
		message: () => display
	} as unknown as FilenSdkError
}

// A problem the engine remembers: an item's, the pair's own for relPath "".
export function knownProblem(
	relPath: string,
	cause: SyncProblemCause,
	detail: string,
	overrides: Partial<SyncKnownProblem> = {}
): SyncKnownProblem {
	return {
		key: `problem:${relPath}:${String(cause)}`,
		problem: {
			cause,
			subject: relPath === "" ? 0 : 1,
			relPath,
			outlook: 0,
			retry: 2,
			ignorable: relPath !== "",
			holdsDeletions: false,
			detail
		},
		firstSeenMs: 1000n,
		attempts: 1,
		retryPending: false,
		...overrides
	}
}

// A pass that failed outright.
export function passFailed(kind: number, message: string): SyncEventMessage {
	return { tag: "PassFailed", inner: { error: sdkErrorValue(kind, message), cause: 25 } }
}

// What the SDK's rclone module throws when it refuses.
export function rcloneError(refusal: RcloneRefusal, message = "refused"): Error {
	return new FakeThrown(new FakeInner(fakeSdk.ErrorKind.Io, message, undefined, refusal))
}

export function rcloneStats(overrides: Partial<RcloneStats> = {}): RcloneStats {
	return {
		uploadsInProgress: 0,
		uploadsQueued: 0,
		erroredFiles: 0,
		cacheBytesUsed: 0n,
		outOfSpace: false,
		transfers: [],
		mounts: [],
		serves: [],
		...overrides
	}
}

// One rclone the fake client started: its calls are spies, `crash` ends it by itself.
export function fakeDaemon(pid: number) {
	let ended: (exit: RcloneExit) => void = () => undefined
	const exit = new Promise<RcloneExit>(resolve => {
		ended = resolve
	})
	// `mounts` is what rclone has mounted now. `recorded` is the SDK's own list, which only unmount takes a mount off.
	// `taken` are mount points something else uses: the SDK cannot see its own mount go there. `served` is what rclone
	// serves now.
	const state = {
		stats: rcloneStats(),
		mounts: [] as string[],
		recorded: new Set<string>(),
		taken: new Set<string>(),
		serves: 0,
		served: [] as RcloneStats["serves"],
		stopped: false
	}
	const daemon = {
		pid: () => pid,
		exited: () => exit,
		stats: vi.fn(() => Promise.resolve({ ...state.stats, mounts: [...state.mounts], serves: [...state.served] })),
		mount: vi.fn((options: { mountPoint: string }) => {
			if (state.recorded.has(options.mountPoint)) {
				return Promise.reject(rcloneError({ tag: "MountPointInUse" }))
			}

			state.recorded.add(options.mountPoint)
			state.mounts.push(options.mountPoint)

			return Promise.resolve({ mountPoint: options.mountPoint, provider: 0 })
		}),
		unmount: vi.fn((mountPoint: string) => {
			if (!state.recorded.has(mountPoint)) {
				return Promise.reject(sdkError(fakeSdk.ErrorKind.InvalidState, `${mountPoint} is not mounted by this rclone daemon`))
			}

			if (state.taken.has(mountPoint)) {
				return Promise.reject(sdkError(fakeSdk.ErrorKind.Io, `${mountPoint} was not unmounted within 5s`))
			}

			state.recorded.delete(mountPoint)
			state.mounts = state.mounts.filter(point => point !== mountPoint)

			return Promise.resolve()
		}),
		startServe: vi.fn((options: { protocol: number; host: string; port: number }) => {
			const serve = {
				id: `serve-${String(++state.serves)}`,
				protocol: options.protocol,
				addr: `${options.host}:${String(options.port)}`
			}

			state.served.push(serve)

			return Promise.resolve(serve)
		}),
		stopServe: vi.fn((id: string) => {
			if (!state.served.some(serve => serve.id === id)) {
				return Promise.reject(sdkError(fakeSdk.ErrorKind.Io, `server with id="${id}" not found`))
			}

			state.served = state.served.filter(serve => serve.id !== id)

			return Promise.resolve()
		}),
		serveTypes: vi.fn(() => Promise.resolve([])),
		stop: vi.fn(() => {
			state.stopped = true
			ended({ tag: "Stopped" })

			return Promise.resolve({ pendingUploads: 0, forced: false })
		})
	}

	return {
		daemon,
		handle: daemon as unknown as JsRcloneDaemon,
		state,
		crash: (code = 2) => {
			ended({ tag: "Crashed", inner: { code, stderrTail: "panic" } })
		}
	}
}

// The addon's rclone functions plus a client whose daemons the test reaches.
export function fakeRclone() {
	const daemons: ReturnType<typeof fakeDaemon>[] = []
	// What a daemon started from now on reads at first.
	const initial = { stats: rcloneStats() }
	// The SDK holds a cache from a daemon's start until its stop, also after rclone crashed.
	const holders = new Map<string, ReturnType<typeof fakeDaemon>>()
	const cacheInUse = (dir: string) => holders.get(dir)?.state.stopped === false
	const sdk = {
		...fakeSdk,
		rcloneAvailableDriveLetters: vi.fn(() => Promise.resolve(["D", "X", "Z"])),
		rcloneClearCache: vi.fn((_stateDir: string, dir: string) =>
			cacheInUse(dir) ? Promise.reject(rcloneError({ tag: "CacheInUse" })) : Promise.resolve()
		),
		rcloneForceUnmount: vi.fn(() => Promise.resolve(false)),
		rcloneRecoverStale: vi.fn(() => Promise.resolve({ stopped: false, unmounted: [] })),
		rcloneStopUnder: vi.fn(() => Promise.resolve(0))
	}
	const client = {
		startRcloneDaemon: vi.fn(({ cacheDir }: { cacheDir: string }) => {
			if (cacheInUse(cacheDir)) {
				return Promise.reject(rcloneError({ tag: "CacheInUse" }))
			}

			const started = fakeDaemon(1000 + daemons.length)

			started.state.stats = initial.stats
			holders.set(cacheDir, started)
			daemons.push(started)

			return Promise.resolve(started.handle)
		})
	}

	return { sdk, nativeSdk: sdk as unknown as NativeSdk, client, daemons, initial }
}

export const REMOTE_ROOT = "6b1f0d2e-3c4a-4b5d-8e9f-0a1b2c3d4e5f"

export function pairInfo(overrides: Partial<SyncPairInfo> = {}): SyncPairInfo {
	return {
		id: 1n,
		localRoot: "/Users/me/Sync",
		remoteRoot: REMOTE_ROOT,
		mode: fakeSdk.SyncMode.TwoWay,
		deleteGuard: { tag: "Unlimited" },
		paused: false,
		firstPassCompleted: true,
		activity: 0,
		...overrides
	} as SyncPairInfo
}

export function passEvent(event: SyncPassEvent["event"], pairId = 1n, at = 1000n, passId = 1n): SyncPassEvent {
	return { pairId, passId, emittedAtMs: at, event }
}

export function report(overrides: Partial<SyncPassReport> = {}): SyncPassReport {
	return {
		downloaded: 0n,
		uploaded: 0n,
		localDirsCreated: 0n,
		remoteDirsCreated: 0n,
		locallyDeleted: 0n,
		remotelyTrashed: 0n,
		movedRemote: 0n,
		movedLocal: 0n,
		conflicts: [],
		conflictsTotal: 0n,
		held: [],
		heldTotal: 0n,
		heldDeletions: 0n,
		unsyncable: [],
		unsyncableTotal: 0n,
		// The engine counts its whole list; a report whose list is whole counts its own.
		unsyncableLocalAliasTotal: BigInt((overrides.unsyncable ?? []).filter(path => path.reason.tag === "LocalAlias").length),
		ignored: [],
		ignoredTotal: 0n,
		deferredPaths: 0n,
		failures: [],
		failuresTotal: 0n,
		problems: [],
		problemsTotal: 0n,
		quarantined: [],
		quarantinedTotal: 0n,
		paused: false,
		interrupted: 0n,
		scanGaps: [],
		scanGapsTotal: 0n,
		...overrides
	}
}

export function action(tag: PlannedAction["kind"]["tag"], relPath: string, to?: string): PlannedAction {
	const kind = (tag === "MoveRemote" || tag === "MoveLocal" ? { tag, inner: { to: to ?? "" } } : { tag }) as PlannedAction["kind"]

	return { kind, relPath, node: fakeSdk.PlannedNodeKind.File, size: 1n }
}

export function fakePlan(actions: PlannedAction[], summary: Partial<SyncPlanSummary> = {}, unsyncable: UnsyncablePath[] = []) {
	const plan = {
		summary: (): SyncPlanSummary => ({
			actionsTotal: BigInt(actions.length),
			uploadBytes: 0n,
			downloadBytes: 0n,
			heldTotal: 0n,
			heldDeletions: 0n,
			conflictsTotal: 0n,
			unsyncableTotal: BigInt(unsyncable.length),
			ignoredTotal: 0n,
			...summary
		}),
		actions: vi.fn((offset: bigint, limit: bigint) => actions.slice(Number(offset), Number(offset + limit))),
		held: () => [],
		conflicts: () => [],
		unsyncable: vi.fn((offset: bigint, limit: bigint) => unsyncable.slice(Number(offset), Number(offset + limit))),
		ignored: () => [],
		release: vi.fn()
	}

	return { plan, handle: plan as unknown as JsSyncPlan }
}

export function fakePreparation(survey: Partial<SyncPairSurvey> = {}, loops: SyncSurveyLoop[] = []) {
	const preparation = {
		summary: (): SyncPairSurvey => ({
			localRoot: "/Users/u/Documents",
			remoteRoot: REMOTE_ROOT,
			mode: fakeSdk.SyncMode.TwoWay,
			remoteRootCheck: { tag: "Exists" },
			token: "secret",
			complete: true,
			dirs: 0n,
			files: 0n,
			bytes: 0n,
			symlinksToFiles: 0n,
			symlinksToDirs: 0n,
			outsideDirs: 0n,
			aliasedInside: 0n,
			aliasedOutside: 0n,
			loops: BigInt(loops.length),
			unreadable: 0n,
			ignored: 0n,
			ignoredByDefaults: 0n,
			collisions: 0n,
			invalidNames: 0n,
			otherDeviceDirs: 0n,
			ruleErrors: 0n,
			...survey
		}),
		loops: vi.fn((offset: bigint, limit: bigint) => loops.slice(Number(offset), Number(offset + limit))),
		unreadable: () => [],
		collisions: () => [],
		outsideDirs: () => [],
		invalidNames: () => [],
		release: vi.fn()
	}

	return { preparation, handle: preparation as unknown as JsSyncPairPreparation }
}

// An engine whose pairs live in memory; every call resolves unless a test replaces it.
export function fakeEngine(pairs: SyncPairInfo[] = [pairInfo()]) {
	// `nextPass`: the id requestPass names next; ids only go up. `problems` and `revision`: what listProblems reads.
	const state = { pairs, nextPass: 1n, problems: [] as SyncKnownProblem[], revision: 1n }
	const engine = {
		listPairs: vi.fn(() => Promise.resolve(state.pairs.map(pair => ({ ...pair })))),
		preparePair: vi.fn(
			(
				_params: SyncPairParams,
				_callback: SyncPairPrepareCallback | undefined,
				_future: ManagedFuture
			): Promise<JsSyncPairPreparation> => Promise.resolve(fakePreparation().handle)
		),
		confirmPair: vi.fn((_token: string) => Promise.resolve(2n)),
		removePair: vi.fn(() => Promise.resolve()),
		pausePair: vi.fn((id: bigint) => {
			state.pairs = state.pairs.map(pair => (pair.id === id ? { ...pair, paused: true } : pair))

			return Promise.resolve()
		}),
		resumePair: vi.fn((id: bigint) => {
			state.pairs = state.pairs.map(pair => (pair.id === id ? { ...pair, paused: false } : pair))

			return Promise.resolve()
		}),
		watchPair: vi.fn(() => Promise.resolve({})),
		// The engine refuses a paused pair's request: the pass after the resume serves it.
		requestPass: vi.fn((id: bigint) =>
			state.pairs.some(pair => pair.id === id && pair.paused)
				? Promise.reject(sdkError(fakeSdk.ErrorKind.InvalidState, `sync pair ${id} is paused: resume it before asking for a pass`))
				: Promise.resolve(state.nextPass++)
		),
		reconfigurePair: vi.fn(() => Promise.resolve()),
		planPair: vi.fn(() => Promise.resolve(fakePlan([]).handle)),
		listConflicts: vi.fn((_pairId: bigint, _offset: bigint, _limit: bigint): Promise<SyncConflictPage> =>
			Promise.resolve({ conflicts: [], total: 0n })
		),
		resolveConflict: vi.fn((): Promise<SyncConflictResolved> => Promise.resolve({})),
		conflictResolutions: vi.fn((_reason: ConflictReason): ConflictResolution[] => [0, 1, 2]),
		lastReport: vi.fn((_pairId: bigint): Promise<SyncPassReport | undefined> => Promise.resolve(undefined)),
		listProblems: vi.fn(
			(_pairId: bigint, _cause: SyncProblemCause | undefined, offset: bigint, limit: bigint): Promise<SyncProblemPage> =>
				Promise.resolve({
					problems: state.problems.slice(Number(offset), Number(offset + limit)),
					total: BigInt(state.problems.length),
					more: false,
					groups: [...Map.groupBy(state.problems, known => known.problem.cause)].map(([cause, known]) => ({
						cause,
						count: BigInt(known.length)
					})),
					deletionsOnHold: false,
					revision: state.revision
				})
		),
		getProblem: vi.fn((_pairId: bigint, key: string) => Promise.resolve(state.problems.find(known => known.key === key))),
		approveDeletions: vi.fn(() => Promise.resolve()),
		restoreDeletions: vi.fn(() => Promise.resolve()),
		retryPath: vi.fn(() => Promise.resolve()),
		retryAll: vi.fn(() => Promise.resolve()),
		setDeleteGuard: vi.fn((id: bigint, floor: bigint, ratio: number) => {
			state.pairs = state.pairs.map(pair =>
				pair.id === id ? { ...pair, deleteGuard: { tag: "Limited", inner: { floor, ratio } } } : pair
			)

			return Promise.resolve()
		}),
		userIgnore: vi.fn(() => Promise.resolve("")),
		setUserIgnore: vi.fn(() => Promise.resolve()),
		close: vi.fn(() => Promise.resolve())
	}

	return { engine, handle: engine as unknown as SyncEngine, state }
}

export class FakePauseSignal {
	#paused = false
	readonly #listeners = new Set<(paused: boolean) => void>()

	isPaused(): boolean {
		return this.#paused
	}

	pause(): void {
		this.#set(true)
	}

	resume(): void {
		this.#set(false)
	}

	// The fake file turns' only: what the SDK sees of a pause.
	onChange(listener: (paused: boolean) => void): void {
		this.#listeners.add(listener)
	}

	#set(paused: boolean): void {
		if (paused === this.#paused) {
			return
		}

		this.#paused = paused

		for (const listener of this.#listeners) {
			listener(paused)
		}
	}
}

export class FakeManagedAbortSignal {
	#aborted = false
	readonly #listeners = new Set<() => void>()

	aborted(): boolean {
		return this.#aborted
	}

	markAborted(): void {
		this.#aborted = true

		for (const listener of this.#listeners) {
			listener()
		}
	}

	// The fake file turns' only: what the SDK sees of an abort.
	onAbort(listener: () => void): void {
		this.#listeners.add(listener)
	}
}

// One place of FakeFileTurns, given back once.
export class FakeFileTurn {
	released = false
	readonly giveBack: () => void

	constructor(giveBack: () => void) {
		this.giveBack = giveBack
	}

	release(): void {
		if (!this.released) {
			this.released = true
			this.giveBack()
		}
	}
}

// takeFileTurn as the SDK serves it, at `cap` places: turns in call order, a waiting one dropped by its abort (rejecting
// Cancelled), a held one given back by its release or its abort. A paused turn holds no place: one in line is passed
// over until resumed, a held one frees its place and takes it back on resume at once, past the cap if need be.
export class FakeFileTurns {
	readonly #waiting: { future: ManagedFuture; resolve(turn: FakeFileTurn): void; reject(error: unknown): void }[] = []
	held = 0
	readonly given: FakeFileTurn[] = []
	readonly cap: number

	constructor(cap: number) {
		this.cap = cap
	}

	readonly take = (future: ManagedFuture): Promise<FakeFileTurn> =>
		new Promise((resolve, reject) => {
			const waiter = { future, resolve, reject }
			const signal = future.abortSignal as unknown as FakeManagedAbortSignal
			const pause = future.pauseSignal as unknown as FakePauseSignal | undefined

			this.#waiting.push(waiter)
			signal.onAbort(() => {
				const at = this.#waiting.indexOf(waiter)

				if (at >= 0) {
					this.#waiting.splice(at, 1)
					reject(sdkError(fakeSdk.ErrorKind.Cancelled))
				}
			})
			pause?.onChange(paused => {
				if (!paused && this.#waiting.includes(waiter)) {
					this.#pump()
				}
			})
			this.#pump()
		})

	#pump(): void {
		while (this.held < this.cap) {
			const at = this.#waiting.findIndex(waiter => waiter.future.pauseSignal?.isPaused() !== true)
			const next = this.#waiting[at]

			if (next === undefined) {
				return
			}

			this.#waiting.splice(at, 1)
			this.held++

			let holding = true
			const turn = new FakeFileTurn(() => {
				if (holding) {
					holding = false
					this.held--
					this.#pump()
				}
			})
			const signal = next.future.abortSignal as unknown as FakeManagedAbortSignal
			const pause = next.future.pauseSignal as unknown as FakePauseSignal | undefined

			signal.onAbort(() => {
				turn.release()
			})
			pause?.onChange(paused => {
				if (turn.released) {
					return
				}

				if (paused && holding) {
					holding = false
					this.held--
					this.#pump()
				} else if (!paused && !holding) {
					holding = true
					this.held++
				}
			})
			this.given.push(turn)
			next.resolve(turn)
		}
	}
}

export class FakeManagedAbortController {
	readonly #signal = new FakeManagedAbortSignal()

	abort(): void {
		this.#signal.markAborted()
	}

	signal(): FakeManagedAbortSignal {
		return this.#signal
	}
}

export const fakeTransferSdk = {
	FilenSdkError: fakeSdk.FilenSdkError,
	ErrorKind: fakeSdk.ErrorKind,
	PauseSignal: FakePauseSignal,
	ManagedAbortController: FakeManagedAbortController
} as unknown as TransferSdk

// One call the fake client received; the test settles it.
export interface FakeTransferCall {
	method: keyof TransferClient
	args: unknown[]
	resolve(value?: unknown): void
	reject(error: unknown): void
}

// The napi transfer calls: each records its arguments (callbacks included) and waits for the test to settle it.
export class FakeTransferClient implements TransferClient {
	readonly calls: FakeTransferCall[] = []
	rootUuid = REMOTE_ROOT
	readonly root = vi.fn(() => ({ uuid: this.rootUuid }))

	#call<T>(method: keyof TransferClient, args: unknown[]): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			this.calls.push({ method, args, resolve: value => resolve(value as T), reject })
		})
	}

	uploadFile(
		params: FileBuilderParamsOptionalName,
		filePath: string,
		callback: JsFileUploadCallback | undefined,
		managedFuture: ManagedFuture
	): Promise<File> {
		return this.#call("uploadFile", [params, filePath, callback, managedFuture])
	}

	downloadFileToPath(
		file: AnyFile,
		filePath: string,
		callback: JsFileDownloadCallback | undefined,
		managedFuture: ManagedFuture
	): Promise<void> {
		return this.#call("downloadFileToPath", [file, filePath, callback, managedFuture])
	}

	downloadDirRecursively(
		dirPath: string,
		callback: JsDirDownloadCallback,
		target: AnyDirWithContext,
		managedFuture: ManagedFuture
	): Promise<void> {
		return this.#call("downloadDirRecursively", [dirPath, callback, target, managedFuture])
	}

	// Rejects at once when its signal aborts, as the addon's asyncOpts_ does.
	listDirRecursiveWithPaths(
		dir: AnyDirWithContext,
		progress: undefined,
		errors: DirContentDownloadErrorCallback,
		asyncOpts?: { signal: AbortSignal }
	): Promise<DirsAndFilesWithPaths> {
		const call = this.#call<DirsAndFilesWithPaths>("listDirRecursiveWithPaths", [dir, progress, errors, asyncOpts])
		// The executor ran synchronously: this call's record is the last one.
		const record = this.calls.at(-1)

		asyncOpts?.signal.addEventListener("abort", () => {
			record?.reject(new DOMException("aborted", "AbortError"))
		})

		return call
	}

	getFileByStableUuidOptional(stableUuid: string): Promise<File | undefined> {
		return this.#call("getFileByStableUuidOptional", [stableUuid])
	}

	getDirOptional(uuid: string): Promise<Dir | undefined> {
		return this.#call("getDirOptional", [uuid])
	}

	listDir(dir: AnyNormalDir): Promise<NormalDirsAndFiles> {
		return this.#call("listDir", [dir])
	}

	// The calls of one method, oldest first.
	of(method: keyof TransferClient): FakeTransferCall[] {
		return this.calls.filter(call => call.method === method)
	}

	last(method: keyof TransferClient): FakeTransferCall {
		const call = this.of(method).at(-1)

		if (call === undefined) {
			throw new Error(`no ${method} call`)
		}

		return call
	}
}

// Wasm-shaped items as the page holds them (sdk-rs.d.ts).
export function wasmFile(uuid: string, size: bigint, name = "a.txt") {
	return {
		uuid,
		stableUUID: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
		meta: {
			type: "decoded",
			data: { name, mime: "text/plain", created: 1n, modified: 2n, hash: "0".repeat(64), size, key: "dummy-key", version: 2 }
		},
		parent: REMOTE_ROOT,
		size,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 3n,
		chunks: 1n,
		canMakeThumbnail: false
	}
}

export function wasmDir(uuid: string, name = "dir") {
	return {
		uuid,
		parent: REMOTE_ROOT,
		color: "default",
		timestamp: 3n,
		favorited: false,
		meta: { type: "decoded", data: { name, created: 1n } }
	}
}
