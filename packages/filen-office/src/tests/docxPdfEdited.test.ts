import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { saveDocx } from "@filen/office/core/docx/write"
import type { DocxEngineServices } from "@filen/office/dom/docx"
import { inThreadEditingHost } from "@filen/office/dom/docx/editing"
import type { PagedEditor } from "../core/docx/paged/editor"
import type { DocxPdfDocument } from "../core/docx/pdf/types"
import { docxPdfSnapshot, type DocxPdfLive } from "../dom/docx/pdfSnapshot"
import { macrotaskYield } from "../dom/platform"
import { openPdf, pdfOf, snapshotOf, structRoles } from "./docxPdfFixtures"
import { buildDocx, p } from "./docxSynthetic"
import { engineServices } from "./engineFixtures"

// The PDF snapshot of a document being edited: edited blocks are laid out from overlay parts, and an edit may land
// while the pages are read.

interface Opened {
	readonly editor: PagedEditor
	live(): Promise<DocxPdfLive>
	save(): Promise<Uint8Array>
	close(): void
}

async function opened(docx: Uint8Array, overrides: Partial<DocxEngineServices> = {}, view: "final" | "markup" = "final"): Promise<Opened> {
	const editing = inThreadEditingHost(() => engineServices(overrides))
	const session = editing.host(bytesSource(docx), () => undefined, { view })
	const editor = await editing.editor

	await editor.whenSettled()

	return {
		editor,
		live: async () => {
			const live = await editing.pdfSource()

			if (live === undefined) throw new Error("No PDF source")

			return live
		},
		save: async () => {
			const input = editing.saveInput()
			const bytes = input === undefined ? undefined : (await saveDocx(input)).bytes

			if (bytes === undefined) throw new Error("Not saved")

			return bytes
		},
		close: () => session.close()
	}
}

// Where the text `text` starts in the editing document.
function posOf(editor: PagedEditor, text: string): number {
	let found = -1

	editor.state.doc.descendants((node, pos) => {
		if (found < 0 && node.isText && node.text?.startsWith(text) === true) found = pos
	})

	if (found < 0) throw new Error(`No text ${text}`)

	return found
}

const cell = (content: string, tcPr = ""): string => `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/>${tcPr}</w:tcPr>${content}</w:tc>`
const row = (cells: readonly string[], trPr = ""): string =>
	`<w:tr>${trPr === "" ? "" : `<w:trPr>${trPr}</w:trPr>`}${cells.join("")}</w:tr>`
const table = (rows: readonly string[], columns = 2): string =>
	`<w:tbl><w:tblGrid>${'<w:gridCol w:w="2000"/>'.repeat(columns)}</w:tblGrid>${rows.join("")}</w:tbl>`

const TABLE = buildDocx({
	body:
		p("before") +
		table([
			row([cell(p("r0a")), cell(p("r0b"))], "<w:tblHeader/>"),
			row([cell(p("r1a"), '<w:vMerge w:val="restart"/>'), cell(p("r1b"))]),
			row([cell(p("r2a"), "<w:vMerge/>"), cell(p("r2b"))]),
			row([cell(p("r3a")), cell(table([row([cell(p("n0a")), cell(p("n0b"))]), row([cell(p("n1a")), cell(p("n1b"))])]) + p("r3b"))])
		]) +
		p("after")
})

// Every paragraph's text with the cells around it, tables numbered as they come.
function cellsByText(document: DocxPdfDocument): unknown[] {
	const tables = new Map<number, number>()
	const number = (id: number): number => {
		if (!tables.has(id)) tables.set(id, tables.size)

		return tables.get(id) ?? -1
	}

	return document.pages.flatMap(page =>
		page.roles.map((role, source) => [page.sourceTexts[source], role.cells.map(entry => ({ ...entry, table: number(entry.table) }))])
	)
}

describe("the PDF of an edited table", () => {
	const type =
		(at: string, text: string) =>
		(editor: PagedEditor): void =>
			void editor.dispatch(editor.state.tr.insertText(text, posOf(editor, at) + 1))
	const split =
		(at: string) =>
		(editor: PagedEditor): void => {
			const pos = posOf(editor, at) + 1

			editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)))
			editor.dispatch(editor.state.tr.split(pos))
		}
	const run =
		(at: string, command: DocxEditorCommand) =>
		async (editor: PagedEditor): Promise<void> => {
			editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, posOf(editor, at) + 1)))
			expect(await editor.execute(command)).toBe(true)
		}

	it.each([
		["text typed in a cell", [type("r2b", "Z")]],
		["text typed in every cell of a row", [type("r1a", "Z"), type("r1b", "Z")]],
		["text typed in a header cell", [type("r0a", "Z")]],
		["text typed in a nested table's cell", [type("n1a", "Z")]],
		["a paragraph split in a cell", [split("r2b")]],
		["a paragraph split in a nested table's cell", [split("n0b")]],
		["a paragraph split in a cell, then typed in", [split("r1b"), type("r", "Z"), type("1b", "Z")]],
		["a row inserted", [run("r1b", { type: "table.row.insertAbove" })]],
		["a row deleted, then text typed below it", [run("r1b", { type: "table.row.delete" }), type("r3a", "Z")]]
	] as [string, ((editor: PagedEditor) => void | Promise<void>)[]][])(
		"has the structure the saved document has: %s",
		async (_, edits) => {
			const open = await opened(TABLE)

			for (const edit of edits) {
				await edit(open.editor)
				await open.editor.whenSettled()

				// After each edit: an earlier snapshot leaves nothing behind for the next.
				const document = await docxPdfSnapshot(await open.live(), { title: "Table" })
				const saved = await snapshotOf(await open.save())

				expect(cellsByText(document)).toEqual(cellsByText(saved))

				const roles = async (of: DocxPdfDocument): Promise<string[]> => structRoles(await openPdf((await pdfOf(of)).bytes), 1)

				expect(await roles(document)).toEqual(await roles(saved))
			}

			open.close()
		}
	)
})

describe("the PDF links of an edited document", () => {
	const BOOKMARKED = buildDocx({
		body:
			'<w:p><w:hyperlink w:anchor="_Toc1"><w:r><w:t>Contents entry</w:t></w:r></w:hyperlink></w:p>' +
			p("Between") +
			'<w:p><w:bookmarkStart w:id="1" w:name="_Toc1"/><w:r><w:t>Chapter</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>' +
			'<w:bookmarkStart w:id="2" w:name="Loose"/><w:bookmarkEnd w:id="2"/>' +
			p("Loose target") +
			p("End")
	})

	it("go to a heading edited meanwhile, and to an edited paragraph a bookmark comes before", async () => {
		const open = await opened(BOOKMARKED)
		const before = await docxPdfSnapshot(await open.live(), { title: "Links" })

		expect([...before.destinations.keys()].sort()).toEqual(["Loose", "_Toc1"])

		open.editor.dispatch(open.editor.state.tr.insertText("Z", posOf(open.editor, "Chapter") + 1))
		open.editor.dispatch(open.editor.state.tr.insertText("Z", posOf(open.editor, "Loose") + 1))
		await open.editor.whenSettled()

		const after = await docxPdfSnapshot(await open.live(), { title: "Links" })

		expect(after.pages[0]?.sourceTexts).toContain("CZhapter")
		expect(new Map([...after.destinations].sort())).toEqual(new Map([...before.destinations].sort()))
		open.close()
	})

	it("go to the first row of a table a bookmark comes before, whichever rows were written again", async () => {
		const open = await opened(
			buildDocx({
				body:
					p("Before") +
					'<w:bookmarkStart w:id="1" w:name="Table"/><w:bookmarkEnd w:id="1"/>' +
					table([0, 1, 2].map(k => row([cell(p(`r${k}a`)), cell(p(`r${k}b`))]))) +
					p("After")
			})
		)
		const target = async (): Promise<unknown> =>
			(await docxPdfSnapshot(await open.live(), { title: "Links" })).destinations.get("Table")
		const first = await target()

		expect(first).toBeDefined()

		// Enter in a cell writes its row again: a later row, then the first; then a letter in it.
		for (const text of ["r2a", "r0a"]) {
			open.editor.dispatch(open.editor.state.tr.split(posOf(open.editor, text) + 1))
			await open.editor.whenSettled()
			expect(await target()).toEqual(first)
		}

		open.editor.dispatch(open.editor.state.tr.insertText("Z", posOf(open.editor, "0a") + 1))
		await open.editor.whenSettled()
		expect(await target()).toEqual(first)
		open.close()
	})
})

describe("a PDF snapshot while the document is edited", () => {
	const COUNT = 900
	// A few tall lines a page: one more near the start moves every page's.
	const LONG = buildDocx({
		body: Array.from(
			{ length: COUNT },
			(_, k) => `<w:p><w:pPr><w:spacing w:line="1800" w:lineRule="exact"/></w:pPr><w:r><w:t>#${k}#</w:t></w:r></w:p>`
		).join("")
	})
	const macrotask = macrotaskYield()

	// The snapshot with a paragraph split near the start during the pauses `edited` names.
	async function snapshotWhileSplitting(edited: (pause: number) => boolean): Promise<{ document: DocxPdfDocument; pauses: number }> {
		let clock = 0
		// Read by the layout: no slice ends while the document opens, then each does after a few pages.
		let tick = 0
		const open = await opened(LONG, { yield: macrotask, sliceMs: 8, now: () => (clock += tick) })
		let pauses = 0

		tick = 3

		const document = await docxPdfSnapshot(await open.live(), {
			title: "Long",
			copy: true,
			slicing: {
				// Always due: a turn after every page.
				sliceMs: 0,
				now: () => 0,
				pause: async () => {
					if (edited(pauses++)) open.editor.dispatch(open.editor.state.tr.split(3))

					await macrotask()
				}
			}
		})

		open.close()

		return { document, pauses }
	}

	// The paragraphs' numbers as the pages have them (the first paragraph's is split in two).
	const numbers = (document: DocxPdfDocument): number[] =>
		document.pages.flatMap(page => page.sourceTexts.flatMap(text => (/^#\d+#$/.test(text) ? [Number(text.slice(1, -1))] : [])))
	const all = Array.from({ length: COUNT - 1 }, (_, k) => k + 1)

	it("has every page of the document when an edit moves them while they are read", async () => {
		const { document, pauses } = await snapshotWhileSplitting(pause => pause === 0)

		expect(document.pages.length).toBeGreaterThan(100)
		expect(numbers(document)).toEqual(all)
		// Read again once.
		expect(pauses).toBe(document.pages.length + 1)
	})

	it("ends, whole, while edits keep coming", async () => {
		const { document } = await snapshotWhileSplitting(() => true)

		expect(document.pages.length).toBeGreaterThan(100)
		expect(numbers(document)).toEqual(all)
	})

	it("keeps what an edited paragraph shows while edits of it keep coming", async () => {
		const equation = (k: number): string => `<w:p><w:r><w:t>#${k}#</w:t></w:r><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></w:p>`
		const open = await opened(buildDocx({ body: Array.from({ length: 60 }, (_, k) => equation(k)).join("") }), { yield: macrotask })
		const type = (): void => void open.editor.dispatch(open.editor.state.tr.insertText("Z", posOf(open.editor, "#40") + 3))

		// Laid out from an overlay part, which every further letter replaces.
		type()
		await open.editor.whenSettled()

		const document = await docxPdfSnapshot(await open.live(), {
			title: "Equations",
			slicing: {
				sliceMs: 0,
				now: () => 0,
				pause: async () => {
					type()
					await macrotask()
				}
			}
		})

		expect([...document.objects.values()].map(object => object.kind)).toEqual(Array.from({ length: 60 }, () => "math"))
		open.close()
	})

	it("has the document as it was when the pages of another view were asked for, while edits keep coming", async () => {
		let edit = (): void => undefined
		let time = 0
		const services = {
			yield: async () => {
				edit()
				await macrotask()
			},
			sliceMs: 8,
			now: () => (time += 0.5)
		}
		const open = await opened(
			buildDocx({
				body:
					p("First") +
					'<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:bookmarkStart w:id="1" w:name="Here"/><w:r><w:t>Heading</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>' +
					table([row([cell(p("r0a")), cell(p("r0b"))]), row([cell(p("r1a")), cell(p("r1b"))])]) +
					Array.from({ length: 200 }, (_, k) => p(`text ${k}`)).join("") +
					'<w:p><w:hyperlink w:anchor="Here"><w:r><w:t>Link</w:t></w:r></w:hyperlink><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></w:p>'
			}),
			services,
			"markup"
		)
		const { editor } = open
		const texts = ["Heading", "r0a", "r1b", "Link"]
		// In paragraphs edited before: laid out from overlay parts, which the next edit of them replaces.
		const type = (): void => {
			for (const text of texts) editor.dispatch(editor.state.tr.insertText("Z", posOf(editor, text.slice(0, 2)) + 2))
		}
		const read = async (live: DocxPdfLive): Promise<unknown> => {
			const document = await docxPdfSnapshot(live, {
				title: "Apart",
				slicing: { sliceMs: 0, now: () => 0, pause: services.yield }
			})

			return {
				cells: cellsByText(document),
				links: document.links,
				linked: document.pages.map(page => page.linkCount),
				destinations: document.destinations,
				outline: document.outline,
				objects: [...document.objects.values()]
			}
		}

		type()
		editor.dispatch(editor.state.tr.split(posOf(editor, "r1") + 1))
		await editor.whenSettled()

		const undisturbed = await read(await open.live())

		expect(undisturbed).toMatchObject({ outline: [{ title: "HeZading" }], objects: [{ kind: "math" }] })

		let edits = 0

		edit = () => {
			edits++
			type()
			editor.dispatch(editor.state.tr.split(1))
		}

		const live = await open.live()

		expect(live.layout).not.toBe(editor.layout)
		expect(edits).toBeGreaterThan(0)
		expect(await read(live)).toEqual(undisturbed)
		open.close()
	})

	it("has one header on every page when it is edited while the pages are read", async () => {
		const open = await opened(
			buildDocx({
				headers: { rIdH: p("Old") },
				body:
					Array.from({ length: 12 }, (_, k) => p(`text ${k}`)).join('<w:p><w:r><w:br w:type="page"/></w:r></w:p>') +
					'<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>'
			}),
			{ yield: macrotask }
		)
		const header = open.editor.storySession(open.editor.layout.model.stories.findIndex(story => story.kind === "header"))
		let pauses = 0

		if (header === undefined) throw new Error("No header")

		open.editor.setVisible(5, 6)

		const document = await docxPdfSnapshot(await open.live(), {
			title: "Header",
			slicing: {
				sliceMs: 0,
				now: () => 0,
				pause: async () => {
					if (pauses++ === 3) header.dispatch(header.state.tr.insertText("New ", 1))

					await macrotask()
				}
			}
		})

		expect(document.pages.length).toBeGreaterThan(10)
		expect(document.pages.filter(page => !page.sourceTexts.includes("New Old"))).toEqual([])
		open.close()
	})

	it("reads the pages once when only the editor's merges of edited blocks are due", async () => {
		const open = await opened(LONG, { yield: macrotask })
		const edits = open.editor.edits

		edits.compaction = { parts: 4, minimum: 2, quietMs: 1, cap: 1000 }

		for (let k = 1; k < 8; k++) open.editor.dispatch(open.editor.state.tr.insertText("Z", posOf(open.editor, `#${k}#`) + 1))

		let pauses = 0
		const document = await docxPdfSnapshot(await open.live(), {
			title: "Long",
			slicing: {
				sliceMs: 0,
				now: () => 0,
				pause: async () => {
					// Input rests for longer than a merge waits.
					if (pauses++ === 0) await new Promise(resolve => setTimeout(resolve, 20))

					await macrotask()
				}
			}
		})

		expect(edits.compactDue()).toBe(true)
		expect(pauses).toBe(document.pages.length)
		expect(edits.compactHeld()).toBe(false)
		open.close()
	})

	it.each(["a signal without events", "an AbortSignal"])("stops waiting for a suspended layout on an abort: %s", async kind => {
		const open = await opened(buildDocx({ body: p("Hello") }))
		const live = await open.live()

		open.editor.layout.suspend()
		open.editor.layout.beginEdit(0, undefined)
		void open.editor.layout.continue()

		const controller = new AbortController()
		const plain = { aborted: false }
		const waiting = docxPdfSnapshot(live, { title: "Hello", signal: kind === "an AbortSignal" ? controller.signal : plain })

		setTimeout(() => {
			plain.aborted = true
			controller.abort()
		}, 5)

		await expect(waiting).rejects.toMatchObject({ name: "AbortError" })
		open.close()
	})

	it("brings an editor's layout up to date first, as its source says how", async () => {
		const open = await opened(buildDocx({ body: p("Hello") }))
		let settled = 0
		const live = {
			...(await open.live()),
			settle: () => {
				settled++
				open.editor.dispatch(open.editor.state.tr.insertText("Z", 1))

				return open.editor.whenSettled()
			}
		}

		expect((await docxPdfSnapshot(live, { title: "Hello" })).pages[0]?.sourceTexts).toContain("ZHello")
		expect(settled).toBe(1)
		open.close()
	})
})
