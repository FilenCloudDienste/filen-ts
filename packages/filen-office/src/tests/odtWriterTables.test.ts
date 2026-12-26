import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { bytesSource } from "@filen/office/core/opc"
import { decodeUtf8 } from "@filen/office/core/xml"
import { splitParagraph } from "../core/docx/paged/index"
import { translateOdt } from "../core/odt/index"
import { likeness, pairLike, shiftedFormula } from "../core/odt/write/cells"
import { movedRows, rowPlaces } from "../core/odt/write/rows"
import { odtBytes } from "./odtFixtures"
import { editOdt, enterStory, paragraphAt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"

// Edits in the tables of ODF text documents: what is not edited stays in its element, with what a WordprocessingML
// table does not hold (values, formulas, number formats, the table's name); each save is read back by the writer's
// proof.

const STYLES = '<style:style style:name="Standard" style:family="paragraph"/>'
const L1 =
	'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.635cm" fo:margin-left="1.27cm"/></style:list-level-properties></text:list-level-style-number></text:list-style>'

type Edit = (e: OdtEditing) => Promise<void> | void

function select(e: OdtEditing, from: number, to = from): void {
	e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, from, to)))
}

const type =
	(paragraph: number, offset: number, text: string): Edit =>
	e => {
		e.session.dispatch(e.session.state.tr.insertText(text, paragraphAt(e, paragraph) + 1 + offset))
	}
const command =
	(paragraph: number, value: object, length = 0): Edit =>
	async e => {
		const at = paragraphAt(e, paragraph) + 1

		select(e, at, at + length)
		expect(await e.editor.execute(value as DocxEditorCommand)).toBe(true)
	}
const enter =
	(paragraph: number, offset: number): Edit =>
	e => {
		select(e, paragraphAt(e, paragraph) + 1 + offset)

		const split = splitParagraph(e.session.state, e.session.formats)

		if (split === null) throw new Error("no split")

		e.session.dispatch(split)
	}

async function save(body: string, automatic: string, ...edits: Edit[]): Promise<{ xml: string; document: string; automatic: string }> {
	const e = await editOdt(odtBytes({ styles: STYLES, automatic, body }))

	for (const edit of edits) await edit(e)

	const { bytes } = await saveOdt(e)
	const content = await zipPartText(bytes)
	const read = await translateOdt(bytesSource(bytes))

	if (!read.ok) throw new Error(read.message)

	return {
		xml: content
			.slice(content.indexOf("<office:text>"))
			.replace(/ xmlns:\w+="[^"]*"/gu, "")
			.replace(/"[^"]*"/gu, value => value.replace(/>/gu, "&gt;")),
		automatic: content.slice(0, content.indexOf("<office:body>")),
		document: decodeUtf8(read.translation.parts.get("word/document.xml") as Uint8Array)
	}
}

const join =
	(paragraph: number): Edit =>
	e => {
		const at = paragraphAt(e, paragraph)

		e.session.dispatch(e.session.state.tr.join(at + (e.session.state.doc.nodeAt(at)?.nodeSize ?? 0)))
	}
const remove =
	(paragraph: number): Edit =>
	e => {
		const at = paragraphAt(e, paragraph)

		e.session.dispatch(e.session.state.tr.delete(at, at + (e.session.state.doc.nodeAt(at)?.nodeSize ?? 0)))
	}
// The paragraphs of a document.xml, "#" before each numbered one.
const shown = (document: string): string =>
	[...document.matchAll(/<w:p>.*?<\/w:p>|<w:p\/>/gsu)]
		.map(
			([paragraph]) =>
				`${paragraph.includes("<w:numPr>") ? "#" : ""}${[...paragraph.matchAll(/<w:t(?: [^>]*)?>([^<]*)/gu)].map(match => match[1]).join("")}`
		)
		.join(" ")

const cell = (content: string, attributes = ' office:value-type="string"'): string =>
	`<table:table-cell${attributes}>${content.startsWith("<") || content === "" ? content : `<text:p>${content}</text:p>`}</table:table-cell>`
const row = (...cells: string[]): string =>
	`<table:table-row>${cells.map(text => (text.startsWith("<table:") ? text : cell(text))).join("")}</table:table-row>`
const table = (columns: number, rows: string): string =>
	`<text:p>Before</text:p><table:table table:name="T"><table:table-column table:number-columns-repeated="${columns}"/>${rows}</table:table><text:p>After</text:p>`
const item = (text: string): string => `<text:list-item><text:p>${text}</text:p></text:list-item>`

describe("lists in table cells", () => {
	const numbered = (first: string, second: string, third: string): string =>
		table(
			2,
			row(`<table:table-cell><text:list text:style-name="L1"${first}>${item("one")}</text:list></table:table-cell>`, "a") +
				row(`<table:table-cell><text:list text:style-name="L1"${second}>${item("two")}</text:list></table:table-cell>`, "b") +
				row(
					`<table:table-cell><text:list text:style-name="L1"${third}>${item("three")}${item("four")}</text:list></table:table-cell>`,
					"c"
				)
		)
	const CONTINUED = numbered("", ' text:continue-numbering="true"', ' text:continue-numbering="true"')
	const NAMED = numbered(' xml:id="l1"', ' xml:id="l2" text:continue-list="l1"', ' xml:id="l3" text:continue-list="l2"')

	it("keep how they continue, typed into", async () => {
		for (const body of [CONTINUED, NAMED])
			for (const paragraph of [1, 3, 5, 6]) {
				const { xml } = await save(body, L1, type(paragraph, 1, "Z"))

				expect(xml.replace("Z", "")).toBe(
					body.replace(/^/u, "<office:text>") + "</office:text></office:body></office:document-content>"
				)
			}
	})

	it("go on with an item more, each list's element as it was", async () => {
		for (const body of [CONTINUED, NAMED])
			for (const [paragraph, offset] of [
				[1, 2],
				[3, 3],
				[5, 0],
				[6, 4]
			] as const) {
				const { xml, document } = await save(body, L1, enter(paragraph, offset))

				expect(document.match(/<w:numPr>/gu)).toHaveLength(5)
				expect(xml.match(/<text:list [^>]*>/gu)).toEqual(body.match(/<text:list [^>]*>/gu))
			}
	})

	it("go on as the edit numbers them where a list before them changed", async () => {
		const pairs = (first: string, second: string, third: string): string =>
			table(
				1,
				row(
					`<table:table-cell><text:list text:style-name="L1"${first}>${item("one")}${item("two")}</text:list></table:table-cell>`
				) +
					row(
						`<table:table-cell><text:list text:style-name="L1"${second}>${item("three")}${item("four")}</text:list></table:table-cell>`
					) +
					row(`<table:table-cell><text:list text:style-name="L1"${third}>${item("five")}</text:list></table:table-cell>`)
			)
		const named = pairs(' xml:id="l1"', ' xml:id="l2" text:continue-list="l1"', ' xml:id="l3" text:continue-list="l2"')
		const continued = pairs("", ' text:continue-numbering="true"', ' text:continue-numbering="true"')
		const off = (paragraph: number): Edit => command(paragraph, { type: "list.numbered" })
		const bullet = (paragraph: number): Edit => command(paragraph, { type: "list.bullet" })
		const remove = command(3, { type: "table.row.delete" })
		// The items numbered after each edit.
		const cases: readonly [string, Edit[], number][] = [
			["the row between deleted", [remove], 3],
			["the row between deleted, then typed into", [remove, type(3, 0, "Z")], 3],
			["the list between switched off", [off(3), off(4)], 3],
			["the list between switched off, then typed into", [off(3), off(4), type(5, 0, "Z")], 3],
			["an item before made a bullet", [bullet(4)], 5],
			["an item before made a bullet, then typed into", [bullet(4), type(5, 0, "Z")], 5],
			["an item two rows before made a bullet", [bullet(2)], 5],
			["an item two rows before made a bullet, then typed into", [bullet(2), type(3, 0, "Z")], 5],
			["the list between made a bullet list", [bullet(3), bullet(4)], 5]
		]

		for (const body of [named, continued])
			for (const [name, edits, items] of cases)
				expect((await save(body, L1, ...edits)).document.match(/<w:numPr>/gu), name).toHaveLength(items)
	})

	it("go on after a bullet list in the row before theirs", async () => {
		for (const body of [CONTINUED, NAMED])
			for (const edits of [[command(3, { type: "list.bullet" })], [command(3, { type: "list.bullet" }), type(5, 0, "Z")]])
				expect((await save(body, L1, ...edits)).document.match(/<w:numPr>/gu)).toHaveLength(4)
	})

	it("go on where the list before the table changed", async () => {
		const list = `<text:list text:style-name="L1">${item("zero")}${item("half")}</text:list>`

		for (const edit of [command(2, { type: "list.bullet" }), command(1, { type: "list.numbered" })])
			await expect(save(list + numbered(' text:continue-numbering="true"', "", ""), L1, edit)).resolves.toBeDefined()
	})

	// text:continue-numbering after a list of another style: the reader starts anew there, LibreOffice goes on counting.
	it("keep what they state of their numbering where the edit changed no list", async () => {
		const bullets =
			'<text:list-style style:name="L2"><text:list-level-style-bullet text:level="1" text:bullet-char="•"/></text:list-style>'
		const list = (style: string, text: string): string =>
			`<table:table-cell><text:list text:style-name="${style}" text:continue-numbering="true">${item(text)}</text:list></table:table-cell>`
		const body = table(
			2,
			row(list("L1", "one"), "a") + row(list("L2", "dot"), "b") + row(list("L1", "two"), "c") + row(list("L1", "three"), "d")
		)
		const tags = body.match(/<text:list [^>]*>/gu)

		for (const edit of [
			type(2, 0, "Z"),
			type(5, 0, "Z"),
			type(8, 1, "Z"),
			enter(6, 1),
			command(2, { type: "table.column.insertRight" })
		])
			expect((await save(body, L1 + bullets, edit)).xml.match(/<text:list [^>]*>/gu)).toEqual(tags)

		const { xml } = await save(body, L1 + bullets, command(3, { type: "table.row.delete" }))

		expect(xml.match(/<text:list [^>]*>/gu)).toHaveLength(3)
	})

	it("keep a nested item typed into in its list", async () => {
		const body = table(
			1,
			row(
				`<table:table-cell><text:list text:style-name="L1" text:continue-numbering="false"><text:list-item><text:p>one</text:p><text:list>${item("inner")}</text:list></text:list-item></text:list></table:table-cell>`
			)
		)

		expect((await save(body, L1, type(2, 0, "Z"))).xml).toContain(`<text:p>one</text:p><text:list>${item("Zinner")}</text:list>`)
	})

	describe("written anew with the columns their table gets", () => {
		const L2 = L1.replace('style:name="L1"', 'style:name="L2"')
			.replace(/<text:list-level-style-number[^>]*>/u, '<text:list-level-style-bullet text:level="1" text:bullet-char="•">')
			.replace("</text:list-level-style-number>", "</text:list-level-style-bullet>")
		const list = (style: string, items: string, attributes = ""): string =>
			`<text:list text:style-name="${style}"${attributes}>${items}</text:list>`
		const first = list("L1", item("a") + item("b"), ' xml:id="l1"')
		const on = ' text:continue-list="l1"'
		const inCell = (content: string): string => `<table:table-cell>${content}</table:table-cell>`
		const columns = (paragraph: number): Edit[] => [
			command(paragraph, { type: "table.column.insertLeft" }),
			command(paragraph, { type: "table.column.delete" })
		]

		it("name the list before the table they go on from, another list between", async () => {
			for (const [between, bullets, second] of [
				["", list("L2", item("x")), "y"],
				["", "<text:p>x</text:p>", list("L2", item("y"))],
				[list("L2", item("z")), "<text:p>x</text:p>", "y"]
			] as const) {
				const body = `${first}<text:p>P</text:p>${between}${table(2, row(inCell(bullets), second) + row(inCell(list("L1", item("c"), on)), "d"))}`

				// In the second column, so that the list stays when it goes.
				for (const edit of columns(between === "" ? 5 : 6)) {
					const { xml } = await save(body, L1 + L2, edit)

					expect(xml).toMatch(/text:style-name="L1" text:continue-(?:list="l1"|numbering="true")/u)
				}
			}
		})

		it("name only lists the file has, a list after the table edited too", async () => {
			const body = `${first}<text:p>P</text:p>${list("L2", item("z"))}${table(
				2,
				row(inCell(list("L1", item("c"), on)), "x") + row("y", "d")
			).replace("<text:p>After</text:p>", list("L1", item("e") + item("f")))}`

			for (const edit of columns(6))
				for (const after of [
					enter(9, 1),
					command(9, { type: "list.bullet" }),
					command(9, { type: "list.numbered" }),
					command(9, { type: "list.indent" })
				]) {
					// The paragraphs after the table are numbered as before a cell is added or removed in its rows.
					const { xml } = await save(body, L1 + L2, after, edit)
					const ids = new Set([...xml.matchAll(/ xml:id="([^"]+)"/gu)].map(match => match[1]))

					for (const [, id] of xml.matchAll(/ text:continue-list="([^"]+)"/gu)) expect(ids).toContain(id)
				}
		})

		it("record a tracked deletion in the table once", async () => {
			const body = `${first}${table(2, row("word", "x") + row("y", "d")).replace("<text:p>After</text:p>", list("L1", item("e") + item("f")))}`
			const { xml } = await save(body, L1, enter(7, 1), command(3, { type: "table.column.insertRight" }), e => {
				e.session.context.review.tracking = true

				const at = paragraphAt(e, 3) + 1

				e.session.dispatch(e.session.state.tr.delete(at, at + 2))
			})

			expect(xml.match(/<text:changed-region/gu)).toHaveLength(1)
		})
	})

	it("are gone on from after their table, by paragraphs given their format", async () => {
		const paint =
			(from: number, to: number): Edit =>
			async e => {
				await command(from, { type: "format.copy" })(e)
				await command(to, { type: "format.paste" })(e)
			}
		const cells = table(
			1,
			row(`<table:table-cell><text:list text:style-name="L1" xml:id="l2">${item("in")}</text:list></table:table-cell>`)
		)
		const lists = (xml: string): string[] =>
			(xml.match(/<text:list [^>]*>/gu) ?? []).map(tag => tag.replace(/ text:style-name="[^"]*"/u, ""))

		// Beside a list after the table that stays in its element.
		const kept = cells.replace(
			"<text:p>After</text:p>",
			`<text:list text:style-name="L1" text:continue-list="l2">${item("tail")}</text:list><text:p>After</text:p>`
		)
		const first = await save(kept, L1, command(1, { type: "table.column.insertRight" }), paint(3, 4))

		expect(first.document.match(/<w:numId w:val="([^"]+)"/gu)).toHaveLength(3)
		expect(lists(first.xml)).toHaveLength(3)

		// The list before the table taken off, so that all around the table is written anew.
		const anew = `<text:list text:style-name="L1" xml:id="l0">${item("top")}${item("more")}</text:list>${cells}`
		const { xml } = await save(anew, L1, command(1, { type: "list.numbered" }), type(3, 1, "Z"), paint(3, 4))

		expect(lists(xml).at(-1)).toMatch(/text:continue-(?:list="l2"|numbering="true")/u)
	})

	it("keep an item's later paragraph without a number when its first one goes", async () => {
		const pair = (first: string, second: string): string =>
			`<text:list-item><text:p>${first}</text:p><text:p>${second}</text:p></text:list-item>`
		const list = (items: string): string => `<text:list text:style-name="L1">${items}</text:list>`

		for (const [content, edit, want] of [
			[list(item("one") + pair("two", "more")), join(1), "#onetwo more"],
			[list(item("one") + pair("two", "more")), remove(2), "#one more"],
			[list(pair("two", "more") + item("z")), remove(1), "more #z"],
			[`<text:p>Intro</text:p>${list(pair("two", "more"))}`, join(1), "Introtwo more"],
			// Its last one goes: the item stays as it was.
			[list(pair("two", "more") + item("z")), remove(2), "#two #z"]
		] as const)
			for (const body of [
				table(1, row(`<table:table-cell>${content}</table:table-cell>`)),
				`<text:p>Before</text:p>${content}<text:p>After</text:p>`
			])
				expect(shown((await save(body, L1, edit)).document)).toBe(`Before ${want} After`)
	})

	it("keep the start value of an item that goes, joins the one before or gets one before it", async () => {
		const at = (text: string, start: string, sub = ""): string =>
			`<text:list-item text:start-value="${start}"><text:p>${text}</text:p>${sub}</text:list-item>`
		const list = (...items: string[]): string => `<text:list text:style-name="L1">${items.join("")}</text:list>`
		const sublist = `<text:list>${at("in", "4")}${item("on")}</text:list>`

		// Each save is proven to show the numbers the edit does.
		for (const [content, edits, want] of [
			[list(at("a", "3"), item("b"), item("c")), [remove(1)], "#b #c"],
			[list(at("a", "3"), item("b"), item("c")), [remove(1), remove(1)], "#c"],
			[`<text:p>x</text:p>${list(at("a", "3"), item("b"))}`, [remove(2)], "x #b"],
			[list(item("a"), at("b", "5"), item("c")), [join(1)], "#ab #c"],
			[list(item("a"), at("b", "5"), item("c")), [remove(2)], "#a #c"],
			[list(at("a", "2", sublist), item("b")), [remove(2)], "#a #on #b"],
			[list(at("a", "3"), item("b")), [enter(1, 0)], "# #a #b"],
			[list(at("a", "1"), item("b")), [enter(1, 0), type(1, 0, "Z")], "#Z #a #b"],
			[list(item("a"), at("b", "5"), item("c")), [enter(2, 0)], "#a # #b #c"],
			// After the one before it, the start value stays where it is.
			[list(item("a"), at("b", "5"), item("c")), [enter(1, 1)], "#a # #b #c"]
		] as const)
			for (const body of [
				table(1, row(`<table:table-cell>${content}</table:table-cell>`)),
				`<text:p>Before</text:p>${content}<text:p>After</text:p>`
			])
				expect(shown((await save(body, L1, ...edits)).document)).toBe(`Before ${want} After`)
	})

	it("take over a start value from the list of a row that goes", async () => {
		const start = '<text:list-item text:start-value="5"><text:p>c</text:p></text:list-item>'
		const inRow = (attributes: string, items: string): string =>
			row(`<table:table-cell><text:list text:style-name="L1"${attributes}>${items}</text:list></table:table-cell>`)

		for (const first of [item("a"), item("a").replace("<text:list-item>", '<text:list-item text:start-value="3">')])
			for (const second of ["", ' text:continue-numbering="true"']) {
				const body = table(
					1,
					inRow("", first) + inRow(second, start) + inRow(' text:continue-numbering="true"', item("d") + item("e"))
				)
				const { xml, document } = await save(body, L1, command(2, { type: "table.row.delete" }))

				expect(shown(document)).toBe("Before #a #d #e After")
				expect(xml).toMatch(/text:start-value="5"[^>]*>(?:<[^>]*>)*d</u)
			}
	})

	describe("gone on from by a list of another style", () => {
		const L2 = L1.replace('style:name="L1"', 'style:name="L2"')
		const inCell = (content: string): string => `<table:table-cell>${content}</table:table-cell>`
		const list = (style: string, text: string, attributes: string): string =>
			`<text:list text:style-name="${style}"${attributes}>${item(text)}</text:list>`
		const other = list("L2", "b", ' text:continue-list="l0"')
		const after = table(2, row(inCell(list("L1", "a", ' xml:id="l0"')), "side") + row("c", "d")).replace(
			"<text:p>After</text:p>",
			other
		)
		const align = { type: "table.align", align: "center" }

		it.each([
			["aligned", after, [command(1, align)]],
			["with a column more", after, [command(1, { type: "table.column.insertRight" })]],
			["with a column less", after, [command(2, { type: "table.column.delete" })]],
			["in it, aligned", table(2, row(inCell(list("L1", "a", ' xml:id="l0"')), inCell(other))), [command(1, align)]]
		] as const)("goes on after its table is %s, in its own style", async (_name, body, edits) => {
			const { xml, document } = await save(body, L1 + L2, ...edits)
			const id = /<text:list text:style-name="L1" xml:id="([^"]+)"/u.exec(xml)?.[1]

			expect(document.match(/<w:numId w:val="1"\/>/gu)).toHaveLength(2)

			if (body === after) expect(xml).toMatch(new RegExp(`<text:list text:style-name="L2" text:continue-list="${id ?? "?"}">`, "u"))
		})

		it("goes on after its table is aligned, an unnumbered entry first in it", async () => {
			const header = "<text:list-header><text:p>h</text:p></text:list-header>"
			const next = `<text:list text:style-name="L1" text:continue-list="l0">${header}${item("b")}</text:list>`
			const { document } = await save(
				table(1, row(inCell(list("L1", "a", ' xml:id="l0"')))).replace("<text:p>After</text:p>", `${next}<text:p>After</text:p>`),
				L1,
				command(1, align)
			)

			expect(shown(document)).toBe("Before #a h #b After")
			expect(new Set(document.match(/<w:numId w:val="\d+"\/>/gu)).size).toBe(1)
		})

		it("goes on after a list before the table gets an item", async () => {
			// The list, the table and the one after it are written in one go, the table's list naming what is written before.
			const body = `${list("L1", "a", ' xml:id="l0"').replace("</text:p>", "</text:p><text:p>more</text:p>")}${table(
				1,
				row(inCell(list("L1", "b", ' text:continue-numbering="true"')))
			).replace(/<text:p>(?:Before|After)<\/text:p>/gu, "")}${other}<text:p>After</text:p>`
			const { xml, document } = await save(body, L1 + L2, enter(0, 1), type(3, 0, "Z"))
			const ids = [...xml.matchAll(/ xml:id="([^"]+)"/gu)].map(match => match[1])

			expect(shown(document)).toBe("#a # more #Zb #b After")
			expect(new Set(document.match(/<w:numId w:val="\d+"\/>/gu)).size).toBe(1)
			for (const [, id] of xml.matchAll(/ text:continue-list="([^"]+)"/gu)) expect(ids).toContain(id)
		})

		it("goes on from a table left as it is", async () => {
			const alone = (name: string, content: string): string =>
				`<table:table table:name="${name}"><table:table-column/>${row(inCell(content))}</table:table>`
			const body = `${alone("A", list("L1", "a", ' xml:id="l0"'))}${alone("B", other)}${alone(
				"C",
				list("L2", "c", ' text:continue-numbering="true"')
			)}<text:p>After</text:p>`
			const { xml, document } = await save(body, L1 + L2, command(1, { type: "table.delete" }))

			expect(shown(document)).toBe("#a #c After")
			expect(document.match(/<w:numId w:val="1"\/>/gu)).toHaveLength(2)
			expect(xml).toContain('<text:list text:style-name="L2" text:continue-list="l0">')
		})

		it("starts anew where it did when the list between goes", async () => {
			// The last list says it goes on, but the one before it was of another style.
			const body = `${list("L2", "a", ' xml:id="l0"')}${table(1, row(inCell(list("L1", "b", ' text:continue-list="l0"')))).replace(
				"<text:p>After</text:p>",
				`${list("L2", "c", ' text:continue-numbering="true"')}<text:p>After</text:p>`
			)}`
			const { document } = await save(body, L1 + L2, command(2, { type: "table.delete" }))

			expect(shown(document)).toBe("#a Before #c After")
			expect(new Set(document.match(/<w:numId w:val="\d+"\/>/gu)).size).toBe(2)
		})
	})

	it("go on where a table in a cell went with the list they named", async () => {
		const inner = `<table:table table:name="N"><table:table-column/>${row(
			`<table:table-cell><text:list text:style-name="L1" xml:id="l3" text:continue-list="l1">${item("in")}</text:list></table:table-cell>`
		)}</table:table>`
		const body = `<text:list text:style-name="L1" xml:id="l1">${item("a")}</text:list><text:p>P</text:p>${table(
			1,
			row(`<table:table-cell><text:p>x</text:p>${inner}<text:p>y</text:p></table:table-cell>`)
		)}<text:list text:style-name="L1" text:continue-list="l3">${item("b")}</text:list>`
		const { xml } = await save(body, L1, command(4, { type: "table.delete" }))

		expect(xml).not.toContain("l3")
		expect(xml).toMatch(/text:continue-(?:numbering="true"|list="l1")/u)
	})
})

describe("paragraphs that come and go in table cells", () => {
	const OWN =
		'<style:style style:name="P5" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:text-align="center" style:punctuation-wrap="hanging"/><style:text-properties style:font-size-asian="20pt" style:text-overline-style="solid"/></style:style>' +
		'<style:style style:name="T1" style:family="text"><style:text-properties style:text-overline-style="solid" style:text-overline-color="font-color"/></style:style>'
	const styled = (content: string): string => table(2, row(cell(content), "other"))

	it("leave the paragraph's style when a new one follows it", async () => {
		expect((await save(styled('<text:p text:style-name="P5">Styled</text:p>'), OWN, enter(1, 6))).xml).toMatch(
			/<table:table-cell [^>]*><text:p text:style-name="P5">Styled<\/text:p><text:p/u
		)
	})
	it("give both halves of a split span its style", async () => {
		const { xml } = await save(styled('<text:p>Say <text:span text:style-name="T1">over words</text:span></text:p>'), OWN, enter(1, 8))

		expect(xml).toContain('<text:span text:style-name="T1">over</text:span>')
		expect(xml).toContain('<text:span text:style-name="T1"><text:s/>words</text:span>')
	})
	it("leave the others alone when one goes", async () => {
		const { xml } = await save(styled('<text:p text:style-name="P5">One</text:p><text:p text:style-name="P5">Two</text:p>'), OWN, e => {
			e.session.dispatch(e.session.state.tr.delete(paragraphAt(e, 1), paragraphAt(e, 2)))
		})

		expect(xml).toMatch(/<table:table-cell [^>]*><text:p text:style-name="P5">Two<\/text:p><\/table:table-cell>/u)
	})
	it("keep the span styles of a paragraph joined to the one before", async () => {
		const { xml } = await save(
			styled('<text:p text:style-name="P5">One</text:p><text:p>Two <text:span text:style-name="T1">over</text:span></text:p>'),
			OWN,
			e => {
				e.session.dispatch(e.session.state.tr.delete(paragraphAt(e, 1) + 4, paragraphAt(e, 2) + 1))
			}
		)

		expect(xml).toContain('<text:p text:style-name="P5">OneTwo <text:span text:style-name="T1">over</text:span></text:p>')
	})
	it("take a note typed into, the cells around it left", async () => {
		const note =
			'<text:note text:id="n1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p>Note</text:p></text:note-body></text:note>'
		const { xml } = await save(styled(`<text:p>One${note}</text:p><text:p text:style-name="P5">Two</text:p>`), OWN, e => {
			enterStory(e, "footnote")
			e.editor.dispatch(e.editor.state.tr.insertText("My "))
			e.editor.exitStory()
		})

		expect(xml).toMatch(/<text:note-body><text:p>.*My .*Note<\/text:p>/u)
		expect(xml).toContain(
			'<text:p text:style-name="P5">Two</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>other</text:p>'
		)
	})
	it("give a split half an id of its own", async () => {
		const { xml } = await save(styled('<text:p xml:id="p1">One two</text:p>'), OWN, enter(1, 3))
		const ids = [...xml.matchAll(/xml:id="([^"]+)"/gu)].map(match => match[1])

		expect(ids[0]).toBe("p1")
		expect(new Set(ids).size).toBe(2)
	})
})

const NUMBERS =
	'<number:number-style xmlns:number="urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0" style:name="N2"><number:number number:decimal-places="2" number:min-integer-digits="1"/></number:number-style>' +
	'<style:style style:name="T.N" style:family="table-cell" style:data-style-name="N2"><style:table-cell-properties fo:padding="0.1cm" fo:border="0.5pt solid #000000"/></style:style>' +
	'<style:style style:name="T.S" style:family="table-cell"><style:table-cell-properties fo:padding="0.1cm" fo:border="0.5pt solid #000000"/></style:style>'
const number = (value: string): string => cell(value, ` table:style-name="T.N" office:value-type="float" office:value="${value}"`)
const formula = (value: string, source: string, more = ""): string =>
	cell(
		value,
		` table:style-name="T.N" table:formula="${source.replace(/</gu, "&lt;").replace(/>/gu, "&gt;")}" office:value-type="float" office:value="${value}"${more}`
	)
// The start tag of the cell showing `text`.
const tagOf = (xml: string, text: string): string => {
	const at = xml.indexOf(`>${text}</text:p>`)

	return at < 0 ? "" : (/<table:table-cell[^>]*>(?!.*<table:table-cell)/u.exec(xml.slice(0, at + 1))?.[0] ?? "")
}
const styleOf = (automatic: string, tag: string): string =>
	new RegExp(`<style:style [^>]*style:name="${/table:style-name="([^"]*)"/u.exec(tag)?.[1] ?? "?"}"[^>]*>.*?</style:style>`, "u").exec(
		automatic
	)?.[0] ?? ""

describe("cells holding a value", () => {
	const COSTS = table(2, row(number("10"), number("25")) + row("Sum", formula("35", "ooow:<A1>+<B1>", ' table:protected="true"')))

	it.each([
		["a number", 1, "109", "10"],
		["a formula's result", 4, "359", "35"]
	])("hold the text typed into %s, and no value", async (_name, paragraph, typed, was) => {
		const { xml, automatic } = await save(COSTS, NUMBERS, type(paragraph, 2, "9"))
		const tag = tagOf(xml, typed)

		expect(tag).toContain('office:value-type="string"')
		expect(tag).not.toMatch(/office:value=|table:formula/u)
		expect(styleOf(automatic, tag)).toContain('fo:padding-top="0.1cm"')
		expect(styleOf(automatic, tag)).not.toContain("data-style-name")
		expect(xml).not.toContain(`office:value="${was}"`)
		// The others keep theirs.
		expect(tagOf(xml, "25")).toBe('<table:table-cell table:style-name="T.N" office:value-type="float" office:value="25">')
	})

	it("keep it when only formatted", async () => {
		const { xml } = await save(COSTS, NUMBERS, command(4, { type: "format.bold" }, 2))

		expect(xml).toMatch(
			/table:formula="ooow:&lt;A1&gt;\+&lt;B1&gt;" office:value-type="float" office:value="35" table:protected="true"/u
		)
	})

	it("keep it with a comment added or deleted, and a column more", async () => {
		const add = command(4, { type: "comment.add", text: "Why?" }, 2)
		const computed = /table:formula="ooow:&lt;A1&gt;\+&lt;B1&gt;" office:value-type="float" office:value="35"/u
		const commented = COSTS.replace(
			"<text:p>35",
			"<text:p><office:annotation><dc:creator>Ann</dc:creator><text:p>Note</text:p></office:annotation>35"
		)

		expect(commented).not.toBe(COSTS)

		for (const [body, ...edits] of [
			[COSTS, add],
			[COSTS, add, command(4, { type: "table.column.insertRight" })],
			[
				commented,
				async (e: OdtEditing): Promise<void> => {
					expect(await e.editor.execute({ type: "comment.delete", id: "0" } as DocxEditorCommand)).toBe(true)
				}
			]
		] as const) {
			const { xml, automatic } = await save(body, NUMBERS, ...edits)

			expect(xml).toMatch(computed)
			expect(xml.includes("<office:annotation")).toBe(edits[0] === add)
			expect(styleOf(automatic, /<table:table-cell[^>]*table:formula[^>]*>/u.exec(xml)?.[0] ?? "")).toContain('data-style-name="N2"')
		}
	})

	it("keep it where a row goes, another comes elsewhere and the table gets a column", async () => {
		const rows = ["Pen", "Ink", "Cap", "Box"].map((name, k) => row(name, number(String(11 + k)))).join("")
		const { xml } = await save(
			table(2, rows),
			NUMBERS,
			command(1, { type: "table.row.delete" }),
			command(5, { type: "table.row.insertBelow" }),
			command(1, { type: "table.column.insertLeft" })
		)

		for (const value of ["12", "13", "14"]) expect(tagOf(xml, value)).toContain(`office:value="${value}"`)
	})

	it("keep it in a table beside another that goes", async () => {
		const costs = COSTS.replace("<text:p>After</text:p>", "")
		const gone = table(2, row("x", number("7")))
			.replace(/<text:p>(?:Before|After)<\/text:p>/gu, "")
			.replace('"T"', '"Gone"')
		const computed = /table:formula="ooow:&lt;A1&gt;\+&lt;C1&gt;" office:value-type="float" office:value="35"/u

		for (const [body, first] of [
			[costs.replace("<table:table ", `${gone}<table:table `), 1],
			[`${costs}${gone}<text:p>After</text:p>`, 5]
		] as const)
			for (const edits of [
				[command(first, { type: "table.delete" }), command(1, { type: "table.column.insertRight" })],
				[command(first, { type: "table.delete" }), type(0, 0, "Z"), command(1, { type: "table.column.insertRight" })]
			]) {
				const { xml } = await save(body, NUMBERS, ...edits)

				expect(xml.match(/<table:table [^>]*>/gu)).toEqual([expect.stringContaining('table:name="T"')])
				expect(xml).toMatch(computed)
				for (const value of ["10", "25"]) expect(tagOf(xml, value)).toContain(`office:value="${value}"`)
			}
	})

	it("keep it with an empty cell beside it typed into under a row inserted", async () => {
		const { xml } = await save(
			table(2, row("a", "b") + row(formula("35", "ooow:<A1>"), "<text:p/>")),
			NUMBERS,
			command(3, { type: "table.row.insertAbove" }),
			type(6, 0, "Z")
		)

		expect(tagOf(xml, "35")).toContain('office:value="35"')
	})

	it("keep it where the first column goes under a title merged over it, one row alone telling", async () => {
		const title =
			'<table:table-row><table:table-cell table:number-columns-spanned="2" office:value-type="string"><text:p>Costs</text:p></table:table-cell><table:covered-table-cell/></table:table-row>'
		const body = table(2, title + row("Rent", cell("100", ' office:value-type="float" office:value="100"')))

		expect((await save(body, "", command(2, { type: "table.column.delete" }))).xml).toContain('office:value="100"')
	})

	it("keep it where the first column goes and another comes at the end", async () => {
		const { xml } = await save(
			// Each name begins as the next row's number does.
			table(2, ["12 pens", "13 inks", "Cap"].map((name, k) => row(name, number(String(11 + k)))).join("")),
			NUMBERS,
			command(1, { type: "table.column.delete" }),
			command(1, { type: "table.column.insertRight" })
		)

		for (const value of ["11", "12", "13"]) expect(tagOf(xml, value)).toContain(`office:value="${value}"`)
	})

	it("typed into and spanning a row more take one start tag", async () => {
		const spanned = table(
			2,
			row(number("10").replace("<table:table-cell", '<table:table-cell table:number-rows-spanned="2"'), "b1") +
				row("<table:covered-table-cell/>", "b2") +
				row("a3", "b3")
		)
		const { xml } = await save(spanned, NUMBERS, type(1, 2, "9"), command(2, { type: "table.row.insertBelow" }))
		const tag = tagOf(xml, "109")

		expect(tag).toContain('table:number-rows-spanned="3"')
		expect(tag).toContain('office:value-type="string"')
	})

	it("bordered and spanning rows span one inserted among them", async () => {
		const spanned = table(
			2,
			row(number("10").replace("<table:table-cell", '<table:table-cell table:number-rows-spanned="2"'), "b1") +
				row("<table:covered-table-cell/>", "b2")
		)

		for (const paragraph of [2, 3])
			expect(tagOf((await save(spanned, NUMBERS, command(paragraph, { type: "table.row.insertBelow" }))).xml, "10")).toMatch(
				/table:number-rows-spanned="[23]"/u
			)
	})

	it("merged down with cells of another look show the first one's", async () => {
		const { document } = await save(table(2, row(number("1"), "b") + row("a2", "b2") + row("a3", "b3")), NUMBERS, async e => {
			select(e, paragraphAt(e, 1) + 1, paragraphAt(e, 5) + 1)
			expect(await e.editor.execute({ type: "table.cells.merge" } as DocxEditorCommand)).toBe(true)
		})

		expect(document.match(/<w:vMerge/gu)).toHaveLength(3)
	})

	it("in a row written anew keep their values, a typed one its look without the number format", async () => {
		// A cell's shading is another: its row is written anew.
		const { xml, automatic } = await save(COSTS, NUMBERS, type(1, 2, "9"), command(1, { type: "table.cell.shading", fill: "FFFF00" }))

		expect(styleOf(automatic, tagOf(xml, "109"))).not.toContain("data-style-name")
		expect(tagOf(xml, "109")).toContain('office:value-type="string"')
		expect(tagOf(xml, "25")).toMatch(/table:style-name="T.N" office:value-type="float" office:value="25"/u)
	})

	it("stay when the row beside them is new and theirs is typed into", async () => {
		for (const [paragraph, insert] of [
			[3, "table.row.insertBelow"],
			[3, "table.row.insertAbove"]
		] as const) {
			const { xml } = await save(COSTS, NUMBERS, type(paragraph, 3, "s"), command(paragraph, { type: insert }))

			expect(tagOf(xml, "Sums")).not.toBe("")
			expect(tagOf(xml, "35")).toContain("table:formula=")
			expect(xml.match(/<table:table-row/gu)).toHaveLength(3)
		}
	})

	it("stay, and the table's name, when the table is aligned", async () => {
		const { xml, automatic } = await save(COSTS, NUMBERS, command(1, { type: "table.align", align: "center" }))

		expect(xml).toContain('table:name="T"')
		expect(tagOf(xml, "35")).toMatch(
			/table:formula="ooow:&lt;A1&gt;\+&lt;B1&gt;" office:value-type="float" office:value="35" table:protected="true"/u
		)
		expect(styleOf(automatic, tagOf(xml, "35"))).toContain('style:data-style-name="N2"')
	})

	it("follow the columns they are computed from when one comes or goes", async () => {
		const wide = table(
			3,
			row(number("1"), number("2"), number("3")) + row("x", "Sum", formula("4", "ooow:sum <A1:C1>-<B1>+<Other.B1>"))
		)
		const inserted = await save(wide, NUMBERS, command(1, { type: "table.column.insertRight" }))

		expect(tagOf(inserted.xml, "4")).toContain('table:formula="ooow:sum &lt;A1:D1&gt;-&lt;C1&gt;+&lt;Other.B1&gt;"')
		expect(inserted.xml).toContain('table:name="T"')

		const deleted = await save(wide, NUMBERS, command(2, { type: "table.column.delete" }))

		// It named a cell that is gone: its value stays.
		expect(tagOf(deleted.xml, "4")).not.toContain("table:formula")
		expect(tagOf(deleted.xml, "4")).toContain('office:value="4"')
		expect(tagOf(deleted.xml, "3")).toContain('office:value="3"')
	})

	// Item | Qty | Price | Total, a column deleted and another inserted: as many as before.
	it("follow their columns when one goes and another comes elsewhere", async () => {
		const priced = (rows: string): string => table(4, rows)
		const lines =
			row("Item", "Qty", "Price", "Total") +
			row("Pen", number("2"), number("5"), formula("10", "ooow:<B2>*<C2>")) +
			row("Ink", number("3"), number("7"), formula("21", "ooow:<B3>*<C3>"))
		const deleteItem = command(1, { type: "table.column.delete" })
		const insertAfterPrice = command(2, { type: "table.column.insertRight" })
		const { xml } = await save(priced(lines), NUMBERS, deleteItem, insertAfterPrice)

		expect(tagOf(xml, "10")).toContain('table:formula="ooow:&lt;A2&gt;*&lt;B2&gt;"')
		expect(tagOf(xml, "21")).toContain('table:formula="ooow:&lt;A3&gt;*&lt;B3&gt;"')
		for (const value of ["2", "5", "3", "7"]) expect(tagOf(xml, value)).toContain(`office:value="${value}"`)

		// Alike with one row, and with a row typed into: never the old names.
		const typed = await save(priced(lines), NUMBERS, deleteItem, insertAfterPrice, type(5, 1, "9"))

		expect(tagOf(typed.xml, "21")).toContain('table:formula="ooow:&lt;A3&gt;*&lt;B3&gt;"')

		const one = row("Pen", number("2"), number("5"), formula("10", "ooow:<B1>*<C1>"))

		expect(tagOf((await save(priced(one), NUMBERS, deleteItem, insertAfterPrice)).xml, "10")).toContain(
			'table:formula="ooow:&lt;A1&gt;*&lt;B1&gt;"'
		)

		// The column it names gone, another inserted: its value stays.
		const gone = await save(priced(lines), NUMBERS, command(2, { type: "table.column.delete" }), insertAfterPrice)

		expect(tagOf(gone.xml, "10")).not.toContain("table:formula")
		expect(tagOf(gone.xml, "10")).toContain('office:value="10"')
	})

	it("stay the formulas they are when every cell they name is typed over", async () => {
		const one = table(3, row(number("2"), number("5"), formula("10", "ooow:<A1>*<B1>")))

		expect(tagOf((await save(one, NUMBERS, type(1, 1, "4"), type(2, 1, "6"))).xml, "10")).toContain(
			'table:formula="ooow:&lt;A1&gt;*&lt;B1&gt;"'
		)
	})
})

describe("header rows", () => {
	const flags = (document: string): string =>
		(document.match(/<w:tr>.*?<\/w:tr>/gu) ?? []).map(tr => (tr.includes("<w:tblHeader/>") ? "H" : "-")).join("")
	const headed = (headers: string, rest: string, wrapped = false): string =>
		table(
			2,
			`${headers === "" ? "" : `<table:table-header-rows>${headers}</table:table-header-rows>`}${wrapped ? `<table:table-rows>${rest}</table:table-rows>` : rest}`
		)
	const HEAD = row("h1", "h2")
	const REST = row("a1", "b1") + row("a2", "b2")

	it.each([false, true])("stay the rows they were when one is inserted beside them (body rows in an element: %s)", async wrapped => {
		const body = headed(HEAD, REST, wrapped)
		const above = await save(body, "", command(3, { type: "table.row.insertAbove" }))

		expect(flags(above.document)).toBe("H---")
		expect(above.xml).toContain('table:name="T"')
		expect(above.xml).toContain(`<table:table-header-rows>${HEAD}</table:table-header-rows>`)
		if (wrapped) expect(above.xml).toContain("</table:table-header-rows><table:table-rows><table:table-row>")

		expect(flags((await save(body, "", command(1, { type: "table.row.insertBelow" }))).document)).toMatch(/^H+-+$/u)
		expect(flags((await save(body, "", command(1, { type: "table.row.insertAbove" }))).document)).toMatch(/^H+-+$/u)
		expect(flags((await save(body, "", command(5, { type: "table.row.insertBelow" }))).document)).toBe("H---")
	})

	it.each([
		["off", headed(HEAD, REST), 1, "---"],
		["on for the first row", headed("", HEAD + REST), 1, "H--"],
		["on for the second row too", headed(HEAD, REST), 3, "HH-"],
		["on for the first row of those in an element", headed("", HEAD + REST, true), 1, "H--"],
		["off for the second of two", headed(HEAD + row("i1", "i2"), REST), 3, "H---"]
	])("switched %s", async (_name, body, paragraph, expected) => {
		const { document, xml } = await save(body, "", command(paragraph, { type: "table.row.header" }))

		expect(flags(document)).toBe(expected)
		expect(xml).toContain('table:name="T"')
		expect(xml.includes("table-header-rows")).toBe(expected.includes("H"))
	})

	it("deleted leave no empty element", async () => {
		const { document, xml } = await save(headed(HEAD, REST), "", command(1, { type: "table.row.delete" }))

		expect(flags(document)).toBe("--")
		expect(xml).not.toContain("table-header-rows")
	})

	it.each([
		["the last header row off", headed(HEAD + row("i1", "i2"), REST, true), command(3, { type: "table.row.header" }), "H---"],
		["the only header row off", headed(HEAD, REST, true), command(1, { type: "table.row.header" }), "---"],
		["the table split after them", headed(HEAD, REST, true), command(3, { type: "table.split" }), "H--"],
		[
			"every body row deleted",
			headed(HEAD, REST, true),
			async (e: OdtEditing) => {
				await command(3, { type: "table.row.delete" })(e)
				await command(3, { type: "table.row.delete" })(e)
			},
			"H"
		]
	])("and rows in an element stay well formed: %s", async (_name, body, edit, expected) => {
		const { document, xml } = await save(body, "", edit)
		const tables = xml.match(/<table:table .*?<\/table:table>/gu) ?? []

		expect(flags(document)).toBe(expected)

		for (const text of tables) {
			// Rows are in one element of them, or in none (Part 3 table:table-rows), and no element is empty.
			expect(text).not.toMatch(/<table:table-(?:header-)?rows(?:\/>|><\/)/u)
			expect(text.includes("<table:table-rows>") && /<\/table:table-header-rows><table:table-row>/u.test(text)).toBe(false)
		}
	})

	it("switched with a row inserted and one typed into in the same edit", async () => {
		const { document } = await save(
			headed(HEAD, REST),
			"",
			type(3, 0, "Z"),
			command(3, { type: "table.row.insertAbove" }),
			command(1, { type: "table.row.header" })
		)

		expect(flags(document)).toBe("----")
	})
})

describe("tables rewritten among other blocks", () => {
	const list = `<text:list text:style-name="L1">${item("One")}${item("Two")}</text:list>`
	const more = (e: OdtEditing): Promise<void> | void => enter(2, 3)(e)
	const three = (name: string): string => row(`${name}1`, `${name}2`, `${name}3`)

	it("take cells merged in a row", async () => {
		const { document, xml } = await save(
			table(3, three("a") + three("b") + three("c")).replace("</text:p>", `</text:p>${list}`),
			L1,
			async e => {
				const from = paragraphAt(e, 6) + 1

				select(e, from, paragraphAt(e, 7) + 2)
				expect(await e.editor.execute({ type: "table.cells.merge" })).toBe(true)
			},
			more
		)

		expect(document.match(/<w:tr>/gu)).toHaveLength(3)
		expect(xml).toContain('table:name="T"')
	})

	it("take header rows switched on, off and moved", async () => {
		for (const [rows, paragraph] of [
			[`<table:table-header-rows>${three("a")}</table:table-header-rows>${three("b")}${three("c")}`, 3],
			[`<table:table-header-rows>${three("a")}</table:table-header-rows>${three("b")}${three("c")}`, 6],
			[`<table:table-header-rows>${three("a")}${three("b")}</table:table-header-rows>${three("c")}`, 6],
			[three("a") + three("b") + three("c"), 3]
		] as const) {
			const { document } = await save(
				table(3, rows).replace("</text:p>", `</text:p>${list}`),
				L1,
				command(paragraph, { type: "table.row.header" }),
				command(paragraph, { type: "table.row.insertBelow" }),
				more
			)

			expect(document.match(/<w:tr>/gu)).toHaveLength(4)
		}
	})
})

// Tables of the page's width: their widths are the page's as it was once the page is set up anew.
describe("a table in a table's cell, the page set up anew", () => {
	const style = (name: string, attributes: string): string =>
		`<style:style style:name="${name}" style:family="table"><style:table-properties ${attributes}/></style:style><style:style style:name="${name}.A" style:family="table-column"><style:table-column-properties style:rel-column-width="32767*"/></style:style>`
	const nested = (named: boolean): string => {
		const inner = (name: string, rows: string): string =>
			`<table:table table:name="${name}"${named ? ` table:style-name="${name}"` : ""}><table:table-column${named ? ` table:style-name="${name}.A"` : ""} table:number-columns-repeated="2"/>${rows}</table:table>`

		return `<text:p>Before</text:p>${inner("O", row(cell(`<text:p>above</text:p>${inner("I", row("n1", "n2") + row("n3", "n4"))}<text:p>tail</text:p>`), "b") + row("x", "y"))}<text:p>After</text:p>`
	}
	const setup = command(0, { type: "page.setup", margins: { left: 1300 } })
	const FOLLOWING = style("O", 'style:width="17cm" table:align="margins"') + style("I", 'style:width="8.3cm" table:align="margins"')
	const FIXED = style("O", 'style:width="15cm" table:align="left"') + style("I", 'style:width="7cm" table:align="margins"')

	it.each([
		["nothing else changed", []],
		["typed into beside it", [type(1, 0, "Z")]],
		["typed into it", [type(3, 0, "Z")]],
		["typed into its row", [type(7, 0, "Z")]],
		["typed into another row", [type(8, 0, "Z")]],
		["a line more above it", [enter(1, 2)]],
		["a line more under it", [enter(6, 2)]],
		["a list beside it", [command(7, { type: "list.numbered" })]],
		["a list in its cell", [command(1, { type: "list.numbered" })]],
		["a row more", [command(8, { type: "table.row.insertBelow" })]]
	] as [string, Edit[]][])("saves with %s", async (_name, edits) => {
		for (const [body, automatic] of [
			[nested(true), FOLLOWING],
			[nested(false), ""],
			[nested(true), FIXED]
		] as const) {
			const { xml } = await save(body, automatic, ...edits, setup)

			expect(xml.match(/<table:table /gu)).toHaveLength(2)
		}
	})
	it("follows a table of a width of its own as it did", async () => {
		expect((await save(nested(true), FIXED, type(3, 0, "Z"), setup)).xml).toContain('<table:table table:name="I" table:style-name="I">')
	})
})

describe("a table starting a page style", () => {
	const PAGED =
		'<style:style style:name="TP" style:family="table" style:master-page-name="Standard"><style:table-properties style:width="10cm" table:align="left"/></style:style>'
	const paged = (rows: string): string =>
		`<text:p>Before</text:p><table:table table:name="T" table:style-name="TP"><table:table-column table:number-columns-repeated="2"/>${rows}</table:table><text:p>After</text:p>`
	const body = paged(row("a1", "b1") + row("a2", "b2"))
	const breaks = (document: string): number => document.match(/<w:pageBreakBefore\/>/gu)?.length ?? 0

	it.each([
		["a column inserted before its first", [command(1, { type: "table.column.insertLeft" })], 1],
		["its first column deleted", [command(1, { type: "table.column.delete" })], 0],
		[
			"its first column deleted and one inserted",
			[command(1, { type: "table.column.delete" }), command(1, { type: "table.column.insertLeft" })],
			0
		],
		[
			"its first row deleted and the table centred",
			[command(1, { type: "table.row.delete" }), command(1, { type: "table.align", align: "center" })],
			0
		],
		["the table centred", [command(1, { type: "table.align", align: "center" })], 1],
		["a column inserted after its first", [command(1, { type: "table.column.insertRight" })], 1],
		["another table in its place", [command(1, { type: "table.delete" }), command(1, { type: "table.insert", rows: 1, cols: 2 })], 0]
	] as const)("saves with %s", async (_name, edits, expected) => {
		expect(breaks((await save(body, PAGED, ...edits)).document)).toBe(expected)
	})
	it.each([
		["a row inserted before its first", [command(1, { type: "table.row.insertAbove" })]],
		["its first row deleted", [command(1, { type: "table.row.delete" })]],
		["a line inserted before its first", [enter(1, 0)]],
		["its first line and row typed into and split", [enter(1, 1), type(1, 0, "Z"), type(3, 0, "Z")]],
		["its first cell joined to a line taken out before", [enter(1, 0), type(2, 0, "Z")]]
	])("saves in place with %s", async (_name, edits) => {
		for (const broken of ['style:master-page-name="Standard"', ""]) {
			const properties = broken === "" ? ' fo:break-before="page"' : ""
			const { xml } = await save(
				body,
				PAGED.replace(' style:master-page-name="Standard"', broken === "" ? "" : ` ${broken}`).replace(
					"table:align=",
					`${properties} table:align=`
				),
				...edits
			)

			expect(xml).toContain('table:name="T"')
		}
	})
	it("saves with its first line gone, starting no page any more", async () => {
		const two = paged(row(cell("<text:p>a1</text:p><text:p>a2</text:p>"), "b1") + row("c1", "d1"))
		const { document } = await save(two, PAGED, e => {
			e.session.dispatch(e.session.state.tr.delete(paragraphAt(e, 1), paragraphAt(e, 2)))
		})

		expect(breaks(document)).toBe(0)
	})
	it("keeps starting it as the document's first block", async () => {
		const { automatic, xml } = await save(
			body.replace("<text:p>Before</text:p>", ""),
			PAGED,
			command(0, { type: "table.column.insertLeft" })
		)

		expect(automatic).toContain('style:master-page-name="Standard"')
		expect(xml).toContain('table:name="T"')
	})
})

describe("formulas and rows that come and go", () => {
	const SUMS = table(
		2,
		`<table:table-header-rows>${row("Item", "Cost")}</table:table-header-rows>` +
			row("a", number("1")) +
			row("b", number("2")) +
			row("Sum", formula("3", "ooow:<B2>+<B3>+<Other.B2>"))
	)

	it.each([
		["one inserted above those it names", [command(3, { type: "table.row.insertAbove" })], "&lt;B3&gt;+&lt;B4&gt;"],
		["one inserted among them", [command(5, { type: "table.row.insertAbove" })], "&lt;B2&gt;+&lt;B4&gt;"],
		["one inserted below it", [command(7, { type: "table.row.insertBelow" })], "&lt;B2&gt;+&lt;B3&gt;"],
		[
			"one inserted, its own row written anew",
			[command(3, { type: "table.row.insertAbove" }), command(9, { type: "table.cell.shading", fill: "FFFF00" })],
			"&lt;B3&gt;+&lt;B4&gt;"
		],
		[
			"one inserted, a column too",
			[command(3, { type: "table.row.insertAbove" }), command(3, { type: "table.column.insertLeft" })],
			"&lt;C3&gt;+&lt;C4&gt;"
		]
	])("name the same cells with %s", async (_name, edits, expected) => {
		const { xml } = await save(SUMS, NUMBERS, ...edits)

		expect(tagOf(xml, "3")).toContain(`table:formula="ooow:${expected}+&lt;Other.B2&gt;"`)
		expect(tagOf(xml, "3")).toContain('office:value="3"')
	})
	it("keep the value alone when a row they name goes", async () => {
		const { xml } = await save(SUMS, NUMBERS, command(3, { type: "table.row.delete" }))

		expect(tagOf(xml, "3")).toBe('<table:table-cell table:style-name="T.N" office:value-type="float" office:value="3">')
	})
})

describe("pairing rows and moving references", () => {
	it("pairs what is alike, in order, as many as can be", () => {
		const pair = (was: string[], now: string[]): number[] =>
			pairLike(was.length, now.length, (r, a) => likeness(was[r] ?? "", now[a] ?? ""))

		expect(pair(["alpha"], ["", "alphas"])).toEqual([1])
		expect(pair(["alpha"], ["alphas", ""])).toEqual([0])
		expect(pair(["alpha", "beta"], ["x", "alpha 2", "beta 2"])).toEqual([1, 2])
		expect(pair(["alpha", "beta"], ["beta!"])).toEqual([-1, 0])
		expect(pairLike(2, 2, () => undefined)).toEqual([-1, -1])
	})
	it("moves columns, leaves other tables, drops what it cannot read", () => {
		const right = (column: number): number => column + 1

		expect(shiftedFormula("ooow:sum <A1:B2>+<T.A1>*<U.A1>", "T", right)).toBe("ooow:sum <B1:C2>+<T.B1>*<U.A1>")
		expect(shiftedFormula("ooow:2*3", "T", () => undefined)).toBe("ooow:2*3")
		expect(shiftedFormula("ooow:<A1>", "T", () => undefined)).toBeUndefined()
		expect(shiftedFormula("ooow:<A1.1.2>", "T", right)).toBeUndefined()
		expect(shiftedFormula("ooow:<A1:AB3>", "T", undefined, row => row + 1)).toBe("ooow:<A2:AB4>")
		expect(shiftedFormula("ooow:<A1:B3>", "T", undefined, row => (row === 2 ? -1 : row))).toBeUndefined()
	})
})

describe("rows an edit moves past others", () => {
	// Cells the editor shows alike: a picture behind one, a line across another.
	const LOOKS =
		'<style:style style:name="Image" style:family="table-cell"><style:table-cell-properties><style:background-image xlink:href="Pictures/a.png" xlink:type="simple"/></style:table-cell-properties></style:style>' +
		'<style:style style:name="Plain" style:family="table-cell"><style:table-cell-properties/></style:style>' +
		'<style:style style:name="Across" style:family="table-cell"><style:table-cell-properties style:diagonal-bl-tr="0.5pt solid #000000"/></style:style>'
	const looks = (style: string, ...texts: string[]): string =>
		`<table:table-row>${texts.map(text => `<table:table-cell table:style-name="${style}" office:value-type="string"><text:p>${text}</text:p></table:table-cell>`).join("")}</table:table-row>`
	const rows = (inner: string): string =>
		`<table:table table:name="T"><table:table-column table:number-columns-repeated="2"/>${inner}</table:table><text:p>end</text:p>`
	const SORT = { type: "table.sort", column: 0, kind: "text", descending: true, header: false }
	// Each cell's style and text, in order.
	const cells = (xml: string): string[] =>
		[...xml.matchAll(/<table:table-cell table:style-name="([^"]*)"[^>]*>(?:<text:p[^>]*>)?([^<]*)/gu)].map(
			match => `${match[1] ?? ""} ${match[2] ?? ""}`
		)

	it("keep what their cells look like that the editor does not show", async () => {
		const { xml } = await save(
			rows(looks("Image", "a", "1") + looks("Plain", "b", "2") + looks("Across", "c", "3")),
			LOOKS,
			command(0, SORT)
		)

		expect(cells(xml)).toEqual(["Across c", "Across 3", "Plain b", "Plain 2", "Image a", "Image 1"])
	})
	it("keep it where one stands in the place of another", async () => {
		const { xml } = await save(
			rows(looks("Image", "b", "1") + looks("Plain", "a", "2") + looks("Across", "d", "3") + looks("Plain", "c", "4")),
			LOOKS,
			command(0, { ...SORT, descending: false })
		)

		expect(cells(xml)).toEqual(["Plain a", "Plain 2", "Image b", "Image 1", "Plain c", "Plain 4", "Across d", "Across 3"])
	})
	it("keep it below a header row, one of them typed into", async () => {
		const { xml } = await save(
			rows(
				`<table:table-header-rows>${looks("Across", "z", "Nr")}</table:table-header-rows>` +
					looks("Image", "a", "1") +
					looks("Plain", "b", "2") +
					looks("Across", "c", "3")
			),
			LOOKS,
			type(3, 1, "9"),
			command(0, { ...SORT, header: true })
		)

		expect(cells(xml)).toEqual(["Across z", "Across Nr", "Across c", "Across 3", "Plain b", "Plain 2", "Image a", "Image 19"])
	})
	it("keep it moved by hand, and the values of their cells", async () => {
		const { xml } = await save(
			rows(looks("Image", "a", "1") + looks("Plain", "b", "2") + row("c", number("3"))),
			LOOKS + NUMBERS,
			e => {
				const { doc } = e.session.state
				const table = doc.child(0)

				e.session.dispatch(e.session.state.tr.replaceWith(1, table.nodeSize - 1, [table.child(2), table.child(1), table.child(0)]))
			}
		)

		expect(cells(xml).slice(-4)).toEqual(["Plain b", "Plain 2", "Image a", "Image 1"])
		expect(tagOf(xml, "3")).toContain('office:value-type="float" office:value="3"')
	})

	const keys = (...texts: string[]) => ({ count: texts.length, row: (k: number) => texts[k] ?? "", text: (k: number) => texts[k] ?? "" })
	const told = (partners: number[], was: string[], now: string[]): [number[], number[]] => {
		const found = movedRows(Int32Array.from(partners), keys(...was), keys(...now))

		return [[...found.partners], [...found.moved]]
	}

	it("are told by what they show, those retyped where they stand left there", () => {
		// In order only `b` and `d` keep a partner of their own, and `a` has that of `c`.
		expect(told([1, 2, 3, -1], ["a", "b", "c", "d"], ["b", "a", "d", "c"])).toEqual([
			[1, -1, 3, -1],
			[-1, 0, -1, 2]
		])
		expect(told([-1, 1], ["a", "b"], ["a", "x"])).toEqual([
			[-1, 1],
			[0, -1]
		])
		// Changed as well: the same in half its cells.
		expect(told([1, -1], ["a\u00011", "b\u00012"], ["b\u00012", "a\u00019"])).toEqual([
			[1, -1],
			[-1, 0]
		])
		// `x` was `a`: `a` below it is a copy.
		expect(told([0, 1, 2], ["a", "b", "c"], ["x", "b", "a"])).toEqual([
			[0, 1, 2],
			[-1, -1, -1]
		])
		// One typed into is as much like either: it leaves the row the other is to that one.
		expect(told([-1, 0, 1], ["b\u00011", "b\u00012"], ["a\u00010", "b\u00012x", "b\u00011"])).toEqual([
			[-1, -1, -1],
			[-1, 1, 0]
		])
		expect(told([-1, 1], ["b\u00012", "b\u00011"], ["b\u00011", "b\u00012x"])).toEqual([
			[-1, -1],
			[1, 0]
		])
		// A new row that shows nothing is none of them.
		expect(told([0, 1, 2], ["a", "b"], ["b", "", "a"])).toEqual([
			[-1, -1, -1],
			[1, -1, 0]
		])
		// One that shows nothing is any.
		expect(told([-1, 0], ["", "b"], ["", "b"])).toEqual([
			[-1, -1],
			[-1, 1]
		])
	})

	// Each row's texts, a cell's formula after its text.
	const formulas = (xml: string): string[] =>
		[...xml.matchAll(/<table:table-row.*?<\/table:table-row>/gsu)].map(([found]) =>
			[...found.matchAll(/<table:table-cell((?:[^>"]|"[^"]*")*?)(?:\/>|>(.*?)<\/table:table-cell>)/gsu)]
				.map(([, attributes = "", inner = ""]) => {
					const formula = /table:formula="ooow:([^"]*)"/u.exec(attributes)?.[1]

					return `${inner.replace(/<[^>]*>/gu, "")}${formula === undefined ? "" : ` ${formula.replaceAll("&lt;", "<").replaceAll("&gt;", ">")}`}`
				})
				.join(" | ")
		)
	const computed = (value: string, formula: string): string =>
		`<table:table-cell table:formula="ooow:${formula.replaceAll("<", "&lt;").replaceAll(">", "&gt;")}" office:value-type="float" office:value="${value}"><text:p>${value}</text:p></table:table-cell>`
	const plain = (value: string): string =>
		`<table:table-cell office:value-type="float" office:value="${value}"><text:p>${value}</text:p></table:table-cell>`
	const name = (text: string): string => `<table:table-cell office:value-type="string"><text:p>${text}</text:p></table:table-cell>`
	const hours = (...names: [string, number][]): string =>
		names
			.map(
				([text, count], k) =>
					`<table:table-row>${name(text)}${plain(`${count}`)}${computed(`${count * 20}`, `<B${k + 1}>*20`)}</table:table-row>`
			)
			.join("")
	const three = (inner: string): string =>
		`<table:table table:name="T"><table:table-column table:number-columns-repeated="3"/>${inner}</table:table><text:p>end</text:p>`
	const order =
		(...at: number[]) =>
		(e: Parameters<Parameters<typeof save>[2]>[0]): void => {
			const table = e.session.state.doc.child(0)

			e.session.dispatch(
				e.session.state.tr.replaceWith(
					1,
					table.nodeSize - 1,
					at.map(k => table.child(k))
				)
			)
		}

	it("take their formulas along, equal numbers among them", async () => {
		const { xml } = await save(
			three(hours(["Hugo", 7], ["Ben", 8], ["Anna", 6], ["Emil", 8], ["Cleo", 6])),
			"",
			command(0, { ...SORT, descending: false })
		)

		expect(formulas(xml)).toEqual([
			"Anna | 6 | 120 <B1>*20",
			"Ben | 8 | 160 <B2>*20",
			"Cleo | 6 | 120 <B3>*20",
			"Emil | 8 | 160 <B4>*20",
			"Hugo | 7 | 140 <B5>*20"
		])
	})
	it("take them along where a column came too", async () => {
		const { xml } = await save(
			three(hours(["Ben", 8], ["Anna", 6], ["Cleo", 6])),
			"",
			command(0, { type: "table.column.insertRight" }),
			command(0, { ...SORT, descending: false })
		)

		expect(formulas(xml)).toEqual(["Anna |  | 6 | 120 <C1>*20", "Ben |  | 8 | 160 <C2>*20", "Cleo |  | 6 | 120 <C3>*20"])
	})
	it("leave a sum the rows it adds, or its value where they no longer stand together", async () => {
		const body = three(
			`${hours(["Hugo", 6], ["Finn", 7], ["Cleo", 8], ["Dora", 6])}<table:table-row>${name("Total")}${computed("27", "sum <B1:B4>")}${computed("13", "sum <B2:B1>")}</table:table-row>`
		)
		const total = async (...at: number[]): Promise<string | undefined> =>
			formulas((await save(body, "", order(...at))).xml).find(text => text.startsWith("Total"))

		expect(await total(2, 3, 1, 0, 4)).toBe("Total | 27 sum <B1:B4> | 13 sum <B4:B3>")
		expect(await total(4, 2, 0, 3, 1)).toBe("Total | 27 sum <B2:B5> | 13")
		// The last one gone.
		expect(await total(2, 0, 1, 4)).toBe("Total | 27 sum <B1:B3> | 13 sum <B3:B2>")
		expect(await total(2, 3, 1, 4, 0)).toBe("Total | 27 | 13")
	})
	it("are found by the formulas naming them", () => {
		const places = (to: number[], count: number, added: number[] = []) =>
			rowPlaces({ partners: new Int32Array(count), moved: new Int32Array(count), to: Int32Array.from(to), added })
		const span = (to: number[], count: number, added?: number[]) => places(to, count, added).span?.(0, 2)

		expect(places([0, 1, 2], 4)).toEqual({ to: [0, 1, 2] })
		// Rows between others: more, fewer.
		expect(span([0, 2, 3], 4, [1])).toEqual([0, 3])
		expect(span([0, -1, 1], 2)).toEqual([0, 1])
		// One without a partner after the one before it.
		expect(places([1, -1, 3], 4, [2]).to).toEqual([1, 2, 3])
		// Moved among themselves, then apart from each other.
		expect(span([3, 1, 2, 0], 4)).toEqual([1, 3])
		expect(span([2, 0, 3, 1], 4)).toBeUndefined()
		// The missing one may be the new one outside, not one between.
		expect(span([3, -1, 2], 4, [0])).toBeUndefined()
		expect(span([3, -1, 1], 4, [2])).toEqual([1, 3])
		expect(span([-1, -1, -1], 0)).toBeUndefined()
		expect(places([1, 0], 2).span?.(0, 2)).toBeUndefined()
	})
})
