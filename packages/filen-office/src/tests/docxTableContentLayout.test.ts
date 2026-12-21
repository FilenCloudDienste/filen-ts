import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { Region, type DocumentLayout } from "@filen/office/core/docx"
import { saveDocx } from "@filen/office/core/docx/write"
import { buildDocx } from "./docxSynthetic"
import { layOut, pageLines, type LineInfo } from "./layoutFixtures"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

// Tables laid out from their content: autofit columns the grid gives no width (w:gridCol 0, as generators write
// them) sized by what their cells hold, w:noWrap cells kept on one line there, empty cells whose mark is hidden
// (w:hideMark) giving their row no height, and text fitted into a width (w:fitText, w:tcFitText).

// Letter paper, 1 in margins: a 624 px wide text area; Times New Roman 10 pt (15.33 px lines).
const SECTION =
	'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
const LINE = 15.33
const NO_MARGINS = '<w:tblCellMar><w:left w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar>'

function p(text: string, rPr = ""): string {
	return `<w:p><w:r>${rPr === "" ? "" : `<w:rPr>${rPr}</w:rPr>`}<w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
}

const cell = (content: string, tcPr = ""): string => `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/>${tcPr}</w:tcPr>${content}</w:tc>`

function table(rows: string, columns: number, tblPr = "", grid = 0): string {
	return (
		`<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/>${NO_MARGINS}${tblPr}</w:tblPr>` +
		`<w:tblGrid>${`<w:gridCol w:w="${String(grid)}"/>`.repeat(columns)}</w:tblGrid>${rows}</w:tbl>`
	)
}

async function linesOf(body: string): Promise<LineInfo[]> {
	const layout: DocumentLayout = await layOut(buildDocx({ body: body + SECTION }))

	return pageLines(layout, 0).filter(line => line.region === Region.BODY)
}

function line(lines: readonly LineInfo[], text: string): LineInfo {
	const found = lines.find(entry => entry.text.trim() === text)

	if (found === undefined) throw new Error(`no line "${text}"`)

	return found
}

const LONG = "a long sentence that needs much more room than a single short word"

describe("autofit columns sized by content", () => {
	it("gives columns without a grid width what their content needs, not an equal share", async () => {
		const lines = await linesOf(table(`<w:tr>${cell(p("1"))}${cell(p(LONG))}</w:tr>`, 2) + p("after"))
		const first = line(lines, "1")
		const second = line(lines, LONG)

		// The number's column is about as wide as the digit, the sentence's takes the rest unwrapped.
		expect(second.x - first.x).toBeLessThan(40)
		expect(second.x - first.x).toBeGreaterThan(first.width - 0.5)
		expect(lines.filter(entry => entry.text.includes("sentence")).length).toBe(1)
	})

	it("shares what is left in proportion to what each column wants once they do not fit unwrapped", async () => {
		const text = `${LONG} ${LONG} ${LONG}`
		const lines = await linesOf(table(`<w:tr>${cell(p(text))}${cell(p(text))}${cell(p("x"))}</w:tr>`, 3) + p("after"))
		const starts = [...new Set(lines.filter(entry => entry.text !== "after").map(entry => Math.round(entry.x)))].sort((a, b) => a - b)

		expect(starts.length).toBe(3)
		// Both long columns get the same width; the last stays narrow and the table keeps to the text area.
		expect(Math.abs((starts[1] ?? 0) - (starts[0] ?? 0) - ((starts[2] ?? 0) - (starts[1] ?? 0)))).toBeLessThan(1)
		expect(624 + 96 - (starts[2] ?? 0)).toBeLessThan(30)
	})

	it("keeps a w:noWrap cell's text on one line", async () => {
		const text = `${LONG} ${LONG}`
		const wrapped = await linesOf(table(`<w:tr>${cell(p(LONG))}${cell(p(text))}</w:tr>`, 2) + p("after"))
		const kept = await linesOf(table(`<w:tr>${cell(p(LONG), "<w:noWrap/>")}${cell(p(text))}</w:tr>`, 2) + p("after"))

		// The first column's lines start at the text area's left edge.
		const firstColumn = (lines: readonly LineInfo[]): number =>
			lines.filter(entry => Math.abs(entry.x - 96) < 0.5 && entry.text !== "after").length

		expect(firstColumn(wrapped)).toBeGreaterThan(1)
		expect(firstColumn(kept)).toBe(1)
		expect(kept.some(entry => entry.text.trim() === LONG)).toBe(true)
	})

	it("keeps the grid's widths where it gives them", async () => {
		const lines = await linesOf(table(`<w:tr>${cell(p("1"))}${cell(p("2"))}</w:tr>`, 2, "", 2880) + p("after"))

		expect(line(lines, "2").x - line(lines, "1").x).toBeCloseTo(192, 0)
	})
})

describe("cell marks and fitted text", () => {
	const fixed = (rows: string): string =>
		`<w:tbl><w:tblPr><w:tblW w:w="5760" w:type="dxa"/><w:tblLayout w:type="fixed"/>${NO_MARGINS}</w:tblPr><w:tblGrid><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/></w:tblGrid>${rows}</w:tbl>`
	const tc = (content: string, tcPr = ""): string => `<w:tc><w:tcPr><w:tcW w:w="2880" w:type="dxa"/>${tcPr}</w:tcPr>${content}</w:tc>`

	it("gives an empty row whose cells hide their mark no height beyond its w:trHeight", async () => {
		const spacer = (tcPr: string): string =>
			fixed(
				`<w:tr>${tc(p("above"))}${tc(p("x"))}</w:tr><w:tr><w:trPr><w:trHeight w:val="40"/></w:trPr>${tc("<w:p/>", tcPr)}${tc("<w:p/>", tcPr)}</w:tr><w:tr>${tc(p("below"))}${tc(p("y"))}</w:tr>`
			)
		const shown = await linesOf(spacer(""))
		const hidden = await linesOf(spacer("<w:hideMark/>"))
		const gap = (lines: readonly LineInfo[]): number => line(lines, "below").top - line(lines, "above").top

		expect(gap(shown)).toBeCloseTo(2 * LINE, 0)
		expect(gap(hidden)).toBeCloseTo(LINE + 40 / 15, 0)
	})

	it("keeps a cell's height when it holds text, w:hideMark or not", async () => {
		const lines = await linesOf(
			fixed(`<w:tr>${tc(p("a"), "<w:hideMark/>")}${tc(p("b"))}</w:tr><w:tr>${tc(p("c"))}${tc(p("d"))}</w:tr>`)
		)

		expect(line(lines, "c").top - line(lines, "a").top).toBeCloseTo(LINE, 0)
	})

	// Shows the edit as a fresh layout of the saved file does, laid out at once and in slices.
	async function editedAsSaved(body: string, edit: (editor: Awaited<ReturnType<typeof pagedEditor>>["editor"]) => void): Promise<void> {
		for (const budgetMs of [Infinity, 1]) {
			const opened = await pagedEditor(buildDocx({ body: body + SECTION }), budgetMs)
			const editor = opened.editor

			edit(editor)
			await settleAll(editor)

			const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: editor.sessions })

			if (result.bytes === undefined) throw new Error("no bytes")

			expect(pageDigest(editor.layout)).toEqual(await savedDigest(result.bytes))
		}
	}

	it("gives a w:hideMark row the height of text typed into its empty cell", async () => {
		const body = fixed(
			`<w:tr>${tc(p("above"))}${tc(p("x"))}</w:tr><w:tr>${tc("<w:p/>", "<w:hideMark/>")}${tc("<w:p/>", "<w:hideMark/>")}</w:tr><w:tr>${tc(p("below"))}${tc(p("y"))}</w:tr>`
		)

		await editedAsSaved(body, editor => {
			let at = -1

			editor.state.doc.descendants((node, pos) => {
				if (at < 0 && node.isTextblock && node.content.size === 0) at = pos + 1

				return at < 0
			})
			editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)).insertText("typed"))
		})
	})

	it("takes a w:hideMark row's height away when its cell's text is deleted", async () => {
		const body = fixed(
			`<w:tr>${tc(p("above"))}${tc(p("x"))}</w:tr><w:tr>${tc(p("gone"), "<w:hideMark/>")}${tc("<w:p/>", "<w:hideMark/>")}</w:tr><w:tr>${tc(p("below"))}${tc(p("y"))}</w:tr>`
		)

		await editedAsSaved(body, editor => {
			let at = -1

			editor.state.doc.descendants((node, pos) => {
				if (at < 0 && node.isTextblock && node.textContent === "gone") at = pos + 1

				return at < 0
			})
			editor.dispatch(editor.state.tr.delete(at, at + 4))
		})
	})

	it("spreads and squeezes a run's text into its w:fitText width", async () => {
		const lines = await linesOf(
			p("Name", '<w:fitText w:val="1440" w:id="1"/>') + p("A much longer label", '<w:fitText w:val="720" w:id="2"/>') + p("Name")
		)
		const fitted = lines.filter(entry => entry.text.trim() === "Name")

		expect(fitted[0]?.width).toBeCloseTo(96, 0)
		expect(fitted[1]?.width).toBeLessThan(40)
		expect(line(lines, "A much longer label").width).toBeCloseTo(48, 0)
	})

	it("fits a w:tcFitText cell's text into the cell's width", async () => {
		const lines = await linesOf(fixed(`<w:tr>${tc(p("Fit"), "<w:tcFitText/>")}${tc(p("Fit"))}</w:tr>`))
		const [first, second] = lines.filter(entry => entry.text.trim() === "Fit")

		expect(first?.width).toBeCloseTo(192, 0)
		expect(second?.width).toBeLessThan(40)
	})
})

const PICTURE =
	'<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="1905000" cy="952500"/><wp:docPr id="1" name="Picture 1"/>' +
	'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="a.png"/>' +
	'<pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm>' +
	'<a:off x="0" y="0"/><a:ext cx="1905000" cy="952500"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData>' +
	"</a:graphic></wp:inline></w:drawing></w:r></w:p>"

describe("autofit columns sized by pictures and nested tables", () => {
	it("gives a column holding only an inline picture the picture's width", async () => {
		const lines = await linesOf(table(`<w:tr>${cell(PICTURE)}${cell(p(LONG))}</w:tr>`, 2) + p("after"))

		// The picture is 200 px wide: the text column starts past it.
		expect(line(lines, LONG).x - 96).toBeGreaterThanOrEqual(199.5)
	})

	it("sizes a nested table whose grid gives no width by its cells' content", async () => {
		const nested = table(`<w:tr>${cell(p(LONG))}</w:tr>`, 1)
		const lines = await linesOf(table(`<w:tr>${cell(nested + p(""))}${cell(p("x"))}</w:tr>`, 2) + p("after"))

		expect(lines.filter(entry => entry.text.includes("sentence")).length).toBe(1)
		expect(line(lines, "x").x - 96).toBeGreaterThan(line(lines, LONG).width - 0.5)
	})
})

describe("autofit columns of an edited table", () => {
	it("are sized by the cells' content as edited, as the saved file lays them out", async () => {
		// 8 pt text in the first column; clearing part of its formatting makes that part wider than the column was.
		const body = table(`<w:tr>${cell(p("small words here", '<w:sz w:val="16"/>'))}${cell(p(LONG))}</w:tr>`, 2) + p("after")

		for (const budgetMs of [Infinity, 1]) {
			const opened = await pagedEditor(buildDocx({ body: body + SECTION }), budgetMs)
			const editor = opened.editor
			let at = -1

			editor.state.doc.descendants((node, pos) => {
				if (at < 0 && node.isTextblock && node.textContent === "small words here") at = pos + 1

				return at < 0
			})

			editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at, at + 5)))
			expect(await editor.execute({ type: "format.clear" })).toBe(true)
			await settleAll(editor)

			const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: editor.sessions })

			if (result.bytes === undefined) throw new Error("no bytes")

			expect(pageDigest(editor.layout)).toEqual(await savedDigest(result.bytes))
		}
	})
})
