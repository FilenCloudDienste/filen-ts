package io.filen.mediatrigger

import android.content.Context
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * The JS side of [MediaTrigger] (wrapped by modules/filen-media-trigger/index.ts). enable and disable throw
 * without a React context, since the registration that calls them logs a failure; every other function is
 * called from a background run or a lifecycle event and quietly does nothing instead.
 */
class FilenMediaTriggerModule : Module() {
	private val context: Context?
		get() = appContext.reactContext?.applicationContext

	override fun definition() = ModuleDefinition {
		Name("FilenMediaTrigger")

		Function("enable") { avoidCellular: Boolean, pauseOnPowerSave: Boolean, requireCharging: Boolean, albumIds: List<String>, configKey: String ->
			MediaTrigger.enable(
				context ?: throw Exceptions.ReactContextLost(),
				MediaTrigger.Settings(
					avoidCellular = avoidCellular,
					pauseOnPowerSave = pauseOnPowerSave,
					requireCharging = requireCharging,
					albumIds = albumIds.toSet(),
					configKey = configKey
				)
			)
		}

		Function("disable") {
			MediaTrigger.disable(context ?: throw Exceptions.ReactContextLost())
		}

		// A background run stopped at its time budget with uploads left: run again later instead of leaving
		// them to the next photo or the next scheduled run. Async, so it runs off the JS thread: it waits on
		// WorkManager's database.
		AsyncFunction("requestBacklogFollowUp") {
			context?.let { MediaTrigger.requestFollowUp(it, MediaTrigger.FOLLOW_UP_BACKLOG_DELAY, backlog = true) }
		}

		// The app was backgrounded, or the task dropped a media-triggered run because another run was active:
		// a filtered follow-up looks again later (MediaTrigger.requestMediaFollowUp). Async for the same reason;
		// it is called while the app is backgrounding.
		AsyncFunction("requestMediaFollowUp") {
			context?.let { MediaTrigger.requestMediaFollowUp(it) }
		}

		// How a background run that booted the app went, for the re-arm back-off (MediaTrigger.recordRunOutcome).
		Function("recordRunOutcome") { uploaded: Boolean, mediaTriggered: Boolean ->
			context?.let { MediaTrigger.recordRunOutcome(it, uploaded, mediaTriggered) }
		}

		// The primary volume's MediaStore generation, for a camera-upload pass to note at its start and hand to
		// commitWatermark once it completes. Null when unavailable.
		Function("currentGeneration") {
			context?.let { MediaTrigger.generation(it) }
		}

		Function("commitWatermark") { generation: Long, configKey: String ->
			context?.let { MediaTrigger.commitWatermark(it, generation, configKey) }
		}

		// Runs first in every background run, the scheduled one included, so it must never throw: with no
		// context it reports "not media-triggered", which is the pre-feature behaviour.
		Function("consumeTriggered") {
			context?.let { MediaTrigger.consumeTriggered(it) } ?: false
		}
	}
}
