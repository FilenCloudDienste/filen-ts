import type { ShapeNode, SlideNode } from "../../model"
import type { ApplyContext } from "../apply"

// ODP: the date, footer and slide number a page shows are its master's frames (the model's synthetic shapes), so a
// page an op puts on another master shows that one's.

// The engine's half: the footers `slide`'s master shows on it, with ids above every one on the slide.
export interface MasterFooterReading {
	masterFooters(slide: SlideNode): ShapeNode[]
}

// The footers a slide shows as they are now, by their place among its shapes: an inverse puts them back there.
export type HeldFooters = readonly (readonly [number, ShapeNode])[]

export function heldFooters(slide: SlideNode): HeldFooters {
	return [...slide.shapes.entries()].flatMap(([index, shape]) => (shape.synthetic === true ? [[index, { ...shape }] as const] : []))
}

export function restoreFooters(slide: SlideNode, held: HeldFooters): void {
	const shapes = slide.shapes.filter(shape => shape.synthetic !== true)

	for (const [index, shape] of held) shapes.splice(index, 0, shape)

	slide.shapes = shapes
}

// The slide's footers read from the master it is on now. One of a kind the slide showed takes that one's id and place
// among the shapes, so an index an earlier inverse holds still names the same place; the others go last.
export function showMasterFooters(slide: SlideNode, context: ApplyContext): void {
	const reading = context as ApplyContext & Partial<MasterFooterReading>

	if (reading.masterFooters === undefined) return

	const footers = reading.masterFooters(slide)
	const shapes = slide.shapes.flatMap(shape => {
		if (shape.synthetic !== true) return [shape]

		const at = footers.findIndex(footer => footer.ph?.type === shape.ph?.type)

		return at === -1 ? [] : footers.splice(at, 1).map(footer => ({ ...footer, id: shape.id }))
	})

	slide.shapes = [...shapes, ...footers]
}
