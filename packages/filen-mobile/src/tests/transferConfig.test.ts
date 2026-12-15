import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("@filen/sdk-rs", () => ({
	LogLevel: { Off: "Off", Error: "Error", Warn: "Warn", Info: "Info", Debug: "Debug", Trace: "Trace" }
}))

const storeValues: Record<string, unknown> = {}

vi.mock("@/lib/secureStore", () => ({
	default: {
		get: vi.fn(async (key: string) => (key in storeValues ? storeValues[key] : null)),
		set: vi.fn(async (key: string, value: unknown) => {
			storeValues[key] = value
		})
	},
	useSecureStore: vi.fn()
}))

import { FULL_CHUNK_BYTES, TRANSFER_KBPS_MAX, parseFilesAtOnceInput, parseTransferLimitMbpsInput } from "@filen/shared"
import {
	resolveTransferValues,
	getResolvedTransferConfig,
	parseCustomConcurrency,
	normalizeTransferChoice,
	normalizeCustomConcurrency,
	DEFAULT_CUSTOM_CONCURRENCY,
	TRANSFER_CUSTOM_CONCURRENCY_SECURE_STORE_KEY,
	buildJsClientConfig,
	bandwidthKbpsToSdkArg,
	transferLimitLabel,
	storedLimitToKbps,
	kbpsToStoredLimit,
	normalizeKbps,
	uploadLimitForConfig,
	TRANSFER_FILES_AT_ONCE_SECURE_STORE_KEY,
	DEFAULT_RESOLVED_TRANSFER_CONFIG,
	TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY,
	TRANSFER_UPLOAD_LIMIT_KBPS_SECURE_STORE_KEY,
	TRANSFER_DOWNLOAD_LIMIT_KBPS_SECURE_STORE_KEY,
	SDK_RATE_LIMIT_PER_SEC
} from "@/features/settings/transferConfig"

const MIB = 1024 * 1024

// A budget of N full chunks (1 MiB + 28 bytes each) buys exactly N chunks; N MiB would buy N - 1.
const chunks = (n: number) => n * FULL_CHUNK_BYTES

describe("transferConfig — resolveTransferValues", () => {
	// Conservative 4/8/16/32 ladder — the previous 160/224/256 tiers exhausted iOS's low FD limit
	// through the shared client that also backs the video HTTP provider ("could not load this file").
	it("maps the default (balanced) preset to 8 conc / 8 full chunks", () => {
		expect(resolveTransferValues("balanced", DEFAULT_CUSTOM_CONCURRENCY)).toEqual({
			concurrency: 8,
			fileIoMemoryBudget: BigInt(chunks(8)),
			maxParallelRequests: 8,
			maxIoMemoryUsage: chunks(8)
		})
	})

	it("maps maximum to 32 conc / 32 full chunks (2× the SDK default, deep FD headroom on iOS)", () => {
		expect(resolveTransferValues("maximum", DEFAULT_CUSTOM_CONCURRENCY)).toEqual({
			concurrency: 32,
			fileIoMemoryBudget: BigInt(chunks(32)),
			maxParallelRequests: 32,
			maxIoMemoryUsage: chunks(32)
		})
	})

	it("maps batterySaver to 4 / 4 full chunks (memory floor: budget/2 stays above one chunk)", () => {
		expect(resolveTransferValues("batterySaver", DEFAULT_CUSTOM_CONCURRENCY)).toMatchObject({ concurrency: 4, maxIoMemoryUsage: chunks(4) })
	})

	it("keeps every preset's concurrency well under iOS's ~256 FD soft limit (regression guard)", () => {
		for (const choice of ["slowConnection", "batterySaver", "balanced", "performance", "maximum", "custom"] as const) {
			expect(resolveTransferValues(choice, 1000).concurrency).toBeLessThanOrEqual(32)
		}
	})

	it("maps slowConnection to 2 / 4 full chunks", () => {
		expect(resolveTransferValues("slowConnection", DEFAULT_CUSTOM_CONCURRENCY)).toEqual({
			concurrency: 2,
			fileIoMemoryBudget: BigInt(chunks(4)),
			maxParallelRequests: 2,
			maxIoMemoryUsage: chunks(4)
		})
	})

	it("maps custom to exactly its count, with a buffer of at least 4 full chunks", () => {
		expect(resolveTransferValues("custom", 2)).toEqual({
			concurrency: 2,
			fileIoMemoryBudget: BigInt(chunks(4)),
			maxParallelRequests: 2,
			maxIoMemoryUsage: chunks(4)
		})
		expect(resolveTransferValues("custom", 12)).toMatchObject({ concurrency: 12, maxIoMemoryUsage: chunks(12) })
	})

	it("gives a custom count of N a budget that holds N full chunks, not N - 1", () => {
		for (const n of [4, 12, 32]) {
			expect(Math.floor(resolveTransferValues("custom", n).maxIoMemoryUsage / FULL_CHUNK_BYTES)).toBe(n)
		}
	})

	it("ignores the custom count for a preset", () => {
		expect(resolveTransferValues("performance", 3).concurrency).toBe(16)
	})
})

describe("transferConfig — normalize + parse", () => {
	it("normalizeTransferChoice keeps every choice and defaults anything else", () => {
		expect(normalizeTransferChoice("custom")).toBe("custom")
		expect(normalizeTransferChoice("slowConnection")).toBe("slowConnection")
		expect(normalizeTransferChoice("turbo")).toBe("balanced")
		expect(normalizeTransferChoice(null)).toBe("balanced")
	})

	it("normalizeCustomConcurrency clamps into 1..32 and defaults a non-number", () => {
		expect(normalizeCustomConcurrency(0)).toBe(1)
		expect(normalizeCustomConcurrency(-5)).toBe(1)
		expect(normalizeCustomConcurrency(99)).toBe(32)
		expect(normalizeCustomConcurrency(2.6)).toBe(3)
		expect(normalizeCustomConcurrency("4")).toBe(DEFAULT_CUSTOM_CONCURRENCY)
		expect(normalizeCustomConcurrency(Number.NaN)).toBe(DEFAULT_CUSTOM_CONCURRENCY)
		expect(normalizeCustomConcurrency(null)).toBe(DEFAULT_CUSTOM_CONCURRENCY)
		expect(DEFAULT_CUSTOM_CONCURRENCY).toBe(8)
	})

	it("parseCustomConcurrency accepts whole numbers 1..32 only", () => {
		expect(parseCustomConcurrency("1")).toBe(1)
		expect(parseCustomConcurrency(" 32 ")).toBe(32)
		expect(parseCustomConcurrency("07")).toBe(7)
		expect(parseCustomConcurrency("0")).toBeNull()
		expect(parseCustomConcurrency("33")).toBeNull()
		expect(parseCustomConcurrency("2.5")).toBeNull()
		expect(parseCustomConcurrency("-1")).toBeNull()
		expect(parseCustomConcurrency("1e1")).toBeNull()
		expect(parseCustomConcurrency("")).toBeNull()
		expect(parseCustomConcurrency("abc")).toBeNull()
	})
})

describe("transferConfig — getResolvedTransferConfig", () => {
	beforeEach(() => {
		for (const k of Object.keys(storeValues)) {
			delete storeValues[k]
		}
	})

	it("falls back to the balanced default + unlimited when unset", async () => {
		const resolved = await getResolvedTransferConfig()

		expect(resolved).toEqual(DEFAULT_RESOLVED_TRANSFER_CONFIG)
		expect(resolved.concurrency).toBe(8)
		expect(resolved.uploadKbps).toBeUndefined()
		expect(resolved.downloadKbps).toBeUndefined()
	})

	it("reads a stored preset + bandwidth (null bandwidth → undefined)", async () => {
		storeValues[TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY] = "maximum"
		storeValues[TRANSFER_UPLOAD_LIMIT_KBPS_SECURE_STORE_KEY] = 5120
		storeValues[TRANSFER_DOWNLOAD_LIMIT_KBPS_SECURE_STORE_KEY] = null

		const resolved = await getResolvedTransferConfig()

		expect(resolved.concurrency).toBe(32)
		expect(resolved.uploadKbps).toBe(5120)
		expect(resolved.downloadKbps).toBeUndefined()
	})

	it("reads a stored custom choice with its count", async () => {
		storeValues[TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY] = "custom"
		storeValues[TRANSFER_CUSTOM_CONCURRENCY_SECURE_STORE_KEY] = 3

		const resolved = await getResolvedTransferConfig()

		expect(resolved.concurrency).toBe(3)
		expect(resolved.fileIoMemoryBudget).toBe(BigInt(chunks(4)))
	})

	it("clamps a stored out-of-range custom count and defaults a missing one", async () => {
		storeValues[TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY] = "custom"
		storeValues[TRANSFER_CUSTOM_CONCURRENCY_SECURE_STORE_KEY] = 500

		expect((await getResolvedTransferConfig()).concurrency).toBe(32)

		delete storeValues[TRANSFER_CUSTOM_CONCURRENCY_SECURE_STORE_KEY]

		expect((await getResolvedTransferConfig()).concurrency).toBe(8)
	})

	it("reads a stored slowConnection preset", async () => {
		storeValues[TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY] = "slowConnection"

		expect((await getResolvedTransferConfig()).concurrency).toBe(2)
	})

	it("resolves files at once from the preset when no override is stored (Auto)", async () => {
		const caps = { slowConnection: 1, batterySaver: 2, balanced: 3, performance: 6, maximum: 0 } as const

		for (const [preset, cap] of Object.entries(caps)) {
			storeValues[TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY] = preset

			expect((await getResolvedTransferConfig()).maxConcurrentFiles).toBe(cap)
		}

		storeValues[TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY] = "custom"

		expect((await getResolvedTransferConfig()).maxConcurrentFiles).toBe(3)
		expect(DEFAULT_RESOLVED_TRANSFER_CONFIG.maxConcurrentFiles).toBe(3)
	})

	it("lets a stored files-at-once override win over the preset, and treats null or junk as Auto", async () => {
		storeValues[TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY] = "maximum"
		storeValues[TRANSFER_FILES_AT_ONCE_SECURE_STORE_KEY] = 5

		expect((await getResolvedTransferConfig()).maxConcurrentFiles).toBe(5)

		for (const junk of [null, "3", 0, 101, 2.5]) {
			storeValues[TRANSFER_FILES_AT_ONCE_SECURE_STORE_KEY] = junk

			expect((await getResolvedTransferConfig()).maxConcurrentFiles).toBe(0)
		}
	})

	it("reads a custom files-at-once value from 1 to 100 verbatim", async () => {
		storeValues[TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY] = "balanced"

		for (const value of [1, 4, 7, 42, 100]) {
			storeValues[TRANSFER_FILES_AT_ONCE_SECURE_STORE_KEY] = value

			expect((await getResolvedTransferConfig()).maxConcurrentFiles).toBe(value)
		}
	})

	it("reads custom limits verbatim up to TRANSFER_KBPS_MAX, and clamps or drops anything else", async () => {
		storeValues[TRANSFER_UPLOAD_LIMIT_KBPS_SECURE_STORE_KEY] = 1536
		storeValues[TRANSFER_DOWNLOAD_LIMIT_KBPS_SECURE_STORE_KEY] = TRANSFER_KBPS_MAX

		let resolved = await getResolvedTransferConfig()

		expect(resolved.uploadKbps).toBe(1536)
		expect(resolved.downloadKbps).toBe(10_240_000)

		storeValues[TRANSFER_UPLOAD_LIMIT_KBPS_SECURE_STORE_KEY] = TRANSFER_KBPS_MAX + 1
		storeValues[TRANSFER_DOWNLOAD_LIMIT_KBPS_SECURE_STORE_KEY] = 0

		resolved = await getResolvedTransferConfig()

		expect(resolved.uploadKbps).toBe(TRANSFER_KBPS_MAX)
		expect(resolved.downloadKbps).toBeUndefined()
	})

	it("falls back to balanced for an unknown stored preset string", async () => {
		storeValues[TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY] = "turbo"

		expect((await getResolvedTransferConfig()).concurrency).toBe(8)
	})
})

describe("transferConfig — buildJsClientConfig", () => {
	it("assembles the SDK config (bigint budget, pinned rate limit, Info log level)", () => {
		const cfg = buildJsClientConfig({
			concurrency: 160,
			fileIoMemoryBudget: BigInt(96 * MIB),
			maxParallelRequests: 160,
			maxIoMemoryUsage: 96 * MIB,
			uploadKbps: 5120,
			downloadKbps: undefined,
			maxConcurrentFiles: 6
		})

		expect(cfg.concurrency).toBe(160)
		expect(cfg.fileIoMemoryBudget).toBe(BigInt(96 * MIB))
		expect(cfg.rateLimitPerSec).toBe(SDK_RATE_LIMIT_PER_SEC)
		expect(cfg.uploadBandwidthKilobytesPerSec).toBe(5120)
		expect(cfg.downloadBandwidthKilobytesPerSec).toBeUndefined()
		expect(cfg.logLevel).toBe("Info")
		// SDK defaults: no archive jobs run here, and the 5 ms bulk-request window stays on.
		expect(cfg.archiveCodecMemBudget).toBeUndefined()
		expect(cfg.archiveJobConcurrency).toBeUndefined()
		expect(cfg.batchWindowMs).toBeUndefined()
		expect(cfg.maxConcurrentFiles).toBe(6)
	})
})

describe("transferConfig — helpers", () => {
	it("bandwidthKbpsToSdkArg maps null/undefined to 0 (unlimited) and passes numbers through", () => {
		expect(bandwidthKbpsToSdkArg(null)).toBe(0)
		expect(bandwidthKbpsToSdkArg(undefined)).toBe(0)
		expect(bandwidthKbpsToSdkArg(5120)).toBe(5120)
	})

	it("transferLimitLabel renders unlimited, whole MB/s for a listed limit and one decimal for a custom one", () => {
		expect(transferLimitLabel(null, "Unlimited")).toBe("Unlimited")
		expect(transferLimitLabel(1024, "Unlimited")).toBe("1 MB/s")
		expect(transferLimitLabel(51200, "Unlimited")).toBe("50 MB/s")
		// An off-list value an older build stored shows as its custom MB/s.
		expect(transferLimitLabel(1500, "Unlimited")).toBe("1.5 MB/s")
		expect(transferLimitLabel(1536, "Unlimited")).toBe("1.5 MB/s")
		expect(transferLimitLabel(TRANSFER_KBPS_MAX, "Unlimited")).toBe("10000 MB/s")
		// A tiny stored limit never reads as unlimited.
		expect(transferLimitLabel(20, "Unlimited")).toBe("0.1 MB/s")
	})

	it("normalizeKbps keeps whole KB/s within 1..TRANSFER_KBPS_MAX", () => {
		expect(normalizeKbps(102)).toBe(102)
		expect(normalizeKbps(1536.7)).toBe(1536)
		expect(normalizeKbps(TRANSFER_KBPS_MAX * 2)).toBe(TRANSFER_KBPS_MAX)

		for (const junk of [null, undefined, 0, 0.5, -5, Number.NaN, Number.POSITIVE_INFINITY, "1024"]) {
			expect(normalizeKbps(junk)).toBeUndefined()
		}
	})

	it("builds the client with unlimited as undefined and an upload limit at least the SDK floor", () => {
		expect(uploadLimitForConfig(null)).toBeUndefined()
		expect(uploadLimitForConfig(undefined)).toBeUndefined()
		expect(uploadLimitForConfig(0)).toBeUndefined()
		expect(uploadLimitForConfig(8)).toBe(16)
		expect(uploadLimitForConfig(102)).toBe(102)
		expect(buildJsClientConfig({ ...DEFAULT_RESOLVED_TRANSFER_CONFIG, uploadKbps: 8 }).uploadBandwidthKilobytesPerSec).toBe(16)
	})

	it("round-trips a typed custom limit through the store and back to its field (one decimal)", () => {
		for (const [typed, kbps, mbps] of [
			["1.5", 1536, "1.5 MB/s"],
			["0,1", 102, "0.1 MB/s"],
			["2.0", 2048, "2 MB/s"],
			["10000", TRANSFER_KBPS_MAX, "10000 MB/s"]
		] as const) {
			const stored = kbpsToStoredLimit(parseTransferLimitMbpsInput(typed) ?? -1)

			expect(stored).toBe(kbps)
			expect(transferLimitLabel(stored, "Unlimited")).toBe(mbps)
		}
	})

	it("clamps a typed custom limit to 0.1..10,000 MB/s and a typed files value to 1..100", () => {
		expect(parseTransferLimitMbpsInput("20000")).toBe(TRANSFER_KBPS_MAX)
		expect(parseFilesAtOnceInput("500")).toBe(100)
		expect(parseFilesAtOnceInput("7")).toBe(7)
	})

	it("reverts a typed value that is no valid number", () => {
		for (const junk of ["", "abc", "-1", "1e3", "0.05", "1,000"]) {
			expect(parseTransferLimitMbpsInput(junk)).toBeUndefined()
		}

		for (const junk of ["", "abc", "-1", "0"]) {
			expect(parseFilesAtOnceInput(junk)).toBeUndefined()
		}
	})

	it("stores a typed limit of 0 as null (unlimited)", () => {
		for (const typed of ["0", "0.0"]) {
			expect(kbpsToStoredLimit(parseTransferLimitMbpsInput(typed) ?? -1)).toBeNull()
		}
	})

	it("maps the stored null (unlimited) to the shared 0 and back", () => {
		expect(storedLimitToKbps(null)).toBe(0)
		expect(storedLimitToKbps(2048)).toBe(2048)
		expect(kbpsToStoredLimit(0)).toBeNull()
		expect(kbpsToStoredLimit(2048)).toBe(2048)
	})
})
