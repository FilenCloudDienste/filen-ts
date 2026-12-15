import { type, type Type } from "arktype"
import type { JsClientConfig } from "@filen/sdk-rs"
import { kvPreference } from "@/lib/storage/preference"
import {
	DESKTOP_WEB_CUSTOM_CONCURRENCY_MAX,
	DESKTOP_WEB_TRANSFER_PRESET_VALUES,
	FULL_CHUNK_BYTES,
	TRANSFER_KBPS_MAX,
	TRANSFER_PERFORMANCE_CHOICES,
	type FilesAtOnceOverride,
	type TransferPerformanceChoice,
	DEFAULT_TRANSFER_PERFORMANCE_PRESET,
	desktopWebTransferValues,
	filesAtOnceOf,
	normalizeFilesAtOnce,
	uploadKbpsForSdk
} from "@filen/shared"
import type { TransferSettingsChange, TransferSettingsValue } from "@/features/settings/lib/transferSettings"

// Advanced settings → transfer performance preset. Scoped to THIS web app's own uploads/downloads
// (the worker-held wasm Client every drive/notes/chats transfer runs through) — worded that way
// everywhere this reaches the UI, since the app also serves as the Electron frontend. In the desktop app this record is
// neither read nor written: the page's client follows the Transfers card of Settings › Desktop, as the native host's
// transfers client does, and the host's sync client its Sync card (features/desktop/lib/transferPrefs.ts), all applied
// live, on the same ladder as this one.
//
// A change applies at once: the worker sets it on the signed-in client through the wasm `Client`'s live
// setters (`setConcurrency`, `setFileIoMemoryBudget`, `setRequestRateLimit`, `setMaxConcurrentFiles`,
// `setBandwidthLimits`; sdk.worker.ts's `applyTransferConfig`), and the service worker's download client is
// handed over again with it before the next download (features/drive/lib/saveDownload.ts).
//
// The bandwidth limits pace whole chunks on the web: a chunk goes out or comes in at the link's speed and the
// next waits its turn, so a limit holds on average over chunks. Previews, thumbnails, streams and the service
// worker's single-file downloads run interactive inside the SDK: they take no file place and are never paced.
//
// The preset NAMES come from @filen/shared, so a stored choice and its label mean the same on every
// client; the numbers behind them are DESKTOP_WEB_TRANSFER_PRESET_VALUES (@filen/shared), shared with the
// desktop shell. Mobile's ladder is held low by the iOS file-descriptor ceiling, which a browser tab does not have.

// `customConcurrency`: the chunks in flight while `preset` is "custom", kept while another preset is chosen; missing
// until a custom count was first set. `filesAtOnce`: the files transferring at once, missing for Auto (the preset's
// own). `uploadKbps` / `downloadKbps`: the bandwidth limits in KB/s, missing or 0 for unlimited. The later three are
// optional so a record stored before them reads as it was, and an older build ignores them.
export interface TransferPreferences {
	preset: TransferPerformanceChoice
	customConcurrency?: number
	filesAtOnce?: FilesAtOnceOverride
	uploadKbps?: number
	downloadKbps?: number
}

export const DEFAULT_TRANSFER_PREFERENCES: TransferPreferences = {
	preset: DEFAULT_TRANSFER_PERFORMANCE_PRESET
}

// The record as stored: only the preset is checked strictly. The optional fields are read one by one
// (readTransferPreferences), so a value a newer build wrote, or one off today's range, costs only that field and
// never the record.
interface StoredTransferPreferences {
	preset: TransferPerformanceChoice
	customConcurrency?: unknown
	filesAtOnce?: unknown
	uploadKbps?: unknown
	downloadKbps?: unknown
}

const storedTransferPreferencesSchema: Type<StoredTransferPreferences> = type({
	preset: type.enumerated(...TRANSFER_PERFORMANCE_CHOICES),
	"customConcurrency?": "unknown",
	"filesAtOnce?": "unknown",
	"uploadKbps?": "unknown",
	"downloadKbps?": "unknown"
})

// A stored number as a whole one within [min, max], or undefined when it is no finite number.
function wholeWithin(value: unknown, min: number, max: number): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : undefined
}

// The preferences a stored record holds: a files-at-once value that is no whole number from 1 to FILES_AT_ONCE_MAX is
// Auto, a limit or custom count out of range is clamped into it, and anything that is no number is left out.
export function readTransferPreferences(stored: StoredTransferPreferences): TransferPreferences {
	const prefs: TransferPreferences = { preset: stored.preset }
	const customConcurrency = wholeWithin(stored.customConcurrency, 1, DESKTOP_WEB_CUSTOM_CONCURRENCY_MAX)
	const filesAtOnce = normalizeFilesAtOnce(stored.filesAtOnce)
	const uploadKbps = wholeWithin(stored.uploadKbps, 0, TRANSFER_KBPS_MAX)
	const downloadKbps = wholeWithin(stored.downloadKbps, 0, TRANSFER_KBPS_MAX)

	if (customConcurrency !== undefined) {
		prefs.customConcurrency = customConcurrency
	}

	if (filesAtOnce !== undefined) {
		prefs.filesAtOnce = filesAtOnce
	}

	if (uploadKbps !== undefined) {
		prefs.uploadKbps = uploadKbps
	}

	if (downloadKbps !== undefined) {
		prefs.downloadKbps = downloadKbps
	}

	return prefs
}

// The custom count in effect: the stored one, else what the default preset runs.
export function customConcurrencyOf(prefs: TransferPreferences): number {
	return prefs.customConcurrency ?? DESKTOP_WEB_TRANSFER_PRESET_VALUES[DEFAULT_TRANSFER_PERFORMANCE_PRESET].concurrency
}

const storedTransferPreferences = kvPreference<StoredTransferPreferences>({
	key: "settings.transferConfig.v1",
	schema: storedTransferPreferencesSchema,
	fallback: DEFAULT_TRANSFER_PREFERENCES
})

export async function getTransferPreferences(): Promise<TransferPreferences> {
	return readTransferPreferences(await storedTransferPreferences.get())
}

export function setTransferPreferences(next: TransferPreferences): Promise<void> {
	return storedTransferPreferences.set(next)
}

// What the Transfers card shows for the stored preferences.
export function transferSettingsValueOf(prefs: TransferPreferences): TransferSettingsValue {
	return {
		preset: prefs.preset,
		customConcurrency: customConcurrencyOf(prefs),
		filesAtOnce: prefs.filesAtOnce,
		uploadKbps: prefs.uploadKbps ?? 0,
		downloadKbps: prefs.downloadKbps ?? 0
	}
}

// The preferences after one change in the Transfers card. Only the changed field is written: a custom count is kept
// while a preset is picked, and Auto drops the stored override.
export function withTransferChange(prefs: TransferPreferences, change: TransferSettingsChange): TransferPreferences {
	switch (change.kind) {
		case "preset":
			return { ...prefs, preset: change.preset }
		case "customConcurrency":
			return { ...prefs, preset: "custom", customConcurrency: change.customConcurrency }
		case "filesAtOnce": {
			const next = { ...prefs }

			if (change.filesAtOnce === undefined) {
				delete next.filesAtOnce
			} else {
				next.filesAtOnce = change.filesAtOnce
			}

			return next
		}
		case "uploadKbps":
			return { ...prefs, uploadKbps: change.kbps }
		case "downloadKbps":
			return { ...prefs, downloadKbps: change.kbps }
	}
}

// The JsClientConfig fields the preferences set, every one present: what the client is built with at boot and
// what the worker's applyTransferConfig sets on the running client.
export interface TransferClientConfig {
	concurrency: number
	fileIoMemoryBudget: number
	rateLimitPerSec: number
	maxConcurrentFiles: number
	uploadBandwidthKilobytesPerSec: number
	downloadBandwidthKilobytesPerSec: number
}

// Pure choice -> JsClientConfig mapping, called from boot.ts (main thread, after the preference is
// read from kv) and from the settings row, and unit-tested without touching the worker or wasm at all.
export function buildJsClientConfig(prefs: TransferPreferences): TransferClientConfig {
	const { chunks, concurrency, rateLimitPerSec } = desktopWebTransferValues(prefs.preset, customConcurrencyOf(prefs))

	return {
		concurrency,
		fileIoMemoryBudget: chunks * FULL_CHUNK_BYTES,
		rateLimitPerSec,
		maxConcurrentFiles: filesAtOnceOf(prefs.preset, prefs.filesAtOnce),
		uploadBandwidthKilobytesPerSec: uploadKbpsForSdk(prefs.uploadKbps ?? 0),
		downloadBandwidthKilobytesPerSec: prefs.downloadKbps ?? 0
	}
}

// The transfer config this page's client was built with, so the service worker's own client, which runs
// the downloads FSA cannot, gets the same one rather than a preset changed since this page loaded.
let appliedTransferConfig: JsClientConfig = buildJsClientConfig(DEFAULT_TRANSFER_PREFERENCES)
// Its preset's name, for the diagnostics log.
let appliedTransferPreset: TransferPerformanceChoice = DEFAULT_TRANSFER_PREFERENCES.preset

export function rememberAppliedTransferConfig(config: JsClientConfig, preset: TransferPerformanceChoice): void {
	appliedTransferConfig = config
	appliedTransferPreset = preset
}

export function getAppliedTransferPreset(): TransferPerformanceChoice {
	return appliedTransferPreset
}

export function getAppliedTransferConfig(): JsClientConfig {
	return appliedTransferConfig
}
