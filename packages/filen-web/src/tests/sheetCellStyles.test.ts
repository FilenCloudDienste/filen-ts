import { describe, expect, it } from "vitest"
import type { SheetCellStyleEntry } from "@filen/office/core/sheet"
import {
	filterStyles,
	groupedStyles,
	newStyleName,
	redefinable,
	styleNameProblem,
	styleSwatchCss
} from "@/features/spreadsheet/toolbar/cellStyles.logic"

// The Cell Styles gallery's sections, a swatch's look, and the names a new style may take.

const entry = (name: string, group: SheetCellStyleEntry["group"], builtinId?: number): SheetCellStyleEntry => ({
	name,
	group,
	look: {},
	numFmt: "General",
	defined: true,
	...(builtinId !== undefined && { builtinId })
})

const STYLES = [
	entry("Normal", "goodBadNeutral", 0),
	entry("Good", "goodBadNeutral", 26),
	entry("Comma", "number", 3),
	entry("Mine", "custom")
]

describe("cell styles", () => {
	it("groups styles in Excel's section order, empty sections left out", () => {
		expect(groupedStyles(STYLES).map(section => [section.group, section.styles.map(style => style.name)])).toEqual([
			["custom", ["Mine"]],
			["goodBadNeutral", ["Normal", "Good"]],
			["number", ["Comma"]]
		])
	})

	it("filters by name, ignoring case", () => {
		expect(filterStyles(STYLES, " go ").map(style => style.name)).toEqual(["Good"])
		expect(filterStyles(STYLES, "")).toBe(STYLES)
	})

	it("shows a style's font, fill and borders, its size bounded", () => {
		expect(
			styleSwatchCss({ bold: true, size: 18, color: 0x006100, fill: 0xc6efce, bottom: { style: "thick", color: 0x4472c4 } })
		).toEqual({
			fontWeight: 700,
			fontStyle: "normal",
			fontSize: "16px",
			textDecorationLine: "none",
			color: "#006100",
			backgroundColor: "#c6efce",
			borderBottom: "3px solid #4472c4"
		})
	})

	it("draws an automatic border in the app's text colour without a fill, and black on one, as in the grid", () => {
		const look = { color: 0xff0000, top: { style: "double", color: 0 }, left: { style: "thin", color: 0x4472c4 } } as const

		expect(styleSwatchCss(look)).toMatchObject({ borderTop: "3px double var(--foreground)", borderLeft: "1px solid #4472c4" })
		expect(styleSwatchCss({ ...look, fill: 0xffffcc }).borderTop).toBe("3px double #000000")
		expect(styleSwatchCss({ ...look, pattern: { type: "gray125", color: 0, background: 0xffffff } }).borderTop).toBe(
			"3px double #000000"
		)
	})

	it("keeps a font colour legible on the app's surface without a fill, and as the file has it on one", () => {
		expect(styleSwatchCss({ color: 0 }).color).toBe("light-dark(#000000, var(--foreground))")
		expect(styleSwatchCss({ color: 0xffffff }).color).toBe("light-dark(var(--foreground), #ffffff)")
		expect(styleSwatchCss({ color: 0xffffff, fill: 0x4472c4 }).color).toBe("#ffffff")
		expect(styleSwatchCss({ color: 0, pattern: { type: "gray125", color: 0, background: 0xffffff } }).color).toBe("#000000")
		// Automatic: the surface's own text colour, black on a fill as in the grid.
		expect(styleSwatchCss({}).color).toBeUndefined()
		expect(styleSwatchCss({ fill: 0xffffcc }).color).toBe("#000000")
	})

	it("refuses an empty, too long or taken name, and suggests the first free one", () => {
		expect(styleNameProblem("  ", STYLES)).toBe("empty")
		expect(styleNameProblem("x".repeat(256), STYLES)).toBe("tooLong")
		expect(styleNameProblem(" mine ", STYLES)).toBe("taken")
		expect(styleNameProblem("Bad\u0001name", STYLES)).toBe("unwritable")
		expect(styleNameProblem("Style 1", STYLES)).toBeNull()
		expect(newStyleName([...STYLES, entry("Style 1", "custom")], number => `Style ${String(number)}`)).toBe("Style 2")
	})

	it("counts the names the list leaves out as taken", () => {
		expect(styleNameProblem("hyperlink ", STYLES, ["Hyperlink"])).toBe("taken")
		expect(newStyleName(STYLES, number => `Style ${String(number)}`, ["Style 1"])).toBe("Style 2")
	})

	it("never offers Normal for redefinition", () => {
		expect(STYLES.filter(redefinable).map(style => style.name)).toEqual(["Good", "Comma", "Mine"])
	})
})
