// A test-only macro-enabled deck (.pptm): one slide with the shapes given, a VBA project of the modules given in
// ppt/vbaProject.bin, related from the presentation part. Shapes bind macros with sp() and a click or hover action;
// fixtures for the e2e suite and the inspection tests. It is never shipped.

import { buildPptx, sp, xfrm } from "../../pptxFixtures"
import { projectStreams, vbaProjectBin, type FixtureModule } from "./project"

const MACRO_MAIN = "application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml"
const VBA_PROJECT_TYPE = "application/vnd.ms-office.vbaProject"
const VBA_PROJECT_REL = "http://schemas.microsoft.com/office/2006/relationships/vbaProject"

export interface MacroShape {
	readonly id: number
	readonly name: string
	// EMU.
	readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
	readonly text?: string
	// A solid fill (RRGGBB) and its alpha (0-100000), or none.
	readonly fill?: { readonly rgb: string; readonly alpha?: number }
	// ppaction://macro?name=… on a click, a hover, or neither.
	readonly click?: string
	readonly hover?: string
	// hidden="1" on the shape.
	readonly hidden?: boolean
}

function action(kind: "hlinkClick" | "hlinkHover", name: string): string {
	return `<a:${kind} r:id="" action="ppaction://macro?name=${name}"/>`
}

function shapeXml(shape: MacroShape): string {
	const actions =
		(shape.click === undefined ? "" : action("hlinkClick", shape.click)) +
		(shape.hover === undefined ? "" : action("hlinkHover", shape.hover))
	const fill =
		shape.fill === undefined
			? "<a:noFill/>"
			: `<a:solidFill><a:srgbClr val="${shape.fill.rgb}">${shape.fill.alpha === undefined ? "" : `<a:alpha val="${String(shape.fill.alpha)}"/>`}</a:srgbClr></a:solidFill>`
	const body =
		shape.text === undefined ? undefined : `<a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>${shape.text}</a:t></a:r></a:p>`
	const markup = sp(
		shape.id,
		shape.name,
		undefined,
		`${xfrm(shape.box.x, shape.box.y, shape.box.width, shape.box.height)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill}<a:ln><a:noFill/></a:ln>`,
		body
	)

	const acting = actions === "" ? markup : markup.replace(`name="${shape.name}"/>`, `name="${shape.name}">${actions}</p:cNvPr>`)

	return shape.hidden === true ? acting.replace(`name="${shape.name}"`, `name="${shape.name}" hidden="1"`) : acting
}

export async function macroPptm(options: {
	readonly modules: readonly FixtureModule[]
	readonly shapes: readonly MacroShape[]
}): Promise<Uint8Array> {
	const bin = await vbaProjectBin(projectStreams({ name: "VBAProject", modules: options.modules }))

	return buildPptx({
		mainContentType: MACRO_MAIN,
		slides: [{ shapes: options.shapes.map(shapeXml).join("") }],
		presentationRels: [["rId900", VBA_PROJECT_REL, "vbaProject.bin"]],
		parts: { "ppt/vbaProject.bin": { data: bin, type: VBA_PROJECT_TYPE } }
	})
}
