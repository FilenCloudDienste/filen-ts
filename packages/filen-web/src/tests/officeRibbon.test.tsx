// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { BoldIcon, ClipboardIcon, PilcrowIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { i18n } from "@/lib/i18n"

// The office editors' ribbon on its own: tabs over one row of the selected tab's groups, the row one Tab stop that the
// arrow keys move through, groups collapsing into dropdowns and then the overflow menu as the row narrows, and Show
// tabs only (the chevron, office.toggleRibbon) remembered on this device.

const size = vi.hoisted(() => ({ width: 2000 }))
const stored = vi.hoisted(() => ({ values: new Map<string, unknown>() }))

vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: size.width, height: 40 }) }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: (key: string) => Promise.resolve(stored.values.get(key) ?? null),
	kvSetJson: (key: string, value: unknown) => {
		stored.values.set(key, value)

		return Promise.resolve()
	},
	kvDelete: () => Promise.resolve()
}))

const { OfficeCommandBar, OfficeRibbon } = await import("@/features/office/components/ribbon/officeRibbon")
const { onCommandBarF6 } = await import("@/features/office/components/ribbon/ribbonFocus")
const { setRibbonCollapsed } = await import("@/features/office/lib/ribbonSettings")
const { clearUserCombo, setUserCombo } = await import("@/lib/keymap/registry")
await import("@/tests/support/officeKeys")

const TABS = [
	{ id: "home", label: "Home" },
	{ id: "insert", label: "Insert" },
	{ id: "table", label: "Table", contextual: true }
]

// The find field as the editors pass it: focused as it opens, Escape in it closes it.
function FindField({ onClose }: { onClose: () => void }) {
	const ref = useRef<HTMLInputElement>(null)

	useEffect(() => {
		ref.current?.focus()
	}, [])

	return (
		<div>
			<input
				ref={ref}
				type="search"
				aria-label="Find"
				onKeyDown={event => {
					if (event.key === "Escape" && !event.defaultPrevented) {
						event.preventDefault()
						onClose()
					}
				}}
			/>
			<Button aria-label="Next">Next</Button>
		</div>
	)
}

function Harness({ onCommand }: { onCommand: (name: string) => void }) {
	const [tab, setTab] = useState("home")
	const [finding, setFinding] = useState(false)

	useEffect(() => {
		const find = (): void => {
			setFinding(true)
		}

		window.addEventListener("test-find", find)

		return () => {
			window.removeEventListener("test-find", find)
		}
	}, [])

	const command = (name: string, disabled = false) => (
		<Button
			key={name}
			aria-label={name}
			disabled={disabled}
			onClick={() => {
				onCommand(name)
			}}
		>
			{name}
		</Button>
	)

	return (
		<OfficeRibbon
			label="Ribbon"
			commandsLabel="Commands"
			tabs={TABS}
			tab={tab}
			onTab={setTab}
			file={<button data-ribbon-file>File</button>}
			status={<span>Status</span>}
			replacement={
				finding ? (
					<FindField
						onClose={() => {
							setFinding(false)
						}}
					/>
				) : undefined
			}
			groups={
				tab === "home"
					? [
							{
								id: "undo",
								label: "Undo",
								icon: ClipboardIcon,
								width: 60,
								priority: Infinity,
								content: [command("Undo"), command("Redo", true)]
							},
							{
								id: "clipboard",
								label: "Clipboard",
								icon: ClipboardIcon,
								width: 200,
								priority: 2,
								content: [command("Paste"), command("Cut")]
							},
							{
								id: "font",
								label: "Font",
								icon: BoldIcon,
								width: 300,
								priority: 3,
								content: [command("Bold"), command("Italic")]
							},
							{
								id: "paragraph",
								label: "Paragraph",
								icon: PilcrowIcon,
								width: 300,
								priority: 1,
								content: [command("Center")]
							}
						]
					: [
							{
								id: "tables",
								label: "Tables",
								icon: ClipboardIcon,
								width: 80,
								priority: 1,
								content: [
									command("Table"),
									<Button
										key="find"
										aria-label="Find in document"
										onClick={() => {
											setFinding(true)
										}}
									/>,
									<input
										key="size"
										aria-label="Size"
									/>
								]
							}
						]
			}
		/>
	)
}

function renderRibbon() {
	const onCommand = vi.fn()

	render(<Harness onCommand={onCommand} />)

	return { onCommand }
}

function commands(): HTMLElement {
	return screen.getByRole("toolbar", { name: "Commands" })
}

function openFind(): void {
	act(() => {
		window.dispatchEvent(new Event("test-find"))
	})
}

// Lays the groups shown in full out at `widths` px, as the browser's ResizeObserver reports them; resize() reports again.
function layOutGroups(widths: Record<string, number>): { resize: () => void } {
	const observed = new Map<Element, (width: number) => void>()
	const report = (element: Element): void => {
		const id = element.getAttribute("role") === "group" ? element.getAttribute("data-ribbon-group") : null

		if (id !== null) observed.get(element)?.(widths[id] ?? 0)
	}

	vi.stubGlobal(
		"ResizeObserver",
		class {
			readonly #callback: ResizeObserverCallback
			readonly #elements = new Set<Element>()

			constructor(callback: ResizeObserverCallback) {
				this.#callback = callback
			}

			observe(element: Element): void {
				this.#elements.add(element)
				observed.set(element, width => {
					this.#callback([{ contentRect: new DOMRect(0, 0, width, 28) } as ResizeObserverEntry], this)
				})
				report(element)
			}

			unobserve(element: Element): void {
				observed.delete(element)
			}

			disconnect(): void {
				for (const element of this.#elements) observed.delete(element)
			}
		}
	)

	return {
		resize: () => {
			act(() => {
				for (const element of [...observed.keys()]) report(element)
			})
		}
	}
}

afterEach(() => {
	cleanup()
	size.width = 2000
	act(() => {
		setRibbonCollapsed(false)
	})
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

describe("OfficeRibbon", () => {
	it("shows the File menu first, the tabs, the status and the selected tab's groups", () => {
		renderRibbon()

		const tabs = screen.getByRole("tablist", { name: "Ribbon" })

		expect(
			within(tabs)
				.getAllByRole("tab")
				.map(tab => tab.textContent)
		).toEqual(["Home", "Insert", "Table"])
		expect(screen.getByRole("tab", { name: "Home" }).getAttribute("aria-selected")).toBe("true")
		expect(screen.getByText("Status")).toBeTruthy()
		expect(
			within(commands())
				.getAllByRole("group")
				.map(group => group.getAttribute("aria-label"))
		).toEqual(["Undo", "Clipboard", "Font", "Paragraph"])

		fireEvent.click(screen.getByRole("tab", { name: "Insert" }))
		expect(within(commands()).getByRole("button", { name: "Table" })).toBeTruthy()
		// Only the selected tab's controls are there.
		expect(screen.queryByRole("button", { name: "Paste" })).toBeNull()
	})

	it("is one Tab stop the arrow keys, Home and End move through, past disabled controls", () => {
		renderRibbon()

		const row = commands()
		const stops = () =>
			within(row)
				.getAllByRole("button")
				.filter(button => button.tabIndex === 0)

		expect(stops().map(button => button.getAttribute("aria-label"))).toEqual(["Undo"])

		const undo = within(row).getByRole("button", { name: "Undo" })

		act(() => {
			undo.focus()
		})
		fireEvent.keyDown(undo, { key: "ArrowRight" })
		// Redo is off: Paste is next.
		expect(document.activeElement?.getAttribute("aria-label")).toBe("Paste")
		expect(stops().map(button => button.getAttribute("aria-label"))).toEqual(["Paste"])
		fireEvent.keyDown(document.activeElement ?? row, { key: "End" })
		expect(document.activeElement?.getAttribute("aria-label")).toBe("Center")
		fireEvent.keyDown(document.activeElement ?? row, { key: "ArrowRight" })
		expect(document.activeElement?.getAttribute("aria-label")).toBe("Undo")
		fireEvent.keyDown(document.activeElement ?? row, { key: "ArrowLeft" })
		expect(document.activeElement?.getAttribute("aria-label")).toBe("Center")
		fireEvent.keyDown(document.activeElement ?? row, { key: "Home" })
		expect(document.activeElement?.getAttribute("aria-label")).toBe("Undo")
	})

	it("collapses the lowest priority groups into a dropdown each as the row narrows, their commands closing it", async () => {
		// 860 px of groups with dividers, 584 inside the row's padding.
		size.width = 600

		const { onCommand } = renderRibbon()
		const row = commands()

		expect(within(row).queryByRole("group", { name: "Paragraph" })).toBeNull()
		expect(within(row).queryByRole("group", { name: "Clipboard" })).toBeNull()
		expect(within(row).getByRole("group", { name: "Font" })).toBeTruthy()

		fireEvent.click(within(row).getByRole("button", { name: "Clipboard" }))

		const flyout = await screen.findByRole("toolbar", { name: "Clipboard" })

		fireEvent.click(within(flyout).getByRole("button", { name: "Cut" }))
		expect(onCommand).toHaveBeenCalledWith("Cut")
		await waitFor(() => {
			expect(screen.queryByRole("toolbar", { name: "Clipboard" })).toBeNull()
		})
	})

	it("puts focus back in the document as soon as a dropdown's command runs, before the dropdown has closed", async () => {
		size.width = 600

		const page = document.createElement("div")

		page.tabIndex = -1
		document.body.append(page)
		page.focus()

		renderRibbon()
		fireEvent.click(within(commands()).getByRole("button", { name: "Clipboard" }))

		const flyout = await screen.findByRole("toolbar", { name: "Clipboard" })
		const cut = within(flyout).getByRole("button", { name: "Cut" })

		cut.focus()
		fireEvent.click(cut)

		// Keys typed straight after the command reach the document, not the closing dropdown.
		expect(document.activeElement).toBe(page)
		page.remove()
	})

	it("moves groups into the overflow menu on a phone, under their names", async () => {
		vi.spyOn(window, "matchMedia").mockImplementation(
			query =>
				({
					matches: query.includes("max-width"),
					media: query,
					addEventListener: () => undefined,
					removeEventListener: () => undefined
				}) as unknown as MediaQueryList
		)
		size.width = 360

		const { onCommand } = renderRibbon()
		const row = commands()

		// Nothing collapses on a phone.
		expect(within(row).queryByRole("button", { name: "Clipboard" })).toBeNull()
		fireEvent.click(within(row).getByRole("button", { name: "More commands" }))
		expect(await screen.findByText("Paragraph")).toBeTruthy()
		fireEvent.click(within(screen.getByRole("toolbar", { name: "Paragraph" })).getByRole("button", { name: "Center" }))
		expect(onCommand).toHaveBeenCalledWith("Center")
	})

	it("closes the overflow and a collapsed group's dropdown with one Escape on a command in it, focus back on its trigger", async () => {
		size.width = 600

		renderRibbon()

		const trigger = within(commands()).getByRole("button", { name: "Clipboard" })

		fireEvent.click(trigger)

		const cut = within(await screen.findByRole("toolbar", { name: "Clipboard" })).getByRole("button", { name: "Cut" })

		cut.focus()
		// The command's tooltip, shown on keyboard focus, takes an Escape where it is pressed (it goes no further); the
		// dropdown closes ahead of it.
		cut.addEventListener("keydown", event => {
			if (event.key === "Escape") event.stopPropagation()
		})
		expect(fireEvent.keyDown(cut, { key: "Escape" })).toBe(false)
		await waitFor(() => {
			expect(screen.queryByRole("toolbar", { name: "Clipboard" })).toBeNull()
		})
		await waitFor(() => {
			expect(document.activeElement).toBe(trigger)
		})
	})

	it("shows tabs only with the chevron or Ctrl+F1, a tab showing its commands until one runs, and remembers it", async () => {
		const { onCommand } = renderRibbon()

		fireEvent.click(screen.getByRole("button", { name: "Show tabs only" }))
		expect(screen.queryByRole("toolbar", { name: "Commands" })).toBeNull()
		await waitFor(() => {
			expect(stored.values.get("office.ribbonCollapsed.v1")).toBe(true)
		})

		// A tab shows its commands over the content.
		fireEvent.click(screen.getByRole("tab", { name: "Insert" }))
		fireEvent.click(within(await screen.findByRole("toolbar", { name: "Commands" })).getByRole("button", { name: "Table" }))
		expect(onCommand).toHaveBeenCalledWith("Table")
		await waitFor(() => {
			expect(screen.queryByRole("toolbar", { name: "Commands" })).toBeNull()
		})

		fireEvent.keyDown(document, { key: "F1", code: "F1", ctrlKey: true })
		expect(await screen.findByRole("toolbar", { name: "Commands" })).toBeTruthy()
		expect(screen.getByRole("button", { name: "Show tabs only" }).hasAttribute("aria-pressed")).toBe(false)
		fireEvent.keyDown(document, { key: "F1", code: "F1", ctrlKey: true })
		expect(screen.getByRole("button", { name: "Always show the ribbon" }).hasAttribute("aria-pressed")).toBe(false)
	})

	it("follows a rebound ribbon key, the old one no longer toggling", async () => {
		renderRibbon()
		await act(() => setUserCombo("office.toggleRibbon", "mod+shift+f1"))

		fireEvent.keyDown(document, { key: "F1", code: "F1", ctrlKey: true })
		expect(screen.getByRole("button", { name: "Show tabs only" }).hasAttribute("aria-pressed")).toBe(false)
		fireEvent.keyDown(document, { key: "F1", code: "F1", ctrlKey: true, shiftKey: true })
		expect(screen.getByRole("button", { name: "Always show the ribbon" }).hasAttribute("aria-pressed")).toBe(false)

		await act(() => clearUserCombo("office.toggleRibbon"))
	})

	it("shows the find field under the tabs while it shows tabs only, and only the tabs once it closes", async () => {
		renderRibbon()
		act(() => {
			setRibbonCollapsed(true)
		})
		openFind()

		const field = screen.getByRole("searchbox", { name: "Find" })

		expect(document.activeElement).toBe(field)
		// Its buttons and the tabs leave it there.
		fireEvent.click(screen.getByRole("button", { name: "Next" }))
		fireEvent.click(screen.getByRole("tab", { name: "Insert" }))
		await act(() => new Promise(resolve => setTimeout(resolve, 50)))
		expect(screen.getByRole("searchbox", { name: "Find" })).toBe(field)

		// Nothing pops up when it closes.
		fireEvent.keyDown(field, { key: "Escape" })
		await act(() => new Promise(resolve => setTimeout(resolve, 50)))
		expect(screen.queryByRole("searchbox", { name: "Find" })).toBeNull()
		expect(screen.queryByRole("toolbar", { name: "Commands" })).toBeNull()

		// A tab shows its commands again.
		fireEvent.click(screen.getByRole("tab", { name: "Insert" }))
		expect(await screen.findByRole("toolbar", { name: "Commands" })).toBeTruthy()
	})

	it("gives the find field the focus when it is opened from a tab's shown row, by its command or by the key", async () => {
		renderRibbon()
		act(() => {
			setRibbonCollapsed(true)
		})

		for (const byKey of [false, true]) {
			fireEvent.click(screen.getByRole("tab", { name: "Insert" }))

			const find = within(await screen.findByRole("toolbar", { name: "Commands" })).getByRole("button", { name: "Find in document" })

			act(() => {
				find.focus()
			})

			if (byKey) {
				openFind()
			} else {
				fireEvent.click(find)
			}

			await act(() => new Promise(resolve => setTimeout(resolve, 50)))

			const field = screen.getByRole("searchbox", { name: "Find" })

			expect(document.activeElement).toBe(field)
			fireEvent.keyDown(field, { key: "Escape" })
			await act(() => new Promise(resolve => setTimeout(resolve, 50)))
			expect(screen.queryByRole("searchbox", { name: "Find" })).toBeNull()
			expect(screen.queryByRole("toolbar", { name: "Commands" })).toBeNull()
		}
	})

	it("hides a tab's shown row on a press of that tab, focus in the row or not", async () => {
		renderRibbon()
		act(() => {
			setRibbonCollapsed(true)
		})

		const insert = screen.getByRole("tab", { name: "Insert" })

		fireEvent.click(insert)

		const size = within(await screen.findByRole("toolbar", { name: "Commands" })).getByRole("textbox", { name: "Size" })

		act(() => {
			size.focus()
		})
		// The press moves focus out of the row, which closes it before the click.
		fireEvent.pointerDown(insert, { button: 0 })
		fireEvent.mouseDown(insert, { button: 0 })
		act(() => {
			insert.focus()
		})
		await waitFor(() => {
			expect(screen.queryByRole("toolbar", { name: "Commands" })).toBeNull()
		})
		fireEvent.pointerUp(insert, { button: 0 })
		fireEvent.click(insert, { detail: 1 })
		await act(() => new Promise(resolve => setTimeout(resolve, 50)))
		expect(screen.queryByRole("toolbar", { name: "Commands" })).toBeNull()

		// The next press shows it.
		fireEvent.pointerDown(insert, { button: 0 })
		fireEvent.click(insert, { detail: 1 })
		expect(await screen.findByRole("toolbar", { name: "Commands" })).toBeTruthy()
	})

	it("closes a tab's shown row with one Escape on a command in it, focus back on the tab, but not one an input method takes", async () => {
		renderRibbon()
		act(() => {
			setRibbonCollapsed(true)
		})

		const insert = screen.getByRole("tab", { name: "Insert" })

		insert.focus()
		fireEvent.click(insert)

		const row = await screen.findByRole("toolbar", { name: "Commands" })
		const table = within(row).getByRole("button", { name: "Table" })

		expect(fireEvent.keyDown(within(row).getByRole("textbox", { name: "Size" }), { key: "Escape", isComposing: true })).toBe(true)
		expect(screen.getByRole("toolbar", { name: "Commands" })).toBe(row)

		table.focus()
		// Its tooltip takes an Escape where it is pressed.
		table.addEventListener("keydown", event => {
			if (event.key === "Escape") event.stopPropagation()
		})
		expect(fireEvent.keyDown(table, { key: "Escape" })).toBe(false)
		await waitFor(() => {
			expect(screen.queryByRole("toolbar", { name: "Commands" })).toBeNull()
		})
		await waitFor(() => {
			expect(document.activeElement).toBe(insert)
		})
	})

	it("collapses groups whose controls are wider than estimated, and keeps them collapsed", () => {
		// Estimated at 899 px with dividers.
		size.width = 1000

		const widths: Record<string, number> = { undo: 60, clipboard: 200, font: 420, paragraph: 300 }
		const { resize } = layOutGroups(widths)

		renderRibbon()

		const shown = () =>
			within(commands())
				.getAllByRole("group")
				.map(group => group.getAttribute("aria-label"))

		expect(shown()).toEqual(["Undo", "Clipboard", "Font"])
		expect(within(commands()).getByRole("button", { name: "Paragraph" })).toBeTruthy()
		resize()
		expect(shown()).toEqual(["Undo", "Clipboard", "Font"])

		// Its font loaded: wider still.
		widths["clipboard"] = 500
		resize()
		expect(shown()).toEqual(["Undo", "Font"])
		resize()
		expect(shown()).toEqual(["Undo", "Font"])
	})

	it("keeps every group in full while they fit as measured, whatever their estimates", () => {
		// Estimated at 899 px with dividers, 819 as laid out: one estimate is too low, one too high.
		size.width = 850

		const { resize } = layOutGroups({ undo: 60, clipboard: 220, font: 200, paragraph: 300 })

		renderRibbon()
		resize()
		expect(
			within(commands())
				.getAllByRole("group")
				.map(group => group.getAttribute("aria-label"))
		).toEqual(["Undo", "Clipboard", "Font", "Paragraph"])
	})

	it("fits a group again as its label switches, collapsed or in full", () => {
		const widths: Record<string, number> = { font: 300, protect: 90 }
		const { resize } = layOutGroups(widths)
		const ribbon = (isProtected: boolean) => (
			<OfficeRibbon
				label="Tabs"
				commandsLabel="Commands"
				tabs={TABS}
				tab="home"
				onTab={() => undefined}
				file={null}
				groups={[
					{ id: "font", label: "Font", icon: BoldIcon, width: 300, priority: 2, content: <Button>Bold</Button> },
					{
						id: "protect",
						label: "Protect",
						icon: ClipboardIcon,
						width: 160,
						priority: 1,
						contentKey: String(isProtected),
						content: <Button>{isProtected ? "Unprotect" : "Protect"}</Button>
					}
				]}
			/>
		)
		const { rerender } = render(ribbon(false))
		const switchTo = (isProtected: boolean, width: number): void => {
			widths["protect"] = width
			rerender(ribbon(isProtected))
			resize()
		}
		const inFull = (): boolean => within(commands()).queryByRole("group", { name: "Protect" }) !== null

		// Room for 117 px of it, less than its estimate.
		size.width = 430
		switchTo(false, 90)
		expect(inFull()).toBe(true)

		// Another label that fits, not measured before.
		switchTo(true, 110)
		expect(inFull()).toBe(true)

		// One that does not, and back.
		cleanup()
		size.width = 480
		widths["protect"] = 200

		const second = render(ribbon(true))

		expect(inFull()).toBe(false)
		widths["protect"] = 90
		second.rerender(ribbon(false))
		expect(inFull()).toBe(true)
		widths["protect"] = 200
		second.rerender(ribbon(true))
		expect(inFull()).toBe(false)
		widths["protect"] = 90
		second.rerender(ribbon(false))
		expect(inFull()).toBe(true)
	})

	it("measures a group again under another language, and takes 0 px as not laid out", async () => {
		size.width = 1000

		const widths: Record<string, number> = { undo: 60, clipboard: 200, font: 420, paragraph: 300 }

		layOutGroups(widths)
		renderRibbon()
		expect(within(commands()).queryByRole("group", { name: "Paragraph" })).toBeNull()

		widths["font"] = 0
		await act(() => i18n.changeLanguage("de"))
		expect(within(commands()).getByRole("group", { name: "Paragraph" })).toBeTruthy()
		await act(() => i18n.changeLanguage("en"))
	})
})

describe("OfficeCommandBar", () => {
	function bar(file: boolean) {
		render(
			<div
				onKeyDown={event => {
					onCommandBarF6(event, event.currentTarget, () => {
						document.getElementById("content")?.focus()
					})
				}}
			>
				<OfficeCommandBar
					label="Commands"
					file={file ? <button data-ribbon-file>File</button> : undefined}
					groups={[
						{
							id: "pages",
							label: "Pages",
							icon: ClipboardIcon,
							width: 120,
							priority: Infinity,
							content: <Button aria-label="Next">Next</Button>
						},
						{
							id: "zoom",
							label: "Zoom",
							icon: ClipboardIcon,
							width: 300,
							priority: 2,
							content: <Button aria-label="Zoom in">+</Button>
						}
					]}
					status={<span>Page 1 of 3</span>}
				/>
				<div
					id="content"
					tabIndex={-1}
				/>
			</div>
		)
	}

	it("is one row: File, the groups, the status, with no tabs and no Show tabs only", () => {
		bar(true)

		const row = document.querySelector("[data-office-ribbon]")

		expect(row?.firstElementChild?.textContent).toBe("File")
		expect(row?.lastElementChild?.textContent).toBe("Page 1 of 3")
		expect(screen.queryByRole("tablist")).toBeNull()
		expect(screen.queryByRole("button", { name: "Show tabs only" })).toBeNull()
		expect(
			within(commands())
				.getAllByRole("group")
				.map(group => group.getAttribute("aria-label"))
		).toEqual(["Pages", "Zoom"])

		fireEvent.keyDown(document, { key: "F1", code: "F1", ctrlKey: true })
		expect(screen.getByRole("toolbar", { name: "Commands" })).toBeTruthy()
	})

	it("fits its groups as the ribbon's row does", () => {
		size.width = 250
		bar(true)

		expect(within(commands()).queryByRole("group", { name: "Zoom" })).toBeNull()
		expect(within(commands()).getByRole("group", { name: "Pages" })).toBeTruthy()
	})

	it("takes F6 to its File menu and back, or to its row's stop without one", () => {
		bar(true)
		document.getElementById("content")?.focus()
		fireEvent.keyDown(document.getElementById("content") ?? document.body, { key: "F6" })
		expect(document.activeElement?.textContent).toBe("File")
		fireEvent.keyDown(screen.getByText("File"), { key: "F6" })
		expect(document.activeElement?.id).toBe("content")
		cleanup()

		bar(false)
		fireEvent.keyDown(document.getElementById("content") ?? document.body, { key: "F6" })
		expect(document.activeElement).toBe(screen.getByRole("button", { name: "Next" }))
	})

	it("leaves F6 to a dialog portalled out of the viewer, whose keys bubble through React, and takes the page's from its layer", () => {
		const view = render(
			<div
				data-testid="viewer"
				onKeyDown={event => {
					onCommandBarF6(event, event.currentTarget, () => undefined)
				}}
			>
				<OfficeCommandBar
					label="Commands"
					file={<button data-ribbon-file>File</button>}
					groups={[]}
				/>
				{createPortal(<input aria-label="In the dialog" />, document.body)}
			</div>
		)
		const field = screen.getByRole("textbox", { name: "In the dialog" })

		field.focus()
		expect(fireEvent.keyDown(field, { key: "F6" })).toBe(true)
		expect(document.activeElement).toBe(field)

		// A native event is one useEditorLayerKeys handed over, pressed outside the viewer by definition.
		onCommandBarF6(new KeyboardEvent("keydown", { key: "F6" }), view.getByTestId("viewer"), () => undefined)
		expect(document.activeElement?.textContent).toBe("File")
	})
})
