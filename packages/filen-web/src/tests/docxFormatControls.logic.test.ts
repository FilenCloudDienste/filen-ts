import { describe, expect, it } from "vitest"
import { NO_VALUES } from "@filen/office/core/docx/edit"
import { paragraphCommands, paragraphForm } from "@/features/preview/components/docxEditor.logic"
import {
	DOCX_MAX_HALF_POINTS,
	DOCX_MIN_HALF_POINTS,
	fontMatches,
	fontSizeText,
	listedFont,
	parseFontSize,
	specialIndent,
	typedFont
} from "@/features/preview/components/docxFormatControls.logic"
import { setNumberRegion } from "@/tests/support/numberRegion"

// The Font group's editable boxes: a size typed in points as w:sz half-points within Word's 1 to 1638 pt, and a font
// name typed as a listed font or as itself; and the Paragraph dialog's By field as its special indent changes.

describe("parseFontSize", () => {
	it("takes any size in half-point steps, with either decimal separator", () => {
		expect(parseFontSize("13")).toBe(26)
		expect(parseFontSize("10.5")).toBe(21)
		expect(parseFontSize("10,5")).toBe(21)
		expect(parseFontSize(" 200 ")).toBe(400)
		expect(parseFontSize(".5")).toBeNull()
		expect(parseFontSize("1")).toBe(2)
		expect(parseFontSize("1638")).toBe(3276)
	})

	it("rounds to the nearest half point", () => {
		expect(parseFontSize("10.3")).toBe(21)
		expect(parseFontSize("10.2")).toBe(20)
	})

	it("refuses text that is no size and sizes outside 1 to 1638 pt, without clamping", () => {
		for (const text of ["", " ", "abc", "12pt", "-3", "1e3", "Infinity", "NaN", "1.2.3", "0", "0.5", "1638.5", "5000"]) {
			expect(parseFontSize(text), text).toBeNull()
		}
	})
})

describe("a size as the box shows it", () => {
	it("reads back as the same size in every region's digits", () => {
		for (const locale of ["bn", "fa", "ar-EG", "my-MM", "sat", "dz", "nqo", "ccp", "de", "en"]) {
			for (let size = DOCX_MIN_HALF_POINTS; size <= DOCX_MAX_HALF_POINTS; size++) {
				const text = fontSizeText(size, locale)

				if (parseFontSize(text) !== size) {
					expect.fail(`${locale}: ${text} is not ${String(size)}`)
				}
			}
		}
	})

	it("keeps the region's digits and decimal separator, without grouping", () => {
		expect(fontSizeText(22, "bn")).toBe("\u09e7\u09e7")
		expect(fontSizeText(21, "fa")).toBe("\u06f1\u06f0\u066b\u06f5")
		expect(fontSizeText(21, "de")).toBe("10,5")
		expect(fontSizeText(2400, "en")).toBe("1200")
	})

	it("follows the browser's region by default, still without grouping", () => {
		setNumberRegion("de-DE")

		expect(fontSizeText(21)).toBe("10,5")
		expect(fontSizeText(2400)).toBe("1200")
	})

	it("is read from a keyboard's own digits", () => {
		expect(parseFontSize("\u09e7\u09e8")).toBe(24)
		expect(parseFontSize("\u06f1\u06f0\u066b\u06f5")).toBe(21)
		expect(parseFontSize("\uff11\uff12")).toBe(24)
		expect(parseFontSize("\u09e7\u09e8pt")).toBeNull()
	})
})

describe("specialIndent", () => {
	const none = { special: "none", by: "" } as const

	it("fills an empty By with half an inch once an indent is chosen, keeping a typed one", () => {
		expect(specialIndent("firstLine", none, none, "in")).toEqual({ special: "firstLine", by: "0.5" })
		expect(specialIndent("hanging", none, none, "cm")).toEqual({ special: "hanging", by: "1.27" })
		expect(specialIndent("hanging", { by: "1" }, none, "in")).toEqual({ special: "hanging", by: "1" })
	})

	it("puts By back when the indent is taken back", () => {
		const own = { special: "hanging", by: "0.25" } as const

		expect(specialIndent("none", { by: "0.5" }, none, "in")).toEqual(none)
		expect(specialIndent("none", { by: "1" }, none, "in")).toEqual(none)
		expect(specialIndent("none", own, own, "in")).toEqual({ special: "none", by: "0.25" })
	})

	it("fills nothing for several indents, nor for indents of several widths taken back", () => {
		const several = { special: "", by: "" } as const
		const widths = { special: "hanging", by: "" } as const

		expect(specialIndent("", { by: "0.5" }, several, "in")).toEqual(several)
		expect(specialIndent("hanging", { by: "0.5" }, widths, "in")).toEqual(widths)
		expect(specialIndent("hanging", { by: "" }, widths, "in")).toEqual(widths)
		expect(specialIndent("hanging", { by: "1" }, widths, "in")).toEqual({ special: "hanging", by: "1" })
	})

	it("gives the Paragraph dialog a valid indent at once, and no change when taken back", () => {
		const initial = paragraphForm({ ...NO_VALUES, indent: "mixed" }, "in")
		const chosen = { ...initial, ...specialIndent("firstLine", initial, initial, "in") }

		expect(paragraphCommands(initial, chosen, "in")).toEqual([{ type: "paragraph.indent", firstLine: 720 }])
		expect(paragraphCommands(initial, { ...chosen, ...specialIndent("none", chosen, initial, "in") }, "in")).toEqual([])
	})
})

describe("typed font names", () => {
	const items = [
		{ value: "+body", label: "Calibri (Body)" },
		{ value: "Arial", label: "Arial" },
		{ value: "Calibri Light", label: "Calibri Light" }
	]

	it("applies a listed font by its label in any case, else the name as typed", () => {
		expect(typedFont("calibri (body)", items)).toBe("+body")
		expect(typedFont(" arial ", items)).toBe("Arial")
		expect(typedFont("Comic Sans MS", items)).toBe("Comic Sans MS")
		expect(typedFont("  ", items)).toBeNull()
		expect(listedFont("Calibri", items)).toBeUndefined()
	})

	it("matches a label by the start of any of its words", () => {
		expect(fontMatches("Calibri Light", "cal")).toBe(true)
		expect(fontMatches("Calibri Light", "light")).toBe(true)
		expect(fontMatches("Calibri Light", "ibri")).toBe(false)
		expect(fontMatches("Arial", "")).toBe(true)
	})
})
