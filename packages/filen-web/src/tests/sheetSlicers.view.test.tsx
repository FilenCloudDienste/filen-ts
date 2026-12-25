// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { SheetCommand, SheetSlicer, SheetTimeline } from "@filen/office/core/sheet"
import type { SheetHandle } from "@/features/spreadsheet/hooks/useSheetSession"
import { SheetSlicerView, SheetTimelineView } from "@/features/spreadsheet/slicers/sheetSlicers"

// Counts the timeline's period builds: scrolling or dragging over the strip must not build them again.
const periodBuilds = vi.hoisted(() => ({ count: 0 }))

vi.mock("@filen/office/core/sheet", async importOriginal => {
	const actual = await importOriginal<typeof import("@filen/office/core/sheet")>()

	return {
		...actual,
		timelinePeriods: (...args: Parameters<typeof actual.timelinePeriods>) => {
			periodBuilds.count++

			return actual.timelinePeriods(...args)
		}
	}
})

// A slicer and a timeline drawn from what the session answers: a click on an item selects it alone (Ctrl adds), Clear
// Filter selects every item, and a click on a timeline's period selects it.

afterEach(cleanup)

const LOOK = { color: 0x4472c4, dark: false }

const SLICER: SheetSlicer = {
	name: "Region",
	caption: "Region",
	showCaption: true,
	columns: 1,
	buttonHeight: 241_300,
	style: "SlicerStyleLight1",
	look: LOOK,
	items: [
		{ key: "east", label: "East", selected: true, data: true },
		{ key: "west", label: "West", selected: false, data: true }
	],
	more: false,
	filtered: true,
	refusal: null
}

const TIMELINE: SheetTimeline = {
	name: "Date",
	caption: "Date",
	level: 2,
	showHeader: true,
	showSelectionLabel: true,
	showTimeLevel: true,
	style: "TimeSlicerStyleLight1",
	look: LOOK,
	date1904: false,
	bounds: { start: 43845, end: 43941 },
	selection: null,
	refusal: null
}

function handleOf(answers: Record<string, unknown>): SheetHandle {
	return { session: { query: (name: string) => Promise.resolve(answers[name] ?? null) } } as unknown as SheetHandle
}

describe("slicer and timeline views", () => {
	it("selects a slicer's item alone, adds one with Ctrl, and clears the filter", async () => {
		const run = vi.fn((_command: SheetCommand) => Promise.resolve(true))

		render(
			<SheetSlicerView
				handle={handleOf({ "slicer.get": SLICER })}
				sheet={0}
				name="Region"
				version={1}
				width={200}
				height={200}
				scale={1}
				usable
				run={run}
			/>
		)

		const west = await screen.findByRole("button", { name: "West" })

		expect(screen.getByRole("button", { name: "East" }).getAttribute("aria-pressed")).toBe("true")
		fireEvent.click(west)
		fireEvent.click(west, { ctrlKey: true })
		fireEvent.click(screen.getByRole("button", { name: "previewSheetSlicerClear" }))
		expect(run.mock.calls.map(([command]) => (command.type === "slicer.select" ? command.keys : undefined))).toEqual([
			["west"],
			null,
			null
		])
	})

	it("keeps the items a slicer does not list as they are, and shows it as usable when it lists none", async () => {
		const run = vi.fn((_command: SheetCommand) => Promise.resolve(true))
		const north = { key: "north", label: "North", selected: true, data: false }
		const view = (slicer: SheetSlicer, version: number) => (
			<SheetSlicerView
				handle={handleOf({ "slicer.get": slicer })}
				sheet={0}
				name="Region"
				version={version}
				width={200}
				height={200}
				scale={1}
				usable
				run={run}
			/>
		)
		const { rerender } = render(view({ ...SLICER, unlisted: [north] }, 1))

		fireEvent.click(await screen.findByRole("button", { name: "East" }), { ctrlKey: true })
		expect(run.mock.calls[0]?.[0]).toEqual({ type: "slicer.select", sheet: 0, name: "Region", keys: ["north"] })

		rerender(view({ ...SLICER, items: [], unlisted: [north] }, 2))
		await waitFor(() => {
			expect(screen.queryByRole("button", { name: "East" })).toBeNull()
		})
		expect(screen.queryByText("previewSheetSlicerUnavailable")).toBeNull()

		rerender(view({ ...SLICER, items: [] }, 3))
		expect(await screen.findByText("previewSheetSlicerUnavailable")).toBeDefined()
	})

	it("selects a timeline's month", async () => {
		const run = vi.fn((_command: SheetCommand) => Promise.resolve(true))
		const { container } = render(
			<SheetTimelineView
				handle={handleOf({ "timeline.get": TIMELINE })}
				sheet={0}
				name="Date"
				version={1}
				width={300}
				height={120}
				scale={1}
				usable
				run={run}
			/>
		)

		await waitFor(() => {
			expect(container.querySelector('[role="group"]')).not.toBeNull()
		})

		const strip = container.querySelector<HTMLElement>('[role="group"]')

		if (strip === null) throw new Error("no strip")

		strip.getBoundingClientRect = () => ({
			left: 0,
			top: 0,
			right: 300,
			bottom: 100,
			width: 300,
			height: 100,
			x: 0,
			y: 0,
			toJSON: () => ({})
		})
		strip.setPointerCapture = () => undefined
		// The second month (44 px each): February 2020.
		fireEvent.pointerDown(strip, { clientX: 50, button: 0, pointerId: 1 })
		fireEvent.pointerUp(strip, { clientX: 50, pointerId: 1 })
		expect(run.mock.calls[0]?.[0]).toEqual({ type: "timeline.select", sheet: 0, name: "Date", range: { start: 43862, end: 43890 } })
	})

	it("builds a timeline's periods once, however the strip is scrolled or dragged over", async () => {
		const run = vi.fn((_command: SheetCommand) => Promise.resolve(true))
		const { container } = render(
			<SheetTimelineView
				handle={handleOf({ "timeline.get": TIMELINE })}
				sheet={0}
				name="Date"
				version={1}
				width={300}
				height={120}
				scale={1}
				usable
				run={run}
			/>
		)

		await waitFor(() => {
			expect(container.querySelector('[role="group"]')).not.toBeNull()
		})

		const strip = container.querySelector<HTMLElement>('[role="group"]')

		if (strip === null) throw new Error("no strip")

		strip.getBoundingClientRect = () => ({
			left: 0,
			top: 0,
			right: 300,
			bottom: 100,
			width: 300,
			height: 100,
			x: 0,
			y: 0,
			toJSON: () => ({})
		})
		strip.setPointerCapture = () => undefined

		const built = periodBuilds.count

		for (const left of [10, 40, 80]) {
			strip.scrollLeft = left
			fireEvent.scroll(strip)
		}

		fireEvent.pointerDown(strip, { clientX: 10, button: 0, pointerId: 1 })
		fireEvent.pointerMove(strip, { clientX: 100, pointerId: 1 })
		fireEvent.pointerMove(strip, { clientX: 150, pointerId: 1 })
		fireEvent.pointerUp(strip, { clientX: 150, pointerId: 1 })
		expect(run).toHaveBeenCalledTimes(1)
		expect(periodBuilds.count).toBe(built)
	})

	it("scrolls a timeline from its scrollbar without selecting a period", async () => {
		const run = vi.fn((_command: SheetCommand) => Promise.resolve(true))
		const { container } = render(
			<SheetTimelineView
				handle={handleOf({ "timeline.get": TIMELINE })}
				sheet={0}
				name="Date"
				version={1}
				width={300}
				height={120}
				scale={1}
				usable
				run={run}
			/>
		)

		await waitFor(() => {
			expect(container.querySelector('[role="group"]')).not.toBeNull()
		})

		const strip = container.querySelector<HTMLElement>('[role="group"]')

		if (strip === null) throw new Error("no strip")

		const capture = vi.fn()

		strip.getBoundingClientRect = () => new DOMRect(0, 20, 300, 100)
		strip.setPointerCapture = capture
		// A 10 px scrollbar under the periods.
		Object.defineProperties(strip, {
			clientWidth: { value: 300 },
			clientHeight: { value: 90 },
			scrollWidth: { value: 1000 },
			scrollHeight: { value: 90 }
		})
		fireEvent.pointerDown(strip, { clientX: 50, clientY: 115, button: 0, pointerId: 1 })
		fireEvent.pointerMove(strip, { clientX: 100, clientY: 115, pointerId: 1 })
		fireEvent.pointerUp(strip, { clientX: 100, clientY: 115, pointerId: 1 })
		expect(capture).not.toHaveBeenCalled()
		expect(run).not.toHaveBeenCalled()

		fireEvent.pointerDown(strip, { clientX: 50, clientY: 105, button: 0, pointerId: 1 })
		fireEvent.pointerUp(strip, { clientX: 50, clientY: 105, pointerId: 1 })
		expect(run).toHaveBeenCalledTimes(1)
	})

	it("names a timeline's level picker by what it sets", async () => {
		render(
			<SheetTimelineView
				handle={handleOf({ "timeline.get": { ...TIMELINE, level: 0 } })}
				sheet={0}
				name="Date"
				version={1}
				width={300}
				height={120}
				scale={1}
				usable
				run={() => Promise.resolve(true)}
			/>
		)

		expect(await screen.findByRole("combobox", { name: "previewSheetTimelineLevel" })).toBeDefined()
	})
})

// The frame the views stand in opens the alternative text on a double-click or Enter, moves on the arrows and swallows
// typed characters.
describe("slicer and timeline controls in the object's frame", () => {
	function renderInFrame(kind: "slicer" | "timeline") {
		const onKey = vi.fn()
		const onDoubleClick = vi.fn()
		const View = kind === "slicer" ? SheetSlicerView : SheetTimelineView

		render(
			<div
				role="presentation"
				onKeyDown={event => {
					onKey(event.key)
				}}
				onDoubleClick={onDoubleClick}
			>
				<View
					handle={handleOf({ "slicer.get": { ...SLICER, filtered: false }, "timeline.get": TIMELINE })}
					sheet={0}
					name="Name"
					version={1}
					width={300}
					height={200}
					scale={1}
					usable
					run={() => Promise.resolve(true)}
				/>
			</div>
		)

		return { onKey, onDoubleClick }
	}

	it("keeps a double-click on a slicer's controls, not one on its caption", async () => {
		const { onDoubleClick } = renderInFrame("slicer")
		const clear = screen.getByRole<HTMLButtonElement>("button", { name: "previewSheetSlicerClear" })
		const icon = screen.getByRole("button", { name: "previewSheetSlicerMultiSelect" }).querySelector("svg")

		if (icon === null) throw new Error("no icon")

		fireEvent.doubleClick(await screen.findByRole("button", { name: "West" }))
		fireEvent.doubleClick(icon)
		expect(clear.disabled).toBe(true)
		fireEvent.doubleClick(clear)
		expect(onDoubleClick).not.toHaveBeenCalled()

		fireEvent.doubleClick(screen.getByText("Region"))
		fireEvent.doubleClick(screen.getByRole("group"))
		expect(onDoubleClick).toHaveBeenCalledTimes(2)
	})

	it("keeps a double-click on a timeline's periods and level picker, not one on its caption", async () => {
		const { onDoubleClick } = renderInFrame("timeline")

		fireEvent.doubleClick(await screen.findByRole("group"))
		fireEvent.doubleClick(screen.getByRole("combobox"))
		expect(onDoubleClick).not.toHaveBeenCalled()

		fireEvent.doubleClick(screen.getByText("Date"))
		expect(onDoubleClick).toHaveBeenCalledTimes(1)
	})

	it("leaves Enter and Space to a focused button and every other key to the frame", async () => {
		const { onKey } = renderInFrame("slicer")
		const west = await screen.findByRole("button", { name: "West" })

		// True: not prevented, so the browser presses the button.
		expect(fireEvent.keyDown(west, { key: "Enter" })).toBe(true)
		expect(fireEvent.keyDown(west, { key: " " })).toBe(true)
		expect(onKey).not.toHaveBeenCalled()

		fireEvent.keyDown(west, { key: "Enter", ctrlKey: true })
		fireEvent.keyDown(west, { key: "Delete" })
		fireEvent.keyDown(west, { key: "Escape" })
		fireEvent.keyDown(west, { key: "Tab" })
		fireEvent.keyDown(west, { key: "z", ctrlKey: true })
		expect(onKey.mock.calls.flat()).toEqual(["Enter", "Delete", "Escape", "Tab", "z"])
	})

	it("leaves a level picker its own keys and the frame's shortcuts to the frame", async () => {
		const { onKey } = renderInFrame("timeline")
		const picker = await screen.findByRole("combobox")

		for (const key of [
			"ArrowUp",
			"ArrowDown",
			"ArrowLeft",
			"ArrowRight",
			"Home",
			"End",
			"PageUp",
			"PageDown",
			"Enter",
			" ",
			"F4",
			"y"
		]) {
			expect(fireEvent.keyDown(picker, { key })).toBe(true)
		}

		// Opens the list.
		fireEvent.keyDown(picker, { key: "ArrowDown", altKey: true })
		expect(onKey).not.toHaveBeenCalled()

		fireEvent.keyDown(picker, { key: "z", ctrlKey: true })
		fireEvent.keyDown(picker, { key: "z", metaKey: true })
		fireEvent.keyDown(picker, { key: "Escape" })
		fireEvent.keyDown(picker, { key: "Tab" })
		fireEvent.keyDown(picker, { key: "F10", shiftKey: true })
		expect(onKey.mock.calls.flat()).toEqual(["z", "z", "Escape", "Tab", "F10"])
	})
})
