import { D, drawingReader, type DrawingReader } from "../drawingml/reader"
import type { XmlDocument } from "../xml/index"
import { parseDataModel, type DataModel, type DataPoint } from "./data"
import { emitDiagram, type EmittedDiagram } from "./emit"
import { layoutDiagram, type TextMeasurer } from "./interp"
import { parseLayoutDef } from "./layoutDef"
import { averageEms, hasEastAsian, unbreakablePieces } from "./pieces"

// A diagram laid out from its data and definitions in a frame and emitted as the drawing an Office application
// caches (dsp:drawing, MS-ODRAWXML §2.4). Throws SmartArtError past the SmartArt budgets or on malformed parts.

// Average advances and line pitch of a sans face: what sizes text when no text adapter is there.
export const AVERAGE_MEASURER: TextMeasurer = {
	measure(text, fontPt, width) {
		const em = fontPt * 12700
		let lines = 0
		let widest = 0

		for (const paragraph of text.split("\n")) {
			const pieces = unbreakablePieces(paragraph)
			const eastAsian = hasEastAsian(paragraph)
			let line = 0

			lines++

			for (let k = 0; k < pieces.length; k += 2) {
				const end = pieces[k + 1] ?? 0
				// One space's advance after every word, but in East Asian text only where it has spaces, an em for each wide one.
				const space = eastAsian ? averageEms(paragraph.slice(end, pieces[k + 2] ?? end).replace(/ +/gu, " ")) : 0.5
				const w = (averageEms(paragraph.slice(pieces[k], end)) + space) * em

				if (line > 0 && line + w > width) {
					lines++
					widest = Math.max(widest, line)
					line = 0
				}

				line += w
			}

			widest = Math.max(widest, line)
		}

		return { width: Math.min(widest, width), height: lines * em * 1.2 }
	}
}

// A child element (dgm:t, dgm:spPr) of every point, by modelId, for the drawing's text bodies and the user's own
// shape properties.
function pointIndex(document: XmlDocument, local: string): (point: DataPoint) => { reader: DrawingReader; node: number } | undefined {
	const reader = drawingReader(document)
	const index = new Map<string, number>()
	const list = reader.child(document.documentElement(), D.Dgm, "ptLst")

	for (const pt of reader.children(list, D.Dgm, "pt")) {
		const id = reader.attr(pt, "modelId")
		const t = reader.child(pt, D.Dgm, local)

		if (id !== undefined && t >= 0 && !index.has(id)) index.set(id, t)
	}

	return point => {
		const node = index.get(point.id)

		return node === undefined ? undefined : { reader, node }
	}
}

export interface DiagramSources {
	readonly data: XmlDocument
	readonly layout: XmlDocument
	readonly style: XmlDocument | undefined
	readonly colors: XmlDocument | undefined
}

// Lays a diagram out in a w × h EMU frame and emits its drawing.
export function layoutAndEmit(
	sources: DiagramSources,
	box: { readonly w: number; readonly h: number },
	measurerFor: (model: DataModel) => TextMeasurer
): EmittedDiagram {
	const model = parseDataModel(sources.data)
	const def = parseLayoutDef(sources.layout)
	const layout = layoutDiagram(model, def, sources.style, sources.colors, { x: 0, y: 0, w: box.w, h: box.h }, measurerFor(model))

	return emitDiagram(layout, { text: pointIndex(sources.data, "t"), shapeProps: pointIndex(sources.data, "spPr") })
}
