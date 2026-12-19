import { describe, expect, it } from "vitest"
import type { SheetSparklineGroup } from "@filen/office/core/sheet"
import { defaultLocation, pointPatch, sparklineGroupIn } from "@/features/spreadsheet/sparklines/sparklines.logic"

const range = (startRow: number, startCol: number, endRow = startRow, endCol = startCol) => ({ startRow, startCol, endRow, endCol })

function group(kind: SheetSparklineGroup["kind"], ranges: SheetSparklineGroup["ranges"]): SheetSparklineGroup {
	return { kind, markers: false, high: false, low: false, first: false, last: false, negative: false, ranges }
}

describe("sparkline logic", () => {
	it("proposes the column right of the data, or the cell right of a single row", () => {
		expect(defaultLocation(range(0, 0, 2, 3))).toEqual(range(0, 4, 2, 4))
		expect(defaultLocation(range(5, 1, 5, 6))).toEqual(range(5, 7))
		expect(defaultLocation(range(0, 16_383))).toBeNull()
	})

	it("finds the group with a sparkline in the selection", () => {
		const groups = [group("line", [range(0, 5, 1, 5)]), group("column", [range(2, 5)])]

		expect(sparklineGroupIn(groups, [range(2, 4, 3, 6)])?.kind).toBe("column")
		expect(sparklineGroupIn(groups, [range(9, 9)])).toBeUndefined()
		expect(sparklineGroupIn(undefined, [range(0, 5)])).toBeUndefined()
	})

	it("shows or hides one point", () => {
		expect(pointPatch("high", true)).toEqual({ high: true })
		expect(pointPatch("markers", false)).toEqual({ markers: false })
	})
})
