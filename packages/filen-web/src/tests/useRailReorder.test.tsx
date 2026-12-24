// @vitest-environment jsdom

// The rail's drag-to-reorder around a real group flyout, which is portalled out of its slot but still a child of it in
// the React tree, so its presses bubble to the slot's handlers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { forwardRef, type ComponentPropsWithoutRef } from "react"
import { ImagePlayIcon, ImagesIcon, ListMusicIcon } from "lucide-react"
import "@/lib/i18n"
import { RailGroup } from "@/features/shell/components/railGroup"
import { useRailReorder } from "@/features/shell/hooks/useRailReorder"
import type { RailEntryId } from "@/features/shell/lib/railOrder.logic"

const { opened } = vi.hoisted(() => ({ opened: vi.fn<(to: string) => void>() }))

vi.mock("@tanstack/react-router", () => ({
	Link: forwardRef<HTMLAnchorElement, ComponentPropsWithoutRef<"a"> & { to: string }>(function Link({ to, onClick, ...props }, ref) {
		return (
			<a
				ref={ref}
				href={to}
				{...props}
				onClick={event => {
					onClick?.(event)

					if (!event.defaultPrevented) {
						event.preventDefault()
						opened(to)
					}
				}}
			/>
		)
	})
}))

vi.mock("@/features/shell/lib/lastOpened", () => ({
	useLastOpened: () => null,
	rememberLastOpened: vi.fn()
}))

const ORDER: readonly RailEntryId[] = ["drive", "media", "notes"]
const PITCH = 42
const onReorder = vi.fn<(next: RailEntryId[]) => void>()

function Rail() {
	const { slotProps } = useRailReorder(ORDER, onReorder)

	return (
		<div>
			{ORDER.map((id, index) => {
				const { dragging, reordering, style, ...handlers } = slotProps(index)

				return (
					<div
						key={id}
						data-testid={id}
						data-dragging={dragging}
						style={style}
						{...handlers}
					>
						{id === "media" ? (
							<RailGroup
								group="media"
								label="Media"
								icon={ImagePlayIcon}
								items={[
									{ id: "photos", label: "Photos", icon: ImagesIcon, dot: null },
									{ id: "playlists", label: "Playlists", icon: ListMusicIcon, dot: null }
								]}
								pathname="/drive"
								reordering={reordering}
							/>
						) : (
							id
						)}
					</div>
				)
			})}
		</div>
	)
}

function pointer(type: string, clientY: number): PointerEvent {
	return new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0, clientY })
}

function press(target: Element): void {
	act(() => {
		target.dispatchEvent(pointer("pointerdown", 100))
	})
}

function moveBy(deltaY: number): void {
	act(() => {
		window.dispatchEvent(pointer("pointermove", 100 + deltaY))
	})
}

function release(deltaY: number): void {
	act(() => {
		window.dispatchEvent(pointer("pointerup", 100 + deltaY))
	})
}

async function openFlyout(): Promise<HTMLElement> {
	const trigger = screen.getByRole("link", { name: "Media" })

	act(() => {
		trigger.focus()
	})
	fireEvent.keyDown(trigger, { key: "ArrowDown" })

	return screen.findByRole("menuitem", { name: "Playlists" })
}

beforeEach(() => {
	onReorder.mockClear()
	opened.mockClear()
	render(<Rail />)

	ORDER.forEach((id, index) => {
		screen.getByTestId(id).getBoundingClientRect = () => new DOMRect(0, index * PITCH, 36, 36)
	})
})

afterEach(() => {
	cleanup()
})

describe("useRailReorder", () => {
	it("leaves a press inside the flyout to the item, however far it slips", async () => {
		const item = await openFlyout()

		press(item)
		moveBy(30)

		expect(screen.queryByRole("menuitem", { name: "Playlists" })).toBe(item)
		expect(screen.getByTestId("media").getAttribute("data-dragging")).toBe("false")

		release(30)
		fireEvent.click(item)

		expect(onReorder).not.toHaveBeenCalled()
		expect(opened).toHaveBeenCalledExactlyOnceWith("/playlists")
	})

	it("keeps the browser from dragging a flyout link", async () => {
		const item = await openFlyout()

		// False: the native drag was prevented.
		expect(fireEvent.dragStart(item)).toBe(false)
	})

	it("ignores Alt+Arrow inside the flyout", async () => {
		const item = await openFlyout()

		fireEvent.keyDown(item, { key: "ArrowDown", altKey: true })

		expect(onReorder).not.toHaveBeenCalled()
	})

	it("reorders by a drag that starts on the group's own icon, whose click then opens nothing", () => {
		const trigger = screen.getByRole("link", { name: "Media" })
		const icon = trigger.querySelector("svg")

		if (icon === null) {
			throw new Error("the group has no icon")
		}

		press(icon)
		moveBy(30)

		expect(screen.getByTestId("media").getAttribute("data-dragging")).toBe("true")

		release(30)
		fireEvent.click(icon)

		expect(onReorder).toHaveBeenCalledExactlyOnceWith(["drive", "notes", "media"])
		expect(opened).not.toHaveBeenCalled()
	})

	it("moves a focused entry with Alt+Arrow", () => {
		fireEvent.keyDown(screen.getByRole("link", { name: "Media" }), { key: "ArrowUp", altKey: true })

		expect(onReorder).toHaveBeenCalledExactlyOnceWith(["media", "drive", "notes"])
	})
})
