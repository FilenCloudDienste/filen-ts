import { describe, expect, it } from "vitest"
import { engineValue } from "../core/sheet/cf/engine"
import { formulaSheets } from "../core/sheet/cf/formula/evaluate"

// Defined names layered on names (each reading every name of the next layer) are followed once each, not by every
// path through the layers: a hostile workbook's few dozen names would otherwise be walked 10^8 times on one check.

const LAYERS = 8
const WIDTH = 10

function layered(): { readonly names: (name: string) => string | null; readonly calls: () => number } {
	let calls = 0
	const names = (name: string): string | null => {
		calls++

		const match = /^L(\d+)_(\d+)$/.exec(name)

		if (match === null) return null

		const layer = Number(match[1])

		if (layer === LAYERS - 1) return "$Z$99"

		return Array.from({ length: WIDTH }, (_, i) => `L${layer + 1}_${i}`).join("+")
	}

	return { names, calls: () => calls }
}

describe("names layered on names", () => {
	it("checks whether an entry is read through them once per name", () => {
		const { names, calls } = layered()
		const value = engineValue(
			{ calculate: () => ({ rows: 1, cols: 1, values: [1] }) },
			0,
			"Sheet1",
			"TRUNC(L0_0)=1",
			{ sheet: 0, anchorRow: 0, anchorCol: 0, row: 0, col: 0 },
			{ cell: { sheet: 0, row: 0, col: 0, value: 1 }, names }
		)

		expect(value).toBe(1)
		expect(calls()).toBeLessThanOrEqual(LAYERS * WIDTH)
	})

	it("reads the sheets they name once per name and depth", () => {
		const { names, calls } = layered()
		const read = formulaSheets("L0_0", 0, { definedName: name => names(name) })

		expect(read.all).toBe(false)
		expect(calls()).toBeLessThanOrEqual(LAYERS * WIDTH * LAYERS)
	})
})
