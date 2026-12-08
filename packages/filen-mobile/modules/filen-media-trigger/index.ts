import { requireOptionalNativeModule } from "expo-modules-core"
import { Platform } from "react-native"

// Android-only: a WorkManager job with MediaStore content-URI triggers that runs the camera-upload
// background task shortly after a photo is saved, instead of waiting for the 3-hourly
// scheduled run (modules/filen-media-trigger/android/.../MediaTrigger.kt). iOS has no equivalent, so
// every call is a no-op there. Optional, not required: a binary built without this module yields null
// and background upload falls back to the scheduled run alone.

/** What the native worker needs to tell, without booting the app, that a run would skip. */
export type MediaTriggerSettings = {
	/** Camera upload's Cellular setting is off: wake only on a validated non-cellular network (Wi-Fi, Ethernet, VPN). */
	avoidCellular: boolean
	/** Camera upload's "Power saving mode" setting: skip while Battery Saver is on. */
	pauseOnPowerSave: boolean
	/** Camera upload's "Only while charging" setting: runs wait for the device to charge. */
	requireCharging: boolean
	/** The selected album ids (MediaStore BUCKET_IDs on Android). */
	albumIds: string[]
	/** mediaTriggerConfigKey() of the current config; a change resets the watermark. */
	configKey: string
}

type FilenMediaTriggerNativeModule = {
	enable: (avoidCellular: boolean, pauseOnPowerSave: boolean, requireCharging: boolean, albumIds: string[], configKey: string) => void
	currentGeneration: () => number | null
	commitWatermark: (generation: number, configKey: string) => void
	disable: () => void
	requestBacklogFollowUp: () => Promise<void>
	requestMediaFollowUp: () => Promise<void>
	recordRunOutcome: (uploaded: boolean, mediaTriggered: boolean) => void
	consumeTriggered: () => boolean
}

const native: FilenMediaTriggerNativeModule | null =
	Platform.OS === "android" ? requireOptionalNativeModule<FilenMediaTriggerNativeModule>("FilenMediaTrigger") : null

/**
 * Arms the media-change trigger and stores the settings its worker checks before booting the app.
 * Idempotent: a trigger already waiting for a change is kept, unless `avoidCellular` or `requireCharging` changed.
 */
export function enableMediaTrigger({ avoidCellular, pauseOnPowerSave, requireCharging, albumIds, configKey }: MediaTriggerSettings): void {
	native?.enable(avoidCellular, pauseOnPowerSave, requireCharging, albumIds, configKey)
}

/**
 * The MediaStore generation to note at the start of a camera-upload pass (Android), or null. Handed to
 * commitMediaWatermark when the pass completes. Never throws.
 */
export function currentMediaGeneration(): number | null {
	try {
		return native?.currentGeneration() ?? null
	} catch {
		return null
	}
}

/**
 * Records that a pass which started at `generation`, under the settings `configKey` identifies, uploaded
 * everything it found: the trigger then skips wakes for photos at or below it. Never throws.
 */
export function commitMediaWatermark(generation: number, configKey: string): void {
	try {
		native?.commitWatermark(generation, configKey)
	} catch {
		// Best effort: without a commit the next trigger simply wakes the app.
	}
}

/** Cancels the media-change trigger. */
export function disableMediaTrigger(): void {
	native?.disable()
}

/**
 * Asks for another background run in a few minutes, after a run stopped at its time budget with uploads
 * left. No-op unless the trigger is enabled.
 */
export function requestBacklogFollowUp(): void {
	// Async natively (it waits on WorkManager's database off the JS thread); best effort, never rejects here.
	native?.requestBacklogFollowUp().catch(() => undefined)
}

/**
 * Asks for a filtered follow-up run in a minute, after the background task dropped a media-triggered run
 * because another was active: that run's listing may predate the change. No-op unless the trigger is on.
 */
export function requestMediaFollowUp(): void {
	// Async natively, like requestBacklogFollowUp.
	native?.requestMediaFollowUp().catch(() => undefined)
}

/**
 * Reports how a background run's camera phase went, for the trigger's re-arm back-off: a media-triggered
 * run that uploaded nothing makes the next trigger wait longer, one that uploaded resets it.
 */
export function recordMediaRunOutcome({ uploaded, mediaTriggered }: { uploaded: boolean; mediaTriggered: boolean }): void {
	native?.recordRunOutcome(uploaded, mediaTriggered)
}

/** Whether the background run now starting was fired by a media change. Clears the mark. */
export function consumeMediaTrigger(): boolean {
	return native?.consumeTriggered() ?? false
}
