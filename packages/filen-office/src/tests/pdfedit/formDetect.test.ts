import { describe, expect, it } from "vitest"
import { exportValueProblem, fieldNameProblem, newFieldName, optionsFromLines, type PdfRect } from "../../core/pdfedit"
import {
	cleanLabel,
	detectFormFields,
	PDF_DETECT_MAX_CHARS,
	PDF_DETECT_MAX_PER_PAGE,
	type DetectInput,
	type DetectLine
} from "../../core/pdfedit/formDetect"
import { budget, cpuMs } from "../timing"

// Form field authoring's plain rules: names, export values and options, and where a flat page asks for fields.

// A line of text at `y` (its baseline) from `x`, each character 6 points wide and 12 tall.
function line(text: string, x: number, y: number): DetectLine {
	return { chars: [...text].map((c, index) => ({ c, rect: [x + index * 6, y - 9.6, x + (index + 1) * 6, y + 2.4] as PdfRect })) }
}

function page(input: Partial<DetectInput>): DetectInput {
	return { box: [0, 0, 595, 842], lines: [], boxes: [], rules: [], verticals: [], existing: [], ...input }
}

describe("field names and values", () => {
	it("numbers new names past the ones taken", () => {
		expect(newFieldName("text", new Set())).toBe("Text1")
		expect(newFieldName("checkbox", new Set(["Check Box1", "Check Box2"]))).toBe("Check Box3")
		expect(newFieldName("radio", new Set())).toBe("Group1")
	})

	it("refuses empty names, periods and the off state", () => {
		expect(fieldNameProblem("  ")).toBe("empty")
		expect(fieldNameProblem("a.b")).toBe("period")
		expect(fieldNameProblem("x".repeat(129))).toBe("tooLong")
		expect(fieldNameProblem("Name")).toBeNull()
		expect(exportValueProblem("Off")).toBe("off")
		expect(exportValueProblem("")).toBe("empty")
		expect(exportValueProblem("Yes")).toBeNull()
	})

	it("reads options one per line, keeping the export values the labels had", () => {
		expect(optionsFromLines("France\n\n Spain \nFrance\r\nItaly", [{ value: "fr", label: "France" }])).toEqual([
			{ value: "fr", label: "France" },
			{ value: "Spain", label: "Spain" },
			{ value: "Italy", label: "Italy" }
		])
	})
})

describe("form field detection", () => {
	it("finds underscores and box characters, named by the text beside them", () => {
		const found = detectFormFields(page({ lines: [line("Name: ________ Date: ______", 72, 100), line("☐ Yes ☐ No", 72, 140)] }))

		expect(found.map(field => [field.kind, field.label])).toEqual([
			["text", "Name"],
			["text", "Date"],
			["checkbox", "Yes"],
			["checkbox", "No"]
		])
		// The underscores' run, its bottom on the line's.
		expect(found[0]?.rect).toEqual([108, 102.4 - 12, 156, 102.4])
	})

	it("turns empty boxes into fields and leaves boxes with text in them", () => {
		const found = detectFormFields(
			page({
				lines: [line("Email", 72, 200), line("Filled in", 150, 250)],
				boxes: [
					[140, 188, 340, 208],
					[140, 238, 340, 258],
					[72, 300, 84, 312],
					// Too tall for a line of text, too big for a check box.
					[72, 400, 300, 600]
				]
			})
		)

		expect(found).toEqual([
			{ kind: "text", rect: [141, 189, 339, 207], label: "Email" },
			{ kind: "checkbox", rect: [72, 300, 84, 312], label: "" }
		])
	})

	it("puts a field over a blank rule, never over an underline or a table's grid", () => {
		const found = detectFormFields(
			page({
				lines: [line("Signature", 72, 300), line("Heading", 72, 398)],
				rules: [
					{ x0: 150, x1: 350, y: 302 },
					// Under "Heading".
					{ x0: 72, x1: 200, y: 400 },
					// A grid's row.
					{ x0: 72, x1: 372, y: 500 }
				],
				verticals: [{ x: 222, y0: 480, y1: 520 }]
			})
		)

		expect(found).toEqual([{ kind: "text", rect: [150, 284, 350, 301.5], label: "Signature" }])
	})

	it("leaves out what overlaps a field the page has, or another found before, and stops at the cap", () => {
		const lines = [line("A: ______", 72, 100), line("B: ______", 72, 140)]

		expect(detectFormFields(page({ lines, existing: [[90, 85, 130, 105]] })).map(field => field.label)).toEqual(["B"])
		expect(detectFormFields(page({ lines, rules: [{ x0: 90, x1: 126, y: 102 }] })).map(field => field.label)).toEqual(["A", "B"])

		const many = Array.from({ length: 300 }, (_, index) => line("____ ____", 10, 20 + index * 2.6))

		expect(detectFormFields(page({ lines: many, box: [0, 0, 5000, 5000] })).length).toBeLessThanOrEqual(PDF_DETECT_MAX_PER_PAGE)
	})

	it("bounds its work on a page of many rules under much text", () => {
		// Every rule spans the page under all the text: a scan of every character for every rule took seconds.
		const lines = Array.from({ length: 2_000 }, (_, index) => line("x".repeat(50), 10, 20 + (index % 700)))
		const rules = Array.from({ length: 20_000 }, (_, index) => ({ x0: 0, x1: 590, y: 760 + (index % 80) }))
		const boxes = Array.from({ length: 5_000 }, (_, index): PdfRect => [10, 20 + (index % 700), 300, 40 + (index % 700)])
		const start = cpuMs()
		const found = detectFormFields(page({ lines, rules, boxes }))

		expect(cpuMs() - start).toBeLessThan(budget(1_500))
		expect(found.length).toBeLessThanOrEqual(PDF_DETECT_MAX_PER_PAGE)
	})

	it("reads no fields from a page of more characters than a form has", () => {
		const prose = Array.from({ length: Math.ceil(PDF_DETECT_MAX_CHARS / 60) + 1 }, (_, index) => line("x".repeat(60), 10, 20 + index))

		expect(detectFormFields(page({ lines: [line("Name: ________", 72, 100)] }))).toHaveLength(1)
		expect(detectFormFields(page({ lines: [line("Name: ________", 72, 100), ...prose] }))).toEqual([])
	})

	it("cleans a label: spaces collapsed, a trailing colon dropped, long text cut at the field's side", () => {
		expect(cleanLabel("  Full   name : ", "end")).toBe("Full name")
		expect(cleanLabel(`${"x".repeat(70)} Name`, "end")).toBe(`${"x".repeat(55)} Name`)
		expect(cleanLabel(`Yes ${"y".repeat(70)}`, "start")).toBe(`Yes ${"y".repeat(56)}`)
	})
})
