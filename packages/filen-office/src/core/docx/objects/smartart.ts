import { SmartArtError } from "../../smartart/data"
import { DIAGRAM_CONTENT_TYPES, definitionIds, newDiagramData, withDrawingReference, type DiagramPart } from "../../smartart/edit"
import { smartArtColorsDef, smartArtLayoutDef, smartArtStyleDef } from "../../smartart/gallery/defs"
import { SMARTART_COLORS, SMARTART_STYLES, smartArtLayout } from "../../smartart/gallery/index"
import { AVERAGE_MEASURER, layoutAndEmit } from "../../smartart/relayout"
import { XmlError, encodeUtf8, parseXml } from "../../xml/index"

// A new SmartArt graphic's parts (ECMA-376 Part 1 §21.4): its data (one node per line of an outline, a leading tab
// per level below the first), the gallery's layout and the gallery's first style and colours, and the drawing Word
// caches for it (dsp:drawing, MS-ODRAWXML §2.4), laid out for the frame's size. Word draws a diagram from that
// drawing, so it is laid out anew whenever the outline or the size changes.

export type DiagramParts = Readonly<Record<DiagramPart, Uint8Array>>

// The most nodes a new diagram's outline holds (the data's point budget keeps the rest out).
export const MAX_DIAGRAM_LINES = 1000

export { DIAGRAM_CONTENT_TYPES }

// The outline's node texts: one per line, its leading tabs its level.
export function diagramTexts(outline: string): string[] {
	return outline.split(/\r\n|\r|\n/).slice(0, MAX_DIAGRAM_LINES)
}

// The parts of a diagram of gallery layout `layout` holding `outline`, laid out in cx × cy EMUs; its data names no
// drawing yet (namedDrawing gives it the relationship that does). Undefined when the layout is not the gallery's or
// the diagram cannot be laid out.
export function newDiagramParts(layout: string, outline: string, cx: number, cy: number): DiagramParts | undefined {
	const layoutDef = smartArtLayoutDef(layout)
	const styleEntry = SMARTART_STYLES[0]
	const colorsEntry = SMARTART_COLORS[0]
	const styleDef = styleEntry === undefined ? undefined : smartArtStyleDef(styleEntry.uniqueId)
	const colorsDef = colorsEntry === undefined ? undefined : smartArtColorsDef(colorsEntry.uniqueId)

	if (layoutDef === undefined || styleDef === undefined || colorsDef === undefined) return undefined

	try {
		const layoutBytes = encodeUtf8(layoutDef)
		const styleBytes = encodeUtf8(styleDef)
		const colorsBytes = encodeUtf8(colorsDef)
		const layoutDocument = parseXml(layoutBytes)
		const styleDocument = parseXml(styleBytes)
		const colorsDocument = parseXml(colorsBytes)
		const dataBytes = encodeUtf8(
			newDiagramData(diagramTexts(outline), {
				layout: definitionIds(layoutDocument),
				style: definitionIds(styleDocument),
				colors: definitionIds(colorsDocument)
			})
		)
		const data = parseXml(dataBytes)
		const emitted = layoutAndEmit(
			{ data, layout: layoutDocument, style: styleDocument, colors: colorsDocument },
			{ w: cx, h: cy },
			() => AVERAGE_MEASURER
		)

		return {
			data: dataBytes,
			layout: layoutBytes,
			style: styleBytes,
			colors: colorsBytes,
			drawing: encodeUtf8(emitted.drawingXml)
		}
	} catch (error) {
		if (error instanceof SmartArtError || error instanceof XmlError) return undefined

		throw error
	}
}

// The sample outline of a gallery layout as smartArt.insert takes text (a node per line, a tab per level below the
// first): what its preview is laid out over.
export function smartArtSampleOutline(uniqueId: string): string | undefined {
	return smartArtLayout(uniqueId)
		?.sample.map(node => `${"\t".repeat(Math.max(0, node.level - 1))}${node.text}`)
		.join("\n")
}

// A diagram's data part naming its drawing by relationship `drawingId` (a relationship of the part showing the
// diagram, MS-ODRAWXML §2.3.4 dataModelExt).
export function namedDrawing(data: Uint8Array, drawingId: string): Uint8Array {
	return withDrawingReference(parseXml(data), drawingId)
}
