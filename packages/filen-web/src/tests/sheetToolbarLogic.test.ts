import { describe, expect, it } from "vitest"
import { CellFlag, COMMA_STYLE, formatValue, numberFormatPresets, numFmtCategory } from "@filen/office/core/sheet"
import { codeOf, optionsOf, symbolsOf, TYPES, type FormatOptions } from "@/features/spreadsheet/dialogs/formatCells.logic"
import {
	activeFormat,
	alignPatch,
	decimalsPatch,
	fontGroups,
	numberItems,
	numberLabel,
	sampleOf,
	themeSwatchRows,
	valignPatch,
	indentPatch,
	rotationPatch,
	zoomStep,
	fontStep,
	ORIENTATIONS
} from "@/features/spreadsheet/toolbar/toolbar.logic"
import { sheetLocaleOf } from "@/features/spreadsheet/formulaBar/sheetLocale"
import { preview } from "@/locales/en/preview"

// The spreadsheet ribbon's and Format Cells dialog's logic: what they read from the active cell and the workbook,
// and the formats they send.

describe("spreadsheet toolbar", () => {
	it("reads the active cell's look over the workbook's default", () => {
		const format = activeFormat(
			{ bold: true, underline: "double", fill: 0xffff00, align: "center" },
			{ font: "Aptos", size: 12 },
			"0.00",
			"1.50"
		)

		expect(format).toMatchObject({
			font: "Aptos",
			size: 12,
			bold: true,
			underline: true,
			fill: 0xffff00,
			align: "center",
			valign: "bottom"
		})
		expect(activeFormat({}, {}, "General", "").font).toBe("Calibri")
	})

	it("lists the theme's fonts, then the workbook's, then common ones, each once", () => {
		const groups = fontGroups({
			themeColors: [],
			majorFont: "Calibri Light",
			minorFont: "Calibri",
			fonts: ["Calibri", "Comic Neue", "arial"]
		})

		expect(groups.map(group => group.label)).toEqual([
			"previewSheetFormatThemeFonts",
			"previewSheetFormatWorkbookFonts",
			"previewSheetFormatOtherFonts"
		])
		expect(groups[0]?.fonts).toEqual([
			{ name: "Calibri Light", theme: "headings" },
			{ name: "Calibri", theme: "body" }
		])
		expect(groups[1]?.fonts.map(font => font.name)).toEqual(["Comic Neue", "arial"])
		expect(groups[2]?.fonts.map(font => font.name)).not.toContain("Arial")
		expect(groups[2]?.fonts.map(font => font.name)).not.toContain("Calibri")
	})

	it("offers each theme colour with Excel's five tints", () => {
		const rows = themeSwatchRows([0xffffff, 0x000000, 0xe7e6e6, 0x44546a, 0x4472c4, 0xed7d31, 0xa5a5a5, 0xffc000, 0x5b9bd5, 0x70ad47])

		expect(rows).toHaveLength(6)
		expect(rows.every(row => row.length === 10)).toBe(true)
		expect(rows[0]?.[4]).toMatchObject({ rgb: "4472C4", input: { theme: 4 } })
		expect(rows[1]?.[4]?.input).toEqual({ theme: 4, tint: 0.8 })
		expect(rows[5]?.[4]?.input).toEqual({ theme: 4, tint: -0.5 })
		// White darkens, black lightens.
		expect(rows[1]?.[0]?.input).toEqual({ theme: 0, tint: -0.05 })
		expect(rows[1]?.[1]?.input).toEqual({ theme: 1, tint: 0.5 })
		expect(rows[1]?.[1]?.rgb).toBe("808080")
	})

	it("reads the cell's indent, angle (as the file writes it) and shrinking", () => {
		expect(activeFormat({ indent: 2, rotation: -45, shrink: true }, {}, "General", "")).toMatchObject({
			indent: 2,
			rotation: 135,
			shrink: true
		})
		expect(activeFormat({ rotation: 255 }, {}, "General", "").rotation).toBe(255)
		expect(activeFormat({}, {}, "General", "")).toMatchObject({ indent: 0, rotation: 0, shrink: false })
	})

	it("indents a level at a time up to Excel's 15, General and centred text turning left", () => {
		expect(indentPatch({ indent: 0, align: "general" }, 1)).toEqual({ indent: 1, align: "left" })
		expect(indentPatch({ indent: 0, align: "center" }, 1)).toEqual({ indent: 1, align: "left" })
		expect(indentPatch({ indent: 1, align: "right" }, 1)).toEqual({ indent: 2 })
		expect(indentPatch({ indent: 1, align: "left" }, -1)).toEqual({ indent: 0 })
		expect(indentPatch({ indent: 0, align: "left" }, -1)).toBeNull()
		expect(indentPatch({ indent: 15, align: "left" }, 1)).toBeNull()
	})

	it("steps an indent that is no whole level (an OpenDocument margin) to the next one", () => {
		expect(indentPatch({ indent: 1.575, align: "left" }, 1)).toEqual({ indent: 2 })
		expect(indentPatch({ indent: 1.575, align: "left" }, -1)).toEqual({ indent: 1 })
		expect(indentPatch({ indent: 0.751, align: "left" }, -1)).toEqual({ indent: 0 })
		// 0.353 cm and 0.352 cm: a level as LibreOffice writes one, so a step is seen.
		expect(indentPatch({ indent: 1.001, align: "left" }, -1)).toEqual({ indent: 0 })
		expect(indentPatch({ indent: 0.998, align: "left" }, 1)).toEqual({ indent: 2 })
		// Past Excel's most levels, one more takes none away.
		expect(indentPatch({ indent: 15.5, align: "left" }, 1)).toBeNull()
	})

	it("turns the text to an angle, and back to horizontal when it is picked again", () => {
		expect(ORIENTATIONS.map(orientation => orientation.rotation)).toEqual([45, 135, 255, 90, 180])
		expect(rotationPatch(0, 45)).toEqual({ rotation: 45 })
		expect(rotationPatch(45, 45)).toEqual({ rotation: 0 })
		expect(rotationPatch(45, 180)).toEqual({ rotation: 180 })

		for (const orientation of ORIENTATIONS) {
			expect(preview).toHaveProperty(orientation.label)
		}
	})

	it("zooms by Excel's steps, held at 25% and 400%", () => {
		expect(zoomStep(100, 1)).toBe(125)
		expect(zoomStep(100, -1)).toBe(75)
		expect(zoomStep(110, -1)).toBe(100)
		expect(zoomStep(400, 1)).toBe(400)
		expect(zoomStep(25, -1)).toBe(25)
	})

	it("never zooms in when zooming out below the first step", () => {
		expect(zoomStep(24, -1)).toBe(24)
		expect(zoomStep(10, -1)).toBe(10)
		expect(zoomStep(10, 1)).toBe(25)
	})

	it("steps the font size through the list, as Excel's Increase and Decrease Font Size do", () => {
		expect(fontStep(11, 1)).toBe(12)
		expect(fontStep(11, -1)).toBe(10)
		// A size between steps goes to the next one either way.
		expect(fontStep(13, 1)).toBe(14)
		expect(fontStep(13, -1)).toBe(12)
		// Nothing past the ends.
		expect(fontStep(72, 1)).toBeNull()
		expect(fontStep(8, -1)).toBeNull()
	})

	it("clears an alignment back to the default rather than writing it", () => {
		expect(alignPatch("general")).toEqual({ align: null })
		expect(alignPatch("center")).toEqual({ align: "center" })
		expect(valignPatch("bottom")).toEqual({ valign: null })
		expect(valignPatch("top")).toEqual({ valign: "top" })
	})

	it("names the format in effect as the menu lists it", () => {
		expect(numberLabel("General", "$")).toBe("previewSheetNumberGeneral")
		expect(numberLabel("m/d/yyyy", "$")).toBe("previewSheetNumberShortDate")
		expect(numberLabel("[$-F800]dddd, mmmm dd, yyyy", "$")).toBe("previewSheetNumberLongDate")
		expect(numberLabel("#,##0.0", "$")).toBe("previewSheetNumberNumber")
		expect(numberLabel('0.0" kg"', "$")).toBe("previewSheetNumberNumber")
		expect(numberLabel("yyyy", "$")).toBe("previewSheetNumberDate")
		for (const key of ["previewSheetNumberGeneral", "previewSheetNumberCustom", "previewSheetNumberLongDate"] as const)
			expect(preview[key]).toBeDefined()
	})

	it("lists the Currency and Accounting formats in the regional format's currency", () => {
		expect(numberItems("$").map(item => item.code)).toStrictEqual([
			"General",
			"0.00",
			'"$"#,##0.00',
			'_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)',
			"m/d/yyyy",
			"[$-F800]dddd, mmmm dd, yyyy",
			"[$-F400]h:mm:ss AM/PM",
			"0.00%",
			"# ?/?",
			"0.00E+00",
			"@"
		])

		const symbol = sheetLocaleOf("de-DE").currencies?.[0]

		expect(symbol).toBe("€")

		const euro = numberItems(symbol ?? "$")
		const currency = euro.find(item => item.label === "previewSheetNumberCurrency")
		const accounting = euro.find(item => item.label === "previewSheetNumberAccounting")

		expect(currency?.code).toBe('"€"#,##0.00')
		expect(accounting?.code).toBe('_("€"* #,##0.00_);_("€"* \\(#,##0.00\\);_("€"* "-"??_);_(@_)')
		expect(numFmtCategory(currency?.code ?? "")).toBe("currency")
		expect(numFmtCategory(accounting?.code ?? "")).toBe("accounting")
		expect(numberLabel('"€"#,##0.00', "€")).toBe("previewSheetNumberCurrency")
		expect(numberItems("€")).toBe(euro)
	})

	it("adds and takes decimal places from what a General cell shows", () => {
		expect(decimalsPatch("General", "1.25", 1, ".")).toEqual({ numFmt: "0.000" })
		expect(decimalsPatch("0.00", "1.25", -1, ".")).toEqual({ numFmt: "0.0" })
		expect(decimalsPatch("General", "No. of units", 1, ".")).toEqual({ numFmt: "0.0" })
		expect(decimalsPatch("General", "Preis, netto", 1, ",")).toEqual({ numFmt: "0.0" })
		expect(decimalsPatch("m/d/yyyy", "1/2/2024", 1, ".")).toBeNull()
	})

	it("previews a number or a date, not text or a formula", () => {
		expect(sampleOf("1234.5", CellFlag.NUMBER, false)).toBe(1234.5)
		expect(sampleOf("2023-03-15", CellFlag.NUMBER, false)).toBe(45000)
		expect(sampleOf("2023-03-15T12:00:00", CellFlag.NUMBER, false)).toBe(45000.5)
		// A date with its time as the session types it.
		expect(sampleOf("2023-03-15 12:00", CellFlag.NUMBER, false)).toBe(45000.5)
		expect(sampleOf("1900-01-01", CellFlag.NUMBER, false)).toBe(1)
		// OpenDocument counts from 1899-12-30, without a 1900-02-29.
		expect(sampleOf("1900-01-01", CellFlag.NUMBER, false, undefined, true)).toBe(2)
		expect(sampleOf("1899-12-30 08:30", CellFlag.NUMBER, false, undefined, true)).toBeCloseTo(8.5 / 24, 12)
		expect(sampleOf("2023-03-15", CellFlag.NUMBER, true)).toBe(45000 - 1462)
		expect(sampleOf("=A1", CellFlag.NUMBER | CellFlag.FORMULA, false)).toBeNull()
		expect(sampleOf("hello", 0, false)).toBeNull()
	})

	it("previews a percentage and a time as the session gives them to edit, in its locale", () => {
		const german = sheetLocaleOf("de-DE")

		expect(sampleOf("120%", CellFlag.NUMBER, false)).toBe(1.2)
		expect(sampleOf("0.7%", CellFlag.NUMBER, false)).toBe(0.007)
		expect(sampleOf("-0,7%", CellFlag.NUMBER, false, german)).toBe(-0.007)
		expect(sampleOf("1234,5", CellFlag.NUMBER, false, german)).toBe(1234.5)
		expect(sampleOf("12:30", CellFlag.NUMBER, false)).toBe(12.5 / 24)
		expect(sampleOf("12:30", CellFlag.NUMBER, true)).toBe(12.5 / 24)
		expect(sampleOf("2023-03-15 12:00", CellFlag.NUMBER, false, german)).toBe(45000.5)
		expect(sampleOf("1904-01-01", CellFlag.NUMBER, true)).toBe(0)
		expect(sampleOf("1899-12-31", CellFlag.NUMBER, false, german, true)).toBe(1)
	})
})

describe("Format Cells dialog", () => {
	const options = (patch: Partial<FormatOptions>): FormatOptions => ({ ...optionsOf("General"), ...patch })

	it("makes Excel's codes for each category's options", () => {
		expect(codeOf(options({ category: "number", decimals: 2, thousands: true, negative: 0 }))).toBe("#,##0.00")
		expect(codeOf(options({ category: "number", decimals: 1, thousands: false, negative: 3 }))).toBe("0.0_);[Red](0.0)")
		expect(codeOf(options({ category: "currency", decimals: 2, symbol: "$", negative: 1 }))).toBe('"$"#,##0.00;[Red]"$"#,##0.00')
		expect(codeOf(options({ category: "accounting", decimals: 2, symbol: "$" }))).toBe(
			'_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)'
		)
		expect(codeOf(options({ category: "accounting", decimals: 0, symbol: "" }))).toBe('_(* #,##0_);_(* \\(#,##0\\);_(* "-"_);_(@_)')
		expect(codeOf(options({ category: "percentage", decimals: 0 }))).toBe("0%")
		expect(codeOf(options({ category: "scientific", decimals: 3 }))).toBe("0.000E+00")
		expect(codeOf(options({ category: "date", type: 13 }))).toBe("yyyy-mm-dd;@")
		expect(codeOf(options({ category: "custom", code: '0.0" kg"' }))).toBe('0.0" kg"')
	})

	it("makes codes of the category they were made for", () => {
		for (const category of ["number", "currency", "accounting", "percentage", "scientific", "text", "general"] as const)
			expect(numFmtCategory(codeOf(options({ category, decimals: 2 }))), category).toBe(category)

		for (const category of ["date", "time", "fraction"] as const)
			// Excel lists a date with a time under Time too; its category is the date's.
			for (const code of TYPES[category] ?? [])
				expect(numFmtCategory(code), code).toBe(category === "time" && code.includes("m/d") ? "date" : category)
	})

	it("reads a cell's code back into the options that make it", () => {
		for (const code of ["#,##0.00", "0.0_);[Red](0.0)", '"$"#,##0.00;[Red]"$"#,##0.00', "0.00%", "0.0E+00", "m/d/yyyy", "# ?/?"])
			expect(codeOf(optionsOf(code)), code).toBe(code)

		expect(optionsOf("yyyy").category).toBe("custom")
	})

	it("keeps a code its options cannot make as a custom one", () => {
		for (const code of [
			"#,##0.00 [$€-407]",
			"[$£-809]#,##0.00",
			'#,##0.00 "€"',
			'0.00" kg"',
			"00000",
			'#,##0,"K"',
			"#,##0.00%",
			"#,##0.00;[Red]-#,##0.00",
			"##0.0E+0",
			"[Red]General",
			'@" kg"',
			`0.${"0".repeat(31)}`
		]) {
			expect(optionsOf(code).category, code).toBe("custom")
			expect(codeOf(optionsOf(code)), code).toBe(code)
		}
	})

	it("keeps the category of a code that only spells the same thing another way", () => {
		expect(optionsOf("GENERAL").category).toBe("general")
		expect(optionsOf('"$"#,##0.00_);\\("$"#,##0.00\\)')).toMatchObject({ category: "currency", decimals: 2, negative: 2, symbol: "$" })
		expect(optionsOf("$#,##0.00")).toMatchObject({ category: "currency", symbol: "$" })
		// As currency cells of an .ods file without a format of their own are read.
		expect(optionsOf("[$$]#,##0.00")).toMatchObject({ category: "currency", decimals: 2, symbol: "$" })
		expect(optionsOf("[$€]#,##0.00")).toMatchObject({ category: "currency", decimals: 2, symbol: "€" })
		expect(optionsOf("[$US$]#,##0.00")).toMatchObject({ category: "currency", decimals: 2, symbol: "US$" })
	})

	it("reads the ribbon's currency and accounting codes back in their own currency", () => {
		for (const symbol of ["$", "€", "₹", "CHF", "kr", "zł", "R$", "GH₵", "CN¥", "$US"])
			for (const { category, code } of numberFormatPresets(symbol)) {
				if (category !== "currency" && category !== "accounting") continue

				expect(optionsOf(code), code).toMatchObject({ category, symbol, decimals: 2 })
				expect(codeOf(optionsOf(code)), code).toBe(code)
			}
	})

	it("stays in the code's currency when Currency is picked for a custom code", () => {
		const currency = (code: string): string => codeOf({ ...optionsOf(code), category: "currency" })

		expect(currency("#,##0.00 [$€-407]")).toBe('"€"#,##0.00')
		expect(currency("[$CHF-807] #,##0.00")).toBe("[$CHF]#,##0.00")
		expect(currency('#,##0.0 "€"')).toBe('"€"#,##0.0')
		expect(currency('#,##0.00\\ "zł"')).toBe("[$zł]#,##0.00")
		expect(currency('"CHF" #,##0.00')).toBe("[$CHF]#,##0.00")
		expect(currency('_-* #,##0.00\\ "zł"_-;\\-* #,##0.00\\ "zł"_-;_-* "-"??\\ "zł"_-;_-@_-')).toBe("[$zł]#,##0.00")
		expect(codeOf({ ...optionsOf('#,##0.00\\ "$AU"', "$AU"), category: "currency" })).toBe('"$AU"#,##0.00')
	})

	it("starts a category with two decimals in the region's currency unless the code names its own", () => {
		for (const code of ["General", "m/d/yyyy", "@", "# ?/?", "[$-F400]h:mm:ss AM/PM", "[$-F800]dddd, mmmm dd, yyyy"]) {
			const read = optionsOf(code, "€")

			expect(codeOf({ ...read, category: "number" }), code).toBe("0.00")
			expect(codeOf({ ...read, category: "currency" }), code).toBe('"€"#,##0.00')
		}

		expect(codeOf({ ...optionsOf("General", "CHF"), category: "currency" })).toBe("[$CHF]#,##0.00")
		expect(codeOf({ ...optionsOf("General"), category: "currency" })).toBe('"$"#,##0.00')
		expect(optionsOf('"$"#,##0.00', "€").symbol).toBe("$")
		expect(optionsOf(COMMA_STYLE, "€")).toMatchObject({ category: "accounting", symbol: "" })

		for (const code of ["0", "0%", "#,##0"]) expect(optionsOf(code).decimals, code).toBe(0)
	})

	it("offers the region's and the cell's currency beside the common ones, each once", () => {
		expect(symbolsOf("$", "$")).toEqual(["$", "€", "£", "¥", ""])
		expect(symbolsOf("CHF", "€")).toEqual(["CHF", "$", "€", "£", "¥", ""])
		expect(symbolsOf("kr", "kr")).toEqual(["kr", "$", "€", "£", "¥", ""])
	})

	it("shows a sample of what the chosen code makes", () => {
		expect(formatValue(1234.5, codeOf(options({ category: "number", decimals: 2, thousands: true }))).text).toBe("1,234.50")
	})
})
