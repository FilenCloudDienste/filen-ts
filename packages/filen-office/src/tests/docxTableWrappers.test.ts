import type { Node } from "prosemirror-model"
import { TextSelection, Transaction } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { bytesSource, OpcPackage, SliceClock } from "@filen/office/core/opc"
import { encodeUtf8, parseXml } from "@filen/office/core/xml"
import { DocxDocBuilder, DocxEditorSession, docxSchema, findInStory, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import { DocxVerifyError, writerProof, type CheckInput } from "@filen/office/core/docx/write"
import { tableChecks } from "../core/docx/write/checks/tables"
import { openBytes } from "./docxEditFixtures"
import { buildDocx, p } from "./docxSynthetic"
import { editedLayout, pageDigest, savedDigest } from "./pagedFixtures"

// Tables whose rows or cells sit in row- or cell-level content controls (w:sdt, a repeating section and its
// items) or custom XML elements (CT_CustomXmlRow, CT_CustomXmlCell): rows and cells stay editable, and saving
// writes the wrappers around them again.

const nodes = docxSchema.nodes
const decoder = new TextDecoder()

function tc(text: string): string {
	return `<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>${p(text)}</w:tc>`
}

function tr(...cells: readonly string[]): string {
	return `<w:tr>${cells.join("")}</w:tr>`
}

function sdt(id: number, type: string, content: string): string {
	return `<w:sdt><w:sdtPr><w:id w:val="${String(id)}"/>${type}</w:sdtPr><w:sdtContent>${content}</w:sdtContent></w:sdt>`
}

function table(...rows: readonly string[]): string {
	return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>${rows.join("")}</w:tbl>`
}

const REPEATING = sdt(
	10,
	'<w15:repeatingSection/><w:alias w:val="Items"/>',
	sdt(11, "<w15:repeatingSectionItem/>", tr(tc("item one"), tc("1"))) +
		sdt(12, "<w15:repeatingSectionItem/>", tr(tc("item two"), tc("2")))
)
const CUSTOM_ROW = `<w:customXml w:element="total"><w:customXmlPr><w:attr w:name="kind" w:val="sum"/></w:customXmlPr>${tr(tc("total"), tc("3"))}</w:customXml>`
const CELL_CONTROL = tr(tc("plain"), sdt(13, "<w:richText/>", tc("cell control")))
const FORM = table(tr(tc("name"), tc("count")), REPEATING, CUSTOM_ROW, CELL_CONTROL)

function docx(body: string): Uint8Array {
	return buildDocx({ body: `${p("Before the table")}${body}${p("After the table")}` })
}

function firstTable(doc: Node): Node {
	let found: Node | undefined

	doc.descendants(node => {
		if (found !== undefined) return false
		if (node.type === nodes.table) found = node

		return found === undefined
	})

	if (found === undefined) throw new Error("No table")

	return found
}

function rowTexts(table: Node): string[] {
	const out: string[] = []

	table.forEach(row => out.push(row.textContent))

	return out
}

// Each row's wrappers, and those of its cells, as the depth of each (the source items differ per file).
function wrapperDepths(table: Node): string[] {
	const out: string[] = []

	table.forEach(row => {
		const cells: number[] = []

		row.forEach(cell => cells.push((cell.attrs["wrappers"] as readonly number[]).length))
		out.push(`${String((row.attrs["wrappers"] as readonly number[]).length)}:${cells.join(",")}`)
	})

	return out
}

function textPos(doc: Node, text: string): number {
	const match = findInStory(doc, text, { caseSensitive: true })[0]

	if (match === undefined) throw new Error(`No text ${text}`)

	return match.from
}

async function reopened(bytes: Uint8Array): Promise<Node> {
	const opened = await openBytes(bytes)

	if (opened.model.body === undefined) throw new Error("No body")

	return firstTable(new DocxDocBuilder(opened.context).build(opened.model.body).doc)
}

async function documentXml(bytes: Uint8Array): Promise<string> {
	return decoder.decode(await (await OpcPackage.open(bytesSource(bytes))).read("word/document.xml"))
}

// Runs `steps` on the body in a laid-out editor (proved by the writer), checks its pages against a fresh layout
// of the saved file, and returns the saved bytes.
// A step changing the document returns its transaction or command; one that only selects returns nothing.
async function edited(
	bytes: Uint8Array,
	steps: readonly ((session: DocxEditorSession) => Transaction | DocxEditorCommand | undefined)[]
): Promise<Uint8Array> {
	const layout = await editedLayout(bytes)

	expect(firstTable(layout.session.state.doc).type).toBe(nodes.table)

	for (const step of steps) {
		const change = step(layout.session)

		if (change instanceof Transaction) expect(await layout.edit(change)).toBe(true)
		else if (change !== undefined) expect(await layout.edit(session => session.execute(change)), change.type).toBe(true)
	}

	const saved = await layout.save()

	expect(pageDigest(layout.layout)).toEqual(await savedDigest(saved))

	return saved
}

function caretAt(text: string, offset = 0): (session: DocxEditorSession) => undefined {
	return session => {
		const doc = session.state.doc

		session.dispatch(session.state.tr.setSelection(TextSelection.create(doc, textPos(doc, text) + offset)))

		return undefined
	}
}

describe("tables with row- and cell-level wrappers", () => {
	it("builds rows and cells inside content controls and custom XML as an editable table the writer proves", async () => {
		const opened = await openBytes(docx(FORM))
		const proof = writerProof(opened.context)
		const session = new DocxEditorSession(opened.context, { proof })
		const doc = session.state.doc
		const tableNode = firstTable(doc)

		// Written back through the edit path, the table means what its source does.
		expect(proof.check(tableNode, session.story)).toBeUndefined()

		expect(rowTexts(tableNode)).toEqual(["namecount", "item one1", "item two2", "total3", "plaincell control"])
		expect(wrapperDepths(tableNode)).toEqual(["0:0,0", "2:0,0", "2:0,0", "1:0,0", "0:0,1"])

		const one = tableNode.child(1).attrs["wrappers"] as readonly number[]
		const two = tableNode.child(2).attrs["wrappers"] as readonly number[]

		// Both items in the one repeating section, each in its own item.
		expect(one[0]).toBe(two[0])
		expect(one[1]).not.toBe(two[1])
		// Find reaches their text.
		expect(findInStory(doc, "item two")).toHaveLength(1)
		expect(findInStory(doc, "cell control")).toHaveLength(1)
	})

	it("saves text typed in wrapped rows and cells with every wrapper around them", async () => {
		const saved = await edited(docx(FORM), [
			caretAt("item two", 8),
			session => session.state.tr.insertText(" edited"),
			caretAt("cell control", 12),
			session => session.state.tr.insertText("!")
		])
		const xml = await documentXml(saved)
		const back = await reopened(saved)

		expect(rowTexts(back)).toEqual(["namecount", "item one1", "item two edited2", "total3", "plaincell control!"])
		expect(wrapperDepths(back)).toEqual(["0:0,0", "2:0,0", "2:0,0", "1:0,0", "0:0,1"])
		// The section and both items keep their ids; the custom XML row its properties.
		expect(xml.match(/<w:id w:val="1[0-3]"\/>/g)).toEqual([
			'<w:id w:val="10"/>',
			'<w:id w:val="11"/>',
			'<w:id w:val="12"/>',
			'<w:id w:val="13"/>'
		])
		expect(xml).toContain('<w:customXml w:element="total"><w:customXmlPr><w:attr w:name="kind" w:val="sum"/></w:customXmlPr><w:tr>')
		expect(xml).toMatch(/<w15:repeatingSectionItem\/><\/w:sdtPr><w:sdtContent><w:tr>/)
	})

	it("inserts a row inside the wrappers of the row it is modelled on and deletes wrapped rows", async () => {
		const saved = await edited(docx(FORM), [caretAt("item one"), () => ({ type: "table.row.insertBelow" })])
		const back = await reopened(saved)

		expect(rowTexts(back)).toEqual(["namecount", "item one1", "", "item two2", "total3", "plaincell control"])
		expect(wrapperDepths(back)).toEqual(["0:0,0", "2:0,0", "2:0,0", "2:0,0", "1:0,0", "0:0,1"])

		// The new row joined the first item: the section still holds two items.
		const xml = await documentXml(saved)

		expect(xml.match(/<w15:repeatingSectionItem\/>/g)).toHaveLength(2)
		expect(xml.match(/<w15:repeatingSection\/>/g)).toHaveLength(1)

		const deleted = await edited(docx(FORM), [caretAt("item two"), () => ({ type: "table.row.delete" })])
		const after = await reopened(deleted)
		const deletedXml = await documentXml(deleted)

		expect(rowTexts(after)).toEqual(["namecount", "item one1", "total3", "plaincell control"])
		// The item around the deleted row goes with it; the section stays.
		expect(deletedXml.match(/<w15:repeatingSectionItem\/>/g)).toHaveLength(1)
		expect(deletedXml).not.toContain('<w:id w:val="12"/>')
		expect(deletedXml).toContain('<w:id w:val="10"/>')
	})

	it("drops a control's id when its rows are no longer together", async () => {
		const rows = sdt(20, "<w:richText/>", tr(tc("first"), tc("a")) + tr(tc("second"), tc("b")))
		const saved = await edited(docx(table(rows, tr(tc("last"), tc("c")))), [
			caretAt("last"),
			// The unwrapped last row moved between the two wrapped ones.
			session => {
				const doc = session.state.doc
				const tableNode = firstTable(doc)
				let tablePos = -1

				doc.descendants((node, pos) => {
					if (node === tableNode) tablePos = pos

					return tablePos < 0
				})

				const last = tableNode.child(2)
				const second = tableNode.child(1)
				const secondPos = tablePos + 1 + tableNode.child(0).nodeSize
				const tr = session.state.tr

				tr.delete(secondPos + second.nodeSize, secondPos + second.nodeSize + last.nodeSize)
				tr.insert(secondPos, last)

				return tr
			}
		])
		const xml = await documentXml(saved)

		expect(rowTexts(await reopened(saved))).toEqual(["firsta", "lastc", "secondb"])
		expect(xml.match(/<w:richText\/>/g)).toHaveLength(2)
		expect(xml.match(/<w:id w:val="20"\/>/g)).toHaveLength(1)
	})

	it("keeps a vertical merge running into wrapped rows", async () => {
		const merged = (text: string, vMerge: string): string =>
			`<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/>${vMerge}</w:tcPr>${p(text)}</w:tc>`
		const source = table(
			tr(merged("merged", '<w:vMerge w:val="restart"/>'), tc("top")),
			sdt(40, "<w:richText/>", tr(merged("", "<w:vMerge/>"), tc("inside"))),
			`<w:customXml w:element="row">${tr(merged("", "<w:vMerge/>"), tc("custom"))}</w:customXml>`
		)
		const saved = await edited(docx(source), [caretAt("inside", 6), session => session.state.tr.insertText(" typed")])
		const back = await reopened(saved)

		expect(rowTexts(back)).toEqual(["mergedtop", "inside typed", "custom"])
		expect(back.child(1).child(0).attrs["vMerge"]).toBe("continue")
		expect(back.child(2).child(0).attrs["vMerge"]).toBe("continue")
		expect(wrapperDepths(back)).toEqual(["0:0,0", "1:0,0", "1:0,0"])
	})

	it("locks a table whose markers sit next to a wrapper, or whose wrapper is locked", async () => {
		const marker = '<w:bookmarkStart w:id="1" w:name="b"/><w:bookmarkEnd w:id="1"/>'
		const outside = table(tr(tc("a"), tc("b")), marker + sdt(30, "<w:richText/>", tr(tc("c"), tc("d"))))
		const inside = table(sdt(31, "<w:richText/>", tr(tc("c"), tc("d")) + marker))
		const locked = table(sdt(32, '<w:lock w:val="sdtLocked"/><w:richText/>', tr(tc("c"), tc("d"))))
		const fine = table(sdt(33, "<w:richText/>", marker + tr(tc("c"), tc("d"))))
		const opened = await openBytes(docx(outside + p("") + inside + p("") + locked + p("") + fine))

		if (opened.model.body === undefined) throw new Error("No body")

		const doc = new DocxDocBuilder(opened.context).build(opened.model.body).doc
		const blocks: { type: string; reason?: unknown }[] = []

		doc.forEach(child => {
			if (child.type === nodes.paragraph) return

			blocks.push(
				child.type === nodes.locked_block ? { type: child.type.name, reason: child.attrs["reason"] } : { type: child.type.name }
			)
		})

		expect(blocks).toEqual([
			{ type: "locked_block", reason: "tableStructure" },
			{ type: "locked_block", reason: "tableStructure" },
			{ type: "locked_block", reason: "contentLocked" },
			{ type: "table" }
		])
	})

	it("locks a table whose wrapper allows no free edits of its rows, cells or content", async () => {
		const binding = '<w:dataBinding w:xpath="/root/a" w:storeItemID="{00000000-0000-0000-0000-000000000001}"/>'
		const richBinding = '<w15:dataBinding w:xpath="/root/items" w:storeItemID="{00000000-0000-0000-0000-000000000001}"/>'
		const items =
			sdt(61, "<w15:repeatingSectionItem/>", tr(tc("one"), tc("1"))) + sdt(62, "<w15:repeatingSectionItem/>", tr(tc("two"), tc("2")))
		const cases: readonly [string, unknown][] = [
			// A group allows edits only inside the controls nested in it.
			[table(sdt(60, "<w:group/>", tr(tc("c"), tc("d")))), "tableStructure"],
			[table(tr(tc("c"), sdt(63, "<w14:checkbox/>", tc("d")))), "tableStructure"],
			[table(sdt(64, "<w15:repeatingSection><w15:doNotAllowInsertDeleteSection/></w15:repeatingSection>", items)), "tableStructure"],
			[table(sdt(65, `<w15:repeatingSection/>${richBinding}`, items)), "tableStructure"],
			[table(sdt(66, `${binding}<w:text/>`, tr(tc("c"), tc("d")))), "tableStructure"],
			// An item outside any repeating section.
			[table(sdt(67, "<w15:repeatingSectionItem/>", tr(tc("c"), tc("d")))), "tableStructure"],
			// Placeholder text: typing into it would keep w:showingPlcHdr around the typed text.
			[
				table(
					sdt(69, '<w:placeholder><w:docPart w:val="X"/></w:placeholder><w:showingPlcHdr/><w:richText/>', tr(tc("c"), tc("d")))
				),
				"tableStructure"
			],
			[table(tr(tc("c"), sdt(70, "<w:showingPlcHdr/><w:richText/>", tc("d")))), "tableStructure"],
			// A temporary control goes once its content is edited.
			[table(sdt(71, "<w:temporary/><w:richText/>", tr(tc("c"), tc("d")))), "tableStructure"],
			[table(tr(tc("c"), sdt(72, "<w:temporary/><w:richText/>", tc("d")))), "tableStructure"],
			// Plain text keeps its content to one unformatted line; a date or combo box value follows its text.
			[table(sdt(73, "<w:text/>", tr(tc("c"), tc("d")))), "tableStructure"],
			[table(tr(tc("c"), sdt(74, '<w:text w:multiLine="1"/>', tc("d")))), "tableStructure"],
			[
				table(
					sdt(
						75,
						'<w:date w:fullDate="2024-01-01T00:00:00Z"><w:dateFormat w:val="M/d/yyyy"/></w:date>',
						tr(tc("c"), tc("1/1/2024"))
					)
				),
				"tableStructure"
			],
			[table(tr(tc("c"), sdt(76, '<w:date w:fullDate="2024-01-01T00:00:00Z"/>', tc("1/1/2024")))), "tableStructure"],
			[table(sdt(77, '<w:comboBox w:lastValue="d"><w:listItem w:value="d"/></w:comboBox>', tr(tc("c"), tc("d")))), "tableStructure"],
			[table(tr(tc("c"), sdt(78, '<w:comboBox><w:listItem w:value="d"/></w:comboBox>', tc("d")))), "tableStructure"],
			[table(sdt(68, "<w15:repeatingSection/>", items)), undefined]
		]
		const opened = await openBytes(docx(cases.map(([body]) => body).join(p(""))))

		if (opened.model.body === undefined) throw new Error("No body")

		const doc = new DocxDocBuilder(opened.context).build(opened.model.body).doc
		const reasons: unknown[] = []

		doc.forEach(child => {
			if (child.type === nodes.paragraph) return

			reasons.push(child.type === nodes.locked_block ? child.attrs["reason"] : undefined)
		})

		expect(reasons).toEqual(cases.map(([, reason]) => reason))
		// Find does not reach into a locked table's text.
		expect(findInStory(doc, "c")).toHaveLength(0)
	})

	it("leaves wrappers out of a pasted copy of wrapped rows", async () => {
		const saved = await edited(docx(FORM), [
			session => {
				const doc = session.state.doc
				const from = textPos(doc, "item one")
				const to = textPos(doc, "item two") + "item two".length

				session.dispatch(session.state.tr.setSelection(TextSelection.create(doc, from, to)))

				return undefined
			},
			session => {
				const slice = session.state.selection.content()
				const end = textPos(session.state.doc, "After the table") + "After the table".length

				return session.state.tr.setSelection(TextSelection.create(session.state.doc, end)).replaceSelection(slice)
			}
		])
		const xml = await documentXml(saved)

		expect(xml.match(/item one/g)).toHaveLength(2)
		// The section and its items once: in the source table only.
		expect(xml.match(/<w15:repeatingSection\/>/g)).toHaveLength(1)
		expect(xml.match(/<w15:repeatingSectionItem\/>/g)).toHaveLength(2)
	})

	it("checks every row of a wrapped section too long to spread into one call", async () => {
		const opened = await openBytes(docx(table(tr(tc("a"), tc("b")))))
		const part = opened.model.parts[opened.model.body?.part ?? 0]
		const source = await documentXml(docx(table(tr(tc("a"), tc("b")))))
		const tableStart = source.indexOf("<w:tbl>")
		const tableEnd = source.indexOf("</w:tbl>") + "</w:tbl>".length
		const row = "<w:tr><w:tc><w:p/></w:tc><w:tc><w:p/></w:tc></w:tr>"
		// A merge continuing under no merge as the last wrapped row: refused only when that row is reached.
		const orphan = "<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc><w:tc><w:p/></w:tc></w:tr>"
		const run = async (last: string): Promise<unknown> => {
			const rows = `${row.repeat(150_000)}${last}`
			const written = `${source.slice(0, tableStart)}${table(tr(tc("a"), tc("b")), sdt(50, "<w:richText/>", rows))}${source.slice(tableEnd)}`
			const clock = new SliceClock({ sliceMs: 0, now: () => 0, pause: () => Promise.resolve() })
			const input = { original: opened.pkg, changes: { stories: [] }, clock } as unknown as CheckInput

			try {
				await tableChecks[0]?.part?.(input, {
					name: "word/document.xml",
					part,
					document: parseXml(encodeUtf8(written)),
					skeleton: false
				})

				return undefined
			} catch (error) {
				return error instanceof DocxVerifyError ? error.message : error
			}
		}

		expect(await run(row)).toBeUndefined()
		expect(await run(orphan)).toBe("word/document.xml: a vertical merge continues under no merge")
	}, 60_000)
})
