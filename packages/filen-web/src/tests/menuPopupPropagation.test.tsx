// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuLinkItem,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuGroup,
	ContextMenuItem,
	ContextMenuLabel,
	ContextMenuTrigger
} from "@/components/ui/context-menu"

// Menus mount inside the rows they act on, and a portaled popup still bubbles through the React tree,
// so the popup itself must keep every click (items and chrome alike) from reaching the row.

afterEach(() => {
	cleanup()
})

async function renderInRow(menu: ReactNode) {
	const onClick = vi.fn()
	const onDoubleClick = vi.fn()

	await act(async () => {
		render(
			<div
				onClick={onClick}
				onDoubleClick={onDoubleClick}
			>
				{menu}
			</div>
		)
		await Promise.resolve()
	})

	return { onClick, onDoubleClick }
}

function clickEverywhere(): void {
	for (const target of [screen.getByRole("menuitem", { name: "Item" }), screen.getByText("Label"), screen.getByRole("menu")]) {
		fireEvent.click(target)
		fireEvent.doubleClick(target)
	}
}

describe("menu popup click propagation", () => {
	it("stops dropdown popup clicks and double-clicks from reaching the row", async () => {
		const onItem = vi.fn()
		const row = await renderInRow(
			<DropdownMenu defaultOpen={true}>
				<DropdownMenuTrigger>Open</DropdownMenuTrigger>
				<DropdownMenuContent>
					<DropdownMenuGroup>
						<DropdownMenuLabel>Label</DropdownMenuLabel>
						<DropdownMenuItem
							closeOnClick={false}
							onClick={onItem}
						>
							Item
						</DropdownMenuItem>
					</DropdownMenuGroup>
				</DropdownMenuContent>
			</DropdownMenu>
		)

		clickEverywhere()

		expect(onItem).toHaveBeenCalled()
		expect(row.onClick).not.toHaveBeenCalled()
		expect(row.onDoubleClick).not.toHaveBeenCalled()
	})

	it("stops context popup clicks and double-clicks from reaching the row", async () => {
		const onItem = vi.fn()
		const row = await renderInRow(
			<ContextMenu defaultOpen={true}>
				<ContextMenuTrigger>Open</ContextMenuTrigger>
				<ContextMenuContent>
					<ContextMenuGroup>
						<ContextMenuLabel>Label</ContextMenuLabel>
						<ContextMenuItem
							closeOnClick={false}
							onClick={onItem}
						>
							Item
						</ContextMenuItem>
					</ContextMenuGroup>
				</ContextMenuContent>
			</ContextMenu>
		)

		clickEverywhere()

		expect(onItem).toHaveBeenCalled()
		expect(row.onClick).not.toHaveBeenCalled()
		expect(row.onDoubleClick).not.toHaveBeenCalled()
	})
})

describe("right-click inside a dropdown nested in a row's context menu", () => {
	async function openInRow(menu: ReactNode) {
		const onContextMenu = vi.fn()

		await act(async () => {
			render(
				<ContextMenu>
					<ContextMenuTrigger onContextMenu={onContextMenu}>
						<span>Row</span>
						<DropdownMenu defaultOpen={true}>
							<DropdownMenuTrigger>Open</DropdownMenuTrigger>
							<DropdownMenuContent>{menu}</DropdownMenuContent>
						</DropdownMenu>
					</ContextMenuTrigger>
					<ContextMenuContent>
						<ContextMenuItem>Context item</ContextMenuItem>
					</ContextMenuContent>
				</ContextMenu>
			)
			await Promise.resolve()
		})

		return onContextMenu
	}

	// False when the browser's own menu is prevented.
	async function rightClick(target: Element): Promise<boolean> {
		let nativeMenu = true

		await act(async () => {
			nativeMenu = fireEvent.contextMenu(target)
			await Promise.resolve()
		})

		return nativeMenu
	}

	it("opens neither the row's menu nor the browser's", async () => {
		const onContextMenu = await openInRow(<DropdownMenuItem>Item</DropdownMenuItem>)

		expect(await rightClick(screen.getByRole("menuitem", { name: "Item" }))).toBe(false)
		expect(onContextMenu).not.toHaveBeenCalled()
		expect(screen.getAllByRole("menu")).toHaveLength(1)
		expect(screen.queryByRole("menuitem", { name: "Context item" })).toBeNull()
	})

	it("holds in a submenu", async () => {
		const onContextMenu = await openInRow(
			<DropdownMenuSub defaultOpen={true}>
				<DropdownMenuSubTrigger>Sub</DropdownMenuSubTrigger>
				<DropdownMenuSubContent>
					<DropdownMenuItem>Sub item</DropdownMenuItem>
				</DropdownMenuSubContent>
			</DropdownMenuSub>
		)

		expect(await rightClick(screen.getByText("Sub item"))).toBe(false)
		expect(onContextMenu).not.toHaveBeenCalled()
		expect(screen.queryByText("Context item")).toBeNull()
	})

	it("leaves a link and a text field their native menu", async () => {
		const onContextMenu = await openInRow(
			<>
				<DropdownMenuLinkItem href="/drive">
					<span>Link</span>
				</DropdownMenuLinkItem>
				<input aria-label="Field" />
			</>
		)

		expect(await rightClick(screen.getByText("Link"))).toBe(true)
		expect(await rightClick(screen.getByLabelText("Field"))).toBe(true)
		expect(onContextMenu).not.toHaveBeenCalled()
		expect(screen.queryByText("Context item")).toBeNull()
	})
})
