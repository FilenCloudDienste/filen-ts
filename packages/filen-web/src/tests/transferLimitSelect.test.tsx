// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { settings as EN_SETTINGS } from "@/locales/en/settings"

await import("@/lib/i18n")

const { TransferSettingsCard } = await import("@/features/settings/components/transfers/transferSettingsCard")

afterEach(() => {
	cleanup()
})

// The limit rows with the real Base UI select, which restores focus to its trigger as it closes.
describe("transfer limit select", () => {
	it("moves focus into the field when Custom is picked", async () => {
		const onChange = vi.fn(() => Promise.resolve(true))

		render(
			<TransferSettingsCard
				value={{ preset: "balanced", customConcurrency: 48, filesAtOnce: undefined, uploadKbps: 0, downloadKbps: 0 }}
				onChange={onChange}
				idPrefix="real"
				disabled={false}
			/>
		)

		const trigger = screen.getByRole("combobox", { name: EN_SETTINGS.settingsTransferUploadLimit })

		fireEvent.click(trigger)

		const option = await screen.findByRole("option", { name: EN_SETTINGS.settingsTransferCustom })

		fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 })
		fireEvent.mouseDown(option, { button: 0 })
		fireEvent.pointerUp(option, { pointerType: "mouse", button: 0 })
		fireEvent.mouseUp(option, { button: 0 })
		fireEvent.click(option)

		const field = await screen.findByRole("textbox", { name: EN_SETTINGS.settingsTransferUploadLimitCustomField })

		await waitFor(() => {
			expect(document.activeElement).toBe(field)
		})
		// Still there once the popup has closed and handed focus back.
		await waitFor(() => {
			expect(screen.queryByRole("listbox")).toBeNull()
		})
		expect(document.activeElement).toBe(field)
		expect(onChange).not.toHaveBeenCalled()
	})
})
