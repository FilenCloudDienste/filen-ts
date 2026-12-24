// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { useState } from "react"
import { createPortal } from "react-dom"
import { Combobox } from "@base-ui/react/combobox"
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { SizePicker } from "@/features/preview/components/docxFormatControls"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import { RibbonToolbar } from "@/features/office/components/ribbon/ribbonToolbar"

// One Tab stop over the controls the office ribbons hold: buttons, selects, switches and text fields. Base UI renders
// a hidden input beside a select or a switch that hands its focus back to it, so it can never be the stop.

function Bar({ disabled = false }: { disabled?: boolean }) {
	const [text, setText] = useState("1.5")

	return (
		<RibbonToolbar label="Commands">
			<Button aria-label="Paste">Paste</Button>
			<input
				type="file"
				className="hidden"
				aria-hidden
				tabIndex={-1}
			/>
			<Select
				items={[{ value: "11", label: "11" }]}
				value="11"
			>
				<SelectTrigger aria-label="Size">
					<SelectValue />
				</SelectTrigger>
			</Select>
			<Switch
				aria-label="Loop"
				disabled={disabled}
			/>
			<Input
				aria-label="Duration"
				value={text}
				onChange={event => {
					setText(event.target.value)
				}}
			/>
			<Button aria-label="Apply">Apply</Button>
		</RibbonToolbar>
	)
}

function field(): HTMLInputElement {
	return screen.getByRole<HTMLInputElement>("textbox", { name: "Duration" })
}

function focused(): string | null | undefined {
	return document.activeElement?.getAttribute("aria-label")
}

function stops(): (string | null)[] {
	return Array.from(screen.getByRole("toolbar").querySelectorAll<HTMLElement>("button, input, [role]"))
		.filter(element => element.tabIndex === 0)
		.map(element => element.getAttribute("aria-label"))
}

// True when the toolbar took the key.
function press(key: string, init: KeyboardEventInit = {}): boolean {
	return !fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init })
}

function focusField(start: number, end = start): void {
	act(() => {
		field().focus()
	})
	field().setSelectionRange(start, end)
}

afterEach(cleanup)

describe("RibbonToolbar", () => {
	it("moves through selects, switches and fields, each the only Tab stop in turn", () => {
		render(<Bar />)
		expect(stops()).toEqual(["Paste"])
		act(() => {
			screen.getByRole("button", { name: "Paste" }).focus()
		})

		for (const name of ["Size", "Loop", "Duration", "Apply", "Paste"]) {
			if (document.activeElement === field()) field().setSelectionRange(3, 3)

			press("ArrowRight")
			expect(focused()).toBe(name)
			expect(stops()).toEqual([name])
		}

		for (const name of ["Apply", "Duration", "Loop", "Size", "Paste"]) {
			if (document.activeElement === field()) field().setSelectionRange(0, 0)

			press("ArrowLeft")
			expect(focused()).toBe(name)
			expect(stops()).toEqual([name])
		}
	})

	it("passes a switch that is off, which is no second stop once it is on again", async () => {
		const { rerender } = render(<Bar disabled />)

		act(() => {
			screen.getByRole("combobox", { name: "Size" }).focus()
		})
		press("ArrowRight")
		expect(focused()).toBe("Duration")

		rerender(<Bar />)
		// The observer's turn.
		await act(() => Promise.resolve())
		expect(stops()).toEqual(["Duration"])
	})

	it("leaves a field only from the edge its caret is at", () => {
		render(<Bar />)

		for (const [start, end, key] of [
			[1, 1, "ArrowRight"],
			[1, 1, "ArrowLeft"],
			[0, 0, "ArrowRight"],
			[3, 3, "ArrowLeft"],
			// A selection collapses first.
			[0, 3, "ArrowRight"],
			[0, 3, "ArrowLeft"],
			[0, 0, "Home"],
			[3, 3, "End"]
		] as const) {
			focusField(start, end)
			expect(press(key)).toBe(false)
			expect(focused()).toBe("Duration")
		}

		focusField(3)
		expect(press("ArrowRight")).toBe(true)
		expect(focused()).toBe("Apply")
	})

	it("leaves extending the selection and an input method's keys to the field", () => {
		render(<Bar />)
		focusField(3)
		expect(press("ArrowRight", { shiftKey: true })).toBe(false)

		const composing = createEvent.keyDown(field(), { key: "ArrowRight" })

		Object.defineProperty(composing, "isComposing", { value: true })
		fireEvent(field(), composing)
		expect(composing.defaultPrevented).toBe(false)
		expect(focused()).toBe("Duration")
	})

	it("stops a held arrow key at the field's edge", () => {
		render(<Bar />)
		focusField(3)
		expect(press("ArrowRight", { repeat: true })).toBe(false)
		expect(focused()).toBe("Duration")
		focusField(0)
		expect(press("ArrowLeft", { repeat: true })).toBe(false)
		expect(focused()).toBe("Duration")
	})

	it("leaves the arrow keys to a combobox field while its list is open", async () => {
		render(
			<RibbonToolbar label="Commands">
				<Combobox.Root items={["Arial", "Calibri"]}>
					<Combobox.Input aria-label="Font" />
					<Combobox.Portal>
						<Combobox.Positioner>
							<Combobox.Popup>
								<Combobox.List>
									{(font: string) => (
										<Combobox.Item
											key={font}
											value={font}
										>
											{font}
										</Combobox.Item>
									)}
								</Combobox.List>
							</Combobox.Popup>
						</Combobox.Positioner>
					</Combobox.Portal>
				</Combobox.Root>
				<Button aria-label="Bold">Bold</Button>
			</RibbonToolbar>
		)

		const font = screen.getByRole<HTMLInputElement>("combobox", { name: "Font" })

		act(() => {
			font.focus()
		})
		fireEvent.change(font, { target: { value: "Ari" } })
		press("ArrowDown")
		await screen.findByRole("option", { name: "Arial" })
		font.setSelectionRange(3, 3)
		expect(press("ArrowRight")).toBe(false)
		expect(focused()).toBe("Font")
		expect(screen.queryByRole("option", { name: "Arial" })).not.toBeNull()

		fireEvent.keyDown(font, { key: "Escape" })
		await waitFor(() => {
			expect(font.getAttribute("aria-expanded")).toBe("false")
		})
		font.setSelectionRange(font.value.length, font.value.length)
		expect(press("ArrowRight")).toBe(true)
		expect(focused()).toBe("Bold")
	})

	it("passes the button that opens a combobox field's list", () => {
		const execute = vi.fn()

		function FontBar() {
			return (
				<RibbonToolbar label="Commands">
					<SizePicker
						size={22}
						disabled={false}
						execute={execute}
						focus={useCommandMenuFocus()}
					/>
					<Button aria-label="Bold">Bold</Button>
				</RibbonToolbar>
			)
		}

		render(<FontBar />)

		const size = screen.getByRole<HTMLInputElement>("combobox")
		const opener = screen.getByRole("toolbar").querySelector<HTMLElement>('button[aria-haspopup="listbox"]')

		expect(opener?.tabIndex).toBe(-1)
		act(() => {
			size.focus()
		})
		size.setSelectionRange(size.value.length, size.value.length)
		expect(press("ArrowRight")).toBe(true)
		expect(focused()).toBe("Bold")
		expect(stops()).toEqual(["Bold"])

		press("ArrowLeft")
		expect(document.activeElement).toBe(size)
		expect(size.tabIndex).toBe(0)
		expect(opener?.tabIndex).toBe(-1)
		expect(execute).not.toHaveBeenCalled()
	})

	it("leaves the arrow keys to an input with no caret", () => {
		render(
			<RibbonToolbar label="Commands">
				<input
					type="range"
					aria-label="Zoom"
				/>
				<Button aria-label="Fit">Fit</Button>
			</RibbonToolbar>
		)

		const zoom = screen.getByRole<HTMLInputElement>("slider", { name: "Zoom" })

		Object.defineProperty(zoom, "selectionStart", { value: null })
		Object.defineProperty(zoom, "selectionEnd", { value: null })
		act(() => {
			zoom.focus()
		})
		expect(press("ArrowRight")).toBe(false)
		expect(focused()).toBe("Zoom")
	})

	it("mirrors the arrow keys right to left, in a field too", () => {
		render(
			<div style={{ direction: "rtl" }}>
				<Bar />
			</div>
		)
		focusField(3)
		expect(press("ArrowRight")).toBe(false)
		expect(press("ArrowLeft")).toBe(true)
		expect(focused()).toBe("Apply")

		focusField(0)
		expect(press("ArrowLeft")).toBe(false)
		expect(press("ArrowRight")).toBe(true)
		expect(focused()).toBe("Loop")
	})

	it("leaves the keys of a field in a popup opened from it alone", () => {
		render(
			<RibbonToolbar label="Commands">
				<Button aria-label="Link">Link</Button>
				{createPortal(<Input aria-label="Address" />, document.body)}
			</RibbonToolbar>
		)
		act(() => {
			screen.getByRole("textbox", { name: "Address" }).focus()
		})
		expect(press("ArrowRight")).toBe(false)
		expect(focused()).toBe("Address")
		expect(stops()).toEqual(["Link"])
	})
})
