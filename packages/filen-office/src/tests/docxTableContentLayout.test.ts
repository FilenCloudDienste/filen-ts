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

async function linesOf(body: string, options: Parameters<typeof layOut>[1] = {}): Promise<LineInfo[]> {
	const layout: DocumentLayout = await layOut(buildDocx({ body: body + SECTION }), options)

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

	it.each(["<w:caps/>", "<w:smallCaps/>"])("gives a column of capitals (%s) the width they are drawn at", async rPr => {
		const word = "Stra\u00dfeninternational"
		const lines = await linesOf(
			table(`<w:tr>${cell(p("international", rPr))}${cell(p(word, rPr))}${cell(p(LONG))}</w:tr>`, 3) + p("after")
		)

		expect(line(lines, "international").width).toBeGreaterThan(line(await linesOf(p("international")), "international").width)
		expect(lines.map(entry => entry.text.trim())).toContain(word)
	})

	it("counts the letter spacing of a column's text by grapheme cluster", async () => {
		const spacing = '<w:spacing w:val="40"/>'
		const start = async (text: string): Promise<number> =>
			line(await linesOf(table(`<w:tr>${cell(p(text, spacing))}${cell(p(LONG))}</w:tr>`, 2) + p("after")), LONG).x

		expect(await start("e\u0301".repeat(4))).toBeCloseTo(await start("\u00e9".repeat(4)), 1)
	})

	it("measures text that breaks without spaces by where its lines break", async () => {
		const chinese = "本项目旨在为用户提供安全可靠的端到端加密云存储服务，并持续改进性能与易用性。".repeat(8)
		const url = `https://example.com/${"documents/reports/2024/".repeat(8)}?id=1`
		const starts = (lines: readonly LineInfo[]): number[] =>
			[...new Set(lines.filter(entry => entry.text !== "after").map(entry => Math.round(entry.x)))].sort((a, b) => a - b)
		const row = async (...cells: string[]): Promise<LineInfo[]> =>
			linesOf(table(`<w:tr>${cells.map(text => cell(p(text))).join("")}</w:tr>`, cells.length) + p("after"))

		expect((await row("项目名称", chinese)).map(entry => entry.text)).toContain("项目名称")
		expect((await row("Reference", url)).map(entry => entry.text)).toContain("Reference")

		const three = await row("编号", "userName", chinese)

		expect(three.map(entry => entry.text)).toEqual(expect.arrayContaining(["编号", "userName"]))
		expect(starts(three).length).toBe(3)
	})

	it("keeps short text that could break without spaces on one line beside spaced text", async () => {
		const long = `${LONG} `.repeat(8).trim()

		for (const label of ["项目名称", "full-time", "2024年01月15日", "紧急联系人电话", "AB-1234-XY", "Non-Disclosure"]) {
			const lines = await linesOf(table(`<w:tr>${cell(p(label))}${cell(p(long))}</w:tr>`, 2) + p("after"))

			expect(lines.map(entry => entry.text)).toContain(label)
		}
	})

	it("keeps short columns whole beside many of long text that breaks without spaces", async () => {
		const margins = '<w:tblCellMar><w:left w:w="108" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar>'
		const text = "本项目旨在为用户提供安全可靠的端到端加密云存储服务，并持续改进性能与易用性。"

		for (const [labels, long, count] of [
			[["序号", "类型"], text + text.slice(0, 16), 7],
			[["序号", "类型", "负责人"], text + text.slice(0, 16), 7],
			[["序号", "类型"], text.slice(0, 20), 7]
		] as const) {
			const cells = [...labels, ...Array.from({ length: count }, () => long)].map(entry => cell(p(entry, '<w:sz w:val="21"/>')))
			const lines = await linesOf(table(`<w:tr>${cells.join("")}</w:tr>`, cells.length).replace(NO_MARGINS, margins) + p("after"))

			expect(lines.map(entry => entry.text)).toEqual(expect.arrayContaining([...labels]))
		}
	})

	it("breaks labels that need too much of the room rather than long text beside them to a character a line", async () => {
		const margins = '<w:tblCellMar><w:left w:w="108" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar>'
		const remark = "完成了平台的需求分析与总体设计，目前正在进行接口联调，预计下月底提交验收材料并组织用户培训。"
		const project = ["1", "城市综合管理平台", "张三", "信息技术中心", "13800138000", "2024年01月15日", "2024年06月30日"]
		const names = ["项目名称", "合同编号", "负责部门", "联系电话", "开始日期", "结束日期", "合同金额", "付款方式", "审批状态"]

		// The most lines a cell of the row may take, no more than when the remark counted as one word.
		for (const [labels, long, most] of [
			[project, remark, 5],
			[project, remark.repeat(3), 12],
			[Array.from({ length: 6 }, () => "紧急联系人电话"), remark.repeat(2), 7],
			[names, remark, 4]
		] as const) {
			const cells = [...labels, long].map(entry => cell(p(entry, '<w:sz w:val="21"/>')))
			const lines = await linesOf(table(`<w:tr>${cells.join("")}</w:tr>`, cells.length).replace(NO_MARGINS, margins) + p("after"))
			const columns = Map.groupBy(
				lines.filter(entry => entry.text !== "after"),
				entry => Math.round(entry.x)
			)
			const last = columns.get(Math.max(...columns.keys())) ?? []

			expect(columns.size).toBe(cells.length)
			expect(last.map(entry => entry.text).join("")).toBe(long)
			expect(Math.max(...[...columns.values()].map(column => column.length))).toBeLessThanOrEqual(most)

			for (const column of columns.values()) {
				const text = column.map(entry => entry.text).join("")

				if (text.length > 1) expect(column.length, text).toBeLessThanOrEqual(text.length / 2)
			}
		}
	})

	it("sizes columns by their content in what those with a grid width leave, whatever these hold", async () => {
		const row = `<w:tr>${cell(p(`${LONG} ${LONG}`), "<w:noWrap/>")}${cell(p("项目名称"))}${cell(p("安全可靠的加密云存储服务，".repeat(8)))}</w:tr>`
		const lines = await linesOf(table(row, 3).replace('<w:gridCol w:w="0"/>', '<w:gridCol w:w="1440"/>') + p("after"))

		// The first column's 1 in, then the label whole.
		expect(line(lines, "项目名称").x).toBeCloseTo(96 + 96, 0)
		expect(Math.max(...lines.map(entry => entry.x))).toBeLessThan(96 + 624 - 300)
	})

	it("narrows a label more the longer it is, not at once to a character a line", async () => {
		const long = `${LONG} `.repeat(40).trim()
		const width = async (length: number): Promise<number> => {
			const label = "项目名称与负责部门联系方式及其他说明事项".slice(0, length)
			const lines = await linesOf(table(`<w:tr>${cell(p(label))}${cell(p(long))}</w:tr>`, 2) + p("after"))

			// Where the second column starts, in characters (10 pt).
			return ((lines.find(entry => entry.text.includes("sentence"))?.x ?? 0) - 96) / (40 / 3)
		}

		expect(await width(9)).toBeGreaterThan(6)
		expect(await width(18)).toBeGreaterThan(3)
	})

	it("keeps Korean words whole unless w:wordWrap is off, as lines break them", async () => {
		const word = "가나다라마바사아자차카타파하".repeat(3)
		const width = async (pPr: string): Promise<number> => {
			const korean = `<w:p><w:pPr>${pPr}</w:pPr><w:r><w:t>${word}</w:t></w:r></w:p>`
			const lines = await linesOf(table(`<w:tr>${cell(korean)}${cell(p(`${LONG} `.repeat(12).trim()))}</w:tr>`, 2) + p("after"))

			// Where the second column starts.
			return Math.max(...lines.map(entry => entry.x)) - 96
		}

		expect(await width("")).toBeGreaterThan((await width('<w:wordWrap w:val="0"/>')) + 100)
	})

	it("leaves hidden text and pictures out of the columns' widths unless they are shown", async () => {
		const hide = "<w:vanish/>"
		const r = (text: string, rPr: string): string => `<w:r><w:rPr>${rPr}</w:rPr><w:t>${text}</w:t></w:r>`
		const second = async (first: string, options: Parameters<typeof layOut>[1] = {}): Promise<number> => {
			const lines = await linesOf(table(`<w:tr>${cell(first)}${cell(p("second"))}</w:tr>`, 2) + p("after"), options)

			return line(lines, "second").x
		}
		const plain = await second(p("x"))
		const hidden = `<w:p>${r(LONG, hide)}${r("x", "")}</w:p>`

		expect(await second(hidden)).toBeCloseTo(plain, 1)
		expect(await second(`<w:p>${r("x", "")}${r(LONG, "<w:specVanish/>")}</w:p>`)).toBeCloseTo(plain, 1)
		// The width is the shown run's in its own size, whatever the hidden one's before it.
		expect(await second(`<w:p>${r("y", `${hide}<w:sz w:val="96"/>`)}${r("x", "")}</w:p>`)).toBeCloseTo(plain, 1)
		expect(await second(PICTURE.replace("<w:r>", `<w:r><w:rPr>${hide}</w:rPr>`) + p("x"))).toBeCloseTo(plain, 1)
		expect(await second(hidden, { showHidden: true })).toBeGreaterThan(plain + 200)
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

	it.each(["<w:caps/>", "<w:smallCaps/>"])("fits capitals (%s) by the width they are drawn at", async rPr => {
		const lines = await linesOf(
			p("Stra\u00dfe", `${rPr}<w:fitText w:val="1440" w:id="1"/>`) +
				p("A much longer label", `${rPr}<w:fitText w:val="720" w:id="2"/>`) +
				fixed(`<w:tr>${tc(p("Fit", rPr), "<w:tcFitText/>")}${tc(p("x"))}</w:tr>`)
		)

		expect(line(lines, "Stra\u00dfe").width).toBeCloseTo(96, 1)
		expect(line(lines, "A much longer label").width).toBeCloseTo(48, 1)
		expect(line(lines, "Fit").width).toBeCloseTo(192, 1)
	})

	it.each(["", "<w:caps/>"])("fits text with letter spacing of its own (%s)", async rPr => {
		const spaced = `${rPr}<w:spacing w:val="40"/>`
		const lines = await linesOf(
			p("Name", `${spaced}<w:fitText w:val="1440" w:id="1"/>`) +
				p("A much longer label", `${spaced}<w:fitText w:val="720" w:id="2"/>`) +
				p("condensed label", `${rPr}<w:spacing w:val="-10"/><w:fitText w:val="720" w:id="3"/>`)
		)

		expect(line(lines, "Name").width).toBeCloseTo(96, 1)
		expect(line(lines, "A much longer label").width).toBeCloseTo(48, 1)
		expect(line(lines, "condensed label").width).toBeCloseTo(48, 1)
	})

	// Letter spacing goes by grapheme cluster: surrogate pairs, combining marks.
	it.each(["\u{20bb7}\u91ce\u5bb6\u{20bb7}", "e\u0301".repeat(4), "\u0e17\u0e35\u0e48\u0e19\u0e35\u0e48"])(
		"fits characters of several code units (%s)",
		async text => {
			const lines = await linesOf(
				p(text, '<w:fitText w:val="2880" w:id="1"/>') + p(text, '<w:spacing w:val="40"/><w:fitText w:val="300" w:id="2"/>')
			)
			const widths = lines.filter(entry => entry.text.trim() === text).map(entry => entry.width)

			expect(widths[0]).toBeCloseTo(192, 1)
			expect(widths[1]).toBeCloseTo(20, 1)
		}
	)

	it("leaves the text of a text box out of the text it is anchored in when fitting", async () => {
		const note = "a note of its own that is much longer than the text beside it"
		const story = `<w:txbxContent><w:p><w:r><w:t>${note}</w:t></w:r></w:p></w:txbxContent>`
		const drawing =
			'<w:drawing><wp:anchor behindDoc="0" allowOverlap="1" layoutInCell="1" relativeHeight="1" simplePos="0" locked="0"><wp:simplePos x="0" y="0"/>' +
			'<wp:positionH relativeFrom="page"><wp:posOffset>952500</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>4762500</wp:posOffset></wp:positionV>' +
			'<wp:extent cx="1905000" cy="952500"/><wp:wrapNone/><wp:docPr id="3" name="t"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">' +
			`<wps:wsp><wps:txbx>${story}</wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>`
		const vml = `<w:pict><v:shape id="s" style="position:absolute;width:150pt;height:75pt"><v:textbox>${story}</v:textbox></v:shape></w:pict>`
		const boxes = [
			drawing,
			vml,
			`<mc:AlternateContent><mc:Choice Requires="wps">${drawing}</mc:Choice><mc:Fallback>${vml}</mc:Fallback></mc:AlternateContent>`
		]
		const fit = '<w:rPr><w:fitText w:val="1440" w:id="1"/></w:rPr>'

		for (const box of boxes) {
			const lines = await linesOf(
				fixed(`<w:tr>${tc(`<w:p><w:r>${box}<w:t>Total</w:t></w:r></w:p>`, "<w:tcFitText/>")}${tc(p("x"))}</w:tr>`) +
					`<w:p><w:r>${fit}${box}</w:r><w:r>${fit}<w:t>Name</w:t></w:r></w:p>`
			)

			expect(line(lines, "Total").width).toBeCloseTo(192, 1)
			expect(line(lines, "Name").width).toBeCloseTo(96, 1)
		}
	})

	it("squeezes a run's own character spacing with its text", async () => {
		for (const spacing of [60, -10]) {
			const rPr = `<w:spacing w:val="${spacing}"/>`
			const lines = await linesOf(p("Amuchlongerlabel", `${rPr}<w:fitText w:val="720" w:id="1"/>`))

			expect(lines[0]?.width).toBeCloseTo(48, 1)

			const cells = await linesOf(fixed(`<w:tr>${tc(p(LONG, rPr), "<w:tcFitText/>")}${tc(p("x"))}</w:tr>`))

			expect(line(cells, LONG).width).toBeCloseTo(192, 1)
		}
	})

	it("adds the same character spacing to a run's text at any character scale", async () => {
		const width = async (rPr: string): Promise<number> => (await linesOf(p("HHHHHHHHHH", rPr)))[0]?.width ?? 0

		for (const scale of [50, 100, 200]) {
			const w = `<w:w w:val="${scale}"/>`

			// 5 pt after each of ten letters.
			expect((await width(`<w:spacing w:val="100"/>${w}`)) - (await width(w))).toBeCloseTo((10 * 100) / 15, 1)
		}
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
