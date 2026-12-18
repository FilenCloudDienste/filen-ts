import { relativeTarget } from "../../../opc/index"
import { DIAGRAM_CONTENT_TYPES, namedDrawing } from "../../objects/smartart"
import { DocxWriteError } from "../values"
import type { SaveParts } from "./index"

// Parts of new SmartArt graphics: each graphic written gets word/diagrams/dataN.xml, layoutN.xml, quickStyleN.xml,
// colorsN.xml and drawingN.xml (the names Word gives them), each a relationship of the story part showing it
// (ECMA-376 Part 1 §21.4.2.4 relIds; the drawing's, MS-ODRAWXML §2.3.4, named by the data's dsp:dataModelExt). Every
// frame has parts of its own, as in Word.

const RELATIONSHIPS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
const DRAWING_RELATIONSHIP = "http://schemas.microsoft.com/office/2007/relationships/diagramDrawing"

export interface DiagramHandles {
	readonly data: number
	readonly layout: number
	readonly style: number
	readonly colors: number
	readonly drawing: number
}

export interface DiagramRelationships {
	readonly data: string
	readonly layout: string
	readonly style: string
	readonly colors: string
}

function freeNumbered(parts: SaveParts, name: (n: number) => string): string {
	for (let n = 1; ; n++) {
		const candidate = name(n)

		if (parts.freeName(candidate) === candidate) return candidate
	}
}

// The relationship ids from story part `part` to new parts holding the diagram of media `handles`.
export function diagramRelationships(parts: SaveParts, part: string, handles: DiagramHandles): DiagramRelationships {
	const media = parts.context.media
	const bytes = (handle: number): Uint8Array => {
		const found = media.bytes(handle)

		if (found === undefined) throw new DocxWriteError("missingSource", `The diagram part of media ${String(handle)}`)

		return found
	}
	const add = (stem: string, payload: Uint8Array, contentType: string, type: string): string => {
		const name = freeNumbered(parts, n => `word/diagrams/${stem}${String(n)}.xml`)

		parts.add(name, payload, contentType)

		return parts.relationship(part, { type, target: relativeTarget(part, name) })
	}
	const drawing = add("drawing", bytes(handles.drawing), DIAGRAM_CONTENT_TYPES.drawing, DRAWING_RELATIONSHIP)

	return {
		data: add("data", namedDrawing(bytes(handles.data), drawing), DIAGRAM_CONTENT_TYPES.data, `${RELATIONSHIPS}diagramData`),
		layout: add("layout", bytes(handles.layout), DIAGRAM_CONTENT_TYPES.layout, `${RELATIONSHIPS}diagramLayout`),
		style: add("quickStyle", bytes(handles.style), DIAGRAM_CONTENT_TYPES.style, `${RELATIONSHIPS}diagramQuickStyle`),
		colors: add("colors", bytes(handles.colors), DIAGRAM_CONTENT_TYPES.colors, `${RELATIONSHIPS}diagramColors`)
	}
}
