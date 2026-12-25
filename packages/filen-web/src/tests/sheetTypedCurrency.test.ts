import { describe, expect, it } from "vitest"
import { formatValue, numFmtCategory } from "@filen/office/core/sheet"
import { codeOf, optionsOf } from "@/features/spreadsheet/dialogs/formatCells.logic"

// The code typing "100 kr" gives a cell where kroner are the locale's currency.
const TYPED = "#,##0\\ [$kr]"

describe("a typed amount in Format Cells", () => {
	it("keeps its currency and its place", () => {
		const options = optionsOf(TYPED, "kr")

		expect(numFmtCategory(TYPED)).toBe("currency")
		expect(options.symbol).toBe("kr")
		expect(codeOf(options)).toBe(TYPED)
	})

	it("keeps its currency when made a Currency format with other decimals", () => {
		for (const region of ["kr", "$"]) {
			const code = codeOf({ ...optionsOf(TYPED, region), category: "currency", decimals: 1 })

			expect(code).toBe("[$kr]#,##0.0")
			expect(formatValue(100, code).text).toBe("kr100.0")
		}
	})
})
