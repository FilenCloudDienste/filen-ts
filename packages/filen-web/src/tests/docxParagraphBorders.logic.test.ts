import { describe, expect, it } from "vitest"
import { NO_VALUES, type DocxParagraphBorderSide } from "@filen/office/core/docx/edit"
import { bordersCommand, bordersPresets, bordersShown } from "@/features/preview/components/docxParagraphBorders.logic"

const NONE = { top: false, start: false, bottom: false, end: false, between: false }
const LINE = { style: "single", size: 4, color: "auto", space: 1 }
const SIDE = { style: "single", size: 4, color: "auto", space: 4 }

describe("paragraph borders menu", () => {
	it("switches a side on, and off where every paragraph has it", () => {
		expect(bordersCommand("bottom", NONE)).toEqual({ type: "paragraph.borders", bottom: LINE })
		expect(bordersCommand("start", NONE)).toEqual({ type: "paragraph.borders", start: SIDE })
		expect(bordersCommand("bottom", { ...NONE, bottom: true })).toEqual({ type: "paragraph.borders", bottom: null })
		// Paragraphs that differ get the side.
		expect(bordersCommand("between", undefined)).toEqual({ type: "paragraph.borders", between: LINE })
	})

	it("sets the box, every side or none", () => {
		expect(bordersCommand("outside", NONE)).toEqual({ type: "paragraph.borders", top: LINE, start: SIDE, bottom: LINE, end: SIDE })
		expect(bordersCommand("all", NONE)).toEqual({
			type: "paragraph.borders",
			bottom: LINE,
			top: LINE,
			start: SIDE,
			end: SIDE,
			between: LINE
		})
		expect(bordersCommand("none", { ...NONE, top: true })).toEqual({
			type: "paragraph.borders",
			bottom: null,
			top: null,
			start: null,
			end: null,
			between: null
		})
	})

	it("leaves the line between out where the document's format holds none", () => {
		const outer: readonly DocxParagraphBorderSide[] = ["top", "start", "bottom", "end"]

		expect(bordersPresets(undefined).map(({ preset }) => preset)).toContain("between")
		expect(bordersPresets(outer).map(({ preset }) => preset)).toEqual(["bottom", "top", "start", "end", "none", "all", "outside"])
		expect(bordersCommand("all", NONE, outer)).toEqual({ type: "paragraph.borders", bottom: LINE, top: LINE, start: SIDE, end: SIDE })
		// None still takes one away (pasted from a document that holds it).
		expect(bordersCommand("none", NONE, outer)).toEqual(bordersCommand("none", NONE))
	})

	it("reads the shown sides only while the paragraphs agree", () => {
		expect(bordersShown(undefined)).toBeUndefined()
		expect(bordersShown(NO_VALUES)).toBeUndefined()
		expect(bordersShown({ ...NO_VALUES, borders: "mixed" })).toBeUndefined()
		expect(bordersShown({ ...NO_VALUES, borders: NONE })).toBe(NONE)
	})
})
