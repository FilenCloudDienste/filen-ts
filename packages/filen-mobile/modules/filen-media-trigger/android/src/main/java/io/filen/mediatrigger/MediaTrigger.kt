package io.filen.mediatrigger

import android.content.Context
import android.content.SharedPreferences
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.provider.MediaStore
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import java.time.Duration

/**
 * Schedules a WorkManager job that fires when MediaStore gains or changes an image, so a new photo starts
 * a camera-upload pass within a minute or two instead of waiting for the 3-hourly expo-background-task run.
 *
 * Content-URI triggers only exist on one-time work, so every run re-arms the next one at its start
 * ([MediaTriggerWorker] calls [armNext], which appends unless one is already queued). An appended job only
 * observes MediaStore once it is scheduled, after the running one finishes; media saved during a run is
 * covered by a follow-up run instead (see [requestFollowUp]).
 */
object MediaTrigger {
	const val WORK_NAME = "FILEN_MEDIA_TRIGGER"

	// One-off runs without a content trigger. FOLLOW_UP: media a run could not see (saved during it, lost to
	// a WorkManager reschedule, deferred while the app was open); it goes through the wake check like a
	// trigger. BACKLOG: uploads a run left at its time budget; it skips the photo part of the check, since
	// those photos can predate the watermark (a new destination folder, say) and the run that asked already
	// knew there was work.
	const val FOLLOW_UP_WORK_NAME = "FILEN_MEDIA_TRIGGER_FOLLOW_UP"
	const val BACKLOG_WORK_NAME = "FILEN_MEDIA_TRIGGER_BACKLOG"

	// Charge-wait relays ([waitForCharge]): one per follow-up kind, so a backlog wait is never dropped in favour
	// of a plain one already waiting.
	const val CHARGE_WAIT_WORK_NAME = "FILEN_MEDIA_TRIGGER_CHARGE_WAIT"
	const val CHARGE_WAIT_BACKLOG_WORK_NAME = "FILEN_MEDIA_TRIGGER_CHARGE_WAIT_BACKLOG"

	// Input data on follow-up work: whether it is a BACKLOG run, how many retries in a row found the app
	// open or the scheduled run busy (bounds that chain, see requestRetry in MediaTriggerWorker), and the
	// generation below which the wake check calls nothing new (see [WakeFilter.skipReason]).
	const val KEY_BACKLOG = "backlog"
	const val KEY_RETRY_ATTEMPT = "retryAttempt"
	const val KEY_MIN_GENERATION = "minGeneration"
	const val MAX_RETRY_ATTEMPTS = 10

	// expo-background-task's unique work name (BackgroundTaskScheduler.WORKER_IDENTIFIER, private).
	const val EXPO_WORK_NAME = "EXPO_BACKGROUND_WORKER"

	private const val PREFS = "filen_media_trigger"

	// SharedPreferences schema. Settings, written by enable() from the JS side:
	private const val KEY_ENABLED = "enabled"
	private const val KEY_AVOID_CELLULAR = "avoidCellular"
	private const val KEY_PAUSE_ON_POWER_SAVE = "pauseOnPowerSave"
	private const val KEY_REQUIRE_CHARGING = "requireCharging"
	private const val KEY_ALBUM_IDS = "albumIds"
	private const val KEY_CONFIG_KEY = "configKey"

	// The generation the last completed pass started at (commitWatermark; cleared on a settings change).
	private const val KEY_WATERMARK = "watermark"

	// "Already settled" guards, each "<generation>|<configKey>" (see isSettled): the process-start recovery
	// check, and the follow-ups the JS side asks for.
	private const val KEY_RECOVERY_GUARD = "recoveryGuard"
	private const val KEY_MEDIA_FOLLOW_UP_GUARD = "mediaFollowUpGuard"

	// Media runs in a row that booted the app and uploaded nothing (the re-arm back-off).
	private const val KEY_IDLE_RUNS = "idleRuns"

	// Hand-off to the JS task: when the worker started it for a media change (markTriggered).
	private const val KEY_TRIGGERED_AT = "triggeredAt"

	// Wait for MediaStore to stay quiet this long before running, so one burst (a burst shot, a camera app
	// writing a pending row and then publishing it) costs one run, not several.
	private val UPDATE_DELAY: Duration = Duration.ofSeconds(15)

	// ...but never longer than this after the first change, so continuous shooting still uploads.
	private val MAX_DELAY: Duration = Duration.ofMinutes(2)

	// Minimum gap before a re-armed trigger may run again. JobScheduler ignores UPDATE_DELAY once 40 changed
	// URIs pile up and runs the job at once (ContentObserverController.URIS_URGENT_THRESHOLD), so a bulk
	// change (a backup restore, a gallery app syncing, a folder moved) would start one run per 40 rows: about
	// 750 for 30,000 images. JobScheduler keeps recording changes from the moment the job is scheduled, delay
	// or not, so the delay only spaces runs out; it never loses a change. The first photo after a quiet spell
	// is unaffected: by then the armed job is long past its delay.
	private val REARM_DELAY: Duration = Duration.ofSeconds(30)

	// Back-off for media runs that booted the app and uploaded nothing: the re-arm delay doubles per such run
	// in a row, up to this. The wake check already skips changes outside the selected albums and below the
	// watermark, so a run that still uploads nothing means something keeps it from making progress: a photo
	// that fails every time (holding the watermark back), an app that keeps touching selected photos, a
	// second storage volume (the check cannot use the watermark), an app start that never completes. Each of
	// those would otherwise boot the app on every change, up to ~30 times an hour, against the same
	// background-time quota as the scheduled run. Reset by a run that uploads and by the app registering the
	// trigger (every app start), so a real photo waits at most this long.
	private val MAX_IDLE_REARM_DELAY: Duration = Duration.ofMinutes(15)

	// Follow-up after photos were saved during a run: the same quiet period a trigger waits for.
	val FOLLOW_UP_NEW_MEDIA_DELAY: Duration = UPDATE_DELAY

	// Follow-up when a trigger fired while it could not run (the app open, the scheduled run uploading), or
	// one the JS side asked for. Long enough that the app being open for a while costs a cheap native job a
	// minute, not a stream.
	val FOLLOW_UP_RETRY_DELAY: Duration = Duration.ofSeconds(60)

	// Follow-up after a run hit its time budget with uploads left. Longer, because each run draws on the same
	// Android background-time quota as the 3-hourly scheduled run (see backgroundTask.ts), and a large backlog
	// would otherwise spend it in back-to-back runs.
	val FOLLOW_UP_BACKLOG_DELAY: Duration = Duration.ofMinutes(5)

	// Earliest a charge-wait relay runs after it was queued (see waitForCharge).
	private val CHARGE_WAIT_DELAY: Duration = Duration.ofSeconds(60)

	// How long a mark from [markTriggered] stays valid for [consumeTriggered]. The worker marks just before it
	// starts the JS task, which reads it first thing, but a cold start (bundle load, app setup) on a slow
	// device can take far longer than a warm one. A mark older than this belongs to a run that never read it
	// and must not mislabel a later scheduled run.
	private const val TRIGGER_MARK_TTL_MS = 3 * 60_000L

	private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

	fun isEnabled(context: Context): Boolean = prefs(context).getBoolean(KEY_ENABLED, false)

	/** The camera-upload settings the worker needs to decide, without booting the app, that a run would skip. */
	data class Settings(
		// Camera upload's Cellular setting is off: wake only on a validated non-cellular network (Wi-Fi,
		// Ethernet, VPN). Camera upload skips every pass on mobile data then, so a wake there would only skip.
		val avoidCellular: Boolean,
		// Camera upload's "Power saving mode" setting: it skips every pass while Battery Saver is on.
		val pauseOnPowerSave: Boolean,
		// Camera upload's "Only while charging" setting: it skips every pass off power.
		val requireCharging: Boolean,
		// The selected albums: MediaStore BUCKET_IDs on Android (expo-media-library's album ids).
		val albumIds: Set<String>,
		// Identifies everything that decides which photos a pass uploads (mediaTriggerConfigKey in
		// src/features/cameraUpload/mediaTriggerConfig.ts). A change resets the watermark and the guards,
		// since photos already covered may now need uploading.
		val configKey: String
	)

	fun pausesOnPowerSave(context: Context): Boolean = prefs(context).getBoolean(KEY_PAUSE_ON_POWER_SAVE, false)

	fun requiresCharging(context: Context): Boolean = prefs(context).getBoolean(KEY_REQUIRE_CHARGING, false)

	fun albumIds(context: Context): Set<String> = prefs(context).getStringSet(KEY_ALBUM_IDS, null).orEmpty()

	/** The generation the last completed pass started at, or null when unknown. */
	fun watermark(context: Context): Long? = prefs(context).getLong(KEY_WATERMARK, -1L).takeIf { it >= 0 }

	/** The primary external volume's MediaStore generation, or null when it cannot be read. */
	fun generation(context: Context): Long? =
		try {
			MediaStore.getGeneration(context, MediaStore.VOLUME_EXTERNAL_PRIMARY)
		} catch (t: Throwable) {
			null
		}

	fun enable(context: Context, settings: Settings) {
		val prefs = prefs(context)
		val constraintsChanged = prefs.getBoolean(KEY_AVOID_CELLULAR, false) != settings.avoidCellular || !isEnabled(context)
		val requireChargingChanged = prefs.getBoolean(KEY_REQUIRE_CHARGING, false) != settings.requireCharging
		val editor = prefs.edit()
			.putBoolean(KEY_ENABLED, true)
			.putBoolean(KEY_AVOID_CELLULAR, settings.avoidCellular)
			.putBoolean(KEY_PAUSE_ON_POWER_SAVE, settings.pauseOnPowerSave)
			.putBoolean(KEY_REQUIRE_CHARGING, settings.requireCharging)
			.putStringSet(KEY_ALBUM_IDS, settings.albumIds)

		if (prefs.getString(KEY_CONFIG_KEY, null) != settings.configKey) {
			// New settings: the watermark describes the old ones. The guards carry their config key, so they
			// stop matching on their own.
			editor.putString(KEY_CONFIG_KEY, settings.configKey).remove(KEY_WATERMARK)
		}

		// The user just opened the app (or changed settings): start the back-off over.
		editor.remove(KEY_IDLE_RUNS)

		// Follow-ups queued, and states settled, under the other charging rule: start them over.
		if (requireChargingChanged) {
			editor.remove(KEY_RECOVERY_GUARD).remove(KEY_MEDIA_FOLLOW_UP_GUARD)
		}

		editor.commit()

		if (requireChargingChanged) {
			val workManager = WorkManager.getInstance(context)

			workManager.cancelUniqueWork(FOLLOW_UP_WORK_NAME)
			workManager.cancelUniqueWork(BACKLOG_WORK_NAME)

			if (!settings.requireCharging) {
				cancelChargeWaits(context)
			}
		}

		// KEEP on the common path: the app calls this on every start, and replacing a pending job would drop a
		// change it has already observed. REPLACE when the constraints changed, since KEEP would leave the job
		// armed with the old ones until it next fires.
		arm(context, if (constraintsChanged) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP)
	}

	fun disable(context: Context) {
		prefs(context).edit()
			.putBoolean(KEY_ENABLED, false)
			.remove(KEY_CONFIG_KEY)
			.remove(KEY_WATERMARK)
			.remove(KEY_RECOVERY_GUARD)
			.remove(KEY_MEDIA_FOLLOW_UP_GUARD)
			.remove(KEY_IDLE_RUNS)
			.remove(KEY_TRIGGERED_AT)
			.commit()

		val workManager = WorkManager.getInstance(context)

		workManager.cancelUniqueWork(WORK_NAME)
		workManager.cancelUniqueWork(FOLLOW_UP_WORK_NAME)
		workManager.cancelUniqueWork(BACKLOG_WORK_NAME)
		cancelChargeWaits(context)
	}

	private fun cancelChargeWaits(context: Context) {
		val workManager = WorkManager.getInstance(context)

		workManager.cancelUniqueWork(CHARGE_WAIT_WORK_NAME)
		workManager.cancelUniqueWork(CHARGE_WAIT_BACKLOG_WORK_NAME)
	}

	/**
	 * With camera upload's "Only while charging" setting on, a run that would skip off power (the wake check's
	 * [WakeFilter.OFF_POWER]) leaves this instead: a relay that waits for the device to charge and then queues
	 * the follow-up ([ChargeWaitWorker]). Only the relay carries the charging constraint. WorkManager stops a
	 * running worker whose constraint is lost, so a job that runs the JS task must never have it: an unplug
	 * would kill the pass mid-upload instead of letting it stop at its next checkpoint. KEEP: one wait per kind
	 * is enough, whatever asked for it. JobScheduler's "charging" is stricter than the JS gate (plugged in but
	 * draining, or held at a charge limit, may not count), so such a device can wait for the scheduled run,
	 * which the JS gate lets through.
	 */
	fun waitForCharge(context: Context, backlog: Boolean, minGeneration: Long? = null) {
		if (!isEnabled(context) || !requiresCharging(context)) {
			return
		}

		val request = OneTimeWorkRequestBuilder<ChargeWaitWorker>()
			.setConstraints(Constraints.Builder().setRequiresCharging(true).build())
			// Never straight away: a charger that JobScheduler calls charging but the wake check calls off
			// power (it should not happen, both read the same broadcast) could otherwise cycle relay and
			// follow-up every few seconds.
			.setInitialDelay(CHARGE_WAIT_DELAY)
			.setInputData(
				Data.Builder()
					.putBoolean(KEY_BACKLOG, backlog)
					.apply {
						if (minGeneration != null) {
							putLong(KEY_MIN_GENERATION, minGeneration)
						}
					}
					.build()
			)
			.build()

		WorkManager.getInstance(context)
			.enqueueUniqueWork(if (backlog) CHARGE_WAIT_BACKLOG_WORK_NAME else CHARGE_WAIT_WORK_NAME, ExistingWorkPolicy.KEEP, request)
	}

	/**
	 * Records that a pass which started at MediaStore [generation] finished every upload it found. Ignored
	 * when the trigger is off or [configKey] is no longer current: a pass that began under the old album
	 * selection says nothing about the new one. Never moves the watermark back.
	 */
	fun commitWatermark(context: Context, generation: Long, configKey: String) {
		val prefs = prefs(context)

		if (!isEnabled(context) || prefs.getString(KEY_CONFIG_KEY, null) != configKey) {
			return
		}

		prefs.edit().putLong(KEY_WATERMARK, maxOf(generation, prefs.getLong(KEY_WATERMARK, -1L))).apply()
	}

	/** Forgets the watermark, for when MediaStore's counter fell below it (the database was rebuilt). */
	fun dropWatermark(context: Context) {
		prefs(context).edit().remove(KEY_WATERMARK).apply()
	}

	fun arm(context: Context, policy: ExistingWorkPolicy, delay: Duration = Duration.ZERO) {
		// Images only: background passes never upload videos (cameraUpload.sync() forces includeVideos off
		// for them), so a video change could only wake the app for a run with nothing to do.
		val constraints = Constraints.Builder()
			.addContentUriTrigger(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true)
			.setTriggerContentUpdateDelay(UPDATE_DELAY)
			.setTriggerContentMaxDelay(MAX_DELAY)
			.setNetwork(context)
			.build()

		val request = OneTimeWorkRequestBuilder<MediaTriggerWorker>()
			.setConstraints(constraints)
			.setInitialDelay(delay)
			.build()

		WorkManager.getInstance(context).enqueueUniqueWork(WORK_NAME, policy, request)
	}

	/**
	 * Queues the next trigger behind the running worker, unless one is already queued. WorkManager runs a
	 * worker it stopped (constraint lost, timeout, process death) again from the start, and appending on
	 * every attempt would stack one extra trigger per retry.
	 */
	fun armNext(context: Context) {
		if (!hasPending(context, WORK_NAME)) {
			arm(context, ExistingWorkPolicy.APPEND_OR_REPLACE, rearmDelay(context))
		}
	}

	private fun rearmDelay(context: Context): Duration {
		val idleRuns = prefs(context).getInt(KEY_IDLE_RUNS, 0).coerceIn(0, 10)
		val delay = REARM_DELAY.multipliedBy(1L shl idleRuns)

		return if (delay > MAX_IDLE_REARM_DELAY) MAX_IDLE_REARM_DELAY else delay
	}

	/**
	 * Records how a run that booted the app went, for the re-arm back-off: [uploaded] resets it, a media run
	 * that uploaded nothing (or never finished) extends it. Scheduled runs only ever reset it. The worker
	 * re-arms at the START of a run (so the trigger survives the run failing), so an outcome sets the delay
	 * from the following run on: the back-off lags by one run but still doubles through a stretch of idle ones.
	 */
	fun recordRunOutcome(context: Context, uploaded: Boolean, mediaTriggered: Boolean) {
		val prefs = prefs(context)

		when {
			uploaded -> prefs.edit().remove(KEY_IDLE_RUNS).apply()
			mediaTriggered -> prefs.edit().putInt(KEY_IDLE_RUNS, prefs.getInt(KEY_IDLE_RUNS, 0) + 1).apply()
		}
	}

	/**
	 * Queues one follow-up run after [delay], unless one of its kind is already waiting. Behind a running one
	 * it is appended (KEEP would drop it), so a follow-up can ask for another. No-op once disabled.
	 *
	 * @param backlog uploads were left at a run's time budget: the run skips the photo part of the wake check.
	 * @param minGeneration photos at or below it were a run's to upload already: the wake check looks only
	 * above it (and above the watermark). Without it a run that left the watermark behind (uploads left, a
	 * failure) would pass the check every time, and follow-ups would come back to back past the backlog
	 * spacing and the idle back-off.
	 * @return whether a run was queued.
	 */
	fun requestFollowUp(context: Context, delay: Duration, backlog: Boolean = false, retryAttempt: Int = 0, minGeneration: Long? = null): Boolean {
		val name = if (backlog) BACKLOG_WORK_NAME else FOLLOW_UP_WORK_NAME

		if (!isEnabled(context) || hasPending(context, name)) {
			return false
		}

		val request = OneTimeWorkRequestBuilder<MediaTriggerWorker>()
			.setConstraints(Constraints.Builder().setNetwork(context).build())
			.setInitialDelay(delay)
			.setInputData(
				Data.Builder()
					.putBoolean(KEY_BACKLOG, backlog)
					.putInt(KEY_RETRY_ATTEMPT, retryAttempt)
					.apply {
						if (minGeneration != null) {
							putLong(KEY_MIN_GENERATION, minGeneration)
						}
					}
					.build()
			)
			.build()

		WorkManager.getInstance(context).enqueueUniqueWork(name, ExistingWorkPolicy.APPEND_OR_REPLACE, request)

		return true
	}

	private fun hasPending(context: Context, name: String): Boolean =
		WorkManager.getInstance(context)
			.getWorkInfosForUniqueWork(name)
			.get()
			.any { it.state == WorkInfo.State.ENQUEUED || it.state == WorkInfo.State.BLOCKED }

	/**
	 * With camera upload's Cellular setting off, any validated network but cellular: the JS gate skips exactly
	 * `type === "cellular"`, so metered Wi-Fi (a hotspot), Ethernet and VPN must still wake. UNMETERED would
	 * be stricter than that gate. A request listing transports matches a network with any one of them.
	 */
	private fun Constraints.Builder.setNetwork(context: Context): Constraints.Builder =
		if (prefs(context).getBoolean(KEY_AVOID_CELLULAR, false)) {
			setRequiredNetworkRequest(
				NetworkRequest.Builder()
					.addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
					// What NetworkType.CONNECTED asks for too: a network that actually reaches the internet, so a
					// captive-portal Wi-Fi does not start a run that cannot upload.
					.addCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
					// The builder adds NOT_VPN by default, which would contradict TRANSPORT_VPN and leave a phone on
					// a VPN (over Wi-Fi or not) without a trigger; JS lets VPN uploads through.
					.removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
					.addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
					.addTransportType(NetworkCapabilities.TRANSPORT_ETHERNET)
					.addTransportType(NetworkCapabilities.TRANSPORT_VPN)
					.build(),
				NetworkType.CONNECTED
			)
		} else {
			setRequiredNetworkType(NetworkType.CONNECTED)
		}

	/**
	 * Called on every process start: queues a follow-up run if a selected album holds a photo newer than the
	 * watermark.
	 *
	 * WorkManager re-creates every job it owns on a process start after the app was force-stopped or swiped
	 * away from Recents, after the process died with work running, or when its records and JobScheduler's
	 * disagree. A re-created trigger job only sees changes from then on, and when the process was started BY
	 * the trigger job for a new photo, that job is replaced just before it runs, so the photo would wait for
	 * the next change or the scheduled run. Asking the wake check covers every one of those causes at the cost
	 * of one MediaStore query, and the follow-up asks it again before booting the app, so a photo uploaded in
	 * the meantime costs nothing more.
	 *
	 * Once per MediaStore state and settings, not once per process start: until a pass completes, every check
	 * finds "something new", and process starts are frequent (provider calls, broadcasts, launches). A new
	 * photo moves the counter, so it is always checked.
	 */
	fun recoverOnProcessStart(context: Context) {
		if (!isEnabled(context)) {
			return
		}

		val prefs = prefs(context)
		val generation = generation(context)
		val configKey = prefs.getString(KEY_CONFIG_KEY, null)

		if (isSettled(prefs, KEY_RECOVERY_GUARD, generation, configKey)) {
			return
		}

		val skipReason = WakeFilter.skipReason(context, checkForNewPhotos = true)
		val queued =
			when (skipReason) {
				null -> requestFollowUp(context, FOLLOW_UP_NEW_MEDIA_DELAY)
				// Off power: the charge-wait relay queues the follow-up once the device charges.
				WakeFilter.OFF_POWER -> {
					waitForCharge(context, backlog = false)

					true
				}
				else -> false
			}

		// Settled once a run was queued or there is nothing new. After a noPermissions or lowPower skip, or when
		// a follow-up was already waiting, the same state must be looked at again.
		if (queued || skipReason == WakeFilter.NOTHING_NEW) {
			markSettled(prefs, KEY_RECOVERY_GUARD, generation, configKey)
		}
	}

	/**
	 * Queues a filtered follow-up for the JS side: when the app is backgrounded (a photo saved while it was open
	 * got no foreground edge) or the task dropped a media run because another was active. At most once per
	 * MediaStore state and settings: while one photo keeps failing, the wake check passes on every call, and
	 * asking again after each backgrounding would boot the app each time for nothing new.
	 */
	fun requestMediaFollowUp(context: Context) {
		val prefs = prefs(context)
		val generation = generation(context)
		val configKey = prefs.getString(KEY_CONFIG_KEY, null)

		if (isSettled(prefs, KEY_MEDIA_FOLLOW_UP_GUARD, generation, configKey)) {
			return
		}

		// Recorded only for a follow-up actually queued, so one that was already waiting (and may give up) does
		// not mark this state as handled.
		if (requestFollowUp(context, FOLLOW_UP_RETRY_DELAY)) {
			markSettled(prefs, KEY_MEDIA_FOLLOW_UP_GUARD, generation, configKey)
		}
	}

	/**
	 * Forgets that a JS-requested follow-up handled the current state, for a follow-up that gave up (the app
	 * stayed open through every retry): the next request for the same state must queue one again.
	 */
	fun clearMediaFollowUpGuard(context: Context) {
		prefs(context).edit().remove(KEY_MEDIA_FOLLOW_UP_GUARD).apply()
	}

	// A guard holds "<generation>|<configKey>", so a value written for older settings (the startup thread can
	// still be writing when enable() changes them) never matches the new ones. An unreadable generation is
	// never settled.
	private fun isSettled(prefs: SharedPreferences, key: String, generation: Long?, configKey: String?): Boolean =
		generation != null && prefs.getString(key, null) == "$generation|$configKey"

	private fun markSettled(prefs: SharedPreferences, key: String, generation: Long?, configKey: String?) {
		if (generation != null) {
			prefs.edit().putString(key, "$generation|$configKey").apply()
		}
	}

	fun markTriggered(context: Context) {
		prefs(context).edit().putLong(KEY_TRIGGERED_AT, System.currentTimeMillis()).commit()
	}

	/** Whether the current JS run was started by a media change; clears the mark either way. */
	fun consumeTriggered(context: Context): Boolean {
		val prefs = prefs(context)
		val triggeredAt = prefs.getLong(KEY_TRIGGERED_AT, 0L)

		if (triggeredAt == 0L) {
			return false
		}

		// apply(): the in-memory value updates at once for every reader in this process, and this runs on the
		// JS thread, which should not wait on a disk write.
		prefs.edit().remove(KEY_TRIGGERED_AT).apply()

		return System.currentTimeMillis() - triggeredAt in 0..TRIGGER_MARK_TTL_MS
	}
}
