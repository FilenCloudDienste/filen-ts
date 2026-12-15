// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { createElement, Fragment, type ReactNode } from "react"
import type { DesktopDownloadDirectoryChoice, DesktopPrefs } from "@filen/shared/desktop"
import "@/lib/i18n"
import { settings as EN_SETTINGS } from "@/locales/en/settings"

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
		sync: { preset: "balanced", customConcurrency: 48, uploadKbps: 0, downloadKbps: 0 },
		transfers: { preset: "balanced", customConcurrency: 48, uploadKbps: 0, downloadKbps: 0 }
	}
}

const prefs = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }))
const transfers = vi.hoisted(() => ({ chooseDownloadDirectory: vi.fn<() => Promise<DesktopDownloadDirectoryChoice>>() }))

const applyTransferConfig = vi.hoisted(() => vi.fn<(config: unknown) => Promise<void>>())
const forgetSwClientHandoff = vi.hoisted(() => vi.fn())

vi.mock("@/lib/desktop", () => ({ desktopBridge: () => ({ prefs, transfers }) }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: { applyTransferConfig } }))
vi.mock("@/features/drive/lib/saveDownload", () => ({ forgetSwClientHandoff }))
// Selects stubbed down to native ones so their options can be read and picked; the rest runs as shipped.
vi.mock("@/features/settings/components/settingRows", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/settings/components/settingRows")>()),
	SettingsSelectRow: ({
		id,
		options,
		value,
		onChange,
		children
	}: {
		id: string
		options: { value: string; label: string; disabled?: boolean }[]
		value: string | undefined
		onChange: (value: string) => void
		children?: ReactNode
	}) =>
		createElement(
			Fragment,
			null,
			createElement(
				"select",
				{
					id,
					value,
					onChange: (event: { target: { value: string } }) => {
						onChange(event.target.value)
					}
				},
				options.map(option =>
					createElement("option", { key: option.value, value: option.value, disabled: option.disabled }, option.label)
				)
			),
			children
		)
}))

const { loadDesktopPrefs, setDesktopPref, useDesktopPrefs } = await import("@/features/desktop/lib/prefs")
const { DownloadDirectorySettings } = await import("@/features/desktop/components/downloadDirectorySettings")
const { SpeedSettings } = await import("@/features/desktop/components/speedSettings")
const { applyDesktopPageTransferConfig, desktopPageTransferConfig, setDesktopPageFilesCap } =
	await import("@/features/desktop/lib/transferPrefs")
const { buildJsClientConfig, getAppliedTransferConfig, rememberAppliedTransferConfig } =
	await import("@/features/settings/lib/transferConfig")

afterEach(() => {
	cleanup()
})

describe("desktop prefs mirror", () => {
	it("reads the shell's prefs once and retries after a failure", async () => {
		prefs.get.mockRejectedValueOnce(new Error("ipc")).mockResolvedValue(PREFS)

		await loadDesktopPrefs()
		expect(useDesktopPrefs.getState().prefs).toBeNull()

		await loadDesktopPrefs()
		await loadDesktopPrefs()
		expect(useDesktopPrefs.getState().prefs).toEqual(PREFS)
		expect(prefs.get).toHaveBeenCalledTimes(2)
	})

	it("mirrors what the shell stored, and keeps the prefs when it refuses", async () => {
		prefs.set.mockResolvedValueOnce({ ...PREFS, chatNotifications: false, lockAfterSeconds: 3600 })
		await setDesktopPref({ chatNotifications: false, lockAfterSeconds: 3600 })
		expect(useDesktopPrefs.getState().prefs).toMatchObject({ chatNotifications: false, lockAfterSeconds: 3600 })

		prefs.set.mockRejectedValueOnce(new Error("invalid prefs"))
		await expect(setDesktopPref({ startMinimized: true })).rejects.toThrow("invalid prefs")
		expect(useDesktopPrefs.getState().prefs?.startMinimized).toBe(false)
	})
})

describe("download directory row", () => {
	function renderRow(downloadDirectory: string | null) {
		useDesktopPrefs.setState({ prefs: { ...PREFS, downloadDirectory } })
		render(createElement(DownloadDirectorySettings))
	}

	it("shows neither a directory nor Ask every time until the prefs loaded", () => {
		useDesktopPrefs.setState({ prefs: null })
		render(createElement(DownloadDirectorySettings))

		expect(screen.getByText("Save downloads to")).toBeTruthy()
		expect(screen.queryByText("Ask every time")).toBeNull()
		expect(screen.getByRole<HTMLButtonElement>("button", { name: "Change…" }).disabled).toBe(true)
	})

	it("shows Ask every time by default and no Ask every time button", () => {
		renderRow(null)

		expect(screen.getByText("Save downloads to")).toBeTruthy()
		expect(screen.getByText("Ask every time")).toBeTruthy()
		expect(screen.queryByRole("button", { name: "Ask every time" })).toBeNull()
		expect(screen.getByRole("button", { name: "Change…" })).toBeTruthy()
	})

	it("Change stores the chosen directory and shows it without reloading prefs", async () => {
		renderRow(null)
		prefs.get.mockClear()
		transfers.chooseDownloadDirectory.mockResolvedValue({ status: "chosen", path: "/Users/me/Downloads" })

		fireEvent.click(screen.getByRole("button", { name: "Change…" }))

		expect(await screen.findByText("/Users/me/Downloads")).toBeTruthy()
		expect(useDesktopPrefs.getState().prefs?.downloadDirectory).toBe("/Users/me/Downloads")
		expect(screen.getByRole("button", { name: "Ask every time" })).toBeTruthy()
		expect(prefs.get).not.toHaveBeenCalled()
		expect(prefs.set).not.toHaveBeenCalled()
	})

	it("Ask every time resets to null", async () => {
		renderRow("/Users/me/Downloads")
		prefs.set.mockResolvedValue({ ...PREFS, downloadDirectory: null })

		fireEvent.click(screen.getByRole("button", { name: "Ask every time" }))

		await waitFor(() => {
			expect(screen.queryByRole("button", { name: "Ask every time" })).toBeNull()
		})
		expect(prefs.set).toHaveBeenCalledWith({ downloadDirectory: null })
		expect(screen.getByText("Ask every time")).toBeTruthy()
	})

	it("a canceled chooser changes nothing", async () => {
		renderRow("/Users/me/Downloads")
		transfers.chooseDownloadDirectory.mockResolvedValue({ status: "canceled" })

		fireEvent.click(screen.getByRole("button", { name: "Change…" }))

		await waitFor(() => {
			expect(screen.getByRole<HTMLButtonElement>("button", { name: "Change…" }).disabled).toBe(false)
		})
		expect(useDesktopPrefs.getState().prefs?.downloadDirectory).toBe("/Users/me/Downloads")
		expect(screen.getByText("/Users/me/Downloads")).toBeTruthy()
	})
})

describe("transfer cards", () => {
	function renderCards(stored: DesktopPrefs = PREFS) {
		useDesktopPrefs.setState({ prefs: stored })
		prefs.set.mockReset()
		prefs.set.mockImplementation((patch: Partial<DesktopPrefs>) => Promise.resolve({ ...stored, ...patch }))
		applyTransferConfig.mockReset()
		applyTransferConfig.mockResolvedValue(undefined)
		forgetSwClientHandoff.mockClear()
		rememberAppliedTransferConfig(desktopPageTransferConfig(stored).config, stored.speed.transfers.preset)
		render(createElement(SpeedSettings))
	}

	function select(id: string): HTMLSelectElement {
		return document.getElementById(id) as HTMLSelectElement
	}

	it("shows Transfers first, then Sync, each a card of its own", () => {
		renderCards()

		expect(screen.getAllByRole("heading").map(heading => heading.textContent)).toEqual(["Transfers", "Sync"])
		expect(select("desktop-speed-transfers-speed").value).toBe("balanced")
		expect(select("desktop-speed-sync-speed").value).toBe("balanced")
	})

	it("shows a stored limit that is not on the list as Custom, in MB/s", () => {
		renderCards({ ...PREFS, speed: { ...PREFS.speed, sync: { ...PREFS.speed.sync, uploadKbps: 1500 } } })

		const upload = select("desktop-speed-sync-upload")

		expect(upload.value).toBe("custom")
		expect(Array.from(upload.options, option => option.textContent)).toEqual([
			"Unlimited",
			"1 MB/s",
			"2 MB/s",
			"5 MB/s",
			"10 MB/s",
			"25 MB/s",
			"50 MB/s",
			"Custom"
		])
		expect(screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferUploadLimitCustomField }).value).toBe(
			"1.5"
		)
	})

	it("stores a custom limit and a custom files at once on either card, the other card unchanged", async () => {
		renderCards()

		fireEvent.change(select("desktop-speed-sync-download"), { target: { value: "custom" } })

		const field = screen.getByRole("textbox", { name: EN_SETTINGS.settingsTransferDownloadLimitCustomField })

		fireEvent.change(field, { target: { value: "2.5" } })
		fireEvent.keyDown(field, { key: "Enter" })

		await waitFor(() => {
			expect(prefs.set).toHaveBeenCalledWith({
				speed: { transfers: PREFS.speed.transfers, sync: { ...PREFS.speed.sync, downloadKbps: 2560 } }
			})
		})
		// A Sync change leaves this page's client alone.
		expect(applyTransferConfig).not.toHaveBeenCalled()

		const transfersGroup = screen.getAllByRole("radiogroup")[0]

		if (transfersGroup === undefined) {
			throw new Error("no Transfers files at once")
		}

		fireEvent.click(within(transfersGroup).getByRole("radio", { name: EN_SETTINGS.settingsTransferCustom }))

		const files = screen.getByRole("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField })

		fireEvent.change(files, { target: { value: "42" } })
		fireEvent.blur(files)

		await waitFor(() => {
			expect(useDesktopPrefs.getState().prefs?.filesAtOnce).toEqual({ transfers: 42 })
		})
		expect(prefs.set).toHaveBeenLastCalledWith({ filesAtOnce: { transfers: 42 } })
	})

	it("stores a Transfers limit with the Sync card unchanged, and sets it on this page's client", async () => {
		renderCards()

		fireEvent.change(select("desktop-speed-transfers-download"), { target: { value: "2048" } })

		await waitFor(() => {
			expect(applyTransferConfig).toHaveBeenCalledTimes(1)
		})
		expect(prefs.set).toHaveBeenCalledWith({
			speed: { sync: PREFS.speed.sync, transfers: { preset: "balanced", customConcurrency: 48, uploadKbps: 0, downloadKbps: 2048 } }
		})
		expect(applyTransferConfig.mock.calls[0]?.[0]).toMatchObject({ downloadBandwidthKilobytesPerSec: 2048 })
		expect(forgetSwClientHandoff).toHaveBeenCalledTimes(1)
		expect(getAppliedTransferConfig()).toMatchObject({ downloadBandwidthKilobytesPerSec: 2048 })
	})

	it("sends both cards' files at once, and a Sync change leaves this page's client alone", async () => {
		renderCards({ ...PREFS, filesAtOnce: { transfers: 5 } })

		const sync = screen.getAllByRole("radiogroup")[1]

		if (sync === undefined) {
			throw new Error("no Sync files at once")
		}

		fireEvent.click(within(sync).getByRole("radio", { name: "2" }))

		await waitFor(() => {
			expect(useDesktopPrefs.getState().prefs?.filesAtOnce).toEqual({ transfers: 5, sync: 2 })
		})
		expect(prefs.set).toHaveBeenCalledWith({ filesAtOnce: { transfers: 5, sync: 2 } })
		expect(applyTransferConfig).not.toHaveBeenCalled()
	})

	it("drops the override when a card goes back to Auto, keeping the other card's", async () => {
		renderCards({ ...PREFS, filesAtOnce: { transfers: 5, sync: 2 } })

		const transfersGroup = screen.getAllByRole("radiogroup")[0]

		if (transfersGroup === undefined) {
			throw new Error("no Transfers files at once")
		}

		fireEvent.click(within(transfersGroup).getByRole("radio", { name: "Auto (3)" }))

		await waitFor(() => {
			expect(useDesktopPrefs.getState().prefs?.filesAtOnce).toEqual({ sync: 2 })
		})
		expect(prefs.set).toHaveBeenCalledWith({ filesAtOnce: { sync: 2 } })
		// The page client stays uncapped: the host's turns hold the Transfers card's files at once.
		expect(applyTransferConfig).not.toHaveBeenCalled()
	})

	it("keeps the prefs and tells when main refuses the change", async () => {
		renderCards()
		prefs.set.mockRejectedValueOnce(new Error("invalid prefs"))

		fireEvent.change(select("desktop-speed-transfers-speed"), { target: { value: "maximum" } })

		await waitFor(() => {
			expect(select("desktop-speed-transfers-speed").disabled).toBe(false)
		})
		expect(useDesktopPrefs.getState().prefs).toEqual(PREFS)
		expect(applyTransferConfig).not.toHaveBeenCalled()
	})

	it("goes back to what is stored when main refuses a custom value", async () => {
		renderCards()
		prefs.set.mockRejectedValue(new Error("invalid prefs"))

		fireEvent.change(select("desktop-speed-sync-download"), { target: { value: "custom" } })

		const limit = screen.getByRole("textbox", { name: EN_SETTINGS.settingsTransferDownloadLimitCustomField })

		fireEvent.change(limit, { target: { value: "2.5" } })
		fireEvent.keyDown(limit, { key: "Enter" })

		// The stored Unlimited no longer reads as Custom.
		await waitFor(() => {
			expect(select("desktop-speed-sync-download").value).toBe("0")
		})
		expect(screen.queryByRole("textbox", { name: EN_SETTINGS.settingsTransferDownloadLimitCustomField })).toBeNull()

		const transfersGroup = screen.getAllByRole("radiogroup")[0]

		if (transfersGroup === undefined) {
			throw new Error("no Transfers files at once")
		}

		fireEvent.click(within(transfersGroup).getByRole("radio", { name: EN_SETTINGS.settingsTransferCustom }))

		const files = screen.getByRole("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField })

		fireEvent.change(files, { target: { value: "42" } })
		fireEvent.keyDown(files, { key: "Enter" })

		await waitFor(() => {
			expect(within(transfersGroup).getByRole("radio", { name: "Auto (3)" }).getAttribute("aria-checked")).toBe("true")
		})
		expect(screen.queryByRole("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField })).toBeNull()
		expect(useDesktopPrefs.getState().prefs).toEqual(PREFS)
	})
})

describe("page client transfer config", () => {
	it("is built from the Transfers card's preset and full limits, uncapped as the host's turns cap its uploads", () => {
		const { config, preset } = desktopPageTransferConfig({
			...PREFS,
			speed: { ...PREFS.speed, transfers: { preset: "custom", customConcurrency: 7, uploadKbps: 10, downloadKbps: 1500 } },
			filesAtOnce: { transfers: 10, sync: 1 }
		})

		expect(preset).toBe("custom")
		expect(config).toEqual({
			...buildJsClientConfig({ preset: "custom", customConcurrency: 7, filesAtOnce: 10, uploadKbps: 10, downloadKbps: 1500 }),
			maxConcurrentFiles: 0
		})
		expect(config).toMatchObject({ maxConcurrentFiles: 0, uploadBandwidthKilobytesPerSec: 16, downloadBandwidthKilobytesPerSec: 1500 })
	})

	it("is the default preset when the prefs could not be read", () => {
		expect(desktopPageTransferConfig(null)).toEqual({
			config: { ...buildJsClientConfig({ preset: "balanced" }), maxConcurrentFiles: 0 },
			preset: "balanced"
		})
	})

	it("holds the Transfers card's files at once on the page client while the host has failed, and lifts it after", async () => {
		applyTransferConfig.mockReset()
		applyTransferConfig.mockResolvedValue(undefined)
		useDesktopPrefs.setState({ prefs: { ...PREFS, filesAtOnce: { transfers: 5 } } })

		await setDesktopPageFilesCap(true)
		expect(applyTransferConfig.mock.calls.at(-1)?.[0]).toMatchObject({ maxConcurrentFiles: 5 })
		expect(getAppliedTransferConfig()).toMatchObject({ maxConcurrentFiles: 5 })

		await setDesktopPageFilesCap(false)
		expect(applyTransferConfig.mock.calls.at(-1)?.[0]).toMatchObject({ maxConcurrentFiles: 0 })
		expect(desktopPageTransferConfig(PREFS).config.maxConcurrentFiles).toBe(0)
		useDesktopPrefs.setState({ prefs: PREFS })
	})

	it("applies nothing again while the config is unchanged", async () => {
		applyTransferConfig.mockReset()
		applyTransferConfig.mockResolvedValue(undefined)
		forgetSwClientHandoff.mockClear()
		rememberAppliedTransferConfig(desktopPageTransferConfig(PREFS).config, "balanced")

		await applyDesktopPageTransferConfig(PREFS)
		await applyDesktopPageTransferConfig({ ...PREFS, speed: { ...PREFS.speed, sync: { ...PREFS.speed.sync, preset: "maximum" } } })

		expect(applyTransferConfig).not.toHaveBeenCalled()
		expect(forgetSwClientHandoff).not.toHaveBeenCalled()

		const faster = { ...PREFS, speed: { ...PREFS.speed, transfers: { ...PREFS.speed.transfers, preset: "maximum" as const } } }

		await applyDesktopPageTransferConfig(faster)
		await applyDesktopPageTransferConfig(faster)

		expect(applyTransferConfig).toHaveBeenCalledTimes(1)
		expect(forgetSwClientHandoff).toHaveBeenCalledTimes(1)
	})

	it("keeps the running config when the client refuses, so the same change is tried again", async () => {
		applyTransferConfig.mockReset()
		applyTransferConfig.mockRejectedValueOnce(new Error("InvalidState")).mockResolvedValue(undefined)
		forgetSwClientHandoff.mockClear()

		const running = desktopPageTransferConfig(PREFS).config
		const faster = { ...PREFS, speed: { ...PREFS.speed, transfers: { ...PREFS.speed.transfers, preset: "maximum" as const } } }

		rememberAppliedTransferConfig(running, "balanced")

		await expect(applyDesktopPageTransferConfig(faster)).rejects.toThrow("InvalidState")
		expect(getAppliedTransferConfig()).toEqual(running)
		expect(forgetSwClientHandoff).not.toHaveBeenCalled()

		await applyDesktopPageTransferConfig(faster)

		expect(applyTransferConfig).toHaveBeenCalledTimes(2)
		expect(getAppliedTransferConfig()).toEqual(desktopPageTransferConfig(faster).config)
		expect(forgetSwClientHandoff).toHaveBeenCalledOnce()
	})
})
