import { describe, expect, it } from "vitest"
import { NUMFMT_EN_US } from "../core/sheet/numfmt/index"
import { formatStandard, formatValue, formatValue as formatWith } from "../core/sheet/numfmt/format"
import { numFmtLocaleFor } from "../core/sheet/numfmt/languages"
import { OdfStyleSheet } from "../core/odf/styles"
import { parseXml } from "../core/xml/index"
import { dataStyleCode } from "../core/ods/styles/dataStyle"
import { dataStyles, readBack, sameShown } from "../core/ods/write/dataStyle"
import { DEFAULT_PALETTE } from "../core/sheet/style/palette"
import { ODS_NS } from "./odsFixtures"

// ODF data styles (ODF 1.3 Part 3 §16.29) as number format codes, and the formatter's options for what LibreOffice
// shows that Excel does not: a style's language separators, and General as "Standard".

function code(styles: string, name: string): { code: string; held: readonly string[] } {
	const document = parseXml(
		new TextEncoder().encode(`<office:document-styles ${ODS_NS}><office:styles>${styles}</office:styles></office:document-styles>`)
	)
	const sheet = new OdfStyleSheet(document, undefined)
	const style = sheet.dataStyle(name, "styles")

	if (style === undefined) throw new Error(`no ${name}`)

	return dataStyleCode(sheet, style, "styles")
}

describe("ODF data styles as number formats", () => {
	it("reads digits, grouping, decimals, display factor and embedded text", () => {
		expect(
			code(
				'<number:number-style style:name="N"><number:number number:decimal-places="2" number:min-decimal-places="2" number:min-integer-digits="1" number:grouping="true"/></number:number-style>',
				"N"
			).code
		).toBe("#,##0.00")
		expect(
			code(
				'<number:number-style style:name="N"><number:number number:decimal-places="3" number:min-decimal-places="1" number:min-integer-digits="1"/></number:number-style>',
				"N"
			).code
		).toBe("0.0##")
		expect(
			code(
				'<number:number-style style:name="N"><number:number number:decimal-places="0" number:min-integer-digits="1" number:display-factor="1000"/></number:number-style>',
				"N"
			).code
		).toBe("0,")
		expect(
			code(
				'<number:number-style style:name="N"><number:number number:decimal-places="0" number:min-integer-digits="5"><number:embedded-text number:position="3">-</number:embedded-text></number:number></number:number-style>',
				"N"
			).code
		).toBe("00-000")
	})

	it("pads an embedded text placed left of every digit with optional digits, as LibreOffice does", () => {
		expect(
			code(
				'<number:number-style style:name="N"><number:number number:decimal-places="0" number:min-integer-digits="1"><number:embedded-text number:position="3">-</number:embedded-text></number:number></number:number-style>',
				"N"
			).code
		).toBe("#-##0")
		expect(
			code(
				'<number:number-style style:name="N"><number:number number:decimal-places="0" number:min-integer-digits="0"><number:embedded-text number:position="4">-</number:embedded-text></number:number></number:number-style>',
				"N"
			).code
		).toBe("#-####")
		expect(
			code(
				'<number:number-style style:name="N"><number:number number:decimal-places="0" number:min-integer-digits="4"><number:embedded-text number:position="4">-</number:embedded-text></number:number></number:number-style>',
				"N"
			).code
		).toBe("#-0000")
	})

	it("joins embedded texts at one position and counts no digit inside a quoted one", () => {
		expect(
			code(
				'<number:number-style style:name="N"><number:number number:decimal-places="0" number:min-integer-digits="5"><number:embedded-text number:position="3">a</number:embedded-text><number:embedded-text number:position="3">0</number:embedded-text><number:embedded-text number:position="1">-</number:embedded-text></number:number></number:number-style>',
				"N"
			).code
		).toBe('00"a0"00-0')
	})

	it("writes Excel's Special formats (Zip Code + 4, Phone Number, Social Security Number) as embedded text", () => {
		const ssn = dataStyles("000-00-0000", "N")

		if ("refused" in ssn) throw new Error(ssn.refused)

		expect(ssn.styles[0]?.markup).toBe(
			'<number:number-style style:name="N"><number:number number:decimal-places="0" number:min-integer-digits="9"><number:embedded-text number:position="6">-</number:embedded-text><number:embedded-text number:position="4">-</number:embedded-text></number:number></number:number-style>'
		)

		const shown: Record<string, readonly [number, string][]> = {
			"00000-0000": [[123456789, "12345-6789"]],
			"000-00-0000": [[123456789, "123-45-6789"]],
			"###-####": [
				[5551234, "555-1234"],
				[12, "-12"]
			],
			"[<=9999999]###-####;(###) ###-####": [
				[5551234, "555-1234"],
				[2065551234, "(206) 555-1234"]
			],
			'#,##0" x "0': []
		}

		for (const [format, cases] of Object.entries(shown)) {
			const written = dataStyles(format, "N")

			if ("refused" in written) throw new Error(`${format}: ${written.refused}`)

			const back = code(written.styles.map(style => style.markup).join(""), "N").code

			expect(back === format || sameShown(format, back), `${format} read back as ${back}`).toBe(true)

			for (const [value, text] of cases) expect(formatValue(value, back).text, `${format} ${String(value)}`).toBe(text)
		}

		// A literal in the fraction part, or before the point, has no element.
		for (const format of ["0.0-0", "0-.0", "0%0"]) expect(dataStyles(format, "N")).toEqual({ refused: "embedded text" })
	})

	it("writes a [ColorN] colour as the workbook palette's entry", () => {
		const markup = (written: ReturnType<typeof dataStyles>): string =>
			"refused" in written ? written.refused : written.styles.map(style => style.markup).join("")

		// [Color10] is palette index 17: dark green by default.
		expect(markup(dataStyles("[Magenta]0;[Color10]-0", "N"))).toContain('<style:text-properties fo:color="#008000"/>')

		const palette = DEFAULT_PALETTE.slice()

		palette[17] = 0x123456

		const custom = markup(dataStyles("[Color10]0", "N", palette))

		expect(custom).toContain('<style:text-properties fo:color="#123456"/>')
		expect(dataStyles("[Color10]0", "N", [])).toEqual({ refused: "colour index" })

		// The colour shown, not the code, decides: [Color3] reads back as [Red].
		const red = dataStyles("[Color3]0", "N")

		if ("refused" in red) throw new Error(red.refused)

		const back = code(red.styles.map(style => style.markup).join(""), "N").code

		expect(back).toBe("[Red]0")
		expect(sameShown("[Color3]0", back)).toBe(true)
		expect(sameShown("[Color10]0", "[Color10]0", { palette }, {})).toBe(false)
	})

	it("bounds hostile digit counts and embedded text positions, holding the style", () => {
		const huge = "300000000"
		const styles = [
			`<number:number number:decimal-places="2" number:min-integer-digits="1"><number:embedded-text number:position="${huge}">x</number:embedded-text></number:number>`,
			`<number:number number:decimal-places="${huge}" number:min-integer-digits="1"/>`,
			`<number:number number:decimal-places="2" number:min-integer-digits="${huge}"/>`,
			`<number:scientific-number number:decimal-places="${huge}" number:min-integer-digits="${huge}" number:min-exponent-digits="${huge}"/>`,
			`<number:fraction number:min-integer-digits="${huge}" number:min-numerator-digits="${huge}" number:min-denominator-digits="${huge}"/>`,
			`<number:fraction number:min-numerator-digits="1" number:denominator-value="${"9".repeat(1000)}"/>`
		]

		for (const body of styles) {
			const result = code(`<number:number-style style:name="N">${body}</number:number-style>`, "N")

			expect(result.code.length).toBeLessThan(1000)
			expect(result.held.length).toBeGreaterThan(0)
		}
	})

	it("reads the text and fill character before the digits in LibreOffice's namespace (its ODF 1.2 extended files)", () => {
		const locale = 'number:language="en" number:country="GB"'
		const digits =
			'<number:number number:decimal-places="0" loext:min-decimal-places="0" number:min-integer-digits="1" number:grouping="true"/><number:text> </number:text>'
		const accounting = (name: string, symbol: string): string =>
			`<number:number-style style:name="${name}P0" style:volatile="true" ${locale}><loext:text> ${symbol}</loext:text><loext:fill-character> </loext:fill-character>${digits}</number:number-style>` +
			`<number:number-style style:name="${name}P1" style:volatile="true" ${locale}><loext:text>-${symbol}</loext:text><loext:fill-character> </loext:fill-character>${digits}</number:number-style>` +
			`<number:number-style style:name="${name}P2" style:volatile="true" ${locale}><loext:text> ${symbol}</loext:text><loext:fill-character> </loext:fill-character><number:text>- </number:text></number:number-style>` +
			`<number:text-style style:name="${name}" ${locale}><number:text> </number:text><number:text-content/><number:text> </number:text><style:map style:condition="value()&gt;0" style:apply-style-name="${name}P0"/><style:map style:condition="value()&lt;0" style:apply-style-name="${name}P1"/><style:map style:condition="value()=0" style:apply-style-name="${name}P2"/></number:text-style>`
		const plain = code(accounting("N10121", ""), "N10121")
		const pounds = code(accounting("N10122", "£"), "N10122")

		expect(plain).toEqual({ code: "[$-809] * #,##0 ;[$-809]-* #,##0 ;[$-809] * - ;[$-809] @ ", held: [] })
		expect(formatValue(1234, plain.code).text).toBe(" 1,234 ")
		expect(formatValue(-1234, plain.code).text).toBe("-1,234 ")
		expect(pounds.held).toEqual([])
		expect(formatValue(1234, pounds.code).text).toBe(" £1,234 ")
		expect(formatValue(-1234, pounds.code).text).toBe("-£1,234 ")
		// A percentage's sign stays the percent.
		expect(
			code(
				'<number:percentage-style style:name="P"><loext:text>%</loext:text><loext:fill-character> </loext:fill-character><number:number number:decimal-places="0" number:min-integer-digits="1"/></number:percentage-style>',
				"P"
			)
		).toEqual({ code: "%* 0", held: [] })
	})

	it("reads the exponent's interval and sign in LibreOffice's namespace too", () => {
		const scientific = (attributes: string): string =>
			code(
				`<number:number-style style:name="N"><number:scientific-number number:decimal-places="1" loext:min-decimal-places="1" number:min-integer-digits="1" number:min-exponent-digits="1" ${attributes}/></number:number-style>`,
				"N"
			).code

		expect(scientific('loext:exponent-interval="3" loext:forced-exponent-sign="true"')).toBe("##0.0E+0")
		expect(scientific('loext:exponent-interval="1" loext:forced-exponent-sign="false"')).toBe("0.0E-0")
	})

	it("reads the integer digits LibreOffice marks as blanks as ?", () => {
		const body = (element: string): string => code(`<number:number-style style:name="N">${element}</number:number-style>`, "N").code
		const number = (minimum: number, blank: number, more = ""): string =>
			body(
				`<number:number number:decimal-places="0" number:min-integer-digits="${minimum}" loext:max-blank-integer-digits="${blank}"${more}/>`
			)
		const grouped = ' number:grouping="true"'

		expect(number(2, 2)).toBe("??")
		expect(number(2, 1)).toBe("?0")
		expect(number(2, 0)).toBe("00")
		expect(number(2, 300_000_000)).toBe("??")
		expect(number(3, 2, grouped)).toBe("#,??0")
		expect(number(4, 3, grouped)).toBe("?,??0")
		expect(
			body(
				'<number:number number:decimal-places="0" number:min-integer-digits="5" loext:max-blank-integer-digits="4"><number:embedded-text number:position="3">-</number:embedded-text></number:number>'
			)
		).toBe("??-??0")
		expect(
			body(
				'<number:scientific-number number:decimal-places="2" number:min-integer-digits="2" loext:max-blank-integer-digits="1" number:min-exponent-digits="2"/>'
			)
		).toBe("?0.00E+00")
		expect(
			body(
				'<number:fraction number:min-integer-digits="3" loext:max-blank-integer-digits="3" number:min-numerator-digits="1" number:min-denominator-digits="1"/>'
			)
		).toBe("??? ?/?")
	})

	it("shows a zero in Excel's accounting format, as LibreOffice writes it, as a dash", () => {
		const text = (value: string): string => `<number:text loext:blank-width-char="-">${value}</number:text>`
		const fill = "<number:fill-character> </number:fill-character>"
		const digits =
			'<number:number number:decimal-places="2" number:min-decimal-places="2" number:min-integer-digits="1" number:grouping="true"/>'
		const read = code(
			`<number:number-style style:name="NP0" style:volatile="true">${text(" ")}${fill}${digits}${text(" ")}</number:number-style>` +
				`<number:number-style style:name="NP1" style:volatile="true">${text("-")}${fill}${digits}${text(" ")}</number:number-style>` +
				`<number:number-style style:name="NP2" style:volatile="true">${text(" ")}${fill}<number:text>-</number:text><number:number number:decimal-places="0" number:min-decimal-places="0" number:min-integer-digits="2" loext:max-blank-integer-digits="2"/>${text(" ")}</number:number-style>` +
				`<number:text-style style:name="N">${text(" ")}<number:text-content/>${text(" ")}<style:map style:condition="value()&gt;0" style:apply-style-name="NP0"/><style:map style:condition="value()&lt;0" style:apply-style-name="NP1"/><style:map style:condition="value()=0" style:apply-style-name="NP2"/></number:text-style>`,
			"N"
		)

		expect(read).toEqual({ code: " * #,##0.00 ;-* #,##0.00 ; * -?? ; @ ", held: [] })
		expect(formatValue(0, read.code).text).toMatch(/^ -\s{3}$/)
	})

	it("writes leading blanks as LibreOffice's attribute, and a section of blanks alone as optional digits", () => {
		const written = (format: string): string => {
			const result = dataStyles(format, "N")

			if ("refused" in result) throw new Error(`${format}: ${result.refused}`)

			return result.styles.map(style => style.markup).join("")
		}

		for (const format of ["?0", "??0.00", "#,??0", "?,??0", "??-??0", "?0.00E+00", "??? ?/?"]) {
			const markup = written(format)

			expect(markup).toContain("loext:max-blank-integer-digits=")
			expect(code(markup, "N"), format).toEqual({ code: format, held: [] })

			// Its own declaration: a file written into need not have LibreOffice's.
			const result = dataStyles(format, "N")

			if ("refused" in result) throw new Error(result.refused)

			expect(readBack(result.styles, "N"), format).toBe(format)
		}

		// A reader without the attribute would show Excel's accounting zero as "-00".
		const accounting = '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)'
		const markup = written(accounting)

		expect(markup).not.toContain("max-blank")
		expect(sameShown(accounting, code(markup, "N").code)).toBe(true)

		// And a fraction's zero whole part as "0 1/4", where optional digits show the same as its one blank.
		for (const format of ["? ?/?", "#? ??/??"]) {
			const fraction = written(format)

			expect(fraction, format).toContain('number:min-integer-digits="0"')
			expect(fraction, format).not.toContain("max-blank")
			expect(sameShown(format, code(fraction, "N").code), format).toBe(true)
		}
	})

	it("reads LibreOffice's Standard (min-integer-digits alone) as General", () => {
		expect(
			code('<number:number-style style:name="N0"><number:number number:min-integer-digits="1"/></number:number-style>', "N0").code
		).toBe("General")
	})

	it("reads an empty map target, and an empty main with maps, as an empty section, not General", () => {
		const positive =
			'<number:number-style style:name="P"><number:number number:decimal-places="0" number:min-integer-digits="1"/></number:number-style>'
		const negative =
			'<number:number-style style:name="M"><number:text>-</number:text><number:number number:decimal-places="0" number:min-integer-digits="1"/></number:number-style>'
		const zero = '<number:number-style style:name="Z"/>'
		const read = code(
			`${positive}${negative}${zero}<number:text-style style:name="T"><number:text-content/><style:map style:condition="value()&gt;0" style:apply-style-name="P"/><style:map style:condition="value()&lt;0" style:apply-style-name="M"/><style:map style:condition="value()=0" style:apply-style-name="Z"/></number:text-style>`,
			"T"
		).code

		expect(read).toBe("0;-0;;@")
		expect([5, 0, -3].map(value => formatValue(value, read).text)).toEqual(["5", "", "-3"])
		expect(
			code(
				`${positive}<number:number-style style:name="N"><style:map style:condition="value()&gt;0" style:apply-style-name="P"/></number:number-style>`,
				"N"
			).code
		).toBe("0;;")
	})

	it("round-trips codes with empty sections through the writer", () => {
		for (const format of ["0;-0;;@", "#,##0;-#,##0;", "0;;", ";;;@"]) {
			const written = dataStyles(format, "N")

			if ("refused" in written) throw new Error(written.refused)

			const back = code(written.styles.map(style => style.markup).join(""), "N").code

			expect(sameShown(format, back), `${format} read back as ${back}`).toBe(true)
		}
	})

	it("keeps a percent sign a percent only in a percentage style", () => {
		expect(
			code(
				'<number:percentage-style style:name="P"><number:number number:decimal-places="1" number:min-decimal-places="1" number:min-integer-digits="1"/><number:text>%</number:text></number:percentage-style>',
				"P"
			).code
		).toBe("0.0%")
		expect(
			code(
				'<number:number-style style:name="N"><number:number number:decimal-places="0" number:min-integer-digits="1"/><number:text> %</number:text></number:number-style>',
				"N"
			).code
		).toBe('0" %"')
	})

	it("reads dates, times, elapsed hours and AM/PM", () => {
		expect(
			code(
				'<number:date-style style:name="D"><number:day number:style="long"/><number:text>.</number:text><number:month number:style="long"/><number:text>.</number:text><number:year number:style="long"/></number:date-style>',
				"D"
			).code
		).toBe('dd"."mm"."yyyy')
		expect(
			code(
				'<number:time-style style:name="T" number:truncate-on-overflow="false"><number:hours/><number:text>:</number:text><number:minutes number:style="long"/></number:time-style>',
				"T"
			).code
		).toBe("[h]:mm")
		expect(
			code(
				'<number:date-style style:name="D"><number:month number:textual="true"/><number:text> </number:text><number:year/><number:text> </number:text><number:hours/><number:text>:</number:text><number:minutes number:style="long"/><number:am-pm/></number:date-style>',
				"D"
			).code
		).toBe("mmm yy h:mmAM/PM")
	})

	it("takes a language's own date format where the style says so, en-US's without a language", () => {
		const parts = "<number:day/><number:text>.</number:text><number:month/><number:text>.</number:text><number:year/>"

		expect(
			code(
				`<number:date-style style:name="D" number:format-source="language" number:language="de" number:country="DE">${parts}</number:date-style>`,
				"D"
			).code
		).toBe("[$-407]dd.mm.yy")
		expect(code(`<number:date-style style:name="D" number:format-source="language">${parts}</number:date-style>`, "D").code).toBe(
			"m/d/yy"
		)
	})

	// What LibreOffice 25.8.4 shows for each listed locale: 1234567.5 grouped with two decimals, then its own short and
	// long date (number:format-source="language") for 2003-02-01 and 2023-11-25.
	const LIBRE_OFFICE_25_8: readonly (readonly [string, string, string, string, string, string])[] = [
		["en-US", "1,234,567.50", "2/1/03", "11/25/23", "Saturday, February 1, 2003", "Saturday, November 25, 2023"],
		["en-GB", "1,234,567.50", "01/02/03", "25/11/23", "Saturday 1 February 2003", "Saturday 25 November 2023"],
		["en-AU", "1,234,567.50", "1/02/03", "25/11/23", "Saturday, 1 February 2003", "Saturday, 25 November 2023"],
		["en-CA", "1,234,567.50", "03-2-1", "23-11-25", "Saturday, February 1, 2003", "Saturday, November 25, 2023"],
		["en-IE", "1,234,567.50", "01/02/03", "25/11/23", "Saturday 1 February 2003", "Saturday 25 November 2023"],
		["en-NZ", "1,234,567.50", "1/02/03", "25/11/23", "Saturday, 1 February 2003", "Saturday, 25 November 2023"],
		["en-ZA", "1,234,567.50", "03-02-01", "23-11-25", "Saturday 1 February 2003", "Saturday 25 November 2023"],
		["en-IN", "12,34,567.50", "01/02/03", "25/11/23", "Saturday 1 February 2003", "Saturday 25 November 2023"],
		["de-DE", "1.234.567,50", "01.02.03", "25.11.23", "Samstag, 1. Februar 2003", "Samstag, 25. November 2023"],
		["de-AT", "1.234.567,50", "01.02.2003", "25.11.2023", "Samstag, 01. Februar 2003", "Samstag, 25. November 2023"],
		["de-CH", "1'234'567.50", "1.02.03", "25.11.23", "Samstag, 01. Februar 2003", "Samstag, 25. November 2023"],
		["fr-FR", "1\u00a0234\u00a0567,50", "01/02/2003", "25/11/2023", "samedi 1 février 2003", "samedi 25 novembre 2023"],
		["fr-BE", "1.234.567,50", "1/02/03", "25/11/23", "samedi 1 février 2003", "samedi 25 novembre 2023"],
		["fr-CA", "1\u00a0234\u00a0567,50", "03-2-1", "23-11-25", "samedi 1 février 2003", "samedi 25 novembre 2023"],
		["fr-CH", "1'234'567.50", "1.02.03", "25.11.23", "samedi, 01. février 2003", "samedi, 25. novembre 2023"],
		["it-IT", "1.234.567,50", "01/02/03", "25/11/23", "sabato 01 febbraio 2003", "sabato 25 novembre 2023"],
		["es-ES", "1.234.567,50", "1/02/03", "25/11/23", "sábado, 1 de febrero de 2003", "sábado, 25 de noviembre de 2023"],
		["es-MX", "1,234,567.50", "1/02/03", "25/11/23", "sábado 1 de febrero de 2003", "sábado 25 de noviembre de 2023"],
		["nl-NL", "1.234.567,50", "1-02-03", "25-11-23", "zaterdag 1 februari 2003", "zaterdag 25 november 2023"],
		["nl-BE", "1.234.567,50", "1/02/03", "25/11/23", "zaterdag 1 februari 2003", "zaterdag 25 november 2023"],
		["pt-PT", "1\u00a0234\u00a0567,50", "01-02-2003", "25-11-2023", "sábado, 1 de fevereiro de 2003", "sábado, 25 de novembro de 2023"],
		["pt-BR", "1.234.567,50", "01/02/03", "25/11/23", "sábado, 1 de fevereiro de 2003", "sábado, 25 de novembro de 2023"],
		["da-DK", "1.234.567,50", "01-02-03", "25-11-23", "lørdag 1. februar 2003", "lørdag 25. november 2023"],
		["sv-SE", "1\u00a0234\u00a0567,50", "2003-02-01", "2023-11-25", "lördag 1 februari 2003", "lördag 25 november 2023"],
		["nb-NO", "1\u00a0234\u00a0567,50", "01.02.03", "25.11.23", "lørdag 01. februar 2003", "lørdag 25. november 2023"],
		["fi-FI", "1\u00a0234\u00a0567,50", "1.2.2003", "25.11.2023", "lauantai 1. helmikuuta 2003", "lauantai 25. marraskuuta 2023"],
		["pl-PL", "1\u00a0234\u00a0567,50", "03-2-1", "23-11-25", "sobota 01 lutego 2003", "sobota 25 listopada 2023"],
		["cs-CZ", "1\u00a0234\u00a0567,50", "1. 2. 2003", "25. 11. 2023", "sobota, 01. února 2003", "sobota, 25. listopadu 2023"],
		["ru-RU", "1\u00a0234\u00a0567,50", "1.2.03", "25.11.23", "суббота, 01 февраля, 2003", "суббота, 25 ноября, 2023"],
		["tr-TR", "1.234.567,50", "01.02.03", "25.11.23", "Cumartesi 1.Şubat.2003", "Cumartesi 25.Kasım.2023"],
		["hu-HU", "1\u00a0234\u00a0567,50", "2003. 02. 01.", "2023. 11. 25.", "2003. február 1., szombat", "2023. november 25., szombat"],
		["ja-JP", "1,234,567.50", "03/2/1", "23/11/25", "2003年02月01日（土曜日）", "2023年11月25日（土曜日）"],
		["zh-CN", "1,234,567.50", "03年2月1日", "23年11月25日", "2003年2月1日\u3000星期六", "2023年11月25日\u3000星期六"]
	]

	const languageStyle = (tag: string, kind: string, attributes: string, body: string): string => {
		const [language, country] = tag.split("-")

		return code(
			`<number:${kind} style:name="L" number:language="${language ?? ""}" number:country="${country ?? ""}"${attributes}>${body}</number:${kind}>`,
			"L"
		).code
	}

	const localDate = (tag: string, long: boolean): string =>
		languageStyle(
			tag,
			"date-style",
			' number:automatic-order="true" number:format-source="language"',
			long
				? '<number:day-of-week number:style="long"/><number:text>, </number:text><number:day/><number:text>. </number:text><number:month number:style="long" number:textual="true"/><number:text> </number:text><number:year number:style="long"/>'
				: "<number:day/><number:text>.</number:text><number:month/><number:text>.</number:text><number:year/>"
		)

	it("shows each locale's separators and own dates as LibreOffice does", () => {
		const options = { localeFor: numFmtLocaleFor, lcidSeparators: true }

		for (const [tag, number, shortEarly, shortLate, longEarly, longLate] of LIBRE_OFFICE_25_8) {
			const grouped = languageStyle(
				tag,
				"number-style",
				"",
				'<number:number number:decimal-places="2" number:min-integer-digits="1" number:grouping="true"/>'
			)
			const short = localDate(tag, false)
			const long = localDate(tag, true)

			// India's groups of two are more than a separator: shown in threes.
			expect(formatValue(1234567.5, grouped, options).text, tag).toBe(tag === "en-IN" ? "1,234,567.50" : number)
			expect(
				[37653, 45255].flatMap(day => [formatValue(day, short, options).text, formatValue(day, long, options).text]),
				tag
			).toEqual([shortEarly, longEarly, shortLate, longLate])
			// A bare "e" is a year.
			expect(long.replace(/\[[^\]]*\]|"[^"]*"|\\./g, ""), tag).not.toMatch(/e/i)
		}

		// An unlisted country takes its language's main one.
		expect(formatValue(37653, localDate("es-AR", true), options).text).toBe("sábado, 1 de febrero de 2003")
	})

	it("joins conditional maps into sections: >=0, >0 <0, and a text style's four", () => {
		const base =
			'<number:number-style style:name="P"><number:number number:decimal-places="0" number:min-integer-digits="1" number:grouping="true"/></number:number-style>' +
			'<number:number-style style:name="M"><number:text>(</number:text><number:number number:decimal-places="0" number:min-integer-digits="1" number:grouping="true"/><number:text>)</number:text></number:number-style>' +
			'<number:number-style style:name="Z"><number:text>-</number:text></number:number-style>'

		expect(
			code(
				`${base}<number:number-style style:name="N"><style:text-properties fo:color="#FF0000"/><number:text>-</number:text><number:number number:decimal-places="0" number:min-integer-digits="1"/><style:map style:condition="value()&gt;=0" style:apply-style-name="P"/></number:number-style>`,
				"N"
			).code
		).toBe("#,##0;[Red]-0;#,##0")
		expect(
			code(
				`${base}<number:text-style style:name="T"><number:text-content/><style:map style:condition="value()&gt;0" style:apply-style-name="P"/><style:map style:condition="value()&lt;0" style:apply-style-name="M"/><style:map style:condition="value()=0" style:apply-style-name="Z"/></number:text-style>`,
				"T"
			).code
		).toBe("#,##0;(#,##0);-;@")
	})

	it("keeps a condition on zero as one where the main style takes negatives beside others", () => {
		const dash = '<number:number-style style:name="Z"><number:text>-</number:text></number:number-style>'
		const integer = '<number:number number:decimal-places="0" number:min-integer-digits="1"/>'
		const positive = `<number:number-style style:name="P">${integer}</number:number-style>`
		const map = (condition: string, name: string): string =>
			`<style:map style:condition="value()${condition}" style:apply-style-name="${name}"/>`
		const read = (body: string): string =>
			code(`${dash}${positive}<number:number-style style:name="N">${body}</number:number-style>`, "N").code

		expect(read(`${integer}${map("=0", "Z")}`)).toBe("[=0]-;0")
		expect(read(`${integer}${map("&gt;0", "P")}${map("=0", "Z")}`)).toBe("[>0]0;[=0]-;0")
		// A main style left with the negatives that writes their sign itself.
		expect(read(`<number:text>-</number:text>${integer}${map("&gt;0", "P")}${map("=0", "Z")}`)).toBe("0;-0;-")
		expect(read(`<number:text>(</number:text>${integer}<number:text>)</number:text>${map("&gt;0", "P")}${map("=0", "Z")}`)).toBe(
			"0;(0);-"
		)
		// The sign between a currency and its number, or behind the number.
		expect(
			read(
				`<number:currency-symbol>CHF</number:currency-symbol><number:text>-</number:text>${integer}${map("&gt;0", "P")}${map("=0", "Z")}`
			)
		).toBe("0;[$CHF]-0;-")
		expect(read(`${integer}<number:text>-</number:text>${map("&gt;0", "P")}${map("=0", "Z")}`)).toBe("0;0-;-")
		expect(read(`<number:text>\u2212</number:text>${integer}${map("&gt;0", "P")}${map("=0", "Z")}`)).toBe('0;"\u2212"0;-')
		expect(read(`${integer}<number:text>\u2212</number:text>${map("&gt;0", "P")}${map("=0", "Z")}`)).toBe('0;0"\u2212";-')
		// A hyphen within a label is no sign.
		expect(read(`<number:text>re-check </number:text>${integer}${map("&gt;0", "P")}${map("=0", "Z")}`)).toBe('[>0]0;[=0]-;"re-check "0')
	})

	it("round-trips codes with conditions on zero, a negative keeping its sign", () => {
		for (const [format, shown] of [
			['[=0]"-";0', "-5"],
			['[=0]"-";#,##0.00', "-5.00"],
			['[=0]"";General', "-5"],
			['[>0]0;[=0]"-";0', "-5"],
			['[>0]0;[=0]"-";-0', "-5"],
			["[>0]0.0%;[=0]0.0%;-0.0%", "-500.0%"],
			['[>=1]0;[=0]"-";-0', "-5"],
			['[>=0.01]0.00;[=0]"-";-0.00', "-5.00"],
			['[=0]"-";-0', "-5"],
			["[>=1]0;-0", "-5"],
			['[=0]"-";[>0]0.0;0', "-5"],
			// A dash or a parenthesis after the number is no sign.
			['[>0]0" (net)";[=0]"-";0" (net)"', "-5 (net)"],
			['[>0]0" m-1";[=0]"-";0" m-1"', "-5 m-1"],
			['[>0]0;[=0]"-";"re-check "0', "-re-check 5"],
			['[=0]"-";[<0](0);0', "(5)"],
			["[>0]0;0.0", "5.0"],
			["[>=0]0;0.0", "5.0"],
			["[<0]0;0.0", "5"]
		] as const) {
			const written = dataStyles(format, "N")

			if ("refused" in written) throw new Error(written.refused)

			const back = readBack(written.styles, "N")

			expect(sameShown(format, back), `${format} read back as ${back}`).toBe(true)
			expect(formatValue(-5, back).text, format).toBe(shown)
		}
	})

	it("shows a number no condition takes through the main style: a text style's literals without its text", () => {
		const date =
			'<number:date-style style:name="D"><number:month number:style="long"/><number:text>/</number:text><number:day number:style="long"/><number:text>/</number:text><number:year/></number:date-style>'

		expect(
			code(
				`${date}<number:text-style style:name="T"><number:text-content/><style:map style:condition="value()&gt;0" style:apply-style-name="D"/></number:text-style>`,
				"T"
			).code
		).toBe("mm/dd/yy;;;@")
		expect(
			code(
				'<number:text-style style:name="T"><number:text>n/a </number:text><number:text-content/><style:map style:condition="value()&gt;=0" style:apply-style-name="Gone"/></number:text-style>',
				"T"
			).code
		).toBe('"n/a ";"n/a ";"n/a ";"n/a "@')
	})

	it("tags a style's language, and the formatter shows its separators only when asked", () => {
		const converted = code(
			'<number:number-style style:name="N" number:language="de" number:country="DE"><number:number number:decimal-places="2" number:min-integer-digits="1" number:grouping="true"/></number:number-style>',
			"N"
		).code

		expect(converted).toBe("[$-407]#,##0.00")
		expect(formatWith(1234.5, converted, { localeFor: numFmtLocaleFor, lcidSeparators: true }).text).toBe("1.234,50")
		expect(formatWith(1234.5, converted, { localeFor: numFmtLocaleFor }).text).toBe("1,234.50")
	})

	it("shows a style's language's month and day names whatever the app's language", () => {
		const converted = code(
			'<number:date-style style:name="D" number:language="de" number:country="DE"><number:day-of-week number:style="long"/><number:text>, </number:text><number:day/><number:text>. </number:text><number:month number:textual="true" number:style="long"/><number:text> </number:text><number:year number:style="long"/></number:date-style>',
			"D"
		).code
		const germanApp = { ...NUMFMT_EN_US, decimal: ",", group: ".", months: ["Januar"], days: ["Sonntag"] }

		expect(converted).toBe('[$-407]dddd", "d". "mmmm yyyy')
		// 46027: Monday 5 January 2026.
		expect(formatWith(46027, converted, { localeFor: numFmtLocaleFor }).text).toBe("Montag, 5. Januar 2026")
		expect(formatWith(46027, converted, { localeFor: numFmtLocaleFor, locale: germanApp }).text).toBe("Montag, 5. Januar 2026")
		expect(formatWith(46027, "dddd, d. mmmm yyyy", { localeFor: numFmtLocaleFor }).text).toBe("Monday, 5. January 2026")
	})

	it("gives one formatter locale per locale id, and none for an id with sort bits", () => {
		const german = numFmtLocaleFor(0x407)

		expect(german).toMatchObject({ decimal: ",", group: "." })
		expect(numFmtLocaleFor(0x407)).toBe(german)
		expect(numFmtLocaleFor(0x10407)).toBeUndefined()
		expect(numFmtLocaleFor(0x10407)).toBeUndefined()
	})

	it("names what a code cannot say and shows the rest", () => {
		const quarter = code(
			'<number:date-style style:name="Q"><number:quarter/><number:text> </number:text><number:year number:style="long"/></number:date-style>',
			"Q"
		)

		expect(quarter).toEqual({ code: " yyyy", held: ["quarter"] })
		expect(
			code(
				'<number:number-style style:name="C"><style:text-properties fo:color="#123456"/><number:number number:decimal-places="0" number:min-integer-digits="1"/></number:number-style>',
				"C"
			).held
		).toEqual(["color"])
	})
})

describe("LibreOffice's Standard format", () => {
	it("shows up to fifteen significant digits without a precision", () => {
		expect(formatStandard(3901626.79293667, -1)).toBe("3901626.79293667")
		expect(formatStandard(0.1 + 0.2, -1)).toBe("0.3")
		expect(formatStandard(1e20, -1)).toBe("1E+20")
		expect(formatStandard(-0.000123, -1)).toBe("-0.000123")
	})

	it("rounds to a precision and drops trailing zeros", () => {
		expect(formatStandard(0.967, 2)).toBe("0.97")
		expect(formatStandard(0.7, 2)).toBe("0.7")
		expect(formatStandard(16, 2)).toBe("16")
		expect(formatStandard(-0.001, 2)).toBe("0")
	})

	it("replaces General's eleven characters when the option is given", () => {
		expect(formatValue(3901626.79293667, "General", {}).text).toBe("3901626.793")
		expect(formatValue(3901626.79293667, "General", { standardPrecision: -1 }).text).toBe("3901626.79293667")
		expect(formatValue(-2.5, "General", { standardPrecision: 2, locale: { ...NUMFMT_EN_US, decimal: "," } }).text).toBe("-2,5")
	})
})
