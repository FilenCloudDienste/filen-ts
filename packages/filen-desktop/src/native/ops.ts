import type {
	ConflictReason,
	ConflictResolution,
	DeleteGuardState,
	JsSyncPairPreparation,
	JsSyncPlan,
	ManagedAbortController,
	SyncPairInfo,
	SyncPassReport,
	SyncPairSurvey
} from "@filen/sdk-rs"
import type { DesktopSyncMode, DesktopSyncPlanPage, DesktopSyncResolution } from "@filen/shared/desktop"
import type { NativeOpArgs, NativeOpResult, NativePair, SyncOp } from "../shared/nativeProtocol.ts"
import { modeName, type NativeSdk, type SyncEngine, syncMode } from "./addon.ts"
import type { Convergence } from "./convergence.ts"
import { classify, clip, HostError, invalidIgnore } from "./errors.ts"
import { checkPlan } from "./planCheck.ts"
import {
	heldReason,
	isIssue,
	isSymlink,
	keptPage,
	listedSplit,
	planPage,
	type PlanRegistry,
	reportSplit,
	toAction,
	toConflict,
	toIgnored,
	toProblem,
	toScanGap,
	toSkippedSymlink,
	toSummary,
	toUnsyncable,
	truncatedUnsyncable,
	type UnsyncableSplit
} from "./plans.ts"
import { boundedCount, confirmable, createPreparationRegistry, type Preparation, preparationPage, toSurvey } from "./preparations.ts"
import type { RuntimeFeed } from "./reducer.ts"
import { remoteRootRefusal, type RootClient } from "./rootCheck.ts"

// How long a dry run (or awaitConverged) waits for the cache to converge on the pair's remote root: well inside main's
// call timeout, which also has to cover the plan itself.
export const CONVERGENCE_TIMEOUT_MS = 60_000

export interface OpsContext {
	sdk: NativeSdk
	engine: SyncEngine
	// The session's client: checks a replacement cloud directory before its pair is removed.
	client: RootClient
	feed: RuntimeFeed
	plans: PlanRegistry
	// How far the check of a new pair has got.
	onPrepareProgress(requestId: string, entries: number): void
	convergence: Convergence
	// Aborted on shutdown.
	signal: AbortSignal
	convergenceTimeoutMs?: number
	log: { info(message: string): void; warn(message: string): void }
}

export type OpHandlers = { [K in SyncOp]: (args: NativeOpArgs<K>) => Promise<NativeOpResult<K>> }

export interface HostEngine {
	ops: OpHandlers
	// Reads the pairs back from the engine; every change to them goes through here.
	refreshPairs(): Promise<SyncPairInfo[]>
	// Pauses the pairs main holds back (by remote root, which no two pairs share), then starts a watch for every listed pair that runs and has none, a
	// failure reported per pair; resolves with the pairs.
	watchAll(holdRemotes: readonly string[], onError: (error: unknown) => void): Promise<SyncPairInfo[]>
	// A watch ended (stopped, or its pair removed).
	watchEnded(pairId: bigint): void
	// A pass ended, with its report (none for a pass that failed): counts the conflicts it may have recorded or ended,
	// and lifts the migrated guard once it is no longer needed.
	passEnded(pairId: bigint, report: SyncPassReport | null): Promise<void>
}

// The guard a migrated pair runs on (setMigratedGuard): every deletion held.
const MIGRATED_GUARD = { floor: 0n, ratio: 0 }
// The engine's guard for a new pair, which a migrated one gets back.
const DEFAULT_GUARD = { floor: 10n, ratio: 0.5 }

function isMigratedGuard(guard: DeleteGuardState | undefined): boolean {
	return guard?.tag === "Limited" && guard.inner.floor === MIGRATED_GUARD.floor && guard.inner.ratio === MIGRATED_GUARD.ratio
}

// Whether a pass left nothing behind: it ran whole and held no deletion.
function settled(report: SyncPassReport): boolean {
	return (
		report.heldDeletions === 0n &&
		report.passFailure === undefined &&
		report.refused === undefined &&
		!report.paused &&
		report.interrupted === 0n
	)
}

export function toNativePair(sdk: NativeSdk, info: SyncPairInfo): NativePair {
	return {
		id: info.id.toString(),
		localRoot: info.localRoot,
		remoteRoot: info.remoteRoot,
		mode: modeName(sdk, info.mode),
		paused: info.paused,
		firstPassCompleted: info.firstPassCompleted
	}
}

function conflictResolution(sdk: NativeSdk, resolution: DesktopSyncResolution): ConflictResolution {
	return resolution === "keepLocal"
		? sdk.ConflictResolution.KeepLocal
		: resolution === "keepRemote"
			? sdk.ConflictResolution.KeepRemote
			: sdk.ConflictResolution.KeepBoth
}

function resolutionName(sdk: NativeSdk, resolution: ConflictResolution): DesktopSyncResolution {
	return resolution === sdk.ConflictResolution.KeepLocal
		? "keepLocal"
		: resolution === sdk.ConflictResolution.KeepRemote
			? "keepRemote"
			: "keepBoth"
}

const NO_HELD = { passToken: null, reason: null, total: 0, entries: [], gaps: [], gapsTotal: 0 }

// One handler per protocol op. Pair ids arrive as validated decimal strings and become the engine's bigints here; a
// pair the engine does not list is `pairNotFound` before any engine call.
export function createHostEngine(ctx: OpsContext): HostEngine {
	const { sdk, engine, feed, plans } = ctx
	// The pairs with a watch this process started; the engine owns the watches themselves.
	const watched = new Set<string>()
	// Per pair, the latest conflict count asked for: a count that resolves after a later one was asked for is stale.
	const conflictReads = new Map<string, number>()
	let conflictRead = 0
	// Per pair, the conflicts last counted: a pass can end a held one, but only a count tells.
	const conflictTotals = new Map<string, number>()
	let defaults: string[] | null = null
	const preparations = createPreparationRegistry()
	// The checks under way, by the page's request id.
	const preparing = new Map<string, ManagedAbortController>()
	// Per conflict reason, the resolutions that can clear it: fixed for the addon, so asked for once per reason.
	const allowed = new Map<ConflictReason, DesktopSyncResolution[]>()
	// Per pair, the Retry all under way: one asked for meanwhile (another window, a script) joins it, so no two wait for
	// their passes over each other.
	const retries = new Map<string, Promise<null>>()

	function resolutionsFor(reason: ConflictReason): DesktopSyncResolution[] {
		let names = allowed.get(reason)

		if (names === undefined) {
			names = engine.conflictResolutions(reason).map(resolution => resolutionName(sdk, resolution))
			allowed.set(reason, names)
		}

		return names
	}

	// The conflicts the engine holds for the pair, counted from the baseline (an index seek, no network). Asked for
	// once per pair, then only after what can change it: a pass that may have recorded or ended one, or a resolution.
	async function countConflicts(id: bigint): Promise<void> {
		const key = id.toString()
		const read = ++conflictRead

		conflictReads.set(key, read)

		try {
			const { total } = await engine.listConflicts(id, 0n, 0n)

			if (conflictReads.get(key) === read) {
				conflictTotals.set(key, Number(total))
				feed.conflicts(key, Number(total))
			}
		} catch (error) {
			const failure = classify(sdk, error)

			ctx.log.warn(`sync: conflicts not counted: ${failure === "unauthenticated" ? failure : failure.code}`)
		}
	}

	async function refreshPairs(): Promise<SyncPairInfo[]> {
		const infos = await engine.listPairs()

		feed.setPairs(infos)
		await Promise.all(infos.filter(info => !conflictReads.has(info.id.toString())).map(info => countConflicts(info.id)))

		return infos
	}

	async function restoreGuard(pairId: bigint, report: SyncPassReport | null): Promise<void> {
		const key = pairId.toString()

		if (report === null || !settled(report) || !isMigratedGuard(feed.pair(key)?.deleteGuard)) {
			return
		}

		const info = (await refreshPairs()).find(entry => entry.id === pairId)

		if (info?.firstPassCompleted === true && isMigratedGuard(info.deleteGuard)) {
			await engine.setDeleteGuard(pairId, DEFAULT_GUARD.floor, DEFAULT_GUARD.ratio)
			await refreshPairs()
			ctx.log.info(`sync: pair ${key} synced cleanly; its deletions are guarded as usual again`)
		}
	}

	// A report lists the first 1000 unsyncable paths and counts them all; the engine has no way to read the rest of a
	// pass's. Only when the Issues tab pages past the report's list are they read, from one dry run (`pagers`, kept in the
	// plan registry until the next pass or its TTL).
	const pagers = new Map<string, Promise<string | null>>()

	function warnUnread(error: unknown): void {
		const failure = classify(sdk, error)

		ctx.log.warn(`sync: unsyncable paths past the report not read: ${failure === "unauthenticated" ? failure : failure.code}`)
	}

	function dropPager(key: string): void {
		const pager = pagers.get(key)

		if (pager !== undefined) {
			pagers.delete(key)
			void pager.then(planId => {
				if (planId !== null) {
					plans.release(planId)
				}
			})
		}
	}

	// The dry run the pages past the last report's list read, run when first asked for since the pass.
	async function pagerPlan(key: string, id: bigint): Promise<JsSyncPlan | null> {
		const known = pagers.get(key)
		const planId = known === undefined ? null : await known
		const plan = planId === null ? null : plans.get(planId)

		if (plan !== null) {
			return plan
		}

		// Expired, failed, or none yet; another page may have started one meanwhile.
		if (known !== undefined && pagers.get(key) === known) {
			pagers.delete(key)
		}

		let pager = pagers.get(key)

		if (pager === undefined) {
			pager = engine.planPair(id).then(
				read => plans.put(read),
				(error: unknown) => {
					warnUnread(error)

					return null
				}
			)
			pagers.set(key, pager)
		}

		const read = await pager

		if (read === null) {
			if (pagers.get(key) === pager) {
				pagers.delete(key)
			}

			return null
		}

		return plans.get(read)
	}

	// Checks a new pair's directory; a refused one throws.
	async function prepare(
		localRoot: string,
		remoteRoot: string,
		mode: DesktopSyncMode,
		controller: ManagedAbortController,
		// Told how far the walk has got.
		requestId?: string
	): Promise<{ handle: JsSyncPairPreparation; token: string; survey: SyncPairSurvey }> {
		const handle = await engine.preparePair(
			{ localRoot, remoteRoot, mode: syncMode(sdk, mode) },
			requestId === undefined
				? undefined
				: {
						onProgress: progress => {
							ctx.onPrepareProgress(requestId, boundedCount(progress.entries))
						}
					},
			{ abortSignal: controller.signal(), pauseSignal: undefined, interactive: undefined }
		)

		try {
			const survey = handle.summary()

			return { handle, token: confirmable(sdk, survey), survey }
		} catch (error) {
			handle.release()

			throw error
		}
	}

	// A check stopped for no other reason than its abort (or the engine closing).
	function isCanceled(error: unknown): boolean {
		if (!sdk.FilenSdkError.hasInner(error)) {
			return false
		}

		const inner = sdk.FilenSdkError.getInner(error)

		return inner.kind() === sdk.ErrorKind.Cancelled && inner.syncRefusal() === undefined
	}

	function prepared(preparationId: string): Preparation {
		const preparation = preparations.get(preparationId)

		if (preparation === null) {
			throw new HostError({ code: "preparationExpired" })
		}

		return preparation
	}

	// The pair `token` adds. One it added already (a confirmation main stopped waiting for) is that pair.
	async function confirm(token: string): Promise<bigint> {
		try {
			return await engine.confirmPair(token)
		} catch (error) {
			const refusal = sdk.FilenSdkError.hasInner(error) ? sdk.FilenSdkError.getInner(error).syncRefusal() : undefined

			if (refusal?.tag === "PreparationUsed") {
				return refusal.inner.pair
			}

			throw error
		}
	}

	function isStale(error: unknown): boolean {
		return sdk.FilenSdkError.hasInner(error) && sdk.FilenSdkError.getInner(error).kind() === sdk.ErrorKind.StaleState
	}

	// One of the unsyncable lists from the last report (null before one): the list's total, and the dry run's page when
	// the page runs past what the report lists, which falls back to the report's entries when no dry run reads it.
	async function unsyncableRead(
		pairId: string,
		list: keyof UnsyncableSplit,
		offset: number,
		limit: number
	): Promise<{ report: SyncPassReport; total: number; page: DesktopSyncPlanPage | null } | null> {
		const { id } = held(pairId)
		const report = await engine.lastReport(id)

		if (report === undefined) {
			return null
		}

		const total = reportSplit(report)[list]

		if (!truncatedUnsyncable(report) || offset + limit <= listedSplit(report)[list]) {
			return { report, total, page: null }
		}

		const plan = await pagerPlan(pairId, id)

		return { report, total, page: plan === null ? null : planPage(sdk, plan, list, offset, limit) }
	}

	function held(pairId: string): { id: bigint; info: SyncPairInfo } {
		const info = feed.pair(pairId)

		if (info === undefined) {
			throw new HostError({ code: "pairNotFound", pairId })
		}

		return { id: info.id, info }
	}

	// Whether the engine has the pair paused now; false when it cannot say.
	async function pausedNow(id: bigint): Promise<boolean> {
		try {
			return (await engine.listPairs()).some(info => info.id === id && info.paused)
		} catch {
			return false
		}
	}

	// Clears every failure streak of the pair and asks for a pass, which the pages follow to its end.
	async function retryAll(pairId: string): Promise<null> {
		const { id, info } = held(pairId)
		// The pages show the retry from the click on, before the engine names the pass that serves it.
		const retryId = watched.has(pairId) && !info.paused ? feed.retryAsked(pairId) : null
		let cleared = false

		try {
			await engine.retryAll(id)
			cleared = true
			// Every problem is marked for retry.
			feed.problemsChanged(pairId)

			// A pause can land while the failures are cleared, and its pair list ends the wait: the engine refuses a
			// paused pair's request, and the pass after the resume serves the retry.
			if (retryId !== null && feed.pair(pairId)?.paused !== true) {
				feed.retryPass(pairId, retryId, await engine.requestPass(id))
			}
		} catch (error) {
			if (retryId !== null) {
				feed.retryPass(pairId, retryId, null)
			}

			// The pause landed after the feed's pair list was read, so the engine refused the request.
			if (cleared && (await pausedNow(id))) {
				return null
			}

			throw error
		}

		return null
	}

	async function watch(id: bigint): Promise<void> {
		await engine.watchPair(id, undefined)
		watched.add(id.toString())
	}

	function converged(info: SyncPairInfo): Promise<boolean> {
		return ctx.convergence.awaitConverged(info.remoteRoot, ctx.convergenceTimeoutMs ?? CONVERGENCE_TIMEOUT_MS, ctx.signal)
	}

	async function changed(): Promise<null> {
		await refreshPairs()

		return null
	}

	const ops: OpHandlers = {
		listPairs: async () => (await refreshPairs()).map(info => toNativePair(sdk, info)),
		preparePair: async ({ requestId, localRoot, remoteRoot, mode }) => {
			const controller = new sdk.ManagedAbortController()

			preparing.set(requestId, controller)

			try {
				const { handle, token, survey } = await prepare(localRoot, remoteRoot, mode, controller, requestId)

				// Confirming would hand back a pair there already is.
				if (survey.existingPairId !== undefined) {
					handle.release()

					throw new HostError({ code: "localRootInUse", pairId: survey.existingPairId.toString() })
				}

				return { preparationId: preparations.put({ handle, token }), survey: toSurvey(survey) }
			} catch (error) {
				throw isCanceled(error) ? new HostError({ code: "canceled" }) : error
			} finally {
				preparing.delete(requestId)
			}
		},
		cancelPrepare: async ({ requestId }) => {
			preparing.get(requestId)?.abort()

			return null
		},
		preparationPage: async ({ preparationId, list, offset, limit }) =>
			preparationPage(prepared(preparationId).handle, list, offset, limit),
		releasePreparation: async ({ preparationId }) => {
			preparations.release(preparationId)

			return null
		},
		confirmPair: async ({ preparationId }) => {
			const id = await confirm(prepared(preparationId).token)

			await refreshPairs()

			return { pairId: id.toString() }
		},
		addPair: async ({ requestId, localRoot, remoteRoot, mode }) => {
			const controller = new sdk.ManagedAbortController()

			if (requestId !== undefined) {
				preparing.set(requestId, controller)
			}

			try {
				const { handle, token } = await prepare(localRoot, remoteRoot, mode, controller)

				handle.release()

				// Canceled as the walk ended: nothing is added.
				if (controller.signal().aborted()) {
					throw new HostError({ code: "canceled" })
				}

				const id = await confirm(token)

				await refreshPairs()

				return { pairId: id.toString() }
			} catch (error) {
				throw isCanceled(error) ? new HostError({ code: "canceled" }) : error
			} finally {
				if (requestId !== undefined) {
					preparing.delete(requestId)
				}
			}
		},
		removePair: async ({ pairId }) => {
			const { id, info } = held(pairId)

			await engine.removePair(id)
			watched.delete(pairId)
			conflictReads.delete(pairId)
			conflictTotals.delete(pairId)
			dropPager(pairId)
			ctx.convergence.forget(info.remoteRoot)

			return changed()
		},
		checkReplacement: async ({ pairId, remoteRoot }) => {
			held(pairId)

			const others = (await engine.listPairs()).filter(info => info.id.toString() !== pairId).map(info => info.remoteRoot)
			const refused = await remoteRootRefusal(ctx.client, remoteRoot, others)

			if (refused !== null) {
				throw new HostError({ code: refused })
			}

			return null
		},
		pause: async ({ pairId }) => {
			await engine.pausePair(held(pairId).id, undefined)

			return changed()
		},
		// A pair paused when the engine opened has no watch; resuming starts one, whose first pass runs at once.
		resume: async ({ pairId }) => {
			const { id } = held(pairId)

			feed.resumed(pairId)
			await engine.resumePair(id)

			if (!watched.has(pairId)) {
				await watch(id)
			}

			return changed()
		},
		setMode: async ({ pairId, mode, backlog }) => {
			await engine.reconfigurePair(
				held(pairId).id,
				syncMode(sdk, mode),
				backlog === "adoptDestination" ? sdk.Backlog.AdoptDestination : sdk.Backlog.Propagate
			)
			// What the old mode met may no longer be a problem, and no pass says so until one runs.
			feed.problemsChanged(pairId)

			return changed()
		},
		// A paused pair gets its pass when it resumes.
		requestPass: async ({ pairId }) => {
			const { id, info } = held(pairId)

			if (info.paused) {
				return null
			}

			if (watched.has(pairId)) {
				await engine.requestPass(id)
			} else {
				await watch(id)
			}

			return null
		},
		awaitConverged: async ({ pairId }) => converged(held(pairId).info),
		evaluatePlan: async ({ pairId, check }) => {
			const { id, info } = held(pairId)

			if (!(await converged(info))) {
				return { status: "unconverged" }
			}

			let plan

			try {
				plan = await engine.planPair(id)
			} catch (error) {
				// The listing started over since: not ready yet.
				if (isStale(error)) {
					return { status: "unconverged" }
				}

				throw error
			}

			const planId = plans.put(plan)

			return {
				status: "ok",
				planId,
				summary: toSummary(sdk, plan),
				check: check === true ? checkPlan(sdk, plan) : null
			}
		},
		planPage: async ({ planId, list, offset, limit }) => {
			const plan = plans.get(planId)

			if (plan === null) {
				throw new HostError({ code: "planExpired" })
			}

			return planPage(sdk, plan, list, offset, limit)
		},
		releasePlan: async ({ planId }) => {
			plans.release(planId)

			return null
		},
		conflicts: async ({ pairId, offset, limit }) => {
			const page = await engine.listConflicts(held(pairId).id, BigInt(offset), BigInt(limit))

			return {
				total: Number(page.total),
				entries: page.conflicts.map(conflict => ({ ...toConflict(sdk, conflict), resolutions: resolutionsFor(conflict.reason) }))
			}
		},
		resolveConflict: async ({ pairId, relPath, resolution }) => {
			const { id } = held(pairId)
			const { quarantined, keptAs } = await engine.resolveConflict(id, relPath, conflictResolution(sdk, resolution))

			// The resolution re-anchors the row at once, so the count drops now, not at the next pass.
			await countConflicts(id)

			return { quarantined: quarantined === undefined ? null : clip(quarantined), keptAs: keptAs === undefined ? null : clip(keptAs) }
		},
		// One at a time: the engine resolves a path at a time, each waiting for a scan in progress. The count is read
		// once for the batch.
		resolveConflicts: async ({ pairId, resolution, relPaths }) => {
			const { id } = held(pairId)
			const chosen = conflictResolution(sdk, resolution)
			let resolved = 0
			let failed = 0

			try {
				for (const relPath of relPaths) {
					if (ctx.signal.aborted) {
						break
					}

					try {
						await engine.resolveConflict(id, relPath, chosen)
						resolved++
					} catch (error) {
						const failure = classify(sdk, error)

						if (failure === "unauthenticated") {
							throw error
						}

						failed++
						ctx.log.warn(`sync: conflict not resolved: ${failure.code}`)
					}
				}
			} finally {
				await countConflicts(id)
			}

			return { resolved, failed }
		},
		// What the last pass this process saw held back; nothing before one ran.
		heldDeletions: async ({ pairId }) => {
			const report = await engine.lastReport(held(pairId).id)

			return report === undefined
				? NO_HELD
				: {
						passToken: report.deletionToken ?? null,
						reason: heldReason(report.guard),
						total: Number(report.heldTotal),
						entries: report.held.map(action => toAction(sdk, action)),
						gaps: report.scanGaps.map(toScanGap),
						gapsTotal: Number(report.scanGapsTotal)
					}
		},
		// The approval only covers the next pass, so one runs now; a paused pair's waits for the resume.
		approveDeletions: async ({ pairId, passToken }) => {
			const { id } = held(pairId)

			feed.heldDecided(pairId)
			await engine.approveDeletions(id, passToken)

			return ops.requestPass({ pairId })
		},
		// Like an approval: the restore is the next pass's, which runs now unless the pair is paused.
		restoreDeletions: async ({ pairId, passToken }) => {
			const { id } = held(pairId)

			feed.heldDecided(pairId)
			await engine.restoreDeletions(id, passToken)

			return ops.requestPass({ pairId })
		},
		retryPath: async ({ pairId, relPath }) => {
			const { id, info } = held(pairId)

			await engine.retryPath(id, relPath)
			// The problem is marked for retry.
			feed.problemsChanged(pairId)

			// The engine runs no pass for it: without one the path waits for the next change or the safety net.
			if (watched.has(pairId) && !info.paused) {
				await engine.requestPass(id)
			}

			return null
		},
		retryAll: ({ pairId }) => {
			let retry = retries.get(pairId)

			if (retry === undefined) {
				retry = retryAll(pairId).finally(() => {
					retries.delete(pairId)
				})
				retries.set(pairId, retry)
			}

			return retry
		},
		problems: async ({ pairId, offset, limit }) => {
			const page = await engine.listProblems(held(pairId).id, undefined, BigInt(offset), BigInt(limit))

			return {
				total: Number(page.total),
				more: page.more,
				revision: page.revision.toString(),
				entries: page.problems.map(known => toProblem(sdk, known))
			}
		},
		// A page the report lists is read from it; past it, from a dry run (see `pagers`).
		unsyncablePaths: async ({ pairId, offset, limit }) => {
			const read = await unsyncableRead(pairId, "unsyncable", offset, limit)

			if (read === null) {
				return null
			}

			const { report, total, page } = read

			return page?.list === "unsyncable"
				? { total, entries: page.entries }
				: { total, entries: keptPage(report.unsyncable, isIssue, offset, limit).map(toUnsyncable) }
		},
		skippedSymlinks: async ({ pairId, offset, limit }) => {
			const read = await unsyncableRead(pairId, "skippedSymlinks", offset, limit)

			if (read === null) {
				return null
			}

			const { report, total, page } = read

			return page?.list === "skippedSymlinks"
				? { total, entries: page.entries }
				: { total, entries: keptPage(report.unsyncable, isSymlink, offset, limit).map(toSkippedSymlink) }
		},
		setMigratedGuard: async ({ pairId }) => {
			await engine.setDeleteGuard(held(pairId).id, MIGRATED_GUARD.floor, MIGRATED_GUARD.ratio)

			return changed()
		},
		// From the last pass's report, which keeps the first 1000.
		ignoredPaths: async ({ pairId, offset, limit }) => {
			const report = await engine.lastReport(held(pairId).id)

			return report === undefined
				? { total: 0, entries: [] }
				: { total: Number(report.ignoredTotal), entries: report.ignored.slice(offset, offset + limit).map(toIgnored) }
		},
		userIgnore: async () => engine.userIgnore(),
		setUserIgnore: async ({ text }) => {
			try {
				await engine.setUserIgnore(text)
			} catch (error) {
				const refused = invalidIgnore(classify(sdk, error))

				throw refused === null ? error : new HostError(refused)
			}

			return null
		},
		defaultIgnore: async () => {
			defaults ??= sdk.defaultSyncIgnorePatterns().map(clip)

			return defaults
		}
	}

	return {
		ops,
		refreshPairs,
		watchAll: async (holdRemotes, onError) => {
			const hold = new Set(holdRemotes.map(root => root.toLowerCase()))
			let infos = await refreshPairs()
			const unpaused = infos.filter(info => !info.paused && hold.has(info.remoteRoot.toLowerCase()))

			// A crash between adding such a pair and pausing it left it running; its first pass waits for main.
			if (unpaused.length > 0) {
				await Promise.all(unpaused.map(info => engine.pausePair(info.id, undefined)))
				infos = await refreshPairs()
			}

			await Promise.all(
				infos.filter(info => !info.paused && !watched.has(info.id.toString())).map(info => watch(info.id).catch(onError))
			)

			return infos
		},
		watchEnded: pairId => {
			watched.delete(pairId.toString())
		},
		// A pass that reported no conflict recorded none, but may have ended a held one (its path is ignored now) or read
		// nothing (paused), so its zero is no count: with any held, the engine is asked. A failed pass has no report to
		// tell, and leaves the last one's unsyncable paths.
		passEnded: async (pairId, report) => {
			if (report !== null) {
				dropPager(pairId.toString())
			}

			const recount = report === null || report.conflictsTotal > 0n || (conflictTotals.get(pairId.toString()) ?? 0) > 0

			await Promise.all([recount ? countConflicts(pairId) : null, restoreGuard(pairId, report)])
		}
	}
}
