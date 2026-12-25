import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { bytesSource, OpcPackage } from "@filen/office/core/opc"
import { saveDocx } from "@filen/office/core/docx/write"
import { crossReferenceTarget } from "../dom/docx/links"
import { dateTimeResult, fieldTokens, parseFieldCode } from "../core/docx/fields/code"
import { fieldCodeType } from "../core/docx/fields/evaluate"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

const NOON = new Date(2026, 11, 23, 12)

function field(code: string, stored: string): string {
	return (
		`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r>` +
		`<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>${stored}</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`
	)
}

function results(editor: Awaited<ReturnType<typeof pagedEditor>>["editor"]): string[] {
	const out: string[] = []

	editor.session.state.doc.descendants(node => {
		if (node.type.name === "field") out.push(node.attrs["result"] as string)
	})

	return out
}

describe("field codes with switches written without a space", () => {
	it("ends a word at a switch", () => {
		expect(parseFieldCode(" REF Fig1\\h ")).toEqual({ type: "REF", args: ["Fig1"], switches: [{ name: "h", arg: undefined }] })
		expect(parseFieldCode(" SEQ Figure\\* ARABIC ")).toEqual({
			type: "SEQ",
			args: ["Figure"],
			switches: [{ name: "*", arg: "ARABIC" }]
		})
		expect(parseFieldCode(' DATE\\@"d MMMM yyyy" ')).toEqual({
			type: "DATE",
			args: [],
			switches: [{ name: "@", arg: "d MMMM yyyy" }]
		})
		expect(dateTimeResult(parseFieldCode(' DATE\\@"d MMMM yyyy" '), NOON, undefined, undefined)).toBe("23 December 2026")
		expect(crossReferenceTarget(" REF Fig1\\h ")).toMatchObject({ kind: "internal", anchor: "Fig1" })
	})

	it("keeps doubled backslashes in a word and quotes in the words after the first", () => {
		expect(parseFieldCode(" INCLUDETEXT C:\\\\dir\\\\file.docx \\! ")).toEqual({
			type: "INCLUDETEXT",
			args: ["C:\\\\dir\\\\file.docx"],
			switches: [{ name: "!", arg: undefined }]
		})
		expect(fieldTokens(' IF Status="Paid" "yes" "no" ').map(token => token.value)).toEqual(["IF", 'Status="Paid"', "yes", "no"])
	})

	it("reads the same type as the document's own reader", () => {
		for (const code of [' SEQ"Figure" ', " PAGE\\* roman ", ' DATE\\@"d" ', " =2*3\\# 0.00 ", " REF\\\\x "])
			expect(parseFieldCode(code).type).toBe(fieldCodeType(code))

		expect(parseFieldCode(' SEQ"Figure" ').args).toEqual(["Figure"])
	})

	it("reads a code ending in a lone backslash", () => {
		expect(fieldTokens(" REF Fig1\\").map(token => token.value)).toEqual(["REF", "Fig1", "\\"])
		expect(fieldTokens("\\")).toHaveLength(1)
		expect(fieldTokens("REF\\").map(token => token.value)).toEqual(["REF", "\\"])
		expect(fieldTokens(" REF a\\\\\\").map(token => token.value)).toEqual(["REF", "a\\\\", "\\"])
	})

	it("updates references and numbers sequences as with a space", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					'<w:p><w:bookmarkStart w:id="1" w:name="Fig1"/><w:r><w:t>Figure 1</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>' +
					`<w:p>${field("REF Fig1\\h", "Figure 1")}${field("PAGEREF Fig1\\h", "1")}</w:p>` +
					`<w:p>${field("SEQ Tab \\* roman", "i")}${field("SEQ Tab\\* roman", "ii")}${field("SEQ Tab \\* roman", "iii")}</w:p>`
			})
		)

		await settleAll(editor)
		expect(await editor.execute({ type: "field.updateAll" })).toBe(true)
		expect(results(editor)).toEqual(["Figure 1", "1", "i", "ii", "iii"])
	})

	it.each(['DATE\\@"d MMMM yyyy"', "PAGE\\* roman", "=2*3\\# 0.00", 'SEQ"Figure"'])("inserts and saves { %s }", async instruction => {
		const opened = await pagedEditor(buildDocx({ body: p("At ") }))
		const session = opened.editor.session

		opened.context.identity.now = () => NOON.getTime()
		await settleAll(opened.editor)
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 4)))
		expect(await opened.editor.execute({ type: "insert.field", instruction })).toBe(true)
		await settleAll(opened.editor)

		const saved = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })
		const pkg = await OpcPackage.open(bytesSource(saved.bytes as Uint8Array))
		const xml = new TextDecoder().decode(await pkg.read("word/document.xml"))

		expect(xml).toContain(` ${instruction} </w:instrText>`)
	})
})
