import { describe, expect, it } from "vitest"
import type { SheetFormControl } from "@filen/office/core/sheet"
import { fieldsOf, formatOf, opensFormatOnInsert } from "@/features/spreadsheet/objects/formControls.logic"

// What the Format Control dialog sends for each kind: only what changed, and only fields the kind has.

function control(kind: SheetFormControl["kind"], patch: Partial<SheetFormControl> = {}): SheetFormControl {
	return {
		key: 0,
		stamp: "0:0",
		kind,
		anchor: {
			mode: "twoCell",
			editAs: "twoCell",
			from: { row: 0, col: 0, rowOff: 0, colOff: 0 },
			to: { row: 1, col: 1, rowOff: 0, colOff: 0 }
		},
		text: "Check Box 1",
		link: null,
		range: null,
		min: 0,
		max: 100,
		step: 1,
		page: 10,
		horizontal: false,
		lines: 8,
		multi: false,
		flat: false,
		macro: false,
		group: -1,
		...patch
	}
}

describe("format control fields", () => {
	it("sends a check box's text, link and state, and nothing unchanged", () => {
		const box = control("checkBox")
		const before = fieldsOf(box, 0)

		expect(formatOf(box, before, before)).toEqual({ format: {}, value: null })
		expect(formatOf(box, before, { ...before, text: "Done", link: " $C$1 ", value: "1" })).toEqual({
			format: { text: "Done", link: "$C$1" },
			value: 1
		})
	})

	it("sends a scroll bar's bounds and steps, and refuses a number that does not read", () => {
		const bar = control("scrollBar")
		const before = fieldsOf(bar, 3)

		expect(formatOf(bar, before, { ...before, min: "5", max: "50", step: "2", page: "5" })?.format).toEqual({
			min: 5,
			max: 50,
			step: 2,
			page: 5
		})
		expect(formatOf(bar, before, { ...before, max: "1.5" })).toBeNull()
		expect(formatOf(bar, before, { ...before, value: "" })).toBeNull()
	})

	it("sends a drop-down's range and lines but no text, and ignores what a button lacks", () => {
		const drop = control("dropDown", { text: "" })
		const before = fieldsOf(drop, 0)

		expect(formatOf(drop, before, { ...before, range: "$A$1:$A$9", lines: "4", text: "x" })?.format).toEqual({
			range: "$A$1:$A$9",
			lines: 4
		})

		const button = control("button", { text: "Run" })
		const pressed = fieldsOf(button, 0)

		expect(formatOf(button, pressed, { ...pressed, link: "$A$1", value: "1", text: "Go" })).toEqual({
			format: { text: "Go" },
			value: null
		})
	})

	it("opens Format Control as a control that needs a link is inserted", () => {
		expect(opensFormatOnInsert("dropDown")).toBe(true)
		expect(opensFormatOnInsert("checkBox")).toBe(false)
	})
})
