import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Type } from "arktype"
import type { JsClientConfig } from "@filen/sdk-rs"
import type { DesktopPrefs } from "@filen/shared/desktop"

// In the desktop app bootSdk builds the page client from the shell's Transfers card (DesktopPrefs), never from the
// web's own transfer record, and leaves the prefs in the mirror the Desktop page reads.
const { kvGetJson, setClientConfig, prefsGet, applyTransferConfig, setFileTurnBroker } = vi.hoisted(() => ({
	setFileTurnBroker: vi.fn<(broker: unknown) => Promise<void>>(() => Promise.resolve()),
	kvGetJson: vi.fn<(key: string, schema: Type) => Promise<unknown>>(),
	setClientConfig: vi.fn<(config: JsClientConfig) => Promise<void>>(),
	prefsGet: vi.fn<() => Promise<DesktopPrefs>>(),
	applyTransferConfig: vi.fn<(config: unknown) => Promise<void>>()
}))

vi.mock("@/lib/desktop", () => ({
	isDesktopApp: () => true,
	desktopBridge: () => ({ prefs: { get: prefsGet }, transfers: { takeTurn: vi.fn(), releaseTurn: vi.fn(), pauseTurn: vi.fn() } })
}))
vi.mock("@/lib/sdk/client", () => ({
	sdkApi: { boot: () => Promise.resolve({ ok: true, threads: 2 }), setClientConfig, applyTransferConfig, setFileTurnBroker },
	threadCount: () => 2
}))
vi.mock("@/lib/storage/adapter", () => ({ storage: () => Promise.resolve({}), kvGetJson }))
vi.mock("@/lib/storage/capability", () => ({ isOpfsApiAvailable: () => true }))
vi.mock("@/lib/sdk/session", () => ({ persistSession: vi.fn(), resumeSession: () => Promise.resolve(false) }))
vi.mock("@/queries/client", () => ({ queryClient: {} }))
vi.mock("@/queries/persist", () => ({ restorePersistedQueries: vi.fn(), purgePersistedQueries: () => Promise.resolve() }))
vi.mock("@/queries/persistPatched", () => ({ keepPatchesOnDisk: () => undefined }))

// Fresh modules per test: the prefs mirror keeps its one read for the page's life.
let bootSdk: typeof import("@/lib/sdk/boot").bootSdk
let useBootStore: typeof import("@/stores/boot").useBootStore
let prefsModule: typeof import("@/features/desktop/lib/prefs")
let transferConfig: typeof import("@/features/settings/lib/transferConfig")

const MIB = 1024 * 1024

const PREFS: DesktopPrefs = {
	minimizeToTray: false,
	startMinimized: false,
	launchAtLogin: false,
	lockAfterSeconds: 300,
	chatNotifications: true,
	contactNotifications: true,
	syncNotifications: true,
	notificationSound: true,
	downloadDirectory: null,
	speed: {
		sync: { preset: "slowConnection", customConcurrency: 48, uploadKbps: 1024, downloadKbps: 1024 },
		transfers: { preset: "performance", customConcurrency: 48, uploadKbps: 5120, downloadKbps: 1500 }
	},
	filesAtOnce: { transfers: 2, sync: 10 }
}

// The browser's own transfer record is there too, and must not be what the page client gets.
const STORED: Record<string, unknown> = {
	"settings.transferConfig.v1": { preset: "maximum", filesAtOnce: 10 },
	"settings.archiveConfig.v1": { codecMemoryMib: 512 }
}

beforeEach(async () => {
	vi.resetModules()
	;({ bootSdk } = await import("@/lib/sdk/boot"))
	;({ useBootStore } = await import("@/stores/boot"))
	prefsModule = await import("@/features/desktop/lib/prefs")
	transferConfig = await import("@/features/settings/lib/transferConfig")
	applyTransferConfig.mockReset()
	applyTransferConfig.mockResolvedValue(undefined)
	setClientConfig.mockReset()
	setClientConfig.mockResolvedValue(undefined)
	kvGetJson.mockReset()
	kvGetJson.mockImplementation((key: string) => Promise.resolve(STORED[key] ?? null))
	prefsGet.mockReset()
	useBootStore.setState({ phase: "idle" })
})

describe("bootSdk client config in the desktop app", () => {
	it("builds the page client from the Transfers card and never reads the web's transfer record", async () => {
		prefsGet.mockResolvedValue(PREFS)

		await bootSdk()

		const transfer = {
			...transferConfig.buildJsClientConfig({
				preset: "performance",
				customConcurrency: 48,
				filesAtOnce: 2,
				uploadKbps: 5120,
				downloadKbps: 1500
			}),
			// Uncapped: its uploads take their turn among the host's files at once.
			maxConcurrentFiles: 0
		}

		expect(setClientConfig).toHaveBeenCalledTimes(1)
		expect(setClientConfig.mock.calls[0]?.[0]).toEqual({
			...transfer,
			archiveCodecMemBudget: 512 * MIB,
			archiveRetainedBudget: 48 * MIB
		})
		expect(transfer).toMatchObject({
			maxConcurrentFiles: 0,
			uploadBandwidthKilobytesPerSec: 5120,
			downloadBandwidthKilobytesPerSec: 1500
		})
		expect(kvGetJson.mock.calls.map(([key]) => key)).not.toContain("settings.transferConfig.v1")
		// The service worker's and thumbnail worker's clients follow the applied config.
		expect(transferConfig.getAppliedTransferConfig()).toEqual(transfer)
		expect(transferConfig.getAppliedTransferPreset()).toBe("performance")
		// Read once: the Desktop page reuses it.
		expect(prefsModule.useDesktopPrefs.getState().prefs).toEqual(PREFS)
		expect(prefsGet).toHaveBeenCalledTimes(1)
		expect(useBootStore.getState().phase).toBe("ready")
		// Its uploads take their turns from the host: the worker has the broker before any client exists.
		expect(setFileTurnBroker).toHaveBeenCalled()
		expect(setFileTurnBroker.mock.invocationCallOrder[0]).toBeLessThan(setClientConfig.mock.invocationCallOrder[0] ?? 0)
	})

	it("applies the default preset when the prefs cannot be read", async () => {
		prefsGet.mockRejectedValue(new Error("ipc"))

		await bootSdk()

		expect(setClientConfig.mock.calls[0]?.[0]).toEqual({
			...transferConfig.buildJsClientConfig({ preset: "balanced" }),
			maxConcurrentFiles: 0,
			archiveCodecMemBudget: 512 * MIB,
			archiveRetainedBudget: 48 * MIB
		})
		expect(kvGetJson.mock.calls.map(([key]) => key)).not.toContain("settings.transferConfig.v1")
		expect(useBootStore.getState().phase).toBe("ready")
	})

	it("sets the prefs on the client once the Desktop page reads them after a boot that could not", async () => {
		prefsGet.mockRejectedValueOnce(new Error("ipc")).mockResolvedValue(PREFS)

		await bootSdk()
		await prefsModule.loadDesktopPrefs()

		const transfer = {
			...transferConfig.buildJsClientConfig({
				preset: "performance",
				customConcurrency: 48,
				filesAtOnce: 2,
				uploadKbps: 5120,
				downloadKbps: 1500
			}),
			// Uncapped: its uploads take their turn among the host's files at once.
			maxConcurrentFiles: 0
		}

		await vi.waitFor(() => {
			expect(applyTransferConfig).toHaveBeenCalledExactlyOnceWith(transfer)
		})
		expect(transferConfig.getAppliedTransferConfig()).toEqual(transfer)
	})

	it("applies nothing more when the boot read the prefs", async () => {
		prefsGet.mockResolvedValue(PREFS)

		await bootSdk()
		await prefsModule.loadDesktopPrefs()

		expect(prefsGet).toHaveBeenCalledOnce()
		expect(applyTransferConfig).not.toHaveBeenCalled()
	})
})
