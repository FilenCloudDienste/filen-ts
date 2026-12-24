import { describe, expect, it } from "vitest"
import { strFromU8, unzipSync } from "fflate"
import { bytesSource, OpcPackage } from "@filen/office/core/opc"
import { convertSheet } from "../core/ods/convert/index"
import { odsBytes, table, type OdsParts } from "./odsFixtures"

// What an .ods shows and its .xlsx copy keeps: the whole font of a formatted word, whole indent levels, the height and
// visibility of empty rows formatted across the sheet, and parts compressed.

async function xlsx(parts: OdsParts): Promise<Uint8Array> {
	const result = await convertSheet(odsBytes(parts), "ods", "xlsx")

	if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

	return result.bytes
}

function part(bytes: Uint8Array, name: string): string {
	return strFromU8(unzipSync(bytes)[name] ?? new Uint8Array(0))
}

const cellStyle = (name: string, properties: string): string =>
	`<style:style style:name="${name}" style:family="table-cell" style:parent-style-name="Default">${properties}</style:style>`
const rich = (style: string, paragraph: string): string =>
	`<table:table-cell table:style-name="${style}" office:value-type="string"><text:p>${paragraph}</text:p></table:table-cell>`

describe("a formatted word in an .ods cell as .xlsx", () => {
	const automatic =
		cellStyle(
			"red",
			'<style:text-properties style:font-name="Georgia" fo:font-family="Georgia" fo:font-size="24pt" fo:font-weight="bold" fo:color="#ff0000"/>'
		) +
		cellStyle("small", '<style:text-properties fo:font-size="8pt"/>') +
		'<style:style style:name="T1" style:family="text"><style:text-properties fo:font-style="italic"/></style:style>' +
		'<style:style style:name="T2" style:family="text"><style:text-properties fo:font-weight="normal"/></style:style>'

	it("has the cell's font with what the span sets, and drops what the span turns off", async () => {
		const strings = part(
			await xlsx({
				automatic,
				body: table(
					"S",
					`<table:table-row>${rich("red", 'a<text:span text:style-name="T1">slanted</text:span><text:span text:style-name="T2">plain</text:span>')}</table:table-row>`
				)
			}),
			"xl/sharedStrings.xml"
		)

		expect(strings).toContain(
			'<r><t>a</t></r><r><rPr><b/><i/><sz val="24"/><color rgb="FFFF0000"/><rFont val="Georgia"/></rPr><t>slanted</t></r><r><rPr><sz val="24"/><color rgb="FFFF0000"/><rFont val="Georgia"/></rPr><t>plain</t></r>'
		)
	})

	it("has none of the cell's effects and colour where LibreOffice writes them off", async () => {
		const strings = part(
			await xlsx({
				automatic:
					cellStyle(
						"loud",
						'<style:text-properties style:font-name="Georgia" fo:font-family="Georgia" fo:font-size="11pt" fo:font-weight="bold" fo:font-style="italic" fo:color="#ff0000" style:text-underline-style="solid" style:text-line-through-style="solid" style:text-line-through-type="single" style:text-outline="true" fo:text-shadow="1pt 1pt"/>'
					) +
					'<style:style style:name="T1" style:family="text"><style:text-properties style:use-window-font-color="true" style:text-outline="false" style:text-line-through-type="none" fo:font-style="normal" fo:text-shadow="none" style:text-underline-style="none" fo:font-weight="normal"/></style:style>',
				body: table("S", `<table:table-row>${rich("loud", 'a<text:span text:style-name="T1">plain</text:span>')}</table:table-row>`)
			}),
			"xl/sharedStrings.xml"
		)

		expect(strings).toContain('<r><t>a</t></r><r><rPr><sz val="11"/><rFont val="Georgia"/></rPr><t>plain</t></r>')
	})

	it("is a string of its own per format of the cells holding it, one for cells of the same", async () => {
		const span = 'a<text:span text:style-name="T1">b</text:span>'
		const bytes = await xlsx({
			automatic,
			body: table("S", `<table:table-row>${rich("red", span)}${rich("small", span)}${rich("red", span)}</table:table-row>`)
		})
		const strings = part(bytes, "xl/sharedStrings.xml")

		expect([...strings.matchAll(/<i\/><sz val="(\d+)"/g)].map(match => match[1])).toEqual(expect.arrayContaining(["24", "8"]))
		expect(part(bytes, "xl/worksheets/sheet1.xml").match(/t="s"/g)?.length).toBe(3)
	})
})

describe("an .ods indent as .xlsx", () => {
	it("is a whole number of levels, at least one", async () => {
		const margins = ["0.0347in", "0.1043in", "0.353cm", "0.706cm", "30pt"]
		const styles = part(
			await xlsx({
				automatic: margins
					.map((margin, k) =>
						cellStyle(`i${String(k)}`, `<style:paragraph-properties fo:text-align="start" fo:margin-left="${margin}"/>`)
					)
					.join(""),
				body: table("S", `<table:table-row>${margins.map((_, k) => rich(`i${String(k)}`, "x")).join("")}</table:table-row>`)
			}),
			"xl/styles.xml"
		)

		expect([...styles.matchAll(/ indent="([^"]*)"/g)].map(match => match[1])).toEqual(["1", "1", "1", "2", "3"])
	})
})

describe("an empty .ods row formatted across the sheet as .xlsx", () => {
	const across = '<table:table-cell table:style-name="yellow" table:number-columns-repeated="16384"/>'
	const plain = '<table:table-cell table:number-columns-repeated="16384"/>'
	const parts = (rows: string): OdsParts => ({
		automatic:
			cellStyle("yellow", '<style:table-cell-properties fo:background-color="#ffff00"/>') +
			'<style:style style:name="tall" style:family="table-row"><style:table-row-properties style:row-height="2cm" style:use-optimal-row-height="false"/></style:style>',
		body: table(
			"S",
			`<table:table-row><table:table-cell office:value-type="float" office:value="1"><text:p>1</text:p></table:table-cell></table:table-row>${rows}`,
			'<table:table-column table:number-columns-repeated="16384"/>'
		)
	})
	const row = (sheet: string, r: number): string => new RegExp(`<row r="${String(r)}"[^>]*>`).exec(sheet)?.[0] ?? ""

	it("keeps its height, its hidden state and its outline level", async () => {
		const sheet = part(
			await xlsx(
				parts(
					`<table:table-row table:style-name="tall">${across}</table:table-row>` +
						`<table:table-row table:visibility="collapse">${across}</table:table-row>` +
						`<table:table-row-group><table:table-row>${across}</table:table-row></table:table-row-group>`
				)
			),
			"xl/worksheets/sheet1.xml"
		)

		expect(row(sheet, 2)).toMatch(/ s="[1-9]\d*" customFormat="1" ht="56\.69\d*" customHeight="1"/)
		expect(row(sheet, 3)).toMatch(/ s="[1-9]\d*" customFormat="1".* hidden="1"/)
		expect(row(sheet, 4)).toMatch(/ s="[1-9]\d*" customFormat="1".* outlineLevel="1"/)
	})

	it("keeps those of a row without a format where the others' is the columns'", async () => {
		const sheet = part(
			await xlsx(
				parts(
					`<table:table-row table:style-name="tall">${plain}</table:table-row>` +
						`<table:table-row table:visibility="collapse">${plain}</table:table-row>` +
						`<table:table-row table:number-rows-repeated="1048573">${across}</table:table-row>`
				)
			),
			"xl/worksheets/sheet1.xml"
		)

		expect(sheet).toMatch(/<col [^>]*max="16384"[^>]*style="[1-9]/)
		expect(row(sheet, 2)).toMatch(/ ht="56\.69\d*" customHeight="1"/)
		expect(row(sheet, 3)).toContain('hidden="1"')
	})
})

describe("the parts of an .xlsx made from an .ods", () => {
	it("are deflated, but for pictures compressed already", async () => {
		const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, ...Array.from({ length: 600 }, () => 7)])
		const note = "<office:annotation><text:p>a note that repeats</text:p></office:annotation>"
		const bytes = await xlsx({
			body: table(
				"S",
				`<table:table-row><table:table-cell>${note}<draw:frame svg:width="1cm" svg:height="1cm" svg:x="0cm" svg:y="0cm"><draw:image xlink:href="Pictures/a.png"/></draw:frame></table:table-cell></table:table-row>${`<table:table-row><table:table-cell office:value-type="string">${note}<text:p>x</text:p></table:table-cell></table:table-row>`.repeat(50)}`
			),
			extra: [{ name: "Pictures/a.png", data: png }]
		})
		const opc = await OpcPackage.open(bytesSource(bytes))
		const methods = new Map(opc.zip.entries.map(entry => [entry.name, entry.method]))
		const stored = [...methods].filter(([, method]) => method === 0).map(([name]) => name)

		expect(stored).toEqual([expect.stringMatching(/^xl\/media\/.*\.png$/)])
		expect([...methods.keys()].some(name => name.endsWith(".vml"))).toBe(true)
		expect([...methods.keys()].some(name => /comments/.test(name))).toBe(true)
	})
})
