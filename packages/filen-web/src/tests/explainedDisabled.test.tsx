// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ReactElement, ReactNode, SubmitEvent } from "react"
import "@/lib/i18n"
import { EmptyTrashButton } from "@/features/drive/components/emptyTrashButton"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSub,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import {
	ContextMenu,
	ContextMenuCheckboxItem,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSub,
	ContextMenuSubTrigger,
	ContextMenuTrigger
} from "@/components/ui/context-menu"

// The browser shows a title only over an element that takes pointer events, which jsdom does not lay out: a control that
// opts out of them (natively disabled, or the menu items' class) hides its own reason.

const REASON = "Unavailable while offline"

afterEach(() => {
	cleanup()
})

function shown(button: ReactElement): HTMLButtonElement {
	render(button)

	return screen.getByRole<HTMLButtonElement>("button")
}

function interactionClasses(element: Element): string[] {
	return [...element.classList].filter(name => /(?:^|:)(?:hover|active):/.test(name))
}

describe("Button with a reason", () => {
	it("stays focusable and hoverable while disabled, and does nothing", () => {
		const onClick = vi.fn()
		const button = shown(
			<Button
				disabled
				title={REASON}
				onClick={onClick}
			>
				Save
			</Button>
		)

		expect(button.hasAttribute("disabled")).toBe(false)
		expect(button.getAttribute("aria-disabled")).toBe("true")
		expect(button.getAttribute("title")).toBe(REASON)
		expect(button.className).toContain("aria-disabled:opacity-50")

		button.focus()
		expect(document.activeElement).toBe(button)

		fireEvent.click(button)
		expect(onClick).not.toHaveBeenCalled()
	})

	it.each(["default", "outline", "secondary", "ghost", "destructive", "link"] as const)(
		"does not react to the pointer as an enabled %s button does",
		variant => {
			const button = shown(
				<Button
					variant={variant}
					disabled
					title={REASON}
					className="hover:bg-white/15 dark:hover:bg-white/20"
				>
					Save
				</Button>
			)

			expect(interactionClasses(button)).toEqual([])

			cleanup()
			expect(interactionClasses(shown(<Button variant={variant}>Save</Button>))).not.toEqual([])
		}
	)

	it("does not submit its form", () => {
		const onSubmit = vi.fn((event: SubmitEvent) => {
			event.preventDefault()
		})
		const form = (disabled: boolean) => (
			<form onSubmit={onSubmit}>
				<Button
					type="submit"
					disabled={disabled}
					title={disabled ? REASON : undefined}
				>
					Save
				</Button>
			</form>
		)
		const { rerender } = render(form(true))

		// A browser submits on Enter in a field by clicking this button too.
		fireEvent.click(screen.getByRole("button"))
		expect(onSubmit).not.toHaveBeenCalled()

		rerender(form(false))
		fireEvent.click(screen.getByRole("button"))
		expect(onSubmit).toHaveBeenCalledTimes(1)
	})

	// fireEvent returns false for a prevented event, which the app reads as a key already taken.
	it("leaves every key but its own activation to the page while focused", () => {
		const onClick = vi.fn()
		const buttons = [
			<Button
				key="text"
				disabled
				title={REASON}
				onClick={onClick}
			>
				Save
			</Button>,
			<TooltipIconButton
				key="icon"
				label="Save"
				disabled
				title={REASON}
				onClick={onClick}
			>
				<svg />
			</TooltipIconButton>
		]

		for (const element of buttons) {
			const button = shown(element)

			button.focus()

			for (const key of ["Escape", "ArrowLeft", "ArrowRight", "F5", "r", "Tab"]) {
				expect(fireEvent.keyDown(button, { key, ctrlKey: key === "r" }), key).toBe(true)
			}

			for (const key of ["Enter", " "]) {
				expect(fireEvent.keyDown(button, { key }), key).toBe(false)
			}

			cleanup()
		}

		expect(onClick).not.toHaveBeenCalled()
	})

	it("lets Escape close a dialog that skips a taken one", () => {
		const onClose = vi.fn()

		render(
			<Dialog
				open
				onOpenChange={(open, details) => {
					if (!open && !details.event.defaultPrevented) {
						onClose()
					}
				}}
			>
				<DialogContent>
					<DialogTitle>File</DialogTitle>
					<Button
						disabled
						title={REASON}
					>
						Save
					</Button>
				</DialogContent>
			</Dialog>
		)

		const button = screen.getByRole("button", { name: "Save" })

		button.focus()
		fireEvent.keyDown(button, { key: "Escape" })
		expect(onClose).toHaveBeenCalledTimes(1)
	})

	it("keeps its element and focus when a reason disables it", () => {
		const { rerender } = render(<Button>Save</Button>)
		const button = screen.getByRole("button")

		button.focus()
		rerender(
			<Button
				disabled
				title={REASON}
			>
				Save
			</Button>
		)

		expect(screen.getByRole("button")).toBe(button)
		expect(document.activeElement).toBe(button)
	})

	it("opens no menu as a disabled trigger", () => {
		const button = shown(
			<DropdownMenu>
				<DropdownMenuTrigger
					disabled
					render={
						<Button
							disabled
							title={REASON}
						>
							New
						</Button>
					}
				/>
				<DropdownMenuContent>
					<DropdownMenuItem>Item</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		)

		expect(button.getAttribute("aria-disabled")).toBe("true")
		expect(button.hasAttribute("disabled")).toBe(false)

		fireEvent.mouseDown(button)
		fireEvent.click(button)
		fireEvent.keyDown(button, { key: "ArrowDown" })
		fireEvent.keyDown(button, { key: "Enter" })
		expect(screen.queryByRole("menu")).toBeNull()
	})

	it("stays natively disabled without a reason, or when the caller says so", () => {
		expect(shown(<Button disabled>Save</Button>).hasAttribute("disabled")).toBe(true)

		cleanup()
		expect(
			shown(
				<Button
					disabled
					focusableWhenDisabled={false}
					title={REASON}
				>
					Save
				</Button>
			).hasAttribute("disabled")
		).toBe(true)
	})

	it("leaves an enabled button with a title alone", () => {
		const button = shown(<Button title="Label">Save</Button>)

		expect(button.hasAttribute("aria-disabled")).toBe(false)
		expect(interactionClasses(button)).not.toEqual([])
	})
})

describe("a button whose label sheds into a tooltip", () => {
	it("shows only its native title while a reason disables it", async () => {
		const button = (offline: boolean) => (
			<EmptyTrashButton
				onClick={vi.fn()}
				disabled={offline}
				offlineTitle={offline ? REASON : undefined}
			/>
		)
		const tooltip = () => document.querySelector("[data-slot=tooltip-content]")
		const hover = async () => {
			await act(async () => {
				fireEvent.pointerEnter(screen.getByRole("button"), { pointerType: "mouse" })
				fireEvent.mouseEnter(screen.getByRole("button"))
				fireEvent.mouseMove(screen.getByRole("button"))
				await new Promise(resolve => setTimeout(resolve, 700))
			})
		}

		render(button(true))
		await hover()
		expect(screen.getByRole("button").getAttribute("title")).toBe(REASON)
		expect(tooltip()).toBeNull()

		cleanup()
		render(button(false))
		await hover()
		expect(screen.getByRole("button").getAttribute("title")).toBeNull()
		expect(tooltip()).not.toBeNull()
	})
})

async function openMenu(menu: ReactNode): Promise<void> {
	await act(async () => {
		render(menu)
		await Promise.resolve()
	})
}

const NO_POINTER = "data-disabled:pointer-events-none"

describe("menu entries with a reason", () => {
	it("keep pointer events in a dropdown menu only with one", async () => {
		const onItem = vi.fn()

		const entries = (title: string | undefined) => (
			<DropdownMenu defaultOpen>
				<DropdownMenuTrigger>Open</DropdownMenuTrigger>
				<DropdownMenuContent>
					<DropdownMenuItem
						disabled
						title={title}
						onClick={onItem}
					>
						Item
					</DropdownMenuItem>
					<DropdownMenuSub>
						<DropdownMenuSubTrigger
							disabled
							title={title}
						>
							Sub
						</DropdownMenuSubTrigger>
					</DropdownMenuSub>
					<DropdownMenuCheckboxItem
						disabled
						title={title}
					>
						Check
					</DropdownMenuCheckboxItem>
					<DropdownMenuRadioGroup value="a">
						<DropdownMenuRadioItem
							value="a"
							disabled
							title={title}
						>
							Radio
						</DropdownMenuRadioItem>
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>
		)
		const all = () =>
			["Item", "Sub", "Check", "Radio"].map(name =>
				screen.getByRole(/^(?:Item|Sub)$/.test(name) ? "menuitem" : name === "Check" ? "menuitemcheckbox" : "menuitemradio", {
					name
				})
			)

		await openMenu(entries(REASON))

		for (const entry of all()) {
			expect(entry.classList.contains(NO_POINTER)).toBe(false)
		}

		fireEvent.click(screen.getByRole("menuitem", { name: "Item" }))
		expect(onItem).not.toHaveBeenCalled()
		expect(screen.getByRole("menu")).toBeTruthy()

		cleanup()
		await openMenu(entries(undefined))

		for (const entry of all()) {
			expect(entry.classList.contains(NO_POINTER)).toBe(true)
		}
	})

	it("keep pointer events in a context menu only with one", async () => {
		const entries = (title: string | undefined) => (
			<ContextMenu defaultOpen>
				<ContextMenuTrigger>Open</ContextMenuTrigger>
				<ContextMenuContent>
					<ContextMenuItem
						disabled
						title={title}
					>
						Item
					</ContextMenuItem>
					<ContextMenuSub>
						<ContextMenuSubTrigger
							disabled
							title={title}
						>
							Sub
						</ContextMenuSubTrigger>
					</ContextMenuSub>
					<ContextMenuCheckboxItem
						disabled
						title={title}
					>
						Check
					</ContextMenuCheckboxItem>
				</ContextMenuContent>
			</ContextMenu>
		)
		const all = () => [
			screen.getByRole("menuitem", { name: "Item" }),
			screen.getByRole("menuitem", { name: "Sub" }),
			screen.getByRole("menuitemcheckbox", { name: "Check" })
		]

		await openMenu(entries(REASON))

		for (const entry of all()) {
			expect(entry.classList.contains(NO_POINTER)).toBe(false)
		}

		cleanup()
		await openMenu(entries(undefined))

		for (const entry of all()) {
			expect(entry.classList.contains(NO_POINTER)).toBe(true)
		}
	})
})

describe("menu popup surface", () => {
	it("blurs on the scrolling popup itself, where a caller can turn it off", async () => {
		const menu = (className: string | undefined) => (
			<DropdownMenu defaultOpen>
				<DropdownMenuTrigger>Open</DropdownMenuTrigger>
				<DropdownMenuContent className={className}>
					<DropdownMenuItem>Item</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		)

		await openMenu(menu(undefined))

		const classes = [...screen.getByRole("menu").classList]

		expect(classes).toContain("backdrop-blur-2xl")
		expect(classes).toContain("backdrop-saturate-150")
		expect(classes.filter(name => name.startsWith("before:"))).toEqual([])

		cleanup()
		await openMenu(menu("backdrop-blur-none backdrop-saturate-100"))

		expect([...screen.getByRole("menu").classList].filter(name => name.startsWith("backdrop-"))).toEqual([
			"backdrop-blur-none",
			"backdrop-saturate-100"
		])
	})
})
