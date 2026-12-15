import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Type } from "arktype"

// Same mock boundary/shape as sidebarWidth.test.ts: `@/lib/storage/adapter` itself, backed by an
// in-memory Map reset per test — kvGetJson/kvSetJson's own envelope+schema contract is already
// covered by adapter.test.ts.
const { kvStore } = vi.hoisted(() => ({ kvStore: new Map<string, unknown>() }))

vi.mock("@/lib/storage/adapter", () => ({
	// Validated like the real kvGetJson: a row the schema refuses reads as absent.
	kvGetJson: (key: string, schema: Type) => {
		const row = kvStore.get(key)

		return Promise.resolve(row !== undefined && schema.allows(row) ? row : null)
	},
	kvSetJson: (key: string, value: unknown) => {
		kvStore.set(key, value)

		return Promise.resolve()
	}
}))

import {
	buildJsClientConfig,
	getTransferPreferences,
	setTransferPreferences,
	transferSettingsValueOf,
	withTransferChange,
	DEFAULT_TRANSFER_PREFERENCES,
	type TransferPreferences
} from "@/features/settings/lib/transferConfig"
import { DESKTOP_WEB_TRANSFER_PRESET_VALUES, FULL_CHUNK_BYTES, TRANSFER_PERFORMANCE_PRESETS } from "@filen/shared"

beforeEach(() => {
	kvStore.clear()
})

describe("buildJsClientConfig", () => {
	it("maps the default preset to its concurrency, chunk budget and request rate", () => {
		expect(buildJsClientConfig(DEFAULT_TRANSFER_PREFERENCES)).toEqual({
			concurrency: 48,
			fileIoMemoryBudget: 32 * 1_048_604,
			rateLimitPerSec: 160,
			maxConcurrentFiles: 3,
			uploadBandwidthKilobytesPerSec: 0,
			downloadBandwidthKilobytesPerSec: 0
		})
	})

	it("pins the web ladder", () => {
		expect(DESKTOP_WEB_TRANSFER_PRESET_VALUES).toEqual({
			slowConnection: { chunks: 4, concurrency: 2, rateLimitPerSec: 64 },
			batterySaver: { chunks: 8, concurrency: 12, rateLimitPerSec: 64 },
			balanced: { chunks: 32, concurrency: 48, rateLimitPerSec: 160 },
			performance: { chunks: 64, concurrency: 96, rateLimitPerSec: 320 },
			maximum: { chunks: 128, concurrency: 160, rateLimitPerSec: 640 }
		})
	})

	// The SDK charges a full chunk 1 MiB plus its 28-byte encryption overhead; a budget in plain MiB
	// would buy one chunk fewer than the preset names.
	it("budgets whole chunks, overhead included", () => {
		for (const preset of TRANSFER_PERFORMANCE_PRESETS) {
			const { fileIoMemoryBudget } = buildJsClientConfig({ preset })

			expect(fileIoMemoryBudget).toBe(DESKTOP_WEB_TRANSFER_PRESET_VALUES[preset].chunks * FULL_CHUNK_BYTES)
			expect(Math.floor(fileIoMemoryBudget / FULL_CHUNK_BYTES)).toBe(DESKTOP_WEB_TRANSFER_PRESET_VALUES[preset].chunks)
		}

		expect(FULL_CHUNK_BYTES).toBe(1_048_604)
	})

	it("runs a custom count of chunks, and the default preset's count until one was set", () => {
		expect(buildJsClientConfig({ preset: "custom", customConcurrency: 1 })).toEqual({
			concurrency: 1,
			fileIoMemoryBudget: 4 * 1_048_604,
			rateLimitPerSec: 64,
			maxConcurrentFiles: 3,
			uploadBandwidthKilobytesPerSec: 0,
			downloadBandwidthKilobytesPerSec: 0
		})
		expect(buildJsClientConfig({ preset: "custom" }).concurrency).toBe(48)
		expect(buildJsClientConfig({ preset: "balanced", customConcurrency: 1 }).concurrency).toBe(48)
	})

	it("emits every knob the worker's live setters take", () => {
		expect(Object.keys(buildJsClientConfig(DEFAULT_TRANSFER_PREFERENCES))).toEqual([
			"concurrency",
			"fileIoMemoryBudget",
			"rateLimitPerSec",
			"maxConcurrentFiles",
			"uploadBandwidthKilobytesPerSec",
			"downloadBandwidthKilobytesPerSec"
		])
	})

	it("caps the files at once by preset, Fastest with no cap and Custom on Auto at 3", () => {
		const caps = TRANSFER_PERFORMANCE_PRESETS.map(preset => buildJsClientConfig({ preset }).maxConcurrentFiles)

		expect(caps).toEqual([1, 2, 3, 6, 0])
		expect(buildJsClientConfig({ preset: "custom", customConcurrency: 100 }).maxConcurrentFiles).toBe(3)
	})

	it("lets a files-at-once override win over the preset's own cap", () => {
		expect(buildJsClientConfig({ preset: "maximum", filesAtOnce: 2 }).maxConcurrentFiles).toBe(2)
		expect(buildJsClientConfig({ preset: "slowConnection", filesAtOnce: 10 }).maxConcurrentFiles).toBe(10)
	})

	it("passes the limits on, an upload limit below the SDK's floor raised to it", () => {
		expect(buildJsClientConfig({ preset: "balanced", uploadKbps: 2048, downloadKbps: 5120 })).toMatchObject({
			uploadBandwidthKilobytesPerSec: 2048,
			downloadBandwidthKilobytesPerSec: 5120
		})
		expect(buildJsClientConfig({ preset: "balanced", uploadKbps: 5, downloadKbps: 5 })).toMatchObject({
			uploadBandwidthKilobytesPerSec: 16,
			downloadBandwidthKilobytesPerSec: 5
		})
	})
})

describe("the Transfers card's mapping", () => {
	it("shows Auto, unlimited and the default custom count for a record from before them", () => {
		expect(transferSettingsValueOf({ preset: "performance" })).toEqual({
			preset: "performance",
			customConcurrency: 48,
			filesAtOnce: undefined,
			uploadKbps: 0,
			downloadKbps: 0
		})
	})

	it("keeps the custom count while a preset is picked", () => {
		expect(withTransferChange({ preset: "custom", customConcurrency: 12 }, { kind: "preset", preset: "balanced" })).toEqual({
			preset: "balanced",
			customConcurrency: 12
		})
	})

	it("sets the custom preset with a number of parallel pieces", () => {
		expect(withTransferChange({ preset: "performance" }, { kind: "customConcurrency", customConcurrency: 7 })).toEqual({
			preset: "custom",
			customConcurrency: 7
		})
	})

	it("stores an override, and drops it for Auto", () => {
		const overridden = withTransferChange({ preset: "balanced" }, { kind: "filesAtOnce", filesAtOnce: 5 })

		expect(overridden).toEqual({ preset: "balanced", filesAtOnce: 5 })
		expect(withTransferChange(overridden, { kind: "filesAtOnce", filesAtOnce: undefined })).toStrictEqual({ preset: "balanced" })
	})

	it("writes only the changed limit", () => {
		expect(withTransferChange({ preset: "balanced" }, { kind: "uploadKbps", kbps: 1024 })).toEqual({
			preset: "balanced",
			uploadKbps: 1024
		})
		expect(withTransferChange({ preset: "balanced" }, { kind: "downloadKbps", kbps: 0 })).toEqual({
			preset: "balanced",
			downloadKbps: 0
		})
	})
})

describe("transfer preferences: get/set", () => {
	it("returns the default (balanced) when nothing is persisted", async () => {
		await expect(getTransferPreferences()).resolves.toEqual(DEFAULT_TRANSFER_PREFERENCES)
	})

	it("roundtrips a stored preference through set/get", async () => {
		const prefs: TransferPreferences = { preset: "maximum" }
		await setTransferPreferences(prefs)

		await expect(getTransferPreferences()).resolves.toEqual(prefs)
	})

	// 4.x is in production: a record stored before files at once and the limits reads exactly as it was.
	it("reads a record stored before the new fields verbatim", async () => {
		kvStore.set("settings.transferConfig.v1", { preset: "maximum", customConcurrency: 12 })

		await expect(getTransferPreferences()).resolves.toEqual({ preset: "maximum", customConcurrency: 12 })
	})

	// A newer build may store a value this one does not offer: only that field is lost, never the preset.
	it("reads a custom files-at-once value up to 100, and one out of range as Auto, keeping the rest", async () => {
		kvStore.set("settings.transferConfig.v1", { preset: "maximum", customConcurrency: 12, filesAtOnce: 20, uploadKbps: 2048 })

		await expect(getTransferPreferences()).resolves.toEqual({
			preset: "maximum",
			customConcurrency: 12,
			filesAtOnce: 20,
			uploadKbps: 2048
		})

		for (const filesAtOnce of [0, 101, 2.5, "5"]) {
			kvStore.set("settings.transferConfig.v1", { preset: "maximum", customConcurrency: 12, filesAtOnce, uploadKbps: 2048 })

			await expect(getTransferPreferences()).resolves.toEqual({ preset: "maximum", customConcurrency: 12, uploadKbps: 2048 })
		}
	})

	it("clamps a limit or custom count out of range, and leaves out one that is no number", async () => {
		kvStore.set("settings.transferConfig.v1", {
			preset: "custom",
			customConcurrency: 9999,
			uploadKbps: 20_000_000,
			downloadKbps: "fast",
			future: true
		})

		await expect(getTransferPreferences()).resolves.toEqual({ preset: "custom", customConcurrency: 160, uploadKbps: 10_240_000 })
	})

	it("falls back to the default for a preset it does not know", async () => {
		kvStore.set("settings.transferConfig.v1", { preset: "turbo", filesAtOnce: 2 })

		await expect(getTransferPreferences()).resolves.toEqual(DEFAULT_TRANSFER_PREFERENCES)
	})

	it("roundtrips files at once and the limits", async () => {
		const prefs: TransferPreferences = {
			preset: "custom",
			customConcurrency: 3,
			filesAtOnce: 10,
			uploadKbps: 1500,
			downloadKbps: 51200
		}
		await setTransferPreferences(prefs)

		await expect(getTransferPreferences()).resolves.toEqual(prefs)
	})

	it("roundtrips a custom count", async () => {
		await setTransferPreferences({ preset: "custom", customConcurrency: 2 })
		await expect(getTransferPreferences()).resolves.toEqual({ preset: "custom", customConcurrency: 2 })
	})
})
