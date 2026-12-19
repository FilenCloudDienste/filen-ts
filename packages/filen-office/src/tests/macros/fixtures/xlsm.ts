// A test-only macro-enabled workbook (.xlsm): one worksheet with the cells and drawing shapes given, and a VBA project
// of the modules given in xl/vbaProject.bin, related from the workbook. Fixtures for the e2e suite and the sheet host
// tests; never shipped.

import { unzipSync, zipSync } from "fflate"
import { decodeUtf8, encodeUtf8 } from "../../../core/xml/index"
import { buildFixture, R } from "../../xlsxWriteFixtures"
import { ZIP_ENTRY_TIME } from "../../zipTime"
import { projectStreams, vbaProjectBin, type FixtureModule } from "./project"

const MACRO_MAIN = "application/vnd.ms-excel.sheet.macroEnabled.main+xml"
const PLAIN_MAIN = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"
const VBA_PROJECT_TYPE = "application/vnd.ms-office.vbaProject"
const VBA_PROJECT_RELATIONSHIP = "http://schemas.microsoft.com/office/2006/relationships/vbaProject"
const DRAWING_TYPE = "application/vnd.openxmlformats-officedocument.drawing+xml"
const XDR = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
const A = "http://schemas.openxmlformats.org/drawingml/2006/main"

// A rectangle anchored from one cell to another (zero-based), carrying `macro`. `fill` is an RRGGBB fill, null for
// none; a shape without fill, line or text shows nothing.
export interface FixtureShape {
	readonly name: string
	readonly macro: string
	readonly from: readonly [col: number, row: number]
	readonly to: readonly [col: number, row: number]
	readonly fill: string | null
	readonly text?: string
	readonly hidden?: boolean
}

function escape(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

function marker(name: string, col: number, row: number): string {
	return `<xdr:${name}><xdr:col>${String(col)}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${String(row)}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:${name}>`
}

function shapeMarkup(shape: FixtureShape, id: number): string {
	const fill = shape.fill === null ? "<a:noFill/><a:ln><a:noFill/></a:ln>" : `<a:solidFill><a:srgbClr val="${shape.fill}"/></a:solidFill>`
	const text =
		shape.text === undefined
			? ""
			: `<xdr:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>${escape(shape.text)}</a:t></a:r></a:p></xdr:txBody>`

	return (
		`<xdr:twoCellAnchor>${marker("from", shape.from[0], shape.from[1])}${marker("to", shape.to[0], shape.to[1])}` +
		`<xdr:sp macro="${escape(shape.macro)}" textlink=""><xdr:nvSpPr><xdr:cNvPr id="${String(id)}" name="${escape(shape.name)}"${shape.hidden === true ? ' hidden="1"' : ""}/><xdr:cNvSpPr/></xdr:nvSpPr>` +
		`<xdr:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill}</xdr:spPr>${text}</xdr:sp><xdr:clientData/></xdr:twoCellAnchor>`
	)
}

export async function macroXlsm(options: {
	readonly modules: readonly FixtureModule[]
	// Inline-string cells by reference ("A1").
	readonly cells?: Readonly<Record<string, string>>
	readonly shapes?: readonly FixtureShape[]
	readonly sheetName?: string
	readonly projectName?: string
	// xl/vbaProject.bin as given, in place of the one built from `modules` (hostile projects).
	readonly projectBin?: Uint8Array
}): Promise<Uint8Array> {
	const bin =
		options.projectBin ?? (await vbaProjectBin(projectStreams({ name: options.projectName ?? "VBAProject", modules: options.modules })))
	const rows = new Map<number, string[]>()

	for (const [ref, text] of Object.entries(options.cells ?? {})) {
		const row = Number(/\d+$/.exec(ref)?.[0] ?? "1")
		const list = rows.get(row) ?? []

		list.push(`<c r="${ref}" t="inlineStr"><is><t>${escape(text)}</t></is></c>`)
		rows.set(row, list)
	}

	const sheetData = [...rows.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([row, cells]) => `<row r="${String(row)}">${cells.join("")}</row>`)
		.join("")
	const shapes = options.shapes ?? []
	const bytes = buildFixture({
		sheets: [
			{
				name: options.sheetName ?? "Sheet1",
				body: `<sheetData>${sheetData}</sheetData>${shapes.length === 0 ? "" : '<drawing r:id="rIdDrawing"/>'}`,
				...(shapes.length === 0
					? {}
					: { rels: `<Relationship Id="rIdDrawing" Type="${R}/drawing" Target="../drawings/drawing1.xml"/>` })
			}
		],
		workbookRelationships: `<Relationship Id="rIdVba" Type="${VBA_PROJECT_RELATIONSHIP}" Target="vbaProject.bin"/>`,
		...(shapes.length === 0
			? {}
			: {
					parts: {
						"xl/drawings/drawing1.xml": {
							type: DRAWING_TYPE,
							text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<xdr:wsDr xmlns:xdr="${XDR}" xmlns:a="${A}">${shapes.map((shape, index) => shapeMarkup(shape, index + 2)).join("")}</xdr:wsDr>`
						}
					}
				})
	})
	const files: Record<string, Uint8Array> = unzipSync(bytes)
	const types = decodeUtf8(files["[Content_Types].xml"] ?? new Uint8Array(0))

	files["[Content_Types].xml"] = encodeUtf8(
		types.replace(PLAIN_MAIN, MACRO_MAIN).replace("<Default ", `<Default Extension="bin" ContentType="${VBA_PROJECT_TYPE}"/><Default `)
	)
	files["xl/vbaProject.bin"] = bin

	return zipSync(files, { mtime: ZIP_ENTRY_TIME })
}
