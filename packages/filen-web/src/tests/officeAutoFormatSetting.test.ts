// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { fireEvent, render, screen } from "@testing-library/react"

// Word's AutoFormat As You Type the docx editor opens with: on for a choice stored before the setting existed,
// off where the user turned it off, from its switches in Settings, Office.

const { stored } = vi.hoisted(() => ({
	stored: new Map<string, unknown>([["office.viewSettings.v1", { markup: "all", docxView: "pages", slideRail: false, notesPane: true }]])
}))

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: (key: string) => Promise.resolve(stored.get(key) ?? null),
	kvSetJson: (key: string, value: unknown) => {
		stored.set(key, value)

		return Promise.resolve()
	}
}))

const { docxAutoFormat, loadOfficeViewSettings, officeViewSettings, setOfficeViewSettings } =
	await import("@/features/office/lib/officeViewSettings")
const { browserLanguage } = await import("@/features/spreadsheet/formulaBar/sheetLocale")

await import("@/lib/i18n")
const { settings: EN_SETTINGS } = await import("@/locales/en/settings")
const { OfficeWordRows } = await import("@/features/settings/components/office/deviceRows")

describe("docx AutoFormat setting", () => {
	it("keeps quotes and lists on for an older stored choice and stores each switch", async () => {
		await loadOfficeViewSettings()
		expect(officeViewSettings().markup).toBe("all")
		expect(docxAutoFormat()).toEqual({ quotes: true, lists: true, replace: true, capitalize: true, language: browserLanguage() })

		setOfficeViewSettings({ autoQuotes: false })
		expect(docxAutoFormat()).toMatchObject({ quotes: false, lists: true })

		setOfficeViewSettings({ autoLists: false })
		expect(docxAutoFormat()).toMatchObject({ quotes: false, lists: false })
		await vi.waitFor(() => {
			expect(stored.get("office.viewSettings.v1")).toMatchObject({ markup: "all", autoQuotes: false, autoLists: false })
		})
	})

	it("stores the AutoCorrect switches", async () => {
		await loadOfficeViewSettings()
		expect(docxAutoFormat()).toMatchObject({ replace: true, capitalize: true })

		setOfficeViewSettings({ autoReplace: false })
		expect(docxAutoFormat()).toMatchObject({ replace: false, capitalize: true })

		setOfficeViewSettings({ autoCapitalize: false })
		expect(docxAutoFormat()).toMatchObject({ replace: false, capitalize: false })
		await vi.waitFor(() => {
			expect(stored.get("office.viewSettings.v1")).toMatchObject({ autoReplace: false, autoCapitalize: false })
		})
		setOfficeViewSettings({ autoReplace: true, autoCapitalize: true })
	})

	it("turns each switch off from its Settings row", async () => {
		await loadOfficeViewSettings()
		setOfficeViewSettings({ autoQuotes: true, autoLists: true })
		render(createElement(OfficeWordRows))

		const quotes = screen.getByRole("switch", { name: EN_SETTINGS.settingsOfficeAutoQuotes })
		const lists = screen.getByRole("switch", { name: EN_SETTINGS.settingsOfficeAutoLists })

		expect(quotes.getAttribute("aria-checked")).toBe("true")
		fireEvent.click(quotes)
		expect(docxAutoFormat()).toMatchObject({ quotes: false, lists: true })

		fireEvent.click(lists)
		expect(docxAutoFormat()).toMatchObject({ quotes: false, lists: false })
		expect(screen.getByRole("switch", { name: EN_SETTINGS.settingsOfficeAutoLists }).getAttribute("aria-checked")).toBe("false")
	})

	it("turns each AutoCorrect switch off from its Settings row", async () => {
		await loadOfficeViewSettings()
		setOfficeViewSettings({ autoReplace: true, autoCapitalize: true })
		const { unmount } = render(createElement(OfficeWordRows))

		const replace = screen.getByRole("switch", { name: EN_SETTINGS.settingsOfficeAutoReplace })
		const capitalize = screen.getByRole("switch", { name: EN_SETTINGS.settingsOfficeAutoCapitalize })

		expect(replace.getAttribute("aria-checked")).toBe("true")
		fireEvent.click(replace)
		expect(docxAutoFormat()).toMatchObject({ replace: false, capitalize: true })

		fireEvent.click(capitalize)
		expect(docxAutoFormat()).toMatchObject({ replace: false, capitalize: false })
		expect(screen.getByRole("switch", { name: EN_SETTINGS.settingsOfficeAutoCapitalize }).getAttribute("aria-checked")).toBe("false")
		unmount()
		setOfficeViewSettings({ autoReplace: true, autoCapitalize: true })
	})
})
