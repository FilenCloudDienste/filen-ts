// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { appHelpAnchor } from "@filen/shared/assistant"
import { settings as EN_SETTINGS } from "@/locales/en/settings"

// The Transfers card (layout A). Selects are stubbed down to native ones so their options can be read; the rest runs
// as shipped.
vi.mock("@/features/settings/components/settingRows", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/settings/components/settingRows")>()),
	SettingsSelectRow: ({
		label,
		description,
		options,
		value,
		onChange
	}: {
		label: string
		description: string | undefined
		options: { value: string; label: string; disabled?: boolean }[]
		value: string | undefined
		onChange: (value: string) => void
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
			)
		)
}))

await import("@/lib/i18n")

const { TransferSettingsCard } = await import("@/features/settings/components/transfers/transferSettingsCard")

type Value = Parameters<typeof TransferSettingsCard>[0]["value"]

const BASE = { preset: "balanced", customConcurrency: 48, filesAtOnce: undefined, uploadKbps: 0, downloadKbps: 0 } as const

function renderCard(value: Value, helpIds?: { filesAtOnceHelpId: "filesAtOnce"; piecesHelpId: "transferChunks" }) {
	const onChange = vi.fn()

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

	it("offers the limits in MB/s, keeping a stored limit off the list", () => {
		const onChange = renderCard({ ...BASE, uploadKbps: 1500 })
		const upload = screen.getByRole("combobox", { name: EN_SETTINGS.settingsTransferUploadLimit })

		expect(optionLabels(upload)).toEqual(["Unlimited", "1 MB/s", "1500 KB/s", "2 MB/s", "5 MB/s", "10 MB/s", "25 MB/s", "50 MB/s"])
		expect(optionLabels(screen.getByRole("combobox", { name: EN_SETTINGS.settingsTransferDownloadLimit }))).toHaveLength(7)

		fireEvent.change(upload, { target: { value: "5120" } })
		expect(onChange).toHaveBeenLastCalledWith({ kind: "uploadKbps", kbps: 5120 })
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
			createElement(TransferSettingsCard, { value: BASE, onChange: vi.fn(), idPrefix: "a", disabled: false })
		)

		expect(container.querySelector(`#${appHelpAnchor("filesAtOnce")}`)).toBeNull()
		expect(container.querySelector(`#${appHelpAnchor("transferChunks")}`)).toBeNull()
		cleanup()

		renderCard(BASE, { filesAtOnceHelpId: "filesAtOnce", piecesHelpId: "transferChunks" })

		expect(document.getElementById(appHelpAnchor("filesAtOnce"))).not.toBeNull()
		expect(document.getElementById(appHelpAnchor("transferChunks"))?.textContent).toContain(EN_SETTINGS.settingsTransferAdvanced)
	})
})
