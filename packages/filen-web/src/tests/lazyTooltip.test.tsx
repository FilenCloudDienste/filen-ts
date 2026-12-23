// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { LazyTooltip } from "@/components/lazyTooltip"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { TooltipProvider } from "@/components/ui/tooltip"

// Counts the tooltip roots a list pays for, on top of the real one.
const { tooltipRoot } = vi.hoisted(() => ({ tooltipRoot: vi.fn() }))

vi.mock("@/components/ui/tooltip", async importOriginal => {
	const actual = await importOriginal<typeof import("@/components/ui/tooltip")>()

	return {
		...actual,
		Tooltip: (props: Parameters<typeof actual.Tooltip>[0]) => {
			tooltipRoot(props.open)

			return <actual.Tooltip {...props} />
		}
	}
})

afterEach(() => {
	cleanup()
	tooltipRoot.mockClear()
})

async function settle(run: () => void) {
	await act(async () => {
		run()
		await Promise.resolve()
	})
}

async function renderSettled(node: ReactNode) {
	await settle(() => {
		render(<TooltipProvider>{node}</TooltipProvider>)
	})
}

function wrapper(): HTMLElement {
	const element = document.querySelector<HTMLElement>(".wrapper")

	if (element === null) {
		throw new Error("no wrapper")
	}

	return element
}

describe("LazyTooltip", () => {
	it("creates no tooltip until the pointer enters, keyboard focus included", async () => {
		await renderSettled(
			<LazyTooltip
				label="Remove"
				className="wrapper"
			>
				<button type="button">x</button>
			</LazyTooltip>
		)

		const button = screen.getByRole("button")

		await settle(() => {
			button.focus()
		})

		expect(tooltipRoot).not.toHaveBeenCalled()
		expect(document.activeElement).toBe(button)

		await settle(() => {
			fireEvent.pointerEnter(wrapper())
		})

		expect(screen.getByText("Remove")).toBeTruthy()
	})

	it("closes on leave and keeps the same element, with its focus", async () => {
		await renderSettled(
			<LazyTooltip
				label="Remove"
				className="wrapper"
			>
				<button type="button">x</button>
			</LazyTooltip>
		)

		await settle(() => {
			fireEvent.pointerEnter(wrapper())
		})

		const button = screen.getByRole("button")

		await settle(() => {
			button.focus()
			fireEvent.pointerLeave(wrapper())
		})

		expect(tooltipRoot).toHaveBeenLastCalledWith(false)
		expect(button.isConnected).toBe(true)
		expect(document.activeElement).toBe(button)
		expect(screen.queryByText("Remove")).toBeNull()

		await settle(() => {
			fireEvent.pointerEnter(wrapper())
		})

		expect(screen.getByRole("button")).toBe(button)
		expect(screen.getByText("Remove")).toBeTruthy()
	})

	it("keeps an open menu on its trigger when the pointer moves into the menu", async () => {
		await renderSettled(
			<DropdownMenu>
				<LazyTooltip
					label="More"
					className="wrapper"
				>
					<DropdownMenuTrigger>open</DropdownMenuTrigger>
				</LazyTooltip>
				<DropdownMenuContent>
					<DropdownMenuItem>Entry</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		)

		await settle(() => {
			fireEvent.pointerEnter(wrapper())
		})

		const trigger = screen.getByText("open")

		await settle(() => {
			fireEvent.mouseDown(trigger)
			fireEvent.click(trigger)
		})

		expect(screen.getByRole("menu")).toBeTruthy()
		expect(trigger.getAttribute("aria-expanded")).toBe("true")

		await settle(() => {
			fireEvent.pointerLeave(wrapper())
		})

		expect(trigger.isConnected).toBe(true)
		expect(screen.getByText("open").getAttribute("aria-expanded")).toBe("true")
	})
})
