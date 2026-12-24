// @vitest-environment jsdom

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@testing-library/react"
import "@/lib/i18n"
import { ThemeRow } from "@/features/settings/components/appearance/themeRow"
import { registerAllActions } from "@/lib/keymap/actions"
import { ThemeProvider } from "@/providers/themeProvider"

// A letter typed on a focused, closed select picks an option, as in a native one, and nothing else: "d" is also the
// theme toggle.

beforeAll(() => {
	registerAllActions()
})

beforeEach(() => {
	vi.stubGlobal("matchMedia", (media: string) => ({
		matches: true,
		media,
		addEventListener: () => undefined,
		removeEventListener: () => undefined
	}))
	localStorage.clear()
})

async function settle(): Promise<void> {
	await act(() => new Promise(resolve => setTimeout(resolve, 60)))
}

describe("D on the Theme select, under a dark system theme", () => {
	it("picks Dark and does not toggle it away", async () => {
		localStorage.setItem("theme", "light")
		render(
			<ThemeProvider>
				<ThemeRow />
			</ThemeProvider>
		)

		const trigger = screen.getByRole("combobox")

		act(() => {
			trigger.focus()
		})
		await settle()

		const setItem = vi.spyOn(Storage.prototype, "setItem")

		fireEvent.keyDown(trigger, { key: "d", code: "KeyD" })
		await settle()

		expect(setItem.mock.calls.filter(([key]) => key === "theme").map(([, value]) => value)).toEqual(["dark"])
		expect(localStorage.getItem("theme")).toBe("dark")
	})
})
