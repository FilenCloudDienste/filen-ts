import { describe, expect, it, vi } from "vitest"
import { createSpeedApplier, speedConfig } from "../native/speed.ts"
import { NATIVE_SPEED, SPEED } from "./nativeFakes.ts"

function speedClient() {
	return {
		setConcurrency: vi.fn(() => Promise.resolve()),
		setRequestRateLimit: vi.fn(() => Promise.resolve()),
		setFileIoMemoryBudget: vi.fn(() => Promise.resolve()),
		setBandwidthLimits: vi.fn(() => Promise.resolve()),
		setMaxConcurrentFiles: vi.fn(() => Promise.resolve())
	}
}

describe("speedConfig", () => {
	it("maps a preset to its concurrency, request rate and whole-chunk budget, limits and cap as given", () => {
		expect(speedConfig({ preset: "balanced", customConcurrency: 48, uploadKbps: 0, downloadKbps: 0 }, 3)).toEqual({
			concurrency: 48,
			rateLimitPerSec: 160,
			fileIoMemoryBudget: BigInt(32 * 1_048_604),
			uploadBandwidthKilobytesPerSec: 0,
			downloadBandwidthKilobytesPerSec: 0,
			maxConcurrentFiles: 3
		})
		expect(speedConfig({ preset: "maximum", customConcurrency: 48, uploadKbps: 1, downloadKbps: 1 }, 0)).toMatchObject({
			concurrency: 160,
			uploadBandwidthKilobytesPerSec: 16,
			downloadBandwidthKilobytesPerSec: 1,
			maxConcurrentFiles: 0
		})
	})

	it("runs a custom count of chunks, buffering at least four", () => {
		expect(speedConfig({ preset: "custom", customConcurrency: 2, uploadKbps: 0, downloadKbps: 0 }, 3)).toMatchObject({
			concurrency: 2,
			rateLimitPerSec: 64,
			fileIoMemoryBudget: BigInt(4 * 1_048_604)
		})
		expect(speedConfig({ preset: "slowConnection", customConcurrency: 48, uploadKbps: 0, downloadKbps: 0 }, 1).concurrency).toBe(2)
	})
})

describe("createSpeedApplier", () => {
	it("applies each client's own speed through its setters, skipping a client that did not change", async () => {
		const sync = speedClient()
		const transfers = speedClient()
		const warn = vi.fn()
		const applier = createSpeedApplier({ sync, transfers }, NATIVE_SPEED, { warn })
		const next = {
			...NATIVE_SPEED,
			speed: { ...SPEED, sync: { preset: "batterySaver" as const, customConcurrency: 48, uploadKbps: 100, downloadKbps: 0 } }
		}

		await applier.apply(next)

		expect(sync.setConcurrency).toHaveBeenCalledWith(12)
		expect(sync.setRequestRateLimit).toHaveBeenCalledWith(64)
		expect(sync.setFileIoMemoryBudget).toHaveBeenCalledWith(BigInt(8 * 1_048_604))
		expect(sync.setBandwidthLimits).toHaveBeenCalledWith(100, 0)
		// The cap did not change.
		expect(sync.setMaxConcurrentFiles).not.toHaveBeenCalled()
		expect(transfers.setConcurrency).not.toHaveBeenCalled()

		// The same again: nothing to apply.
		await applier.apply(next)
		expect(sync.setConcurrency).toHaveBeenCalledOnce()
		expect(warn).not.toHaveBeenCalled()
	})

	it("applies a changed files-at-once cap alone, only on change", async () => {
		const sync = speedClient()
		const transfers = speedClient()
		const applier = createSpeedApplier({ sync, transfers }, NATIVE_SPEED, { warn: vi.fn() })
		// A Custom value off the segments.
		const next = { ...NATIVE_SPEED, filesAtOnce: { sync: 3, transfers: 42 } }

		await applier.apply(next)
		await applier.apply(next)

		expect(transfers.setMaxConcurrentFiles).toHaveBeenCalledExactlyOnceWith(42)
		expect(transfers.setConcurrency).not.toHaveBeenCalled()
		expect(transfers.setBandwidthLimits).not.toHaveBeenCalled()
		expect(sync.setMaxConcurrentFiles).not.toHaveBeenCalled()

		await applier.apply({ ...NATIVE_SPEED, filesAtOnce: { sync: 0, transfers: 42 } })
		expect(sync.setMaxConcurrentFiles).toHaveBeenCalledExactlyOnceWith(0)
	})

	it("gives each client its card's full limits", async () => {
		const sync = speedClient()
		const transfers = speedClient()
		const applier = createSpeedApplier({ sync, transfers }, NATIVE_SPEED, { warn: vi.fn() })
		const limited = { preset: "balanced" as const, customConcurrency: 48, uploadKbps: 2048, downloadKbps: 5120 }

		await applier.apply({ ...NATIVE_SPEED, speed: { sync: limited, transfers: limited } })

		expect(sync.setBandwidthLimits).toHaveBeenCalledWith(2048, 5120)
		expect(transfers.setBandwidthLimits).toHaveBeenCalledWith(2048, 5120)
	})

	it("logs a setter's rejection and still applies the others", async () => {
		const sync = speedClient()
		const warn = vi.fn()

		sync.setFileIoMemoryBudget.mockRejectedValueOnce(new Error("budget below the minimum"))

		const applier = createSpeedApplier({ sync, transfers: speedClient() }, NATIVE_SPEED, { warn })

		await expect(
			applier.apply({
				speed: { ...SPEED, sync: { preset: "maximum", customConcurrency: 48, uploadKbps: 0, downloadKbps: 0 } },
				filesAtOnce: { sync: 0, transfers: 3 }
			})
		).resolves.toBeUndefined()
		expect(sync.setBandwidthLimits).toHaveBeenCalledWith(0, 0)
		expect(sync.setMaxConcurrentFiles).toHaveBeenCalledWith(0)
		expect(warn).toHaveBeenCalledWith("sync speed not applied: budget below the minimum")
	})

	it("keeps an older addon's clients as built, logging once, never throwing", async () => {
		const warn = vi.fn()
		const applier = createSpeedApplier({ sync: {}, transfers: {} }, NATIVE_SPEED, { warn })
		const changed = {
			sync: { preset: "maximum" as const, customConcurrency: 48, uploadKbps: 1, downloadKbps: 1 },
			transfers: { preset: "maximum" as const, customConcurrency: 48, uploadKbps: 1, downloadKbps: 1 }
		}

		await expect(applier.apply({ ...NATIVE_SPEED, speed: changed })).resolves.toBeUndefined()
		await expect(applier.apply({ ...NATIVE_SPEED, speed: { ...changed, sync: SPEED.sync } })).resolves.toBeUndefined()
		expect(warn).toHaveBeenCalledOnce()
		expect(warn).toHaveBeenCalledWith("the addon has no speed setters: speed changes apply at the next start")
	})

	it("keeps clients without setMaxConcurrentFiles as built, logging once", async () => {
		const warn = vi.fn()
		const older = {
			setConcurrency: vi.fn(() => Promise.resolve()),
			setRequestRateLimit: vi.fn(() => Promise.resolve()),
			setFileIoMemoryBudget: vi.fn(() => Promise.resolve()),
			setBandwidthLimits: vi.fn(() => Promise.resolve())
		}
		const applier = createSpeedApplier({ sync: older, transfers: older }, NATIVE_SPEED, { warn })

		await applier.apply({ ...NATIVE_SPEED, filesAtOnce: { sync: 1, transfers: 1 } })
		await applier.apply({ ...NATIVE_SPEED, filesAtOnce: { sync: 2, transfers: 2 } })

		expect(older.setConcurrency).not.toHaveBeenCalled()
		expect(warn).toHaveBeenCalledExactlyOnceWith("the addon has no speed setters: speed changes apply at the next start")
	})
})
