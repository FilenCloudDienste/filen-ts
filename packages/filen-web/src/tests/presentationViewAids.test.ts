// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { DEFAULT_SLIDE_GRID } from "@filen/office/core/presentation"
import type { PresentationStore } from "@filen/office/react/presentation"
import { setNumberRegion } from "@/tests/support/numberRegion"
import { setViewAidsShown, useViewAidsShown } from "@/features/presentation/components/viewAids"
import {
	gridSpacingText,
	lengthReadout,
	MAX_GRID_EMU,
	MIN_GRID_EMU,
	parseGridSpacing,
	submittedSpacing,
	viewAidsOf,
	viewAidsOp
} from "@/features/presentation/components/viewAids.logic"

// View > Ruler, Gridlines and Guides and the Grid and Guides dialog: the deck's aids as the page holds them, the op
// that saves them, the spacing typed in inches or centimetres, and the per-deck shown state.

describe("presentation view aids", () => {
	it("reads the deck's aids from its info, PowerPoint's defaults where it has none", () => {
		expect(viewAidsOf({})).toEqual({ grid: DEFAULT_SLIDE_GRID, guides: [], showGuides: false })

		const guides = [{ axis: "x" as const, at: 4_572_000 }]

		expect(viewAidsOf({ grid: { cx: 91_440, cy: 91_440, snap: false }, guides, showGuides: true })).toEqual({
			grid: { cx: 91_440, cy: 91_440, snap: false },
			guides,
			showGuides: true
		})
		expect(viewAidsOp(viewAidsOf({}))).toEqual({ family: "presentation", kind: "setViewAids", aids: viewAidsOf({}) })
	})

	it("shows and reads the grid spacing in inches and centimetres within PowerPoint's range", () => {
		expect(gridSpacingText(76_200, "in")).toBe("0.083")
		expect(gridSpacingText(360_000, "cm")).toBe("1")
		expect(parseGridSpacing("0.5", "in")).toBe(457_200)
		expect(parseGridSpacing(" 1,5 ", "cm")).toBe(540_000)
		expect(parseGridSpacing("2", "in")).toBe(MAX_GRID_EMU)
		expect(parseGridSpacing("0.01", "in")).toBe(MIN_GRID_EMU)

		for (const bad of ["", "abc", "-1", "0", "2.1", "1e3", "0.001"]) expect(parseGridSpacing(bad, "in"), bad).toBeUndefined()
	})

	it("keeps the deck's own spacing while its text is unedited, even outside the range typed here", () => {
		expect(submittedSpacing(gridSpacingText(3_000_000, "in"), 3_000_000, "in")).toBe(3_000_000)
		expect(submittedSpacing(gridSpacingText(76_200, "in"), 76_200, "in")).toBe(76_200)
		expect(submittedSpacing("0.25", 76_200, "in")).toBe(228_600)
		expect(submittedSpacing("9", 76_200, "in")).toBeUndefined()
	})

	it("reads a guide's distance in the unit, its sign dropped", () => {
		expect(lengthReadout(-914_400, "in", "en-US")).toBe("1 in")
		expect(lengthReadout(450_000, "cm", "en-US")).toBe("1.25 cm")
	})

	it("writes a guide's distance in the browser region's numbers and the UI language's unit", () => {
		setNumberRegion("ru-RU")
		expect(lengthReadout(914_400, "cm", "en")).toBe("2,54 cm")
		expect(lengthReadout(450_000_000, "cm", "en")).toBe("1\u00a0250 cm")

		setNumberRegion("en-US")
		expect(lengthReadout(914_400, "cm", "ru")).toBe("2.54 см")
		expect(lengthReadout(2_322_576, "in", "pl")).toBe("2.54 cala")
	})

	it("keeps the shown aids per deck, the guides as the file shows them until toggled", () => {
		const store = {} as PresentationStore
		const other = {} as PresentationStore
		const { result } = renderHook(() => useViewAidsShown(store))
		const first = result.current

		expect(first).toEqual({ ruler: false, gridlines: false, guides: undefined })

		act(() => {
			setViewAidsShown(store, { ruler: false })
		})
		expect(result.current).toBe(first)

		act(() => {
			setViewAidsShown(store, { ruler: true, guides: false })
			setViewAidsShown(other, { gridlines: true })
		})
		expect(result.current).toEqual({ ruler: true, gridlines: false, guides: false })
	})
})
