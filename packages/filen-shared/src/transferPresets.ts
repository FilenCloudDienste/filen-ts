// Five-tier transfer performance ladder, plus a custom chunk count (TransferPerformanceChoice). The names are shared by every Filen client, so a preset means
// the same intent everywhere; TRANSFER_PRESET_VALUES holds mobile's numbers, kept low by the iOS
// file-descriptor ceiling, and DESKTOP_WEB_TRANSFER_PRESET_VALUES holds the web's and the desktop shell's.
// concurrency caps the SDK's in-flight chunk transfers (every other request gets 4 more places), chunks is its
// file-IO chunk-buffer budget in full chunks (budget = chunks * FULL_CHUNK_BYTES) on both ladders.
// The streaming read-ahead window is capped at budget/2 and floored at one encrypted chunk (~1 MiB), so
// the 4 MiB minimum keeps a >= 2 MiB window.
// Each preset also caps how many files transfer at once (PRESET_FILES_AT_ONCE, the same on both ladders), and a user's
// Files at once choice overrides only that cap. Preset and limit labels live in each app's i18n catalog.
export const TRANSFER_PERFORMANCE_PRESETS = ["slowConnection", "batterySaver", "balanced", "performance", "maximum"] as const

export type TransferPerformancePreset = (typeof TRANSFER_PERFORMANCE_PRESETS)[number]

export const DEFAULT_TRANSFER_PERFORMANCE_PRESET: TransferPerformancePreset = "balanced"

// What a user picks: a preset, or "custom" with a chunk count of their own (at most the app's maximum preset's).
export const TRANSFER_PERFORMANCE_CHOICES = [...TRANSFER_PERFORMANCE_PRESETS, "custom"] as const

export type TransferPerformanceChoice = (typeof TRANSFER_PERFORMANCE_CHOICES)[number]

// A custom choice's buffer never drops below 4 chunks, so a download's read-ahead keeps 2.
const MIN_BUFFER_CHUNKS = 4

export const TRANSFER_PRESET_VALUES: Record<TransferPerformancePreset, { chunks: number; concurrency: number }> = {
	slowConnection: { chunks: 4, concurrency: 2 },
	batterySaver: { chunks: 4, concurrency: 4 },
	balanced: { chunks: 8, concurrency: 8 },
	performance: { chunks: 16, concurrency: 16 },
	maximum: { chunks: 32, concurrency: 32 }
}

// One full chunk as the SDK's file-IO budget counts it: 1 MiB of data plus the 28-byte encryption overhead, so a
// budget of N of these buys exactly N chunks, not N - 1.
export const FULL_CHUNK_BYTES = 1024 * 1024 + 28

// The web's ladder, also used by the desktop shell's sync and transfer clients (a browser tab or a desktop process has
// no iOS file-descriptor ceiling). chunks: the file-IO budget, in full chunks (budget = chunks * FULL_CHUNK_BYTES).
// concurrency: the cap on in-flight chunk transfers; the SDK keeps four request slots beyond it (and a pool of its own
// for locks), so listings still get requests while transfers fill the budget. rateLimitPerSec: requests started per
// second across the whole client; the SDK's own 64 would cap transfers near 64 MiB/s on every preset above battery saver.
export const DESKTOP_WEB_TRANSFER_PRESET_VALUES: Record<
	TransferPerformancePreset,
	{ chunks: number; concurrency: number; rateLimitPerSec: number }
> = {
	slowConnection: { chunks: 4, concurrency: 2, rateLimitPerSec: 64 },
	batterySaver: { chunks: 8, concurrency: 12, rateLimitPerSec: 64 },
	balanced: { chunks: 32, concurrency: 48, rateLimitPerSec: 160 },
	performance: { chunks: 64, concurrency: 96, rateLimitPerSec: 320 },
	maximum: { chunks: 128, concurrency: 160, rateLimitPerSec: 640 }
}

// The largest custom chunk count each ladder allows: its maximum preset's.
export const MOBILE_CUSTOM_CONCURRENCY_MAX = TRANSFER_PRESET_VALUES.maximum.concurrency
export const DESKTOP_WEB_CUSTOM_CONCURRENCY_MAX = DESKTOP_WEB_TRANSFER_PRESET_VALUES.maximum.concurrency

// A stored custom count made whole and kept within 1 and max; anything that is no number becomes the fallback.
export function clampCustomConcurrency(value: unknown, max: number, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(1, Math.round(value))) : fallback
}

// The values a choice stands for. Custom: exactly `customConcurrency` chunks in flight, a buffer of at least as many
// chunks, and the request rate of the lowest preset that allows that many.
export function mobileTransferValues(
	choice: TransferPerformanceChoice,
	customConcurrency: number
): { chunks: number; concurrency: number } {
	if (choice !== "custom") {
		return TRANSFER_PRESET_VALUES[choice]
	}

	const concurrency = clampCustomConcurrency(customConcurrency, MOBILE_CUSTOM_CONCURRENCY_MAX, MOBILE_CUSTOM_CONCURRENCY_MAX)

	return { chunks: Math.max(MIN_BUFFER_CHUNKS, concurrency), concurrency }
}

export function desktopWebTransferValues(
	choice: TransferPerformanceChoice,
	customConcurrency: number
): { chunks: number; concurrency: number; rateLimitPerSec: number } {
	if (choice !== "custom") {
		return DESKTOP_WEB_TRANSFER_PRESET_VALUES[choice]
	}

	const concurrency = clampCustomConcurrency(customConcurrency, DESKTOP_WEB_CUSTOM_CONCURRENCY_MAX, DESKTOP_WEB_CUSTOM_CONCURRENCY_MAX)
	const covering =
		TRANSFER_PERFORMANCE_PRESETS.find(preset => DESKTOP_WEB_TRANSFER_PRESET_VALUES[preset].concurrency >= concurrency) ?? "maximum"

	return {
		chunks: Math.max(MIN_BUFFER_CHUNKS, concurrency),
		concurrency,
		rateLimitPerSec: DESKTOP_WEB_TRANSFER_PRESET_VALUES[covering].rateLimitPerSec
	}
}

// Files transferring at once per preset, as the SDK's maxConcurrentFiles takes it (0 = no cap). Further transfers wait
// their turn in start order.
export const PRESET_FILES_AT_ONCE: Record<TransferPerformancePreset, number> = {
	slowConnection: 1,
	batterySaver: 2,
	balanced: 3,
	performance: 6,
	maximum: 0
}

// The files-at-once cap of a custom choice left on Auto.
export const CUSTOM_AUTO_FILES_AT_ONCE = 3

// The numbers the Files at once segments offer; undefined stands for Auto (the choice's own cap). A Custom value can be
// any whole number from 1 to FILES_AT_ONCE_MAX.
export const FILES_AT_ONCE_OVERRIDES = [1, 2, 3, 5, 10] as const

export const FILES_AT_ONCE_MAX = 100

// A files-at-once override: a whole number from 1 to FILES_AT_ONCE_MAX.
export type FilesAtOnceOverride = number

// The cap a choice runs with: the override when one is set, else the preset's own (custom: CUSTOM_AUTO_FILES_AT_ONCE).
export function filesAtOnceOf(choice: TransferPerformanceChoice, override: FilesAtOnceOverride | undefined): number {
	if (override !== undefined) {
		return override
	}

	return choice === "custom" ? CUSTOM_AUTO_FILES_AT_ONCE : PRESET_FILES_AT_ONCE[choice]
}

// A stored override checked by hand (for stores no schema checks): a whole number from 1 to FILES_AT_ONCE_MAX, anything
// else Auto.
export function normalizeFilesAtOnce(value: unknown): FilesAtOnceOverride | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= FILES_AT_ONCE_MAX ? value : undefined
}

// Whether an override has a segment of its own; any other is shown as Custom.
export function isFilesAtOncePreset(value: FilesAtOnceOverride): boolean {
	return (FILES_AT_ONCE_OVERRIDES as readonly number[]).includes(value)
}

// A number as typed into a field: digits with at most one decimal digit after a point or comma. Anything else (empty, a
// sign, an exponent, a word, a thousands separator, a second decimal digit) is undefined.
function parseTypedNumber(text: string): number | undefined {
	const trimmed = text.trim()

	return /^(?:\d+(?:[.,]\d?)?|[.,]\d)$/.test(trimmed) ? Number(trimmed.replace(",", ".")) : undefined
}

// A Custom files-at-once value as typed: rounded to a whole number and clamped to at most FILES_AT_ONCE_MAX; undefined
// when it is no number or below 1.
export function parseFilesAtOnceInput(text: string): FilesAtOnceOverride | undefined {
	const value = parseTypedNumber(text)

	return value === undefined || value < 1 ? undefined : Math.min(FILES_AT_ONCE_MAX, Math.round(value))
}

// The upload and download limits offered, in KB/s (1, 2, 5, 10, 25 and 50 MB/s); 0, unlimited, comes first and is kept
// out of this list.
export const TRANSFER_LIMIT_OPTIONS_KBPS = [1024, 2048, 5120, 10240, 25600, 51200] as const

// The highest bandwidth limit a client stores: TRANSFER_LIMIT_MBPS_MAX in KB/s. Desktop 4.0.2 accepted at most
// 10,000,000; rolled back to it, a stored limit above that resets the whole speed pref to its defaults.
export const TRANSFER_LIMIT_MBPS_MAX = 10_000
export const TRANSFER_KBPS_MAX = TRANSFER_LIMIT_MBPS_MAX * 1024

// The SDK refuses an upload limit below this at construction (its live setter clamps it up), so a client built with
// one gets at least this.
export const UPLOAD_KBPS_FLOOR = 16

// A limit as every helper below reads it: whole KB/s, and 0 (unlimited) for anything not a finite number of at least 1.
function wholeKbps(kbps: number): number {
	return Number.isFinite(kbps) && kbps >= 1 ? Math.floor(kbps) : 0
}

// An upload limit as the SDK takes it: unlimited stays 0, anything else is at least UPLOAD_KBPS_FLOOR.
export function uploadKbpsForSdk(kbps: number): number {
	const whole = wholeKbps(kbps)

	return whole === 0 ? 0 : Math.max(UPLOAD_KBPS_FLOOR, whole)
}

const TRANSFER_LIMIT_OPTIONS: readonly number[] = [0, ...TRANSFER_LIMIT_OPTIONS_KBPS]

// The limits a select offers for a stored one: unlimited plus the listed limits, and the stored limit in order when it
// is off the list, so an older value stays selectable and is never rewritten. Shared and read-only when no value is
// added.
export function transferLimitOptions(stored: number): readonly number[] {
	const whole = wholeKbps(stored)

	if (TRANSFER_LIMIT_OPTIONS.includes(whole)) {
		return TRANSFER_LIMIT_OPTIONS
	}

	const index = TRANSFER_LIMIT_OPTIONS.findIndex(option => option > whole)

	return index === -1
		? [...TRANSFER_LIMIT_OPTIONS, whole]
		: [...TRANSFER_LIMIT_OPTIONS.slice(0, index), whole, ...TRANSFER_LIMIT_OPTIONS.slice(index)]
}

// A Custom limit is typed in MB/s with one decimal, from TRANSFER_LIMIT_MBPS_MIN to TRANSFER_LIMIT_MBPS_MAX, and stored in
// KB/s (MB/s * 1024, rounded).
export const TRANSFER_LIMIT_MBPS_MIN = 0.1

function oneDecimal(value: number): number {
	return Math.round(value * 10) / 10
}

// Whether a limit is unlimited or one of TRANSFER_LIMIT_OPTIONS_KBPS; any other is shown as Custom.
export function isTransferLimitPreset(kbps: number): boolean {
	return TRANSFER_LIMIT_OPTIONS.includes(wholeKbps(kbps))
}

// A limit in MB/s with one decimal, as a Custom field shows it: 0 for unlimited, at least TRANSFER_LIMIT_MBPS_MIN for
// any other, so a small limit an older build stored never reads as 0.
export function transferLimitMbps(kbps: number): number {
	const whole = wholeKbps(kbps)

	return whole === 0 ? 0 : Math.max(TRANSFER_LIMIT_MBPS_MIN, oneDecimal(whole / 1024))
}

// A limit in MB/s as stored: rounded to one decimal, clamped to TRANSFER_LIMIT_MBPS_MIN..TRANSFER_LIMIT_MBPS_MAX, in
// KB/s.
export function transferLimitKbpsOfMbps(mbps: number): number {
	const clamped = Math.min(TRANSFER_LIMIT_MBPS_MAX, Math.max(TRANSFER_LIMIT_MBPS_MIN, oneDecimal(mbps)))

	return Math.round(clamped * 1024)
}

// A Custom limit as typed in MB/s, in KB/s as stored (transferLimitKbpsOfMbps): 0 is unlimited, and undefined when it
// is no number.
export function parseTransferLimitMbpsInput(text: string): number | undefined {
	const value = parseTypedNumber(text)

	if (value === undefined) {
		return undefined
	}

	return value === 0 ? 0 : transferLimitKbpsOfMbps(value)
}

// How a limit reads, for each app to format with its own strings: unlimited, whole MB/s, or KB/s.
export type TransferLimitDisplay =
	| { readonly kind: "unlimited" }
	| { readonly kind: "mbps"; readonly value: number }
	| { readonly kind: "kbps"; readonly value: number }

const UNLIMITED_DISPLAY: TransferLimitDisplay = Object.freeze({ kind: "unlimited" })

export function transferLimitDisplay(kbps: number): TransferLimitDisplay {
	const whole = wholeKbps(kbps)

	if (whole === 0) {
		return UNLIMITED_DISPLAY
	}

	return whole % 1024 === 0 ? { kind: "mbps", value: whole / 1024 } : { kind: "kbps", value: whole }
}
