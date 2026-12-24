// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import type { PdfTool, PdfToolContext, PdfToolKeyEvent } from "@/features/pdf/tools/registry"
import { fakeToolContext } from "@/tests/support/pdfToolContext"

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const { pdfToolSurfaceKey } = await import("@/features/pdf/session/toolSession")
const { PDF_TOOLS } = await import("@/features/pdf/tools")
const { prepareFormStore } = await import("@/features/pdf/forms/prepareForm.logic")

// A tool letter on the page surface in the preview overlay: the overlay is an open dialog itself, which never keeps the
// letter from the tools; a dialog or menu opened over it does.

afterEach(() => {
	document.body.replaceChildren()
})

// The preview overlay (an open dialog) holding the page surface with a focusable page column.
function overlaySurface(): { surface: HTMLElement; scroller: HTMLElement } {
	const overlay = document.createElement("div")
	const surface = document.createElement("div")
	const scroller = document.createElement("div")

	overlay.setAttribute("role", "dialog")
	overlay.setAttribute("data-open", "")
	scroller.tabIndex = -1
	scroller.className = "fo-pdf-scroller"
	surface.append(scroller)
	overlay.append(surface)
	document.body.append(overlay)

	return { surface, scroller }
}

interface PressOptions {
	readonly activeTool?: string | null
	readonly tools?: readonly PdfTool[]
	readonly context?: PdfToolContext
	readonly type?: "keydown" | "keyup"
	readonly repeat?: boolean
}

// Presses `key` on `target` and returns what the surface's key handling made of it, and the tool it chose.
function press(
	target: HTMLElement,
	surface: HTMLElement,
	key: string,
	{ activeTool = null, tools = PDF_TOOLS, context = fakeToolContext(), type = "keydown", repeat = false }: PressOptions = {}
): { took: boolean; activated: (string | null)[] } {
	const activated: (string | null)[] = []
	let took = false

	target.addEventListener(
		type,
		event => {
			took = pdfToolSurfaceKey(event, surface, 0, {
				tools,
				combos: {},
				activeTool,
				policy: { editable: true, online: true, tools: null },
				context,
				activate: tool => {
					activated.push(tool)
				}
			})
		},
		{ once: true }
	)
	target.dispatchEvent(
		new KeyboardEvent(type, { key, code: key === " " ? "Space" : `Key${key.toUpperCase()}`, repeat, bubbles: true, cancelable: true })
	)

	return { took, activated }
}

describe("tool letters on the page surface", () => {
	it("pick their tool inside the preview overlay", () => {
		const { surface, scroller } = overlaySurface()

		expect(press(scroller, surface, "t")).toEqual({ took: true, activated: ["annotations.textBox"] })
	})

	it("stand down while a dialog or menu is open over the overlay", () => {
		const { surface, scroller } = overlaySurface()
		const menu = document.createElement("div")

		menu.setAttribute("role", "menu")
		menu.setAttribute("data-open", "")
		document.body.append(menu)

		expect(press(scroller, surface, "t")).toEqual({ took: false, activated: [] })
	})
})

describe("the other keys on controls beside the pages", () => {
	const TOOL_ID = "test.takesAll"

	// A mode tool taking every key it is offered.
	function takingTool(): { options: PressOptions; keys: string[] } {
		const keys: string[] = []
		const base = PDF_TOOLS.find(tool => tool.id === "links.edit")

		if (base === undefined) throw new Error("no tool to build on")

		const onKey = (event: PdfToolKeyEvent): boolean => {
			keys.push(`${event.kind} ${event.key} ${String(event.page)}`)

			return true
		}

		return { options: { activeTool: TOOL_ID, tools: [{ ...base, id: TOOL_ID, onKey }] }, keys }
	}

	function control(parent: HTMLElement, tag: string, role?: string): HTMLElement {
		const element = document.createElement(tag)

		element.tabIndex = 0

		if (role !== undefined) element.setAttribute("role", role)
		if (tag === "a") element.setAttribute("href", "#")

		parent.append(element)

		return element
	}

	it.each([
		["button", undefined],
		["a", undefined],
		["span", "switch"],
		["div", "tab"],
		["div", "option"],
		["div", "treeitem"]
	])("stay the control's (%s, role %s)", (tag, role) => {
		const { surface } = overlaySurface()
		const target = control(surface, tag, role)
		const { options, keys } = takingTool()

		for (const key of ["Enter", " ", "Delete", "Backspace", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"])
			expect([key, press(target, surface, key, options).took]).toEqual([key, false])

		expect(press(target, surface, " ", { ...options, repeat: true }).took).toBe(false)
		expect(keys).toEqual([])
	})

	it("a Space let go on a control reaches the tool, whose hand it ends, and still presses the control", () => {
		const { surface } = overlaySurface()
		const target = control(surface, "button")
		const { options, keys } = takingTool()

		expect(press(target, surface, " ", { ...options, type: "keyup" }).took).toBe(false)
		expect(keys).toEqual(["up Space 0"])
	})

	it("Escape and the tool letters stay the tools'", () => {
		const { surface } = overlaySurface()
		const target = control(surface, "button")
		const { options, keys } = takingTool()

		expect(press(target, surface, "Escape", options).took).toBe(true)
		expect(keys).toEqual(["down Escape 0"])
		expect(press(target, surface, "t")).toEqual({ took: true, activated: ["annotations.textBox"] })
	})

	it("go to the tool from the pages and from a control on a page", () => {
		const { surface, scroller } = overlaySurface()
		const page = document.createElement("div")

		page.setAttribute("data-page", "3")
		scroller.append(page)

		const outline = control(page, "div", "button")
		const { options, keys } = takingTool()

		for (const key of ["Enter", "Delete", "ArrowLeft"]) {
			expect(press(scroller, surface, key, options).took).toBe(true)
			expect(press(outline, surface, key, options).took).toBe(true)
		}

		expect(keys).toEqual(["down Enter 0", "down Enter 2", "down Delete 0", "down Delete 2", "down ArrowLeft 0", "down ArrowLeft 2"])
	})

	it("a held Enter acts once, so the one that chose something on a bar never goes on into the pages", () => {
		const { surface, scroller } = overlaySurface()
		const { options, keys } = takingTool()

		expect(press(scroller, surface, "Enter", { ...options, repeat: true }).took).toBe(true)
		expect(keys).toEqual([])
		press(scroller, surface, "ArrowLeft", { ...options, repeat: true })
		expect(keys).toEqual(["down ArrowLeft 0"])
	})

	it("Enter on Prepare form's bar places no field, Enter on the pages places the chosen kind", () => {
		const { surface, scroller } = overlaySurface()
		const done = control(surface, "button")
		const edit = vi.fn()
		const context = fakeToolContext({ activeTool: "forms.prepare", edit })
		const store = prepareFormStore(context.swap)

		store.set({ kind: "text", selected: null })
		store.boxes.set(0, [0, 0, 595, 842])

		expect(press(done, surface, "Enter", { activeTool: "forms.prepare", context }).took).toBe(false)
		expect(edit).not.toHaveBeenCalled()
		expect(press(scroller, surface, "Enter", { activeTool: "forms.prepare", context }).took).toBe(true)
		expect(edit).toHaveBeenCalledTimes(1)
	})
})

describe("Escape in a field beside the pages", () => {
	function field(parent: HTMLElement, tag = "input"): HTMLElement {
		const element = document.createElement(tag)

		parent.append(element)

		return element
	}

	it("ends the active tool, whose other keys stay the field's", () => {
		const { surface } = overlaySurface()
		const finish = vi.fn()
		const options = { activeTool: "redact.area", context: fakeToolContext({ activeTool: "redact.area", finish }) }

		for (const tag of ["input", "textarea"]) {
			const target = field(surface, tag)

			for (const key of ["Enter", " ", "Delete", "ArrowLeft", "t"])
				expect(press(target, surface, key, options)).toEqual({ took: false, activated: [] })
		}

		expect(finish).not.toHaveBeenCalled()
		expect(press(field(surface), surface, "Escape", options).took).toBe(true)
		expect(finish).toHaveBeenCalledTimes(1)
	})

	it("is left alone with no tool active, on a page, in a pane, with its list open and outside the surface", () => {
		const { surface, scroller } = overlaySurface()
		const finish = vi.fn()
		const options = { activeTool: "redact.area", context: fakeToolContext({ activeTool: "redact.area", finish }) }
		const page = document.createElement("div")
		const pane = document.createElement("div")
		const expanded = field(surface)

		page.setAttribute("data-page", "1")
		scroller.append(page)
		pane.setAttribute("data-office-pane", "")
		surface.append(pane)
		expanded.setAttribute("aria-expanded", "true")

		expect(press(field(surface), surface, "Escape", { context: fakeToolContext({ finish }) }).took).toBe(false)

		for (const target of [field(page), field(pane), expanded, field(document.body)])
			expect(press(target, surface, "Escape", options).took).toBe(false)

		expect(finish).not.toHaveBeenCalled()
	})
})

describe("Escape on the page surface", () => {
	it.each(["links.edit", "crop", "redact.area", "textEdit.edit", "textEdit.add", "compare.versions", "sign.certificate"])(
		"ends %s, which does not take it",
		activeTool => {
			const { surface, scroller } = overlaySurface()
			const finish = vi.fn()
			const context = fakeToolContext({ activeTool, finish })

			expect(press(scroller, surface, "Escape", { activeTool, context }).took).toBe(true)
			expect(finish).toHaveBeenCalledTimes(1)
		}
	)

	it("ends a tool once when the tool ends itself", () => {
		const { surface, scroller } = overlaySurface()
		const finish = vi.fn()
		const context = fakeToolContext({ activeTool: "forms.prepare", finish })

		expect(press(scroller, surface, "Escape", { activeTool: "forms.prepare", context }).took).toBe(true)
		expect(finish).toHaveBeenCalledTimes(1)
	})

	it.each([
		["on its page target", "[data-page]"],
		["in its panel", "[data-preview-surface]"]
	])("gives the pages the focus when the tool goes with the focused element %s", async (_name, holder) => {
		const { surface, scroller } = overlaySurface()
		const page = document.createElement("div")
		const target = document.createElement("div")

		surface.setAttribute("data-preview-surface", "")
		page.setAttribute("data-page", "1")
		scroller.append(page)
		target.tabIndex = 0
		document.querySelector(holder)?.append(target)
		target.focus()

		const finish = (): void => {
			target.remove()
		}

		press(target, surface, "Escape", { activeTool: "links.edit", context: fakeToolContext({ activeTool: "links.edit", finish }) })
		await vi.waitFor(() => {
			expect(document.activeElement).toBe(scroller)
		})
	})

	it("leaves the focus where it is when the focused element stays", async () => {
		const { surface } = overlaySurface()
		const item = document.createElement("div")

		item.tabIndex = 0
		surface.append(item)
		item.focus()
		press(item, surface, "Escape", { activeTool: "links.edit", context: fakeToolContext({ activeTool: "links.edit" }) })
		await new Promise(resolve => requestAnimationFrame(resolve))

		expect(document.activeElement).toBe(item)
	})

	it("is left to the overlay with no tool active, and when let go", () => {
		const { surface, scroller } = overlaySurface()
		const finish = vi.fn()

		expect(press(scroller, surface, "Escape", { context: fakeToolContext({ finish }) }).took).toBe(false)
		expect(press(scroller, surface, "Escape", { activeTool: "links.edit", type: "keyup" }).took).toBe(false)
		expect(finish).not.toHaveBeenCalled()
	})
})
