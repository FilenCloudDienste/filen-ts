import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { png } from "./presentationObjectsFixtures"

// Slides with objects PowerPoint writes in an mc:AlternateContent whose branches repeat them: ink (a p14 content part,
// a picture in its Fallback), Zooms (a graphic frame, its pictures in the Fallback) and equations.

const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
const P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main"
const PSLZ = "http://schemas.microsoft.com/office/powerpoint/2016/slidezoom"
const PSUZ = "http://schemas.microsoft.com/office/powerpoint/2016/summaryzoom"
const P166 = "http://schemas.microsoft.com/office/powerpoint/2016/6/main"
const RECT = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'

export const ALTERNATE_BOX = { y: 100, cx: 500_000, cy: 500_000, rot: 0, flipH: false, flipV: false } as const

function box(x: number, cx = 500_000): string {
	return xfrm(x, 100, cx, 500_000)
}

function picture(id: number, name: string, x: number, cNvPr = ""): string {
	return (
		`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="${name}">${cNvPr}</p:cNvPr><p:cNvPicPr/><p:nvPr/></p:nvPicPr>` +
		`<p:blipFill><a:blip r:embed="rId10"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${box(x)}${RECT}</p:spPr></p:pic>`
	)
}

export function plainBox(id: number, x = 0): string {
	return sp(id, `Box ${String(id)}`, undefined, `${box(x)}${RECT}`, body(para("b")))
}

export function groupOf(id: number, inner: string): string {
	return (
		`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr>` +
		'<a:xfrm><a:off x="0" y="0"/><a:ext cx="3000000" cy="1000000"/><a:chOff x="0" y="0"/><a:chExt cx="3000000" cy="1000000"/></a:xfrm>' +
		`</p:grpSpPr>${inner}</p:grpSp>`
	)
}

export function ink(id: number, x: number): string {
	return (
		`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:p14="${P14}" Requires="p14"><p:contentPart p14:bwMode="auto" r:id="rId9">` +
		`<p14:nvContentPartPr><p14:cNvPr id="${String(id)}" name="Ink ${String(id)}"/><p14:cNvContentPartPr/><p14:nvPr/></p14:nvContentPartPr>` +
		`<p14:xfrm><a:off x="${String(x)}" y="100"/><a:ext cx="500000" cy="500000"/></p14:xfrm></p:contentPart></mc:Choice>` +
		`<mc:Fallback>${picture(id, `Ink ${String(id)}`, x)}</mc:Fallback></mc:AlternateContent>`
	)
}

function zoomFrame(id: number, x: number, prefix: string, uri: string, objects: string, cx = 500_000): string {
	return (
		`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:${prefix}="${uri}" Requires="${prefix}"><p:graphicFrame>` +
		`<p:nvGraphicFramePr><p:cNvPr id="${String(id)}" name="Zoom ${String(id)}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
		`<p:xfrm><a:off x="${String(x)}" y="100"/><a:ext cx="${String(cx)}" cy="500000"/></p:xfrm>` +
		`<a:graphic><a:graphicData uri="${uri}">${objects}</a:graphicData></a:graphic></p:graphicFrame></mc:Choice>`
	)
}

function zmPr(x: number): string {
	return (
		`<p166:zmPr xmlns:p166="${P166}" id="{33333333-3333-3333-3333-333333333333}" returnToParent="0">` +
		`<p166:blipFill><a:blip r:embed="rId10"/><a:stretch><a:fillRect/></a:stretch></p166:blipFill><p166:spPr>${xfrm(x, 0, 500000, 500000)}${RECT}</p166:spPr></p166:zmPr>`
	)
}

// An equation as PowerPoint writes one, its Fallback a picture of it on a shape that cannot be typed in.
export function equation(id: number, x: number): string {
	const shape = (cNvSpPr: string, fill: string, text: string): string =>
		`<p:sp><p:nvSpPr><p:cNvPr id="${String(id)}" name="Equation ${String(id)}"/>${cNvSpPr}<p:nvPr/></p:nvSpPr><p:spPr>${box(x)}${RECT}${fill}</p:spPr>` +
		`<p:txBody><a:bodyPr/><a:lstStyle/><a:p>${text}</a:p></p:txBody></p:sp>`
	const math =
		'<a14:m><m:oMathPara xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:oMath><m:r><a:rPr/><m:t>y=2</m:t></m:r></m:oMath></m:oMathPara></a14:m>'

	return (
		`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" Requires="a14">${shape('<p:cNvSpPr txBox="1"/>', "", math)}</mc:Choice>` +
		`<mc:Fallback xmlns="">${shape(
			'<p:cNvSpPr txBox="1"><a:spLocks noRot="1" noChangeAspect="1" noTextEdit="1"/></p:cNvSpPr>',
			'<a:blipFill rotWithShape="0"><a:blip r:embed="rId12"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>',
			'<a:r><a:rPr lang="en-GB"/><a:t> </a:t></a:r>'
		)}</mc:Fallback></mc:AlternateContent>`
	)
}

const JUMP = '<a:hlinkClick r:id="rId11" action="ppaction://hlinksldjump"/>'

export function slideZoom(id: number, x: number): string {
	return (
		zoomFrame(id, x, "pslz", PSLZ, `<pslz:sldZm><pslz:sldZmObj sldId="257">${zmPr(0)}</pslz:sldZmObj></pslz:sldZm>`) +
		`<mc:Fallback>${picture(id, `Zoom ${String(id)}`, x, JUMP)}</mc:Fallback></mc:AlternateContent>`
	)
}

// Its Fallback is a group (the same id) of a picture per section (ids `id` + 1 and + 2).
export function summaryZoom(id: number, x: number): string {
	const object = (at: number): string =>
		`<psuz:summaryZmObj sectionId="{11111111-1111-1111-1111-111111111111}">${zmPr(at)}</psuz:summaryZmObj>`

	return (
		zoomFrame(id, x, "psuz", PSUZ, `<psuz:summaryZm>${object(0)}${object(500_000)}</psuz:summaryZm>`, 1_000_000) +
		`<mc:Fallback><p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="Zoom ${String(id)}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm>` +
		`<a:off x="${String(x)}" y="100"/><a:ext cx="1000000" cy="500000"/><a:chOff x="${String(x)}" y="100"/><a:chExt cx="1000000" cy="500000"/></a:xfrm></p:grpSpPr>` +
		`${picture(id + 1, "One", x, JUMP)}${picture(id + 2, "Two", x + 500_000, JUMP)}</p:grpSp></mc:Fallback></mc:AlternateContent>`
	)
}

// A deck of two slides, the first with `shapes`.
export function alternateDeck(shapes: string): Uint8Array {
	return buildPptx({
		slides: [
			{
				shapes,
				rels: [
					["rId9", "customXml", "../ink/ink1.xml"],
					["rId10", "image", "../media/image1.png"],
					["rId11", "slide", "slide2.xml"],
					["rId12", "image", "../media/image2.png"]
				]
			},
			{ shapes: plainBox(2) }
		],
		parts: {
			"ppt/ink/ink1.xml": {
				data: '<inkml:ink xmlns:inkml="http://www.w3.org/2003/InkML"><inkml:trace>0 0, 100 100</inkml:trace></inkml:ink>',
				type: "application/inkml+xml"
			},
			"ppt/media/image1.png": { data: png(8, 8), type: "image/png" },
			"ppt/media/image2.png": { data: png(9, 9), type: "image/png" }
		}
	})
}
