import { FIELD_HITS } from "../fields/hits"
import { DRAWING_HITS } from "../objects/hits"
import { MACRO_DRAWING_HITS } from "../objects/macroDrawings"
import { FORM_HITS } from "../forms/hits"
import { EQUATION_HITS } from "../math/hits"
import { TABLE_CELL_HITS, TABLE_HITS } from "../edit/tables/hits"
import { NOTE_REF_HITS } from "../stories/noteHits"
import type { PagedEditor } from "./editor"

// What sits on the pages besides text, for pointer input: each feature's provider finds its objects at a page
// point (pictures and shapes, content controls, comment anchors, fields), and a view hands a press to the
// feature's handler before placing the caret (DocxEditor `interactions`).

export type ObjectHitKind =
	| "drawing"
	| "control"
	| "commentMarker"
	| "field"
	| "noteRef"
	| "equation"
	| "tableBorder"
	| "tableCell"
	| "macroDrawing"

export interface ObjectHit {
	readonly kind: ObjectHitKind
	// The story (index) and position of the object in that story's editing document.
	readonly story: number
	readonly pos: number
	// Given for a control where a caret at the press (`pos` in the reflowed view) or at the control's end would be in
	// another one touching it: the end of its content, for a selection from `pos`, or `atom`, for a legacy form field
	// selected as a node.
	readonly end?: number
	readonly atom?: true
	// The object's box on the page (page coordinates), for selection frames and handles.
	readonly box?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
	// A part of the object (a resize handle, a checkbox glyph, the grid column a table border ends: "column:2", a
	// cell's edge: "edge:top"), as the provider names it.
	readonly part?: string
}

export interface ObjectHitProvider {
	readonly kind: ObjectHitKind
	// The object at page point (x, y) of page `page`, or undefined. Called on presses only. `zoom`: screen px per
	// page px, for providers whose grab distance is a screen distance.
	hit(editor: PagedEditor, page: number, x: number, y: number, zoom?: number): ObjectHit | undefined
	// Asked only when hitObject's `accept` names its kind (one covering whole areas of the pages, wanted by a mode).
	readonly onRequest?: boolean
}

// In the order they are asked: the first hit wins.
export const OBJECT_HIT_PROVIDERS: readonly ObjectHitProvider[] = [
	...MACRO_DRAWING_HITS,
	...FORM_HITS,
	...DRAWING_HITS,
	...TABLE_HITS,
	...EQUATION_HITS,
	...NOTE_REF_HITS,
	...FIELD_HITS,
	...TABLE_CELL_HITS
]

// `accept`: the kinds asked for (every kind but those asked on request without it); the others' providers are not
// asked.
export function hitObject(
	editor: PagedEditor,
	page: number,
	x: number,
	y: number,
	zoom = 1,
	accept?: (kind: ObjectHitKind) => boolean
): ObjectHit | undefined {
	for (const provider of OBJECT_HIT_PROVIDERS) {
		if (accept === undefined ? provider.onRequest === true : !accept(provider.kind)) continue

		const hit = provider.hit(editor, page, x, y, zoom)

		if (hit !== undefined) return hit
	}

	return undefined
}
