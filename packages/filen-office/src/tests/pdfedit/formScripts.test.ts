import { deflateSync } from "node:zlib"
import { afterEach, describe, expect, it } from "vitest"
import * as mupdf from "mupdf"
import {
	calculateValues,
	commitFieldValue,
	formatDate,
	formatFieldValue,
	makeNumber,
	parseDate,
	parseFieldScript,
	type PdfFieldScript
} from "../../core/pdfedit/formScripts"
import { PDF_UNSIGNED } from "../../core/pdfedit/signaturePolicy"
import { FORM_COMMANDS, FORM_VALUE_INVALID } from "../../dom/pdfedit/commands/forms"
import type { PdfCommandContext } from "../../dom/pdfedit/commands/types"
import { PdfEngineRefusal } from "../../dom/pdfedit/context"
import { lazyPages } from "../../dom/pdfedit/fields"
import { moveFormField, updateFormField } from "../../dom/pdfedit/formDesign"
import {
	hasFormScripts,
	PdfFieldError,
	readPageFields,
	recalculateForm,
	resetForm,
	setFieldValue,
	type PdfFormField
} from "../../dom/pdfedit/fillSign"

// The standard Acrobat form helpers done without a script engine: the helper calls read as data, and over real MuPDF
// a committed value checked, its appearance formatted while /V keeps the value, and the calculation order run.

function script(source: string, trigger: "C" | "F" | "K" | "V"): PdfFieldScript {
	const parsed = parseFieldScript(source, trigger)

	if (parsed === null) throw new Error(`not a helper call: ${source}`)

	return parsed
}

describe("parseFieldScript", () => {
	it("reads the helper calls Acrobat writes", () => {
		expect(parseFieldScript('AFSimple_Calculate("SUM", new Array ("a", "b"));', "C")).toEqual({
			kind: "calculate",
			op: "SUM",
			fields: ["a", "b"]
		})
		expect(parseFieldScript("AFSimple_Calculate('AVG', 'a, b.c')", "C")).toEqual({ kind: "calculate", op: "AVG", fields: ["a", "b.c"] })
		expect(parseFieldScript('AFSimple_Calculate("MAX", ["x"])', "C")).toEqual({ kind: "calculate", op: "MAX", fields: ["x"] })
		expect(parseFieldScript('AFNumber_Format(2, 0, 0, 0, "\\u20ac", false);', "F")).toEqual({
			kind: "number",
			decimals: 2,
			separators: 0,
			negative: 0,
			currency: "€",
			prepend: false
		})
		expect(parseFieldScript('AFNumber_Keystroke(2, 2, 0, 0, "", true);', "K")).toMatchObject({ kind: "number", separators: 2 })
		expect(parseFieldScript("AFPercent_Format(1, 0);", "F")).toEqual({ kind: "percent", decimals: 1, separators: 0, prepend: false })
		expect(parseFieldScript('AFDate_FormatEx("dd.mm.yyyy");', "F")).toEqual({ kind: "date", format: "dd.mm.yyyy" })
		expect(parseFieldScript("AFDate_Keystroke(2);", "K")).toEqual({ kind: "date", format: "mm/dd/yy" })
		expect(parseFieldScript("AFSpecial_Format(2);", "F")).toEqual({ kind: "special", style: 2 })
		expect(parseFieldScript("AFRange_Validate(true, 0, true, 100);", "V")).toEqual({ kind: "range", min: 0, max: 100 })
		expect(parseFieldScript("AFRange_Validate(false, 0, true, -5.5);", "V")).toEqual({ kind: "range", min: null, max: -5.5 })
	})

	it("leaves every other script unrun", () => {
		for (const [source, trigger] of [
			['event.value = this.getField("a").value;', "C"],
			['AFSimple_Calculate("SUM", new Array("a")); app.alert(1);', "C"],
			['AFSimple_Calculate("SUM", new Array(x));', "C"],
			['AFSimple_Calculate("POW", new Array("a"));', "C"],
			['AFNumber_Format(2, 0, 0, 0, "", true);', "C"],
			["AFRange_Validate(true, 0, true, 100);", "F"],
			["AFSpecial_Format(4);", "F"],
			["AFNumber_Format(-1, 0, 0, 0);", "F"],
			["AFDate_FormatEx(app.x);", "F"],
			[`AFSimple_Calculate("SUM", "${"a,".repeat(5000)}");`, "C"]
		] as const)
			expect(parseFieldScript(source, trigger)).toBeNull()
	})
})

describe("values", () => {
	it("reads numbers strictly", () => {
		expect(makeNumber(" 12.5 ")).toBe(12.5)
		expect(makeNumber("12,5")).toBe(12.5)
		expect(makeNumber("-.5")).toBe(-0.5)
		expect(makeNumber("")).toBeNull()
		expect(makeNumber("1,234.50")).toBeNull()
		expect(makeNumber("12abc")).toBeNull()
	})

	it("calculates as AFSimple_Calculate does", () => {
		expect(calculateValues("SUM", ["1.1", "2.2", "", "x"])).toBe("3.3")
		expect(calculateValues("AVG", ["1", "2"])).toBe("1.5")
		expect(calculateValues("PRD", ["2", "3"])).toBe("6")
		expect(calculateValues("MIN", ["4", "-2"])).toBe("-2")
		expect(calculateValues("MAX", ["4", "-2"])).toBe("4")
		expect(calculateValues("SUM", [])).toBe("0")
		expect(calculateValues("PRD", [])).toBe("1")
	})

	it("formats numbers, currency and percentages", () => {
		const money = script('AFNumber_Format(2, 0, 0, 0, "$", true);', "F")

		expect(formatFieldValue(money, "1234.5")).toBe("$1,234.50")
		expect(formatFieldValue(money, "-3")).toBe("-$3.00")
		expect(formatFieldValue(money, "")).toBe("")
		expect(formatFieldValue(money, "n/a")).toBe("n/a")
		expect(formatFieldValue(script('AFNumber_Format(2, 2, 2, 0, " EUR", false);', "F"), "-1234567.891")).toBe("(1.234.567,89 EUR)")
		expect(formatFieldValue(script('AFNumber_Format(0, 4, 0, 0, "", true);', "F"), "1234567")).toBe("1'234'567")
		expect(formatFieldValue(script('AFNumber_Format(1, 1, 0, 0, "", true);', "F"), "1234.56")).toBe("1234.6")
		expect(formatFieldValue(script("AFPercent_Format(1, 0);", "F"), "0.256")).toBe("25.6%")
	})

	it("formats special numbers", () => {
		expect(formatFieldValue(script("AFSpecial_Format(0);", "F"), "12345")).toBe("12345")
		expect(formatFieldValue(script("AFSpecial_Format(1);", "F"), "123456789")).toBe("12345-6789")
		expect(formatFieldValue(script("AFSpecial_Format(2);", "F"), "5551234567")).toBe("(555) 123-4567")
		expect(formatFieldValue(script("AFSpecial_Format(2);", "F"), "5551234")).toBe("555-1234")
		expect(formatFieldValue(script("AFSpecial_Format(3);", "F"), "123 45 6789")).toBe("123-45-6789")
	})

	it("shows a value a special format is not for as it is", () => {
		for (const [style, value] of [
			[0, "12345-6789"],
			[0, "K1A 0B1"],
			[1, "12345"],
			[2, "+1 555 123 4567"],
			[2, "+49 30 12345678"],
			[2, "555-123-4567 ext. 12"],
			[3, "12-3456789 A"]
		] as const)
			expect(formatFieldValue(script(`AFSpecial_Format(${String(style)});`, "F"), value)).toBe(value)
	})

	it("reads and writes dates", () => {
		expect(parseDate("3/15/24", "mm/dd/yyyy")).toEqual({ year: 2024, month: 3, day: 15, hour: 0, minute: 0, second: 0 })
		expect(parseDate("15.03.1999", "dd.mm.yyyy")).toMatchObject({ year: 1999, month: 3, day: 15 })
		expect(parseDate("2024-03-15", "dd/mm/yyyy")).toMatchObject({ year: 2024, month: 3, day: 15 })
		expect(parseDate("March 5 2020", "mm/dd/yyyy")).toMatchObject({ year: 2020, month: 3, day: 5 })
		expect(parseDate("3/15", "m/d/yy", 2030)).toMatchObject({ year: 2030, month: 3, day: 15 })
		expect(parseDate("2/30/2024", "m/d/yyyy")).toBeNull()
		expect(parseDate("tomorrow", "m/d/yyyy")).toBeNull()
		expect(parseDate("1/2/2024 1:05 pm", "m/d/yy h:MM tt")).toMatchObject({ hour: 13, minute: 5 })

		const date = { year: 2024, month: 3, day: 5, hour: 13, minute: 7, second: 9 }

		expect(formatDate(date, "dddd, mmmm d, yyyy")).toBe("Tuesday, March 5, 2024")
		expect(formatDate(date, "ddd dd-mmm-yy")).toBe("Tue 05-Mar-24")
		expect(formatDate(date, "h:MM:ss tt \\a\\t HH")).toBe("1:07:09 pm at 13")
		expect(formatFieldValue(script('AFDate_FormatEx("dd.mm.yyyy");', "F"), "2024/3/5")).toBe("05.03.2024")
		// Not a date in the format's order: read month-day-year.
		expect(formatFieldValue(script('AFDate_FormatEx("yyyy-mm-dd");', "F"), "12/31/2023")).toBe("2023-12-31")
		expect(formatFieldValue(script('AFDate_FormatEx("yyyy-mm-dd");', "F"), "soon")).toBe("soon")
	})

	it("checks a committed value against the keystroke and validate actions", () => {
		const number = script('AFNumber_Keystroke(2, 0, 0, 0, "", true);', "K")
		const comma = script('AFNumber_Keystroke(2, 2, 0, 0, "", true);', "K")
		const range = script("AFRange_Validate(true, 0, true, 100);", "V")

		expect(commitFieldValue(number, null, " 12.5 ")).toBe("12.5")
		expect(commitFieldValue(number, null, "12,5")).toBeNull()
		expect(commitFieldValue(number, null, "abc")).toBeNull()
		expect(commitFieldValue(number, null, "")).toBe("")
		expect(commitFieldValue(comma, null, "12,5")).toBe("12.5")
		// The stored value corrected keeps its point; one that groups thousands in this style is refused.
		expect(commitFieldValue(comma, null, "12.55")).toBe("12.55")
		expect(commitFieldValue(comma, null, "-0.125")).toBe("-0.125")
		expect(commitFieldValue(comma, null, ".5")).toBe("0.5")
		expect(commitFieldValue(comma, null, "1.234")).toBeNull()
		expect(commitFieldValue(comma, null, "-123.456")).toBeNull()
		expect(commitFieldValue(comma, null, "1.234,5")).toBeNull()
		expect(commitFieldValue(script('AFNumber_Keystroke(3, 3, 0, 0, "", true);', "K"), null, "1.234")).toBe("1.234")
		expect(commitFieldValue(script("AFPercent_Keystroke(2, 3);", "K"), null, "0.25")).toBe("0.25")
		expect(commitFieldValue(number, range, "100")).toBe("100")
		expect(commitFieldValue(number, range, "100.01")).toBeNull()
		expect(commitFieldValue(null, range, "-1")).toBeNull()
		expect(commitFieldValue(null, range, "text")).toBe("text")
		expect(commitFieldValue(script('AFDate_KeystrokeEx("mm/dd/yyyy");', "K"), null, "13/40/2024")).toBeNull()
		expect(commitFieldValue(script("AFSpecial_Keystroke(2);", "K"), null, "(555) 123-4567")).toBe("(555) 123-4567")
		expect(commitFieldValue(script("AFSpecial_Keystroke(0);", "K"), null, "1234")).toBeNull()
	})
})

// A one-page form built with MuPDF's object API: text fields with helper actions and a calculation order.
const open: mupdf.PDFDocument[] = []

afterEach(() => {
	for (const document of open.splice(0)) document.destroy()
})

interface Built {
	readonly document: mupdf.PDFDocument
	// The page objects, in order.
	readonly pages: readonly mupdf.PDFObject[]
	field(
		rect: readonly number[],
		entries: Record<string, unknown>,
		actions?: Partial<Record<"C" | "F" | "K" | "V", string>>,
		pageIndex?: number
	): mupdf.PDFObject
	order(...fields: mupdf.PDFObject[]): void
}

function build(pageCount = 1): Built {
	const document = new mupdf.PDFDocument()
	const font = document.addSimpleFont(new mupdf.Font("Helvetica"))
	const resources = document.addObject({ Font: { Helv: font } })

	for (let index = 0; index < pageCount; index++) document.insertPage(-1, document.addPage([0, 0, 595, 842], 0, resources, ""))

	document.disableJS()
	open.push(document)

	const pages = Array.from({ length: pageCount }, (_, index) => document.findPage(index))
	const annots = pages.map(page => {
		const array = document.newArray()

		page.put("Annots", array)

		return array
	})
	const fields = document.newArray()
	const acroForm = document.addObject({ DA: "(/Helv 0 Tf 0 g)" })

	acroForm.put("Fields", fields)
	acroForm.put("DR", document.newDictionary())
	acroForm.get("DR").put("Font", document.newDictionary())
	acroForm.get("DR").get("Font").put("Helv", font)
	document.getTrailer().get("Root").put("AcroForm", acroForm)

	return {
		document,
		pages,
		field: (rect, entries, actions, pageIndex = 0) => {
			const object = document.addObject({ Type: "Annot", Subtype: "Widget", FT: "Tx", F: 4, DA: "(/Helv 11 Tf 0 g)", ...entries })

			object.put("Rect", [...rect])
			object.put("P", pages[pageIndex] ?? document.newNull())

			if (actions !== undefined) {
				const dictionary = document.newDictionary()

				for (const [trigger, code] of Object.entries(actions))
					dictionary.put(trigger, document.addObject({ S: "JavaScript", JS: document.newString(code) }))

				object.put("AA", dictionary)
			}

			annots[pageIndex]?.push(object)
			fields.push(object)

			return object
		},
		order: (...entries) => {
			const array = document.newArray()

			for (const entry of entries) array.push(entry)

			acroForm.put("CO", array)
		}
	}
}

function fieldNamed(document: mupdf.PDFDocument, name: string, page = 0): PdfFormField {
	const found = readPageFields(document.loadPage(page), page).find(item => item.name === name)

	if (found === undefined) throw new Error(`no field ${name}`)

	return found
}

function setText(document: mupdf.PDFDocument, name: string, text: string): number[] {
	const target = fieldNamed(document, name)

	return setFieldValue(document, document.loadPage(0), 0, target.widget, { kind: "text", text })
}

// The text a widget's normal appearance draws.
function drawn(document: mupdf.PDFDocument, name: string, page = 0): string {
	const widget = document
		.loadPage(page)
		.getWidgets()
		.find(item => item.getName() === name)
	const normal = widget?.getObject().get("AP", "N")

	if (normal === undefined || !normal.isStream()) return ""

	return [
		...normal
			.readStream()
			.asString()
			.matchAll(/\((.*?)\)\s*Tj/gu)
	]
		.map(match => match[1])
		.join("")
}

describe("form scripts over MuPDF", () => {
	it("stores the value, draws the formatted text and recalculates the order", () => {
		const { document, field, order } = build()

		field(
			[72, 740, 200, 760],
			{ T: "(a)" },
			{ K: 'AFNumber_Keystroke(2, 0, 0, 0, "", true);', F: 'AFNumber_Format(2, 0, 0, 0, "$", true);' }
		)
		field([72, 700, 200, 720], { T: "(b)" })

		const total = field(
			[72, 660, 200, 680],
			{ T: "(total)", Ff: 1 },
			{ C: 'AFSimple_Calculate("SUM", new Array("a", "b"));', F: 'AFNumber_Format(2, 0, 0, 0, "$", true);' }
		)

		order(total)

		expect(hasFormScripts(document)).toBe(false)
		expect(setText(document, "a", "1234.5")).toEqual([0])
		expect(fieldNamed(document, "a").value).toBe("1234.5")
		expect(drawn(document, "a")).toBe("$1,234.50")
		expect(recalculateForm(document)).toEqual([0])
		expect(fieldNamed(document, "total").value).toBe("1234.5")
		expect(drawn(document, "total")).toBe("$1,234.50")

		setText(document, "b", "0.5")
		recalculateForm(document)
		expect(fieldNamed(document, "total").value).toBe("1235")
		expect(drawn(document, "total")).toBe("$1,235.00")
		// Nothing changed: no page is drawn again.
		expect(recalculateForm(document)).toEqual([])
		// A field a signature locks keeps its value.
		setText(document, "b", "1")
		expect(recalculateForm(document, undefined, name => name !== "total")).toEqual([])
		expect(fieldNamed(document, "total").value).toBe("1235")

		// The value and the formatted appearance survive a save.
		const again = new mupdf.PDFDocument(document.saveToBuffer("").asUint8Array().slice())

		open.push(again)
		expect(fieldNamed(again, "a").value).toBe("1234.5")
		expect(drawn(again, "a")).toBe("$1,234.50")
	})

	it("refuses what the keystroke or validate action refuses, changing nothing", () => {
		const { document, field } = build()

		field(
			[72, 740, 200, 760],
			{ T: "(age)", V: "(30)" },
			{ K: 'AFNumber_Keystroke(0, 0, 0, 0, "", true);', V: "AFRange_Validate(true, 0, true, 120);" }
		)

		for (const text of ["thirty", "121", "-1"]) {
			expect(() => setText(document, "age", text)).toThrow(PdfFieldError)

			try {
				setText(document, "age", text)
			} catch (error) {
				expect(error instanceof PdfFieldError ? error.reason : null).toBe("invalid")
			}
		}

		expect(fieldNamed(document, "age").value).toBe("30")
		setText(document, "age", "45")
		expect(fieldNamed(document, "age").value).toBe("45")
	})

	it("sums every field under a parent name and recalculates after a reset", () => {
		const { document, field, order } = build()
		const parent = document.addObject({ T: "(item)", FT: "Tx" })
		const kids = document.newArray()

		for (const [index, top] of [740, 700].entries()) {
			const kid = field([72, top, 200, top + 20], { T: `(${String(index)})`, DV: "(2)", V: "(2)" })

			kid.put("Parent", parent)
			kids.push(kid)
		}

		parent.put("Kids", kids)

		const fields = document.getTrailer().get("Root", "AcroForm", "Fields")

		fields.delete(0)
		fields.delete(0)
		fields.push(parent)

		const sum = field([72, 600, 200, 620], { T: "(sum)" }, { C: 'AFSimple_Calculate("SUM", "item");' })

		order(sum)
		recalculateForm(document)
		expect(fieldNamed(document, "sum").value).toBe("4")

		setText(document, "item.0", "10")
		recalculateForm(document)
		expect(fieldNamed(document, "sum").value).toBe("12")

		resetForm(document)
		recalculateForm(document)
		expect(fieldNamed(document, "item.0").value).toBe("2")
		expect(fieldNamed(document, "sum").value).toBe("4")
	})

	it("draws a reset field's default value formatted", () => {
		const { document, field } = build()

		field([72, 740, 200, 760], { T: "(when)", DV: "(5.3.24)" }, { F: 'AFDate_FormatEx("dd.mm.yyyy");' })
		setText(document, "when", "2023-12-31")
		expect(drawn(document, "when")).toBe("31.12.2023")
		resetForm(document)
		expect(fieldNamed(document, "when").value).toBe("5.3.24")
		expect(drawn(document, "when")).toBe("05.03.2024")
	})

	it("keeps the scripts notice for scripts that are not helper calls", () => {
		const { document, field } = build()

		field([72, 740, 200, 760], { T: "(x)" }, { C: 'event.value = this.getField("a").value * 2;' })
		expect(hasFormScripts(document)).toBe(true)
	})
})

const MONEY = 'AFNumber_Format(2, 0, 0, 0, "$", true);'

describe("widgets found without a usable /P", () => {
	it("draws the edited widget whatever its /P names", () => {
		const { document, field, pages } = build(2)
		const a = field([72, 740, 200, 760], { T: "(a)" }, { F: MONEY })

		// /P names the other page, then an object that is not a page.
		a.put("P", pages[1] ?? document.newNull())
		expect(setText(document, "a", "1234.5")).toEqual([0])
		expect(fieldNamed(document, "a").value).toBe("1234.5")
		expect(drawn(document, "a")).toBe("$1,234.50")

		a.put("P", document.addObject({ Type: "Foo" }))
		expect(setText(document, "a", "7")).toEqual([0])
		expect(fieldNamed(document, "a").value).toBe("7")
		expect(drawn(document, "a")).toBe("$7.00")
	})

	it("recalculates, reformats and resets fields whose widgets have no /P", () => {
		const { document, field, order } = build(2)

		field([72, 740, 200, 760], { T: "(a)" })

		const total = field([72, 660, 200, 680], { T: "(total)" }, { C: 'AFSimple_Calculate("SUM", new Array("a"));', F: MONEY }, 1)
		const when = field([72, 600, 200, 620], { T: "(when)", DV: "(5.3.24)" }, { F: 'AFDate_FormatEx("dd.mm.yyyy");' }, 1)

		total.delete("P")
		when.delete("P")
		order(total)
		setText(document, "a", "2.5")
		expect(recalculateForm(document)).toEqual([1])
		expect(fieldNamed(document, "total", 1).value).toBe("2.5")
		expect(drawn(document, "total", 1)).toBe("$2.50")

		expect(resetForm(document)).toEqual([0, 1])
		expect(fieldNamed(document, "when", 1).value).toBe("5.3.24")
		expect(drawn(document, "when", 1)).toBe("05.03.2024")
	})
})

describe("form design keeps the formatted appearance", () => {
	it("draws a changed or moved field in its format action's text", () => {
		const { document, field } = build()

		field([72, 740, 200, 760], { T: "(a)" }, { F: MONEY })
		setText(document, "a", "1234.5")

		const page = document.loadPage(0)
		const widget = fieldNamed(document, "a").widget

		expect(updateFormField(document, page, 0, widget, { tooltip: "Amount" })).toEqual([0])
		expect(drawn(document, "a")).toBe("$1,234.50")
		expect(fieldNamed(document, "a").value).toBe("1234.5")

		moveFormField(document, page, widget, [72, 700, 220, 724])
		expect(drawn(document, "a")).toBe("$1,234.50")
		expect(fieldNamed(document, "a").value).toBe("1234.5")
	})
})

describe("script streams", () => {
	function streamAction(document: mupdf.PDFDocument, bytes: Uint8Array, filter: unknown): mupdf.PDFObject {
		return document.addObject({
			S: "JavaScript",
			JS: document.addRawStream(bytes, filter === null ? {} : { Filter: filter })
		})
	}

	function withFormat(build: Built, action: mupdf.PDFObject): void {
		const object = build.field([72, 740, 200, 760], { T: "(a)" })
		const actions = build.document.newDictionary()

		actions.put("F", action)
		object.put("AA", actions)
	}

	it("reads an unfiltered or deflated helper call", () => {
		for (const [bytes, filter] of [
			[new TextEncoder().encode(MONEY), null],
			[deflateSync(MONEY), "FlateDecode"],
			[deflateSync(MONEY), ["FlateDecode"]]
		] as const) {
			const built = build()

			withFormat(built, streamAction(built.document, bytes, filter))
			expect(hasFormScripts(built.document)).toBe(false)
			setText(built.document, "a", "3")
			expect(drawn(built.document, "a")).toBe("$3.00")
		}
	})

	it("never decodes a filter chain or past the size bound", () => {
		for (const [bytes, filter] of [
			// Two filters: never decoded.
			[deflateSync(deflateSync(MONEY)), ["FlateDecode", "FlateDecode"]],
			// A small stream inflating past the bound.
			[deflateSync(MONEY + " ".repeat(1_000_000)), "FlateDecode"],
			[deflateSync(MONEY), "LZWDecode"]
		] as const) {
			const built = build()

			withFormat(built, streamAction(built.document, bytes, filter))
			expect(hasFormScripts(built.document)).toBe(true)
			setText(built.document, "a", "3")
			expect(drawn(built.document, "a")).toBe("3")
		}

		const built = build()

		built.field([72, 740, 200, 760], { T: "(a)" }, { F: MONEY + " ".repeat(20_000) })
		expect(hasFormScripts(built.document)).toBe(true)
	})

	it("reads a calculation order naming one field many times once per change", () => {
		const { document, field, order } = build()

		field([72, 740, 200, 760], { T: "(a)" })

		const total = field([72, 660, 200, 680], { T: "(total)" })
		const actions = document.newDictionary()

		actions.put("C", streamAction(document, deflateSync('AFSimple_Calculate("SUM", new Array("a"));'), "FlateDecode"))
		total.put("AA", actions)
		order(...Array.from({ length: 10_000 }, () => total))
		setText(document, "a", "4")
		expect(recalculateForm(document)).toEqual([0])
		expect(fieldNamed(document, "total").value).toBe("4")
	})

	it("reads a field the same recalculation wrote", () => {
		const { document, field, order } = build()

		field([72, 740, 200, 760], { T: "(a)", V: "(2)" })

		const total = field([72, 700, 200, 720], { T: "(total)" }, { C: 'AFSimple_Calculate("SUM", "a");' })
		const double = field([72, 660, 200, 680], { T: "(double)" }, { C: 'AFSimple_Calculate("SUM", "total, total");' })

		order(total, total, double)
		expect(recalculateForm(document)).toEqual([0])
		expect(fieldNamed(document, "total").value).toBe("2")
		expect(fieldNamed(document, "double").value).toBe("4")
		expect(recalculateForm(document)).toEqual([])
	})

	it("checks every action sharing a script stream on its own", () => {
		for (const chainedFirst of [false, true]) {
			const built = build()
			const { document } = built
			const stream = document.addRawStream(new TextEncoder().encode(MONEY), {})
			const plain = document.addObject({ S: "JavaScript", JS: stream })
			const chained = document.addObject({
				S: "JavaScript",
				JS: stream,
				Next: document.addObject({ S: "JavaScript", JS: "(x = 1;)" })
			})
			const fields: Array<[string, mupdf.PDFObject]> = chainedFirst
				? [
						["b", chained],
						["a", plain]
					]
				: [
						["a", plain],
						["b", chained]
					]

			for (const [fieldName, action] of fields) {
				const object = built.field([72, fieldName === "a" ? 740 : 700, 200, fieldName === "a" ? 760 : 720], { T: `(${fieldName})` })
				const actions = document.newDictionary()

				actions.put("F", action)
				object.put("AA", actions)
			}

			// The chained action is never a helper call, whichever is read first; the plain one always is.
			expect(hasFormScripts(document)).toBe(true)
			setText(document, "a", "3")
			setText(document, "b", "3")
			expect(drawn(document, "a")).toBe("$3.00")
			expect(drawn(document, "b")).toBe("3")
		}
	})

	it("reads the names of a calculation order in bounded work", () => {
		const { document, field, order } = build()

		for (let index = 0; index < 300; index++) field([72, 740, 80, 748], { T: `(f${String(index)})`, V: "(1)" })

		const parent = document.addObject({ T: "(i)", FT: "Tx" })
		const kids = document.newArray()

		for (let index = 0; index < 600; index++) {
			const kid = field([72, 600, 80, 608], { T: `(${String(index)})`, V: "(1)" })

			kid.put("Parent", parent)
			kids.push(kid)
		}

		parent.put("Kids", kids)

		const fields = document.getTrailer().get("Root", "AcroForm", "Fields")

		while (fields.length > 300) fields.delete(300)
		fields.push(parent)

		// Two thousand names matching no field, the order naming the field ten thousand times.
		const missing = field([72, 500, 200, 520], { T: "(missing)" }, { C: `AFSimple_Calculate("SUM", "${"m,".repeat(2000)}");` })
		// Six hundred fields read 1,700 times: past the bound, so left as it is.
		const huge = field([72, 460, 200, 480], { T: "(huge)", V: "(7)" }, { C: `AFSimple_Calculate("SUM", "${"i,".repeat(1700)}");` })
		const sum = field([72, 420, 200, 440], { T: "(sum)" }, { C: 'AFSimple_Calculate("SUM", "i, f0");' })

		order(...Array.from({ length: 9_998 }, () => missing), sum, huge)

		// The order cannot always be recalculated whole: the notice says some fields may not update.
		expect(hasFormScripts(document)).toBe(true)
		expect(recalculateForm(document)).toEqual([0])
		expect(fieldNamed(document, "missing").value).toBe("0")
		expect(fieldNamed(document, "sum").value).toBe("601")
		expect(fieldNamed(document, "huge").value).toBe("7")
	})

	it("calculates a field the order names many times once per recalculation", () => {
		const { document, field, pages, order } = build()

		field([72, 740, 200, 760], { T: "(b)", V: "(1)" })

		const actions = document.newDictionary()

		actions.put("C", document.addObject({ S: "JavaScript", JS: document.newString('AFSimple_Calculate("SUM", "a, b");') }))

		const self = document.addObject({ T: "(a)", FT: "Tx", AA: actions })
		const kids = document.newArray()
		const annots = pages[0]?.get("Annots")

		for (let index = 0; index < 100; index++) {
			const kid = document.addObject({ Type: "Annot", Subtype: "Widget", F: 4, DA: "(/Helv 11 Tf 0 g)", Parent: self })

			kid.put("Rect", [72, 600, 80, 608])
			kid.put("P", pages[0] ?? document.newNull())
			kids.push(kid)
			annots?.push(kid)
		}

		self.put("Kids", kids)
		document.getTrailer().get("Root", "AcroForm", "Fields").push(self)
		order(...Array.from({ length: 10_000 }, () => self))

		expect(hasFormScripts(document)).toBe(false)
		// Refers to itself: each recalculation adds b once, however often the order names it.
		expect(recalculateForm(document)).toEqual([0])
		expect(fieldNamed(document, "a").value).toBe("1")
		expect(recalculateForm(document)).toEqual([0])
		expect(fieldNamed(document, "a").value).toBe("2")
	})

	it("keeps the scripts notice for a calculation order longer than walked", () => {
		const { document, field, order } = build()
		const total = field([72, 700, 200, 720], { T: "(total)" }, { C: 'AFSimple_Calculate("SUM", "total");' })

		order(...Array.from({ length: 10_001 }, () => total))
		expect(hasFormScripts(document)).toBe(true)
	})
})

describe("form commands", () => {
	function context(document: mupdf.PDFDocument, signatures = PDF_UNSIGNED): PdfCommandContext {
		const loaded = new Map<number, mupdf.PDFPage>()
		const pages = lazyPages(document)

		return {
			mupdf,
			document,
			signatures,
			page: index => {
				const page = loaded.get(index) ?? document.loadPage(index)

				loaded.set(index, page)

				return page
			},
			pageOf: pageObject => pages().get(pageObject),
			now: () => new Date()
		}
	}

	function setField(run: PdfCommandContext, widget: number, text: string): readonly number[] {
		const command = FORM_COMMANDS["forms.setField"]
		const args = command.parse({ page: 0, widget, value: { kind: "text", text } })

		if (args === null) throw new Error("not parsed")

		const outcome = command.run(run, args)

		return "created" in outcome ? outcome.pages : outcome
	}

	function form(): { document: mupdf.PDFDocument; a: number } {
		const { document, field, order } = build(2)

		field([72, 740, 200, 760], { T: "(a)" }, { K: 'AFNumber_Keystroke(2, 0, 0, 0, "", true);' })
		order(field([72, 660, 200, 680], { T: "(total)" }, { C: 'AFSimple_Calculate("SUM", new Array("a"));' }, 1))

		return { document, a: fieldNamed(document, "a").widget }
	}

	it("returns the edited and recalculated pages and refuses an invalid value as FORM_VALUE_INVALID", () => {
		const { document, a } = form()

		expect(setField(context(document), a, "5")).toEqual([0, 1])
		expect(fieldNamed(document, "total", 1).value).toBe("5")

		let refused: unknown = null

		try {
			setField(context(document), a, "five")
		} catch (error) {
			refused = error
		}

		expect(refused).toBeInstanceOf(PdfEngineRefusal)
		expect(refused).toMatchObject({ failure: "badRequest", message: FORM_VALUE_INVALID })
		expect(fieldNamed(document, "a").value).toBe("5")

		const reset = FORM_COMMANDS["forms.reset"]
		const outcome = reset.run(context(document), {})

		expect("created" in outcome ? outcome.pages : outcome).toEqual([0, 1])
		expect(fieldNamed(document, "total", 1).value).toBe("0")
	})

	it("leaves a field a signature locks uncalculated", () => {
		const { document, a } = form()
		const locked = { fields: ["sig"], certification: null, locks: [{ action: "Include", fields: ["total"] }] } as const

		expect(setField(context(document, locked), a, "6")).toEqual([0])
		expect(fieldNamed(document, "total", 1).value).toBe("")
		expect(setField(context(document), a, "6")).toEqual([0, 1])
		expect(fieldNamed(document, "total", 1).value).toBe("6")
	})
})
