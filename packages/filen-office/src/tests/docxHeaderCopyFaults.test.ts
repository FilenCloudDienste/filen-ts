import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { unzipSync } from "fflate"
import { DocxSaveError, saveDocx } from "@filen/office/core/docx/write"
import { markInternal } from "../core/docx/edit/invariants/index"
import { docxSchema } from "@filen/office/core/docx/edit"
import { buildDocx, p, type SyntheticDocx } from "./docxSynthetic"
import { pngHeader } from "./fuzz/ops/drawings"
import { pagedEditor } from "./pagedFixtures"

// A header or footer unlinked from the previous section's is a copy in a part of its own: what the original has
// wrong is no fault of the save writing the copy.

const decoder = new TextDecoder()
const MARGINS = '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'
const section = (references: string): string => `<w:sectPr>${references}<w:pgSz w:w="12240" w:h="15840"/>${MARGINS}</w:sectPr>`
const picture = (extent = 'cx="914400" cy="457200"', crop = ""): string =>
	`<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent ${extent}/><wp:docPr id="5" name="Logo"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="a.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg"/>${crop}<a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`
const table = (grid: string): string =>
	`<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid><w:tr><w:tc>${p("a")}</w:tc><w:tc>${p("b")}</w:tc></w:tr></w:tbl>`
const IMAGE = 'Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"'
const MEDIA = { name: "word/media/a.png", data: pngHeader(96, 48) }

interface Case {
	readonly content: string
	// The image relationship of the header, none when left out.
	readonly image?: string
	readonly parts?: SyntheticDocx["parts"]
}

const CASES: Readonly<Record<string, Case>> = {
	"no fault": { content: picture(), image: `<Relationship ${IMAGE} Target="media/a.png"/>` },
	"a row wider than its grid": { content: table('<w:gridCol w:w="2000"/>') },
	"an empty grid": { content: table("") },
	"a grid column of a decimal width": { content: table('<w:gridCol w:w="2000.5"/><w:gridCol w:w="2000"/>') },
	"a stray field end": { content: '<w:p><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>' },
	"a field code over a paragraph mark": {
		content:
			'<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> DATE </w:instrText></w:r></w:p><w:p><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
	},
	"an empty insertion": { content: '<w:p><w:ins w:id="7" w:author="A" w:date="2020-01-01T00:00:00Z"/></w:p>' },
	"deleted text outside a deletion": { content: "<w:p><w:r><w:delText>gone</w:delText></w:r></w:p>" },
	"a picture without its relationship": { content: picture() },
	"an external picture": { content: picture(), image: `<Relationship ${IMAGE} Target="NULL" TargetMode="External"/>` },
	"a picture part typed as no picture": {
		content: picture(),
		image: `<Relationship ${IMAGE} Target="media/a.bin"/>`,
		parts: [{ name: "word/media/a.bin", contentType: "application/octet-stream", data: pngHeader(96, 48) }]
	},
	"a crop that leaves nothing": {
		content: picture(undefined, '<a:srcRect l="60000" r="60000"/>'),
		image: `<Relationship ${IMAGE} Target="media/a.png"/>`
	},
	"a drawing of a negative width": {
		content: picture('cx="-5" cy="457200"'),
		image: `<Relationship ${IMAGE} Target="media/a.png"/>`
	},
	"a picture part the package lacks": { content: picture(), image: `<Relationship ${IMAGE} Target="media/gone.png"/>` },
	"an unused relationship to a part the package lacks": { content: "", image: `<Relationship ${IMAGE} Target="../NULL"/>` }
}

type Opened = Awaited<ReturnType<typeof pagedEditor>>

// A document of two sections showing one header (or footer) of `entry`, unlinked in the second section.
async function unlinked(entry: Case, kind: "header" | "footer"): Promise<Opened> {
	const opened = await pagedEditor(
		buildDocx({
			body:
				p("First") +
				`<w:p><w:pPr>${section(`<w:${kind}Reference w:type="default" r:id="rIdH"/>`)}</w:pPr></w:p>` +
				p("Second") +
				section(""),
			[`${kind}s`]: { rIdH: entry.content + p("Head") },
			parts: [
				MEDIA,
				...(entry.parts ?? []),
				...(entry.image === undefined
					? []
					: [
							{
								name: `word/_rels/${kind}1.xml.rels`,
								data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entry.image}</Relationships>`
							}
						])
			]
		})
	)
	const { editor } = opened
	const body = editor.session
	let at = -1

	body.state.doc.descendants((node, pos) => {
		if (node.isText && node.text === "Second") at = pos
	})
	body.dispatch(body.state.tr.setSelection(TextSelection.create(body.state.doc, at + 1)))
	expect(await editor.execute({ type: `${kind}.edit` })).toBe(true)
	expect(await editor.execute({ type: "header.linkToPrevious" })).toBe(true)
	expect(editor.session).not.toBe(body)

	return opened
}

function typeInHead({ editor }: Opened): void {
	const session = editor.session
	let at = -1

	session.state.doc.descendants((node, pos) => {
		if (node.isText && node.text === "Head") at = pos
	})
	session.dispatch(session.state.tr.insertText("X", at + 4))
}

async function save({ editor, pkg, context }: Opened): Promise<Record<string, Uint8Array>> {
	const { bytes } = await saveDocx({ pkg, context, sessions: editor.sessions })

	if (bytes === undefined) throw new Error("No bytes")

	return unzipSync(bytes)
}

describe("docx: a copied header's own faults", () => {
	it.each(Object.entries(CASES).flatMap(([name, entry]) => (["header", "footer"] as const).map(kind => [name, kind, entry] as const)))(
		"saves an unlinked copy of a story with %s (%s), edited or not",
		async (_name, kind, entry) => {
			for (const edited of [false, true]) {
				const opened = await unlinked(entry, kind)

				if (edited) typeInHead(opened)

				const files = await save(opened)

				expect(decoder.decode(files[`word/${kind}2.xml`])).toContain(edited ? "HeadX" : "Head")
				opened.editor.dispose()
			}
		}
	)

	it("refuses a fault the edit of a copy makes, whatever the original has", async () => {
		for (const entry of [CASES["no fault"], CASES["a stray field end"]]) {
			if (entry === undefined) throw new Error("No case")

			const opened = await unlinked(entry, "header")
			const session = opened.editor.session

			session.dispatch(
				markInternal(
					session.state.tr.insert(
						session.state.doc.content.size - 1,
						docxSchema.nodes.field_char.create({ kind: "begin", instruction: " PAGE " })
					)
				)
			)
			await expect(save(opened)).rejects.toBeInstanceOf(DocxSaveError)
			opened.editor.dispose()
		}
	})
})
