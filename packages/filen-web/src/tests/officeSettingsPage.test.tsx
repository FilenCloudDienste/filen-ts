// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { AUTHOR_INITIALS_NONE } from "@filen/shared"
import { officeSettingsView } from "@/tests/support/officeSettingsView"
import type { OfficeSettingsView } from "@/features/office/lib/officeSettings"

// Settings → Office: each synced row writes its setting, tells a failed upload with the shared toast, and is
// disabled offline or before the file was read; the device rows write to this device only.
// A declaration, so vi.hoisted (moved above everything) can call it.
function noSettings(): Partial<OfficeSettingsView> {
	return {}
}

const hooks = vi.hoisted(() => ({
	online: true,
	settings: noSettings(),
	save: vi.fn<(key: string, value: unknown) => Promise<void>>(),
	view: vi.fn<(change: Record<string, unknown>) => void>(),
	toastError: vi.fn(),
	desktop: false
}))

vi.mock("@/lib/desktop", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/desktop")>()),
	isDesktopApp: () => hooks.desktop
}))

vi.mock("@/features/office/lib/officeSettings", () => ({
	useOfficeSettings: () => officeSettingsView(hooks.settings),
	saveOfficeSetting: hooks.save,
	saveAuthorName: () => Promise.resolve()
}))
vi.mock("@/features/office/lib/officeViewSettings", () => ({
	useOfficeViewSettings: () => ({ markup: "simple", docxView: "auto", slideRail: true, notesPane: true }),
	setOfficeViewSettings: hooks.view
}))
vi.mock("@/features/office/lib/regionalFormat", () => ({ useRegionalLanguage: () => "en-US" }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => hooks.online }))
vi.mock("sonner", () => ({ toast: { error: hooks.toastError } }))

import "@/lib/i18n"
import { settings as EN_SETTINGS } from "@/locales/en/settings"
import { OfficeGeneralRows } from "@/features/settings/components/office/generalRows"
import { OfficeProofingRows } from "@/features/settings/components/office/proofingRows"
import { OfficeRegionalRows } from "@/features/settings/components/office/regionalRows"
import { OfficeLayoutRows } from "@/features/settings/components/office/deviceRows"

beforeEach(() => {
	hooks.online = true
	hooks.desktop = false
	hooks.settings = {}
	hooks.save.mockResolvedValue(undefined)
})

function choose(option: HTMLElement): void {
	fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 })
	fireEvent.mouseDown(option, { button: 0 })
	fireEvent.pointerUp(option, { pointerType: "mouse", button: 0 })
	fireEvent.mouseUp(option, { button: 0 })
	fireEvent.click(option)
}

async function settle(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

describe("the Office settings", () => {
	it("writes a synced setting, and says so when it could not be saved", async () => {
		hooks.save.mockRejectedValue(new Error("upload"))
		render(createElement(OfficeProofingRows))

		fireEvent.click(screen.getByRole("switch", { name: EN_SETTINGS.settingsOfficeSpellCheck }))
		await settle()

		expect(hooks.save).toHaveBeenCalledExactlyOnceWith("spellCheck", false)
		expect(hooks.toastError).toHaveBeenCalledExactlyOnceWith(EN_SETTINGS.settingsDocumentsSaveFailed)
	})

	it("disables the synced rows offline and before the file was read", () => {
		hooks.online = false

		const { unmount } = render(createElement(OfficeGeneralRows))

		expect(screen.getByRole("switch", { name: EN_SETTINGS.settingsDocumentsAutosave }).hasAttribute("data-disabled")).toBe(true)
		expect(screen.getByRole("combobox", { name: EN_SETTINGS.settingsOfficeAuthorInitials }).hasAttribute("disabled")).toBe(true)
		unmount()

		hooks.online = true
		hooks.settings = { loaded: false }
		render(createElement(OfficeGeneralRows))

		expect(screen.getByRole("switch", { name: EN_SETTINGS.settingsDocumentsAutosave }).hasAttribute("data-disabled")).toBe(true)
	})

	it("offers initials from the name, custom ones or none, none stored as AUTHOR_INITIALS_NONE", async () => {
		hooks.settings = { authorInitials: "JD" }

		const { unmount } = render(createElement(OfficeGeneralRows))
		const mode = (): HTMLElement => screen.getByRole("combobox", { name: EN_SETTINGS.settingsOfficeAuthorInitials })

		expect(mode().textContent).toContain(EN_SETTINGS.settingsOfficeAuthorInitialsCustom)
		expect(screen.getByText("JD")).toBeTruthy()
		fireEvent.click(mode())
		choose(await screen.findByRole("option", { name: EN_SETTINGS.settingsOfficeAuthorInitialsNone }))
		await settle()
		expect(hooks.save).toHaveBeenLastCalledWith("authorInitials", AUTHOR_INITIALS_NONE)

		fireEvent.click(mode())
		choose(await screen.findByRole("option", { name: EN_SETTINGS.settingsOfficeAuthorInitialsFromName }))
		await settle()
		expect(hooks.save).toHaveBeenLastCalledWith("authorInitials", null)
		unmount()

		// None: no initials shown; Custom asks for them before anything is written.
		hooks.save.mockClear()
		hooks.settings = { authorInitials: AUTHOR_INITIALS_NONE }
		render(createElement(OfficeGeneralRows))
		expect(mode().textContent).toContain(EN_SETTINGS.settingsOfficeAuthorInitialsNone)
		fireEvent.click(mode())
		choose(await screen.findByRole("option", { name: EN_SETTINGS.settingsOfficeAuthorInitialsCustom }))
		expect(await screen.findByRole("dialog")).toBeTruthy()
		expect(hooks.save).not.toHaveBeenCalled()
	})

	it("keeps the proofing options off while spelling is off", () => {
		hooks.settings = { spellCheck: false }
		render(createElement(OfficeProofingRows))

		expect(screen.getByRole("switch", { name: EN_SETTINGS.settingsOfficeFlagRepeated }).hasAttribute("data-disabled")).toBe(true)
		// The dictionary stays reachable: its words are the user's, whatever spelling does now.
		expect(screen.getByRole("button", { name: EN_SETTINGS.settingsOfficeDictionary }).hasAttribute("disabled")).toBe(false)
	})

	it("truncates a long author name, with all of it in the title", () => {
		const authorName = "Dr. Maximilian Mustermann, Kanzlei Mueller & Partner"

		hooks.settings = { authorName }
		render(createElement(OfficeGeneralRows))

		const value = screen.getByText(authorName)

		// The row's control side never shrinks beside the label, so the value needs a width of its own to truncate at.
		expect(["truncate", "sm:max-w-40", "lg:max-w-64"].every(name => value.classList.contains(name))).toBe(true)
		expect(value.title).toBe(authorName)
	})

	it("names the language that is followed after the browser on the web, after the system in the desktop app", () => {
		// Each trigger's text, less its arrow.
		const choices = (): string[] =>
			[EN_SETTINGS.settingsOfficeProofingLanguage, EN_SETTINGS.settingsOfficeRegionalFormat].map(name =>
				screen.getByRole("combobox", { name }).textContent.replace(/[^A-Za-z ]/g, "")
			)
		const rows = () => createElement("div", null, createElement(OfficeProofingRows), createElement(OfficeRegionalRows))
		const { unmount } = render(rows())

		expect(choices()).toEqual(["Browser language", "Browser language"])
		unmount()

		hooks.desktop = true
		render(rows())

		expect(choices()).toEqual(["System language", "System language"])
	})

	it("writes the layout to this device, also offline", () => {
		hooks.online = false
		render(createElement(OfficeLayoutRows))

		fireEvent.click(screen.getByRole("switch", { name: EN_SETTINGS.settingsOfficeNotesPane }))

		expect(hooks.view).toHaveBeenCalledExactlyOnceWith({ notesPane: false })
		expect(hooks.save).not.toHaveBeenCalled()
	})
})
