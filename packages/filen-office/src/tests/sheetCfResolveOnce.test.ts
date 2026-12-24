import { describe, expect, it } from "vitest"
import { SheetConditionalFormats } from "../core/sheet/cf/conditional"
import type { FormulaHost } from "../core/sheet/cf/formula/evaluate"
import type { FormulaRef, Scalar } from "../core/sheet/cf/formula/values"
import { readConditionalFormats } from "../core/sheet/cf/rules"
import type { XlsxColor } from "../core/xlsx/model/types"
import { ICON_SETS } from "../core/sheet/cf/layers"

// A scale's, a bar's and an icon set's thresholds and colours depend on the rule and its range alone: resolved once per
// rule in a pass (a tile's build), not once per cell.

const ROWS = 200

// Column A holding 1..ROWS; `today` counted (a volatile formula threshold reads it each time it is calculated).
function host(): { readonly host: FormulaHost; readonly todays: () => number } {
	let todays = 0
	const value = (row: number, col: number): Scalar => (col === 0 && row < ROWS ? row + 1 : null)

	return {
		todays: () => todays,
		host: {
			value: (_sheet, row, col) => value(row, col),
			forEach(ref: FormulaRef, visit) {
				if (ref.startCol > 0) return

				for (let row = ref.startRow; row <= Math.min(ref.endRow, ROWS - 1); row++) visit(row, 0, row + 1)
			},
			extent: () => ({ rows: ROWS, cols: 1 }),
			spill: () => null,
			sheetByName: () => null,
			definedName: () => null,
			today: () => {
				todays++

				return 45_000
			},
			now: () => 45_000.5,
			date1904: false
		}
	}
}

function formats(rule: string, formulaHost: FormulaHost): SheetConditionalFormats {
	const blocks = readConditionalFormats([`<conditionalFormatting sqref="A1:A${String(ROWS)}">${rule}</conditionalFormatting>`], null, [])

	return new SheetConditionalFormats(1, blocks, formulaHost)
}

// Every cell of column A looked at in one pass, as a tile's build does; colorOf counted.
function lookAll(conditional: SheetConditionalFormats, colorOf: (color: XlsxColor | null) => number) {
	const range = { startRow: 0, startCol: 0, endRow: ROWS - 1, endCol: 0 }
	const rules = conditional.rulesOn(range)
	const covers = rules.map(() => new Uint8Array(ROWS).fill(1))

	return conditional.pass(() =>
		Array.from({ length: ROWS }, (_, row) => conditional.look(rules, covers, row, row + 1, row, 0, colorOf, false))
	)
}

function counted(): { readonly colorOf: (color: XlsxColor | null) => number; readonly calls: () => number } {
	let calls = 0

	return {
		colorOf: color => {
			calls++

			return color?.argb === undefined ? 0 : color.argb & 0xffffff
		},
		calls: () => calls
	}
}

describe("scale, bar and icon thresholds", () => {
	it("resolve a colour scale's points and colours once per pass", () => {
		const { host: formulaHost } = host()
		const conditional = formats(
			'<cfRule type="colorScale" priority="1"><colorScale><cfvo type="min"/><cfvo type="max"/>' +
				'<color rgb="FFFFFFFF"/><color rgb="FFFF0000"/></colorScale></cfRule>',
			formulaHost
		)
		const { colorOf, calls } = counted()
		const looks = lookAll(conditional, colorOf)

		expect(calls()).toBe(2)
		expect(looks[0]?.fill).toEqual({ kind: "solid", rgb: 0xffffff })
		expect(looks[ROWS - 1]?.fill).toEqual({ kind: "solid", rgb: 0xff0000 })

		// A second pass resolves again (the statistics or colours may have changed between them).
		lookAll(conditional, colorOf)
		expect(calls()).toBe(4)
	})

	it("calculate a volatile formula threshold of an icon set once per pass", () => {
		const { host: formulaHost, todays } = host()
		const conditional = formats(
			'<cfRule type="iconSet" priority="1"><iconSet iconSet="3Arrows"><cfvo type="num" val="0"/>' +
				'<cfvo type="formula" val="TODAY()-44900"/><cfvo type="percentile" val="90"/></iconSet></cfRule>',
			formulaHost
		)
		const looks = lookAll(conditional, counted().colorOf)

		expect(todays()).toBe(1)
		expect(ICON_SETS[looks[0]?.icon?.set ?? -1]).toBe("3Arrows")
		// 100 and up (TODAY()-44900) the second icon, from PERCENTILE.INC of 1..200 at 90% (180.1) the third.
		expect([looks[98]?.icon?.icon, looks[99]?.icon?.icon, looks[179]?.icon?.icon, looks[180]?.icon?.icon]).toEqual([0, 1, 1, 2])
	})

	it("calculate a volatile number threshold once per pass, and take one that is no number for none", () => {
		const { host: formulaHost, todays } = host()
		const icons = (type: string, val: string): number[] => {
			const conditional = formats(
				`<cfRule type="iconSet" priority="1"><iconSet iconSet="3Arrows"><cfvo type="num" val="0"/><cfvo type="${type}" val="${val}"/><cfvo type="num" val="190"/></iconSet></cfRule>`,
				formulaHost
			)

			return lookAll(conditional, counted().colorOf).map(look => look?.icon?.icon ?? -1)
		}
		const steps = (shown: readonly number[]): number[] => [0, 1, 2].map(icon => shown.filter(value => value === icon).length)

		expect(steps(icons("num", "TODAY()-44900"))).toEqual([99, 90, 11])
		expect(todays()).toBe(1)

		// Text, and a blank cell of no number.
		for (const type of ["num", "percent", "percentile"])
			for (const val of ["&quot;x&quot;", "$D$1"]) expect(steps(icons(type, val))).toEqual([189, 0, 11])

		// A value the type has no use for is not calculated, and an empty one is zero.
		expect(steps(icons("min", "TODAY()"))).toEqual([0, 189, 11])
		expect(steps(icons("num", ""))).toEqual([0, 189, 11])
		expect(todays()).toBe(1)
	})

	it("resolve a data bar's ends and colours once per pass", () => {
		const { host: formulaHost } = host()
		const conditional = formats(
			'<cfRule type="dataBar" priority="1"><dataBar><cfvo type="min"/><cfvo type="max"/><color rgb="FF638EC6"/></dataBar></cfRule>',
			formulaHost
		)
		const { colorOf, calls } = counted()
		const looks = lookAll(conditional, colorOf)

		// Fill and negative fill (the border and axis colour are none).
		expect(calls()).toBe(2)
		expect(looks[0]?.bar?.fill).toBe(0x638ec6)
		expect(looks[ROWS - 1]?.bar?.end).toBeCloseTo(0.9)
	})
})
