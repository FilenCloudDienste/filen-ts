import { inheritLevels, masterPlaceholder, placeholderClass } from "./inherit"
import type { Deck, ShapeNode, SlideNode, Xfrm } from "./model"

// The box an ODP placeholder is laid out in (Reset Slide): its master page's frame of its class (title, outline, footers),
// as LibreOffice places a presentation object, else its presentation page layout's. Where the slide or its page layout has
// several content placeholders none is the master's one outline: each takes a box of the page layout (contentBox). A
// picture is fitted into the box, its proportions kept. Undefined when no box fits, and for a table, whose size is its
// rows' and columns'.
export function odpLayoutBox(deck: Deck, slide: SlideNode, shape: ShapeNode): Xfrm | undefined {
	if (shape.ph === undefined || slide.kind !== "slide" || shape.frame?.kind === "table") return undefined

	const layout = slide.parent === undefined ? undefined : deck.nodes.get(slide.parent)
	const master = layout?.parent === undefined ? undefined : deck.nodes.get(layout.parent)
	const kind = placeholderClass(shape.ph.type)
	const sameClass = (node: SlideNode | undefined): readonly ShapeNode[] =>
		(node?.shapes ?? []).filter(each => each.ph !== undefined && placeholderClass(each.ph.type) === kind)
	const siblings = sameClass(slide)
	const slots = sameClass(layout)
	// The layouts LibreOffice writes often hold generic 4:3 boxes unrelated to the page, some of a negative size: they are
	// taken only when all of them lie on the page.
	const usable = slots.every(({ xfrm }) => xfrm !== undefined && onPage(deck, xfrm))

	if (kind === "body" && (siblings.length > 1 || slots.length > 1)) {
		const box = usable && siblings.length <= slots.length ? contentBox(deck, slide, siblings, slots, shape) : undefined

		return box === undefined ? undefined : fitted(shape, box)
	}

	const own = masterPlaceholder(master, shape)?.xfrm

	if (own !== undefined && own.cx > 0 && own.cy > 0) return fitted(shape, own)

	const box = usable ? slots[0]?.xfrm : undefined

	return box === undefined ? undefined : fitted(shape, box)
}

// The box a placeholder is drawn in: its own, else its layout's or master's (one added this session has none until saved).
export function shownBox(deck: Deck, slide: SlideNode, shape: ShapeNode): Xfrm | undefined {
	return shape.xfrm ?? inheritLevels(deck, slide, shape).levels.find(level => level.shape.xfrm !== undefined)?.shape.xfrm
}

function onPage(deck: Deck, box: Xfrm): boolean {
	return box.cx > 0 && box.cy > 0 && box.x >= 0 && box.y >= 0 && box.x + box.cx <= deck.size.cx && box.y + box.cy <= deck.size.cy
}

// The page layout's box of one of a slide's content placeholders. ODF does not say which is whose: those of one type
// (outline, graphic…) are paired first, the nearest first, those equally near in order.
function contentBox(
	deck: Deck,
	slide: SlideNode,
	siblings: readonly ShapeNode[],
	slots: readonly ShapeNode[],
	shape: ShapeNode
): Xfrm | undefined {
	const pairs = siblings
		.flatMap(sibling => {
			const shown = shownBox(deck, slide, sibling)

			return slots.map(slot => ({
				sibling,
				slot,
				other: sibling.ph?.type === slot.ph?.type ? 0 : 1,
				apart: distance(shown, slot.xfrm)
			}))
		})
		.sort((a, b) => a.other - b.other || a.apart - b.apart)
	const taken = new Set<ShapeNode>()

	for (const { sibling, slot } of pairs) {
		if (taken.has(sibling) || taken.has(slot)) continue
		if (sibling.id === shape.id) return slot.xfrm

		taken.add(sibling)
		taken.add(slot)
	}

	return undefined
}

// Between two boxes' centres; one without a box is the last to be paired.
function distance(a: Xfrm | undefined, b: Xfrm | undefined): number {
	return a === undefined || b === undefined
		? Number.MAX_VALUE
		: Math.hypot(a.x + a.cx / 2 - b.x - b.cx / 2, a.y + a.cy / 2 - b.y - b.cy / 2)
}

function fitted(shape: ShapeNode, box: Xfrm): Xfrm {
	const { cx: width, cy: height } = shape.xfrm ?? box

	if (shape.kind !== "pic" || width <= 0 || height <= 0) return { ...box }

	const scale = Math.min(box.cx / width, box.cy / height)
	const cx = Math.round(width * scale)
	const cy = Math.round(height * scale)

	return { ...box, x: box.x + Math.round((box.cx - cx) / 2), y: box.y + Math.round((box.cy - cy) / 2), cx, cy }
}
