import { strFromU8, strToU8, unzipSync } from "fflate"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { docxSchema, type DocxEditorCommand } from "../core/docx/edit/index"
import { readRtf } from "../core/rtf/index"
import { openRtfSource, writeRtf } from "../core/rtf/write/writer"
import { editRtf, latin1, paragraphs, saveRtf, type RtfEditing } from "./rtfWriteFixtures"

// Edits whose WordprocessingML leaves a default out where RTF states it, or states one RTF leaves out: they save, and
// the file reads back as the edit.

const HEADER =
	"{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\froman Times New Roman;}{\\f1 Arial;}{\\f2 David;}}" +
	"{\\colortbl;\\red255\\green0\\blue0;}{\\stylesheet{\\ql Normal;}{\\s1\\cbpat1 \\sbasedon0 Filled;}}"
const PARA = "\\pard\\plain\\f0\\fs24 First para\\par\n"
const ROW = "\\trowd\\trgaph108\\trleft0\\cellx3000\\cellx6000"
const FILLED = "\\trowd\\trgaph108\\trleft0\\clcbpat1\\cellx3000\\cellx6000"
const cells = (row: string, name: string): string => `${row}\\pard\\plain\\intbl ${name}1 cell\\cell ${name}2 cell\\cell\\row\n`
const END = "\\pard\\plain\\f0\\fs24 After it\\par\n}"

async function bodyXml(bytes: Uint8Array): Promise<string> {
	const read = await readRtf(bytes)

	if (!read.ok) throw new Error(read.reason)

	return strFromU8(unzipSync(read.docx)["word/document.xml"] ?? new Uint8Array())
}

// The document with `commands` run at the paragraph holding `text` (`tracked`: from there on), where a word is typed
// too: as saved and read back.
async function edited(
	rtf: string,
	text: string,
	commands: DocxEditorCommand | readonly DocxEditorCommand[],
	{ tracked, selected = 0 }: { readonly tracked?: number; readonly selected?: number } = {}
): Promise<{ out: string; xml: string; bytes: Uint8Array; locked: number }> {
	const editing = await editRtf(latin1(rtf))
	const session = editing.session

	expect(editing.locked).toBe(0)

	const at = [...paragraphs(session.state.doc), ...paragraphs(session.state.doc, true)].find(({ node }) =>
		node.textContent.includes(text)
	)

	if (at === undefined) throw new Error(`no paragraph with ${text}`)

	session.dispatch(session.state.tr.insertText("Typed ", at.pos + 1))
	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at.pos + 1, at.pos + 1 + selected)))

	for (const [k, command] of [commands].flat().entries()) {
		if (k === tracked) editing.opened.context.review.tracking = true

		expect(await editing.editor.execute(command)).toBe(true)
	}

	const { bytes } = await saveRtf(editing)
	const xml = await bodyXml(bytes)

	expect(xml).toContain("Typed ")

	const { locked } = await editRtf(bytes)

	// A row's old properties may lock its table.
	if (tracked === undefined) expect(locked).toBe(0)

	return { out: strFromU8(bytes, true), xml, bytes, locked }
}

// The document with its translation's body changed by `change`, written and read back.
async function rewritten(rtf: string, change: (xml: string) => string): Promise<{ out: string; xml: string }> {
	const source = await openRtfSource(latin1(rtf))

	if (source === undefined) throw new Error("not RTF")

	const xml = strFromU8(unzipSync(source.read.docx)["word/document.xml"] ?? new Uint8Array())
	const next = change(xml)

	expect(next).not.toBe(xml)

	const { bytes } = await writeRtf(source, { parts: new Map([["word/document.xml", strToU8(next)]]) })

	return { out: strFromU8(bytes, true), xml: await bodyXml(bytes) }
}

describe("RTF writer: paragraph and table defaults", () => {
	it("saves a tab stop without a leader", async () => {
		const { out, xml } = await edited(HEADER + PARA + END, "First", {
			type: "paragraph.tabs",
			set: [{ position: 1440, alignment: "left", leader: "none" }]
		})

		expect(out).toContain("\\tx1440")
		expect(xml).toContain('<w:tab w:val="left" w:pos="1440"/>')
	})

	it("saves a minimum row height, set or shared out, and tells it from an exact one", async () => {
		const plain = HEADER + cells(ROW, "A") + cells(ROW, "B") + END
		const exact = HEADER + cells(`${ROW.replace("\\trowd", "\\trowd\\trrh-700")}`, "A") + END

		expect((await edited(plain, "A1", { type: "table.row.height", twips: 600, rule: "atLeast" })).out).toContain("\\trrh600")
		expect((await edited(plain, "A1", { type: "table.row.height", twips: 600, rule: "exact" })).out).toContain("\\trrh-600")
		expect((await edited(exact, "A1", { type: "table.row.height", twips: 700, rule: "atLeast" })).xml).toContain(
			'<w:trHeight w:val="700" w:hRule="atLeast"/>'
		)
		expect((await edited(plain, "A1", { type: "table.distributeRows", heights: [500, 700] })).out.match(/\\trrh600/gu)).toHaveLength(2)
	})

	it("saves AutoFit to the window and to fixed widths", async () => {
		for (const row of [ROW, `${ROW.replace("\\trowd", "\\trowd\\trautofit1")}`]) {
			const window = await edited(HEADER + cells(row, "A") + END, "A1", { type: "table.autoFit", mode: "window" })

			expect(window.out).toContain("\\trftsWidth2\\trwWidth5000")
			expect(window.out).toContain("\\trautofit1")
			expect(window.xml).not.toContain("<w:tblLayout")
		}

		const fixed = await edited(HEADER + cells(ROW.replace("\\trowd", "\\trowd\\trautofit1"), "A") + END, "A1", {
			type: "table.autoFit",
			mode: "fixed"
		})

		expect(fixed.xml).toContain('<w:tblLayout w:type="fixed"/>')
	})

	it("saves tracked table changes with what the table was before", async () => {
		const window: DocxEditorCommand = { type: "table.autoFit", mode: "window" }
		const contents: DocxEditorCommand = { type: "table.autoFit", mode: "contents" }
		const old = (xml: string): string => /<w:tblPrChange .*?<\/w:tblPrChange>/u.exec(xml)?.[0] ?? ""

		for (const [commands, tracked] of [
			[[window], 0],
			[[contents], 0],
			[[window, { type: "table.align", align: "center" }], 1],
			[[contents, { type: "table.align", align: "center" }], 1],
			[[window, { type: "table.autoFit", mode: "fixed" }], 1],
			[[contents, window], 1],
			[[{ type: "table.align", align: "center" }], 0],
			[[{ type: "table.row.height", twips: 600, rule: "atLeast" }], 0]
		] as const) {
			const { xml } = await edited(HEADER + cells(ROW, "A") + cells(ROW, "B") + END, "A1", commands, { tracked })

			if (commands[0].type === "table.row.height") expect(xml).toContain("<w:trPrChange ")
			else expect(old(xml)).toContain("<w:tblPr>")
			// Nothing changed in a cell is no change.
			if (commands.length === 1 && commands[0] === window) expect(xml).not.toContain("<w:tcPrChange ")
		}
	})

	it("saves tracked changes of a table with cells across its columns or a first row starting at a later one", async () => {
		const title = `${ROW.replace("\\cellx3000", "")}\\pard\\plain\\intbl Title across\\cell\\row\n`
		const later = title.replace("\\trleft0", "\\trleft3000").replace("Title across", "Later cell")

		for (const [commands, change] of [
			[[{ type: "table.row.height", twips: 600, rule: "atLeast" }], "trPrChange"],
			[[{ type: "table.autoFit", mode: "window" }], "tblPrChange"],
			[[{ type: "table.autoFit", mode: "contents" }], "tblPrChange"],
			[[{ type: "table.align", align: "center" }], "tblPrChange"],
			[[{ type: "table.cell.shading", fill: "FF0000" }], "tcPrChange"]
		] as const) {
			for (const [first, at] of [
				[title, "Title"],
				[title, "A1"],
				[later, "Later"],
				[later, "A1"]
			] as const) {
				const { xml } = await edited(HEADER + first + cells(ROW, "A") + cells(ROW, "B") + END, at, commands, { tracked: 0 })

				expect(xml).toContain(`<w:${change} `)
				expect(xml).toContain(first === title ? '<w:gridSpan w:val="2"/>' : '<w:gridBefore w:val="1"/>')
				// The cells a change is not made in have none.
				if (change === "trPrChange") expect(xml).not.toContain("<w:tcPrChange ")
			}
		}
	})

	it("states a fill taken away, of a cell and of a paragraph whose style has one", async () => {
		const none = '<w:shd w:val="clear" w:color="auto" w:fill="auto"/>'
		const cell = await edited(HEADER + cells(FILLED, "A") + END, "A1", { type: "table.cell.shading", fill: null })

		expect(cell.out).toMatch(/\\clcbpat0(?:\\\w+)*\\cellx3000/u)
		expect(cell.xml).toContain(none)

		const paragraph = await edited(`${HEADER}\\pard\\plain\\s1\\cbpat1\\f0\\fs24 Styled para\\par\n${END}`, "Styled", {
			type: "paragraph.shading",
			fill: null
		})

		expect(paragraph.out).toContain("\\cbpat0")
		expect(paragraph.xml).toContain(none)
	})

	it("states a run without a fill and a row without its table's", async () => {
		const none = '<w:shd w:val="clear" w:color="auto" w:fill="auto"/>'
		const run = await rewritten(`${HEADER}\\pard\\plain\\f0{\\chcbpat1 Marked}\\par\n${END}`, xml =>
			xml.replace('<w:shd w:val="clear" w:color="auto" w:fill="FF0000"/>', none)
		)

		expect(run.out).toContain("\\chcbpat0")
		expect(run.xml).toContain(none)

		const shaded = ROW.replace("\\trowd", "\\trowd\\trcbpat1")
		const row = await rewritten(HEADER + cells(shaded, "A") + cells(ROW, "B") + END, xml => xml.replace("B1 cell", "B1 cell more"))

		expect(row.xml).toContain(`<w:tblPrEx>${none}</w:tblPrEx>`)

		const added = await rewritten(HEADER + cells(shaded, "A") + cells(shaded, "B") + END, xml => {
			const second = xml.lastIndexOf("<w:tr>")

			return `${xml.slice(0, second)}<w:tr><w:tblPrEx>${none}</w:tblPrEx>${xml.slice(second + "<w:tr>".length)}`
		})

		expect(added.out).toContain("\\trcbpat0")
		expect(added.xml).toContain(`<w:tblPrEx>${none}</w:tblPrEx>`)
	})
})

describe("RTF writer: AutoFit to contents", () => {
	const grid = (xml: string): string[] => [...xml.matchAll(/<w:gridCol w:w="(\d+)"\/>/gu)].map(match => match[1] ?? "")
	// Each \cellx of the rows written: their edges, from \trleft.
	const edges = (out: string): number[][] =>
		[...out.matchAll(/\\trowd\\trftsWidth[^{}]*|\\trowd\\trgaph(?=[^{}]*\\trautofit1)[^{}]*/gu)].map(row =>
			[...row[0].matchAll(/\\(?:trleft|cellx)(-?\d+)/gu)].map(match => Number(match[1]))
		)
	const spanned = "\\trowd\\trgaph108\\trleft0\\cellx6000\\pard\\plain\\intbl Title across\\cell\\row\n"
	// Rows with cells of their own edges, each named by its letter.
	const uneven = (...rows: readonly (readonly number[])[]): string =>
		rows
			.map(
				(row, k) =>
					`\\trowd\\trgaph108\\trleft0${row.map(edge => `\\cellx${edge}`).join("")}\\pard\\plain\\intbl ` +
					`${row.map((_, cell) => `${"ABC"[k] ?? ""}${cell + 1} cell\\cell`).join(" ")}\\row\n`
			)
			.join("")
	const later = "\\trowd\\trgaph108\\trleft3000\\cellx6000\\pard\\plain\\intbl Later cell\\cell\\row\n"
	const contents: DocxEditorCommand = { type: "table.autoFit", mode: "contents" }

	for (const [name, table, columns, spans] of [
		["a plain table", cells(ROW, "A") + cells(ROW, "B"), 2, 0],
		["a table with a cell across its columns", spanned + cells(ROW, "A"), 2, 1],
		["a table with a row starting at a later column", cells(ROW, "A") + later, 2, 0],
		["a table whose first row starts at a later column", later + cells(ROW, "A"), 2, 0],
		["a table whose rows end at different columns", uneven([6000], [3000]), 2, 1],
		["a table with a column only cells across columns are in", uneven([2000, 6000], [4000, 6000]), 3, 2],
		["a table of staggered cells", uneven([3000, 6000], [1500, 4500, 6000]), 4, 3],
		["a form", uneven([1500, 6000], [1500, 3000, 6000], [4000, 6000]), 4, 3]
	] as const) {
		it(`saves ${name}, its columns still sized by content`, async () => {
			const { out, xml, bytes } = await edited(HEADER + table + END, "A1", contents)
			const written = edges(out)

			expect(written.length).toBeGreaterThan(0)
			for (const row of written) expect(row.every((edge, k) => k === 0 || edge > (row[k - 1] ?? Infinity))).toBe(true)

			expect(xml).not.toContain("<w:tblLayout")
			expect(xml).toContain('<w:tcW w:w="0" w:type="auto"/>')
			expect(grid(xml)).toEqual(Array.from({ length: columns }, () => "0"))
			expect(xml.match(/<w:gridSpan /gu)?.length ?? 0).toBe(spans)
			expect(xml.match(/<w:gridBefore w:val="1"\/>/gu)?.length ?? 0).toBe(table.includes("Later") ? 1 : 0)

			// Saved again after another edit of the reopened file.
			const again = await editRtf(bytes)
			const cell = paragraphs(again.session.state.doc, true)[0]

			if (cell === undefined) throw new Error("no cell")

			again.session.dispatch(again.session.state.tr.setSelection(TextSelection.create(again.session.state.doc, cell.pos + 1)))
			expect(await again.editor.execute({ type: "table.row.insertBelow" })).toBe(true)
			expect(grid(await bodyXml((await saveRtf(again)).bytes))).toEqual(grid(xml))
		})
	}

	it("saves one whose cells were merged into one before or after", async () => {
		const merge = async (editing: RtfEditing): Promise<boolean> => {
			const [first, last] = paragraphs(editing.session.state.doc, true)

			if (first === undefined || last === undefined) throw new Error("no cells")

			editing.session.dispatch(
				editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, first.pos + 1, last.pos + 2))
			)

			return editing.editor.execute({ type: "table.cells.merge" })
		}

		for (const before of [true, false]) {
			const editing = await editRtf(latin1(HEADER + cells(ROW, "A") + END))

			if (before) expect(await merge(editing)).toBe(true)

			const cell = paragraphs(editing.session.state.doc, true)[0]

			if (cell === undefined) throw new Error("no cell")

			editing.session.dispatch(editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, cell.pos + 1)))
			expect(await editing.editor.execute(contents)).toBe(true)
			if (!before) expect(await merge(editing)).toBe(true)

			const xml = await bodyXml((await saveRtf(editing)).bytes)

			expect(grid(xml)).toEqual(["0", "0"])
			expect(xml).toContain('<w:gridSpan w:val="2"/>')
		}
	})

	it("saves a table whose rows define one more cell than they hold", async () => {
		const row = ROW.replace("\\cellx6000", "\\cellx6000\\cellx7000")

		for (const options of [{}, { tracked: 0 }]) {
			const { xml } = await edited(HEADER + cells(row, "A") + cells(row, "B") + END, "A1", contents, options)

			expect(xml.match(/<w:gridAfter w:val="1"\/>/gu)?.length).toBeGreaterThanOrEqual(2)
		}
	})

	it("saves a merge that leaves a column of a twip to cells across it", async () => {
		const row = (...at: readonly number[]): string =>
			`\\trowd\\trgaph108\\trleft0\\trautofit1${at.map(edge => `\\clftsWidth1\\cellx${edge}`).join("")}\\pard\\plain\\intbl ` +
			`${at.map((_, k) => `${at.length === 2 ? "A" : "B"}${k + 1} cell\\cell`).join(" ")}\\row\n`
		const editing = await editRtf(latin1(HEADER + row(2000, 2001) + row(2001) + END))
		const session = editing.session
		const cell = paragraphs(session.state.doc, true)[0]

		if (cell === undefined) throw new Error("no cell")

		session.dispatch(
			session.state.tr.setSelection(TextSelection.create(session.state.doc, cell.pos + 1, cell.pos + 1 + "A1 cell".length + 4))
		)
		expect(await editing.editor.execute({ type: "table.cells.merge" })).toBe(true)
		expect(grid(await bodyXml((await saveRtf(editing)).bytes))).toHaveLength(2)
	})

	it("keeps a column whose width is a twip in a table fitted to its content", async () => {
		const row = ROW.replace("\\trowd", "\\trowd\\trautofit1")
		const near = cells(row, "A") + cells(row.replace("cellx3000", "cellx3001"), "B")

		for (const [selected, command, left] of [
			["A1 cell".length + 4, { type: "table.cells.merge" }, ["3000", "1", "2999"]],
			[0, { type: "table.column.delete" }, ["1", "2999"]]
		] as const) {
			const editing = await editRtf(latin1(HEADER + near + END))
			const session = editing.session
			const cell = paragraphs(session.state.doc, true)[0]

			if (cell === undefined) throw new Error("no cell")

			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, cell.pos + 1, cell.pos + 1 + selected)))
			expect(await editing.editor.execute(command)).toBe(true)
			expect(grid(await bodyXml((await saveRtf(editing)).bytes))).toEqual(left)
		}
	})

	it("saves a nested table's, and a tracked one with the grid it had", async () => {
		const nested =
			"\\trowd\\trgaph108\\trleft0\\cellx6000\\pard\\plain\\intbl\\itap2 N1 cell\\nestcell N2 cell\\nestcell" +
			"{\\*\\nesttableprops\\trowd\\trgaph108\\cellx2000\\cellx4000\\nestrow}\\pard\\plain\\intbl Outer cell\\cell\\row\n"

		expect(grid((await edited(HEADER + nested + END, "N1", contents)).xml)).toEqual(["6000", "0", "0"])

		const editing = await editRtf(latin1(HEADER + cells(ROW, "A") + END))
		const session = editing.session
		const cell = paragraphs(session.state.doc, true)[0]

		if (cell === undefined) throw new Error("no cell")

		editing.opened.context.review.tracking = true
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, cell.pos + 1)))
		expect(await editing.editor.execute(contents)).toBe(true)

		const xml = await bodyXml((await saveRtf(editing)).bytes)

		expect(xml).toMatch(
			/<w:tblGrid><w:gridCol w:w="0"\/><w:gridCol w:w="0"\/><w:tblGridChange w:id="\d+"><w:tblGrid><w:gridCol w:w="3000"\/>/u
		)
	})
})

describe("RTF writer: section defaults", () => {
	const DOC = HEADER + PARA + END
	const setup = (xml: string, name: string): string => new RegExp(`<w:${name}[ >].*?(?:/>|</w:${name}>)`, "u").exec(xml)?.[0] ?? ""

	for (const restart of ["newPage", "newSection", "continuous"] as const) {
		it(`saves line numbers restarting per ${restart}, their gap from the text the automatic one`, async () => {
			const numbered = `<w:lnNumType w:countBy="1" w:distance="360" w:start="0" w:restart="${restart}"/>`
			const command: DocxEditorCommand = { type: "page.setup", lineNumbers: { countBy: 1, start: 1, restart } }

			const added = await edited(DOC, "First", command)

			expect(added.out).toContain("\\linemod1\\linex360\\linestarts1")
			expect(setup(added.xml, "lnNumType")).toBe(numbered)

			// A document that has line numbers already.
			const other = restart === "newPage" ? "\\linecont" : "\\lineppage"
			const changed = await edited(DOC.replace("\\pard", `\\sectd\\linemod1${other}\\pard`), "First", command)

			expect(setup(changed.xml, "lnNumType")).toBe(numbered)
		})
	}

	it("keeps the body's section from the section words after a field in its header, footer or note", async () => {
		const field = "{\\field{\\*\\fldinst PAGE}{\\fldrslt 1}}\\sectd \\ltrsect\\lndscpsxn\\linex0\\cols3\\endnhere "
		const footer = `{\\footerr \\pard\\plain ${field}\\par}`
		const note = `{\\super\\chftn}{\\footnote \\pard\\plain ${field}\\par}`
		const source = DOC.replace("\\pard", `\\sectd\\linemod1${footer}\\pard`).replace("\\par\n", `${note}\\par\n`)

		expect(source).toContain(note)

		const read = await bodyXml(latin1(source))

		expect(setup(read, "lnNumType")).toContain('w:distance="360"')
		expect(read).not.toContain('w:orient="landscape"')
		expect(read).not.toContain('w:num="3"')

		for (const text of [source, DOC.replace("\\pard", `\\sectd${footer}\\pard`)]) {
			const { xml } = await edited(text, "First", {
				type: "page.setup",
				lineNumbers: { countBy: 1, start: 1, restart: "newSection" }
			})

			expect(setup(xml, "lnNumType")).toBe('<w:lnNumType w:countBy="1" w:distance="360" w:start="0" w:restart="newSection"/>')
		}
	})

	it("saves a narrower column left or right of the other", async () => {
		for (const [first, second] of [
			[2640, 5280],
			[5280, 2640]
		] as const) {
			const { out, xml } = await edited(DOC, "First", {
				type: "page.setup",
				columns: {
					count: 2,
					space: 720,
					widths: [
						{ width: first, space: 720 },
						{ width: second, space: 0 }
					]
				}
			})

			expect(out).toContain(`\\colno1\\colw${first}\\colsr720\\colno2\\colw${second}\\colsr0`)
			expect(xml).toContain(`<w:col w:w="${first}" w:space="720"/><w:col w:w="${second}" w:space="0"/>`)
		}
	})
})

describe("RTF writer: runs of two scripts", () => {
	const runProperties = (xml: string): string => /<w:rPr>(?:(?!<\/w:rPr>).)*<\/w:rPr>(?=<w:t[ >][^<]*Mixed)/u.exec(xml)?.[0] ?? ""

	it("keeps a rewritten run's fonts, sizes, weights and languages with the script they are of", async () => {
		for (const [words, written] of [
			["\\rtlch\\af2\\ab\\afs32\\alang1037\\ltrch\\f1\\fs20\\lang1033", "\\ltrch\\f1\\fs20\\lang1033"],
			["\\ltrch\\af1\\ab\\afs32\\alang1033\\rtlch\\f2\\fs20\\lang1037", "\\rtlch\\f2\\fs20\\lang1037"]
		] as const) {
			const source = `${HEADER}\\pard\\plain{${words} Mixed text}\\par\n${END}`
			const before = runProperties(await bodyXml(latin1(source)))
			const { out, xml } = await rewritten(source, body => body.replace("Mixed text", "Mixed texts"))

			expect(before).toContain("<w:rFonts")
			expect(runProperties(xml)).toBe(before)
			expect(out).toContain(written)
		}
	})
})

describe("RTF writer: tracked formatting around fields", () => {
	it("saves it for a paragraph with a link or a page number", async () => {
		const link = '{\\field{\\*\\fldinst {\\f0 HYPERLINK "https://filen.io/help"}}{\\fldrslt {\\f0\\ul link}}}'

		for (const field of [link, "\\chpgn "]) {
			const { xml, locked } = await edited(
				`${HEADER}\\pard\\plain\\f0\\fs24 See ${field} now\\par\n${END}`,
				"See",
				{ type: "format.bold" },
				{ tracked: 0, selected: "Typed See  now".length + (field === link ? "link".length : 1) }
			)
			const runs = [...xml.matchAll(/<w:r>(?:(?!<\/w:r>).)*<\/w:r>/gu)].map(match => match[0])
			const parts = runs.filter(run => run.includes("<w:fldChar "))

			expect(locked).toBe(0)
			expect(parts).toHaveLength(3)
			for (const part of parts) expect(part).toMatch(/<w:b\/>.*<w:rPrChange /u)
		}
	})
})

describe("RTF writer: text of right-to-left styles", () => {
	const STYLES =
		"{\\s2\\rtlpar\\ltrch\\af1\\afs24\\rtlch\\f2\\fs28 \\sbasedon0 Hebrew;}{\\s3 \\sbasedon2 Child;}{\\*\\cs5\\additive\\rtlch\\f2 HebChar;}}"
	const STYLED = HEADER.replace(/\}$/u, STYLES)
	const RTL_NORMAL = HEADER.replace("{\\ql Normal;}", "{\\ltrch\\af1\\afs24\\rtlch\\f2\\fs28 Normal;}")
	const HEBREW = "\\pard\\plain\\s2\\rtlpar{\\ltrch\\af1\\afs24\\rtlch\\f2\\fs28 Hebrew para}\\rtlch\\par\n"
	const LATIN = "\\pard\\plain\\s2\\rtlpar{\\rtlch\\af2\\afs28\\ltrch\\f1\\fs24 Hebrew para}\\par\n"
	// The w:rtl of the run or paragraph mark matched by `end`, after its properties.
	const direction = (xml: string, end: string): string | undefined =>
		new RegExp(`<w:rPr>((?:(?!</w:rPr>).)*)</w:rPr>${end}`, "u").exec(xml)?.[1]?.match(/<w:rtl[^>]*>/u)?.[0]
	const run = (xml: string, text: string): string | undefined => direction(xml, `<w:t[ >][^<]*${text}`)

	it("saves another style for a paragraph of one, its text in the direction it had", async () => {
		for (const [para, rtl] of [
			[HEBREW, "<w:rtl/>"],
			[LATIN, undefined]
		] as const) {
			for (const command of [
				{ type: "style.set", style: "heading1" },
				{ type: "style.set", style: "normal" },
				{ type: "style.apply", styleId: "Normal" }
			] as const)
				expect(run((await edited(STYLED + para + END, "Hebrew", command)).xml, "Hebrew para")).toBe(rtl)
		}
	})

	it("saves a paragraph of one with its formatting cleared", async () => {
		for (const para of [HEBREW, LATIN])
			await edited(STYLED + para + END, "Hebrew", { type: "format.clearAll" }, { selected: "Typed Hebrew para".length })
	})

	it("turns text given one right-to-left", async () => {
		for (const styleId of ["Hebrew", "Child"]) {
			const { xml } = await edited(STYLED + PARA + END, "First", { type: "style.apply", styleId })

			expect(run(xml, "First")).toBe("<w:rtl/>")
		}

		const { xml } = await edited(STYLED + PARA + END, "First", { type: "style.apply", styleId: "HebChar" }, { selected: 6 })

		expect(run(xml, "Typed")).toBe("<w:rtl/>")
		expect(run(xml, "First")).toBeUndefined()
	})

	it("saves tracked formatting of left-to-right text of one", async () => {
		const { xml, locked } = await edited(STYLED + LATIN + END, "Hebrew", { type: "format.bold" }, { tracked: 0, selected: 12 })
		const old = /<w:rPrChange .*?<\/w:rPrChange>/u.exec(xml)?.[0]

		expect(locked).toBe(0)

		expect(old).toContain('<w:rtl w:val="0"/>')
		expect(xml.replace(old ?? "", "")).toContain('<w:rtl w:val="0"/>')
	})

	it("saves blocks added to a document whose default style is one", async () => {
		const LTR = "\\pard\\plain\\f0\\fs24 First para\\par\n"

		for (const para of [LTR, LTR.replace("\\plain", "\\plain\\s0")]) {
			const { xml } = await edited(RTL_NORMAL + para + END, "First", { type: "table.insert", rows: 1, cols: 1 })

			expect(xml).toContain("<w:tbl>")
			expect(run(xml, "First")).toBe('<w:rtl w:val="0"/>')
		}

		const linked = await edited(RTL_NORMAL + LTR + END, "First", { type: "link.set", target: "https://filen.io" }, { selected: 6 })

		expect(linked.xml).toContain("HYPERLINK")

		const editing = await editRtf(latin1(RTL_NORMAL + LTR + END))
		const session = editing.session
		const paragraph = docxSchema.nodes.paragraph.create(null, docxSchema.text("Added"))

		session.dispatch(session.state.tr.insert(0, [paragraph, docxSchema.nodes.paragraph.create()]))

		const xml = await bodyXml((await saveRtf(editing)).bytes)

		expect(run(xml, "Added")).toBe("<w:rtl/>")
		expect(direction(xml, "</w:pPr>")).toBe("<w:rtl/>")
	})
})
