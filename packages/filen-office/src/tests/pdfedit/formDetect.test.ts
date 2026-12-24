import { describe, expect, it } from "vitest"
import {
	exportValueProblem,
	fieldNameProblem,
	newFieldName,
	optionsFromLines,
	PDF_FIELD_OPTIONS_MAX,
	type PdfRect
} from "../../core/pdfedit"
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

// A line at y 100 of characters at their own places, in the order a reader gives them: [text, left edge], a negative edge
// running left.
function placed(parts: readonly (readonly [string, number])[]): DetectLine {
	return {
		chars: parts.flatMap(([text, at]) =>
			[...text].map((c, index) => {
				const x = at < 0 ? -at - index * 6 : at + index * 6

				return { c, rect: [x, 90.4, x + 6, 102.4] as PdfRect }
			})
		)
	}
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

	it("keeps the blank, repeated and padded choices a field had when another line is edited", () => {
		const previous = [
			{ value: " ", label: " " },
			{ value: "IL", label: "Springfield" },
			{ value: "MA", label: "Springfield" },
			{ value: "1", label: "Yes " },
			{ value: "0", label: "None" },
			{ value: "0", label: "Never" },
			{ value: "", label: "" }
		]
		const lines = previous.map(option => option.label)

		expect(optionsFromLines(lines.join("\n"), previous)).toEqual(previous)
		// A choice added, with a new blank line and new repeats, and one taken out.
		expect(optionsFromLines([...lines, "Maybe", "", "Springfield", "Yes "].join("\n"), previous)).toEqual([
			...previous,
			{ value: "Maybe", label: "Maybe" }
		])
		expect(optionsFromLines(lines.toSpliced(1, 1).join("\n"), previous)).toEqual([
			previous[0],
			{ value: "IL", label: "Springfield" },
			...previous.slice(3)
		])
		// A typed choice whose value one of the field's choices has is a repeat, wherever it stands.
		expect(optionsFromLines(`IL\n${lines.join("\n")}`, previous)).toEqual(previous)
		expect(optionsFromLines("", previous)).toEqual([])
	})

	it("keeps the export value of every line left alone when a choice of the same label is renamed or removed", () => {
		const [illinois, massachusetts, yes, chicago] = [
			{ value: "IL", label: "Springfield" },
			{ value: "MA", label: "Springfield" },
			{ value: "Y", label: "Yes" },
			{ value: "C", label: "Chicago" }
		]
		const renamed = { value: "Springfield, Illinois", label: "Springfield, Illinois" }

		expect(optionsFromLines("Springfield, Illinois\nSpringfield\nYes", [illinois, massachusetts, yes])).toEqual([
			renamed,
			massachusetts,
			yes
		])
		expect(optionsFromLines("Chicago\nSpringfield", [illinois, chicago, massachusetts])).toEqual([chicago, massachusetts])
		expect(optionsFromLines("Springfield\nChicago", [illinois, chicago, massachusetts])).toEqual([illinois, chicago])
	})

	it("limits the choices added, never the ones a field had", () => {
		const previous = Array.from({ length: PDF_FIELD_OPTIONS_MAX }, (_, index) => ({
			value: `v${String(index)}`,
			label: `Choice ${String(index)}`
		}))
		const lines = previous.map(option => option.label)

		expect(optionsFromLines(["New", ...lines].join("\n"), previous)).toEqual(previous)
		expect(optionsFromLines(["New", "Newer", ...lines.slice(1)].join("\n"), previous)).toEqual([
			{ value: "New", label: "New" },
			...previous.slice(1)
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

	it("names a right-to-left line's fields by the text on their other side, wherever its characters stand in the line", () => {
		const name = "\u0627\u0644\u0627\u0633\u0645"
		const phone = "\u0627\u0644\u0647\u0627\u062a\u0641"
		const blanks = placed([
			["______", 60],
			[" :", 96],
			[name, -300],
			[": ", -270],
			["______", -258],
			[" ", -222],
			[phone, -138]
		])

		expect(detectFormFields(page({ lines: [blanks] }))).toEqual([
			{ kind: "text", rect: [60, 102.4 - 12, 96, 102.4], label: phone },
			{ kind: "text", rect: [228, 102.4 - 12, 264, 102.4], label: name }
		])

		// Lines of their own, the far one first: the nearest names a box.
		const yes = placed([["\u05db\u05df", -186]])
		const no = placed([["\u05dc\u05d0", -106]])
		const boxes: PdfRect[] = [
			[200, 90, 212, 102],
			[120, 90, 132, 102]
		]

		expect(detectFormFields(page({ lines: [no, yes], boxes })).map(field => field.label)).toEqual(["\u05db\u05df", "\u05dc\u05d0"])
	})

	it("names each box character of a right-to-left line by the text on its left", () => {
		// As a browser prints it: the first word 9 points from its box, the box's own blank between them.
		const [agree, no] = ["\u05de\u05e1\u05db\u05d9\u05dd", "\u05dc\u05d0"]
		const row = placed([
			["\u2610", 568],
			[" ", 562],
			[agree, -556],
			[" ", 528.5],
			["\u2610", 522.5],
			[" ", 519],
			[no, -513]
		])

		expect(detectFormFields(page({ lines: [row] })).map(field => field.label)).toEqual([agree, no])
		// A heading right of the boxes, on a page of mostly left-to-right text.
		const titled = placed([
			["\u05de\u05d9\u05df:", -600],
			["\u2610", 568],
			[" ", 562],
			[agree, -556],
			[" ", 526],
			["\u2610", 520],
			[" ", 514],
			[no, -508]
		])

		expect(detectFormFields(page({ lines: [line("Questionnaire", 72, 40), titled] })).map(field => field.label)).toEqual([agree, no])
	})

	it("reads the row for a field with text on both sides, then the page", () => {
		const [name, phone] = ["\u05e9\u05dd", "\u05d8\u05dc\u05e4\u05d5\u05df"]
		const box: PdfRect = [200, 88, 300, 104]
		const both = [placed([["Name", 170]]), placed([[name, -312]])]
		const hebrew = line("\u05d8\u05d5\u05e4\u05e1", 72, 40)
		const labels = (input: Partial<DetectInput>): string[] => detectFormFields(page(input)).map(field => field.label)

		expect(labels({ lines: both, boxes: [box] })).toEqual(["Name"])
		expect(labels({ lines: [...both, hebrew], boxes: [box] })).toEqual([name])
		// Left-to-right labels on a right-to-left form.
		expect(labels({ lines: [hebrew, placed([["Fax", 306]]), placed([[phone, -454]])], boxes: [box, [340, 88, 420, 104]] })).toEqual([
			"Fax",
			phone
		])
		// The colon in a column of its own.
		expect(
			labels({
				lines: [
					placed([
						[":", 306],
						[name, -372]
					])
				],
				boxes: [box]
			})
		).toEqual([name])
		// An item's number is no label for the box after it.
		expect(
			labels({
				lines: [
					line("Languages", 72, 40),
					placed([
						["3.", 180],
						[name, -224]
					])
				],
				boxes: [[200, 90, 212, 102]]
			})
		).toEqual([name])
	})

	it("bounds its work on a right-to-left line of many fields", () => {
		const start = cpuMs()
		const found = detectFormFields(page({ lines: [line("\u05d0 ___".repeat(9_900), 0, 100)], box: [0, 0, 300_000, 842] }))

		expect(cpuMs() - start).toBeLessThan(budget(1_500))
		expect(found).toHaveLength(PDF_DETECT_MAX_PER_PAGE)
		expect(found[0]?.label).toBe("\u05d0")
	})

	it("cleans a label: spaces collapsed, a trailing colon dropped, long text cut at the field's side", () => {
		expect(cleanLabel("  Full   name : ", "end")).toBe("Full name")
		expect(cleanLabel(`${"x".repeat(70)} Name`, "end")).toBe(`${"x".repeat(55)} Name`)
		expect(cleanLabel(`Yes ${"y".repeat(70)}`, "start")).toBe(`Yes ${"y".repeat(56)}`)
	})
})
