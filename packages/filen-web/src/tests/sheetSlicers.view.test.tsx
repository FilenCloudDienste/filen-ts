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
})
