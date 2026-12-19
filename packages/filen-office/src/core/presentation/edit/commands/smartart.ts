import type { Paragraph, Run, ShapeNode, SlideRef, TextBody, Xfrm } from "../../model"
import type { CarriedRelationship, DeckOp, PastedShape, SmartArtDefRef } from "../ops"
import { LEVEL_STEP, OUTLINE_BREAK, OUTLINE_MAX_LEVEL, outlineLines } from "./outlineText"

// The SmartArt conversions, each one step that puts the new object where the old one was (its place among the slide's
// shapes and its id, so the selection stays on it): Convert to Text (the diagram's outline as a bulleted text box in
// its box), Convert to Shapes (the group the worker reads from the diagram's drawing, pasted in its place) and Convert
// to SmartArt (a text shape's paragraphs as the nodes of a new diagram, by list level, in the shape's box).

// A bullet's hanging indent (0.3125 inch, as PowerPoint's bulleted text boxes have it).
const BULLET_INDENT = 285_750
const BULLET = "•"

export interface SmartArtOutlineNode {
	// 1 for a top-level node.
	readonly level: number
	readonly text: string
}

function upright(box: Xfrm): Xfrm {
	return { ...box, rot: 0, flipH: false, flipV: false }
}

function runsOf(text: string): Run[] {
	const out: Run[] = []

	text.split(/\n|\v/u).forEach((piece, index) => {
		if (index > 0) out.push({ kind: "br", rPr: {} })
		if (piece !== "") out.push({ kind: "r", text: piece, rPr: {} })
	})

	return out
}

// The diagram's outline as a bulleted body: a paragraph per node at its list level, the level's indent its own.
export function smartArtTextBody(nodes: readonly SmartArtOutlineNode[]): TextBody {
	const paragraphs: Paragraph[] = nodes.map(node => {
		const lvl = Math.max(0, Math.min(OUTLINE_MAX_LEVEL, Math.trunc(node.level) - 1 || 0))

		return {
			pPr: {
				lvl,
				marL: BULLET_INDENT + lvl * LEVEL_STEP,
				indent: -BULLET_INDENT,
				bullet: { kind: "char", char: BULLET },
				buFont: { typeface: "Arial" }
			},
			runs: runsOf(node.text)
		}
	})

	// Shrink text on overflow, at full size until the worker's autofit measures it (as a read of normAutofit gives).
	return {
		bodyPr: { wrap: true, autofit: "normal", fontScale: 1, lineSpacingReduction: 0 },
		paragraphs: paragraphs.length === 0 ? [{ pPr: {}, runs: [] }] : paragraphs
	}
}

// Convert to Text: the diagram `id` (at `index` among the slide's shapes, in `box`) replaced by a text box of its
// outline.
export function smartArtToTextOp(
	slide: SlideRef,
	id: number,
	index: number,
	box: Xfrm,
	nodes: readonly SmartArtOutlineNode[],
	name: string
): DeckOp {
	const shape: ShapeNode = {
		id,
		name,
		hidden: false,
		kind: "sp",
		txBox: true,
		xfrm: upright(box),
		props: { geometry: { kind: "preset", preset: "rect", guides: [] } },
		text: smartArtTextBody(nodes)
	}

	return {
		family: "batch",
		kind: "batch",
		ops: [
			{ family: "shape", kind: "delete", slide, shapes: [id] },
			{ family: "shape", kind: "insert", slide, shape, index }
		]
	}
}

// Convert to Shapes: the diagram `id` (at `index`) replaced by the group the worker read from its drawing.
export function smartArtToShapesOp(
	slide: SlideRef,
	id: number,
	index: number,
	shapes: { readonly shape: PastedShape; readonly relationships: readonly CarriedRelationship[] }
): DeckOp {
	return {
		family: "batch",
		kind: "batch",
		ops: [
			{ family: "shape", kind: "delete", slide, shapes: [id] },
			{
				family: "shape",
				kind: "paste",
				slide,
				shapes: [shapes.shape],
				...(shapes.relationships.length === 0 ? {} : { relationships: shapes.relationships }),
				dx: 0,
				dy: 0,
				ids: [id]
			},
			{ family: "shape", kind: "zOrder", slide, shapes: [id], to: index }
		]
	}
}

// The texts a diagram made from `body` starts with: a node per paragraph that has text, a leading tab per list level
// (newDiagramData's outline), a line break inside a paragraph kept as a paragraph of the node.
export function smartArtTextsOf(body: TextBody | undefined): string[] {
	const texts = outlineLines(body)
		.filter(line => line.text.replaceAll(OUTLINE_BREAK, "").trim() !== "")
		.map(line => "\t".repeat(line.level) + line.text.replaceAll(OUTLINE_BREAK, "\n"))

	return texts.length === 0 ? [""] : texts
}

// Convert to SmartArt: the text shape `id` (at `index`, in `box`) replaced by a diagram of `layout` whose nodes are its
// paragraphs.
export function textToSmartArtOp(
	slide: SlideRef,
	id: number,
	index: number,
	box: Xfrm,
	body: TextBody | undefined,
	layout: SmartArtDefRef,
	name: string
): DeckOp {
	return {
		family: "batch",
		kind: "batch",
		ops: [
			{ family: "shape", kind: "delete", slide, shapes: [id] },
			{
				family: "smartart",
				kind: "insert",
				slide,
				shape: { id, name, hidden: false, kind: "frame", xfrm: upright(box) },
				layout,
				texts: smartArtTextsOf(body)
			},
			{ family: "shape", kind: "zOrder", slide, shapes: [id], to: index }
		]
	}
}
