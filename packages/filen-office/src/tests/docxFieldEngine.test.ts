import { describe, expect, it } from "vitest"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { FIELD_CATALOGUE } from "../core/docx/edit/commands/fields"
import { parseDocxEditorCommand } from "../core/docx/edit/commands"
import { evaluateFormula, formulaText, textNumber, type FormulaScope } from "../core/docx/fields/formula"
import { RevisionView } from "../core/docx/model/index"
import { buildDocx, type SyntheticDocx } from "./docxSynthetic"
import { pagedEditor } from "./pagedFixtures"

// Field updates of formulas (ECMA-376 Part 1 §17.16.3), IF and COMPARE, document properties and variables, the
// statistics, NOTEREF, FILENAME and USERNAME: computed from the document as Word's Update Field does.

const NO_SCOPE: FormulaScope = { direction: () => undefined, cells: () => undefined, bookmark: () => undefined }

function field(code: string, stored = "Stored"): string {
	return `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>${stored}</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`
}

function p(content: string): string {
	return `<w:p>${content}</w:p>`
}

function text(value: string): string {
	return `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`
}

function cell(content: string): string {
	return `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr><w:p>${content}</w:p></w:tc>`
}

function table(rows: readonly (readonly string[])[]): string {
	const width = rows[0]?.length ?? 1

	return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>${'<w:gridCol w:w="2000"/>'.repeat(width)}</w:tblGrid>${rows
		.map(row => `<w:tr>${row.map(cell).join("")}</w:tr>`)
		.join("")}</w:tbl>`
}

const SECTION =
	'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'

const CORE =
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>Annual Report</dc:title><dc:creator>Ada Lovelace</dc:creator><cp:lastModifiedBy>Charles Babbage</cp:lastModifiedBy><cp:revision>7</cp:revision><dcterms:created xsi:type="dcterms:W3CDTF">2024-06-15T12:00:00Z</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">2025-06-15T12:00:00Z</dcterms:modified></cp:coreProperties>'
const APP =
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Template>Normal.dotm</Template><Company>Analytical Engines</Company></Properties>'
const CUSTOM =
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="Client"><vt:lpwstr>Acme</vt:lpwstr></property><property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="3" name="Budget"><vt:r8>1234.5</vt:r8></property><property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="4" name="Approved"><vt:bool>true</vt:bool></property></Properties>'

function withProperties(body: string, extra: Partial<SyntheticDocx> = {}): SyntheticDocx {
	return {
		body: body + SECTION,
		parts: [
			{ name: "docProps/core.xml", contentType: "application/vnd.openxmlformats-package.core-properties+xml", data: CORE },
			{ name: "docProps/app.xml", contentType: "application/vnd.openxmlformats-officedocument.extended-properties+xml", data: APP },
			{
				name: "docProps/custom.xml",
				contentType: "application/vnd.openxmlformats-officedocument.custom-properties+xml",
				data: CUSTOM
			}
		],
		packageRelationships: [
			{
				id: "rIdCore",
				type: "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties",
				target: "docProps/core.xml"
			},
			{
				id: "rIdApp",
				type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties",
				target: "docProps/app.xml"
			},
			{
				id: "rIdCustom",
				type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties",
				target: "docProps/custom.xml"
			}
		],
		...extra
	}
}

function results(editor: PagedEditor): string[] {
	const out: string[] = []

	editor.session.state.doc.descendants(node => {
		if (node.type.name === "field") out.push(node.attrs["result"] as string)
	})

	return out
}

async function updated(spec: SyntheticDocx, prepare?: (editor: PagedEditor) => unknown): Promise<string[]> {
	const { editor } = await pagedEditor(buildDocx(spec))

	try {
		prepare?.(editor)
		expect(await editor.execute({ type: "field.updateAll" })).toBe(true)

		return results(editor)
	} finally {
		editor.dispose()
	}
}

describe("formula expressions", () => {
	const value = (expression: string, scope: FormulaScope = NO_SCOPE): number | string => {
		const result = evaluateFormula(expression, scope)

		return result.ok ? result.value : result.error
	}

	it("follows Word's precedence, percentages and comparisons", () => {
		expect(value("2+3*4")).toBe(14)
		expect(value("(2+3)*4")).toBe(20)
		expect(value("2^3^2")).toBe(512)
		expect(value("-2^2")).toBe(4)
		expect(value("50%*8")).toBe(4)
		expect(value("3>2")).toBe(1)
		expect(value("3<>3")).toBe(0)
	})

	it("computes Word's functions", () => {
		expect(value("SUM(1,2,3)")).toBe(6)
		expect(value("AVERAGE(2,4)")).toBe(3)
		expect(value("MAX(1,9,4)")).toBe(9)
		expect(value("MIN(1,9,4)")).toBe(1)
		expect(value("PRODUCT(2,3,4)")).toBe(24)
		expect(value("COUNT(5,6)")).toBe(2)
		expect(value("ROUND(2.567,2)")).toBe(2.57)
		expect(value("ROUND(-2.5,0)")).toBe(-3)
		expect(value("INT(-2.7)")).toBe(-2)
		expect(value("MOD(7,3)")).toBe(1)
		expect(value("ABS(-4)")).toBe(4)
		expect(value("SIGN(-4)")).toBe(-1)
		expect(value("IF(1>2,10,20)")).toBe(20)
		expect(value("AND(1,0)")).toBe(0)
		expect(value("OR(1,0)")).toBe(1)
		expect(value("NOT(0)")).toBe(1)
		expect(value("TRUE")).toBe(1)
		expect(value("DEFINED(1/0)")).toBe(0)
		expect(value("DEFINED(1/2)")).toBe(1)
	})

	it("reports a division by zero, an undefined bookmark and a syntax error", () => {
		expect(value("1/0")).toBe("zero")
		expect(value("MOD(1,0)")).toBe("zero")
		expect(value("Total*2")).toBe("bookmark")
		expect(value("2+")).toBe("syntax")
		expect(value("ABOVE")).toBe("syntax")
	})

	it("reads bookmarks and the cells a table names", () => {
		const scope: FormulaScope = {
			direction: direction => (direction === "ABOVE" ? [1, 2, 3] : []),
			cells: range => (range.top === 0 && range.bottom === 1 && range.left === 0 && range.right === 1 ? [10, 20] : []),
			bookmark: name => (["Rate", "ผลลัพธ์", "परिणाम"].includes(name) ? 0.5 : undefined)
		}

		expect(value("SUM(ABOVE)", scope)).toBe(6)
		expect(value("SUM(A1:B2)*Rate", scope)).toBe(15)
		expect(value("SUM(R1C1:R2C2)", scope)).toBe(30)
		// Names holding combining marks.
		expect(value("ผลลัพธ์*2", scope)).toBe(1)
		expect(value("SUM(ABOVE)*परिणाम", scope)).toBe(3)
	})

	it("takes MAX and MIN over more numbers than a call can spread", () => {
		const many = Array.from({ length: 300_000 }, (_, index) => index - 1000)
		const scope: FormulaScope = { direction: () => many, cells: () => many, bookmark: () => undefined }

		expect(value("MAX(A1:B99999)", scope)).toBe(298_999)
		expect(value("MIN(ABOVE)", scope)).toBe(-1000)
	})

	it("reads the numbers in text and writes results as Word does without a picture", () => {
		expect(textNumber("$1,234.50")).toBe(1234.5)
		expect(textNumber("-12 units")).toBe(-12)
		expect(textNumber("1.234,5", { decimal: ",", list: ";" })).toBe(1234.5)
		expect(textNumber("none")).toBeNaN()
		expect(formulaText(10 / 3)).toBe("3.33")
		expect(formulaText(6)).toBe("6")
		expect(formulaText(2.5)).toBe("2.5")
		expect(formulaText(-0.001)).toBe("0")
		expect(evaluateFormula("1,5*2", NO_SCOPE, { decimal: ",", list: ";" })).toEqual({ ok: true, value: 3 })
	})
})

describe("field updates", () => {
	it("totals a table column and row, with a numeric picture", async () => {
		const body = table([
			[text("Item"), text("Cost")],
			[text("A"), text("$1,200.00")],
			[text("B"), text("34.5")],
			[text("Total"), field('= SUM(ABOVE) \\# "$#,##0.00"')],
			[text("10"), text("20") + field("=SUM(LEFT)")]
		])
		const out = await updated({ body: p(field("= 2 + 3 * 4")) + body + p(field("=10/3")) + SECTION })

		// LEFT: the cells before the field's own, its own cell's text left out.
		expect(out).toEqual(["14", "$1,234.50", "10", "3.33"])
	})

	it("refers to cells by A1 references and to bookmarks", async () => {
		const body =
			table([
				[text("2"), text("3")],
				[text("4"), field("=A1*B1+A2")]
			]) +
			p('<w:bookmarkStart w:id="1" w:name="Rate"/>' + text("1.5") + '<w:bookmarkEnd w:id="1"/>') +
			p(field("= Rate * 4") + field("=Missing+1", "") + field("= 1/0") + field("= 2 +", "kept"))

		expect(await updated({ body: body + SECTION })).toEqual(["10", "6", "!Undefined Bookmark, Missing", "!Zero Divide", "kept"])
	})

	it("chooses IF's text and computes COMPARE", async () => {
		const body =
			p('<w:bookmarkStart w:id="1" w:name="Status"/>' + text("Paid") + '<w:bookmarkEnd w:id="1"/>') +
			p(
				field('IF 5 > 3 "big" "small"') +
					field('IF 2>3 "big" "small"') +
					field('IF Status = "Paid" "Thanks" "Please pay"') +
					field('IF Status = "P*" "starts" "no"') +
					field('IF Status &lt;&gt; "Paid" "due"') +
					field("COMPARE 10 >= 2*5") +
					field('COMPARE "abc" = "abd"') +
					field('IF 1 = 1 "yes" "no" \\* Upper')
			)

		expect(await updated({ body: body + SECTION })).toEqual(["big", "small", "Thanks", "starts", "", "1", "0", "YES"])
	})

	it("matches wildcards in linear time against adversarial patterns", async () => {
		const subject = "a".repeat(36)
		const pattern = "*a".repeat(14) + "*b"
		const started = performance.now()
		const out = await updated({
			body:
				p(
					field(`IF "${subject}" = "${pattern}" "x" "y"`) +
						field(`IF "${subject}" = "${"*a".repeat(14)}*" "x" "y"`) +
						field('COMPARE "abcd" = "a?c*"') +
						field('COMPARE "abc" = "a?"') +
						field('COMPARE "a.c" = "a.c"') +
						field('COMPARE "abc" = "a.c"')
				) + SECTION
		})

		expect(out).toEqual(["y", "x", "1", "0", "1", "0"])
		expect(performance.now() - started).toBeLessThan(2000)
	})

	it("shows the document's core, extended and custom properties", async () => {
		const out = await updated(
			withProperties(
				p(
					field("AUTHOR") +
						field("TITLE \\* Upper") +
						field("LASTSAVEDBY") +
						field("REVNUM") +
						field("TEMPLATE") +
						field("DOCPROPERTY Company") +
						field("DOCPROPERTY Client") +
						field('DOCPROPERTY Budget \\# "#,##0.00"') +
						field("DOCPROPERTY Approved") +
						field("DOCPROPERTY Unknown") +
						field('CREATEDATE \\@ "yyyy"') +
						field('SAVEDATE \\@ "yyyy"') +
						field("PRINTDATE") +
						field("SUBJECT") +
						field('AUTHOR "New name"')
				)
			)
		)

		// Unknown names, dates the file lacks and AUTHOR setting a name keep their results; a missing text property
		// shows as nothing.
		expect(out).toEqual([
			"Ada Lovelace",
			"ANNUAL REPORT",
			"Charles Babbage",
			"7",
			"Normal.dotm",
			"Analytical Engines",
			"Acme",
			"1,234.50",
			"Y",
			"Stored",
			"2024",
			"2025",
			"Stored",
			"",
			"Stored"
		])
	})

	it("inserts a property field with its result once the properties are read", async () => {
		const { editor } = await pagedEditor(buildDocx(withProperties(p(text("x")))))

		try {
			expect(await editor.execute({ type: "insert.field", instruction: "DOCPROPERTY Client" })).toBe(true)
			expect(results(editor)).toEqual(["Acme"])
			// Read once: the next one is inserted at once.
			expect(editor.execute({ type: "insert.field", instruction: "TITLE" })).toBe(true)
			expect(results(editor)).toEqual(["Acme", "Annual Report"])
		} finally {
			editor.dispose()
		}
	})

	it("counts words and characters, and shows document variables", async () => {
		const out = await updated({
			body:
				p(text("One two three")) +
				p(field("NUMWORDS", "0") + field("NUMCHARS", "0") + field("DOCVARIABLE Client") + field("DOCVARIABLE None")) +
				SECTION,
			settings: '<w:docVars><w:docVar w:name="client" w:val="Acme Ltd"/></w:docVars>'
		})

		// The fields' results count as they show before the update: "0", "0", "Stored" and "Stored" run together as one
		// word.
		expect(out).toEqual(["4", "25", "Acme Ltd", "Stored"])
	})

	it("shows the file name and the user's name and initials", async () => {
		const out = await updated(
			{ body: p(field("FILENAME") + field("FILENAME \\p") + field("USERNAME") + field("USERINITIALS")) + SECTION },
			editor => {
				const context = editor.body.session.context

				context.fileName = "Report.docx"
				context.identity.author = "Grace Hopper"
				context.identity.initials = "GH"
			}
		)

		expect(out).toEqual(["Report.docx", "Stored", "Grace Hopper", "GH"])
	})

	it("numbers NOTEREF as the footnotes are numbered", async () => {
		const ref = (id: number): string =>
			`<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="${String(id)}"/></w:r>`
		const out = await updated({
			body:
				p(text("First") + ref(2)) +
				p(text("Second") + '<w:bookmarkStart w:id="5" w:name="_Ref9"/>' + ref(3) + '<w:bookmarkEnd w:id="5"/>') +
				p(field("NOTEREF _Ref9 \\h", "1") + field("NOTEREF _Missing")) +
				SECTION,
			footnotes:
				'<w:footnote w:id="2"><w:p><w:r><w:t>a</w:t></w:r></w:p></w:footnote><w:footnote w:id="3"><w:p><w:r><w:t>b</w:t></w:r></w:p></w:footnote>',
			settings: '<w:footnotePr><w:numFmt w:val="lowerRoman"/></w:footnotePr>'
		})

		expect(out).toEqual(["ii", "Error! Bookmark not defined."])
	})

	it("numbers NOTEREF without the note references tracked changes delete", async () => {
		const ref = (id: number): string => `<w:r><w:footnoteReference w:id="${String(id)}"/></w:r>`
		const change = (name: string, id: number, content: string): string =>
			`<w:${name} w:id="${String(id)}" w:author="A" w:date="2024-01-01T00:00:00Z">${content}</w:${name}>`
		const marked = (id: number, name: string, content: string): string =>
			`<w:bookmarkStart w:id="${String(id)}" w:name="${name}"/>${content}<w:bookmarkEnd w:id="${String(id)}"/>`
		const spec: SyntheticDocx = {
			body:
				p(text("First") + marked(5, "_RefGone", change("del", 20, ref(2))) + change("moveFrom", 21, ref(3))) +
				p(text("Second") + change("ins", 22, ref(4))) +
				// Kept as its bytes.
				`<w:sdt><w:sdtPr><w:lock w:val="contentLocked"/></w:sdtPr><w:sdtContent>${p(change("del", 24, ref(7)) + ref(8))}</w:sdtContent></w:sdt>` +
				p(text("Third") + marked(6, "_RefLive", change("del", 23, ref(5)) + ref(6))) +
				p(field("NOTEREF _RefLive \\h", "9") + field("NOTEREF _RefGone \\h", "8")) +
				SECTION,
			footnotes: [2, 3, 4, 5, 6, 7, 8].map(id => `<w:footnote w:id="${String(id)}"><w:p/></w:footnote>`).join("")
		}

		// The same whatever view the document is shown in.
		for (const view of [RevisionView.Final, RevisionView.Markup, RevisionView.Original])
			expect(await updated(spec, editor => editor.setView(view))).toEqual(["3", "8"])
	})

	it("offers every computed field in the Insert Field catalogue, a formula by its expression", () => {
		for (const entry of FIELD_CATALOGUE)
			expect(parseDocxEditorCommand({ type: "insert.field", instruction: entry.example })).toBeDefined()

		expect(parseDocxEditorCommand({ type: "insert.field", instruction: "=2*3" })).toBeDefined()
		expect(parseDocxEditorCommand({ type: "insert.field", instruction: "MERGEFIELD Name" })).toBeUndefined()
	})
})
