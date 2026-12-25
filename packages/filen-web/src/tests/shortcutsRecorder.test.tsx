// @vitest-environment jsdom

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import { clearRecording, comboFor, isRecordingCombo, keymapOverridesLoaded, resetOverrides, updateOverrides } from "@/lib/keymap/registry"
import { KeyboardActions } from "@/features/settings/components/keyboard/keyboardActions"
import { ShortcutsList } from "@/lib/keymap/shortcutsList"
import { ShortcutsHost } from "@/lib/keymap/shortcutsHost"
import { setShortcutsDialogOpen, useShortcutsDialogStore } from "@/lib/keymap/shortcutsDialogStore"
import { useAction } from "@/lib/keymap/useAction"

// The recorder in the real `?` dialog: what a key press stores, what Escape ends, and where the focus stays.

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const PROMPT = "Press the keys you want to use"

beforeAll(() => {
	registerAllActions()

	// jsdom lays nothing out: sizes that put the searched rows inside the virtualized window.
	for (const size of ["offsetHeight", "offsetWidth", "clientHeight", "clientWidth"]) {
		Object.defineProperty(HTMLElement.prototype, size, {
			configurable: true,
			get(this: HTMLElement) {
				return this.tagName === "LI" ? 52 : 3000
			}
		})
	}
})

beforeEach(async () => {
	clearRecording()
	setShortcutsDialogOpen(false)
	await keymapOverridesLoaded()
	await resetOverrides()
})

async function settle(): Promise<void> {
	await act(() => new Promise(resolve => setTimeout(resolve, 60)))
}

async function openList(search: string): Promise<void> {
	render(<ShortcutsHost />)
	act(() => {
		setShortcutsDialogOpen(true)
	})
	await settle()
	fireEvent.change(searchBox(), { target: { value: search } })
	await settle()
}

function searchBox(): HTMLElement {
	return screen.getByRole("searchbox")
}

function row(id: string): HTMLElement {
	const element = document.querySelector<HTMLElement>(`[data-action-id="${id}"]`)

	if (element === null) {
		throw new Error(`no row for ${id}`)
	}

	return element
}

// A click as a keyboard makes it: on the focused button.
async function activate(id: string, name: RegExp): Promise<void> {
	const button = within(row(id)).getByRole("button", { name })

	act(() => {
		button.focus()
	})
	fireEvent.click(button)
	await settle()
}

function focused(): Element {
	return document.activeElement ?? document.body
}

const MODIFIERS = {
	Shift: { key: "Shift", code: "ShiftLeft" },
	Control: { key: "Control", code: "ControlLeft" },
	Alt: { key: "Alt", code: "AltLeft" },
	Meta: { key: "Meta", code: "MetaLeft" }
}
const F8 = { key: "F8", code: "F8" }

// Whether the key kept its default.
function down(init: KeyboardEventInit, target: Element = focused()): boolean {
	return fireEvent.keyDown(target, init)
}

function up(init: KeyboardEventInit, target: Element = focused()): boolean {
	return fireEvent.keyUp(target, init)
}

describe("the recorded chord", () => {
	it("leaves out a modifier released before the key", async () => {
		await openList("transfers")
		await activate("app.openTransfers", /^Add shortcut/)

		down({ ...MODIFIERS.Shift, shiftKey: true })
		up(MODIFIERS.Shift)
		down(F8)
		await settle()

		expect(comboFor("app.openTransfers")).toBe("f8")
	})

	it("names a numpad key by what it does while Num Lock is off, and fires on that key again", async () => {
		const handler = vi.fn()
		const numpad = { key: "PageDown", code: "Numpad3", ctrlKey: true, shiftKey: true }

		function PageAction() {
			useAction("app.openTransfers", handler)

			return null
		}

		render(<PageAction />)
		await openList("transfers")
		await activate("app.openTransfers", /^Add shortcut/)

		down(numpad)
		await settle()

		expect(comboFor("app.openTransfers")).toBe("mod+shift+pagedown")
		expect(handler).not.toHaveBeenCalled()

		up(numpad)
		down(numpad, document.body)
		expect(handler).toHaveBeenCalledOnce()

		down({ ...numpad, code: "PageDown" }, document.body)
		expect(handler).toHaveBeenCalledTimes(2)

		// The digit on the same key, which the library cannot tell apart.
		down({ ...numpad, key: "3" }, document.body)
		down({ ...numpad, key: "#", code: "Digit3" }, document.body)
		expect(handler).toHaveBeenCalledTimes(2)
	})

	it("leaves out a modifier whose release never reached the page", async () => {
		await openList("transfers")
		await activate("app.openTransfers", /^Add shortcut/)

		down({ ...MODIFIERS.Alt, altKey: true })
		fireEvent.blur(window)
		fireEvent.focus(window)
		down(F8)
		await settle()

		expect(comboFor("app.openTransfers")).toBe("f8")
	})

	it("keeps the modifier still held when another one is released", async () => {
		await openList("transfers")
		await activate("app.openTransfers", /^Add shortcut/)

		down({ ...MODIFIERS.Control, ctrlKey: true })
		down({ ...MODIFIERS.Shift, ctrlKey: true, shiftKey: true })
		up({ ...MODIFIERS.Shift, ctrlKey: true })
		down({ ...F8, ctrlKey: true })
		await settle()

		expect(comboFor("app.openTransfers")).toBe("mod+f8")
	})

	// The dialog keeps these keys from the listeners outside it.
	it.each([
		["ArrowUp", "mod+alt+arrowup"],
		["Home", "mod+alt+home"],
		["End", "mod+alt+end"]
	])("takes %s, which the dialog stops", async (key, combo) => {
		await openList("transfers")
		await activate("app.openTransfers", /^Add shortcut/)

		expect(down({ key, code: key, ctrlKey: true, altKey: true })).toBe(false)
		await settle()

		expect(isRecordingCombo()).toBe(false)
		expect(comboFor("app.openTransfers")).toBe(combo)
	})

	it("takes lone modifiers and repeats without storing them, and leaves Tab and an input method their keys", async () => {
		await openList("transfers")
		await activate("app.openTransfers", /^Add shortcut/)

		expect(down({ ...MODIFIERS.Alt, altKey: true })).toBe(false)
		expect(down({ key: "Enter", code: "Enter", repeat: true })).toBe(false)
		expect(down({ key: "Tab", code: "Tab" })).toBe(true)
		expect(down({ key: "Process", code: "KeyA" })).toBe(true)
		expect(down({ key: "a", code: "" })).toBe(true)
		await settle()

		expect(isRecordingCombo()).toBe(true)
		expect(row("app.openTransfers").textContent).toContain(PROMPT)
		expect(comboFor("app.openTransfers")).toBe("")
	})

	it("takes a character typed with AltGr without storing it, as no shortcut fires on one", async () => {
		await openList("transfers")
		await activate("app.openTransfers", /^Add shortcut/)

		expect(down({ key: "@", code: "KeyQ", modifierAltGraph: true })).toBe(false)
		await settle()

		expect(isRecordingCombo()).toBe(true)
		expect(comboFor("app.openTransfers")).toBe("")
	})

	it("keeps the recorded Space from pressing the focused button when it is released", async () => {
		await openList("transfers")
		await activate("app.openTransfers", /^Add shortcut/)

		const space = { key: " ", code: "Space", ctrlKey: true, altKey: true }

		expect(down(space)).toBe(false)
		await settle()
		expect(down({ ...space, repeat: true })).toBe(false)
		expect(up(space)).toBe(false)
		expect(comboFor("app.openTransfers")).toBe("mod+alt+space")

		// Only that press: the next one is the button's again.
		expect(down({ key: " ", code: "Space" })).toBe(true)
		expect(up({ key: " ", code: "Space" })).toBe(true)
	})
})

describe("Escape while recording", () => {
	it.each([
		["a new combination", /^Add shortcut/],
		["a replacement", /^Change/]
	])("ends %s and leaves the dialog open", async (_, name) => {
		await openList("rename")
		await activate("drive.rename", name)
		expect(isRecordingCombo()).toBe(true)

		down({ key: "Escape", code: "Escape" })
		// Held down: its repeats must not close the dialog either.
		down({ key: "Escape", code: "Escape", repeat: true })
		await settle()

		expect(isRecordingCombo()).toBe(false)
		expect(useShortcutsDialogStore.getState().open).toBe(true)
		expect(comboFor("drive.rename")).toBe("f2")

		up({ key: "Escape", code: "Escape" })
		down({ key: "Escape", code: "Escape" })
		await settle()

		expect(useShortcutsDialogStore.getState().open).toBe(false)
	})

	// Safari focuses no button on a click: the key lands on the dialog itself.
	it.each([
		["the dialog", () => screen.getByRole("dialog")],
		["the page", () => document.body]
	])("ends the recording with focus on %s, with a modifier held too", async (_, target) => {
		await openList("rename")

		for (const init of [{}, { shiftKey: true }]) {
			fireEvent.click(within(row("drive.rename")).getByRole("button", { name: /^Add shortcut/ }))
			await settle()
			expect(isRecordingCombo()).toBe(true)

			down({ key: "Escape", code: "Escape", ...init }, target())
			up({ key: "Escape", code: "Escape", ...init }, target())
			await settle()

			expect(isRecordingCombo()).toBe(false)
			expect(useShortcutsDialogStore.getState().open).toBe(true)
		}

		expect(comboFor("drive.rename")).toBe("f2")
	})

	it("is not needed before a row's menu, which has its own keys", async () => {
		await openList("rename")
		await activate("drive.rename", /^Change/)

		fireEvent.click(within(row("drive.rename")).getByRole("button", { name: "More" }))
		await settle()
		expect(isRecordingCombo()).toBe(false)

		down({ key: "ArrowDown", code: "ArrowDown" }, screen.getByRole("menu"))
		await settle()

		expect(comboFor("drive.rename")).toBe("f2")
		expect(row("drive.rename").textContent).not.toContain(PROMPT)
	})

	it("is not needed before the special keys picker, which has its own keys", async () => {
		await openList("transfers")
		await activate("app.openTransfers", /^Add shortcut/)

		fireEvent.click(within(row("app.openTransfers")).getByRole("button", { name: "More" }))
		await settle()
		fireEvent.click(screen.getByRole("menuitem", { name: /special key/i }))
		await settle()

		expect(isRecordingCombo()).toBe(false)
		down({ key: "ArrowDown", code: "ArrowDown" }, screen.getByRole("combobox"))
		await settle()
		expect(comboFor("app.openTransfers")).toBe("")
	})

	it("is not needed before the settings page's reset dialog, which has its own keys", async () => {
		await updateOverrides({ "drive.rename": "f8" })
		render(
			<>
				<KeyboardActions />
				<ShortcutsList variant="page" />
			</>
		)
		fireEvent.change(searchBox(), { target: { value: "rename" } })
		await settle()
		await activate("drive.rename", /^Add shortcut/)
		expect(isRecordingCombo()).toBe(true)

		// As in Safari: the click focuses no button, only the dialog takes the focus.
		fireEvent.click(screen.getByRole("button", { name: "Reset all" }))
		await settle()
		expect(isRecordingCombo()).toBe(false)
		expect(screen.getByRole("alertdialog").contains(focused())).toBe(true)

		expect(down({ key: "Enter", code: "Enter" })).toBe(true)
		await settle()
		expect(comboFor("drive.rename")).toBe("f8")
	})

	it("ends the key search", async () => {
		await openList("rename")
		fireEvent.click(screen.getByRole("button", { name: "Search by keys" }))
		await settle()
		expect(isRecordingCombo()).toBe(true)

		down({ key: "Escape", code: "Escape" }, screen.getByRole("dialog"))
		await settle()

		expect(isRecordingCombo()).toBe(false)
		expect(useShortcutsDialogStore.getState().open).toBe(true)
	})
})

describe("the focus", () => {
	it("moves from a replaced combination to the row's Cancel button, and stays once the key is stored", async () => {
		await openList("rename")
		await activate("drive.rename", /^Change/)

		const cancel = within(row("drive.rename")).getByRole("button", { name: "Cancel" })

		expect(document.activeElement).toBe(cancel)

		down(F8)
		await settle()

		expect(comboFor("drive.rename")).toBe("f8")
		expect(document.activeElement).toBe(within(row("drive.rename")).getByRole("button", { name: "Add shortcut" }))
	})

	// A screen reader, or a tap on an iPad, activates the button with the focus still in the search field.
	it("leaves the key search for the replacement without ending it", async () => {
		await openList("rename")
		fireEvent.click(screen.getByRole("button", { name: "Search by keys" }))
		await settle()
		expect(document.activeElement).toBe(searchBox())

		fireEvent.click(within(row("drive.rename")).getByRole("button", { name: /^Change/ }))
		await settle()
		expect(row("drive.rename").textContent).toContain(PROMPT)

		down(F8)
		await settle()

		expect(comboFor("drive.rename")).toBe("f8")
	})
})

describe("the key search", () => {
	it("finds the keys pressed without running the action that has them", async () => {
		const handler = vi.fn()

		function PageAction() {
			useAction("drive.selectAll", handler, { enableOnFormTags: ["input"] })

			return null
		}

		render(<PageAction />)
		await openList("")
		fireEvent.click(screen.getByRole("button", { name: "Search by keys" }))
		await settle()
		down({ key: "a", code: "KeyA", ctrlKey: true }, searchBox())
		await settle()

		expect(isRecordingCombo()).toBe(false)
		expect(row("drive.selectAll")).toBeTruthy()
		expect(document.querySelector('[data-action-id="drive.rename"]')).toBeNull()
		expect(handler).not.toHaveBeenCalled()
	})

	it("ends when the focus leaves its field", async () => {
		await openList("rename")
		fireEvent.click(screen.getByRole("button", { name: "Search by keys" }))
		await settle()
		expect(isRecordingCombo()).toBe(true)

		act(() => {
			within(row("drive.rename"))
				.getByRole("button", { name: /^Change/ })
				.focus()
		})
		await settle()

		expect(isRecordingCombo()).toBe(false)
	})
})

describe("names for a screen reader", () => {
	it("say the keys in words, and a conflict once", async () => {
		await updateOverrides({ "app.openTransfers": "mod+shift+backspace" })
		await openList("transfers")

		const transfers = within(row("app.openTransfers"))

		expect(transfers.getByRole("button", { name: "Change Control Shift Backspace" })).toBeTruthy()
		expect(transfers.getByRole("button", { name: "Remove Control Shift Backspace" })).toBeTruthy()

		await activate("app.openTransfers", /^Add shortcut/)
		down({ key: "d", code: "KeyD" })
		await settle()

		expect(row("app.openTransfers").textContent).toContain("is already used by")
		expect(screen.queryByRole("alert")).toBeNull()
		expect(document.querySelector('[aria-live="polite"]')?.textContent).toContain("is already used by")
	})
})
