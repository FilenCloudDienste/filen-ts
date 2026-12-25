import { describe, expect, it, vi } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { decodeUtf8, parseXml } from "@filen/office/core/xml"
import { selectEquation } from "@filen/office/core/docx/edit"
import { translateOdt } from "../core/odt/index"
import { OdfPackage } from "../core/odf/index"
import { OdtWriteRefusal } from "../core/odt/write/writer"
import { mathmlContent, mathmlFormula } from "../core/math/mathml"
import { writeOmml } from "../core/math/ommlWriter"
import { odtBytes, partText, translated, type OdtParts } from "./odtFixtures"
import { editOdt, saveOdt, zipPartText } from "./odtWriteFixtures"
import { paragraphs } from "./rtfWriteFixtures"

// LibreOffice Math objects in a text document (ODF 1.3 Part 3 §16: "Object N/content.xml" holding a MathML math
// element) read as Office Math equations; an edit around one writes the source's frame back unchanged.

const MATHML =
	'<?xml version="1.0" encoding="UTF-8"?><math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><semantics><mrow><mfrac><mi>a</mi><mi>b</mi></mfrac><mo>+</mo><msqrt><mi>x</mi></msqrt></mrow><annotation encoding="StarMath 5.0">{a} over {b} + sqrt {x}</annotation></semantics></math>'
const SETTINGS =
	'<?xml version="1.0" encoding="UTF-8"?><office:document-settings xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0"><office:settings><config:config-item-set config:name="ooo:configuration-settings"><config:config-item config:name="BaseFontHeight" config:type="short">14</config:config-item></config:config-item-set></office:settings></office:document-settings>'
const MANIFEST =
	'<manifest:file-entry manifest:full-path="Object 1/" manifest:media-type="application/vnd.oasis.opendocument.formula"/><manifest:file-entry manifest:full-path="Object 1/content.xml" manifest:media-type="text/xml"/><manifest:file-entry manifest:full-path="Object 1/settings.xml" manifest:media-type="text/xml"/>'
const FRAME = (anchor: string): string =>
	`<draw:frame draw:name="Object1" text:anchor-type="${anchor}" svg:width="1.2cm" svg:height="0.8cm"><draw:object xlink:href="./Object 1" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/><draw:image xlink:href="./ObjectReplacements/Object 1"/></draw:frame>`
const PNG_REPLACEMENT = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0
])
const encoder = new TextEncoder()

function parts(body: string, content = MATHML, automatic?: string): OdtParts {
	return {
		body,
		...(automatic === undefined ? {} : { automatic }),
		extra: [
			{ name: "Object 1/content.xml", data: encoder.encode(content) },
			{ name: "Object 1/settings.xml", data: encoder.encode(SETTINGS) },
			{ name: "ObjectReplacements/Object 1", data: PNG_REPLACEMENT }
		],
		manifestExtra: MANIFEST
	}
}

describe("a formula object in a text document", () => {
	it("is an inline equation at its settings' base size, not its replacement picture", async () => {
		const translation = await translated(parts(`<text:p>Sum ${FRAME("as-char")} here</text:p>`))
		const xml = partText(translation, "word/document.xml")

		expect(xml).toContain('<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">')
		expect(xml).toContain("<m:f>")
		expect(xml).toContain("<m:rad>")
		// BaseFontHeight 14 pt: 28 half-points on every run.
		expect(xml).toContain('<m:r><w:rPr><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr><m:t>a</m:t></m:r>')
		expect(xml).not.toContain("<pic:pic>")
		// Text after the equation keeps its leading space.
		expect(xml).toMatch(/<\/m:oMath><w:r>.*<w:t xml:space="preserve"> here<\/w:t>/u)
		expect(translation.objects.size).toBe(0)
		expect(translation.origins[0]?.lossy ?? []).not.toContain("embeddedObject")
	})

	it("states its own size where its math element does", async () => {
		const sized = MATHML.replace("<semantics>", '<semantics><mstyle mathsize="20pt">').replace(
			"</mrow><annotation",
			"</mrow></mstyle><annotation"
		)
		const xml = partText(await translated(parts(`<text:p>${FRAME("as-char")}</text:p>`, sized)), "word/document.xml")

		expect(xml).toContain('<w:sz w:val="40"/>')
	})

	it("keeps its replacement picture when anchored to the paragraph, or when its MathML does not read", async () => {
		const anchored = partText(await translated(parts(`<text:p>${FRAME("paragraph")}</text:p>`)), "word/document.xml")
		const broken = partText(await translated(parts(`<text:p>${FRAME("as-char")}</text:p>`, "<math")), "word/document.xml")

		for (const xml of [anchored, broken]) {
			expect(xml).not.toContain("<m:oMath")
			expect(xml).toContain("<pic:pic>")
		}
	})

	it("lays out as the equation the editor opens", async () => {
		const editing = await editOdt(odtBytes(parts(`<text:p>Sum ${FRAME("as-char")} here</text:p>`)))
		let equations = 0

		editing.session.state.doc.descendants(node => {
			if (node.type.name === "math") equations++

			return true
		})

		expect(equations).toBe(1)
		expect(editing.locked).toBe(0)
	})

	it("is written back as the source's frame when the text around it is edited", async () => {
		const editing = await editOdt(odtBytes(parts(`<text:p>Sum ${FRAME("as-char")} here</text:p><text:p>Other</text:p>`)))
		const first = paragraphs(editing.session.state.doc)[0]

		if (first === undefined) throw new Error("no paragraph")

		editing.session.dispatch(editing.session.state.tr.insertText("Filen ", first.pos + 1))

		const written = await saveOdt(editing)
		const content = await zipPartText(written.bytes)

		expect(content).toContain("<text:p>Filen Sum ")
		expect(content).toContain(FRAME("as-char"))
		expect(content).toContain(" here</text:p>")

		const read = await translateOdt(bytesSource(written.bytes))

		if (!read.ok) throw new Error(read.message)

		const xml = decodeUtf8(read.translation.parts.get("word/document.xml") as Uint8Array)

		expect(xml).toContain("<m:oMath")
		expect(xml).toContain("Filen Sum")
	})

	it("stays in the span it sits in when the text around it is edited", async () => {
		const raised =
			'<style:style style:name="T1" style:family="text"><style:text-properties style:text-position="33% 58%" fo:font-size="9pt"/></style:style>'
		const editing = await editOdt(
			odtBytes(parts(`<text:p>Sum <text:span text:style-name="T1">${FRAME("as-char")}</text:span> here</text:p>`, MATHML, raised))
		)
		const first = paragraphs(editing.session.state.doc)[0]

		if (first === undefined) throw new Error("no paragraph")

		editing.session.dispatch(editing.session.state.tr.insertText("Filen ", first.pos + 1))

		const content = await zipPartText((await saveOdt(editing)).bytes)

		expect(content).toContain(`<text:span text:style-name="T1">${FRAME("as-char")}</text:span>`)
	})

	it("reads only the formula objects a frame anchored as a character names", async () => {
		const extra: OdtParts["extra"] = [
			...(parts("").extra ?? []),
			{ name: "Object 2/content.xml", data: encoder.encode(MATHML) },
			{ name: "Object 3/content.xml", data: encoder.encode(MATHML) }
		]
		const unreferenced =
			'<manifest:file-entry manifest:full-path="Object 2/" manifest:media-type="application/vnd.oasis.opendocument.formula"/><manifest:file-entry manifest:full-path="Object 3/" manifest:media-type="application/vnd.oasis.opendocument.formula"/>'
		const anchored = FRAME("paragraph").replace("./Object 1", "./Object 3")
		const read = vi.spyOn(OdfPackage.prototype, "xml")

		try {
			const translation = await translated({
				body: `<text:p>Sum ${FRAME("as-char")} ${anchored}</text:p>`,
				extra,
				manifestExtra: MANIFEST + unreferenced
			})

			expect(partText(translation, "word/document.xml")).toContain("<m:oMath")

			const names = read.mock.calls.map(call => call[0])

			expect(names).toContain("Object 1/content.xml")
			expect(names).not.toContain("Object 2/content.xml")
			expect(names).not.toContain("Object 3/content.xml")
		} finally {
			read.mockRestore()
		}
	})

	it("refuses a changed equation, which ODF holds only as a formula object of its own", async () => {
		// The editor offers it in a WordprocessingML document alone.
		const editing = await editOdt(odtBytes(parts(`<text:p>Sum ${FRAME("as-char")} here</text:p>`)), { format: "docx" })
		let pos = -1

		editing.session.state.doc.descendants((node, at) => {
			if (node.type.name === "math") pos = at

			return pos < 0
		})

		expect(selectEquation(editing.session, pos)).toBe(true)
		expect(await editing.editor.execute({ type: "equation.edit", latex: "y^2" })).toBe(true)
		await expect(saveOdt(editing)).rejects.toBeInstanceOf(OdtWriteRefusal)
	})
})

describe("MathML content", () => {
	it("is the same equation inline as the display one a slide holds", () => {
		const document = parseXml(encoder.encode(MATHML))
		const read = mathmlContent(document)

		if (read === undefined) throw new Error("no content")

		expect(`<m:oMathPara>${writeOmml(read.content, { display: false })}</m:oMathPara>`).toBe(mathmlFormula(document)?.omml)
	})
	it("keeps the spaces around its text", () => {
		const read = mathmlContent(
			parseXml(
				encoder.encode(
					'<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow><mi>x</mi><mtext>\u00a0if\u00a0</mtext><mi>y</mi></mrow></math>'
				)
			)
		)

		expect(read?.content[1]).toEqual({ kind: "run", text: " if ", normal: true })
	})
})
