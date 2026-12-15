import secureStore, { useSecureStore } from "@/lib/secureStore"
import { LogLevel, type JsClientConfig } from "@filen/sdk-rs"
import {
	TRANSFER_PERFORMANCE_CHOICES,
	type TransferPerformanceChoice,
	DEFAULT_TRANSFER_PERFORMANCE_PRESET,
	TRANSFER_PRESET_VALUES,
	FULL_CHUNK_BYTES,
	MOBILE_CUSTOM_CONCURRENCY_MAX,
	clampCustomConcurrency,
	mobileTransferValues,
	filesAtOnceOf,
	normalizeFilesAtOnce,
	transferLimitMbps,
	uploadKbpsForSdk,
	TRANSFER_KBPS_MAX,
	type FilesAtOnceOverride
} from "@filen/shared"

// Holds a TransferPerformanceChoice (a preset name, or "custom").
export const TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY = "transfers.performancePreset"
// The chunk count the "custom" choice stands for.
export const TRANSFER_CUSTOM_CONCURRENCY_SECURE_STORE_KEY = "transfers.customConcurrency"
export const TRANSFER_UPLOAD_LIMIT_KBPS_SECURE_STORE_KEY = "transfers.uploadLimitKbps"
export const TRANSFER_DOWNLOAD_LIMIT_KBPS_SECURE_STORE_KEY = "transfers.downloadLimitKbps"
// A FilesAtOnceOverride; absent (or null, or anything else) is Auto: the choice's own cap.
export const TRANSFER_FILES_AT_ONCE_SECURE_STORE_KEY = "transfers.filesAtOnce"

// API request-rate governor (requests/sec). Not user-tunable — pinned to today's value.
export const SDK_RATE_LIMIT_PER_SEC = 128

export type ResolvedTransferConfig = {
	concurrency: number
	fileIoMemoryBudget: bigint
	maxParallelRequests: number
	maxIoMemoryUsage: number
	uploadKbps: number | undefined
	downloadKbps: number | undefined
	// Files transferring at once, as the SDK takes it (0 = no cap).
	maxConcurrentFiles: number
}

// A custom count that was never set (or is unreadable) starts at the default preset's.
export const DEFAULT_CUSTOM_CONCURRENCY = TRANSFER_PRESET_VALUES[DEFAULT_TRANSFER_PERFORMANCE_PRESET].concurrency

// concurrency (from mobileTransferValues) caps the SDK's in-flight chunk transfers; every other
// request (listings, renames, upload/done, bulk calls) has 4 more places chunks never take, so the
// client holds at most concurrency + 4 requests (plus lock requests) at once. Under HTTP/1.1 each
// in-flight request tends to hold its own socket = one file descriptor, and the SAME client backs the
// localhost video HTTP provider — so the chunk cap is shared between bulk transfers and video
// streaming. iOS's default file-descriptor soft limit is low (historically 256), and the provider +
// SQLite + the expo-image disk cache all draw from the same table; the previous top presets (224/256)
// could exhaust it → EMFILE surfacing as "could not load this file" + choppy / slow video. The ladder
// is deliberately conservative (2/4/8/16/32, custom at most 32) — even "maximum" (32, 36 requests with the headroom) sits
// at 2× the SDK's own default (16) and leaves a huge FD margin on iOS,
// prioritising reliable video streaming over peak bulk-transfer parallelism. maxParallelRequests /
// maxIoMemoryUsage below are mirrored (no consumer found in the pinned SDK, but set to avoid any
// regression — see the design doc).
export type ResolvedTransferValues = {
	concurrency: number
	fileIoMemoryBudget: bigint
	maxParallelRequests: number
	maxIoMemoryUsage: number
}

export function resolveTransferValues(choice: TransferPerformanceChoice, customConcurrency: number): ResolvedTransferValues {
	const { chunks, concurrency } = mobileTransferValues(choice, customConcurrency)
	// Full chunks with their encryption overhead, as on desktop and web: N MiB would buy only N - 1 chunks.
	const bytes = chunks * FULL_CHUNK_BYTES

	return {
		concurrency,
		fileIoMemoryBudget: BigInt(bytes),
		maxParallelRequests: concurrency,
		maxIoMemoryUsage: bytes
	}
}

export const DEFAULT_RESOLVED_TRANSFER_CONFIG: ResolvedTransferConfig = {
	...resolveTransferValues(DEFAULT_TRANSFER_PERFORMANCE_PRESET, DEFAULT_CUSTOM_CONCURRENCY),
	uploadKbps: undefined,
	downloadKbps: undefined,
	maxConcurrentFiles: filesAtOnceOf(DEFAULT_TRANSFER_PERFORMANCE_PRESET, undefined)
}

export function normalizeTransferChoice(value: unknown): TransferPerformanceChoice {
	return TRANSFER_PERFORMANCE_CHOICES.includes(value as TransferPerformanceChoice)
		? (value as TransferPerformanceChoice)
		: DEFAULT_TRANSFER_PERFORMANCE_PRESET
}

export function normalizeCustomConcurrency(value: unknown): number {
	return clampCustomConcurrency(value, MOBILE_CUSTOM_CONCURRENCY_MAX, DEFAULT_CUSTOM_CONCURRENCY)
}

// A typed custom count: a whole number within 1..MOBILE_CUSTOM_CONCURRENCY_MAX, else null.
export function parseCustomConcurrency(input: string): number | null {
	const trimmed = input.trim()

	if (!/^\d+$/.test(trimmed)) {
		return null
	}

	const value = Number(trimmed)

	return value >= 1 && value <= MOBILE_CUSTOM_CONCURRENCY_MAX ? value : null
}

// A stored limit in whole KB/s, at most TRANSFER_KBPS_MAX; null (unlimited) or anything below 1 KB/s is no limit.
export function normalizeKbps(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.min(TRANSFER_KBPS_MAX, Math.floor(value)) : undefined
}

// An upload limit as a client is built with it: undefined for unlimited, else at least the SDK's floor.
export function uploadLimitForConfig(kbps: number | null | undefined): number | undefined {
	const sdkKbps = uploadKbpsForSdk(kbps ?? 0)

	return sdkKbps === 0 ? undefined : sdkKbps
}

// Non-reactive one-shot read for boot/auth (mirrors theme.ts getInitialThemeSetting).
export async function getResolvedTransferConfig(): Promise<ResolvedTransferConfig> {
	const [choiceRaw, customRaw, uploadRaw, downloadRaw, filesAtOnceRaw] = await Promise.all([
		secureStore.get<TransferPerformanceChoice>(TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY),
		secureStore.get<number>(TRANSFER_CUSTOM_CONCURRENCY_SECURE_STORE_KEY),
		secureStore.get<number | null>(TRANSFER_UPLOAD_LIMIT_KBPS_SECURE_STORE_KEY),
		secureStore.get<number | null>(TRANSFER_DOWNLOAD_LIMIT_KBPS_SECURE_STORE_KEY),
		secureStore.get<FilesAtOnceOverride | null>(TRANSFER_FILES_AT_ONCE_SECURE_STORE_KEY)
	])
	const choice = normalizeTransferChoice(choiceRaw)

	return {
		...resolveTransferValues(choice, normalizeCustomConcurrency(customRaw)),
		uploadKbps: normalizeKbps(uploadRaw),
		downloadKbps: normalizeKbps(downloadRaw),
		maxConcurrentFiles: filesAtOnceOf(choice, normalizeFilesAtOnce(filesAtOnceRaw))
	}
}

export function buildJsClientConfig(resolved: ResolvedTransferConfig): JsClientConfig {
	return {
		concurrency: resolved.concurrency,
		rateLimitPerSec: SDK_RATE_LIMIT_PER_SEC,
		uploadBandwidthKilobytesPerSec: uploadLimitForConfig(resolved.uploadKbps),
		downloadBandwidthKilobytesPerSec: resolved.downloadKbps,
		logLevel: LogLevel.Info,
		fileIoMemoryBudget: resolved.fileIoMemoryBudget,
		// Left undefined on purpose: the app's own thumbnail pipeline runs under the SDK's defaults —
		// 64 MiB per decode, 64 MiB max source, 2 concurrent decodes — and since every image thumbnail
		// is now an SDK decode (remote or from a local path), those defaults really are the single
		// source of truth for an app process. Only the video frame still goes through the manipulator,
		// which decodes whole images through UIImage/Glide, far above that. The provider extensions
		// receive an explicit per-host budget through auth.json (fileProvider.ts).
		thumbnailMemBudget: undefined,
		thumbnailMaxSourceBytes: undefined,
		thumbnailDecodeConcurrency: undefined,
		// The app runs no archive jobs: the platform defaults (one job at a time on mobile) stay.
		archiveCodecMemBudget: undefined,
		archiveJobConcurrency: undefined,
		// The app opens no archive readers: the platform default (64 MiB on iOS and Android) stays.
		archiveRetainedBudget: undefined,
		// The SDK's 5 ms default: concurrent calls to a route with a bulk twin go out as one request
		// (fewer API requests for bulk actions); the first call of a burst is never delayed.
		batchWindowMs: undefined,
		// The authed client shares this state, so the cap reaches it too; a change applies live
		// through setMaxConcurrentFiles (auth.applyFilesAtOnce).
		maxConcurrentFiles: resolved.maxConcurrentFiles
	}
}

// The live setBandwidthLimits setter takes required u32s where 0 = unlimited (NonZeroU32::new(0) → None).
export function bandwidthKbpsToSdkArg(kbps: number | null | undefined): number {
	return kbps ?? 0
}

// Mobile stores an unlimited limit as null; the shared helpers and the SDK take 0. These two are the only crossing.
export function storedLimitToKbps(stored: number | null): number {
	return stored ?? 0
}

export function kbpsToStoredLimit(kbps: number): number | null {
	return kbps === 0 ? null : kbps
}

// MB/s with at most one decimal (a listed limit is a whole number), as a Custom field shows it.
export function transferLimitLabel(stored: number | null, unlimitedLabel: string): string {
	const mbps = transferLimitMbps(storedLimitToKbps(stored))

	return mbps === 0 ? unlimitedLabel : `${mbps} MB/s`
}

export function useTransferPerformanceChoice(): [
	TransferPerformanceChoice,
	(next: TransferPerformanceChoice | ((prev: TransferPerformanceChoice) => TransferPerformanceChoice)) => void
] {
	return useSecureStore<TransferPerformanceChoice>(TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY, DEFAULT_TRANSFER_PERFORMANCE_PRESET)
}

export function useCustomConcurrency(): [number, (next: number | ((prev: number) => number)) => void] {
	return useSecureStore<number>(TRANSFER_CUSTOM_CONCURRENCY_SECURE_STORE_KEY, DEFAULT_CUSTOM_CONCURRENCY)
}

export function useUploadLimitKbps(): [number | null, (next: number | null | ((prev: number | null) => number | null)) => void] {
	return useSecureStore<number | null>(TRANSFER_UPLOAD_LIMIT_KBPS_SECURE_STORE_KEY, null)
}

export function useDownloadLimitKbps(): [number | null, (next: number | null | ((prev: number | null) => number | null)) => void] {
	return useSecureStore<number | null>(TRANSFER_DOWNLOAD_LIMIT_KBPS_SECURE_STORE_KEY, null)
}

export function useFilesAtOnce(): [FilesAtOnceOverride | null, (next: FilesAtOnceOverride | null | ((prev: FilesAtOnceOverride | null) => FilesAtOnceOverride | null)) => void] {
	return useSecureStore<FilesAtOnceOverride | null>(TRANSFER_FILES_AT_ONCE_SECURE_STORE_KEY, null)
}
