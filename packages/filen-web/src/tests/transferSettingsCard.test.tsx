// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement, useState, type ReactNode } from "react"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { uploadKbpsForSdk } from "@filen/shared"
import { appHelpAnchor } from "@filen/shared/assistant"
import { settings as EN_SETTINGS } from "@/locales/en/settings"
import type { TransferSettingsChange } from "@/features/settings/lib/transferSettings"

// The Transfers card (layout A). Selects are stubbed down to native ones so their options can be read; the rest runs
// as shipped.
vi.mock("@/features/settings/components/settingRows", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/settings/components/settingRows")>()),
	SettingsSelectRow: ({
		label,
		description,
		options,
		value,
		onChange,
		children
	}: {
		label: string
		description: string | undefined
		options: { value: string; label: string; disabled?: boolean }[]
		value: string | undefined
		onChange: (value: string) => void
		children?: ReactNode
	}) =>
		createElement(
			"div",
			null,
			description,
			createElement(
				"select",
				{
					"aria-label": label,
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

await import("@/lib/i18n")

const { TransferSettingsCard } = await import("@/features/settings/components/transfers/transferSettingsCard")

type Value = Parameters<typeof TransferSettingsCard>[0]["value"]

const BASE = { preset: "balanced", customConcurrency: 48, filesAtOnce: undefined, uploadKbps: 0, downloadKbps: 0 } as const

function renderCard(value: Value, helpIds?: { filesAtOnceHelpId: "filesAtOnce"; piecesHelpId: "transferChunks" }) {
	const onChange = vi.fn((_change: TransferSettingsChange) => Promise.resolve(true))

	render(
		createElement(TransferSettingsCard, {
			value,
			onChange,
			idPrefix: "test",
			disabled: false,
			...helpIds
		})
	)

	return onChange
}

// A card whose value follows its own changes, as the pages' stores do.
function renderLiveCard(initial: NonNullable<Value>) {
	const onChange = vi.fn()

	function Live() {
		const [value, setValue] = useState(initial)

		return createElement(TransferSettingsCard, {
			value,
			onChange: change => {
				onChange(change)
				setValue(current =>
					change.kind === "filesAtOnce"
						? { ...current, filesAtOnce: change.filesAtOnce }
						: change.kind === "uploadKbps"
							? { ...current, uploadKbps: change.kbps }
							: change.kind === "downloadKbps"
								? { ...current, downloadKbps: change.kbps }
								: current
				)

				return Promise.resolve(true)
			},
			idPrefix: "live",
			disabled: false
		})
	}

	render(createElement(Live))

	return onChange
}

// A card whose parent saves each change a moment later, as the kv store and desktop prefs do, disabling it meanwhile, or
// fails to (`saves` false: the value stays and the change resolves false).
function renderSavingCard(initial: NonNullable<Value>, saves = true) {
	const onChange = vi.fn()

	function Saving() {
		const [value, setValue] = useState(initial)
		const [saving, setSaving] = useState(false)

		return createElement(TransferSettingsCard, {
			value,
			onChange: change => {
				onChange(change)
				setSaving(true)

				return new Promise<boolean>(resolve => {
					setTimeout(() => {
						setSaving(false)

						if (saves) {
							setValue(current =>
								change.kind === "filesAtOnce"
									? { ...current, filesAtOnce: change.filesAtOnce }
									: change.kind === "downloadKbps"
										? { ...current, downloadKbps: change.kbps }
										: current
							)
						}

						resolve(saves)
					}, 10)
				})
			},
			idPrefix: "saving",
			disabled: saving
		})
	}

	render(createElement(Saving))

	return onChange
}

function optionLabels(select: HTMLElement): string[] {
	return within(select)
		.getAllByRole("option")
		.map(option => option.textContent)
}

afterEach(() => {
	cleanup()
})

describe("TransferSettingsCard", () => {
	it("labels Auto with the preset's own number of files", () => {
		renderCard({ ...BASE, preset: "slowConnection" })
		expect(screen.getByRole("radio", { name: "Auto (1)" })).toBeTruthy()
		cleanup()

		renderCard({ ...BASE, preset: "maximum" })
		expect(screen.getByRole("radio", { name: EN_SETTINGS.settingsTransferFilesAtOnceAutoNoLimit })).toBeTruthy()
		cleanup()

		renderCard({ ...BASE, preset: "custom", filesAtOnce: 10 })
		expect(screen.getByRole("radio", { name: "Auto (3)" })).toBeTruthy()
	})

	it("sends a picked number of files, and Auto as no override", () => {
		const onChange = renderCard({ ...BASE, filesAtOnce: 5 })

		fireEvent.click(screen.getByRole("radio", { name: "2" }))
		expect(onChange).toHaveBeenLastCalledWith({ kind: "filesAtOnce", filesAtOnce: 2 })

		fireEvent.click(screen.getByRole("radio", { name: "Auto (3)" }))
		expect(onChange).toHaveBeenLastCalledWith({ kind: "filesAtOnce", filesAtOnce: undefined })
	})

	it("offers the limits in MB/s and Custom, and sends a picked one", () => {
		const onChange = renderCard(BASE)
		const upload = screen.getByRole("combobox", { name: EN_SETTINGS.settingsTransferUploadLimit })

		expect(optionLabels(upload)).toEqual(["Unlimited", "1 MB/s", "2 MB/s", "5 MB/s", "10 MB/s", "25 MB/s", "50 MB/s", "Custom"])
		expect(screen.queryByRole("textbox", { name: EN_SETTINGS.settingsTransferUploadLimitCustomField })).toBeNull()

		fireEvent.change(upload, { target: { value: "5120" } })
		expect(onChange).toHaveBeenLastCalledWith({ kind: "uploadKbps", kbps: 5120 })
	})

	it("shows a stored limit off the list as Custom with its MB/s, and keeps it when the same MB/s is typed", () => {
		const onChange = renderCard({ ...BASE, uploadKbps: 1500 })

		expect(screen.getByRole<HTMLSelectElement>("combobox", { name: EN_SETTINGS.settingsTransferUploadLimit }).value).toBe("custom")

		const field = screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferUploadLimitCustomField })

		expect(field.value).toBe("1.5")
		fireEvent.blur(field)
		fireEvent.change(field, { target: { value: "1.5" } })
		fireEvent.blur(field)
		expect(onChange).not.toHaveBeenCalled()

		fireEvent.change(field, { target: { value: "1,6" } })
		fireEvent.keyDown(field, { key: "Enter" })
		expect(onChange).toHaveBeenLastCalledWith({ kind: "uploadKbps", kbps: 1638 })
	})

	it("commits a custom limit in MB/s on Enter or blur only, clamped, and rejects junk", () => {
		const onChange = renderCard(BASE)
		const download = screen.getByRole<HTMLSelectElement>("combobox", { name: EN_SETTINGS.settingsTransferDownloadLimit })

		fireEvent.change(download, { target: { value: "custom" } })
		expect(onChange).not.toHaveBeenCalled()

		const field = screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferDownloadLimitCustomField })

		expect(field.value).toBe("")
		expect(document.activeElement).toBe(field)

		fireEvent.change(field, { target: { value: "2" } })
		fireEvent.change(field, { target: { value: "2.5" } })
		expect(onChange).not.toHaveBeenCalled()

		fireEvent.change(field, { target: { value: "fast" } })
		expect(field.getAttribute("aria-invalid")).toBe("true")
		fireEvent.keyDown(field, { key: "Enter" })
		expect(onChange).not.toHaveBeenCalled()

		// Left without a value, Custom closes and the select shows the stored limit again.
		expect(download.value).toBe("0")

		fireEvent.change(download, { target: { value: "custom" } })

		const reopened = screen.getByRole("textbox", { name: EN_SETTINGS.settingsTransferDownloadLimitCustomField })

		fireEvent.change(reopened, { target: { value: "2.5" } })
		fireEvent.blur(reopened)
		expect(onChange).toHaveBeenLastCalledWith({ kind: "downloadKbps", kbps: 2560 })

		cleanup()

		const clamped = renderCard({ ...BASE, downloadKbps: 2560 })
		const high = screen.getByRole("textbox", { name: EN_SETTINGS.settingsTransferDownloadLimitCustomField })

		fireEvent.change(high, { target: { value: "50000" } })
		fireEvent.blur(high)
		expect(clamped).toHaveBeenLastCalledWith({ kind: "downloadKbps", kbps: 10_240_000 })

		fireEvent.change(high, { target: { value: "0.1" } })
		fireEvent.blur(high)
		expect(clamped).toHaveBeenLastCalledWith({ kind: "downloadKbps", kbps: 102 })

		clamped.mockClear()

		for (const junk of ["0.05", "1,000", "2.55"]) {
			fireEvent.change(high, { target: { value: junk } })
			fireEvent.blur(high)
		}

		expect(clamped).not.toHaveBeenCalled()

		// 0 is no limit.
		fireEvent.change(high, { target: { value: "0" } })
		fireEvent.blur(high)
		expect(clamped).toHaveBeenLastCalledWith({ kind: "downloadKbps", kbps: 0 })
	})

	it("restores the last custom limit when Custom is picked again", () => {
		const onChange = renderLiveCard({ ...BASE, uploadKbps: 2560 })
		const upload = screen.getByRole("combobox", { name: EN_SETTINGS.settingsTransferUploadLimit })

		fireEvent.change(upload, { target: { value: "0" } })
		expect(onChange).toHaveBeenLastCalledWith({ kind: "uploadKbps", kbps: 0 })

		expect(screen.queryByRole("textbox", { name: EN_SETTINGS.settingsTransferUploadLimitCustomField })).toBeNull()

		fireEvent.change(upload, { target: { value: "custom" } })
		expect(onChange).toHaveBeenLastCalledWith({ kind: "uploadKbps", kbps: 2560 })
		expect(screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferUploadLimitCustomField }).value).toBe(
			"2.5"
		)
	})

	it("shows a stored number of files off the segments as Custom with its field", () => {
		renderCard({ ...BASE, filesAtOnce: 42 })

		const custom = screen.getByRole("radio", { name: EN_SETTINGS.settingsTransferCustom })

		expect(custom.getAttribute("aria-checked")).toBe("true")
		expect(screen.getByRole("radiogroup").querySelectorAll('[aria-checked="true"]')).toHaveLength(1)
		expect(screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField }).value).toBe("42")
		expect(screen.getByText(EN_SETTINGS.settingsTransferFilesAtOnceUnit)).toBeTruthy()
	})

	it("commits a custom number of files on Enter or blur only, clamped to at most 100, and rejects junk", () => {
		const onChange = renderCard(BASE)
		const custom = screen.getByRole("radio", { name: EN_SETTINGS.settingsTransferCustom })

		fireEvent.pointerDown(custom)
		fireEvent.click(custom)
		expect(onChange).not.toHaveBeenCalled()

		const field = screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField })

		// Picked with a pointer, the field takes focus.
		expect(document.activeElement).toBe(field)
		fireEvent.change(field, { target: { value: "4" } })
		fireEvent.change(field, { target: { value: "42" } })
		expect(onChange).not.toHaveBeenCalled()
		fireEvent.keyDown(field, { key: "Enter" })
		expect(onChange).toHaveBeenLastCalledWith({ kind: "filesAtOnce", filesAtOnce: 42 })
		cleanup()

		const clamped = renderCard({ ...BASE, filesAtOnce: 42 })
		const stored = screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField })

		fireEvent.change(stored, { target: { value: "250" } })
		fireEvent.blur(stored)
		expect(clamped).toHaveBeenLastCalledWith({ kind: "filesAtOnce", filesAtOnce: 100 })

		clamped.mockClear()

		for (const junk of ["0", "-3", "", "1,000", "7.25"]) {
			fireEvent.change(stored, { target: { value: junk } })
			fireEvent.blur(stored)
		}

		expect(clamped).not.toHaveBeenCalled()
		// The committed number stays in the field while the parent saves it.
		expect(stored.value).toBe("100")
	})

	it("leaves focus in the segments when Custom is reached without a pointer", () => {
		renderCard(BASE)

		const custom = screen.getByRole("radio", { name: EN_SETTINGS.settingsTransferCustom })

		custom.focus()
		fireEvent.click(custom)

		expect(screen.getByRole("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField })).toBeTruthy()
		expect(document.activeElement).not.toBe(screen.getByRole("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField }))
	})

	it("keeps a committed custom number in its focused field while the parent saves it", async () => {
		vi.useFakeTimers()

		try {
			const onChange = renderSavingCard(BASE)
			const custom = screen.getByRole("radio", { name: EN_SETTINGS.settingsTransferCustom })

			fireEvent.pointerDown(custom)
			fireEvent.click(custom)

			const field = screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField })

			fireEvent.change(field, { target: { value: "42" } })
			fireEvent.keyDown(field, { key: "Enter" })

			expect(onChange).toHaveBeenLastCalledWith({ kind: "filesAtOnce", filesAtOnce: 42 })
			// Before the save lands: Custom stays chosen, the field stays mounted, focused and showing 42.
			expect(custom.getAttribute("aria-checked")).toBe("true")
			expect(screen.getByRole("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField })).toBe(field)
			expect(document.activeElement).toBe(field)
			expect(field.value).toBe("42")
			// A browser blurs a disabled field, which jsdom does not: only locked against typing.
			expect(field.disabled).toBe(false)
			expect(field.readOnly).toBe(true)
			expect(field.getAttribute("aria-disabled")).toBe("true")

			await act(async () => {
				await vi.advanceTimersByTimeAsync(20)
			})

			expect(custom.getAttribute("aria-checked")).toBe("true")
			expect(document.activeElement).toBe(field)
			expect(field.value).toBe("42")
			expect(field.readOnly).toBe(false)
			expect(onChange).toHaveBeenCalledOnce()
		} finally {
			vi.useRealTimers()
		}
	})

	it("keeps a committed custom limit in its focused field while the parent saves it", async () => {
		vi.useFakeTimers()

		try {
			const onChange = renderSavingCard(BASE)
			const download = screen.getByRole<HTMLSelectElement>("combobox", { name: EN_SETTINGS.settingsTransferDownloadLimit })

			fireEvent.change(download, { target: { value: "custom" } })

			const field = screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferDownloadLimitCustomField })

			fireEvent.change(field, { target: { value: "2.5" } })
			fireEvent.keyDown(field, { key: "Enter" })

			expect(onChange).toHaveBeenLastCalledWith({ kind: "downloadKbps", kbps: 2560 })
			expect(download.value).toBe("custom")
			expect(document.activeElement).toBe(field)
			expect(field.value).toBe("2.5")
			expect(field.disabled).toBe(false)

			await act(async () => {
				await vi.advanceTimersByTimeAsync(20)
			})

			expect(download.value).toBe("custom")
			expect(document.activeElement).toBe(field)
			expect(field.value).toBe("2.5")
		} finally {
			vi.useRealTimers()
		}
	})

	it("stays on Custom when its field is left while the value is saved", async () => {
		vi.useFakeTimers()

		try {
			renderSavingCard(BASE)

			const download = screen.getByRole<HTMLSelectElement>("combobox", { name: EN_SETTINGS.settingsTransferDownloadLimit })

			fireEvent.change(download, { target: { value: "custom" } })

			const field = screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferDownloadLimitCustomField })

			fireEvent.change(field, { target: { value: "2.5" } })
			fireEvent.keyDown(field, { key: "Enter" })
			fireEvent.blur(field)

			expect(download.value).toBe("custom")
			expect(field.isConnected).toBe(true)

			await act(async () => {
				await vi.advanceTimersByTimeAsync(20)
			})

			expect(download.value).toBe("custom")
			expect(field.value).toBe("2.5")
		} finally {
			vi.useRealTimers()
		}
	})

	it("keeps a typed custom value on Enter while disabled, and commits it when the field is left", () => {
		const onChange = vi.fn((_change: TransferSettingsChange) => Promise.resolve(true))
		const card = (disabled: boolean) =>
			createElement(TransferSettingsCard, { value: { ...BASE, filesAtOnce: 42 }, onChange, idPrefix: "test", disabled })
		const { rerender } = render(card(false))
		const field = screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField })

		fireEvent.change(field, { target: { value: "50" } })
		// The settings are read again in the background.
		rerender(card(true))
		fireEvent.keyDown(field, { key: "Enter" })

		expect(onChange).not.toHaveBeenCalled()
		expect(field.value).toBe("50")

		fireEvent.blur(field)

		expect(onChange).toHaveBeenCalledExactlyOnceWith({ kind: "filesAtOnce", filesAtOnce: 50 })
	})

	it("closes a Custom left with no number, also while disabled", () => {
		const onChange = vi.fn((_change: TransferSettingsChange) => Promise.resolve(true))
		const card = (disabled: boolean) => createElement(TransferSettingsCard, { value: BASE, onChange, idPrefix: "test", disabled })
		const { rerender } = render(card(false))
		const download = screen.getByRole<HTMLSelectElement>("combobox", { name: EN_SETTINGS.settingsTransferDownloadLimit })

		fireEvent.change(download, { target: { value: "custom" } })
		rerender(card(true))
		fireEvent.blur(screen.getByRole("textbox", { name: EN_SETTINGS.settingsTransferDownloadLimitCustomField }))

		expect(download.value).toBe("0")
		expect(onChange).not.toHaveBeenCalled()
	})

	it("goes back to what is stored when a custom value is not saved", async () => {
		vi.useFakeTimers()

		try {
			renderSavingCard({ ...BASE, filesAtOnce: 42 }, false)

			const files = screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField })

			fireEvent.change(files, { target: { value: "50" } })
			fireEvent.keyDown(files, { key: "Enter" })
			expect(files.value).toBe("50")

			// The card takes no second change while it saves the first.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(20)
			})

			const download = screen.getByRole<HTMLSelectElement>("combobox", { name: EN_SETTINGS.settingsTransferDownloadLimit })

			fireEvent.change(download, { target: { value: "custom" } })

			const limit = screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferDownloadLimitCustomField })

			fireEvent.change(limit, { target: { value: "2.5" } })
			fireEvent.keyDown(limit, { key: "Enter" })
			expect(download.value).toBe("custom")

			await act(async () => {
				await vi.advanceTimersByTimeAsync(20)
			})

			// The stored 42 shows again, and the stored Unlimited no longer reads as Custom.
			expect(screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField }).value).toBe(
				"42"
			)
			expect(download.value).toBe("0")
			expect(screen.queryByRole("textbox", { name: EN_SETTINGS.settingsTransferDownloadLimitCustomField })).toBeNull()
		} finally {
			vi.useRealTimers()
		}
	})

	it("closes Custom reached with the arrow keys when focus leaves the row with no number", () => {
		const onChange = renderCard(BASE)
		const custom = screen.getByRole("radio", { name: EN_SETTINGS.settingsTransferCustom })

		custom.focus()
		fireEvent.click(custom)
		expect(custom.getAttribute("aria-checked")).toBe("true")

		fireEvent.blur(custom, { relatedTarget: document.body })

		expect(screen.queryByRole("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField })).toBeNull()
		expect(screen.getByRole("radio", { name: "Auto (3)" }).getAttribute("aria-checked")).toBe("true")
		expect(onChange).not.toHaveBeenCalled()
	})

	it("writes nothing when the stored segment or limit is picked again from Custom", () => {
		const onChange = renderCard({ ...BASE, filesAtOnce: 2, downloadKbps: 1024 })
		const custom = screen.getByRole("radio", { name: EN_SETTINGS.settingsTransferCustom })

		custom.focus()
		fireEvent.click(custom)
		fireEvent.click(screen.getByRole("radio", { name: "2" }))

		const download = screen.getByRole("combobox", { name: EN_SETTINGS.settingsTransferDownloadLimit })

		fireEvent.change(download, { target: { value: "custom" } })
		fireEvent.change(download, { target: { value: "1024" } })

		expect(onChange).not.toHaveBeenCalled()
	})

	it("describes each custom field by its unit", () => {
		renderCard({ ...BASE, filesAtOnce: 42, uploadKbps: 1500 })

		const files = screen.getByRole("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField })
		const upload = screen.getByRole("textbox", { name: EN_SETTINGS.settingsTransferUploadLimitCustomField })

		expect(document.getElementById(files.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
			EN_SETTINGS.settingsTransferFilesAtOnceUnit
		)
		expect(document.getElementById(upload.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
			EN_SETTINGS.settingsTransferLimitUnitMbps
		)
	})

	it("restores the last custom number of files when Custom is picked again", () => {
		const onChange = renderLiveCard({ ...BASE, filesAtOnce: 42 })

		fireEvent.click(screen.getByRole("radio", { name: "2" }))
		expect(onChange).toHaveBeenLastCalledWith({ kind: "filesAtOnce", filesAtOnce: 2 })

		expect(screen.queryByRole("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField })).toBeNull()

		fireEvent.click(screen.getByRole("radio", { name: EN_SETTINGS.settingsTransferCustom }))
		expect(onChange).toHaveBeenLastCalledWith({ kind: "filesAtOnce", filesAtOnce: 42 })
		expect(screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferFilesAtOnceCustomField }).value).toBe("42")
	})

	it("floors a small custom upload limit for the SDK, never in what it stores", () => {
		const onChange = renderCard({ ...BASE, uploadKbps: 8 })
		const field = screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsTransferUploadLimitCustomField })

		// 8 KB/s from an older build reads as 0.1 MB/s and stays stored as it is until a different value is typed.
		expect(field.value).toBe("0.1")
		fireEvent.change(field, { target: { value: "0.1" } })
		fireEvent.blur(field)
		expect(onChange).not.toHaveBeenCalled()
		expect(uploadKbpsForSdk(8)).toBe(16)
	})

	it("shows Custom while it is stored, never as a choice", () => {
		renderCard({ ...BASE, preset: "custom" })

		const speed = screen.getByRole("combobox", { name: EN_SETTINGS.settingsAdvancedTransferPreset })
		const custom = within(speed).getByRole("option", { name: EN_SETTINGS.settingsAdvancedPresetCustom })

		expect(optionLabels(speed)).toEqual(["Gentle", "Light", "Balanced", "Fast", "Fastest", "Custom"])
		expect((custom as HTMLOptionElement).disabled).toBe(true)
		expect(screen.getByText(EN_SETTINGS.settingsTransferSpeedDescriptionCustom)).toBeTruthy()
		cleanup()

		renderCard(BASE)
		expect(optionLabels(screen.getByRole("combobox", { name: EN_SETTINGS.settingsAdvancedTransferPreset }))).not.toContain("Custom")
	})

	it("goes back to Balanced when the parallel pieces are set to Automatic", () => {
		const onChange = renderCard({ ...BASE, preset: "custom", customConcurrency: 7 })

		fireEvent.click(screen.getByRole("button", { name: EN_SETTINGS.settingsTransferAdvanced }))

		const pieces = screen.getByRole("textbox", { name: EN_SETTINGS.settingsAdvancedTransferChunks })

		expect((pieces as HTMLInputElement).value).toBe("7")
		fireEvent.change(pieces, { target: { value: "" } })
		fireEvent.blur(pieces)
		expect(onChange).toHaveBeenLastCalledWith({ kind: "preset", preset: "balanced" })

		fireEvent.change(pieces, { target: { value: "12" } })
		fireEvent.blur(pieces)
		expect(onChange).toHaveBeenLastCalledWith({ kind: "customConcurrency", customConcurrency: 12 })
	})

	it("shows Automatic for a preset's own parallel pieces", () => {
		renderCard({ ...BASE, preset: "performance", customConcurrency: 12 })

		fireEvent.click(screen.getByRole("button", { name: EN_SETTINGS.settingsTransferAdvanced }))

		const pieces = screen.getByRole<HTMLInputElement>("textbox", { name: EN_SETTINGS.settingsAdvancedTransferChunks })

		expect(pieces.value).toBe("")
		expect(pieces.placeholder).toBe(EN_SETTINGS.settingsTransferPiecesAutomatic)
	})

	// Two desktop cards share a page: only the card given help ids carries the anchors. The parallel pieces' anchor is
	// on the Advanced header, which shows while the section is collapsed.
	it("anchors help only where asked, the parallel pieces on the Advanced header", () => {
		const { container } = render(
			createElement(TransferSettingsCard, {
				value: BASE,
				onChange: () => Promise.resolve(true),
				idPrefix: "a",
				disabled: false
			})
		)

		expect(container.querySelector(`#${appHelpAnchor("filesAtOnce")}`)).toBeNull()
		expect(container.querySelector(`#${appHelpAnchor("transferChunks")}`)).toBeNull()
		cleanup()

		renderCard(BASE, { filesAtOnceHelpId: "filesAtOnce", piecesHelpId: "transferChunks" })

		expect(document.getElementById(appHelpAnchor("filesAtOnce"))).not.toBeNull()
		expect(document.getElementById(appHelpAnchor("transferChunks"))?.textContent).toContain(EN_SETTINGS.settingsTransferAdvanced)
	})
})
