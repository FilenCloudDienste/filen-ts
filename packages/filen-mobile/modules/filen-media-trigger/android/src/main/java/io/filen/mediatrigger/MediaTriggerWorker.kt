package io.filen.mediatrigger

import android.content.Context
import android.util.Log
import androidx.work.CoroutineWorker
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import expo.modules.backgroundtask.BackgroundTaskConsumer
import expo.modules.backgroundtask.BackgroundTaskScheduler
import expo.modules.interfaces.taskManager.TaskServiceProviderHelper
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Runs the app's expo-background-task JS task (the camera-upload sync) when MediaStore changed.
 *
 * It drives the task through expo-background-task's own [BackgroundTaskConsumer], the same headless
 * path its scheduled worker takes, rather than [BackgroundTaskScheduler.runTasks]: that one also
 * appends the next scheduled run to expo's unique work, so calling it from here would grow expo's
 * chain by one 3-hour run per photo.
 *
 * Never fails: the next trigger is queued as a dependent of this work, and WorkManager fails a
 * dependent whose prerequisite failed, so one thrown exception would end the trigger for good.
 */
class MediaTriggerWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
	companion object {
		private const val TAG = "FilenMediaTrigger"

		// Upper bound on one JS run. The task stops itself after its 2-minute budget; this covers a
		// cold start on top of that, and upstream paths that never call back (TaskService drops the
		// callback when the app fails to load), which would otherwise hold the worker until
		// WorkManager stops it at 10 minutes and then retries it.
		private const val TASK_TIMEOUT_MS = 5 * 60_000L
	}

	override suspend fun doWork(): Result {
		try {
			run()
		} catch (e: CancellationException) {
			throw e
		} catch (t: Throwable) {
			// Throwable, not Exception: a platform API missing on an older Android version throws an Error,
			// and a failed result would fail the queued next trigger with it.
			Log.e(TAG, "Media trigger run failed", t)
		}

		return Result.success()
	}

	private suspend fun run() {
		val context = applicationContext

		if (!MediaTrigger.isEnabled(context)) {
			return
		}

		// Arm first, before anything that can fail, so the trigger outlives this run whatever happens.
		withContext(Dispatchers.IO) {
			MediaTrigger.armNext(context)
		}

		// disable() may have landed between the check above and the arm. Not cancelling what was just armed:
		// enable() may have run since and kept it, and a trigger left armed for a switched-off feature costs
		// one wake that ends at the check at the top, without re-arming.
		if (!MediaTrigger.isEnabled(context)) {
			return
		}

		Log.d(TAG, "Media changed: ${triggeredContentUris.size} uri(s), attempt $runAttemptCount")

		val consumers = withContext(Dispatchers.IO) {
			TaskServiceProviderHelper.getTaskServiceImpl(context)
				?.getTaskConsumers(context.packageName)
				?.filterIsInstance<BackgroundTaskConsumer>()
				.orEmpty()
		}

		// No consumer in this process: expo-task-manager did not restore the task (a version mismatch
		// after an update, a failed app load). Skip this run but stay armed: turning the trigger off here
		// would leave it off until the user opens the app, and a deliberate stop (logout, background
		// upload switched off) disables it from JS anyway.
		if (consumers.isEmpty()) {
			Log.w(TAG, "No background task consumer, skipping this run")

			return
		}

		// The app is open: whatever triggered this may still need uploading once it leaves (a photo saved
		// in split screen gets no foreground edge). Or another run is already uploading (expo's scheduled
		// one, or one of ours: a trigger-started cold start also runs the process-start check, which queues
		// a follow-up while the trigger's run is still going), but its listing may predate this change.
		// Either way, look again later rather than drop it or start a second run the JS task would drop.
		if (BackgroundTaskScheduler.inForeground || isAnotherRunActive(context)) {
			requestRetry(context)

			return
		}

		// disable() may have landed after the check at the top; don't start a run it was meant to stop.
		if (!MediaTrigger.isEnabled(context)) {
			return
		}

		val skipReason = withContext(Dispatchers.IO) {
			WakeFilter.skipReason(
				context,
				checkForNewPhotos = !inputData.getBoolean(MediaTrigger.KEY_BACKLOG, false),
				minGeneration = minGeneration()
			)
		}

		if (skipReason != null) {
			Log.d(TAG, "Not starting the app: $skipReason")

			// Off power: pick this run up again once the device charges.
			if (skipReason == WakeFilter.OFF_POWER) {
				withContext(Dispatchers.IO) {
					MediaTrigger.waitForCharge(
						context,
						backlog = inputData.getBoolean(MediaTrigger.KEY_BACKLOG, false),
						minGeneration = minGeneration()
					)
				}
			}

			return
		}

		// The queued trigger only starts watching MediaStore once this run ends, so a photo saved
		// meanwhile would wait for the next change or the scheduled run. Note the volume's MediaStore
		// generation now and look again afterwards. Generations are per volume: media on another volume
		// (an SD card) is not caught by this check, but still triggers runs of its own.
		val generationBefore = MediaTrigger.generation(context)

		MediaTrigger.markTriggered(context)

		val finished = withTimeoutOrNull(TASK_TIMEOUT_MS) {
			consumers
				.map { consumer ->
					val done = CompletableDeferred<Unit>()

					try {
						consumer.executeTask {
							done.complete(Unit)
						}
					} catch (e: Exception) {
						Log.e(TAG, "Task failed to start", e)

						done.complete(Unit)
					}

					done
				}
				.awaitAll()
		}

		if (finished == null) {
			Log.w(TAG, "Task did not finish within ${TASK_TIMEOUT_MS}ms")

			// A run that never reports back made no progress: count it toward the re-arm back-off, or an
			// app start that always hangs would cost this timeout on every change.
			MediaTrigger.recordRunOutcome(context, uploaded = false, mediaTriggered = true)
		}

		// Any change on the volume since then (not only images: the counter is volume-wide) queues a
		// follow-up, which runs the wake check before booting the app. The counter is O(1); a row query
		// here would scan the whole image table, since the media provider's own media_type condition
		// steers SQLite onto media_type_index rather than generation_modified_index. The follow-up checks
		// only above generationBefore: what this run had, and left, is the backlog follow-up's (spaced and
		// asked for only after progress). A check against a watermark this run left behind would pass on
		// every write to the volume.
		val generationAfter = MediaTrigger.generation(context)

		if (generationBefore != null && generationAfter != null && generationAfter > generationBefore) {
			Log.d(TAG, "MediaStore changed during the run, queueing a follow-up")

			withContext(Dispatchers.IO) {
				MediaTrigger.requestFollowUp(context, MediaTrigger.FOLLOW_UP_NEW_MEDIA_DELAY, minGeneration = generationBefore)
			}
		}
	}

	/**
	 * Queues a retry, but only for real work and only so many times in a row: a retry that finds the
	 * app still open would otherwise queue the next one, every minute for as long as it stays open.
	 */
	private suspend fun requestRetry(context: Context) {
		val attempt = inputData.getInt(MediaTrigger.KEY_RETRY_ATTEMPT, 0)

		if (attempt >= MediaTrigger.MAX_RETRY_ATTEMPTS) {
			Log.d(TAG, "Giving up retrying after $attempt attempts")

			// The app stayed open throughout. Let the next request from JS (on backgrounding) queue a
			// follow-up for this state again, rather than finding it marked as handled by this chain.
			MediaTrigger.clearMediaFollowUpGuard(context)

			return
		}

		// A backlog run stays one: its uploads can predate the watermark, so the wake check would wrongly
		// call them nothing new.
		val backlog = inputData.getBoolean(MediaTrigger.KEY_BACKLOG, false)

		// The floor carries over, so a retry looks at the same photos the request it repeats did.
		val minGeneration = minGeneration()

		withContext(Dispatchers.IO) {
			when (WakeFilter.skipReason(context, checkForNewPhotos = !backlog, minGeneration = minGeneration)) {
				null -> {
					val delay = if (backlog) MediaTrigger.FOLLOW_UP_BACKLOG_DELAY else MediaTrigger.FOLLOW_UP_RETRY_DELAY

					MediaTrigger.requestFollowUp(context, delay, backlog = backlog, retryAttempt = attempt + 1, minGeneration = minGeneration)
				}
				// Off power: the charge-wait relay queues it once the device charges.
				WakeFilter.OFF_POWER -> MediaTrigger.waitForCharge(context, backlog = backlog, minGeneration = minGeneration)
			}
		}
	}

	/** The follow-up's floor for the wake check ([MediaTrigger.requestFollowUp]), or null for none. */
	private fun minGeneration(): Long? = inputData.getLong(MediaTrigger.KEY_MIN_GENERATION, -1L).takeIf { it >= 0 }

	/** Whether expo's scheduled run, or another of this module's runs, is running right now. */
	private suspend fun isAnotherRunActive(context: Context): Boolean =
		withContext(Dispatchers.IO) {
			val workManager = WorkManager.getInstance(context)

			listOf(MediaTrigger.EXPO_WORK_NAME, MediaTrigger.WORK_NAME, MediaTrigger.FOLLOW_UP_WORK_NAME, MediaTrigger.BACKLOG_WORK_NAME)
				.any { name ->
					workManager.getWorkInfosForUniqueWork(name).get().any { it.state == WorkInfo.State.RUNNING && it.id != id }
				}
		}
}
