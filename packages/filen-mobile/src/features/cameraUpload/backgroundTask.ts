import * as TaskManager from "expo-task-manager"
import * as BackgroundTask from "expo-background-task"
import { BackgroundTaskResult, BackgroundTaskStatus, type BackgroundTaskOptions } from "expo-background-task"
import { AppState, Platform } from "react-native"
import logger from "@/lib/logger"
import { run, errorMessage } from "@filen/shared"
import setup from "@/lib/setup"
import cameraUpload, { type CameraUploadSkipReason } from "@/features/cameraUpload/cameraUpload"
import offlineSync from "@/features/offline/offlineSync"
import notesOffline from "@/features/notes/notesOffline"
import secureStore from "@/lib/secureStore"
import { OFFLINE_BACKGROUND_SYNC_SECURE_STORE_KEY } from "@/features/offline/offlineHelpers"
import { queryClientPersisterKv } from "@/queries/client"
import backgroundRunLog, { type BackgroundRunPhase } from "@/features/cameraUpload/backgroundRunLog"
import {
	consumeMediaTrigger,
	disableMediaTrigger,
	enableMediaTrigger,
	recordMediaRunOutcome,
	requestBacklogFollowUp,
	requestMediaFollowUp,
	type MediaTriggerSettings
} from "@/modules/filen-media-trigger"

const TASK_NAME = "filen-camera-upload-sync"

// Soft deadline for ONE background run, shared by every phase it drives (camera upload, the optional
// offline-files pass, and the offline-notes refresh). Platform context: iOS schedules this as a
// BGProcessingTask, which Apple documents as running "only when the device is idle" and terminating
// "any background processing tasks running when the user starts using the device"; Android runs it
// as a WorkManager worker, whose ListenableWorker contract gives "a maximum of ten minutes to
// finish its execution" before the future is cancelled and the result ignored.
//
// This deliberately stays at 2 minutes rather than growing toward those ceilings. Android
// meters background work by DURATION through App Standby Buckets — the documented regular-job
// quotas are 10 minutes per rolling 4h (working set) and per rolling 12h (frequent) — so at the
// 3-hourly cadence below a longer run would simply exhaust the quota and starve later fires:
// 120s x 4 runs = 480s fits inside a frequent-bucket window, 480s x 4 would not. The throughput
// fix is to USE this window (see the camera phase's deadlineAt), not to widen it.
export const BACKGROUND_RUN_BUDGET_MS = 120_000

// Minutes. Two independent reasons this stays at 3 hours rather than going shorter:
//
// Each fire pays a full bundle eval + cache/query restore, so rare fires that each drain a
// whole window beat frequent fires that each pay that overhead for a few photos. And Android
// meters jobs by DURATION, not by count — against the documented frequent-bucket quota of 10
// minutes per rolling 12h, this cadence at BACKGROUND_RUN_BUDGET_MS costs 4 x 120s = 480s and
// fits; at 2h it would be 6 x 120s = 720s and the OS would start refusing fires.
//
// iOS throttles background wakes far below this regardless (BGProcessingTask runs only when
// the device is idle, at a time the system picks), and the foreground drain — uncapped and
// unbudgeted — stays the primary path on both platforms.
const MINIMUM_INTERVAL_MINUTES = 180

// Head-room subtracted from the run budget for the camera phase's soft stop. Covers two things:
// transfers already in flight when the phase stops taking on new work need time to land (the
// alternative is the hard abort, which persists a background-abort against every one of them), and
// the two phases that follow need a window to clear their own floors below.
//
// It is head-room, not a hard guarantee — a single large video still in flight can outlast it — but
// it is a credible one now that the camera phase releases the window at three checkpoints instead of
// running a whole pipeline past the deadline.
export const CAMERA_PHASE_RESERVE_MS = 30_000

// Don't bother starting the offline pass when less than this remains of the run budget —
// a pass that gets aborted moments after its first listings is pure wasted network.
export const OFFLINE_BACKGROUND_MIN_REMAINING_MS = 15_000

// The offline-notes pass is usually far cheaper than the offline-files one: one listNotes call, then
// a body fetch per marked note that is stale OR missing from the cache. A smaller floor lets it still
// run in the tail of a budget the earlier phases mostly consumed.
export const NOTES_OFFLINE_BACKGROUND_MIN_REMAINING_MS = 5_000

// How long a cancelled run still waits for a phase to settle before it stops waiting: enough for an
// aborted background pass to unwind and land its last writes before the persist-before-suspend flush, and
// short against the time a pass the user started (which is not aborted) can take.
export const CANCEL_GRACE_MS = 2_000

// Camera-phase skips that pass on their own, which therefore say nothing about whether a media-triggered
// run makes progress (see the back-off report after the camera phase).
const TRANSIENT_CAMERA_SKIPS: ReadonlySet<CameraUploadSkipReason> = new Set<CameraUploadSkipReason>([
	"alreadySyncing",
	"offline",
	"cellularBlocked",
	"lowPower",
	"notCharging"
])

// Stops the work THIS run is doing, and nothing else. By the time the deadline or an iOS expiration
// (which fires when the user starts using the device) lands, the user may have opened the app and
// started foreground passes on the same engine singletons; cancelling every engine killed those.
// Only the current phase's engine can hold this run's work: earlier phases have finished, and the
// run-local `cancelled` flag keeps later ones from starting. And each engine aborts only a pass a
// background caller started: a phase can find a user's pass in flight (camera upload skips, offline
// sync joins it, offline notes queues behind it), and that pass is left running.
function cancelBackgroundWork(phase: BackgroundRunPhase): void {
	try {
		switch (phase) {
			case "camera": {
				cameraUpload.cancelBackground()

				break
			}

			case "offline": {
				offlineSync.cancelBackground()

				break
			}

			case "notesOffline": {
				notesOffline.cancelBackground()

				break
			}

			case "setup":
			case "done": {
				break
			}
		}
	} catch (e) {
		// Runs from a timer or the iOS expiration callback: a throw must not escape it.
		logger.warn("cameraUpload", "Engine cancel threw during background cancel", { phase, error: e })
	}
}

// Two native schedulers start this task on Android: expo-background-task's 3-hourly run and the
// media-change trigger (modules/filen-media-trigger). They must not overlap: both drive the same engine
// singletons as background passes, so a second run's deadline would abort the FIRST run's background pass.
//
// A media run that finds another run active returns at once: that run uploads the camera roll too.
// A scheduled run waits instead, because it carries the offline phases a media run skips, and
// dropping it would put them off by another 3 hours.
//
// A run older than RUN_STALE_MS no longer counts as active. Every phase is bounded by the run
// budget, so such a run is stuck on a promise that ignored its abort, and honouring it would keep
// every later run out for the life of the process.
const RUN_STALE_MS = 2 * BACKGROUND_RUN_BUDGET_MS

type ActiveRun = {
	startedAt: number
	settled: Promise<void>
}

let activeRun: ActiveRun | null = null

function isFresh(active: ActiveRun | null): active is ActiveRun {
	return active !== null && Date.now() - active.startedAt < RUN_STALE_MS
}

function waitForRun(active: ActiveRun): Promise<void> {
	return new Promise(resolve => {
		const timer = setTimeout(resolve, Math.max(0, RUN_STALE_MS - (Date.now() - active.startedAt)))

		void active.settled.then(() => {
			clearTimeout(timer)
			resolve()
		})
	})
}

function readMediaTrigger(): boolean {
	// Runs first in every background run, the scheduled one included, so a native failure here must
	// degrade to "scheduled", never fail the run.
	try {
		return consumeMediaTrigger()
	} catch (e) {
		logger.warn("cameraUpload", "Reading the media trigger mark failed", { error: e })

		return false
	}
}

// For the trigger's re-arm back-off (no-op where the trigger does not exist). Never throws into the run.
function reportRunOutcome(uploaded: boolean, mediaTriggered: boolean): void {
	try {
		recordMediaRunOutcome({
			uploaded,
			mediaTriggered
		})
	} catch (e) {
		logger.warn("cameraUpload", "Recording the run outcome failed", { error: e })
	}
}

TaskManager.defineTask(TASK_NAME, async () => {
	// Read (and clear) before waiting or dropping, so a dropped media run can't leave its mark behind
	// for a later scheduled run to misread.
	const mediaTriggered = readMediaTrigger()

	for (let active = activeRun; isFresh(active); active = activeRun) {
		if (mediaTriggered) {
			logger.debug("cameraUpload", "Media-triggered run dropped: another run is active")

			// The active run's listing may predate the change that fired this one. A filtered follow-up
			// looks again later and costs nothing if the active run covered it (Android; no-op elsewhere).
			try {
				requestMediaFollowUp()
			} catch (e) {
				logger.warn("cameraUpload", "Requesting a media follow-up failed", { error: e })
			}

			return BackgroundTaskResult.Success
		}

		await waitForRun(active)
	}

	if (activeRun) {
		logger.warn("cameraUpload", "Previous background run never settled; starting anyway", {
			activeForMs: Date.now() - activeRun.startedAt
		})
	}

	// No await between the check above and claiming the slot, so two waiting runs can't both start.
	const result = runBackgroundSync(mediaTriggered)
	const thisRun: ActiveRun = {
		startedAt: Date.now(),
		settled: result.then(
			() => undefined,
			() => undefined
		)
	}

	activeRun = thisRun

	try {
		return await result
	} finally {
		if (activeRun === thisRun) {
			activeRun = null
		}
	}
})

async function runBackgroundSync(mediaTriggered: boolean): Promise<BackgroundTaskResult> {
	const startedAt = Date.now()

	// Run-log state, written as ONE breadcrumb after the run settles. Neither OS scheduler
	// sees the value this task returns, and a run that skips at a gate logs nothing, so the persisted
	// entry is the only guaranteed field-diagnosable trace of this run.
	let phase: BackgroundRunPhase = "setup"
	let cancelled = false
	// cameraUpload.sync() never rejects (it swallows + store-logs its own failures), so a camera-
	// phase failure would otherwise leave the outer run() successful and the breadcrumb would record
	// "success" — blinding field diagnosis of "background uploads never run". Capture its surfaced
	// result so the breadcrumb + return reflect a camera failure symmetrically with the offline phase.
	let cameraFailed = false
	let cameraError: unknown = undefined
	// What the camera phase actually did, so the breadcrumb can tell "the OS never ran us" apart from
	// "we ran and a gate skipped us" apart from "we ran and uploaded".
	let cameraUploaded: number | undefined = undefined
	let cameraSkipReason: CameraUploadSkipReason | undefined = undefined
	// The trigger's back-off hears about this run exactly once: from the camera phase, or as an idle run
	// from the defer below on every other way out (setup threw, cancelled before the camera phase).
	let outcomeSettled = false
	const settleOutcome = (uploaded: boolean | null): void => {
		if (outcomeSettled) {
			return
		}

		outcomeSettled = true

		// null: settled without a report (a camera skip that passes on its own, see TRANSIENT_CAMERA_SKIPS).
		if (uploaded !== null) {
			reportRunOutcome(uploaded, mediaTriggered)
		}
	}

	const result = await run(async defer => {
		// Persist-before-suspend: query-cache writes (e.g. driveItemsQueryUpdate) still debounce through
		// QueryPersisterKv, which normally flushes on the AppState "background" transition —
		// never fired in a headless run (the app is ALREADY backgrounded), and the OS may suspend
		// the process the moment this callback returns. The camera-upload ledger now writes through
		// synchronously (cameraUploadState), so only the query persister needs a flush. Registered
		// FIRST so the LIFO defer order runs it LAST — after the deadline timer is cleared and the
		// expiration listener removed. flushNow() never rejects and no-ops when clean, so this
		// covers every exit path (early returns and failures) for free.
		defer(async () => {
			await queryClientPersisterKv.flushNow()
		})

		// A run that ended before the camera phase reported made no progress. Without this, a headless start
		// that fails every time would keep the trigger's re-arm at its minimum.
		defer(() => {
			settleOutcome(false)
		})

		// The deadline (and the iOS expiration) cancels the run: cancelBackgroundWork aborts the current
		// phase's background pass, which stops safely mid-flight (aborted stores keep the old copy; every
		// pass re-converges on the next run). The `cancelled` flag exists because an engine's cancel swaps
		// in a FRESH AbortController for the next pass: a cancel landing between phases aborts nothing, so
		// a not-yet-started phase would otherwise run un-aborted (e.g. an iOS expiration at t=30s leaves
		// remaining = 90s > the min-remaining gate). Once cancelled, no phase starts.
		//
		// A phase that joined or queued behind a pass the user started is not aborted (that pass is the
		// user's), so untilCancelled stops the run WAITING for it instead: otherwise the run would hold the
		// task open past its budget, and on iOS past the expiration, for as long as the user's pass takes.
		// It still grants CANCEL_GRACE_MS, so an aborted pass of the run's own can unwind and land its last
		// writes before the flush below runs.
		const runAbort = new AbortController()
		const untilCancelled = <T>(phaseWork: Promise<T>): Promise<T | undefined> => {
			// The abandoned work may still reject after the run stopped waiting; it is not this run's to report.
			phaseWork.catch(() => undefined)

			return Promise.race([
				phaseWork,
				new Promise<undefined>(resolve => {
					const giveUp = (): void => {
						setTimeout(() => resolve(undefined), CANCEL_GRACE_MS)
					}

					if (runAbort.signal.aborted) {
						giveUp()

						return
					}

					runAbort.signal.addEventListener("abort", giveUp, { once: true })
				})
			])
		}

		const cancelRun = (): void => {
			cancelled = true

			cancelBackgroundWork(phase)
			runAbort.abort()
		}

		const deadlineTimer = setTimeout(cancelRun, BACKGROUND_RUN_BUDGET_MS)

		defer(() => {
			clearTimeout(deadlineTimer)
		})

		if (Platform.OS === "ios") {
			// Only works because of the expo-background-task patch in patches/. Upstream's observer
			// guards on a userInfo["url"] that the poster never sets, so this event has never been
			// emitted in any released version and iOS expiration reached JS nowhere — the timer above
			// was the only bound. Do not drop that patch: with the camera phase now draining a whole
			// window, an unnoticed expiration means transfers cut mid-flight and no run breadcrumb.
			const expirationListener = BackgroundTask.addExpirationListener(cancelRun)

			defer(() => {
				expirationListener.remove()
			})
		}

		const { isAuthed } = await setup.setup({
			background: true
		})

		if (!isAuthed) {
			// Nothing to upload for a logged-out app. Counted as an idle media run rather than switching
			// the trigger off: auth is read from secure storage, where a failed read also comes back empty,
			// and disabling on that would leave a logged-in user without the trigger until they open the
			// app. A trigger left on after logout (a debounced registration can re-enable it inside the
			// logout window) thereby backs off to a wake every 15 minutes at most.
			settleOutcome(false)

			return
		}

		if (cancelled) {
			return
		}

		phase = "camera"

		const cameraResult = await cameraUpload.sync({
			// No per-fire file cap: the window IS the budget. The phase drains newest-first until its
			// soft stop, then lets whatever is in flight land inside the reserve. A fixed cap of 3 used
			// to finish in seconds and hand the rest of the window back unused, which is why background
			// backup moved only a handful of photos a day while the uncapped foreground pass did the
			// real work. Staging stays bounded by the engine's Semaphore(4) regardless of how many
			// deltas the pass picks up, so draining longer costs window, not memory or disk.
			deadlineAt: startedAt + BACKGROUND_RUN_BUDGET_MS - CAMERA_PHASE_RESERVE_MS,
			background: true,
			// A media change is evidence of new work, so it skips the coalescing window (manual's only
			// effect): a pass that completed seconds ago, before the photo existed, could not have seen it.
			manual: mediaTriggered
		})

		cameraUploaded = cameraResult.uploaded
		cameraSkipReason = cameraResult.skipped

		// For the trigger's re-arm back-off: a media run that boots the app and uploads nothing extends it.
		// Not for a skip that passes on its own (connectivity, power saving, a foreground pass already
		// uploading): the next run may well upload, and counting those would delay a real photo by up to
		// the back-off's cap for a user who is often offline or in the app.
		// A pass that leaving power stopped is transient the same way, whatever it managed before.
		const transient =
			cameraResult.stoppedOffPower === true ||
			(cameraResult.skipped !== undefined && TRANSIENT_CAMERA_SKIPS.has(cameraResult.skipped))

		settleOutcome(transient ? null : (cameraResult.uploaded ?? 0) > 0)

		// Uploads left over after the time budget would otherwise wait for the next photo or the next
		// scheduled run (Android: a delayed one-off run; no-op elsewhere and when the trigger is off). Only
		// after a pass that made progress (see `incomplete` on cameraUpload.sync()): one that settled nothing
		// would spend the follow-up the same way, every few minutes.
		// Also after an off-power skip ("only while charging"): on Android the follow-up meets the trigger's
		// off-power check, which hands it to the charge-wait relay, so the work resumes once the device
		// charges. A no-op on iOS.
		if (cameraResult.incomplete || cameraResult.skipped === "notCharging") {
			try {
				requestBacklogFollowUp()
			} catch (e) {
				logger.warn("cameraUpload", "Requesting a backlog follow-up failed", { error: e })
			}
		}

		if (!cameraResult.success) {
			cameraFailed = true
			cameraError = cameraResult.error
		}

		if (cancelled) {
			return
		}

		// A media-triggered run exists to upload the new photo. The offline phases stay on the
		// scheduled run: these runs can come every few minutes and each one draws on the same
		// Android duration quota, which the camera phase needs.
		if (mediaTriggered) {
			phase = "done"

			return
		}

		// Second phase: the budgeted offline FILES pass (default off; offline settings screen).
		// Skipped when the camera phase consumed the run budget.
		const offlineEnabled = (await secureStore.get<boolean>(OFFLINE_BACKGROUND_SYNC_SECURE_STORE_KEY)) === true

		if (offlineEnabled && !cancelled && BACKGROUND_RUN_BUDGET_MS - (Date.now() - startedAt) >= OFFLINE_BACKGROUND_MIN_REMAINING_MS) {
			phase = "offline"

			await untilCancelled(
				offlineSync.sync({
					background: true
				})
			)
		}

		if (cancelled) {
			return
		}

		// Third phase: refresh the bodies of notes marked available offline. Intentionally NOT behind a
		// settings toggle — marking a note IS the opt-in — and it runs whether or not the offline-FILES
		// pass above was enabled: the two are unrelated opt-ins. This is the only trigger that reaches a
		// user who never opens the app while online, which is exactly the user the feature is for.
		//
		// It stays LAST despite that, because it cannot be bounded from here. notesOffline.sync() takes
		// no deadline, and its plan re-fetches every marked note whose cached body is MISSING, not only
		// those edited since the last pass — after a cache eviction that is the whole marked set. Ahead
		// of the camera phase it could therefore consume the entire window and starve photo backup, the
		// primary job; behind it, the worst case is that its own refresh waits for the next fire. What
		// protects it here is the camera phase's soft stop, which now releases the window at three
		// checkpoints rather than running a full pipeline past the deadline, so CAMERA_PHASE_RESERVE_MS
		// is a reserve the later phases can actually use.
		//
		// notesOffline.sync() never rejects, so a failure degrades to a logged warning and the next run
		// retries rather than failing the whole run.
		if (!cancelled && BACKGROUND_RUN_BUDGET_MS - (Date.now() - startedAt) >= NOTES_OFFLINE_BACKGROUND_MIN_REMAINING_MS) {
			phase = "notesOffline"

			await untilCancelled(
				notesOffline.sync({
					background: true
				})
			)
		}

		// Every path that reaches here finished what it intended, including the intended early ends
		// (offline disabled, budget consumed) — those are outcomes, not cancels.
		if (!cancelled) {
			phase = "done"
		}
	})

	// A run is a failure if the outer run() threw (offline phase rejects) OR the camera phase surfaced
	// a swallowed failure. errorMessage prefers the outer error (offline) when present, else
	// the camera error.
	const runFailed = !result.success || cameraFailed
	const runError = !result.success ? result.error : cameraError

	// One breadcrumb per run, after the flush defers settled. Must never flip a healthy
	// run's outcome — a failed kv write only logs.
	await backgroundRunLog
		.append({
			v: 1,
			startedAt,
			finishedAt: Date.now(),
			phase,
			cancelled,
			result: runFailed ? "failed" : "success",
			errorMessage: runFailed ? errorMessage(runError) : undefined,
			cameraUploaded,
			cameraSkipReason,
			trigger: mediaTriggered ? "media" : undefined
		})
		.catch(err => {
			logger.warn("cameraUpload", "Failed to write background run log entry", { error: err })
		})

	if (runFailed) {
		logger.error("cameraUpload", "Background sync task failed", { phase, cameraFailed, error: runError })

		// Semantics note: the INSTALLED expo-background-task
		// discards this value on both platforms — iOS always calls
		// task.setTaskCompleted(success: true) (BackgroundTaskAppDelegate.swift ignores the
		// completion result) and Android always returns WorkManager Result.success(). The
		// distinction is kept for OUR semantics: the test suite pins it and the run-log
		// breadcrumb above is the real failure record. An unauthed run is NOT a failure:
		// it returns Success above by design.
		return BackgroundTaskResult.Failed
	}

	return BackgroundTaskResult.Success
}

/**
 * Registers the background task. `mediaTrigger` also runs it when a photo is saved (Android only), carrying
 * the camera-upload settings its worker checks before booting the app; null keeps the scheduled cadence
 * alone, which is all the offline producers need.
 */
export async function registerBackgroundSync({ mediaTrigger }: { mediaTrigger: MediaTriggerSettings | null }): Promise<void> {
	let registered = false

	try {
		const status = await BackgroundTask.getStatusAsync()

		if (status !== BackgroundTaskStatus.Available) {
			logger.warn("cameraUpload", "Background task not available", { status })

			return
		}

		await dropTaskWithOutdatedInterval()

		await BackgroundTask.registerTaskAsync(TASK_NAME, {
			minimumInterval: MINIMUM_INTERVAL_MINUTES
		})

		registered = true

		logger.debug("cameraUpload", "Registered background sync")
	} catch (e) {
		logger.error("cameraUpload", "Background task registration failed", { error: e })
	} finally {
		// Applied on every outcome: a trigger armed by an earlier launch must not keep waking the app
		// once the task it runs is unavailable or registration failed.
		setMediaTrigger(registered ? mediaTrigger : null)
	}
}

// expo-task-manager restores a registered task with the options it was first stored with, and
// registerTaskAsync returns early for it without applying new ones. So a task stored with another
// interval is dropped here to be registered afresh. Only then: re-registering also restarts the wait
// for the next run.
// Never throws: a task left on its old interval still runs, so it must not count as a failed registration.
async function dropTaskWithOutdatedInterval(): Promise<void> {
	// An iOS background launch mounts the tree, so this can be reached while the task is running. Replacing
	// the task then loses the run's completion: expo-task-manager matches it by task instance, and iOS would
	// keep the app awake until the run expires. "inactive" is not a background launch (a Face ID prompt at
	// start reports it), and skipping it too could put this off on every start.
	if (AppState.currentState === "background") {
		return
	}

	try {
		// Null when the task is not registered.
		const storedOptions = await TaskManager.getTaskOptionsAsync<BackgroundTaskOptions | null>(TASK_NAME)

		if (!storedOptions || storedOptions.minimumInterval === MINIMUM_INTERVAL_MINUTES) {
			return
		}

		// Not unregisterBackgroundSync, which also disarms the media trigger.
		await BackgroundTask.unregisterTaskAsync(TASK_NAME)

		logger.debug("cameraUpload", "Dropped background task with outdated interval", {
			minimumInterval: storedOptions.minimumInterval
		})
	} catch (e) {
		logger.warn("cameraUpload", "Updating the background task interval failed", { error: e })
	}
}

function setMediaTrigger(mediaTrigger: MediaTriggerSettings | null): void {
	try {
		if (mediaTrigger) {
			enableMediaTrigger(mediaTrigger)
		} else {
			disableMediaTrigger()
		}
	} catch (e) {
		logger.warn("cameraUpload", "Media trigger update failed", { mediaTrigger, error: e })
	}
}

export async function unregisterBackgroundSync(): Promise<void> {
	// First and unconditional: the trigger only runs the task, so it must not outlive it.
	setMediaTrigger(null)

	try {
		const isRegistered = await TaskManager.isTaskRegisteredAsync(TASK_NAME)

		if (!isRegistered) {
			return
		}

		await BackgroundTask.unregisterTaskAsync(TASK_NAME)

		logger.debug("cameraUpload", "Unregistered background sync")
	} catch (e) {
		logger.warn("cameraUpload", "Background task unregistration failed", { error: e })
	}
}
