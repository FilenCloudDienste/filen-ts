import type { DesktopFilesAtOnce, DesktopPrefs, DesktopPrefsPatch, DesktopSpeed } from "@filen/shared/desktop"
import type { JsClientConfig } from "@filen/sdk-rs"
import type { TransferPerformanceChoice } from "@filen/shared"
import {
	DEFAULT_TRANSFER_PREFERENCES,
	buildJsClientConfig,
	getAppliedTransferConfig,
	rememberAppliedTransferConfig,
	type TransferClientConfig,
	type TransferPreferences
} from "@/features/settings/lib/transferConfig"
import type { TransferSettingsChange, TransferSettingsValue } from "@/features/settings/lib/transferSettings"
import { forgetSwClientHandoff } from "@/features/drive/lib/saveDownload"
import { sdkApi } from "@/lib/sdk/client"
import { log } from "@/lib/log"
import { useDesktopPrefs } from "@/features/desktop/lib/prefs"

// In the desktop app the shell's prefs (Settings › Desktop) are the page's transfer settings: the Transfers card drives
// this page's client (and the service worker's and thumbnail worker's, which follow it) besides the native host's
// transfers client, the Sync card the host's sync client. The web's own record (settings.transferConfig.v1) is the
// browser's and is neither read nor written here.

export type DesktopTransferCard = keyof DesktopSpeed

// What one card shows for the prefs.
export function desktopTransferSettingsValue(prefs: DesktopPrefs, card: DesktopTransferCard): TransferSettingsValue {
	return { ...prefs.speed[card], filesAtOnce: prefs.filesAtOnce?.[card] }
}

// The patch for one change in a card. main replaces `speed` and `filesAtOnce` whole, so each carries both cards: the
// other card's values go back as they are. A custom count is kept while a preset is picked, and Auto drops the stored
// override.
export function desktopTransferPatch(prefs: DesktopPrefs, card: DesktopTransferCard, change: TransferSettingsChange): DesktopPrefsPatch {
	const speed = prefs.speed[card]

	switch (change.kind) {
		case "filesAtOnce": {
			const other: DesktopTransferCard = card === "transfers" ? "sync" : "transfers"
			const kept = prefs.filesAtOnce?.[other]
			const filesAtOnce: DesktopFilesAtOnce = {}

			if (change.filesAtOnce !== undefined) {
				filesAtOnce[card] = change.filesAtOnce
			}

			if (kept !== undefined) {
				filesAtOnce[other] = kept
			}

			return { filesAtOnce }
		}
		case "preset":
			return { speed: { ...prefs.speed, [card]: { ...speed, preset: change.preset } } }
		case "customConcurrency":
			return { speed: { ...prefs.speed, [card]: { ...speed, preset: "custom", customConcurrency: change.customConcurrency } } }
		case "uploadKbps":
			return { speed: { ...prefs.speed, [card]: { ...speed, uploadKbps: change.kbps } } }
		case "downloadKbps":
			return { speed: { ...prefs.speed, [card]: { ...speed, downloadKbps: change.kbps } } }
	}
}

// The Transfers card as this page's preferences; null (the prefs could not be read) is the default preset.
function pageTransferPreferences(prefs: DesktopPrefs | null): TransferPreferences {
	if (prefs === null) {
		return DEFAULT_TRANSFER_PREFERENCES
	}

	const { preset, customConcurrency, uploadKbps, downloadKbps } = prefs.speed.transfers
	const filesAtOnce = prefs.filesAtOnce?.transfers

	return filesAtOnce === undefined
		? { preset, customConcurrency, uploadKbps, downloadKbps }
		: { preset, customConcurrency, filesAtOnce, uploadKbps, downloadKbps }
}

// Whether the page client holds the Transfers card's files at once itself: only while the host has failed, so its
// uploads can take no turn (features/desktop/lib/fileTurns.ts).
let pageCapsFiles = false

// The page client's transfer config in the desktop app: the Transfers card's preset and its full bandwidth limits,
// uncapped. This is the one place that decides the page client's cap: its uploads take their turn from the host's
// transfers client (workers/fileTurns.ts), which holds the Transfers card's files at once for both; while the host has
// failed, the page client holds them itself.
export function desktopPageTransferConfig(prefs: DesktopPrefs | null): { config: TransferClientConfig; preset: TransferPerformanceChoice } {
	const transfer = pageTransferPreferences(prefs)
	const config = buildJsClientConfig(transfer)

	return { config: pageCapsFiles ? config : { ...config, maxConcurrentFiles: 0 }, preset: transfer.preset }
}

// The host failed (true) or runs again and the uploads that went on without turns have settled (false): sets the page
// client's cap to match, with the prefs the page holds (the default preset when they could not be read).
export async function setDesktopPageFilesCap(capped: boolean): Promise<void> {
	pageCapsFiles = capped

	const { config, preset } = desktopPageTransferConfig(useDesktopPrefs.getState().prefs)

	if (!sameConfig(config, getAppliedTransferConfig())) {
		await sdkApi.applyTransferConfig(config)
		forgetSwClientHandoff()
	}

	rememberAppliedTransferConfig(config, preset)
}

function sameConfig(config: TransferClientConfig, applied: JsClientConfig): boolean {
	return (
		config.concurrency === applied.concurrency &&
		config.fileIoMemoryBudget === applied.fileIoMemoryBudget &&
		config.rateLimitPerSec === applied.rateLimitPerSec &&
		config.maxConcurrentFiles === applied.maxConcurrentFiles &&
		config.uploadBandwidthKilobytesPerSec === applied.uploadBandwidthKilobytesPerSec &&
		config.downloadBandwidthKilobytesPerSec === applied.downloadBandwidthKilobytesPerSec
	)
}

// Sets the prefs' page config on the running client once main stored them, and only then makes it the applied one the
// service worker's and thumbnail worker's clients are handed (the service worker's again before its next download).
// Nothing is applied when the config is unchanged (a Sync card change, or a preset with the same numbers). Rejects when
// the worker cannot apply it; the applied config stays the one the client runs, so the same change is tried again.
export async function applyDesktopPageTransferConfig(prefs: DesktopPrefs): Promise<void> {
	const { config, preset } = desktopPageTransferConfig(prefs)

	if (!sameConfig(config, getAppliedTransferConfig())) {
		await sdkApi.applyTransferConfig(config)
		forgetSwClientHandoff()
	}

	rememberAppliedTransferConfig(config, preset)
}

// Whether boot built the page client from the default preset because the prefs could not be read.
let onBootFallback = false

// The page client's config at boot, from the prefs read then (null: unreadable, the default preset).
export function desktopBootTransferConfig(prefs: DesktopPrefs | null): { config: TransferClientConfig; preset: TransferPerformanceChoice } {
	onBootFallback = prefs === null

	return desktopPageTransferConfig(prefs)
}

// A later read of the prefs (the Desktop page's) after boot fell back: sets them on the client once. Nothing after a
// boot that read them.
export function reconcileDesktopBootFallback(prefs: DesktopPrefs): void {
	if (!onBootFallback) {
		return
	}

	onBootFallback = false

	applyDesktopPageTransferConfig(prefs).catch((error: unknown) => {
		log.warn("desktop", "transfer settings could not be applied", error)
	})
}
