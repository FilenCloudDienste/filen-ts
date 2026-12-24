import { inflateRawSync } from "node:zlib"
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { saveDocx } from "../core/docx/write/index"
import { PackageWriter } from "../core/pptx/write/parts"
import type { SlideRef, TextBody } from "../core/presentation/model"
import type { SheetCommand } from "../core/sheet/protocol"
import { parseXml, utf8Declared, utf8Named, utf8Part } from "../core/xml/index"
import { review } from "../dom/presentation/engine/review"
import { inThreadSheetHost, type SheetHostOptions } from "../dom/sheet/host"
import { buildDocx, p } from "./docxSynthetic"
import { driveSession } from "./odpWriteDrive"
import { odsBytes, table } from "./odsFixtures"
import { odtBytes } from "./odtFixtures"
import { editOdt, paragraphAt, saveOdt } from "./odtWriteFixtures"
import { pagedEditor } from "./pagedFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { opcOf } from "./pptxWriteFixtures"
import { IMMEDIATE, SML, buildFixture, cells, changeOf, firstTile, openFixture, savedBytes } from "./sheetSessionFixtures"
import { TYPES, relationship } from "./xlsxRefsFixtures"

// A part an edit rewrites is UTF-8 whatever the source's declaration named: every writer's output says so. A part no
// edit touches keeps its bytes.

type Encode = (text: string) => Uint8Array

const DECLARATION = /^\s*<\?xml[^>]*\?>\s*/u

function utf16(littleEndian: boolean): Encode {
	return text => {
		const units = `\ufeff<?xml version="1.0" encoding="UTF-16" standalone="yes"?>\n${text.replace(DECLARATION, "")}`
		const out = new Uint8Array(units.length * 2)
		const view = new DataView(out.buffer)

		for (let k = 0; k < units.length; k++) view.setUint16(k * 2, units.charCodeAt(k), littleEndian)

		return out
	}
}

const named =
	(name: string): Encode =>
	text =>
		strToU8(`<?xml version='1.0' encoding='${name}'?>\n${text.replace(DECLARATION, "")}`)

const ASCII: readonly (readonly [string, Encode])[] = [
	["ASCII", named("ASCII")],
	["us-ascii", named("us-ascii")]
]
const ALL: readonly (readonly [string, Encode])[] = [...ASCII, ["UTF-16LE", utf16(true)], ["UTF-16BE", utf16(false)]]

function encoded(zip: Uint8Array, names: readonly string[], encode: Encode): Uint8Array {
	const files = unzipSync(zip)

	for (const name of names) files[name] = encode(strFromU8(files[name] as Uint8Array)).slice()

	return zipSync(files)
}

// The part as a parser that trusts its declaration reads it.
function declaredText(zip: Uint8Array | undefined, name: string): string {
	const bytes = unzipSync(zip as Uint8Array)[name] as Uint8Array
	const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)

	expect(/^<\?xml\s[^>]*?encoding\s*=\s*["']([^"']*)["'][^>]*\?>/u.exec(text)?.[1]).toBe("UTF-8")
	expect(text.charCodeAt(0)).toBe(60)

	return text
}

const typed = (text: string): TextBody => ({ bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text, rPr: {} }] }] })

describe.each(ALL)("a part declared %s, edited and saved as UTF-8", (_, encode) => {
	it("DOCX: the document and its settings", async () => {
		const names = ["word/document.xml", "word/settings.xml"]
		const source = encoded(buildDocx({ body: p("one two"), settings: '<w:zoom w:percent="100"/>' }), names, encode)
		const opened = await pagedEditor(source)

		opened.context.identity.author = "A"
		opened.context.review.tracking = true
		opened.context.review.persist = true

		const session = opened.editor.session

		session.dispatch(session.state.tr.insertText("Café “x” ", 1))

		const saved = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })

		expect(saved.changedParts).toEqual(expect.arrayContaining(names))
		expect(declaredText(saved.bytes, "word/document.xml")).toContain("Café “x” ")
		expect(declaredText(saved.bytes, "word/settings.xml")).toContain("trackRevisions")
	})

	it("PPTX: a slide", async () => {
		const name = "ppt/slides/slide1.xml"
		const source = encoded(
			buildPptx({ slides: [{ shapes: sp(2, "T", undefined, xfrm(100000, 100000, 3000000, 1000000), body(para("hello"))) }] }),
			[name],
			encode
		)
		const d = await driveSession(source, "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const id = d.session.deck.nodes.get(slide)?.shapes[0]?.id as number

		expect((await d.command({ family: "text", kind: "setText", target: { slide, id }, body: typed("Café ☃") })).ok).toBe(true)

		const saved = await d.save()

		expect(declaredText(saved.bytes, name)).toContain("Café ☃")
	})

	it("XLSX: shared strings, a sheet and the workbook", async () => {
		const names = ["xl/sharedStrings.xml", "xl/worksheets/sheet1.xml", "xl/workbook.xml"]
		const fixture = buildFixture({
			sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData>' }],
			sharedStrings: `<sst xmlns="${SML}" count="1" uniqueCount="1"><si><t>hello</t></si></sst>`
		})
		const { session, info } = await openFixture(encoded(fixture, names, encode))
		const sheet = info.sheets[0]?.id ?? 0

		await firstTile(session, sheet)
		await session.intent()

		expect((await session.command({ type: "cells.set", sheet, cells: cells([[1, 0, "Café"]]) })).ok).toBe(true)
		expect((await session.command({ type: "sheet.rename", sheet, name: "Größe" })).ok).toBe(true)

		const saved = await savedBytes(session)

		expect(declaredText(saved, "xl/sharedStrings.xml")).toMatch(/<sst [^>]*>.*<t>hello<\/t>.*<t[^>]*>Café<\/t>.*<\/sst>/su)
		expect(declaredText(saved, "xl/worksheets/sheet1.xml")).toContain('<row r="2">')
		expect(declaredText(saved, "xl/workbook.xml")).toContain('<sheet name="Größe"')
	})
})

// An inflater that gives output before it has any, as fflate does for stored blocks.
async function* emptyFirst(input: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
	const chunks: Uint8Array[] = []

	for await (const chunk of input) chunks.push(chunk.slice())

	yield new Uint8Array(0)
	yield new Uint8Array(inflateRawSync(Buffer.concat(chunks)))
}

describe.each(ASCII)("an OpenDocument part declared %s, edited and saved as UTF-8", (_, encode) => {
	it("ODT: content.xml", async () => {
		const editing = await editOdt(encoded(odtBytes({ body: "<text:p>one two</text:p>" }), ["content.xml"], encode))

		editing.session.dispatch(editing.session.state.tr.insertText("Café ", paragraphAt(editing, 0) + 1))

		expect(declaredText((await saveOdt(editing)).bytes, "content.xml")).toContain("Café ")
	})

	it.each([
		["", {}],
		[", its first pieces empty", { inflate: emptyFirst }]
	])("ODS: content.xml%s", async (_title, options: SheetHostOptions) => {
		const row = '<table:table-row><table:table-cell office:value-type="string"><text:p>a</text:p></table:table-cell></table:table-row>'
		const host = inThreadSheetHost(options)
		const opened = await host.open(
			encoded(odsBytes({ body: table("One", row) }), ["content.xml"], encode),
			{ kind: "ods", slicing: IMMEDIATE, settings: { clock: () => 0, author: "Test" } },
			() => undefined
		)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		await opened.session.intent()

		const command: SheetCommand = {
			type: "cells.set",
			sheet: opened.info.sheets[0]?.id ?? 0,
			cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(1), inputs: ["Café"] }
		}

		expect((await opened.session.command(command)).ok).toBe(true)

		const saved = await opened.session.save()

		if (!saved.ok) throw new Error(saved.message)

		expect(declaredText(saved.bytes, "content.xml")).toContain("Café")
	})
})

describe("a part declared us-ascii", () => {
	it("holding character references an edit writes as text", async () => {
		const name = "word/document.xml"
		const source = encoded(buildDocx({ body: "<w:p><w:r><w:t>Caf&#233; one</w:t></w:r></w:p>" }), [name], named("us-ascii"))
		const opened = await pagedEditor(source)
		const session = opened.editor.session

		session.dispatch(session.state.tr.insertText("x ", 1))

		const saved = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })

		expect(declaredText(saved.bytes, name)).toContain("x Café one")
	})

	it("left as it is by an edit elsewhere", async () => {
		const name = "word/settings.xml"
		const source = encoded(buildDocx({ body: p("one"), settings: '<w:zoom w:percent="100"/>' }), [name], named("us-ascii"))
		const opened = await pagedEditor(source)
		const session = opened.editor.session

		session.dispatch(session.state.tr.insertText("é", 1))

		const saved = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })

		expect(saved.changedParts).toEqual(["word/document.xml"])
		expect(unzipSync(saved.bytes as Uint8Array)[name]).toEqual(unzipSync(source)[name])
	})
})

const inline = (ref: string, text: string): string => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`

// The parts of a zip as text, one character per byte.
const stored = (zip: Uint8Array): Record<string, string> =>
	Object.fromEntries(Object.entries(unzipSync(zip)).map(([name, bytes]) => [name, strFromU8(bytes, true)]))

const UTF8 = ["UTF-8", named("UTF-8")] as const

describe.each([UTF8, ...ALL])("an edit that leaves a part declared %s as it was", (_, encode) => {
	it("XLSX: undone, keeps the sheet and the package's preview", async () => {
		const name = "xl/worksheets/sheet1.xml"
		const preview = "docProps/thumbnail.wmf"
		const type = "http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail"
		const source = encoded(
			buildFixture({
				sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>' }],
				parts: { [preview]: { text: "picture", type: "image/x-wmf" } },
				packageRelationships: `<Relationship Id="rIdT" Type="${type}" Target="${preview}"/>`
			}),
			[name],
			encode
		)
		const { session, info } = await openFixture(source)
		const sheet = info.sheets[0]?.id ?? 0

		await firstTile(session, sheet)
		await session.intent()

		expect((await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "5"]]) })).ok).toBe(true)
		expect((await session.undo()).ok).toBe(true)
		expect(stored(await savedBytes(session))).toEqual(stored(source))
	})

	it("XLSX: a table's own style, filter and sort state again are no change", async () => {
		const name = "xl/tables/table1.xml"
		const rows = ["Name", "a", "b"].map((text, k) => `<row r="${String(k + 1)}">${inline(`A${String(k + 1)}`, text)}</row>`)
		const source = encoded(
			buildFixture({
				sheets: [
					{
						name: "One",
						body: `<sheetData>${rows.join("")}</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts>`,
						rels: relationship("rId1", "table", "../tables/table1.xml")
					}
				],
				parts: {
					[name]: {
						type: TYPES.table,
						text:
							`<table xmlns="${SML}" id="1" name="T" displayName="T" ref="A1:A3"><autoFilter ref="A1:A3"/>` +
							'<sortState ref="A2:A3"><sortCondition ref="A2:A3"/></sortState>' +
							'<tableColumns count="1"><tableColumn id="1" name="Name"/></tableColumns>' +
							'<tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/></table>'
					}
				}
			}),
			[name],
			encode
		)
		const { session, info } = await openFixture(source)
		const sheet = info.sheets[0]?.id ?? 0

		await firstTile(session, sheet)
		await session.intent()

		const range = { startRow: 1, endRow: 2, startCol: 0, endCol: 0 }
		const commands: SheetCommand[] = [
			{ type: "table.style", sheet, row: 1, col: 0, style: "TableStyleMedium2" },
			{ type: "filter.reapply", sheet, row: 0, col: 0 },
			{
				type: "sort.apply",
				sheet,
				range,
				orientation: "rows",
				header: false,
				caseSensitive: false,
				keys: [{ index: 0, descending: false }]
			}
		]

		for (const command of commands)
			expect(changeOf(await session.command(command)).state, command.type).toMatchObject({ canUndo: false, dirty: false })
	})
})

describe.each([UTF8, ...ASCII])("a slide declared %s written with nothing changed", (_, encode) => {
	it("PPTX: stays a copy", async () => {
		const name = "ppt/slides/slide1.xml"
		const opc = await opcOf(encoded(buildPptx({ slides: [{ shapes: sp(2, "T", undefined) }] }), [name], encode))
		const edited = new PackageWriter(opc, await opc.contentTypes())
		const document = await edited.loadDocument(name)
		const root = document.documentElement()

		edited.editor(name).replace(root, document.raw(root))

		expect((await edited.changes()).changes.replace ?? []).toEqual([])

		const replaced = new PackageWriter(opc, await opc.contentTypes())

		replaced.replace(name, (await opc.read(name)).slice())

		expect((await replaced.changes()).changes.replace ?? []).toEqual([])
	})
})

describe("the encoding a UTF-8 part names", () => {
	const text = (bytes: Uint8Array): string => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)

	it("is UTF-8 in as many bytes where it was ASCII or UTF-16, in a copy", () => {
		for (const [source, expected] of [
			["<?xml version='1.0' encoding='us-ascii'?><a/>", "<?xml version='1.0' encoding='UTF-8'   ?><a/>"],
			['<?xml version="1.0" encoding="ASCII" standalone="yes"?><a/>', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a/>'],
			['\ufeff<?xml version="1.0" encoding = "utf-16"?><a/>', '\ufeff<?xml version="1.0" encoding = "UTF-8" ?><a/>']
		] as const) {
			const bytes = strToU8(source)

			expect(text(utf8Named(bytes))).toBe(expected)
			expect(text(parseXml(bytes).bytes)).toBe(expected)
			expect(text(bytes)).toBe(source)
		}
	})

	it("is found by its bytes behind ones that are not UTF-8", () => {
		for (const invalid of [1, 2, 4, 40]) {
			const bytes = strToU8(`<?xml version="1.0" ${"~".repeat(invalid)} encoding="us-ascii"?><r>${"text ".repeat(30)}</r>`)

			for (let k = 0; k < bytes.length; k++) if (bytes[k] === 0x7e) bytes[k] = 0xe9

			const xml = parseXml(bytes)

			expect(xml.textContent(xml.documentElement())).toBe("text ".repeat(30))
			expect(strFromU8(xml.bytes, true)).toBe(strFromU8(bytes, true).replace('"us-ascii"', '"UTF-8"   '))
		}
	})

	it("stays where nothing contradicts it, without a copy", () => {
		for (const source of [
			'<?xml version="1.0" encoding="UTF-8"?><a/>',
			'<?xml version="1.0" encoding="ISO-8859-1"?><a/>',
			'<?xml version="1.0" encoding="windows-1252"?><a/>',
			'<?xml version="1.0"?><a encoding="ascii"/>',
			'<a encoding="ascii"/>',
			"<?xml"
		]) {
			const bytes = strToU8(source)

			expect(utf8Named(bytes)).toBe(bytes)
			expect(utf8Part(bytes)).toBe(bytes)
			expect(utf8Declared(bytes)).toBe(bytes)
		}
	})
})
