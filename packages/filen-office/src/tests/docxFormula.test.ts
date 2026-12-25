import { describe, expect, it } from "vitest"
import { evaluateFormula, textNumber, type CellRange, type FormulaScope } from "../core/docx/fields/formula"
import { numericPicture } from "../core/docx/fields/evaluate"
import { buildDocx } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

function text(value: string): string {
	return `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`
}

function field(code: string, stored = "60"): string {
	return (
		`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r>` +
		`<w:r><w:fldChar w:fldCharType="separate"/></w:r>${text(stored)}<w:r><w:fldChar w:fldCharType="end"/></w:r>`
	)
}

function table(rows: readonly (readonly string[])[]): string {
	const cell = (content: string): string => `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr><w:p>${content}</w:p></w:tc>`

	return (
		`<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>${'<w:gridCol w:w="2000"/>'.repeat(rows[0]?.length ?? 1)}</w:tblGrid>` +
		`${rows.map(row => `<w:tr>${row.map(cell).join("")}</w:tr>`).join("")}</w:tbl>`
	)
}

async function updated(body: string): Promise<string[]> {
	const { editor } = await pagedEditor(buildDocx({ body: `${body}<w:p/>` }))
	const out: string[] = []

	await settleAll(editor)
	expect(await editor.execute({ type: "field.updateAll" })).toBe(true)
	editor.session.state.doc.descendants(node => {
		if (node.type.name === "field") out.push(node.attrs["result"] as string)
	})

	return out
}

describe("negative amounts in cells", () => {
	it("reads a minus before a currency symbol or padding at the start of the text", () => {
		expect(textNumber("-$4.00")).toBe(-4)
		expect(textNumber(" −€ 1,234.50 ")).toBe(-1234.5)
		expect(textNumber("-   5.00")).toBe(-5)
		expect(textNumber("- .5")).toBe(-0.5)
		expect(textNumber("$-4.00")).toBe(-4)
		expect(textNumber("Loss -4")).toBe(-4)
	})

	it("reads a minus apart from the number elsewhere as a dash", () => {
		expect(textNumber("A - 5")).toBe(5)
		expect(textNumber("Refund - $5")).toBe(5)
		expect(textNumber("10-5")).toBe(10)
		expect(textNumber("$4.00")).toBe(4)
	})

	it("reads an amount wholly in parentheses as negative", () => {
		expect(textNumber("($4.00)")).toBe(-4)
		expect(textNumber(" ($   5.00) ")).toBe(-5)
		expect(textNumber("(1.234,50 €)", { decimal: ",", list: ";" })).toBe(-1234.5)
		expect(textNumber("(5 %)")).toBe(-5)
		expect(textNumber("(5 items)")).toBe(5)
		expect(textNumber("Item (4)")).toBe(4)
		expect(textNumber("(4) of (5)")).toBe(4)
	})

	it.each(["#,##0", "#,##0.00", "$#,##0.00", "$#,##0.00;($#,##0.00)", "0", "0.00", "0%;(0%)"])(
		"reads back what the picture %s writes",
		picture => {
			for (const value of [-5, 5, -1234567]) expect(textNumber(numericPicture(value, picture))).toBe(value)
		}
	)

	it("totals negative rows computed in the same update", async () => {
		const picture = '\\# "$#,##0.00"'

		expect(
			await updated(
				table([
					[text("3"), text("8"), field(`=A1-B1 ${picture}`)],
					[text("15"), text("0"), field(`=A2-B2 ${picture}`)],
					[text(""), text("-$4.00"), field("=SUM(ABOVE)")]
				])
			)
		).toEqual(["-$   5.00", "$  15.00", "10"])
	})
})

describe("whole columns", () => {
	it("asks for every row of the columns named, in the arguments of list functions alone", () => {
		const asked: CellRange[] = []
		const scope: FormulaScope = {
			direction: () => undefined,
			cells: range => {
				asked.push(range)

				return [10, 20]
			},
			bookmark: () => undefined
		}

		expect(evaluateFormula("SUM(B:B)", scope)).toEqual({ ok: true, value: 30 })
		expect(evaluateFormula("MAX(c:a, 40)", scope)).toEqual({ ok: true, value: 40 })
		expect(asked).toEqual([
			{ top: 0, bottom: Infinity, left: 1, right: 1 },
			{ top: 0, bottom: Infinity, left: 0, right: 2 }
		])

		for (const expression of ["A:A", "A:A+1", "SUM(A:A+1)", "ABS(A:A)", "SUM(A:A5)", "SUM(A:B:C)"])
			expect(evaluateFormula(expression, scope)).toMatchObject({ ok: false, error: "syntax" })

		expect(evaluateFormula("SUM(C)", scope)).toMatchObject({ ok: false, error: "bookmark" })
		expect(asked).toHaveLength(2)
	})

	it("totals a column from another column and from within it", async () => {
		expect(
			await updated(
				table([
					[text("10"), text("1")],
					[text("20"), text("2")],
					[text("30"), field("=SUM(A:A)", "0")],
					[field("=SUM(a:a)", "0"), field("=SUM(A1:B2)", "0")],
					[text(""), field("COUNT(A:B)", "kept")]
				])
			)
		).toEqual(["60", "60", "33", "kept"])
	})

	it("keeps the stored result of a column it cannot read, and an operand's text", async () => {
		expect(await updated(`<w:p>${field("=SUM(A:A)")}</w:p>${table([[text("1"), field("=SUM(A:A5)")]])}`)).toEqual(["60", "60"])
		expect(await updated(table([[text("1"), field('IF A:A = "A:A" "same" "other"')]]))).toEqual(["same"])
	})
})
