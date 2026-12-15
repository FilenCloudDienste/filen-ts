// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, type ComponentType } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"

// Each Advanced row writes one locally stored setting: a failed write must say so, and the restart note
// (archive memory; the transfer preset applies at once) is only for a value that was stored. The row primitives are stubbed down to one button that fires the
// change, so the rows' own write handling is what runs.
const { setHeic, setDotFilen, setTransfer, setArchive, refetch, applyTransferConfig, remember, forgetHandoff, saves } = vi.hoisted(() => ({
	setHeic: vi.fn<(next: boolean) => Promise<void>>(),
	setDotFilen: vi.fn<(next: boolean) => Promise<void>>(),
	setTransfer: vi.fn<(next: unknown) => Promise<void>>(),
	setArchive: vi.fn<(next: unknown) => Promise<void>>(),
	refetch: vi.fn(),
	applyTransferConfig: vi.fn<(config: unknown) => Promise<void>>(),
	remember: vi.fn(),
	forgetHandoff: vi.fn(),
	// What the Transfers card's onChange resolved to, per change: whether the change was stored.
	saves: [] as Promise<boolean>[]
}))

const CHOSEN_CONFIG = { concurrency: 160, fileIoMemoryBudget: 1, rateLimitPerSec: 640 }

vi.mock("@/features/drive/lib/heicUpload", () => ({ setHeicUploadConvertPreference: setHeic }))
vi.mock("@/features/drive/lib/preferences", () => ({ DEFAULT_SHOW_DOT_FILEN: false, setShowDotFilen: setDotFilen }))
vi.mock("@/features/settings/lib/transferConfig", () => ({
	setTransferPreferences: setTransfer,
	buildJsClientConfig: (prefs: { preset: string }) => (prefs.preset === "custom" ? CHOSEN_CONFIG : null),
	rememberAppliedTransferConfig: remember,
	transferSettingsValueOf: (prefs: unknown) => prefs,
	withTransferChange: (prefs: object, change: { customConcurrency: number }) => ({
		...prefs,
		preset: "custom",
		customConcurrency: change.customConcurrency
	})
}))
vi.mock("@/features/settings/components/transfers/transferSettingsCard", () => ({
	TransferSettingsCard: ({
		onChange
	}: {
		onChange: (change: { kind: "customConcurrency"; customConcurrency: number }) => Promise<boolean>
	}) =>
		createElement(
			"button",
			{
				type: "button",
				onClick: () => {
					saves.push(onChange({ kind: "customConcurrency", customConcurrency: 2 }))
				}
			},
			"change"
		)
}))

vi.mock("@/features/drive/lib/saveDownload", () => ({ forgetSwClientHandoff: forgetHandoff }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: { applyTransferConfig } }))
vi.mock("@/features/settings/lib/archiveConfig", () => ({
	setArchivePreferences: setArchive,
	ARCHIVE_CODEC_MEMORY_MIB: [64, 128],
	DEFAULT_ARCHIVE_PREFERENCES: { codecMemoryMib: 64 }
}))
vi.mock("@/features/drive/lib/archiveHelpers", () => ({ archiveCodecMemBudget: () => new Promise(() => undefined) }))
vi.mock("@/features/drive/queries/drive", () => ({
	useHeicUploadConvertPreferenceQuery: () => ({ data: false, refetch }),
	useShowDotFilenPreferenceQuery: () => ({ data: false, refetch })
}))
vi.mock("@/features/settings/queries/preferences", () => ({
	useTransferPreferencesQuery: () => ({ data: { preset: "balanced" }, isFetching: false, refetch }),
	useArchivePreferencesQuery: () => ({ data: { codecMemoryMib: 64 }, isFetching: false, refetch })
}))
vi.mock("@/features/settings/components/settingRows", () => ({
	PreferenceToggleRow: ({ onCheckedChange }: { onCheckedChange: (checked: boolean) => void }) =>
		createElement(
			"button",
			{
				type: "button",
				onClick: () => {
					onCheckedChange(true)
				}
			},
			"change"
		),
	SettingsSelectRow: ({ options, onChange }: { options: { value: string }[]; onChange: (value: string) => void }) =>
		createElement(
			"button",
			{
				type: "button",
				onClick: () => {
					onChange(options.at(-1)?.value ?? "")
				}
			},
			"change"
		)
}))

const { toastError, toastInfo } = vi.hoisted(() => ({ toastError: vi.fn(), toastInfo: vi.fn() }))

vi.mock("sonner", () => ({ toast: { error: toastError, info: toastInfo } }))

import "@/lib/i18n"
import { settings as EN_SETTINGS } from "@/locales/en/settings"
import { UploadsRow } from "@/features/settings/components/advanced/uploadsRow"
import { DotFilenRow } from "@/features/settings/components/advanced/dotFilenRow"
import { TransferConfigRow } from "@/features/settings/components/advanced/transferConfigRow"
import { ArchiveMemoryRow } from "@/features/settings/components/advanced/archiveMemoryRow"

const ROWS: [string, ComponentType, typeof setHeic | typeof setTransfer, boolean][] = [
	["uploads", UploadsRow, setHeic, false],
	["dot-filen", DotFilenRow, setDotFilen, false],
	["transfer preset", TransferConfigRow, setTransfer, false],
	["archive memory", ArchiveMemoryRow, setArchive, true]
]

async function change(): Promise<void> {
	fireEvent.click(screen.getByRole("button", { name: "change" }))
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

beforeEach(() => {
	saves.length = 0

	for (const set of [setHeic, setDotFilen, setTransfer, setArchive]) {
		set.mockResolvedValue(undefined)
	}

	applyTransferConfig.mockResolvedValue(undefined)
})

describe.each(ROWS)("the %s row", (_, Row, set, restartNote) => {
	it("says the setting could not be saved, and nothing else, when the write fails", async () => {
		set.mockRejectedValue(new Error("storage"))
		render(createElement(Row))

		await change()

		expect(toastError).toHaveBeenCalledExactlyOnceWith(EN_SETTINGS.settingsDocumentsSaveFailed)
		expect(toastInfo).not.toHaveBeenCalled()
		expect(refetch).not.toHaveBeenCalled()
	})

	it("re-reads the stored value once written", async () => {
		render(createElement(Row))

		await change()

		expect(set).toHaveBeenCalledOnce()
		expect(refetch).toHaveBeenCalledOnce()
		expect(toastError).not.toHaveBeenCalled()

		if (restartNote) {
			expect(toastInfo).toHaveBeenCalledExactlyOnceWith(EN_SETTINGS.settingsAdvancedRestartRequired)
		}
	})
})

// A Transfers card change applies to the running clients once stored: the worker's client through its setters,
// the service worker's at the next handoff.
describe("the transfer preset row's live apply", () => {
	it("applies the stored preset to the worker's client and the next service worker handoff", async () => {
		render(createElement(TransferConfigRow))

		await change()

		expect(setTransfer).toHaveBeenCalledExactlyOnceWith({ preset: "custom", customConcurrency: 2 })
		expect(remember).toHaveBeenCalledExactlyOnceWith(CHOSEN_CONFIG, "custom")
		expect(forgetHandoff).toHaveBeenCalledOnce()
		expect(applyTransferConfig).toHaveBeenCalledExactlyOnceWith(CHOSEN_CONFIG)
		expect(toastError).not.toHaveBeenCalled()
		expect(toastInfo).not.toHaveBeenCalled()
		await expect(saves[0]).resolves.toBe(true)
	})

	it("applies nothing when the preset was not stored", async () => {
		setTransfer.mockRejectedValue(new Error("storage"))
		render(createElement(TransferConfigRow))

		await change()

		expect(applyTransferConfig).not.toHaveBeenCalled()
		expect(remember).not.toHaveBeenCalled()
		expect(forgetHandoff).not.toHaveBeenCalled()
		// The card is told, so a custom value goes back to what is stored; the toast still says so.
		await expect(saves[0]).resolves.toBe(false)
		expect(toastError).toHaveBeenCalledExactlyOnceWith(EN_SETTINGS.settingsDocumentsSaveFailed)
	})

	it("says when the running client did not take it", async () => {
		applyTransferConfig.mockRejectedValue(new Error("InvalidState"))
		render(createElement(TransferConfigRow))

		await change()

		expect(toastError).toHaveBeenCalledExactlyOnceWith(EN_SETTINGS.settingsAdvancedTransferApplyFailed)
		// Stored, so the card keeps it: it runs from the next load.
		await expect(saves[0]).resolves.toBe(true)
	})

	// The handoffs get only a config the client runs, so a retry of the same value applies and is then handed over.
	it("hands over nothing the client refused, and the same value retried once it takes it", async () => {
		applyTransferConfig.mockRejectedValueOnce(new Error("InvalidState"))
		render(createElement(TransferConfigRow))

		await change()

		expect(applyTransferConfig).toHaveBeenCalledOnce()
		expect(remember).not.toHaveBeenCalled()
		expect(forgetHandoff).not.toHaveBeenCalled()

		await change()

		expect(applyTransferConfig).toHaveBeenCalledTimes(2)
		expect(applyTransferConfig).toHaveBeenLastCalledWith(CHOSEN_CONFIG)
		expect(remember).toHaveBeenCalledExactlyOnceWith(CHOSEN_CONFIG, "custom")
		expect(forgetHandoff).toHaveBeenCalledOnce()
	})
})
