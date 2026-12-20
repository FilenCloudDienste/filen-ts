import type { Deck, ShapeNode, SlideNode, SlideRef, TextBody } from "./model"
import { DEFAULT_PRESENTATION_BUDGETS } from "./budget"

const MAX_GROUP_DEPTH = DEFAULT_PRESENTATION_BUDGETS.groupDepth

// Slide-number fields (a:fld type="slidenum", ODF text:page-number) show the slide's place in the deck, which the
// layout reads when it lays a body out: a reorder, an add, a duplicate or a delete changes what slides after it show
// without touching them. renumberedSlides names the ones whose render that leaves stale.

const SLIDE_NUMBER = "slidenum"

export function bodyShowsNumber(body: TextBody | undefined): boolean {
	if (body === undefined) return false

	for (const paragraph of body.paragraphs)
		for (const run of paragraph.runs) if (run.kind === "fld" && run.type === SLIDE_NUMBER) return true

	return false
}

// Whether a painted shape of `shapes` shows a slide number: a hidden shape hides its group's children with it, and the
// walk stops at the first one (to the group depth the readers admit: shapes.ts).
function shapesShowNumber(shapes: readonly ShapeNode[], placeholders: boolean, depth = 0): boolean {
	if (depth > MAX_GROUP_DEPTH) return false

	for (const shape of shapes) {
		if (shape.hidden === true || (!placeholders && shape.ph !== undefined)) continue
		if (bodyShowsNumber(shape.text)) return true
		if (shape.frame?.kind === "table" && shape.frame.table.rows.some(row => row.cells.some(cell => bodyShowsNumber(cell.text))))
			return true
		if (shape.children !== undefined && shapesShowNumber(shape.children, placeholders, depth + 1)) return true
	}

	return false
}

// Whether `node` paints a slide number: a field in its own shapes, or in the shapes its layout and master paint on it
// (their own art, never their placeholders, while every level below lets master shapes show: render/slide.ts).
// `inherited` holds the answer per layout and master across one call.
function showsNumber(deck: Deck, node: SlideNode, inherited: Map<SlideNode, boolean>): boolean {
	if (shapesShowNumber(node.shapes, true)) return true

	let below: SlideNode = node

	for (let depth = 0; depth < 3 && below.showMasterShapes && below.parent !== undefined; depth++) {
		const level = deck.nodes.get(below.parent)

		if (level === undefined) return false

		let shows = inherited.get(level)

		if (shows === undefined) {
			shows = shapesShowNumber(level.shapes, false)
			inherited.set(level, shows)
		}

		if (shows) return true

		below = level
	}

	return false
}

// Whether `node` paints a slide number, from its own shapes or those of the levels it is drawn on.
export function slideShowsNumber(deck: Deck, node: SlideNode): boolean {
	return node.kind === "slide" && showsNumber(deck, node, new Map())
}

// The slides of the deck whose place changed since the slide list was `before` and that may paint a slide number: the
// ones whose render and thumbnail a list change left stale. A slide not in `before` (added) is new to the page anyway.
// A moved slide not parsed is named too: residency lets rendered slides go while their thumbnails stay cached, and
// reading one back only to answer would cost more than the stale mark it saves (a holder with nothing cached ignores it).
export function renumberedSlides(deck: Deck, before: readonly SlideRef[]): SlideRef[] {
	const out: SlideRef[] = []
	const inherited = new Map<SlideNode, boolean>()
	const was = new Map<SlideRef, number>()

	for (const [index, ref] of before.entries()) was.set(ref, index)

	for (const [index, ref] of deck.slides.entries()) {
		const at = was.get(ref)

		if (at === undefined || at === index) continue

		const node = deck.nodes.get(ref)

		if (node === undefined || (node.kind === "slide" && showsNumber(deck, node, inherited))) out.push(ref)
	}

	return out
}
