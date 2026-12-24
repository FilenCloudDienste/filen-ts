// @vitest-environment jsdom

import { describe, expect, it } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import type { SheetFormatPatch } from "@filen/office/core/sheet"
import "@/lib/i18n"
import { FormatCellsDialog } from "@/features/spreadsheet/dialogs/formatCells"
import { lookOf, lookPatch, rotationOf, withAlign, withIndent, type CellLook } from "@/features/spreadsheet/dialogs/formatCells.logic"
import { activeFormat } from "@/features/spreadsheet/toolbar/toolbar.logic"

// The Format Cells dialog's Alignment, Font, Fill and Protection tabs: what they read of the active cell and the
// patch Apply sends (only what changed, so the selection's other cells keep their own settings).

const PLAIN = lookOf(activeFormat({}, {}, "General", ""), {})

describe("the look of the active cell", () => {
	it("reads Excel's defaults, locked with the formula shown when the cell names no protection", () => {
		expect(PLAIN).toMatchObject({
			align: "general",
			valign: "bottom",
			indent: 0,
			degrees: 0,
			stacked: false,
			underline: "none",
			script: "none",
			pattern: "none",
			locked: true,
			formulaHidden: false
		})
		expect(PLAIN.background.rgb).toBeUndefined()
	})

	it("reads angles, stacked text, underline styles, scripts, patterns and protection", () => {
		const look = lookOf(
			activeFormat(
				{
					rotation: -30,
					underline: "doubleAccounting",
					script: "subscript",
					pattern: { type: "lightUp", color: 0xff0000, background: 0x00ff00 }
				},
				{},
				"General",
				""
			),
			{ locked: false, formulaHidden: true }
		)

		expect(look).toMatchObject({
			degrees: -30,
			underline: "doubleAccounting",
			script: "subscript",
			pattern: "lightUp",
			locked: false,
			formulaHidden: true
		})
		expect([look.background.rgb, look.patternColor.rgb]).toEqual([0x00ff00, 0xff0000])
		expect(lookOf(activeFormat({ rotation: 255 }, {}, "General", ""), {}).stacked).toBe(true)
	})
})

describe("the patch Apply sends", () => {
	it("is empty when nothing changed", () => {
		expect(lookPatch(PLAIN, PLAIN)).toEqual({})
	})

	it("unlocks cells and hides formulas", () => {
		expect(lookPatch(PLAIN, { ...PLAIN, locked: false })).toEqual({ locked: false })
		expect(lookPatch(PLAIN, { ...PLAIN, formulaHidden: true })).toEqual({ formulaHidden: true })
	})

	it("writes angles as textRotation: clockwise ones past 90, stacked as 255", () => {
		expect(rotationOf({ degrees: 45, stacked: false })).toBe(45)
		expect(rotationOf({ degrees: -45, stacked: false })).toBe(135)
		expect(rotationOf({ degrees: 20, stacked: true })).toBe(255)
		expect(lookPatch(PLAIN, { ...PLAIN, degrees: -90 })).toEqual({ rotation: 180 })
	})

	it("sends underline styles and scripts, none clearing them", () => {
		expect(lookPatch(PLAIN, { ...PLAIN, underline: "double", script: "superscript" })).toEqual({
			underline: "double",
			script: "superscript"
		})

		const styled: CellLook = { ...PLAIN, underline: "single", script: "subscript" }

		expect(lookPatch(styled, PLAIN)).toEqual({ underline: null, script: null })
	})

	it("sends a pattern over its background, or a plain fill when the pattern goes", () => {
		const patterned: CellLook = {
			...PLAIN,
			background: { input: { theme: 4 }, rgb: 0x4472c4 },
			pattern: "darkTrellis",
			patternColor: { input: 0xff0000, rgb: 0xff0000 }
		}

		expect(lookPatch(PLAIN, patterned)).toEqual({
			pattern: { type: "darkTrellis", color: 0xff0000, background: { theme: 4 } }
		})
		expect(lookPatch(patterned, { ...patterned, pattern: "none" })).toEqual({ fill: { theme: 4 } })
		// The pattern colour alone, with no pattern, changes nothing.
		expect(lookPatch(PLAIN, { ...PLAIN, patternColor: { input: 0x00ff00, rgb: 0x00ff00 } })).toEqual({})
	})

	it("leaves no fill when a pattern over the system background goes, and keeps that background otherwise", () => {
		// <patternFill patternType="lightUp"><fgColor rgb="FFFF0000"/><bgColor indexed="64"/></patternFill>
		const look = lookOf(activeFormat({ pattern: { type: "lightUp", color: 0xff0000, background: 0xffffff } }, {}, "General", ""), {
			fill: { pattern: "lightUp", color: 0xff0000, background: null }
		})

		expect(look.background).toEqual({ input: null, rgb: undefined })
		expect(lookPatch(look, { ...look, pattern: "none" })).toEqual({ fill: null })
		expect(lookPatch(look, { ...look, pattern: "darkGrid" })).toEqual({
			pattern: { type: "darkGrid", color: 0xff0000, background: null }
		})
		expect(lookPatch(look, { ...look, patternColor: { input: 0x0000ff, rgb: 0x0000ff } })).toEqual({
			pattern: { type: "lightUp", color: 0x0000ff, background: null }
		})
	})

	it("keeps theme and automatic colours the user did not touch", () => {
		const themed = lookOf(activeFormat({ pattern: { type: "lightUp", color: 0x000000, background: 0x4472c4 } }, {}, "General", ""), {
			fill: { pattern: "lightUp", color: null, background: { theme: 4, tint: 0.4 } }
		})

		expect(themed.patternColor).toEqual({ input: null, rgb: undefined })
		expect(themed.background.rgb).toBe(0x4472c4)
		expect(lookPatch(themed, { ...themed, pattern: "darkGrid" })).toEqual({
			pattern: { type: "darkGrid", color: null, background: { theme: 4, tint: 0.4 } }
		})

		const solid = lookOf(activeFormat({ fill: 0xed7d31 }, {}, "General", ""), {
			fill: { pattern: "solid", color: { theme: 5 }, background: null }
		})

		expect(solid.background).toEqual({ input: { theme: 5 }, rgb: 0xed7d31 })
		expect(lookPatch(solid, { ...solid, pattern: "lightGrid" })).toEqual({
			pattern: { type: "lightGrid", color: null, background: { theme: 5 } }
		})
		// Automatic picked for the pattern colour stays automatic.
		expect(lookPatch(solid, { ...solid, pattern: "lightGrid", patternColor: { input: null, rgb: undefined } })).toEqual({
			pattern: { type: "lightGrid", color: null, background: { theme: 5 } }
		})
	})

	it("shows a gradient as no colour, and removes it when No Color is picked", () => {
		const gradient = lookOf(activeFormat({ fill: 0x808080 }, {}, "General", ""), {
			fill: { pattern: "gradient", color: null, background: null }
		})

		expect([gradient.pattern, gradient.background.rgb]).toEqual(["none", undefined])
		expect(lookPatch(gradient, gradient)).toEqual({})
		expect(lookPatch(gradient, { ...gradient, background: { input: null, rgb: undefined } })).toEqual({ fill: null })
	})

	it("gives an indent an alignment that takes one, and drops it for one that does not", () => {
		const indented = withIndent(PLAIN, 3)

		expect(lookPatch(PLAIN, indented)).toEqual({ align: "left", indent: 3 })
		expect(withAlign(indented, "center").indent).toBe(0)
		expect(withAlign(indented, "right").indent).toBe(3)
		expect(withIndent(PLAIN, 99).indent).toBe(15)
	})
})

describe("the dialog", () => {
	it("unlocks the selection from the Protection tab without touching its number format", () => {
		const applied: SheetFormatPatch[] = []

		render(
			<FormatCellsDialog
				open
				numFmt="0.00"
				sample={null}
				date1904={false}
				look={PLAIN}
				theme={[]}
				onOpenChange={() => undefined}
				onApply={patch => {
					applied.push(patch)
				}}
			/>
		)

		fireEvent.click(screen.getByRole("tab", { name: "Protection" }))
		fireEvent.click(screen.getByRole("switch", { name: "Locked" }))
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))

		expect(applied).toEqual([{ locked: false }])
	})

	it("sends nothing when Apply changes nothing", () => {
		const applied: SheetFormatPatch[] = []

		render(
			<FormatCellsDialog
				open
				numFmt="0.00"
				sample={null}
				date1904={false}
				look={PLAIN}
				theme={[]}
				onOpenChange={() => undefined}
				onApply={patch => {
					applied.push(patch)
				}}
			/>
		)

		fireEvent.click(screen.getByRole("button", { name: "Apply" }))

		expect(applied).toEqual([])
	})

	describe("the angle and indent fields", () => {
		// The Alignment tab's fields and what Apply sent. A number input reports a lone "-" as "".
		function renderAlignment(look: CellLook = PLAIN): {
			degrees: HTMLInputElement
			indent: HTMLInputElement
			applied: SheetFormatPatch[]
		} {
			const applied: SheetFormatPatch[] = []

			render(
				<FormatCellsDialog
					open
					numFmt="0.00"
					sample={null}
					date1904={false}
					look={look}
					theme={[]}
					onOpenChange={() => undefined}
					onApply={patch => {
						applied.push(patch)
					}}
				/>
			)
			fireEvent.click(screen.getByRole("tab", { name: "Alignment" }))

			return {
				degrees: screen.getByLabelText<HTMLInputElement>("Degrees"),
				indent: screen.getByLabelText<HTMLInputElement>("Indent"),
				applied
			}
		}

		it("keep a minus sign while it is typed", () => {
			const { degrees, applied } = renderAlignment()

			fireEvent.change(degrees, { target: { value: "" } })
			expect(degrees.value).toBe("")
			fireEvent.change(degrees, { target: { value: "-45" } })
			fireEvent.click(screen.getByRole("button", { name: "Apply" }))

			expect(applied).toEqual([{ rotation: 135 }])
		})

		it("apply the clamped number of an entry past the limit, without leaving the field", () => {
			const { degrees, applied } = renderAlignment()

			fireEvent.change(degrees, { target: { value: "-100" } })
			fireEvent.click(screen.getByRole("button", { name: "Apply" }))

			expect(applied).toEqual([{ rotation: 180 }])
		})

		it("take an emptied field as 0 and show the number again on blur", () => {
			const { degrees, indent, applied } = renderAlignment({ ...PLAIN, align: "left", indent: 3, degrees: 45 })

			fireEvent.change(degrees, { target: { value: "" } })
			fireEvent.blur(degrees)
			expect(degrees.value).toBe("0")
			fireEvent.change(indent, { target: { value: "99" } })
			fireEvent.blur(indent)
			expect(indent.value).toBe("15")
			fireEvent.change(indent, { target: { value: "" } })
			fireEvent.click(screen.getByRole("button", { name: "Apply" }))

			expect(applied).toEqual([{ indent: 0, rotation: 0 }])
		})
	})

	it("shows an indent that is no whole level as one, and sends it only when changed", () => {
		const applied: SheetFormatPatch[] = []

		render(
			<FormatCellsDialog
				open
				numFmt="0.00"
				sample={null}
				date1904={false}
				look={{ ...PLAIN, align: "left", indent: 1.575 }}
				theme={[]}
				onOpenChange={() => undefined}
				onApply={patch => {
					applied.push(patch)
				}}
			/>
		)

		fireEvent.click(screen.getByRole("tab", { name: "Alignment" }))

		const field = screen.getByLabelText<HTMLInputElement>("Indent")

		expect(field.value).toBe("2")
		fireEvent.click(screen.getByRole("switch", { name: "Wrap text" }))
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		fireEvent.change(field, { target: { value: "3" } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))

		expect(applied).toEqual([{ wrap: true }, { wrap: true, indent: 3 }])
	})
})
