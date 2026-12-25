import { bytesSource, ZipArchive } from "@filen/office/core/opc"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { png } from "./presentationObjectsFixtures"

// pptx decks whose slides show objects with parts of their own (a picture, a chart, a diagram, ink, links), for tests
// of what a save and an undo do with those parts.

export const IMAGE = png(3, 2)

export const pic = (id: number, rId: string): string =>
	`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="Picture ${String(id)}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>` +
	`<p:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
	'<p:spPr><a:xfrm><a:off x="100000" y="100000"/><a:ext cx="2000000" cy="1000000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'

export async function entries(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
	const zip = await ZipArchive.open(bytesSource(bytes))
	const out = new Map<string, Uint8Array>()

	for (const entry of zip.entries) out.set(entry.name, await zip.read(entry))

	return out
}

export const RELS = (...entries: readonly (readonly [string, string, string])[]): { readonly data: string } => ({
	data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries
		.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`)
		.join("")}</Relationships>`
})
export const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
export const MS_2007 = "http://schemas.microsoft.com/office/2007/relationships"
const MS_2011 = "http://schemas.microsoft.com/office/2011/relationships"
export const MS_2014 = "http://schemas.microsoft.com/office/2014/relationships"
const A = "http://schemas.openxmlformats.org/drawingml/2006/main"
const C = "http://schemas.openxmlformats.org/drawingml/2006/chart"
export const CX = "http://schemas.microsoft.com/office/drawing/2014/chartex"
const DGM = "http://schemas.openxmlformats.org/drawingml/2006/diagram"
const DSP = "http://schemas.microsoft.com/office/drawing/2008/diagram"
const P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main"
export const DML = "application/vnd.openxmlformats-officedocument.drawingml"
export const ADDRESS = "https://example.com/secret-page"

export const graphicFrame = (id: number, name: string, uri: string, inner: string): string =>
	`<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${String(id)}" name="${name}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
	`<p:xfrm><a:off x="100000" y="900000"/><a:ext cx="4000000" cy="3000000"/></p:xfrm><a:graphic><a:graphicData uri="${uri}">${inner}</a:graphicData></a:graphic></p:graphicFrame>`
export const chartFrame = (id: number, rId: string): string =>
	graphicFrame(id, `Chart ${String(id)}`, C, `<c:chart xmlns:c="${C}" r:id="${rId}"/>`)
export const diagramFrame = (id: number, first: number): string =>
	graphicFrame(
		id,
		`Diagram ${String(id)}`,
		DGM,
		`<dgm:relIds xmlns:dgm="${DGM}" r:dm="rId${String(first)}" r:lo="rId${String(first + 1)}" r:qs="rId${String(first + 2)}" r:cs="rId${String(first + 3)}"/>`
	)
export const diagramData = (text: string, drawing: string): string =>
	`<dgm:dataModel xmlns:dgm="${DGM}" xmlns:a="${A}" xmlns:r="${OFFICE}"><dgm:ptLst><dgm:pt modelId="{1}" type="doc"><dgm:prSet/><dgm:spPr/><dgm:t><a:bodyPr/><a:p/></dgm:t></dgm:pt>` +
	`<dgm:pt modelId="{2}"><dgm:prSet/><dgm:spPr><a:blipFill><a:blip r:embed="rId1"/></a:blipFill></dgm:spPr><dgm:t><a:bodyPr/><a:p><a:r><a:rPr lang="en-GB"/><a:t>${text}</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst>` +
	'<dgm:cxnLst><dgm:cxn modelId="{3}" srcId="{1}" destId="{2}" srcOrd="0" destOrd="0"/></dgm:cxnLst><dgm:bg/><dgm:whole/>' +
	`<dgm:extLst><a:ext uri="http://schemas.microsoft.com/office/drawing/2008/diagram"><dsp:dataModelExt xmlns:dsp="${DSP}" relId="${drawing}" minVer="http://schemas.openxmlformats.org/drawingml/2006/diagram"/></a:ext></dgm:extLst></dgm:dataModel>`
export const DRAWING = `<dsp:drawing xmlns:dsp="${DSP}" xmlns:a="${A}"><dsp:spTree><dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr><dsp:grpSpPr/><dsp:sp modelId="{2}"><dsp:nvSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvSpPr/></dsp:nvSpPr><dsp:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="1000000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></dsp:spPr></dsp:sp></dsp:spTree></dsp:drawing>`
export const CHART =
	`<c:chartSpace xmlns:c="${C}" xmlns:a="${A}" xmlns:r="${OFFICE}"><c:chart><c:plotArea><c:layout/><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:ser><c:idx val="0"/><c:order val="0"/>` +
	'<c:val><c:numRef><c:f>Sheet1!$A$1:$A$2</c:f><c:numCache><c:ptCount val="2"/><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>' +
	'<c:axId val="1"/><c:axId val="2"/></c:barChart><c:catAx><c:axId val="1"/><c:scaling/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:scaling/><c:axPos val="l"/><c:crossAx val="1"/></c:valAx></c:plotArea></c:chart><c:externalData r:id="rId1"/></c:chartSpace>'
export const WORKBOOK = new Uint8Array([0x50, 0x4b, 3, 4, 7, 7, 7])
const LINKED =
	`<p:sp><p:nvSpPr><p:cNvPr id="7" name="Linked"><a:hlinkClick r:id="rId30"/></p:cNvPr><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(100, 100, 900000, 400000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>` +
	'<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-GB"><a:hlinkClick r:id="rId31"/></a:rPr><a:t>Link</a:t></a:r></a:p></p:txBody></p:sp>'
const INK =
	`<p:contentPart xmlns:p14="${P14}" p14:bwMode="auto" r:id="rId40"><p14:nvContentPartPr><p14:cNvPr id="8" name="Ink"/><p14:cNvContentPartPr/><p14:nvPr/></p14:nvContentPartPr>` +
	'<p14:xfrm><a:off x="900000" y="300000"/><a:ext cx="500000" cy="500000"/></p14:xfrm></p:contentPart>'

interface ObjectsDeck {
	readonly workbook?: Uint8Array
	readonly shapes?: string
	readonly rels?: readonly (readonly [string, string, string, string?])[]
	readonly parts?: Parameters<typeof buildPptx>[0]["parts"]
	readonly second?: { readonly shapes: string; readonly rels: readonly (readonly [string, string, string, string?])[] }
}

export function objects(options: ObjectsDeck = {}): Uint8Array {
	const title = sp(2, "Title 1", 'type="title"', "", body(para("Objects")))

	return buildPptx({
		slides: [
			{
				shapes: title + chartFrame(4, "rId10") + diagramFrame(5, 20) + LINKED + INK + (options.shapes ?? ""),
				rels: [
					["rId10", "chart", "../charts/chart1.xml"],
					["rId20", "diagramData", "../diagrams/data1.xml"],
					["rId21", "diagramLayout", "../diagrams/layout1.xml"],
					["rId22", "diagramQuickStyle", "../diagrams/quickStyle1.xml"],
					["rId23", "diagramColors", "../diagrams/colors1.xml"],
					["rId24", `${MS_2007}/diagramDrawing`, "../diagrams/drawing1.xml"],
					["rId30", "hyperlink", ADDRESS, "External"],
					["rId31", "hyperlink", `${ADDRESS}/text`, "External"],
					["rId40", "customXml", "../ink/ink1.xml"],
					...(options.rels ?? [])
				]
			},
			{ shapes: title + (options.second?.shapes ?? ""), rels: options.second?.rels ?? [] }
		],
		defaults:
			'<Default Extension="png" ContentType="image/png"/><Default Extension="xlsx" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"/>',
		parts: {
			"ppt/charts/chart1.xml": { data: CHART, type: `${DML}.chart+xml` },
			"ppt/charts/_rels/chart1.xml.rels": RELS(
				["rId1", `${OFFICE}/package`, "../embeddings/Microsoft_Excel_Worksheet1.xlsx"],
				["rId2", `${MS_2011}/chartStyle`, "style1.xml"],
				["rId3", `${OFFICE}/themeOverride`, "../theme/gone.xml"]
			),
			"ppt/charts/style1.xml": { data: '<cs:chartStyle xmlns:cs="urn:cs"/>', type: "application/vnd.ms-office.chartstyle+xml" },
			"ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx": { data: options.workbook ?? WORKBOOK },
			"ppt/diagrams/data1.xml": { data: diagramData("Secret point", "rId24"), type: `${DML}.diagramData+xml` },
			"ppt/diagrams/_rels/data1.xml.rels": RELS(["rId1", `${OFFICE}/image`, "../media/image5.png"]),
			"ppt/diagrams/layout1.xml": { data: `<dgm:layoutDef xmlns:dgm="${DGM}"/>`, type: `${DML}.diagramLayout+xml` },
			"ppt/diagrams/quickStyle1.xml": { data: `<dgm:styleDef xmlns:dgm="${DGM}"/>`, type: `${DML}.diagramStyle+xml` },
			"ppt/diagrams/colors1.xml": { data: `<dgm:colorsDef xmlns:dgm="${DGM}"/>`, type: `${DML}.diagramColors+xml` },
			"ppt/diagrams/drawing1.xml": { data: DRAWING, type: "application/vnd.ms-office.drawingml.diagramDrawing+xml" },
			"ppt/media/image5.png": { data: IMAGE },
			"ppt/ink/ink1.xml": {
				data: '<inkml:ink xmlns:inkml="http://www.w3.org/2003/InkML"><inkml:trace>0 0, 10 10</inkml:trace></inkml:ink>',
				type: "application/inkml+xml"
			},
			...options.parts
		}
	})
}

export const PLAIN_CHART: NonNullable<ObjectsDeck["parts"]> = {
	"ppt/charts/_rels/chart1.xml.rels": RELS(["rId1", `${OFFICE}/package`, "../embeddings/Microsoft_Excel_Worksheet1.xlsx"])
}
