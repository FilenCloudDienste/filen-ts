import { randomUUID } from "node:crypto"
import { lstat } from "node:fs/promises"
import path from "node:path"
import type { OpenDialogOptions, OpenDialogReturnValue } from "electron"
import {
	type DesktopSyncActivity,
	type DesktopSyncBacklog,
	type DesktopSyncHeldConflict,
	type DesktopSyncConflictResolved,
	type DesktopSyncEntries,
	type DesktopSyncErrorCode,
	type DesktopSyncHeldDeletions,
	type DesktopSyncHoldAction,
	type DesktopSyncHostState,
	type DesktopSyncIgnored,
	type DesktopSyncInfoNotice,
	type DesktopSyncLocalRootChoice,
	type DesktopSyncMode,
	type DesktopSyncNewPair,
	type DesktopSyncNotice,
	type DesktopSyncOverview,
	type DesktopSyncPlan,
	type DesktopSyncPlanList,
	type DesktopSyncPlanPage,
	type DesktopSyncProblem,
	type DesktopSyncProblemPage,
	type DesktopSyncPreparation,
	type DesktopSyncPrepareProgress,
	type DesktopSyncReplaced,
	type DesktopSyncResolution,
	type DesktopSyncResolvedConflicts,
	type DesktopSyncResult,
	type DesktopSyncSkippedSymlink,
	type DesktopSyncSurveyEntry,
	type DesktopSyncSurveyList,
	type DesktopSyncUnsyncable,
	type DesktopSyncUserIgnore,
	SYNC_ATTENTION_HOLDS
} from "@filen/shared/desktop"
import { CHANNELS } from "../../shared/channels.ts"
import type { NativeOpArgs, NativePairRuntime, SyncOp } from "../../shared/nativeProtocol.ts"
import { backoffDelay } from "../native/backoff.ts"
import { type NativeResult, PREPARE_TIMEOUT_MS } from "../native/rpc.ts"
import type { NativeEvent, NativeSupervisor } from "../native/supervisor.ts"
import { errorCode } from "../atomicFile.ts"
import { type Page, pushThrottle } from "../pages.ts"
import { serialQueue } from "../../shared/serial.ts"
import { stripVerbatim, stripVerbatimIn } from "../../shared/verbatimPath.ts"
import { createActivityLog } from "./activity.ts"
import {
	attach,
	attachable,
	attachUnheld,
	BIN_DIR,
	type FirstRunDeps,
	holdReviewed,
	realDirectory,
	startPreparing,
	wholeDriveOverlaps,
	wholeDriveRefusal
} from "./firstRun.ts"
import { applyLegacySync, legacySyncImport } from "./legacyPairs.ts"
import { chooseLocalDirectory, inspectLocalRoot, type LocalRootContext, type RootTokens } from "./localRoot.ts"
import { reconcileMirror, shellPairId } from "./mirror.ts"
import { mergeOverview } from "./overview.ts"
import type { ShellPair, SyncStore } from "./store.ts"

// Overview pushes to a page at most this often.
export const OVERVIEW_PUSH_INTERVAL_MS = 250

// Conflicts resolved per host call: each resolution may wait for a scan, and every call has to beat its timeout.
export const RESOLVE_BATCH = 25

// The most conflicts the engine lists at a time.
const CONFLICT_PAGE = 1000

// The user's pairs, for the tray: none, some but none that runs (paused, in review, still being added), or some that run.
export type SyncPairs = "none" | "stopped" | "running"

export interface SyncServiceDeps {
	supervisor: Pick<NativeSupervisor, "call" | "subscribe" | "ensure" | "retry" | "user" | "state">
	storeFor(userId: string): Promise<SyncStore>
	tokens: RootTokens
	dialogs: {
		// Bound to the app's window.
		showOpenDialog(options: OpenDialogOptions): Promise<OpenDialogReturnValue>
		// Where no pair of the user may be; the pairs and mounts are added here.
		rootContext(userId: string): Promise<Omit<LocalRootContext, "pairRoots" | "mountPoints">>
		// The user's network drive mount points, mounted now or not.
		mountPoints(userId: string): Promise<readonly string[]>
	}
	shell: { openPath(target: string): Promise<string> }
	// The old client's sync config the migration stashed for a user, and its per-pair ignore files.
	legacySync: {
		pending(userId: string): Promise<unknown>
		consume(userId: string): Promise<void>
		ignorer(uuid: string): Promise<string | null>
		// Renames the old client's sync state once its pairs are imported (see legacyState.ts); throws to be tried again.
		retire(): Promise<void>
	}
	// The user's drive root directory, from the stored session; null when unknown.
	driveRoot(userId: string): Promise<string | null>
	// Whether some pair waits for the user (a hold, a review, a missing local directory), for the tray.
	onHeld(held: boolean): void
	// Whether the user has pairs and any runs, for the tray; null until a host was ready or failed, and after a sign-out.
	onPairs(pairs: SyncPairs | null): void
	now(): number
	log: { info(message: string): void; warn(message: string): void }
}

type Result<T> = DesktopSyncResult<T>

export interface SyncService {
	nativeEvent(message: NativeEvent, userId: string): Promise<void>
	hostChanged(state: DesktopSyncHostState): void
	signedOut(): void
	subscribe(page: Page, on: boolean): void
	// Whether the user has a checked pair to confirm, which lives in the host: it must not stop meanwhile.
	preparing(userId: string): boolean
	// The page navigated or closed: it stops listening, its plans and checks are released.
	pageGone(pageId: number): void
	overview(): Promise<DesktopSyncOverview>
	activity(pairId: string, limit: number): DesktopSyncActivity[]
	chooseLocalDirectory(): Promise<DesktopSyncLocalRootChoice>
	preparePair(page: Page, requestId: string, pair: DesktopSyncNewPair): Promise<Result<DesktopSyncPreparation>>
	cancelPrepare(page: Page, requestId: string): void
	preparationPage(
		page: Page,
		preparationId: string,
		list: DesktopSyncSurveyList,
		offset: number,
		limit: number
	): Promise<Result<DesktopSyncEntries<DesktopSyncSurveyEntry>>>
	releasePreparation(page: Page, preparationId: string): void
	confirmPair(page: Page, preparationId: string): Promise<Result<{ pairId: string; started: boolean }>>
	startPair(pairId: string): Promise<Result<null>>
	removePair(pairId: string): Promise<Result<null>>
	replaceRemoteRoot(pairId: string, remoteRoot: string): Promise<Result<DesktopSyncReplaced>>
	pausePair(pairId: string): Promise<Result<null>>
	resumePair(pairId: string): Promise<Result<null>>
	setMode(pairId: string, mode: DesktopSyncMode, backlog: DesktopSyncBacklog | null): Promise<Result<null>>
	renamePair(pairId: string, name: string): Promise<Result<null>>
	syncNow(pairId: string): Promise<Result<null>>
	plan(page: Page, pairId: string): Promise<Result<DesktopSyncPlan | null>>
	planPage(planId: string, list: DesktopSyncPlanList, offset: number, limit: number): Promise<Result<DesktopSyncPlanPage>>
	releasePlan(planId: string): Promise<void>
	conflicts(pairId: string, offset: number, limit: number): Promise<Result<DesktopSyncEntries<DesktopSyncHeldConflict>>>
	resolveConflict(pairId: string, relPath: string, resolution: DesktopSyncResolution): Promise<Result<DesktopSyncConflictResolved>>
	resolveConflicts(pairId: string, resolution: DesktopSyncResolution, count: number): Promise<Result<DesktopSyncResolvedConflicts>>
	heldDeletions(pairId: string): Promise<Result<DesktopSyncHeldDeletions>>
	approveDeletions(pairId: string, passToken: string): Promise<Result<null>>
	restoreDeletions(pairId: string, passToken: string): Promise<Result<null>>
	retryPath(pairId: string, relPath: string): Promise<Result<null>>
	retryAll(pairId: string): Promise<Result<null>>
	problems(pairId: string, offset: number, limit: number): Promise<Result<DesktopSyncProblemPage>>
	unsyncablePaths(pairId: string, offset: number, limit: number): Promise<Result<DesktopSyncEntries<DesktopSyncUnsyncable> | null>>
	skippedSymlinks(pairId: string, offset: number, limit: number): Promise<Result<DesktopSyncEntries<DesktopSyncSkippedSymlink> | null>>
	ignoredPaths(pairId: string, offset: number, limit: number): Promise<Result<DesktopSyncEntries<DesktopSyncIgnored>>>
	userIgnore(): Promise<Result<DesktopSyncUserIgnore>>
	setUserIgnore(text: string): Promise<Result<null>>
	reveal(pairId: string, target: "root" | "bin"): Promise<Result<null>>
	dismissNotice(pairId: string, notice: DesktopSyncNotice): Promise<void>
	holdAction(pairId: string, action: DesktopSyncHoldAction): Promise<Result<null>>
	dismissInfo(pairId: string, notice: DesktopSyncInfoNotice): Promise<void>
	dismissImportNote(): Promise<void>
	retryHost(): void
}

// An unsyncable path's detail, and a problem's path and detail, as the page shows them (engine text may name absolute,
// verbatim paths).
function plainUnsyncable(entry: DesktopSyncUnsyncable): DesktopSyncUnsyncable {
	return entry.detail === null ? entry : { ...entry, detail: stripVerbatimIn(entry.detail) }
}

function plainProblem(entry: DesktopSyncProblem): DesktopSyncProblem {
	return { ...entry, relPath: stripVerbatimIn(entry.relPath), detail: stripVerbatimIn(entry.detail) }
}

function isMissing(target: string): Promise<boolean> {
	return lstat(target).then(
		() => false,
		(error: unknown) => errorCode(error) === "ENOENT"
	)
}

function fail(code: DesktopSyncErrorCode, message?: string): { ok: false; error: { code: DesktopSyncErrorCode; message?: string } } {
	return { ok: false, error: message === undefined ? { code } : { code, message } }
}

// A new pair the host checked, with everything confirming it needs: the page names it by id only.
interface Preparation {
	pageId: number
	userId: string
	localRootId: string
	localRoot: string
	remoteRoot: string
	mode: DesktopSyncMode
	name: string
}

type NewShellPair = Pick<ShellPair, "localRoot" | "remoteRoot" | "mode" | "name">

// Failures that say nothing of the pair: adding it again may work.
const PASSING: ReadonlySet<DesktopSyncErrorCode> = new Set(["hostUnavailable", "timeout", "unauthenticated"])

const DONE = { ok: true, value: null } as const

function isBackup(mode: DesktopSyncMode): boolean {
	return mode === "localBackup" || mode === "remoteBackup"
}

// Between the page and the native host: pair names, review and notices in the shell store, everything else through
// the engine. Paths reach the engine only from main's own dialog, by token.
export function createSyncService(deps: SyncServiceDeps): SyncService {
	const { supervisor } = deps
	const activityLog = createActivityLog()
	const pages = new Map<number, Page>()
	// The page each plan was made for.
	const plans = new Map<string, number>()
	// The checks under way by request id, and the checked pairs not confirmed yet by the host's id. The host numbers them
	// from 1 again when it restarts, so an id counts only while it is in here.
	const checks = new Map<string, Page>()
	const preparations = new Map<string, Preparation>()
	// The pairs (bridge ids) being added to the engine by a round, each with its request.
	const adding = new Map<string, string>()
	// The pairs (bridge ids) whose directory took longer to walk than a call may: added one at a time beside the rounds,
	// which would otherwise wait for hours.
	const slow = new Set<string>()
	// The cloud directory of the one being added.
	let addingSlow: string | null = null
	// The pairs (bridge ids) replaceRemoteRoot is adding: no round adds them too.
	const replacing = new Set<string>()
	let host = supervisor.state()
	let runtime: readonly NativePairRuntime[] = []
	// The user the runtime and activity belong to.
	let hostUser: string | null = null
	// What each `ready` does to the pairs, and every later round of it, runs one at a time.
	const readyWork = serialQueue()
	// The next round of adding and starting pairs, and how many came before it since the last `ready`.
	let roundTimer: ReturnType<typeof setTimeout> | undefined
	let roundTries = 0
	// Bumped whenever the host stops or becomes ready: a round scheduled before acts on nothing.
	let epoch = 0
	// The migrated pair (engine id) whose first pass runs: no other starts before it ends. Set before the pair is
	// resumed, so a pass that ends at once is still seen.
	let firstPass: string | null = null
	// The pairs whose pass ended while the pair now starting was being started.
	const endedWhileStarting = new Set<string>()
	const listingRounds = new Map<string, number>()
	// What the tray was last told, of the pairs in `followed`: the signed-in user's store, null until a host was ready or
	// failed. Work still under way for a user who signed out changes another store, which tells the tray nothing.
	let held = false
	let toldPairs: SyncPairs | null = null
	let followed: SyncStore | null = null
	// Pairs of the previous app wait to be imported.
	let importWaits = false
	// The pairs (by cloud directory, the same before and after the engine holds them) the last round left in review or
	// without their directory.
	let waiting: ReadonlySet<string> = new Set()
	// Bumped by a sign-out: a store asked for before it is not followed.
	let session = 0

	async function overview(): Promise<DesktopSyncOverview> {
		const user = await supervisor.user()

		if (user === null) {
			return { host, pairs: [], importNote: null }
		}

		const state = (await deps.storeFor(user.userId)).get()

		return mergeOverview(host, user.userId === hostUser ? runtime : [], state.pairs, state.importNote)
	}

	// A pair a round left waiting still does while a later round tries it again: a migrated one is preparing meanwhile.
	function stillWaits(pair: ShellPair): boolean {
		return (
			waiting.has(pair.remoteRoot) &&
			(pair.state === "review" || pair.state === "waitingForRoot" || (pair.state === "preparing" && pair.pairId === null))
		)
	}

	function pairsOf(pairs: readonly ShellPair[]): SyncPairs {
		if (pairs.length === 0) {
			return importWaits ? "stopped" : "none"
		}

		// One the engine lost is active without an id until it is added again.
		return pairs.some(pair => pair.pairId !== null && pair.state === "active" && !pair.paused) ? "running" : "stopped"
	}

	// Holds count at once, reviews and missing directories only as settle() found them.
	function noteTray(store: SyncStore): void {
		if (store !== followed) {
			return
		}

		const { pairs } = store.get()

		waiting = new Set(pairs.filter(stillWaits).map(pair => pair.remoteRoot))

		const nextHeld = waiting.size > 0 || pairs.some(pair => pair.holds.some(hold => SYNC_ATTENTION_HOLDS.has(hold)))
		const nextPairs = pairsOf(pairs)

		if (nextHeld !== held) {
			held = nextHeld
			deps.onHeld(nextHeld)
		}

		if (nextPairs !== toldPairs) {
			toldPairs = nextPairs
			deps.onPairs(nextPairs)
		}
	}

	function follow(store: SyncStore, asked: number, imports = false): void {
		if (asked !== session) {
			return
		}

		if (store !== followed) {
			followed = store
			waiting = new Set()
		}

		importWaits = imports
		noteTray(store)
	}

	// A host that failed may never have been ready: its user's pairs are read without it.
	async function followUser(): Promise<void> {
		const asked = session
		const user = await supervisor.user()

		if (user === null) {
			return
		}

		const store = await deps.storeFor(user.userId)
		const stash = store.get().legacyApplied ? undefined : await deps.legacySync.pending(user.userId)

		// Running again: its `ready` reads them.
		if (host.state === "failed") {
			follow(store, asked, (legacySyncImport(stash)?.pairs.length ?? 0) > 0)
		}
	}

	// Whether a round that is over left the pair waiting for the user: in review, or its directory still missing. Every
	// imported pair starts out waiting for its directory, and one is in review while its directory is walked, so neither
	// counts while the pair is being added, nor when its add failed for a passing reason.
	async function leftWaiting(pair: ShellPair): Promise<boolean> {
		if (pair.remoteRoot === addingSlow) {
			return false
		}

		if (pair.state === "review") {
			return pair.pairId !== null
		}

		return pair.state === "waitingForRoot" && (await realDirectory(pair.localRoot)) === null
	}

	async function settle(store: SyncStore, scheduled: number): Promise<void> {
		const settled = new Set<string>()

		for (const pair of store.get().pairs) {
			if (await leftWaiting(pair)) {
				settled.add(pair.remoteRoot)
			}
		}

		if (scheduled === epoch) {
			waiting = settled
			noteTray(store)
		}
	}

	async function pushOverview(): Promise<void> {
		const current = await overview()

		for (const page of pages.values()) {
			page.send(CHANNELS.syncOverview, current)
		}
	}

	const schedulePush = pushThrottle(
		() => {
			void pushOverview()
		},
		OVERVIEW_PUSH_INTERVAL_MS,
		deps.now,
		() => pages.size > 0
	)

	async function currentStore(): Promise<SyncStore | null> {
		const user = await supervisor.user()

		return user === null ? null : deps.storeFor(user.userId)
	}

	async function updatePairs(store: SyncStore, change: (pairs: ShellPair[]) => ShellPair[]): Promise<void> {
		await store.update(state => ({ ...state, pairs: change(state.pairs) }))
		noteTray(store)
		schedulePush()
	}

	// The stored pair the page means.
	async function find(pairId: string): Promise<{ store: SyncStore; pair: ShellPair } | null> {
		const store = await currentStore()
		const pair = store?.get().pairs.find(entry => shellPairId(entry) === pairId)

		return store === null || pair === undefined ? null : { store, pair }
	}

	// A stored pair the engine holds, with its engine id.
	async function findHeld(pairId: string): Promise<{ store: SyncStore; pair: ShellPair; engineId: string } | null> {
		const found = await find(pairId)

		return found === null || found.pair.pairId === null ? null : { ...found, engineId: found.pair.pairId }
	}

	// A pair the engine holds, by its engine id.
	async function engineCall<K extends SyncOp>(
		pairId: string,
		op: K,
		args: (enginePairId: string) => NativeOpArgs<K>
	): Promise<NativeResult<K>> {
		const found = await findHeld(pairId)

		return found === null ? fail("pairNotFound") : supervisor.call(op, args(found.engineId))
	}

	function patchPair(store: SyncStore, pairId: string, patch: Partial<ShellPair>): Promise<void> {
		return updatePairs(store, pairs => pairs.map(pair => (shellPairId(pair) === pairId ? { ...pair, ...patch } : pair)))
	}

	async function rootContext(userId: string, store: SyncStore): Promise<LocalRootContext> {
		return {
			...(await deps.dialogs.rootContext(userId)),
			pairRoots: store.get().pairs.map(pair => pair.localRoot),
			mountPoints: await deps.dialogs.mountPoints(userId)
		}
	}

	async function evaluate(page: Page, pairId: string): Promise<Result<DesktopSyncPlan | null>> {
		const evaluated = await supervisor.call("evaluatePlan", { pairId })

		if (!evaluated.ok) {
			return evaluated
		}

		if (evaluated.value.status === "unconverged") {
			return { ok: true, value: null }
		}

		const { planId, summary } = evaluated.value
		const { passToken: _passToken, ...shown } = summary

		plans.set(planId, page.id)

		return { ok: true, value: { planId, summary: shown } }
	}

	async function resume(pairId: string): Promise<Result<null>> {
		const found = await findHeld(pairId)

		if (found === null) {
			return fail("pairNotFound")
		}

		// A migrated pair still preparing starts only through its dry run, verdict and guard, one at a time.
		if (found.pair.state === "preparing") {
			await patchPair(found.store, pairId, { paused: false })
			nextRound((await supervisor.user())?.userId ?? null, found.store, "pair resumed")

			return DONE
		}

		// A migrated pair started from its review gets the guard it would have started on.
		if (found.pair.review?.reason === "migrated") {
			const guarded = await supervisor.call("setMigratedGuard", { pairId: found.engineId })

			if (!guarded.ok) {
				return guarded
			}
		}

		const resumed = await supervisor.call("resume", { pairId: found.engineId })

		if (!resumed.ok) {
			return resumed
		}

		await patchPair(found.store, pairId, { paused: false, state: "active", review: null, legacyRules: null })

		return DONE
	}

	// A round now when the host runs for the current user, otherwise the host is started and its `ready` runs one.
	function nextRound(userId: string | null, store: SyncStore, reason: string): void {
		if (userId !== null && userId === hostUser && host.state === "running") {
			roundNow(userId, store)
		} else {
			supervisor.ensure(reason)
		}
	}

	function stopRounds(): void {
		clearTimeout(roundTimer)
		roundTimer = undefined
	}

	async function firstRunDeps(userId: string, store: SyncStore, scheduledEpoch = epoch): Promise<FirstRunDeps | null> {
		const user = await supervisor.user()

		if (user?.userId !== userId) {
			return null
		}

		return {
			call: (op, args) => supervisor.call(op, args, userId),
			addPair: (id, args) => addUnheld(userId, id, args),
			deferred: id => slow.has(id) || replacing.has(id),
			store: {
				...store,
				update: async change => {
					const next = await store.update(change)

					noteTray(store)
					schedulePush()

					return next
				}
			},
			now: deps.now,
			rootContext: async () => ({
				...(await deps.dialogs.rootContext(userId)),
				mountPoints: await deps.dialogs.mountPoints(userId)
			}),
			driveRoot: await deps.driveRoot(userId),
			listingRounds,
			starting: pairId => {
				if (scheduledEpoch === epoch) {
					firstPass = pairId
					endedWhileStarting.clear()
				}
			},
			log: deps.log
		}
	}

	async function addUnheld(userId: string, id: string, args: NativeOpArgs<"addPair">): Promise<NativeResult<"addPair">> {
		const requestId = randomUUID()

		adding.set(id, requestId)

		try {
			const added = await supervisor.call("addPair", { ...args, requestId }, userId, slow.has(id) ? PREPARE_TIMEOUT_MS : undefined)

			if (!added.ok && added.error.code === "timeout") {
				slow.add(id)
				cancelInHost(requestId)
			}

			return added
		} finally {
			adding.delete(id)
		}
	}

	// Adds the next slow pair beside the rounds. One that fails is tried again by a later round, which its being
	// attachable still brings.
	function addSlow(run: FirstRunDeps, userId: string, store: SyncStore, scheduled: number): void {
		const isSlow = (pair: ShellPair) => attachable(pair) && slow.has(shellPairId(pair)) && !replacing.has(shellPairId(pair))
		const pair = addingSlow !== null ? undefined : store.get().pairs.find(isSlow)

		if (pair === undefined) {
			return
		}

		const id = shellPairId(pair)

		addingSlow = pair.remoteRoot
		void attach(run, pair)
			.catch((error: unknown) => {
				deps.log.warn(`sync: adding a slow pair failed: ${errorCode(error)}`)
			})
			.then(() => {
				addingSlow = null

				if (store.get().pairs.some(entry => shellPairId(entry) === id && isSlow(entry))) {
					return
				}

				slow.delete(id)

				// Added or refused: it can move on.
				if (scheduled === epoch) {
					roundNow(userId, store)
				}
			})
	}

	// One round: every pair the engine does not hold is added, then (unless a migrated pair's first pass still runs)
	// the preparing pairs move on. Rounds repeat, backing off, while something waits, until the host stops or a
	// `ready` starts over.
	async function round(userId: string, store: SyncStore, scheduled: number): Promise<void> {
		if (scheduled !== epoch) {
			return
		}

		const run = await firstRunDeps(userId, store, scheduled)

		if (run === null) {
			return
		}

		try {
			await attachUnheld(run)
		} catch (error) {
			deps.log.warn(`sync: adding pairs failed: ${errorCode(error)}`)
		}

		let again = false

		if (firstPass === null) {
			try {
				const moved = await startPreparing(run)

				again = moved.waiting && moved.started === null

				// Its pass ended before the start returned: the next pair need not wait.
				if (moved.started !== null && scheduled === epoch && endedWhileStarting.has(moved.started)) {
					firstPass = null
					again = true
					roundTries = 0
				}
			} catch (error) {
				deps.log.warn(`sync: starting migrated pairs failed: ${errorCode(error)}`)
				again = true
			}
		}

		endedWhileStarting.clear()

		if (scheduled === epoch && (again || store.get().pairs.some(attachable))) {
			scheduleRound(userId, store, backoffDelay(roundTries++))
		}

		await settle(store, scheduled)

		if (scheduled === epoch) {
			addSlow(run, userId, store, scheduled)
		}
	}

	function scheduleRound(userId: string, store: SyncStore, delay: number): void {
		stopRounds()

		const scheduled = epoch

		roundTimer = setTimeout(() => {
			roundTimer = undefined
			void readyWork(() => round(userId, store, scheduled))
		}, delay)
	}

	// Now, and backing off from scratch.
	function roundNow(userId: string, store: SyncStore): void {
		roundTries = 0
		scheduleRound(userId, store, 0)
	}

	// The user paused or removed the pair whose first pass the others wait for.
	async function releaseFirstPass(engineId: string | null): Promise<void> {
		if (engineId === null || engineId !== firstPass) {
			return
		}

		firstPass = null

		const user = await supervisor.user()

		if (user !== null && user.userId === hostUser) {
			roundNow(user.userId, await deps.storeFor(user.userId))
		}
	}

	// The pair goes from the engine (one it no longer holds is gone already) and the store, where `replacement` takes its
	// place; its files stay on both sides.
	async function removeStored(found: { store: SyncStore; pair: ShellPair }, replacement?: ShellPair): Promise<Result<null>> {
		if (found.pair.pairId !== null) {
			const removed = await supervisor.call("removePair", { pairId: found.pair.pairId })

			if (!removed.ok && removed.error.code !== "pairNotFound") {
				return removed
			}
		}

		const pairId = shellPairId(found.pair)

		await updatePairs(found.store, pairs => [
			...pairs.filter(pair => shellPairId(pair) !== pairId),
			...(replacement === undefined ? [] : [replacement])
		])

		const requestId = adding.get(pairId)

		// Being added: the engine need not walk its directory to the end.
		if (requestId !== undefined) {
			cancelInHost(requestId)
		}

		activityLog.drop(pairId)
		supervisor.ensure("pair removed")
		await releaseFirstPass(found.pair.pairId)

		return DONE
	}

	// The record of a pair the user just set up, paused until it is started.
	function newShellPair({ localRoot, remoteRoot, mode, name }: NewShellPair): Omit<ShellPair, "pairId"> {
		return {
			name: name.trim(),
			localRoot,
			remoteRoot,
			mode,
			paused: true,
			state: "active",
			review: null,
			legacyUuid: null,
			legacyRules: null,
			notices: [],
			rootProblem: null,
			holds: [],
			wholeDriveConfirmed: false,
			info: [],
			createdAt: deps.now()
		}
	}

	// Records a pair the engine just added (in the place of the one with the bridge id `replaces`); unpausable is no pair.
	async function keepPaused(store: SyncStore, pairId: string, pair: NewShellPair, replaces?: string): Promise<Result<null>> {
		const paused = await supervisor.call("pause", { pairId })

		if (!paused.ok) {
			await supervisor.call("removePair", { pairId })

			return paused
		}

		await updatePairs(store, pairs => [
			...pairs.filter(entry => entry.pairId !== pairId && shellPairId(entry) !== replaces),
			{ pairId, ...newShellPair(pair) }
		])

		return DONE
	}

	// The page's own checked pair.
	function preparationOf(page: Page, preparationId: string): Preparation | null {
		const preparation = preparations.get(preparationId)

		return preparation?.pageId === page.id ? preparation : null
	}

	// Only to a running host: a stopped one took its checks with it, and must not start for this.
	function releaseInHost(preparationId: string): void {
		if (supervisor.state().state === "running") {
			void supervisor.call("releasePreparation", { preparationId })
		}
	}

	function cancelInHost(requestId: string): void {
		if (supervisor.state().state === "running") {
			void supervisor.call("cancelPrepare", { requestId })
		}
	}

	// The checked pair goes; its directory can be checked again without choosing it again.
	function dropPreparation(preparationId: string, preparation: Preparation): void {
		preparations.delete(preparationId)
		deps.tokens.renew(preparation.localRootId, preparation.localRoot)
	}

	// The host stopped, and every checked pair with it. A check under way fails with its call.
	function hostLost(): void {
		for (const [preparationId, preparation] of preparations) {
			dropPreparation(preparationId, preparation)
		}
	}

	// After the engine's pairs replaced the mirror's: pairs in review stay paused, the old client's pairs are imported
	// once, then the first round runs. Each step is retried on the next `ready` when it fails.
	async function afterReady(userId: string, store: SyncStore, firstPassDone: ReadonlySet<string>): Promise<void> {
		stopRounds()
		roundTries = 0
		listingRounds.clear()

		const run = await firstRunDeps(userId, store)

		if (run === null) {
			return
		}

		// A migrated pair that started before and has not completed a pass cleanly runs its pass first.
		firstPass =
			store
				.get()
				.pairs.find(
					pair =>
						pair.legacyUuid !== null &&
						pair.state === "active" &&
						!pair.paused &&
						pair.pairId !== null &&
						!firstPassDone.has(pair.pairId)
				)?.pairId ?? null

		const steps: [string, () => Promise<void>][] = [
			["holding pairs in review", () => holdReviewed(run)],
			[
				"importing the previous app's pairs",
				() =>
					applyLegacySync({
						...run,
						legacyIgnorer: deps.legacySync.ignorer,
						stash: { pending: () => deps.legacySync.pending(userId), consume: () => deps.legacySync.consume(userId) }
					})
			],
			[
				"keeping the previous app's sync state aside",
				async () => {
					if (store.get().legacyApplied) {
						await deps.legacySync.retire()
					}
				}
			]
		]

		for (const [what, step] of steps) {
			try {
				await step()
			} catch (error) {
				deps.log.warn(`sync: ${what} failed: ${errorCode(error)}`)
			}
		}

		noteTray(store)
		await round(userId, store, epoch)
	}

	function release(planId: string): void {
		plans.delete(planId)

		// A stopped host took its plans with it.
		if (supervisor.state().state === "running") {
			void supervisor.call("releasePlan", { planId })
		}
	}

	return {
		nativeEvent: async (message, userId) => {
			if (userId !== hostUser) {
				hostUser = userId
				runtime = []
				activityLog.clear()
			}

			const asked = session

			switch (message.t) {
				case "ready":
					return readyWork(async () => {
						const store = await deps.storeFor(userId)
						let lost = 0

						// A host told to stop may still have sent it: the session is gone from the vault before the sign-out.
						if (store === followed || (await supervisor.user())?.userId === userId) {
							follow(store, asked)
						}

						await store.update(state => {
							const { pairs, readd } = reconcileMirror(state.pairs, message.pairs, { reset: message.reset, now: deps.now() })

							lost = readd.length

							return JSON.stringify(pairs) === JSON.stringify(state.pairs) ? state : { ...state, pairs }
						})
						schedulePush()

						if (lost > 0) {
							deps.log.info(`sync: re-adding ${String(lost)} pairs the engine lost`)
						}

						epoch++
						await afterReady(userId, store, new Set(message.pairs.filter(pair => pair.firstPassCompleted).map(pair => pair.id)))
					})
				case "passEnded":
					if (message.pairId === firstPass) {
						firstPass = null
						roundNow(userId, await deps.storeFor(userId))
					} else {
						endedWhileStarting.add(message.pairId)
					}

					return
				case "overview":
					runtime = message.pairs
					schedulePush()

					return
				case "activity": {
					const entries = activityLog.append(
						message.entries.map(entry =>
							entry.detail === undefined ? entry : { ...entry, detail: stripVerbatimIn(entry.detail) }
						)
					)

					for (const page of pages.values()) {
						page.send(CHANNELS.syncActivity, entries)
					}

					return
				}
				case "prepareProgress": {
					const { requestId, entries } = message
					const page = checks.get(requestId)

					// Canceled before the host had it: it walks for nobody.
					if (page === undefined) {
						cancelInHost(requestId)
					} else {
						page.send(CHANNELS.syncPrepareProgress, { requestId, entries } satisfies DesktopSyncPrepareProgress)
					}

					return
				}
				case "aggregate":
					return
			}
		},
		hostChanged: state => {
			host = state

			if (state.state !== "running") {
				epoch++
				runtime = []
				plans.clear()
				hostLost()
				firstPass = null
				stopRounds()
			}

			if (state.state === "failed") {
				followUser().catch((error: unknown) => {
					deps.log.warn(`sync: the pairs were not read: ${errorCode(error)}`)
				})
			}

			schedulePush()
		},
		signedOut: () => {
			epoch++
			session++
			followed = null

			if (held) {
				held = false
				deps.onHeld(false)
			}

			if (toldPairs !== null) {
				toldPairs = null
				deps.onPairs(null)
			}

			firstPass = null
			stopRounds()
			hostUser = null
			runtime = []
			plans.clear()
			hostLost()
			slow.clear()
			activityLog.clear()
			schedulePush()
		},
		subscribe: (page, on) => {
			if (on) {
				pages.set(page.id, page)
				void overview().then(current => {
					page.send(CHANNELS.syncOverview, current)
				})
			} else {
				pages.delete(page.id)
			}

			supervisor.subscribe(pages.size > 0)
		},
		preparing: userId => [...preparations.values()].some(preparation => preparation.userId === userId),
		pageGone: pageId => {
			if (pages.delete(pageId)) {
				supervisor.subscribe(pages.size > 0)
			}

			for (const [planId, owner] of plans) {
				if (owner === pageId) {
					release(planId)
				}
			}

			for (const [requestId, page] of checks) {
				if (page.id === pageId) {
					checks.delete(requestId)
					cancelInHost(requestId)
				}
			}

			for (const [preparationId, preparation] of preparations) {
				if (preparation.pageId === pageId) {
					preparations.delete(preparationId)
					releaseInHost(preparationId)
				}
			}
		},
		overview,
		activity: (pairId, limit) => activityLog.list(pairId, limit),
		chooseLocalDirectory: async () => {
			const user = await supervisor.user()

			if (user === null) {
				return { status: "canceled" }
			}

			const store = await deps.storeFor(user.userId)

			return chooseLocalDirectory(deps.dialogs.showOpenDialog, () => rootContext(user.userId, store), deps.tokens)
		},
		preparePair: async (page, requestId, { localRootId, remoteRoot, mode, name }) => {
			const chosen = deps.tokens.peek(localRootId)

			if (chosen === null) {
				return fail("rootExpired")
			}

			checks.set(requestId, page)

			try {
				const user = await supervisor.user()

				if (user === null) {
					return fail("hostUnavailable")
				}

				const { userId } = user
				const store = await deps.storeFor(userId)
				// The directory may have changed since it was chosen.
				const inspected = await inspectLocalRoot(chosen, await rootContext(userId, store))

				if (inspected.problem !== null) {
					return fail("rootRefused", inspected.problem)
				}

				if (checks.get(requestId) !== page) {
					return fail("canceled")
				}

				const localRoot = inspected.path
				const prepared = await supervisor.call(
					"preparePair",
					{ requestId, localRoot, remoteRoot, mode },
					userId,
					PREPARE_TIMEOUT_MS
				)

				// A check takes as long as it takes: the directory need not be chosen again after it.
				deps.tokens.renew(localRootId, chosen)

				if (!prepared.ok) {
					return prepared
				}

				const { preparationId } = prepared.value

				// Canceled, or the page went, as it finished.
				if (checks.get(requestId) !== page) {
					releaseInHost(preparationId)

					return fail("canceled")
				}

				preparations.set(preparationId, { pageId: page.id, userId, localRootId, localRoot, remoteRoot, mode, name })

				return prepared
			} finally {
				if (checks.get(requestId) === page) {
					checks.delete(requestId)
				}
			}
		},
		cancelPrepare: (page, requestId) => {
			if (checks.get(requestId)?.id === page.id) {
				checks.delete(requestId)
				cancelInHost(requestId)
			}
		},
		preparationPage: async (page, preparationId, list, offset, limit) => {
			const preparation = preparationOf(page, preparationId)

			if (preparation === null) {
				return fail("preparationExpired")
			}

			const read = await supervisor.call("preparationPage", { preparationId, list, offset, limit }, preparation.userId)

			return read.ok
				? {
						ok: true,
						value: {
							...read.value,
							entries: read.value.entries.map(entry =>
								entry.detail === null ? entry : { ...entry, detail: stripVerbatimIn(entry.detail) }
							)
						}
					}
				: read
		},
		releasePreparation: (page, preparationId) => {
			const preparation = preparationOf(page, preparationId)

			if (preparation !== null) {
				dropPreparation(preparationId, preparation)
				releaseInHost(preparationId)
			}
		},
		confirmPair: async (page, preparationId) => {
			const preparation = preparationOf(page, preparationId)
			const user = await supervisor.user()

			if (preparation === null || user?.userId !== preparation.userId) {
				return fail("preparationExpired")
			}

			const store = await deps.storeFor(preparation.userId)
			// A mount, a pair or the directory itself may have changed since it was checked.
			const inspected = await inspectLocalRoot(preparation.localRoot, await rootContext(preparation.userId, store))

			if (inspected.problem !== null) {
				return fail("rootRefused", inspected.problem)
			}

			const confirmed = await supervisor.call("confirmPair", { preparationId }, preparation.userId)

			if (!confirmed.ok) {
				if (confirmed.error.code === "preparationExpired") {
					dropPreparation(preparationId, preparation)
					releaseInHost(preparationId)
				}

				return confirmed
			}

			const { pairId } = confirmed.value
			const kept = await keepPaused(store, pairId, preparation)

			if (preparations.get(preparationId) === preparation) {
				dropPreparation(preparationId, preparation)
				releaseInHost(preparationId)
			}

			if (!kept.ok) {
				return kept
			}

			deps.tokens.take(preparation.localRootId)

			const started = await resume(pairId)

			if (!started.ok) {
				deps.log.warn(`sync: a new pair was not started: ${started.error.code}`)
			}

			return { ok: true, value: { pairId, started: started.ok } }
		},
		startPair: resume,
		resumePair: resume,
		removePair: async pairId => {
			const found = await find(pairId)

			return found === null ? fail("pairNotFound") : removeStored(found)
		},
		// The engine refuses a second pair on the same local directory, so the old pair goes before the new one is added.
		// Everything that can be checked is checked first, so a refusal leaves the old pair as it was. Once it is gone
		// there is no rollback: it is not added again (a trashed directory restored later would have resumed it). The new pair
		// is recorded in its place before its directory is walked, so quitting meanwhile loses neither: the next round adds
		// it, paused in review.
		replaceRemoteRoot: async (pairId, remoteRoot) => {
			const user = await supervisor.user()

			if (user === null) {
				return fail("hostUnavailable")
			}

			const found = await findHeld(pairId)

			// Only a pair in sync whose cloud directory was deleted is replaced: one in review or still preparing would
			// lose its imported rules and review, and any other has a directory to sync with.
			if (
				found === null ||
				found.pair.state !== "active" ||
				user.userId !== hostUser ||
				runtime.find(pair => pair.id === found.engineId)?.halted !== "remoteRootDeleted"
			) {
				return fail("pairNotFound")
			}

			// A pair the engine does not hold yet (waiting for its directory, preparing) would be refused it later.
			const target = remoteRoot.toLowerCase()

			if (found.store.get().pairs.some(pair => shellPairId(pair) !== pairId && pair.remoteRoot.toLowerCase() === target)) {
				return fail("remoteRootInUse")
			}

			// Checked before anything is removed; the pair itself is left out of the overlap check, the others are not.
			const inspected = await inspectLocalRoot(found.pair.localRoot, {
				...(await rootContext(user.userId, found.store)),
				pairRoots: found.store
					.get()
					.pairs.filter(pair => shellPairId(pair) !== pairId)
					.map(pair => pair.localRoot)
			})

			if (inspected.problem !== null) {
				return fail("rootRefused", inspected.problem)
			}

			// The new cloud directory as the engine's add would check it: there, not in the trash, and no other pair's.
			const checked = await supervisor.call("checkReplacement", { pairId: found.engineId, remoteRoot })

			if (!checked.ok) {
				return checked
			}

			const { mode, name } = found.pair
			const pair: NewShellPair = { localRoot: inspected.path, remoteRoot, mode, name }
			const replacement: ShellPair = {
				pairId: null,
				...newShellPair(pair),
				state: "review",
				review: { reason: "baselineReset", findings: ["unconverged"], summary: null }
			}
			const id = shellPairId(replacement)

			replacing.add(id)

			try {
				const removed = await removeStored(found, replacement)

				if (!removed.ok) {
					return removed
				}

				const { name: _name, ...args } = pair
				const added = await supervisor.call("addPair", args, user.userId, PREPARE_TIMEOUT_MS)
				const drop = () => updatePairs(found.store, pairs => pairs.filter(entry => shellPairId(entry) !== id))

				if (!added.ok) {
					if (PASSING.has(added.error.code)) {
						nextRound(user.userId, found.store, "pair not added")
					} else {
						await drop()
					}

					return { ok: true, value: { status: "removed", error: added.error } }
				}

				const { pairId: addedId } = added.value

				// Removed while its directory was walked (the page was reloaded).
				if (!found.store.get().pairs.some(entry => shellPairId(entry) === id)) {
					await supervisor.call("removePair", { pairId: addedId })

					return { ok: true, value: { status: "removed", error: { code: "pairNotFound" } } }
				}

				const kept = await keepPaused(found.store, addedId, pair, id)

				if (!kept.ok) {
					await drop()

					return { ok: true, value: { status: "removed", error: kept.error } }
				}

				return { ok: true, value: { status: "added", pairId: addedId } }
			} finally {
				replacing.delete(id)
			}
		},
		pausePair: async pairId => {
			const found = await findHeld(pairId)

			if (found === null) {
				return fail("pairNotFound")
			}

			const paused = await supervisor.call("pause", { pairId: found.engineId })

			if (!paused.ok) {
				return paused
			}

			await patchPair(found.store, pairId, { paused: true })
			await releaseFirstPass(found.engineId)

			return DONE
		},
		setMode: async (pairId, mode, backlog) => {
			const found = await findHeld(pairId)

			if (found === null) {
				return fail("pairNotFound")
			}

			const leavingBackup = isBackup(found.pair.mode) && mode !== found.pair.mode

			// What the backup kept from the destination must be decided, never defaulted.
			if (leavingBackup && backlog === null) {
				return fail("modeConflict")
			}

			const changed = await supervisor.call("setMode", {
				pairId: found.engineId,
				mode,
				backlog: leavingBackup ? backlog : null
			})

			if (!changed.ok) {
				return changed
			}

			await patchPair(found.store, pairId, { mode })

			const pass = await supervisor.call("requestPass", { pairId: found.engineId })

			return pass.ok ? DONE : pass
		},
		renamePair: async (pairId, name) => {
			const found = await find(pairId)

			if (found === null) {
				return fail("pairNotFound")
			}

			await patchPair(found.store, pairId, { name: name.trim() })

			return DONE
		},
		syncNow: async pairId => {
			const found = await findHeld(pairId)

			// A preparing pair's first pass is started by its round, never by the page.
			return found === null || found.pair.state === "preparing"
				? fail("pairNotFound")
				: supervisor.call("requestPass", { pairId: found.engineId })
		},
		plan: async (page, pairId) => {
			const found = await findHeld(pairId)

			return found === null ? fail("pairNotFound") : evaluate(page, found.engineId)
		},
		planPage: async (planId, list, offset, limit) => {
			const page = await supervisor.call("planPage", { planId, list, offset, limit })

			return page.ok && page.value.list === "unsyncable"
				? { ok: true, value: { ...page.value, entries: page.value.entries.map(plainUnsyncable) } }
				: page
		},
		releasePlan: async planId => {
			if (plans.has(planId)) {
				release(planId)
			}
		},
		conflicts: (pairId, offset, limit) => engineCall(pairId, "conflicts", id => ({ pairId: id, offset, limit })),
		resolveConflict: (pairId, relPath, resolution) =>
			engineCall(pairId, "resolveConflict", id => ({ pairId: id, relPath, resolution })),
		// The paths are read up front, so conflicts recorded while the run goes on are left alone and a path that
		// failed is never tried again. Then in batches, each well inside the host's call timeout.
		resolveConflicts: async (pairId, resolution, count) => {
			const found = await findHeld(pairId)

			if (found === null) {
				return fail("pairNotFound")
			}

			const relPaths = new Set<string>()
			let offset = 0

			while (relPaths.size < count) {
				const page = await supervisor.call("conflicts", {
					pairId: found.engineId,
					offset,
					limit: Math.min(CONFLICT_PAGE, count - relPaths.size)
				})

				if (!page.ok) {
					return page
				}

				if (page.value.entries.length === 0) {
					break
				}

				offset += page.value.entries.length

				for (const entry of page.value.entries) {
					relPaths.add(entry.relPath)
				}
			}

			const listed = [...relPaths]
			const done = { resolved: 0, failed: 0 }

			for (let at = 0; at < listed.length; at += RESOLVE_BATCH) {
				const batch = await supervisor.call("resolveConflicts", {
					pairId: found.engineId,
					resolution,
					relPaths: listed.slice(at, at + RESOLVE_BATCH)
				})

				if (!batch.ok) {
					return batch
				}

				done.resolved += batch.value.resolved
				done.failed += batch.value.failed
			}

			return { ok: true, value: done }
		},
		heldDeletions: pairId => engineCall(pairId, "heldDeletions", id => ({ pairId: id })),
		approveDeletions: (pairId, passToken) => engineCall(pairId, "approveDeletions", id => ({ pairId: id, passToken })),
		restoreDeletions: (pairId, passToken) => engineCall(pairId, "restoreDeletions", id => ({ pairId: id, passToken })),
		retryPath: (pairId, relPath) => engineCall(pairId, "retryPath", id => ({ pairId: id, relPath })),
		retryAll: async pairId => {
			const done = await engineCall(pairId, "retryAll", id => ({ pairId: id }))

			// The host told of the retry before it answered: the pages hear of it now, ahead of this answer, not a
			// throttle's wait later, so Retry all stays busy from the click to the end of its pass. Should the push fail,
			// the throttled one the host's message scheduled still follows.
			if (done.ok && pages.size > 0) {
				await pushOverview().catch(() => undefined)
			}

			return done
		},
		problems: async (pairId, offset, limit) => {
			const found = await engineCall(pairId, "problems", id => ({ pairId: id, offset, limit }))

			return found.ok ? { ok: true, value: { ...found.value, entries: found.value.entries.map(plainProblem) } } : found
		},
		unsyncablePaths: async (pairId, offset, limit) => {
			const found = await engineCall(pairId, "unsyncablePaths", id => ({ pairId: id, offset, limit }))

			return found.ok && found.value !== null
				? { ok: true, value: { ...found.value, entries: found.value.entries.map(plainUnsyncable) } }
				: found
		},
		skippedSymlinks: (pairId, offset, limit) => engineCall(pairId, "skippedSymlinks", id => ({ pairId: id, offset, limit })),
		ignoredPaths: (pairId, offset, limit) => engineCall(pairId, "ignoredPaths", id => ({ pairId: id, offset, limit })),
		userIgnore: async () => {
			const [text, defaults] = await Promise.all([supervisor.call("userIgnore", {}), supervisor.call("defaultIgnore", {})])

			if (!text.ok) {
				return text
			}

			return defaults.ok ? { ok: true, value: { text: text.value, defaults: defaults.value } } : defaults
		},
		setUserIgnore: text => supervisor.call("setUserIgnore", { text }),
		reveal: async (pairId, target) => {
			const found = await find(pairId)

			if (found === null) {
				return fail("pairNotFound")
			}

			// The engine may spell a Windows root verbatim (\\?\C:\…), which Explorer does not open as a plain folder.
			const root = stripVerbatim(found.pair.localRoot)
			const directory = target === "root" ? root : path.join(root, BIN_DIR)

			// openPath answers with an error message, "" on success.
			if ((await deps.shell.openPath(directory)) === "") {
				return DONE
			}

			if ((await realDirectory(root)) === null) {
				return fail("localRootMissing")
			}

			// The engine creates the bin with the first item it moves there.
			return fail(target === "bin" && (await isMissing(directory)) ? "binMissing" : "unknown")
		},
		// A pair kept only to tell the user the engine refused it goes with its notice.
		dismissNotice: async (pairId, notice) => {
			const found = await find(pairId)

			if (found === null || !found.pair.notices.includes(notice)) {
				return
			}

			await updatePairs(found.store, pairs => pairs.filter(pair => shellPairId(pair) !== pairId))
			activityLog.drop(pairId)
			supervisor.ensure("pair removed")
		},
		holdAction: async (pairId, action) => {
			const found = await find(pairId)
			const user = await supervisor.user()

			if (found === null || user === null) {
				return fail("pairNotFound")
			}

			if (action === "startAnyway") {
				if (!found.pair.holds.includes("driveRoot")) {
					return fail("pairNotFound")
				}

				// Another pair added since the hold was shown would make the engine refuse the start.
				await patchPair(
					found.store,
					pairId,
					wholeDriveOverlaps(found.store.get().pairs, pairId)
						? wholeDriveRefusal(found.pair)
						: { holds: found.pair.holds.filter(hold => hold !== "driveRoot"), wholeDriveConfirmed: true }
				)
			}

			nextRound(user.userId, found.store, "pair held")

			return DONE
		},
		dismissInfo: async (pairId, notice) => {
			const found = await find(pairId)

			if (found?.pair.info.includes(notice) === true) {
				await patchPair(found.store, pairId, { info: found.pair.info.filter(entry => entry !== notice) })
			}
		},
		dismissImportNote: async () => {
			const store = await currentStore()

			if (store !== null && store.get().importNote !== null) {
				await store.update(state => ({ ...state, importNote: null }))
				schedulePush()
			}
		},
		retryHost: () => {
			supervisor.retry()
		}
	}
}
