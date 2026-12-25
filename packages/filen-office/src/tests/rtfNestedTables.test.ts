import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { strFromU8, unzipSync } from "fflate"
import type { Node as ProseNode } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxEditorCommand } from "../core/docx/edit/index"
import { readRtf } from "../core/rtf/index"
import { RtfTokenizer, Token } from "../core/rtf/tokenizer"
import { RtfWriteRefusal } from "../core/rtf/write/out"
import { CORPUS_DIR } from "./corpusDir"
import { editRtf, latin1, paragraphs, saveRtf, type RtfEditing } from "./rtfWriteFixtures"
import { budget, cpuMs } from "./timing"

// Rows of nested tables (RTF 1.9.1 "Tables": \itapN paragraphs ending in \nestcell, the row's definitions in
// {\*\nesttableprops ... \nestrow}) inserted and deleted: the new row written in that form, the rest of the outer
// row's bytes kept.

const H = "{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\froman Times New Roman;}}"

async function documentXml(bytes: Uint8Array): Promise<string> {
	const read = await readRtf(bytes)

	if (!read.ok) throw new Error(read.reason)

	return strFromU8(unzipSync(read.docx)["word/document.xml"] ?? new Uint8Array())
}

// The tables' row counts in document order (outer tables before those nested in them).
function rowCounts(xml: string): number[] {
	const counts: number[] = []
	const stack: number[] = []

	for (const match of xml.matchAll(/<w:tbl>|<\/w:tbl>|<w:tr[ >]/gu)) {
		if (match[0] === "<w:tbl>") {
			stack.push(counts.length)
			counts.push(0)
		} else if (match[0] === "</w:tbl>") stack.pop()
		else {
			const at = stack.at(-1)

			if (at !== undefined) counts[at] = (counts[at] ?? 0) + 1
		}
	}

	return counts
}

async function execute(editing: RtfEditing, text: string, command: string | DocxEditorCommand): Promise<boolean> {
	const s = editing.session
	const cell = paragraphs(s.state.doc, true).find(({ node }) => node.textContent.includes(text))

	if (cell === undefined) throw new Error(`no cell with ${text}`)

	s.dispatch(s.state.tr.setSelection(TextSelection.create(s.state.doc, cell.pos + 1)))

	return editing.editor.execute(typeof command === "string" ? ({ type: command } as never) : command)
}

// As LibreOffice writes a nested table: no groups around it.
const BARE =
	`${H}\\trowd\\trgaph108\\trleft0\\cellx6000\\pard\\intbl\\itap2 N1 cell\\nestcell{\\*\\nesttableprops\\trowd\\trgaph108\\trleft100\\tblind208\\tblindtype3\\cellx3000\\nestrow}` +
	"\\pard\\intbl\\itap2 N2 cell\\nestcell{\\*\\nesttableprops\\trowd\\trgaph108\\trleft100\\tblind208\\tblindtype3\\cellx3000\\nestrow}" +
	"\\pard\\intbl Outer cell\\cell\\row\\pard After\\par}"

// As Word writes it (RTF 1.9.1's example): each nested cell and row followed by {\nonesttables \par }, in groups.
const WORD =
	`${H}\\trowd\\trgaph108\\trleft0\\cellx6000\\pard\\plain\\intbl\\itap2 {N1 cell\\nestcell{\\nonesttables\n\\par }}` +
	"\\pard\\plain\\intbl\\itap2 {{\\*\\nesttableprops\\trowd\\trgaph108\\trleft8\\clftsWidth3\\clwWidth2340\\cellx2348\\nestrow}{\\nonesttables\n\\par }}" +
	"\\pard\\plain\\intbl\\itap2 {N2 cell\\nestcell{\\nonesttables\n\\par }}" +
	"\\pard\\plain\\intbl\\itap2 {{\\*\\nesttableprops\\trowd\\trgaph108\\trleft8\\clftsWidth3\\clwWidth2340\\cellx2348\\nestrow}{\\nonesttables\n\\par }}" +
	"\\pard\\plain\\intbl {Outer cell\\cell}\\trowd\\trgaph108\\trleft0\\cellx6000\\row\\pard\\plain After\\par}"

// Three levels: a table in a cell of a table nested in the outer one.
const DEEP =
	`${H}\\trowd\\trgaph108\\trleft0\\cellx8000` +
	"\\pard\\intbl\\itap3 D1 cell\\nestcell{\\*\\nesttableprops\\trowd\\trgaph108\\trleft200\\cellx3000\\nestrow}{\\nonesttables\\par}" +
	"\\pard\\intbl\\itap2 M1 cell\\nestcell{\\*\\nesttableprops\\trowd\\trgaph108\\trleft100\\cellx6000\\nestrow}{\\nonesttables\\par}" +
	"\\pard\\intbl Outer cell\\cell\\row\\pard After\\par}"

// What `out` adds to `source` at one place (`out` is `source` with it inserted).
function inserted(source: string, out: string): string {
	let prefix = 0

	while (prefix < source.length && source[prefix] === out[prefix]) prefix++

	let suffix = 0

	while (suffix < source.length - prefix && source.at(-1 - suffix) === out.at(-1 - suffix)) suffix++

	expect(prefix + suffix).toBe(source.length)

	return out.slice(prefix, out.length - suffix)
}

const NEW_ROW_2 =
	/\{\\pard\\plain\\intbl\\itap2\\nestcell\{\\nonesttables\\par\}\}\{\\pard\\plain\\intbl\\itap2\{\\\*\\nesttableprops\\trowd[^{}]*\\nestrow\}\{\\nonesttables\\par\}\}$/u

describe("RTF nested tables", () => {
	for (const [name, source, kept] of [
		["as LibreOffice writes them", BARE, "\\pard\\intbl Outer cell\\cell\\row"],
		["as Word writes them", WORD, "\\pard\\plain\\intbl {Outer cell\\cell}\\trowd\\trgaph108\\trleft0\\cellx6000\\row"]
	] as const) {
		it(`inserts a row into a nested table ${name}, keeping the rest of the outer row's bytes`, async () => {
			const editing = await editRtf(latin1(source))

			expect(editing.locked).toBe(0)
			expect(await execute(editing, "N1", "table.row.insertBelow")).toBe(true)

			const written = await saveRtf(editing)
			const out = strFromU8(written.bytes, true)

			// The source as it was around one insertion: the new row, \itap2 paragraphs ending in \nestcell and its
			// definition in the nested-table destination, after the first nested row.
			expect(inserted(source, out)).toMatch(NEW_ROW_2)
			expect(out.indexOf(inserted(source, out))).toBeGreaterThan(out.indexOf("N1 cell"))
			expect(out.indexOf(inserted(source, out))).toBeLessThan(out.indexOf("N2 cell"))
			expect(out).toContain(kept)
			expect(rowCounts(await documentXml(written.bytes))).toEqual([1, 3])
		})

		it(`deletes a row of a nested table ${name}`, async () => {
			const editing = await editRtf(latin1(source))

			expect(await execute(editing, "N2", "table.row.delete")).toBe(true)

			const written = await saveRtf(editing)
			const xml = await documentXml(written.bytes)

			expect(rowCounts(xml)).toEqual([1, 1])
			expect(xml).not.toContain("N2 cell")
			expect(strFromU8(written.bytes, true)).toContain(kept)
		})
	}

	for (const [name, source] of [
		["as LibreOffice writes them", BARE],
		["as Word writes them", WORD]
	] as const) {
		it(`keeps the indent of a nested table ${name}, and of the table around it, as their left cell margins change`, async () => {
			const indents = (xml: string): (string | undefined)[] => [...xml.matchAll(/<w:tblInd w:w="(-?\d+)"/gu)].map(match => match[1])
			const before = indents(await documentXml(latin1(source)))

			for (const text of ["N1", "Outer"]) {
				const editing = await editRtf(latin1(source))

				expect(await execute(editing, text, { type: "table.cellMargins", top: 0, bottom: 0, left: 200, right: 108 })).toBe(true)

				const xml = await documentXml((await saveRtf(editing)).bytes)

				expect(indents(xml), text).toEqual(before)
				expect(xml.match(/<w:left w:w="200" w:type="dxa"\/>/gu), text).toHaveLength(1)
			}
		})
	}

	it("inserts a row into a table nested three deep", async () => {
		const editing = await editRtf(latin1(DEEP))

		expect(editing.locked).toBe(0)
		expect(await execute(editing, "D1", "table.row.insertAbove")).toBe(true)

		const written = await saveRtf(editing)
		const out = strFromU8(written.bytes, true)

		expect(inserted(DEEP, out)).toMatch(
			/^\{\\pard\\plain\\intbl\\itap3\\nestcell\{\\nonesttables\\par\}\}\{\\pard\\plain\\intbl\\itap3\{\\\*\\nesttableprops\\trowd[^{}]*\\nestrow\}\{\\nonesttables\\par\}\}$/u
		)
		expect(out.indexOf(inserted(DEEP, out))).toBeLessThan(out.indexOf("D1 cell"))
		expect(rowCounts(await documentXml(written.bytes))).toEqual([1, 1, 2])
	})
})

// What the package's own reader takes and others (LibreOffice) lose tables or text over: a \nestrow or \cell where
// the level of the cells it ends is not in force, \itapN properties no paragraph follows, a row definition without its \row
// before a paragraph outside a table or the end of its group.
function misplaced(bytes: Uint8Array): string[] {
	const out: string[] = []
	const tokens = new RtfTokenizer(bytes)
	// By open group: the level in force, whether nothing has come of it, whether in a table, whether a row is defined.
	const groups = [{ level: 1, idle: false, table: false, defined: false }]
	// Nested cells no \nestrow ended yet, by level.
	const cells = new Map<number, number>()

	for (let kind = tokens.next(); kind !== Token.End; kind = tokens.next()) {
		const group = groups.at(-1)

		if (group === undefined) break

		const change = (level: number): void => {
			if (group.idle) out.push(`idle \\itap${group.level} at ${tokens.start}`)

			group.level = level
			group.idle = level > 1
		}
		const used = (): void => {
			for (const open of groups) if (open.level === group.level) open.idle = false
		}

		if (kind === Token.GroupStart) groups.push({ level: group.level, idle: false, table: group.table, defined: false })
		else if (kind === Token.GroupEnd) {
			if (group.idle) out.push(`idle \\itap${group.level} at ${tokens.start}`)
			if (group.defined && groups.length > 2) out.push(`row defined and not ended at ${tokens.start}`)

			groups.pop()
		} else if (kind === Token.Word)
			switch (tokens.name) {
				case "pard":
					change(1)
					group.table = false
					break
				case "intbl":
					group.table = true
					break
				case "par":
					if (!group.table && groups.some(open => open.defined)) out.push(`row defined before a paragraph at ${tokens.start}`)

					used()
					break
				case "itap":
					change(tokens.param)
					break
				case "trowd":
					group.defined = true
					break
				case "row":
					group.defined = false
					break
				case "nestcell":
				case "nestrow":
				case "cell": {
					const level = tokens.name === "cell" ? 1 : group.level
					const deepest = Math.max(1, ...cells.keys())

					if (tokens.name === "nestcell") cells.set(level, (cells.get(level) ?? 0) + 1)
					else if (level !== deepest || level !== group.level)
						out.push(`\\${tokens.name} at level ${group.level}, not ${deepest}`)

					if (tokens.name === "nestrow") {
						cells.delete(level)
						group.defined = false
					}

					used()
					break
				}
			}
	}

	return out
}

// The tables, rows and paragraphs of a document, outside in.
function shape(doc: ProseNode): string[] {
	const out: string[] = []

	doc.descendants((node, _pos, parent) => {
		if (node.type.name === "table_row") out.push(`row of ${node.childCount}`)
		else if (node.type.name === "table") out.push(`table in ${parent?.type.name}`)
		else if (node.type.name === "paragraph") out.push(node.textContent)
	})

	return out
}

describe("RTF nested tables first in their cell", () => {
	const lead = (source: string): Uint8Array => latin1(source.replace(H, `${H}\\pard\\plain {Before\\par }`))
	const line = { style: "single", size: 8, color: "0000FF" } as const
	const EDITS: readonly DocxEditorCommand[] = [
		{ type: "table.row.insertAbove" },
		{ type: "table.row.insertBelow" },
		{ type: "table.row.delete" },
		{ type: "table.row.header" },
		{ type: "table.column.insertLeft" },
		{ type: "table.column.width", index: 0, twips: 2000 },
		{ type: "table.cell.shading", fill: "FFFF00" },
		{ type: "table.borders", preset: "all", border: line },
		{ type: "table.align", align: "center" },
		{ type: "table.split" },
		{ type: "table.delete" },
		{ type: "table.insert", rows: 1, cols: 2 }
	]
	const place = (doc: ProseNode, word: string): number => {
		let at = -1

		doc.descendants((node, pos) => {
			if (at < 0 && node.isText && node.text?.startsWith(word) === true) at = pos

			return at < 0
		})

		return at
	}
	const run = async (editing: RtfEditing, word: string, command: DocxEditorCommand): Promise<boolean> => {
		const { state } = editing.session

		editing.session.dispatch(state.tr.setSelection(TextSelection.create(state.doc, place(state.doc, word))))

		return editing.editor.execute(command)
	}
	const saved = async (editing: RtfEditing, what: string): Promise<void> => {
		const shown = shape(editing.session.state.doc)
		const { bytes } = await saveRtf(editing)
		const again = await editRtf(bytes)

		expect(misplaced(bytes), what).toEqual([])
		expect(again.locked, what).toBe(0)
		expect(shape(again.session.state.doc), what).toEqual(shown)
	}
	// Two tables of two rows and columns made in the editor, one in the first cell of the other.
	const made = async (): Promise<Uint8Array> => {
		const editing = await editRtf(lead(`${H}\\pard\\plain After\\par}`))
		const { session } = editing
		const caret = (at: number): boolean => session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at)))

		caret(place(session.state.doc, "Before") + "Before".length)

		for (const word of ["Outer", "N1"]) {
			expect(await editing.editor.execute({ type: "table.insert", rows: 2, cols: 2 })).toBe(true)
			expect(session.dispatch(session.state.tr.insertText(word))).toBe(true)
			caret(place(session.state.doc, word))
		}

		const below: number[] = []

		session.state.doc.descendants((node, pos) => {
			if (node.isTextblock && node.childCount === 0 && pos > place(session.state.doc, "N1")) below.push(pos + 1)
		})
		expect(session.dispatch(session.state.tr.insertText("N2", below[1] ?? -1))).toBe(true)

		return (await saveRtf(editing)).bytes
	}

	it("saves an edit of any of its rows", { timeout: 30_000 }, async () => {
		for (const [name, bytes] of [
			["bare", lead(BARE)],
			["first in the document", latin1(BARE)],
			["bookmark after it", lead(BARE.replace("\\pard\\intbl Outer", "{\\*\\bkmkstart Mark}{\\*\\bkmkend Mark}\\pard\\intbl Outer"))],
			["grouped", lead(WORD)],
			["deep", lead(DEEP)],
			["made here", await made()]
		] as const)
			for (const cell of name === "deep" ? ["D1", "M1"] : ["N1", "N2"])
				for (const edit of EDITS) {
					const what = `${name}: ${JSON.stringify(edit)} in ${cell}`
					const editing = await editRtf(bytes)

					expect(await run(editing, cell, edit), what).toBe(true)
					await saved(editing, what)
				}
	})

	it("saves borders and shading of the rows around a table nested three deep", async () => {
		const source = DEEP.replace(
			"\\row\\pard After",
			"\\row\\trowd\\trgaph108\\trleft0\\cellx8000\\pard\\intbl Last cell\\cell\\row\\pard After"
		)

		for (const cell of ["Last", "Outer"])
			for (const edit of [
				{ type: "table.borders", preset: "all", border: line },
				{ type: "table.cell.shading", fill: "FFFF00" }
			] as const) {
				const editing = await editRtf(lead(source))

				expect(await run(editing, cell, edit)).toBe(true)
				await saved(editing, `${edit.type} in ${cell}`)
			}
	})

	it("saves an edit of its first row with what is put before the table around it", { timeout: 30_000 }, async () => {
		const BEFORE: readonly DocxEditorCommand[] = [
			{ type: "insert.horizontalLine" },
			{ type: "table.insert", rows: 1, cols: 3 },
			{ type: "table.split" }
		]

		for (const [name, source] of [
			["bare", BARE],
			["grouped", WORD]
		] as const)
			for (const before of ["enter", ...BEFORE] as const)
				for (const edit of EDITS)
					for (const first of [true, false]) {
						const what = `${name}: ${JSON.stringify([before, edit])}, ${first ? "before" : "after"}`
						const editing = await editRtf(lead(source))
						const put = async (): Promise<void> => {
							if (before === "enter") {
								const { state } = editing.session

								expect(editing.session.dispatch(state.tr.split(place(state.doc, "Before") + "Before".length)), what).toBe(
									true
								)
							} else expect(await run(editing, before.type === "table.split" ? "Outer" : "Before", before), what).toBe(true)
						}

						if (first) await put()

						expect(await run(editing, "N1", edit), what).toBe(true)

						if (!first) await put()

						await saved(editing, what)
					}
	})
})

describe("RTF table rows taken out", () => {
	it("leave what the row after them relies on", async () => {
		const nested = (text: string): string => `${text}\\nestcell{\\*\\nesttableprops\\trowd\\cellx3000\\nestrow}{\\nonesttables\\par}`

		for (const source of [
			`${H}\\pard\\plain Lead\\par \\trowd\\cellx6000\\pard\\intbl Old row\\cell\\row New row\\cell\\row\\pard After\\par}`,
			`${H}\\pard\\plain Lead\\par \\trowd\\cellx6000\\pard\\intbl\\itap2 ${nested("Old row")}${nested("New row")}` +
				"\\pard\\intbl Outer\\cell\\row\\pard After\\par}"
		]) {
			const editing = await editRtf(latin1(source))

			expect(await execute(editing, "Old row", "table.row.delete")).toBe(true)

			const { bytes } = await saveRtf(editing)
			const xml = await documentXml(bytes)

			expect(misplaced(bytes)).toEqual([])
			expect(xml).not.toContain("Old row")
			expect(rowCounts(xml)).toEqual(source.includes("itap2") ? [1, 1] : [1])
		}
	})

	it("take a time that grows with their number, not with its square", { timeout: budget(60_000) }, async () => {
		const row = (k: number): string =>
			`\\trowd\\trgaph108\\cellx3000\\cellx6000\\pard\\plain\\intbl {First ${k}\\cell }{Second ${k}\\cell }\\pard\\intbl {\\trowd\\trgaph108\\cellx3000\\cellx6000\\row }`
		const time = async (rows: number): Promise<number> => {
			const editing = await editRtf(
				latin1(`${H}\\pard\\plain Lead\\par ${Array.from({ length: rows }, (_, k) => row(k)).join("")}\\pard After\\par}`)
			)

			expect(await execute(editing, "First 0", { type: "table.align", align: "end" })).toBe(true)

			const start = cpuMs()

			await saveRtf(editing)

			return cpuMs() - start
		}

		await time(200)

		// Eight times the rows: some 64 times as long where each looks through the table before it.
		expect(await time(3200)).toBeLessThan(24 * Math.max(20, await time(400)))
	})

	it("leave the definition a later table relies on", async () => {
		const own = "\\trowd\\trgaph108\\cellx3000\\cellx6000"
		const cells = (a: string, b: string): string => `\\pard\\intbl ${a}\\cell ${b}\\cell\\row `

		for (const between of ["\\pard Mid\\par ", "\\pard Mid\\sect\\sectd "])
			for (const [name, table] of [
				["one row", own + cells("Old 1", "Old 2")],
				["two rows, one definition", own + cells("Old 1", "Old 2") + cells("Old 3", "Old 4")]
			] as const)
				for (const command of [
					{ type: "table.delete" },
					{ type: "table.row.delete" },
					{ type: "table.toText", separator: "tab" },
					{ type: "table.borders", preset: "all", border: { style: "single", size: 8, color: "0000FF" } },
					{ type: "table.align", align: "end" }
				] as const) {
					const what = `${name}, ${command.type}, ${between}`
					const editing = await editRtf(
						latin1(`${H}\\pard\\plain Lead\\par ${table}${between}${cells("Kept 1", "Kept 2")}\\pard After\\par}`)
					)

					expect(await execute(editing, "Old 1", command), what).toBe(true)

					const { bytes } = await saveRtf(editing)

					expect(shape((await editRtf(bytes)).session.state.doc), what).toEqual(shape(editing.session.state.doc))
				}
	})

	const words = (first: string, second: string): string =>
		`\\trowd\\cellx3000\\cellx6000\\pard\\plain\\intbl ${first}\\cell ${second}\\cell\\row`

	for (const [name, row] of [
		["", (first: string, second: string) => `${words(first, second)}\n`],
		[" in groups of their own", (first: string, second: string) => `{${words(first, second)}}\n`]
	] as const)
		for (const [how, cell, command, left] of [
			["split off", "New 1", "table.split", ["Lead", "Old 1", "Old 2", "", "New 1", "New 2", "After"]],
			["deleted", "New 1", "table.row.delete", ["Lead", "Old 1", "Old 2", "After"]],
			["deleted with their table", "Old 1", "table.delete", ["Lead", "After"]]
		] as const)
			it(`go with their definition when ${how}${name}`, async () => {
				const editing = await editRtf(
					latin1(`${H}\\pard\\plain Lead\\par ${row("Old 1", "Old 2")}${row("New 1", "New 2")}\\pard\\plain After\\par}`)
				)

				expect(await execute(editing, cell, command)).toBe(true)

				const { bytes } = await saveRtf(editing)

				expect(misplaced(bytes)).toEqual([])
				expect(shape((await editRtf(bytes)).session.state.doc).filter(entry => !/^(?:row|table) /u.test(entry))).toEqual(left)
			})
})

// The first paragraph of a nested table's cell outside a locked block, as a position inside it; -1 for none.
function nestedCell(doc: ProseNode): number {
	let target = -1

	doc.descendants((node, pos) => {
		if (target >= 0 || node.type.name === "locked_block") return false

		if (node.type.name === "table") {
			let nested = -1

			node.descendants((inner, at) => {
				if (nested < 0 && inner.type.name === "table")
					inner.descendants((cell, k) => {
						if (nested < 0 && cell.isTextblock) nested = at + k + 2

						return nested < 0
					})

				return nested < 0
			})

			if (nested >= 0) target = pos + nested + 1

			return false
		}

		return true
	})

	return target
}

const DIRECTORY = join(CORPUS_DIR, "rtf")

// A corpus file with what locks its nested tables for reasons of their own taken out: smart tags (\*\xmlopen), form
// fields, Word's \sectd after a field in a header, a bare \ulc.
function unlocked(text: string): string {
	return text
		.replace(/\{\\\*\\xmlopen\\xmlns\d+\{\\factoidname [^}]*\}\}|\{\\\*\\xmlclose\}/gu, "")
		.replace(/\\sectd \\ltrsect\s*\\linex0\\endnhere\\sectdefaultcl\\sftnbj /gu, "")
		.replace(/\{\\\*\\formfield\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}\}/gu, "")
		.replace(/\{\\\*\\datafield [0-9a-f\s]*\}/gu, "")
		.replace(/\\ulc2\n/gu, "\n")
}

// Inserts a row below the first nested cell outside a locked block (in the body, else in a header or footer), or
// deletes its row, and saves: "saved", "locked" (no such cell) or the refusal.
async function nestedEdit(bytes: Uint8Array, type: string, untracked = false): Promise<string> {
	// RTF 1.9.1 has no form for a tracked row insertion or deletion ("Table Row Revision Tracking"): in a document
	// tracking changes the commands are off, and the writer refuses what the editor of a .docx makes. Its shape is tried
	// with tracking off as well.
	const editing = await editRtf(bytes, untracked ? {} : { format: "docx" })

	if (untracked) editing.opened.context.review.tracking = false
	let s = editing.session
	let target = nestedCell(s.state.doc)

	for (const story of editing.opened.context.model.stories) {
		if (target >= 0) break
		if (story.kind !== "header" && story.kind !== "footer") continue

		expect(editing.editor.enterStory(story.index, -1)).toBe(true)
		s = editing.editor.storySession(story.index) ?? s
		target = nestedCell(s.state.doc)
	}

	if (target < 0) return "locked"

	s.dispatch(s.state.tr.setSelection(TextSelection.create(s.state.doc, target)))

	if (!(await editing.editor.execute({ type } as never))) return "not applied"

	try {
		await saveRtf(editing)

		return "saved"
	} catch (error) {
		if (!(error instanceof RtfWriteRefusal)) throw error

		return `refused ${error.message.slice(0, 200)}`
	}
}

describe.skipIf(!existsSync(DIRECTORY))("RTF nested tables over the corpus", () => {
	it("inserts and deletes nested rows in every corpus file with nested tables", { timeout: 600_000 }, async () => {
		const files = readdirSync(DIRECTORY)
			.filter(name => name.toLowerCase().endsWith(".rtf"))
			.sort()
			.filter(name => readFileSync(join(DIRECTORY, name), "latin1").includes("\\nesttableprops"))
		const results: string[] = []

		expect(files.length).toBe(4)

		for (const name of files) {
			const text = readFileSync(join(DIRECTORY, name), "latin1")

			for (const type of ["table.row.insertBelow", "table.row.delete"]) {
				const source = await nestedEdit(latin1(text), type)

				// Locked for other words, the file's nested tables save once those are taken out.
				const opened = source === "locked" ? await nestedEdit(latin1(unlocked(text)), type) : source
				const outcome = opened.startsWith("refused rowRevision")
					? `${opened.slice(0, 19)}, untracked ${await nestedEdit(latin1(unlocked(text)), type, true)}`
					: opened

				results.push(`${name} ${type}: ${source === "locked" ? "locked, then " : ""}${outcome}`)
			}
		}

		// The writer's own proof read every save back as edited.
		expect(results.filter(line => !line.endsWith("saved"))).toEqual([])
	})
})
