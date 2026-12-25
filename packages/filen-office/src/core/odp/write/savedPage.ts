import type { TimeNode } from "../../anim/model"
import { timeNodes } from "../../anim/prune"
import type { ShapeNode, SlideNode, SourceRef } from "../../presentation/model"

// A page as a save read it, by the sources of what it held: the page the save writes holds the same shapes and time
// nodes in the same order, so the rebase onto its file (rebase.ts) finds what each source became there, whatever the
// session did to the page while the file uploaded.

export interface SavedShape {
	readonly id: number
	readonly kind: ShapeNode["kind"]
	readonly src: SourceRef | undefined
	// Its text and frame as the model held them (an edit or an undo gives a shape others).
	readonly text: ShapeNode["text"]
	readonly frame: ShapeNode["frame"]
	// The image it showed (imageOf).
	readonly image: string | undefined
	// The sources of its paragraphs and cells (textSources).
	readonly texts: readonly (SourceRef | undefined)[]
	readonly children: readonly SavedShape[]
}

export interface SavedTime {
	readonly id: number
	readonly kind: TimeNode["kind"]
	readonly src: SourceRef | undefined
	readonly children: number
	readonly afterEffects: number
}

export interface SavedPage {
	readonly src: SourceRef | undefined
	readonly background: SlideNode["background"]
	readonly shapes: readonly SavedShape[]
	readonly notes: { readonly src: SourceRef | undefined; readonly shapes: readonly SavedShape[] } | undefined
	readonly timing: readonly SavedTime[]
}

export function savedPage(node: SlideNode, notes: SlideNode | undefined): SavedPage {
	return {
		src: node.src,
		background: node.background,
		shapes: savedShapes(node.shapes),
		notes: notes === undefined ? undefined : { src: notes.src, shapes: savedShapes(notes.shapes) },
		timing: timeNodes(node.timing?.root).map(time => ({
			id: time.ctn.id,
			kind: time.kind,
			src: time.ctn.src,
			children: time.ctn.children.length,
			afterEffects: time.ctn.subTnLst?.length ?? 0
		}))
	}
}

function savedShapes(shapes: readonly ShapeNode[]): SavedShape[] {
	return writtenShapes(shapes).map(shape => ({
		id: shape.id,
		kind: shape.kind,
		src: shape.src,
		text: shape.text,
		frame: shape.frame,
		image: imageOf(shape),
		texts: textSources(shape).map(text => text.src),
		children: savedShapes(shape.children ?? [])
	}))
}

// The image a picture shows: its part or the registry id of one an edit inserted.
export function imageOf({ kind, props }: ShapeNode): string | undefined {
	const fill = kind === "pic" ? props?.fill : undefined

	return fill === undefined || fill === "none" || fill.kind !== "picture" ? undefined : `${String(fill.inserted)} ${String(fill.part)}`
}

// The shapes a page holds elements for (not the ones the reader shows from elsewhere).
export function writtenShapes(shapes: readonly ShapeNode[]): ShapeNode[] {
	return shapes.filter(shape => shape.synthetic !== true)
}

// What names sources in a shape's text: its paragraphs, or its table's cells, each before its own paragraphs.
export function textSources(shape: ShapeNode): { src?: SourceRef }[] {
	const out: { src?: SourceRef }[] = [...(shape.text?.paragraphs ?? [])]

	if (shape.frame?.kind === "table")
		for (const row of shape.frame.table.rows) for (const cell of row.cells) out.push(cell, ...cell.text.paragraphs)

	return out
}

// A source ref as a key ("" for none).
export function refKey(src: SourceRef | undefined): string {
	return src?.format === "odp" ? [src.part, src.fragment, src.epoch, src.node].join("\u0000") : ""
}
