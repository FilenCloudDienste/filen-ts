import { describe, expect, it } from "vitest"
import { docxSchema, type DocxEditorSession } from "@filen/office/core/docx/edit"
import { TextSelection } from "prosemirror-state"
import { saveDocx } from "@filen/office/core/docx/write"
import { laidTable, tableLook } from "../core/docx/reflow/tables"
import { Item, RevisionView } from "../core/docx/model/kinds"
import { buildDocx } from "./docxSynthetic"
import { loadDocx } from "./layoutFixtures"
import { editedLayout, pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

// Mobile view draws a table's borders and shading from the table the pages lay out: with rows an edit wrote
// again alone (LayoutEdits.rows), as the saved file draws them.

const cell = (text: string, tcPr = ""): string =>
	`<w:tc>${tcPr === "" ? "" : `<w:tcPr>${tcPr}</w:tcPr>`}<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p></w:tc>`

function bandedTable(): Uint8Array {
	const rows = Array.from({ length: 40 }, (_, r) =>
		r === 0
			? `<w:tr><w:trPr><w:tblHeader/></w:trPr>${cell("Head a")}${cell("Head b")}</w:tr>`
			: `<w:tr>${cell(`row ${r}`, r % 7 === 3 ? '<w:shd w:val="clear" w:color="auto" w:fill="FFCC00"/>' : "")}${cell(`b ${r}`)}</w:tr>`
	).join("")
	const style =
		'<w:style w:type="table" w:styleId="Banded"><w:name w:val="Banded"/><w:tblPr><w:tblStyleRowBandSize w:val="1"/><w:tblBorders><w:top w:val="single" w:sz="8"/><w:bottom w:val="single" w:sz="8"/><w:insideH w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>' +
		'<w:tblStylePr w:type="band1Horz"><w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="DDEEFF"/></w:tcPr></w:tblStylePr><w:tblStylePr w:type="firstRow"><w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="333333"/></w:tcPr></w:tblStylePr></w:style>'

	return buildDocx({
		body:
			`<w:tbl><w:tblPr><w:tblStyle w:val="Banded"/><w:tblW w:w="5000" w:type="pct"/><w:tblLook w:firstRow="1" w:noHBand="0"/></w:tblPr><w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>${rows}</w:tbl>` +
			'<w:p/><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>',
		parts: [
			{
				name: "word/styles.xml",
				contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
				data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${style}</w:styles>`
			}
		],
		relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
	})
}

function at(session: DocxEditorSession, text: string): number {
	let found = -1

	session.state.doc.descendants((node, pos) => {
		if (found < 0 && node.type === docxSchema.nodes.paragraph && node.textContent.startsWith(text)) found = pos + 1 + text.length

		return found < 0
	})

	if (found < 0) throw new Error(`no ${text}`)

	return found
}

describe("Mobile view's table look with rows an edit wrote again", () => {
	it("draws each row as the saved file does after rows are inserted, deleted and split", async () => {
		const edited = await editedLayout(bandedTable())
		const session = edited.session
		const select = (pos: number): void => {
			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, pos)))
		}

		select(at(session, "row 5"))
		expect(await edited.edit(s => s.execute({ type: "table.row.insertBelow" }))).toBe(true)
		select(at(session, "row 20"))
		expect(await edited.edit(s => s.execute({ type: "table.row.delete" }))).toBe(true)
		await edited.edit(session.state.tr.split(at(session, "row 30")))

		// The table as laid out, with its rows (the shown look's), against the saved file's table.
		const entry = edited.story.entries.find(candidate => candidate.node.type === docxSchema.nodes.table)
		const laid = laidTable(edited.edits.model, entry?.laid[0], edited.edits.rows)

		if (laid === undefined) throw new Error("no table")

		expect(laid.edited).toBeDefined()

		const loaded = await loadDocx(await edited.save())
		const body = loaded.model.parts[loaded.model.body?.part ?? -1]
		let item = -1

		for (let k = 0; body !== undefined && k < body.kinds.length && item < 0; k++) if (body.kinds[k] === Item.Table) item = k

		for (const view of [RevisionView.Markup, RevisionView.Final]) {
			const shown = tableLook(laid.part, laid.item, 2, edited.context.resolver, edited.context.store, view, laid.edited)

			if (body === undefined) throw new Error("no body")

			const saved = tableLook(body, item, 2, loaded.resolver, loaded.store, view)

			expect(shown.cells).toEqual(saved.cells)
		}
	})
})

describe("repeated header rows in a banded table style", () => {
	// Rows `headers` marked as header rows; the first row's style bold, odd bands' italic and shaded.
	function headed(rowCount: number, headers: readonly number[], rowPr: (r: number) => string = () => ""): Uint8Array {
		const rows = Array.from(
			{ length: rowCount },
			(_, r) =>
				`<w:tr><w:trPr>${headers.includes(r) ? "<w:tblHeader/>" : ""}${rowPr(r)}</w:trPr>${cell(`row ${r}.`)}${cell(`b ${r}.`)}</w:tr>`
		).join("")
		const fill = (value: string): string => `<w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="${value}"/></w:tcPr>`

		return buildDocx({
			body:
				`<w:tbl><w:tblPr><w:tblStyle w:val="Banded"/><w:tblW w:w="5000" w:type="pct"/><w:tblLook w:firstRow="1" w:noHBand="0"/></w:tblPr><w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>${rows}</w:tbl>` +
				'<w:p/><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>',
			parts: [
				{
					name: "word/styles.xml",
					contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
					data:
						'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
						'<w:style w:type="table" w:styleId="Banded"><w:name w:val="Banded"/><w:tblPr><w:tblStyleRowBandSize w:val="1"/></w:tblPr>' +
						`<w:tblStylePr w:type="band1Horz"><w:rPr><w:i/></w:rPr>${fill("DDEEFF")}</w:tblStylePr><w:tblStylePr w:type="firstRow"><w:rPr><w:b/></w:rPr>${fill("333333")}</w:tblStylePr></w:style></w:styles>`
				}
			],
			relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
		})
	}

	async function fills(bytes: Uint8Array, view: RevisionView): Promise<(string | undefined)[]> {
		const loaded = await loadDocx(bytes)
		const body = loaded.model.parts[loaded.model.body?.part ?? -1]

		if (body === undefined) throw new Error("no body")

		const look = tableLook(body, body.kinds.indexOf(Item.Table), 2, loaded.resolver, loaded.store, view)

		return look.cells.map(row => /background-color: #?(\w+)/u.exec(row[0] ?? "")?.[1]?.toUpperCase())
	}

	it("draws them all as the first row in Mobile view, counting the rows the view shows", async () => {
		const head = "333333"
		const band = "DDEEFF"

		expect(await fills(headed(6, [0, 1]), RevisionView.Markup)).toEqual([head, head, band, undefined, band, undefined])
		// Only the rows before the first that is none.
		expect(await fills(headed(5, [0, 2]), RevisionView.Markup)).toEqual([head, band, undefined, band, undefined])
		expect(await fills(headed(4, [1]), RevisionView.Markup)).toEqual([head, band, undefined, band])

		const deleted = headed(6, [0, 1], r => (r === 1 ? '<w:del w:id="1" w:author="A" w:date="2024-01-01T00:00:00Z"/>' : ""))

		expect((await fills(deleted, RevisionView.Final)).filter((_, r) => r !== 1)).toEqual([head, band, undefined, band, undefined])
	})

	it("lays out every page after a header row is toggled as the saved file does", async () => {
		const opened = await pagedEditor(headed(160, [0]))
		const { editor } = opened
		const lines = (): string[] => pageDigest(editor.layout).flatMap(page => page.split("\n"))
		const look = (text: string): string | undefined => {
			const line = lines().find(candidate => candidate.includes(`"${text}`))

			return line === undefined ? undefined : `${/:(\d+):/u.exec(line)?.[1] ?? ""} ${/:(true|false)\//u.exec(line)?.[1] ?? ""}`
		}
		const check = async (): Promise<void> => {
			await settleAll(editor)

			const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: editor.sessions })

			if (result.bytes === undefined) throw new Error("no bytes")

			expect(pageDigest(editor.layout)).toEqual(await savedDigest(result.bytes))
		}

		await settleAll(editor)
		expect(pageDigest(editor.layout).length).toBeGreaterThan(2)
		expect(look("row 1.")).toBe("400 true")
		expect(look("row 2.")).toBe("400 false")
		expect(look("row 151.")).toBe("400 true")

		let at = -1

		editor.state.doc.descendants((node, pos) => {
			if (at < 0 && node.type === docxSchema.nodes.paragraph && node.textContent === "row 1.") at = pos + 1

			return at < 0
		})
		editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)))
		expect(await editor.execute({ type: "table.row.header" })).toBe(true)
		await check()
		expect(look("row 1.")).toBe("700 false")
		expect(look("row 2.")).toBe("400 true")
		expect(look("row 151.")).toBe("400 false")

		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		await check()
		expect(look("row 1.")).toBe("400 true")
		editor.dispose()
	})
})

describe("a table whose rows' cells do not line up in Mobile view", () => {
	const side = (name: string, size: number): string => `<w:${name} w:val="single" w:sz="${size}"/>`
	const own = (name: string, value: string): string => `<w:tcBorders><w:${name} w:val="${value}" w:sz="24"/></w:tcBorders>`

	// Per cell, the widths of its top and bottom borders ("" for none).
	async function edges(rows: readonly string[]): Promise<string[][]> {
		const body = `<w:tbl><w:tblPr><w:tblBorders>${side("insideH", 12)}</w:tblBorders></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>${rows.map(row => `<w:tr>${row}</w:tr>`).join("")}</w:tbl><w:p/>`
		const loaded = await loadDocx(buildDocx({ body }))
		const part = loaded.model.parts[loaded.model.body?.part ?? -1]

		if (part === undefined) throw new Error("no body")

		const look = tableLook(part, part.kinds.indexOf(Item.Table), 2, loaded.resolver, loaded.store)
		const edge = (css: string, name: string): string =>
			(new RegExp(`border-${name}: ([^\\s;]+)`, "u").exec(css)?.[1] ?? "").replace("none", "")

		return look.cells.map(cells => cells.map(css => `${edge(css, "top")}/${edge(css, "bottom")}`))
	}

	it("draws each cell's own edges there", async () => {
		const title = cell("title", '<w:gridSpan w:val="2"/>')

		expect(await edges([title, cell("a") + cell("b", own("top", "single"))])).toEqual([["/2px"], ["2px/", "4px/"]])
		// A border of "nil" hides the edge it meets, a merge running on the edge it crosses.
		expect(await edges([title, cell("a") + cell("b", own("top", "nil"))])).toEqual([["/2px"], ["2px/", "hidden/"]])
		expect(await edges([cell("m", '<w:gridSpan w:val="2"/><w:vMerge w:val="restart"/>'), cell("", "<w:vMerge/>") + cell("b")])).toEqual(
			[["/2px"], ["hidden/", "2px/"]]
		)
	})

	it("keeps one line between cells that line up", async () => {
		expect(await edges([cell("a") + cell("b"), cell("c") + cell("d", own("top", "single"))])).toEqual([
			["/2px", "/4px"],
			["/", "/"]
		])
	})
})

describe("the outer borders of a table whose first or last cells the view hides, in Mobile view", () => {
	const CHANGE = 'w:id="1" w:author="A" w:date="2024-01-01T00:00:00Z"'
	const line = (name: string, size: number): string => `<w:${name} w:val="single" w:sz="${size}" w:color="FF0000"/>`
	const BOX = line("top", 8) + line("left", 8) + line("bottom", 8) + line("right", 8)
	const GRID = BOX + line("insideH", 4) + line("insideV", 4)

	// The declarations of each cell of the rows, those of the cells at `hidden` left out.
	async function looks(
		borders: string,
		rows: readonly (readonly string[])[],
		view: RevisionView,
		hidden: readonly number[] = []
	): Promise<(readonly string[])[]> {
		const columns = '<w:gridCol w:w="2000"/>'.repeat(3)
		const body = `<w:tbl><w:tblPr><w:tblBorders>${borders}</w:tblBorders></w:tblPr><w:tblGrid>${columns}</w:tblGrid>${rows.map(cells => `<w:tr>${cells.join("")}</w:tr>`).join("")}</w:tbl><w:p/>`
		const loaded = await loadDocx(buildDocx({ body }))
		const part = loaded.model.parts[loaded.model.body?.part ?? -1]

		if (part === undefined) throw new Error("no body")

		const look = tableLook(part, part.kinds.indexOf(Item.Table), 3, loaded.resolver, loaded.store, view)

		// An entry per cell of the document, hidden or not.
		expect(look.cells.map(cells => cells.length)).toEqual(rows.map(cells => cells.length))
		expect(look.items.map(items => items.length)).toEqual(rows.map(cells => cells.length))

		return look.cells.map(cells => cells.filter((_, k) => !hidden.includes(k)))
	}

	for (const [name, view, change] of [
		["Final", RevisionView.Final, `<w:cellDel ${CHANGE}/>`],
		["Original", RevisionView.Original, `<w:cellIns ${CHANGE}/>`]
	] as const)
		for (const [kind, borders] of [
			["a box", BOX],
			["a grid", GRID]
		] as const)
			it(`draws ${kind} in the ${name} view as the table without those cells`, async () => {
				// The second row's cells have borders of their own, so where each edge is taken from shows.
				const plain = (r: number): string[] => [
					cell(`a${r}`, r === 1 ? `<w:tcBorders>${line("top", 24)}${line("right", 18)}</w:tcBorders>` : ""),
					cell(`b${r}`, r === 1 ? `<w:tcBorders>${line("top", 36)}</w:tcBorders>` : "")
				]
				const gone = cell("gone", `<w:tcBorders>${line("top", 48)}${line("right", 48)}</w:tcBorders>${change}`)
				const rows = [plain(0), plain(1)]
				const expected = await looks(borders, rows, view)

				for (const at of [0, 1, 2]) {
					const changed = rows.map(cells => cells.toSpliced(at, 0, gone))

					expect(await looks(borders, changed, view, [at])).toEqual(expected)
				}
			})

	it("reads a row the view shows no cell of", async () => {
		const gone = cell("gone", `<w:cellDel ${CHANGE}/>`)

		expect(
			await looks(
				GRID,
				[
					[cell("a"), cell("b")],
					[gone, gone],
					[cell("c"), cell("d")]
				],
				RevisionView.Final
			)
		).toHaveLength(3)
	})
})
