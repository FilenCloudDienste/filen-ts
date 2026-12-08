package io.filen.mediatrigger

import android.content.Context
import android.util.Log
import androidx.work.Worker
import androidx.work.WorkerParameters

/**
 * The charge-wait relay ([MediaTrigger.waitForCharge]): runs once the device charges and only queues the
 * follow-up run, which then goes through the wake check like any other. It never starts the JS task, so the
 * charging constraint it carries can never stop a running upload.
 *
 * Never fails: there is nothing to retry, and the next skip off power queues another wait.
 */
class ChargeWaitWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
	override fun doWork(): Result {
		try {
			MediaTrigger.requestFollowUp(
				applicationContext,
				MediaTrigger.FOLLOW_UP_NEW_MEDIA_DELAY,
				backlog = inputData.getBoolean(MediaTrigger.KEY_BACKLOG, false),
				// The floor of the run that skipped, carried over (see requestFollowUp).
				minGeneration = inputData.getLong(MediaTrigger.KEY_MIN_GENERATION, -1L).takeIf { it >= 0 }
			)
		} catch (t: Throwable) {
			// Throwable, not Exception: a platform API missing on an older Android version throws an Error.
			Log.e("FilenMediaTrigger", "Queuing the follow-up after charging failed", t)
		}

		return Result.success()
	}
}
