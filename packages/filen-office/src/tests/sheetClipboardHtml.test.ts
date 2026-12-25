import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { SHEET_CLIPBOARD_BLOCK_TAGS } from "@filen/shared/dom/sheetClipboardSanitizer"
import { clipboardHtml, parseClipboardHtml, type ClipCell, type ClipTable } from "../core/sheet/clipboard/html"
import { r1c1ToA1 } from "../core/sheet/clipboard/r1c1"
import { CellFlag, SHEET_MAX_EDIT_CELLS, type SheetSessionApi } from "../core/sheet/protocol"
import { firstTile, openFixture, savedBytes, tileEntry } from "./sheetSessionFixtures"
import { openKeys, sheetBody } from "./sheetKeysFixtures"
import { budget } from "./timing"

// Clipboard HTML in and out: LibreOffice's (captured from 7.5 and 26.8, "HTML (StarCalc)", the filter its clipboard
// uses, from fixtures/sheet-clipboard/source.fods), Google Sheets' attributes (data-sheets-*, as LibreOffice 26.8
// also writes them), Excel's HTML conventions (x:num, class rules with mso-number-format; built by hand, Excel is
// never run here), a plain web table, and this app's own; R1C1 formulas; and sessions pasting and copying.

const FIXTURES = join(import.meta.dirname, "fixtures", "sheet-clipboard")

function table(html: string): ClipTable {
	const parsed = parseClipboardHtml(html, SHEET_MAX_EDIT_CELLS)

	if (parsed === null || parsed === "tooLarge") throw new Error(`no table: ${String(parsed)}`)

	return parsed
}

function at(parsed: ClipTable, row: number, col: number): ClipCell {
	const cell = parsed.cells.find(found => found.row === row && found.col === col)

	if (cell === undefined) throw new Error(`no cell ${String(row)},${String(col)}`)

	return cell
}

describe("LibreOffice clipboard HTML", () => {
	for (const version of ["7.5", "26.8"])
		it(`reads ${version}'s values, number formats and formats`, () => {
			const parsed = table(readFileSync(join(FIXTURES, `libreoffice-${version}.html`), "utf8"))

			expect([parsed.rows, parsed.cols]).toEqual([3, 4])
			expect(at(parsed, 0, 0).value).toEqual({ kind: version === "7.5" ? "typed" : "text", text: "Name & <id>" })
			expect(at(parsed, 0, 0).format).toMatchObject({ bold: true, color: 0xc00000 })
			expect(at(parsed, 0, 1).value).toEqual({ kind: "number", value: 1234.5678 })
			expect(at(parsed, 0, 1).format).toMatchObject({ fill: 0xffff00, numFmt: "#,##0.00" })
			expect(at(parsed, 0, 1).borders).toEqual({
				top: { style: "thin", color: 0 },
				right: { style: "thin", color: 0 },
				bottom: { style: "thin", color: 0 },
				left: { style: "thin", color: 0 }
			})
			expect(at(parsed, 0, 2).value).toEqual({ kind: "number", value: 45306 })
			expect(at(parsed, 0, 2).format).toMatchObject({ italic: true, align: "center", numFmt: "yyyy-mm-dd" })
			expect(at(parsed, 0, 3).value).toEqual({ kind: "number", value: 0.125 })
			expect(at(parsed, 0, 3).format?.numFmt).toBe("0.0%")
			expect(at(parsed, 1, 0).value).toEqual(version === "7.5" ? { kind: "typed", text: "007" } : { kind: "text", text: "007" })
			expect(at(parsed, 1, 1).formula).toEqual(version === "7.5" ? null : { kind: "r1c1", text: "=R[-1]C*2" })
			expect(at(parsed, 1, 2).value).toEqual(
				version === "7.5" ? { kind: "typed", text: "line one\nline two" } : { kind: "text", text: "line one\nline two" }
			)
			expect(at(parsed, 1, 2).format?.underline).toBe("single")
			expect(at(parsed, 1, 3).value).toEqual({ kind: "boolean", value: true })
			expect(at(parsed, 1, 3).format?.numFmt).toBeUndefined()
			// colspan=2: the covered cell is there, empty, and the next cell after it.
			expect(at(parsed, 2, 1).value).toEqual({ kind: "empty" })
			expect(at(parsed, 2, 2).value).toEqual({ kind: "number", value: -3 })
		})
})

// Google Sheets' clipboard markup (its attributes as LibreOffice 26.8 reproduces them above).
const SHEETS =
	'<google-sheets-html-origin><style type="text/css"><!--td {border: 1px solid #cccccc;}br {mso-data-placement:same-cell;}--></style>' +
	'<table xmlns="http://www.w3.org/1999/xhtml" cellspacing="0" cellpadding="0" dir="ltr" border="1" style="table-layout:fixed;font-size:10pt;font-family:Arial;width:0px;border-collapse:collapse;border:none">' +
	'<colgroup><col width="100"/><col width="100"/></colgroup><tbody>' +
	'<tr style="height:21px;"><td style="overflow:hidden;padding:2px 3px 2px 3px;vertical-align:bottom;text-align:right;" data-sheets-value="{&quot;1&quot;:3,&quot;3&quot;:2.5}">2.5</td>' +
	'<td style="overflow:hidden;padding:2px 3px 2px 3px;vertical-align:bottom;font-weight:bold;" data-sheets-value="{&quot;1&quot;:2,&quot;2&quot;:&quot;0042&quot;}">0042</td></tr>' +
	'<tr style="height:21px;"><td style="overflow:hidden;padding:2px 3px 2px 3px;vertical-align:bottom;text-align:right;" data-sheets-value="{&quot;1&quot;:3,&quot;3&quot;:5}" data-sheets-formula="=R[-1]C[0]*2">5</td>' +
	'<td style="overflow:hidden;padding:2px 3px 2px 3px;vertical-align:bottom;background-color:#d9ead3;" data-sheets-value="{&quot;1&quot;:3,&quot;3&quot;:0.25}" data-sheets-numberformat="{&quot;1&quot;:3,&quot;2&quot;:&quot;0.00%&quot;,&quot;3&quot;:1}" data-sheets-formula="=SUM(R[-1]C[-1]:R[0]C[-1])/10">25.00%</td></tr>' +
	"</tbody></table></google-sheets-html-origin>"

describe("Google Sheets clipboard HTML", () => {
	it("reads typed values, R1C1 formulas, number formats, the table's font, and no gridline borders", () => {
		const parsed = table(SHEETS)

		expect(at(parsed, 0, 0).value).toEqual({ kind: "number", value: 2.5 })
		expect(at(parsed, 0, 0).format).toMatchObject({ font: "Arial", size: 10, align: "right", valign: "bottom" })
		expect(at(parsed, 0, 0).borders).toBeNull()
		expect(at(parsed, 0, 1).value).toEqual({ kind: "text", text: "0042" })
		expect(at(parsed, 0, 1).format?.bold).toBe(true)
		expect(at(parsed, 1, 0).formula).toEqual({ kind: "r1c1", text: "=R[-1]C[0]*2" })
		expect(at(parsed, 1, 1).format).toMatchObject({ fill: 0xd9ead3, numFmt: "0.00%" })
	})
})

// Excel's HTML conventions: class rules in the style element, x:num values, CSS-escaped mso-number-format.
const EXCEL =
	'<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><head>' +
	'<style><!--table {mso-displayed-decimal-separator:"\\.";}\n' +
	"td {padding-top:1px; color:black; font-size:11.0pt; font-family:Calibri, sans-serif; vertical-align:bottom; white-space:nowrap;}\n" +
	'.xl65 {mso-number-format:"\\#\\,\\#\\#0\\.00_ \\;\\[Red\\]\\-\\#\\,\\#\\#0\\.00\\ "; font-weight:700;}\n' +
	'.xl66 {mso-number-format:"Short Date"; text-align:center; border:.5pt solid windowtext; background:#FFC000; mso-pattern:black none;}\n' +
	".xl67 {white-space:normal; font-style:italic; text-decoration:underline; text-underline-style:double;}\n" +
	"--></style></head><body><table border=0 cellpadding=0 cellspacing=0 width=128>" +
	'<tr height=20><td class=xl65 align=right x:num="-1234.5">-1,234.50 </td><td class=xl66 x:num="45306">1/15/2024</td></tr>' +
	'<tr height=40><td class=xl67>two<br style="mso-data-placement:same-cell" />lines</td><td x:str="=not a formula">=not a formula</td></tr>' +
	"</table></body></html>"

describe("Excel-style clipboard HTML", () => {
	it("reads class rules, escaped number formats, x:num and x:str", () => {
		const parsed = table(EXCEL)

		expect(at(parsed, 0, 0).value).toEqual({ kind: "number", value: -1234.5 })
		expect(at(parsed, 0, 0).format).toMatchObject({ bold: true, numFmt: "#,##0.00_ ;[Red]-#,##0.00 ", font: "Calibri", size: 11 })
		// Black (Excel's "color:black" default) is automatic text: no colour.
		expect(at(parsed, 0, 0).format?.color).toBeUndefined()
		expect(at(parsed, 0, 1).value).toEqual({ kind: "number", value: 45306 })
		expect(at(parsed, 0, 1).format).toMatchObject({ numFmt: "m/d/yyyy", align: "center", fill: 0xffc000 })
		expect(at(parsed, 0, 1).borders?.left).toEqual({ style: "thin" })
		expect(at(parsed, 1, 0).value).toEqual({ kind: "typed", text: "two\nlines" })
		expect(at(parsed, 1, 0).format).toMatchObject({ wrap: true, italic: true, underline: "double" })
		expect(at(parsed, 1, 1).value).toEqual({ kind: "text", text: "=not a formula" })
	})
})

describe("clipboard HTML reading", () => {
	it("reads a plain web table as typed text, its whitespace laid out, a cell wholly in <b> bold", () => {
		const parsed = table(
			"<p>before</p><table><tr><th>  Price\n </th><th><b>Qty</b></th></tr><tr><td>1,250.00</td><td><b>x</b> y</td></tr></table>"
		)

		expect(at(parsed, 0, 0).value).toEqual({ kind: "typed", text: "Price" })
		expect(at(parsed, 0, 1).format?.bold).toBe(true)
		expect(at(parsed, 1, 0).value).toEqual({ kind: "typed", text: "1,250.00" })
		expect(at(parsed, 1, 1).format).toBeNull()
	})

	it("reads a colour by any CSS name", () => {
		const parsed = table(
			'<table><tr><td style="color:DarkRed;background-color:cyan">a</td><td style="color:windowtext">b</td></tr></table>'
		)

		expect(at(parsed, 0, 0).format).toMatchObject({ color: 0x8b0000, fill: 0x00ffff })
		expect(at(parsed, 0, 1).format?.color).toBeUndefined()
	})

	it("skips scripts, comments and nested tables' structure, and lays out row spans", () => {
		const parsed = table(
			"<table><tr><td rowspan=2>a<script>alert(1)</script><!-- <td>x</td> --></td><td>b<table><tr><td>in</td></tr></table></td></tr><tr><td>c</td></tr></table>"
		)

		expect(at(parsed, 0, 0).value).toEqual({ kind: "typed", text: "a" })
		expect(at(parsed, 0, 1).value).toEqual({ kind: "typed", text: "b\nin" })
		expect(at(parsed, 1, 0).value).toEqual({ kind: "empty" })
		expect(at(parsed, 1, 1).value).toEqual({ kind: "typed", text: "c" })
	})

	it("collapses the source's line breaks as a browser does, breaking lines at br, blocks and preserved text", () => {
		const text = (cell: string, attributes = ""): string => {
			const html = `<style>.w{white-space:Pre-Wrap}</style><table><tr><td${attributes}>${cell}</td></tr></table>`
			const { value } = at(table(html), 0, 0)

			return value.kind === "typed" ? value.text : value.kind
		}

		expect(text("A long description\n   wrapped in source")).toBe("A long description wrapped in source")
		expect(text("folded\r\n  by Excel", ' style="white-space:nowrap"')).toBe("folded by Excel")
		expect(text("\n  <span>1,250</span>\n  <span>USD</span>\n")).toBe("1,250 USD")
		expect(text("a<br>\n b")).toBe("a\nb")
		expect(text("a<br><br>b")).toBe("a\n\nb")
		expect(text("\n<p>a</p>\n<p>b</p>\n")).toBe("a\nb")
		expect(text("<div>a</div>\n\t<div>b</div>")).toBe("a\nb")
		expect(text("a&nbsp;&nbsp;b")).toBe("a  b")
		expect(text("a\nb", ' style="white-space:pre-wrap"')).toBe("a\nb")
		expect(text("a\nb", ' class="w"')).toBe("a\nb")
		expect(text('<span style="white-space:pre-line">a\nb</span>\nc')).toBe("a\nb c")
		expect(text("<pre>a\nb</pre>")).toBe("a\nb")
		expect(text('<pre style="white-space:normal">a\nb</pre>')).toBe("a b")
		expect(text("<ul>\n<li>a</li>\n<li>b</li>\n</ul>")).toBe("a\nb")
		expect(text("<dl>\n<dt>Key</dt>\n<dd>val</dd>\n</dl>")).toBe("Key\nval")
		expect(text("<dl><dt>Key</dt><dd>val</dd></dl>")).toBe("Key\nval")
		expect(text("a<hr>b<blockquote>c</blockquote>d")).toBe("a\nb\nc\nd")
		// A nested table, its rows and their blocks are lines of their own, preserved text in it included.
		expect(text("a<table>\n<tr><td>b</td>\n<td>c</td></tr>\n<tr><td><p>d</p>\n<p>e</p></td></tr>\n</table>f")).toBe("a\nb c\nd\ne\nf")
		expect(text("<table><tr><td>x\n<p>y</p></td></tr></table>")).toBe("x\ny")
		// Its cells stay apart without whitespace between them in the source.
		expect(text("a<table><tr><td>b</td><td>c</td></tr><tr><th>1</th><td>2</td></tr></table>")).toBe("a\nb c\n1 2")
		expect(text("<table><tr><td><pre>1\n2</pre><span>3\n4</span></td></tr></table>5\n6")).toBe("1\n2\n3 4\n5 6")
		expect(text('<table><tr><td style="white-space:pre">1\n2</td></tr></table>')).toBe("1\n2")
		// A style element in a preserved run leaves the run's end where it is.
		expect(text("<table><tr><td><pre><style>i{}</style>1\n2</pre>3\n4</td></tr></table>")).toBe("1\n2\n3 4")
	})

	it("breaks lines at every block element the sanitizer keeps", () => {
		for (const tag of SHEET_CLIPBOARD_BLOCK_TAGS) {
			const block = tag === "hr" ? "b<hr>" : `<${tag}>b</${tag}>`

			expect(at(table(`<table><tr><td>a${block}c</td></tr></table>`), 0, 0).value, tag).toEqual({
				kind: "typed",
				text: tag === "hr" ? "ab\nc" : "a\nb\nc"
			})
		}
	})

	it("reads preserved line breaks from white-space-collapse, the later and nearest of it and white-space", () => {
		const text = (cell: string, attributes = "", row = ""): string => {
			const html = `<style>.k{white-space-collapse:preserve}</style><table style="white-space:normal"><tr${row}><td${attributes}>${cell}</td></tr></table>`
			const { value } = at(table(html), 0, 0)

			return value.kind === "typed" ? value.text : value.kind
		}

		expect(text('<span style="white-space-collapse: preserve;">a\nb</span>\nc')).toBe("a\nb c")
		expect(text('<span class="k">a\nb</span>')).toBe("a\nb")
		expect(text("a\nb", ' style="white-space-collapse: preserve-breaks;"')).toBe("a\nb")
		expect(text("a\nb", ' style="white-space: preserve nowrap"')).toBe("a\nb")
		expect(text("a\nb", "", ' style="white-space-collapse:break-spaces"')).toBe("a\nb")
		expect(text("a\nb", ' style="white-space:normal"', ' style="white-space-collapse:preserve"')).toBe("a b")
		expect(text("a\nb", ' style="white-space-collapse:preserve;white-space:nowrap"')).toBe("a b")
		expect(text("a\nb", ' style="white-space:pre;white-space-collapse:collapse"')).toBe("a b")
		expect(text('<pre style="white-space-collapse:collapse">a\nb</pre>')).toBe("a b")
	})

	it("reads the default alignment a browser puts on a copied table as none", () => {
		const parsed = table(
			'<table style="color: rgb(0, 0, 0); text-align: Start; white-space: normal;"><tr><td>42</td><td align="right">n/a</td>' +
				'<td align="center">c</td><td style="text-align:right">7</td><td style="text-align:start">8</td></tr></table>'
		)

		expect([0, 1, 2, 3, 4].map(col => at(parsed, 0, col).format?.align)).toEqual([undefined, "right", "center", "right", undefined])
	})

	it("takes a row's default alignment over the table's, and a cell's align attribute over both", () => {
		const parsed = table(
			'<table style="text-align:center"><tr><td>a</td><td align="right">b</td><td align="left">c</td></tr>' +
				'<tr style="text-align:start"><td>a</td><td align="right">b</td></tr></table>'
		)

		expect([0, 1, 2].map(col => at(parsed, 0, col).format?.align)).toEqual(["center", "right", undefined])
		expect([0, 1].map(col => at(parsed, 1, col).format?.align)).toEqual([undefined, "right"])
	})

	it("fills cells with the background of their row, else of the table, but never with inherited white", () => {
		const fills = (html: string) => table(html).cells.map(cell => cell.format?.fill)
		// A dark page's table, as Chromium copies it.
		const dark = table(
			'<table style="color: rgb(230, 237, 243); background-color: rgb(13, 17, 23)"><tr><td>a</td></tr>' +
				'<tr style="background: rgb(22, 27, 34);"><td>b</td></tr></table>'
		)

		expect(dark.cells.map(cell => cell.format)).toEqual([
			{ color: 0xe6edf3, fill: 0x0d1117 },
			{ color: 0xe6edf3, fill: 0x161b22 }
		])
		expect(fills('<table bgcolor="#00ff00"><tr bgcolor="#ff0000"><td>a</td></tr><tr><td>b</td></tr></table>')).toEqual([
			0xff0000, 0x00ff00
		])
		// A cell's own background, shorthand or not, over the row's; a transparent one shows the row's.
		expect(
			fills(
				'<table><tr style="background-color:#111111"><td style="background:#00ff00">a</td><td bgcolor="#0000ff">b</td>' +
					'<td style="background:transparent">c</td><td style="background:#ffffff">d</td></tr></table>'
			)
		).toEqual([0x00ff00, 0x0000ff, 0x111111, 0xffffff])
		// A translucent row shows the table's; a white one is no fill, not the table's.
		expect(
			fills(
				'<table style="background-color:#0d1117"><tr style="background:rgba(255, 255, 255, 0.04)"><td>a</td></tr>' +
					'<tr style="background-color:#fff"><td>b</td></tr></table>'
			)
		).toEqual([0x0d1117, undefined])
		expect(fills('<table style="background-color: rgb(255, 255, 255)"><tr><td>a</td></tr></table>')).toEqual([undefined])
	})

	it("reads a cell's nearest background, however it is written", () => {
		const parsed = table(
			'<style>td{background-color:#00ff00}</style><table><tr><td style="background:#ff0000">a</td>' +
				'<td bgcolor="#ff0000" style="background:#0000ff">b</td><td>c</td></tr></table>'
		)

		expect(parsed.cells.map(cell => cell.format?.fill)).toEqual([0xff0000, 0x0000ff, 0x00ff00])
	})

	it("gives a Google Sheets date format without a pattern its default one", () => {
		const cell = (type: number): string =>
			`<td data-sheets-value="{&quot;1&quot;:3,&quot;3&quot;:45306.5}" data-sheets-numberformat="{&quot;1&quot;:${String(type)}}">x</td>`
		const parsed = table(`<table><tr>${[5, 6, 7, 2].map(cell).join("")}</tr></table>`)

		expect(parsed.cells.map(found => found.format?.numFmt)).toEqual(["m/d/yyyy", "h:mm:ss AM/PM", "m/d/yyyy h:mm:ss", undefined])
	})

	it("is null without a table and refuses more cells than one edit takes", () => {
		expect(parseClipboardHtml("<p>text only</p>", 10)).toBeNull()
		expect(parseClipboardHtml("<table><tr><td>1</td><td>2</td><td>3</td></tr></table>", 2)).toBe("tooLarge")
	})

	it("leaves out a number format or font a workbook cannot hold", () => {
		const parsed = table(
			"<table><tr><td style=\"mso-number-format:&quot;0.00&quot;0&quot;;font-family:'\u0001bad'\">1</td></tr></table>"
		)

		expect(at(parsed, 0, 0).format?.numFmt).toBeUndefined()
		expect(at(parsed, 0, 0).format?.font).toBeUndefined()
	})

	it("reads pathological markup in linear time", () => {
		const started = performance.now()

		expect(parseClipboardHtml("<".repeat(400_000) + "<table".repeat(50_000) + '<td x="'.repeat(20_000), 1000)).not.toBe("tooLarge")
		expect(performance.now() - started).toBeLessThan(budget(2000))
	})
})

describe("R1C1 formulas", () => {
	it("become A1 for the cell they are pasted into", () => {
		expect(r1c1ToA1("R[-1]C[0]*2", 4, 2)).toBe("C4*2")
		expect(r1c1ToA1("SUM(R[-3]C:R[-1]C)", 10, 0)).toBe("SUM(A8:A10)")
		expect(r1c1ToA1("R1C1+R2C[1]", 0, 0)).toBe("$A$1+B$2")
		expect(r1c1ToA1("SUM(C[-1]:C[-1])", 0, 3)).toBe("SUM(C:C)")
		expect(r1c1ToA1("SUM(R[1]:R[2])", 0, 0)).toBe("SUM(2:3)")
		expect(r1c1ToA1("'Sheet R1C1'!R[0]C[0]&\"R1C1\"", 1, 1)).toBe("'Sheet R1C1'!B2&\"R1C1\"")
		expect(r1c1ToA1("ROUND(RC[-1],2)+COUNT(R1C)", 2, 2)).toBe("ROUND(B3,2)+COUNT(C$1)")
		expect(r1c1ToA1("R[-5]C", 2, 0)).toBe("#REF!")
	})
})

describe("clipboard HTML writing", () => {
	it("escapes text, writes formats, values and formulas as the readers above take them back", () => {
		const html = clipboardHtml(
			1,
			3,
			{ row: 4, col: 2 },
			(_row, col) =>
				col === 0
					? {
							text: "a<b>&\nc",
							value: { kind: "text", text: "a<b>&\nc" },
							formula: null,
							style: { bold: true, fill: 0xffff00 },
							numFmt: "General"
						}
					: col === 1
						? {
								text: "12.50",
								value: { kind: "number", value: 12.5 },
								formula: "=C5*2",
								style: { font: 'Odd "Font";', top: { style: "medium", color: 0xff0000 } },
								numFmt: '0.00;"neg"'
							}
						: null,
			1_000_000
		)

		expect(html).not.toBeNull()

		const parsed = table(html ?? "")

		expect(at(parsed, 0, 0).value).toEqual({ kind: "text", text: "a<b>&\nc" })
		expect(at(parsed, 0, 0).format).toMatchObject({ bold: true, fill: 0xffff00 })
		expect(at(parsed, 0, 1).value).toEqual({ kind: "number", value: 12.5 })
		expect(at(parsed, 0, 1).formula).toEqual({ kind: "a1", text: "=C5*2", row: 4, col: 3 })
		expect(at(parsed, 0, 1).format).toMatchObject({ font: 'Odd "Font";', numFmt: '0.00;"neg"' })
		expect(at(parsed, 0, 1).borders).toEqual({ top: { style: "medium", color: 0xff0000 } })
		expect(at(parsed, 0, 2).value).toEqual({ kind: "empty" })
	})

	it("gives up past its length", () => {
		expect(
			clipboardHtml(
				100,
				1,
				{ row: 0, col: 0 },
				() => ({ text: "x", value: { kind: "typed", text: "x" }, formula: null, style: {}, numFmt: "General" }),
				500
			)
		).toBeNull()
	})
})

async function texts(
	session: SheetSessionApi,
	cells: readonly (readonly [number, number])[]
): Promise<{ text: string; input: string | null }[]> {
	const tile = await firstTile(session, 0)

	return cells.map(([row, col]) => {
		const entry = tileEntry(tile, row, col)

		return { text: entry?.text ?? "", input: entry?.input ?? null }
	})
}

describe("clipboard HTML in sessions", () => {
	it("pastes LibreOffice's table with its values, formulas, number formats and formats, as one undo step", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([["old"]]) }] })
		const html = readFileSync(join(FIXTURES, "libreoffice-26.8.html"), "utf8")
		const result = await session.command({ type: "clipboard.pasteHtml", sheet: 0, at: { row: 0, col: 0 }, html, text: "" })

		expect(result.ok).toBe(true)
		expect(result.ok ? result.change.selection?.ranges : null).toEqual([{ startRow: 0, startCol: 0, endRow: 2, endCol: 3 }])
		expect(
			await texts(session, [
				[0, 0],
				[0, 1],
				[0, 2],
				[0, 3],
				[1, 0],
				[1, 1],
				[1, 3]
			])
		).toEqual([
			{ text: "Name & <id>", input: null },
			{ text: "1,234.57", input: "1234.5678" },
			{ text: "2024-01-15", input: null },
			{ text: "12.5%", input: null },
			{ text: "007", input: null },
			{ text: "2469.1356", input: "=B1*2" },
			{ text: "TRUE", input: null }
		])

		const tile = await firstTile(session, 0)

		expect(tileEntry(tile, 0, 0)?.style).not.toBe(0)

		await session.undo()
		expect((await texts(session, [[0, 0]]))[0]?.text).toBe("old")

		const reopened = await openFixture(await savedBytes(session))

		expect((await texts(reopened.session, [[0, 0]]))[0]?.text).toBe("old")
	})

	it("copies a range as HTML another session pastes with formats, formulas moved, text kept text", async () => {
		const body =
			'<sheetData><row r="1"><c r="A1" s="1"><v>45306</v></c><c r="B1" t="inlineStr"><is><t>007</t></is></c><c r="C1"><f>A1+1</f><v>45307</v></c></row></sheetData>'
		const source = await openFixture({ sheets: [{ name: "S", body }] })
		const copied = await source.session.query("copyHtml", { sheet: 0, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 2 } })

		expect(copied.html).toContain("data-filen-formula")

		const target = await openKeys({ sheets: [{ name: "T", body: sheetBody([]) }] })

		await target.session.command({ type: "clipboard.pasteHtml", sheet: 0, at: { row: 3, col: 1 }, html: copied.html ?? "", text: "" })

		expect(
			await texts(target.session, [
				[3, 1],
				[3, 2],
				[3, 3]
			])
		).toEqual([
			{ text: "1/15/2024", input: expect.any(String) as string },
			{ text: "007", input: null },
			{ text: expect.any(String) as string, input: "=B4+1" }
		])
	})

	it("pastes the session's own copy as a copy when the clip still matches, and text without a table as TSV", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[{ f: "1+1", v: 2 }]]) }] })
		const copy = await session.query("copy", { sheet: 0, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }, cut: false })

		if ("refused" in copy) throw new Error("refused")

		await session.command({
			type: "clipboard.pasteHtml",
			sheet: 0,
			at: { row: 1, col: 0 },
			html: "<table><tr><td>9</td></tr></table>",
			text: copy.text,
			clip: copy.clip
		})
		await session.command({ type: "clipboard.pasteHtml", sheet: 0, at: { row: 2, col: 0 }, html: "<p>no table</p>", text: "a\tb" })

		expect(
			await texts(session, [
				[1, 0],
				[2, 0],
				[2, 1]
			])
		).toEqual([
			{ text: "2", input: "=1+1" },
			{ text: "a", input: null },
			{ text: "b", input: null }
		])
	})

	it("pastes a table's values into a text file", async () => {
		const { session } = await openKeys("x,y\n")

		await session.command({ type: "clipboard.pasteHtml", sheet: 0, at: { row: 1, col: 0 }, html: SHEETS, text: "" })

		expect(
			await texts(session, [
				[1, 0],
				[1, 1],
				[2, 1]
			])
		).toEqual([
			{ text: "2.5", input: null },
			{ text: "0042", input: null },
			{ text: "0.25", input: null }
		])
	})

	it("pastes dates and times into a text file as shown, other numbers with the session's decimal point", async () => {
		const number = (value: number, attributes: string, shown: string): string =>
			`<td data-sheets-value="{&quot;1&quot;:3,&quot;3&quot;:${String(value)}}" ${attributes}>${shown}</td>`
		const html =
			"<table><tr>" +
			number(45306, 'data-sheets-numberformat="{&quot;1&quot;:5,&quot;2&quot;:&quot;yyyy-mm-dd&quot;}"', "2024-01-15") +
			number(45306, 'data-sheets-numberformat="{&quot;1&quot;:5}"', "1/15/2024") +
			'<td sdval="0.5" sdnum="1033;0;HH:MM">12:00</td>' +
			number(45306, "style=\"mso-number-format:'yyyy-mm-dd'\"", "") +
			number(45306, "style=\"mso-number-format:'yyyy-mm-dd'\"", "####") +
			number(1234.5, "style=\"mso-number-format:'#,##0.00'\"", "1,234.50") +
			"</tr></table>"
		const pasted = async (decimal?: string): Promise<string[]> => {
			const { session } = await openKeys("a,b,c,d,e,f\n")

			if (decimal !== undefined) session.configure({ locale: { decimal, group: "'", argument: ";", dateOrder: "dmy" } })

			expect((await session.command({ type: "clipboard.pasteHtml", sheet: 0, at: { row: 0, col: 0 }, html, text: "" })).ok).toBe(true)

			const cells = [0, 1, 2, 3, 4, 5].map(col => [0, col] as const)

			return (await texts(session, cells)).map(cell => cell.text)
		}

		expect(await pasted()).toEqual(["2024-01-15", "1/15/2024", "12:00", "45306", "45306", "1234.5"])
		expect(await pasted(",")).toEqual(["2024-01-15", "1/15/2024", "12:00", "45306", "45306", "1234,5"])
		// A locale that reads "." beside its own point: a number shown without that point keeps ".".
		expect((await pasted("\u066b"))[5]).toBe("1234.5")
	})

	it("pastes a LibreOffice date in a format no workbook holds into a text file as shown", async () => {
		const cells = [
			['sdval="45306" sdnum="1031;0;WW"', "3"],
			['sdval="45306" sdnum="1031;0;QQ JJ"', "1. Quartal 24"],
			['sdval="45306" sdnum="1033;0;[~buddhist]D MMM YYYY"', "15 Jan 2567"],
			// The system's locale writes another decimal point than the document's language.
			['sdval="45306.5" sdnum="1031;0;DD.MM.YYYY HH:MM"', "15.01.2024 12:00"],
			['sdval="45306" sdnum="1041;0;[NatNum1]YYYY\u5e74"', ""],
			// Numbers, whatever their format.
			['sdval="1234,5" sdnum="1031;0;[NatNum1]0,00"', "1234,50"],
			['sdval="5" sdnum="1033;0;0 EUR"', "5 EUR"],
			['sdval="1234.5" sdnum="1031;0;Standard"', "1234.5"]
		].map(([attributes, text]) => `<td ${attributes ?? ""}>${text ?? ""}</td>`)
		const { session } = await openKeys("a,b,c,d,e,f,g,h\n")
		const html = `<table><tr>${cells.join("")}</tr></table>`

		await session.command({ type: "clipboard.pasteHtml", sheet: 0, at: { row: 0, col: 0 }, html, text: "" })

		const fields = await texts(
			session,
			cells.map((_, col) => [0, col] as const)
		)

		expect(fields.map(field => field.text)).toEqual([
			"3",
			"1. Quartal 24",
			"15 Jan 2567",
			"15.01.2024 12:00",
			"45306",
			"1234.5",
			"5",
			"1234.5"
		])
	})

	it("pastes a date copied from a workbook into a text file as the date", async () => {
		const body = '<sheetData><row r="1"><c r="A1" s="1"><v>45306</v></c><c r="B1"><v>45306</v></c></row></sheetData>'
		const source = await openFixture({ sheets: [{ name: "S", body }] })
		const { html } = await source.session.query("copyHtml", { sheet: 0, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 1 } })
		const { session } = await openKeys("x,y\n")

		await session.command({ type: "clipboard.pasteHtml", sheet: 0, at: { row: 1, col: 0 }, html: html ?? "", text: "" })

		expect(new TextDecoder().decode(await savedBytes(session))).toBe("x,y\n1/15/2024,45306\n")
	})

	it("pastes a Google Sheets formula showing nothing into a text file as an empty field, an own formula as its text", async () => {
		const { session } = await openKeys("x,y,z\n")
		const html =
			"<table><tr>" +
			'<td data-sheets-value="{&quot;1&quot;:2,&quot;2&quot;:&quot;&quot;}" data-sheets-formula="=IF(R[0]C[1]=&quot;&quot;,&quot;&quot;,R[0]C[1]*2)"></td>' +
			'<td data-filen-cell="0,1" data-filen-formula="=A1+1"></td>' +
			"<td>kept</td>" +
			"</tr></table>"

		await session.command({ type: "clipboard.pasteHtml", sheet: 0, at: { row: 0, col: 0 }, html, text: "" })

		expect(
			await texts(session, [
				[0, 0],
				[0, 1],
				[0, 2]
			])
		).toEqual([
			{ text: "", input: null },
			{ text: "=A1+1", input: null },
			{ text: "kept", input: null }
		])
	})

	it("keeps exact values and formulas in the file's syntax under a session locale, and reads typed text in it", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[{ f: "SUM(1,2.5)", v: 3.5 }]]) }] })

		session.configure({ locale: { decimal: ",", group: ".", argument: ";", dateOrder: "dmy" } })

		const html =
			'<table><tr><td data-sheets-value="{&quot;1&quot;:3,&quot;3&quot;:1.5}">1,5</td><td>2,5</td>' +
			'<td data-sheets-formula="=R[0]C[-2]+0.5">2</td></tr></table>'

		await session.command({ type: "clipboard.pasteHtml", sheet: 0, at: { row: 1, col: 0 }, html, text: "" })

		const copy = await session.query("copy", { sheet: 0, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }, cut: false })

		if ("refused" in copy) throw new Error("refused")

		await session.command({ type: "clipboard.paste", sheet: 0, at: { row: 2, col: 0 }, text: copy.text, clip: copy.clip })

		// Shown in the session's locale.
		expect(
			(
				await texts(session, [
					[1, 0],
					[1, 1],
					[1, 2],
					[2, 0]
				])
			).map(cell => cell.text)
		).toEqual(["1,5", "2,5", "2", "3,5"])

		const reopened = await openFixture(await savedBytes(session))
		const tile = await firstTile(reopened.session, 0)

		expect([
			tileEntry(tile, 1, 0)?.text,
			tileEntry(tile, 1, 1)?.text,
			tileEntry(tile, 1, 2)?.input,
			tileEntry(tile, 2, 0)?.input
		]).toEqual(["1.5", "2.5", "=A2+0.5", "=SUM(1,2.5)"])
	})

	it("shows a date typed without a year as one beside formatted cells", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([]) }] })

		session.configure({ locale: { decimal: ".", group: ",", argument: ",", dateOrder: "mdy" }, clock: () => Date.UTC(2026, 5, 1) })
		await session.command({
			type: "clipboard.pasteHtml",
			sheet: 0,
			at: { row: 0, col: 0 },
			html: '<table><tr><td style="font-weight:bold">Due</td><td>3/15</td></tr></table>',
			text: ""
		})

		expect((await texts(session, [[0, 1]]))[0]?.text).toBe("15-Mar")
	})

	it("keeps a formula, a number and an error another session copies from Text-format cells", async () => {
		const body =
			'<sheetData><row r="1"><c r="A1"><v>5</v></c><c r="B1"><f>A1*2</f><v>10</v></c><c r="C1" t="e"><v>#N/A</v></c>' +
			'<c r="D1" t="inlineStr"><is><t>7</t></is></c></row></sheetData>'
		const source = await openFixture({ sheets: [{ name: "S", body }] })
		const range = { startRow: 0, startCol: 0, endRow: 0, endCol: 3 }

		await source.session.command({ type: "format.apply", sheet: 0, ranges: [range], patch: { numFmt: "@" } })

		const { html } = await source.session.query("copyHtml", { sheet: 0, range })
		const target = await openKeys({ sheets: [{ name: "T", body: sheetBody([]) }] })

		await target.session.command({ type: "clipboard.pasteHtml", sheet: 0, at: { row: 1, col: 0 }, html: html ?? "", text: "" })

		const tile = await firstTile(target.session, 0)
		const kinds = CellFlag.NUMBER | CellFlag.FORMULA | CellFlag.ERROR

		expect([0, 1, 2, 3].map(col => (tileEntry(tile, 1, col)?.flags ?? 0) & kinds)).toEqual([
			CellFlag.NUMBER,
			CellFlag.NUMBER | CellFlag.FORMULA,
			CellFlag.ERROR,
			0
		])
		expect(tileEntry(tile, 1, 1)?.input).toBe("=A2*2")
	})

	it("pastes the value of a formula calling a function neither this app nor Excel has, and keeps every other formula", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([]) }] })
		const cell = (formula: string, value: string): string =>
			`<td data-sheets-formula="${formula.replaceAll('"', "&quot;")}"${value === "" ? "" : ` data-sheets-value="${value.replaceAll('"', "&quot;")}"`}>shown</td>`
		const row = [
			cell("=ARRAYFORMULA(R[0]C[4]*2)", '{"1":3,"3":2.5}'),
			cell('=QUERY(R[1]C[0]:R[9]C[0],"select A")', '{"1":2,"2":"007"}'),
			cell("=IFERROR(IMPORTRANGE(R1C1),0)", '{"1":4,"4":1}'),
			// No result to take: an error, or a table that gives none.
			cell("=GOOGLEFINANCE(R1C1)", ""),
			cell("=Prices!R1C1", '{"1":3,"3":9.99}'),
			cell("=LET(f,LAMBDA(x,x+1),f(2))", '{"1":3,"3":3}'),
			cell("=_xlfn.FUTURE(1)", '{"1":3,"3":1}'),
			cell('=IF(TRUE,"QUERY(1)",0)', '{"1":2,"2":"QUERY(1)"}'),
			cell('=CELL("row")', '{"1":3,"3":1}'),
			cell("=Twice(4)", '{"1":3,"3":8}')
		]

		await session.command({ type: "names.define", name: "Twice", scope: null, formula: "=LAMBDA(x,x*2)" })
		await session.command({
			type: "clipboard.pasteHtml",
			sheet: 0,
			at: { row: 0, col: 0 },
			html: `<table><tr>${row.join("")}</tr></table>`,
			text: "",
			target: { startRow: 0, startCol: 0, endRow: 1, endCol: 9 }
		})

		const pasted = await texts(
			session,
			row.map((_, col): readonly [number, number] => [1, col])
		)

		expect(pasted.slice(0, 3)).toEqual([
			{ text: "2.5", input: null },
			{ text: "007", input: "'007" },
			{ text: "TRUE", input: null }
		])
		expect(pasted.slice(3).map(found => found.input?.replaceAll("@", ""))).toEqual([
			"=GOOGLEFINANCE($A$1)",
			"=Prices!$A$1",
			"=LET(f,LAMBDA(x,x+1),f(2))",
			"=_xlfn.FUTURE(1)",
			'=IF(TRUE,"QUERY(1)",0)',
			'=CELL("row")',
			"=Twice(4)"
		])
	})

	it("copies formulas in the file's syntax under a session locale", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[{ f: "SUM(1,2.5)", v: 3.5 }]]) }] })

		session.configure({ locale: { decimal: ",", group: ".", argument: ";", dateOrder: "dmy" } })

		const copied = await session.query("copyHtml", { sheet: 0, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 } })

		expect(copied.html).toContain('data-filen-formula="=SUM(1,2.5)"')
	})

	it("pastes a cut whose sheet was deleted as its text, and copies nothing from a sheet that is gone", async () => {
		const { session } = await openKeys({
			sheets: [
				{ name: "One", body: sheetBody([[]]) },
				{ name: "Two", body: sheetBody([["moved", { f: "1+1", v: 2 }]]) }
			]
		})
		const cut = await session.query("copy", { sheet: 1, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 1 }, cut: true })

		if ("refused" in cut) throw new Error("refused")

		await session.command({ type: "sheet.delete", sheet: 1 })

		const pasted = await session.command({ type: "clipboard.paste", sheet: 0, at: { row: 0, col: 0 }, text: cut.text, clip: cut.clip })
		const html = await session.command({
			type: "clipboard.pasteHtml",
			sheet: 0,
			at: { row: 1, col: 0 },
			html: "<p>none</p>",
			text: cut.text,
			clip: cut.clip
		})

		expect([pasted.ok, html.ok]).toEqual([true, true])
		expect(
			await texts(session, [
				[0, 0],
				[0, 1],
				[1, 1]
			])
		).toEqual([
			{ text: "moved", input: null },
			{ text: "2", input: null },
			{ text: "2", input: null }
		])
		expect(
			await session.query("copy", { sheet: 1, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }, cut: false })
		).toMatchObject({
			text: ""
		})
		expect(await session.query("copyHtml", { sheet: 1, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 } })).toEqual({
			html: null
		})
	})

	it("merges the cells a table's spans join, in the paste's undo step, and refuses spans across a merge", async () => {
		const body = `${sheetBody([["old", "old"], ["old"]])}<mergeCells count="1"><mergeCell ref="E1:F1"/></mergeCells>`
		const { session } = await openKeys({ sheets: [{ name: "S", body }] })
		const html = "<table><tr><td colspan=2>wide</td><td rowspan=2>tall</td></tr><tr><td>a</td><td>b</td></tr></table>"
		const pasted = await session.command({ type: "clipboard.pasteHtml", sheet: 0, at: { row: 0, col: 0 }, html, text: "" })
		// Merges as "startRow,startCol,endRow,endCol", sorted.
		const layout = async (): Promise<string[]> => {
			const quads = Array.from((await session.layout(0)).merges)

			return Array.from({ length: quads.length / 4 }, (_, k) => quads.slice(k * 4, k * 4 + 4).join(",")).sort()
		}

		expect(pasted.ok).toBe(true)
		expect(await layout()).toEqual(["0,0,0,1", "0,2,1,2", "0,4,0,5"])
		expect(
			await texts(session, [
				[0, 0],
				[0, 1],
				[0, 2],
				[1, 0],
				[1, 1]
			])
		).toEqual([
			{ text: "wide", input: null },
			{ text: "", input: null },
			{ text: "tall", input: null },
			{ text: "a", input: null },
			{ text: "b", input: null }
		])

		await session.undo()
		expect(await layout()).toEqual(["0,4,0,5"])
		expect((await texts(session, [[0, 1]]))[0]?.text).toBe("old")

		const across = await session.command({ type: "clipboard.pasteHtml", sheet: 0, at: { row: 0, col: 3 }, html, text: "" })

		expect(across.ok ? null : across.refusal.reason).toBe("merged")
	})
})
