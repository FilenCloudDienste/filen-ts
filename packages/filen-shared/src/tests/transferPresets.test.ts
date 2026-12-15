import { describe, it, expect } from "vitest"
import {
	CUSTOM_AUTO_FILES_AT_ONCE,
	DEFAULT_TRANSFER_PERFORMANCE_PRESET,
	FILES_AT_ONCE_MAX,
	FILES_AT_ONCE_OVERRIDES,
	PRESET_FILES_AT_ONCE,
	TRANSFER_KBPS_MAX,
	TRANSFER_LIMIT_MBPS_MAX,
	TRANSFER_LIMIT_MBPS_MIN,
	TRANSFER_LIMIT_OPTIONS_KBPS,
	UPLOAD_KBPS_FLOOR,
	filesAtOnceOf,
	isFilesAtOncePreset,
	isTransferLimitPreset,
	normalizeFilesAtOnce,
	parseFilesAtOnceInput,
	parseTransferLimitMbpsInput,
	transferLimitKbpsOfMbps,
	transferLimitMbps,
	transferLimitDisplay,
	transferLimitOptions,
	uploadKbpsForSdk,
	DESKTOP_WEB_TRANSFER_PRESET_VALUES,
	FULL_CHUNK_BYTES,
	TRANSFER_PRESET_VALUES,
	clampCustomConcurrency,
	desktopWebTransferValues,
	mobileTransferValues
} from "@filen/shared"

describe("TRANSFER_PRESET_VALUES", () => {
	it("maps the five tiers to their concurrency + buffered chunk counts", () => {
		expect(TRANSFER_PRESET_VALUES).toEqual({
			slowConnection: { chunks: 4, concurrency: 2 },
			batterySaver: { chunks: 4, concurrency: 4 },
			balanced: { chunks: 8, concurrency: 8 },
			performance: { chunks: 16, concurrency: 16 },
			maximum: { chunks: 32, concurrency: 32 }
		})
	})

	it("buffers at least as many chunks as are in flight, and at least four, on every preset", () => {
		for (const values of Object.values(TRANSFER_PRESET_VALUES)) {
			expect(values.chunks).toBeGreaterThanOrEqual(Math.max(4, values.concurrency))
		}
	})
})

describe("DEFAULT_TRANSFER_PERFORMANCE_PRESET", () => {
	it("is 'balanced'", () => {
		expect(DEFAULT_TRANSFER_PERFORMANCE_PRESET).toBe("balanced")
	})
})

describe("DESKTOP_WEB_TRANSFER_PRESET_VALUES", () => {
	it("pins the web and desktop ladder", () => {
		expect(DESKTOP_WEB_TRANSFER_PRESET_VALUES).toEqual({
			slowConnection: { chunks: 4, concurrency: 2, rateLimitPerSec: 64 },
			batterySaver: { chunks: 8, concurrency: 12, rateLimitPerSec: 64 },
			balanced: { chunks: 32, concurrency: 48, rateLimitPerSec: 160 },
			performance: { chunks: 64, concurrency: 96, rateLimitPerSec: 320 },
			maximum: { chunks: 128, concurrency: 160, rateLimitPerSec: 640 }
		})
	})

	it("buffers at least four chunks on every preset", () => {
		for (const values of Object.values(DESKTOP_WEB_TRANSFER_PRESET_VALUES)) {
			expect(values.chunks).toBeGreaterThanOrEqual(4)
		}
	})

	it("counts a full chunk with its encryption overhead", () => {
		expect(FULL_CHUNK_BYTES).toBe(1_048_604)
	})
})

describe("custom transfer values", () => {
	it("returns a preset's own values for a preset", () => {
		expect(desktopWebTransferValues("balanced", 3)).toBe(DESKTOP_WEB_TRANSFER_PRESET_VALUES.balanced)
		expect(mobileTransferValues("maximum", 3)).toBe(TRANSFER_PRESET_VALUES.maximum)
	})

	it("runs exactly the custom count of chunks, with at least four buffered and the covering preset's rate", () => {
		expect(desktopWebTransferValues("custom", 1)).toEqual({ chunks: 4, concurrency: 1, rateLimitPerSec: 64 })
		expect(desktopWebTransferValues("custom", 13)).toEqual({ chunks: 13, concurrency: 13, rateLimitPerSec: 160 })
		expect(desktopWebTransferValues("custom", 160)).toEqual({ chunks: 160, concurrency: 160, rateLimitPerSec: 640 })
		expect(mobileTransferValues("custom", 1)).toEqual({ chunks: 4, concurrency: 1 })
		expect(mobileTransferValues("custom", 20)).toEqual({ chunks: 20, concurrency: 20 })
	})

	it("keeps a custom count within 1 and the ladder's maximum", () => {
		expect(desktopWebTransferValues("custom", 0).concurrency).toBe(1)
		expect(desktopWebTransferValues("custom", 999).concurrency).toBe(160)
		expect(mobileTransferValues("custom", 999).concurrency).toBe(32)
		expect(clampCustomConcurrency(2.6, 32, 8)).toBe(3)
		expect(clampCustomConcurrency("x", 32, 8)).toBe(8)
		expect(clampCustomConcurrency(Number.NaN, 32, 8)).toBe(8)
	})
})

describe("files at once", () => {
	it("caps each preset, with no cap on maximum", () => {
		expect(PRESET_FILES_AT_ONCE).toEqual({ slowConnection: 1, batterySaver: 2, balanced: 3, performance: 6, maximum: 0 })
		expect(filesAtOnceOf("slowConnection", undefined)).toBe(1)
		expect(filesAtOnceOf("batterySaver", undefined)).toBe(2)
		expect(filesAtOnceOf("balanced", undefined)).toBe(3)
		expect(filesAtOnceOf("performance", undefined)).toBe(6)
		expect(filesAtOnceOf("maximum", undefined)).toBe(0)
	})

	it("caps a custom choice on Auto at 3", () => {
		expect(CUSTOM_AUTO_FILES_AT_ONCE).toBe(3)
		expect(filesAtOnceOf("custom", undefined)).toBe(3)
	})

	it("lets an override win over every choice", () => {
		expect(FILES_AT_ONCE_OVERRIDES).toEqual([1, 2, 3, 5, 10])
		expect(filesAtOnceOf("maximum", 1)).toBe(1)
		expect(filesAtOnceOf("slowConnection", 10)).toBe(10)
		expect(filesAtOnceOf("custom", 5)).toBe(5)
	})

	it("keeps any whole number from 1 to 100 when normalizing, a stored segment value as it is", () => {
		expect(FILES_AT_ONCE_MAX).toBe(100)

		for (const value of [...FILES_AT_ONCE_OVERRIDES, 4, 7, 99, 100]) {
			expect(normalizeFilesAtOnce(value)).toBe(value)
		}

		for (const value of [0, 101, "3", Number.NaN, Number.POSITIVE_INFINITY, 2.5, -1, null, undefined, {}]) {
			expect(normalizeFilesAtOnce(value)).toBeUndefined()
		}
	})

	it("tells a segment value from a custom one", () => {
		expect(FILES_AT_ONCE_OVERRIDES.every(isFilesAtOncePreset)).toBe(true)
		expect([4, 6, 100].some(isFilesAtOncePreset)).toBe(false)
	})

	it("reads a typed custom value rounded and clamped, and rejects junk", () => {
		expect(parseFilesAtOnceInput("7")).toBe(7)
		expect(parseFilesAtOnceInput(" 42 ")).toBe(42)
		expect(parseFilesAtOnceInput("7.6")).toBe(8)
		expect(parseFilesAtOnceInput("7,4")).toBe(7)
		expect(parseFilesAtOnceInput("1.0")).toBe(1)
		expect(parseFilesAtOnceInput("500")).toBe(100)

		for (const text of ["", " ", "0", "0.9", "-3", "+3", "1e2", "abc", "3x", "1.2.3", ".", "1,000", "7.25"]) {
			expect(parseFilesAtOnceInput(text), text).toBeUndefined()
		}
	})
})

describe("transfer limits", () => {
	it("offers unlimited and 1, 2, 5, 10, 25 and 50 MB/s", () => {
		expect(TRANSFER_LIMIT_OPTIONS_KBPS).toEqual([1024, 2048, 5120, 10240, 25600, 51200])
		expect(transferLimitOptions(0)).toEqual([0, 1024, 2048, 5120, 10240, 25600, 51200])
		expect(transferLimitOptions(5120)).toBe(transferLimitOptions(0))
	})

	it("keeps an off-list stored limit once, in order", () => {
		expect(transferLimitOptions(3000)).toEqual([0, 1024, 2048, 3000, 5120, 10240, 25600, 51200])
		expect(transferLimitOptions(500)).toEqual([0, 500, 1024, 2048, 5120, 10240, 25600, 51200])
		expect(transferLimitOptions(TRANSFER_KBPS_MAX)).toEqual([0, 1024, 2048, 5120, 10240, 25600, 51200, TRANSFER_KBPS_MAX])
		expect(transferLimitOptions(0)).toHaveLength(7)
	})

	it("floors a set upload limit at 16 for the SDK and leaves unlimited alone", () => {
		expect(UPLOAD_KBPS_FLOOR).toBe(16)
		expect(uploadKbpsForSdk(0)).toBe(0)

		for (let kbps = 1; kbps <= 15; kbps++) {
			expect(uploadKbpsForSdk(kbps)).toBe(16)
		}

		expect(uploadKbpsForSdk(16)).toBe(16)
		expect(uploadKbpsForSdk(1024)).toBe(1024)
	})

	it("describes a limit as unlimited, whole MB/s or KB/s", () => {
		expect(transferLimitDisplay(0)).toEqual({ kind: "unlimited" })
		expect(transferLimitDisplay(1024)).toEqual({ kind: "mbps", value: 1 })
		expect(transferLimitDisplay(51200)).toEqual({ kind: "mbps", value: 50 })
		expect(transferLimitDisplay(3000)).toEqual({ kind: "kbps", value: 3000 })
	})

	it("reads NaN, infinite, negative and sub-1 limits as unlimited and floors fractional ones", () => {
		const base = transferLimitOptions(0)

		for (const kbps of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5, 0.5]) {
			expect(transferLimitOptions(kbps)).toBe(base)
			expect(uploadKbpsForSdk(kbps)).toBe(0)
			expect(transferLimitDisplay(kbps)).toEqual({ kind: "unlimited" })
		}

		expect(transferLimitOptions(1024.7)).toBe(base)
		expect(transferLimitOptions(3000.9)).toEqual([0, 1024, 2048, 3000, 5120, 10240, 25600, 51200])
		expect(uploadKbpsForSdk(1.5)).toBe(16)
		expect(uploadKbpsForSdk(2048.9)).toBe(2048)
		expect(transferLimitDisplay(1024.5)).toEqual({ kind: "mbps", value: 1 })
		expect(transferLimitDisplay(3000.9)).toEqual({ kind: "kbps", value: 3000 })
	})

	it("shares a frozen unlimited description", () => {
		expect(Object.isFrozen(transferLimitDisplay(0))).toBe(true)
	})

	it("caps a limit at 10,000 MB/s, 10,240,000 KB/s", () => {
		expect(TRANSFER_KBPS_MAX).toBe(10_240_000)
		expect(TRANSFER_KBPS_MAX).toBe(TRANSFER_LIMIT_MBPS_MAX * 1024)
	})

	it("tells a listed limit or unlimited from a custom one", () => {
		for (const kbps of [0, ...TRANSFER_LIMIT_OPTIONS_KBPS, 1024.4]) {
			expect(isTransferLimitPreset(kbps)).toBe(true)
		}

		for (const kbps of [1, 500, 1500, 3000, TRANSFER_KBPS_MAX]) {
			expect(isTransferLimitPreset(kbps)).toBe(false)
		}
	})

	it("converts MB/s with one decimal to KB/s and back", () => {
		expect(TRANSFER_LIMIT_MBPS_MIN).toBe(0.1)
		expect(TRANSFER_LIMIT_MBPS_MAX).toBe(10_000)
		expect(transferLimitKbpsOfMbps(1)).toBe(1024)
		expect(transferLimitKbpsOfMbps(2.5)).toBe(2560)
		expect(transferLimitKbpsOfMbps(0.1)).toBe(102)
		expect(transferLimitKbpsOfMbps(1.26)).toBe(1331)
		expect(transferLimitMbps(0)).toBe(0)
		expect(transferLimitMbps(2560)).toBe(2.5)
		expect(transferLimitMbps(3000)).toBe(2.9)

		// Every one-decimal value reads back as itself.
		for (let tenths = 1; tenths <= 100_000; tenths += 7) {
			const mbps = tenths / 10

			expect(transferLimitMbps(transferLimitKbpsOfMbps(mbps))).toBe(mbps)
		}
	})

	it("clamps a converted limit to 0.1 MB/s and to 10,000 MB/s, read back exactly", () => {
		expect(transferLimitKbpsOfMbps(0)).toBe(102)
		expect(transferLimitKbpsOfMbps(0.04)).toBe(102)
		expect(transferLimitKbpsOfMbps(TRANSFER_LIMIT_MBPS_MAX)).toBe(TRANSFER_KBPS_MAX)
		expect(transferLimitKbpsOfMbps(50_000)).toBe(TRANSFER_KBPS_MAX)
		expect(transferLimitMbps(TRANSFER_KBPS_MAX)).toBe(TRANSFER_LIMIT_MBPS_MAX)
		// A small limit an older build stored reads as the smallest custom value, and the SDK still floors an upload.
		expect(transferLimitMbps(8)).toBe(0.1)
		expect(uploadKbpsForSdk(8)).toBe(UPLOAD_KBPS_FLOOR)
		expect(uploadKbpsForSdk(transferLimitKbpsOfMbps(0.1))).toBe(102)
	})

	it("reads a typed limit in MB/s, with a point or a comma, and rejects junk", () => {
		expect(parseTransferLimitMbpsInput("2.5")).toBe(2560)
		expect(parseTransferLimitMbpsInput("2,5")).toBe(2560)
		expect(parseTransferLimitMbpsInput(" 12 ")).toBe(12_288)
		expect(parseTransferLimitMbpsInput(".5")).toBe(512)
		expect(parseTransferLimitMbpsInput("0.1")).toBe(102)
		expect(parseTransferLimitMbpsInput("99999")).toBe(TRANSFER_KBPS_MAX)

		for (const text of ["", "-1", "1e3", "fast", "2.5 MB/s", "Infinity", "NaN", "1,000", "0.05", "2.55"]) {
			expect(parseTransferLimitMbpsInput(text), text).toBeUndefined()
		}
	})

	it("reads a typed 0 as unlimited", () => {
		for (const text of ["0", "0.0", "0,0", ".0", "00"]) {
			expect(parseTransferLimitMbpsInput(text), text).toBe(0)
		}
	})
})
