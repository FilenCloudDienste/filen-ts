// @vitest-environment happy-dom
import "@/tests/support/officeKeys"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react"
import { NO_VALUES } from "@filen/office/core/docx/edit"
import { renderRibbon, ribbonSnapshot } from "@/tests/docxRibbonHarness"

// Word's Font and Font Size boxes are editable: a size or font name typed applies on Enter or on leaving the box, a
// size Word refuses (no number, outside 1 to 1638 pt) leaves the formatting alone and the box showing the size in
// effect, and Escape drops what was typed. A press outside the open list, or on its chevron, applies it too: a ribbon
// button keeps the focus in the box, which is then never left.

vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: 2000, height: 40 }) }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

afterEach(() => {
	cleanup()
})

function box(name: string): HTMLInputElement {
	const element = screen.getByRole("combobox", { name })

	if (!(element instanceof HTMLInputElement)) {
		throw new Error(`${name} is no input`)
	}

	return element
}

function type(element: HTMLInputElement, text: string): void {
	element.focus()
	fireEvent.change(element, { target: { value: text } })
}

// Typed (an input type), which opens the list as autofill does not.
async function typeInList(element: HTMLInputElement, text: string): Promise<void> {
	element.focus()
	fireEvent.input(element, { target: { value: text }, inputType: "insertText" })
	await waitFor(() => {
		expect(element.getAttribute("aria-expanded")).toBe("true")
	})
}

function press(element: Element): void {
	fireEvent.pointerDown(element, { pointerType: "mouse", button: 0 })
	fireEvent.mouseDown(element, { button: 0 })
}

function release(element: Element): void {
	fireEvent.pointerUp(element, { pointerType: "mouse", button: 0 })
	fireEvent.mouseUp(element, { button: 0 })
	fireEvent.click(element)
}

async function closed(element: HTMLInputElement): Promise<void> {
	await waitFor(() => {
		expect(element.getAttribute("aria-expanded")).toBe("false")
		expect(screen.queryAllByRole("listbox", { hidden: true })).toEqual([])
	})
}

describe("The Font and Font Size boxes", () => {
	it("apply a size typed outside the list on Enter, in half-points", () => {
		const { execute } = renderRibbon()
		const size = box("Font size")

		type(size, "13")
		expect(size.value).toBe("13")
		fireEvent.keyDown(size, { key: "Enter" })
		expect(execute).toHaveBeenCalledWith({ type: "font.size", halfPoints: 26 })
		execute.mockClear()
		type(size, "10,5")
		fireEvent.keyDown(size, { key: "Enter" })
		expect(execute).toHaveBeenCalledWith({ type: "font.size", halfPoints: 21 })
	})

	it("apply a size above the list's 72 pt when the box is left", () => {
		const { execute } = renderRibbon()
		const size = box("Font size")

		type(size, "200")
		fireEvent.blur(size)
		expect(execute).toHaveBeenCalledWith({ type: "font.size", halfPoints: 400 })
	})

	it("refuse a size outside 1 to 1638 pt or no number, showing the size in effect again", () => {
		const { execute } = renderRibbon()
		const size = box("Font size")

		for (const text of ["2000", "0", "abc"]) {
			type(size, text)
			fireEvent.keyDown(size, { key: "Enter" })
			expect(size.value).toBe("11")
		}

		expect(execute).not.toHaveBeenCalled()
	})

	it("drop what was typed on Escape", () => {
		const { execute } = renderRibbon()
		const size = box("Font size")

		type(size, "13")
		fireEvent.keyDown(size, { key: "Escape" })
		expect(size.value).toBe("11")
		fireEvent.blur(size)
		expect(execute).not.toHaveBeenCalled()
	})

	it("show a size outside the list, and nothing for several", () => {
		renderRibbon({ snapshot: ribbonSnapshot({ values: { ...NO_VALUES, size: 26 } }) })
		expect(box("Font size").value).toBe("13")
		cleanup()
		renderRibbon({ snapshot: ribbonSnapshot({ values: { ...NO_VALUES, size: "mixed" } }) })
		expect(box("Font size").value).toBe("")
	})

	it("apply a font name typed: a listed one by its label, any other as itself", () => {
		const { execute } = renderRibbon()
		const font = box("Font")

		type(font, "Comic Sans MS")
		fireEvent.keyDown(font, { key: "Enter" })
		expect(execute).toHaveBeenCalledWith({ type: "font.family", family: "Comic Sans MS" })
		execute.mockClear()
		type(font, "calibri (body)")
		fireEvent.keyDown(font, { key: "Enter" })
		expect(execute).toHaveBeenCalledWith({ type: "font.family", family: "+body" })
	})

	it("narrow the font list to what is typed, Enter completing it to the first match", async () => {
		const { execute } = renderRibbon()

		const font = box("Font")

		font.focus()
		// Typed (an input type), which opens the list as autofill does not.
		fireEvent.input(font, { target: { value: "ar" }, inputType: "insertText" })

		const options = (await screen.findAllByRole("option")).map(option => option.textContent)

		expect(options).toEqual(["Arial"])
		await waitFor(() => {
			expect(screen.getByRole("option", { name: "Arial" }).hasAttribute("data-highlighted")).toBe(true)
		})
		fireEvent.keyDown(font, { key: "Enter" })
		expect(execute).toHaveBeenCalledTimes(1)
		expect(execute).toHaveBeenCalledWith({ type: "font.family", family: "Arial" })
	})

	it("apply what is typed when a ribbon button is pressed, once and before the button's command", async () => {
		for (const [name, text, command] of [
			["Font size", "13", { type: "font.size", halfPoints: 26 }],
			["Font", "Comic Sans MS", { type: "font.family", family: "Comic Sans MS" }]
		] as const) {
			const { execute } = renderRibbon()
			const field = box(name)
			const button = screen.getByRole("button", { name: /^Subscript/ })

			await typeInList(field, text)
			press(button)
			await closed(field)
			release(button)
			fireEvent.blur(field)
			expect(execute.mock.calls).toEqual([[command], [{ type: "format.subscript" }]])
			cleanup()
		}
	})

	it("apply what is typed when the chevron closes the list", async () => {
		const { execute } = renderRibbon()
		const size = box("Font size")
		const chevron = size.parentElement?.querySelector("button")

		if (chevron === null || chevron === undefined) {
			throw new Error("no chevron")
		}

		await typeInList(size, "13")
		press(chevron)
		await closed(size)
		release(chevron)
		expect(size.getAttribute("aria-expanded")).toBe("false")
		expect(execute.mock.calls).toEqual([[{ type: "font.size", halfPoints: 26 }]])
	})

	it("drop what was typed on Escape with the list open", async () => {
		const { execute } = renderRibbon()
		const size = box("Font size")

		await typeInList(size, "13")
		fireEvent.keyDown(size, { key: "Escape" })
		await closed(size)
		expect(size.value).toBe("11")
		fireEvent.blur(size)
		expect(execute).not.toHaveBeenCalled()
	})

	it("leave the focus in a menu whose trigger the press outside opens", async () => {
		const editor = document.createElement("div")

		editor.tabIndex = -1
		document.body.append(editor)

		const execute = vi.fn(() => {
			// The host gives the document the focus after every command.
			editor.focus()
		})

		renderRibbon({ execute })

		const size = box("Font size")
		const trigger = screen.getByRole("button", { name: "Line spacing" })

		await typeInList(size, "13")
		press(trigger)
		await closed(size)
		release(trigger)
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 100))
		})
		expect(execute.mock.calls).toEqual([[{ type: "font.size", halfPoints: 26 }]])

		const menu = screen.getByRole("menu")

		expect(menu.contains(document.activeElement)).toBe(true)
		editor.remove()
	})

	it("leave the focus in a field outside the ribbon that the press outside went to, and give it to the document else", async () => {
		const editor = document.createElement("div")
		const field = document.createElement("input")

		editor.tabIndex = -1
		document.body.append(editor, field)

		const execute = vi.fn(() => {
			editor.focus()
		})

		// As the preview's dialog does, what is around the ribbon takes the focus for a press on nothing in it.
		const { container } = renderRibbon({ execute })

		container.tabIndex = -1

		const size = box("Font size")
		const settle = async (): Promise<void> => {
			await closed(size)
			await act(async () => {
				await new Promise(resolve => setTimeout(resolve, 100))
			})
		}

		await typeInList(size, "13")
		press(field)
		field.focus()
		release(field)
		await settle()
		expect(execute.mock.calls).toEqual([[{ type: "font.size", halfPoints: 26 }]])
		expect(document.activeElement).toBe(field)

		// A press on nothing that takes the focus leaves it on the page, or on what is around the ribbon.
		for (const [text, surrounding] of [
			["14", document.body],
			["15", container]
		] as const) {
			await typeInList(size, text)
			press(surrounding)

			if (surrounding === container) {
				container.focus()
			} else {
				editor.blur()
			}

			release(surrounding)
			await settle()
			expect(document.activeElement).toBe(editor)
		}

		editor.remove()
		field.remove()
	})
})
