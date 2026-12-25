import type { Deck, ShapeNode, SlideNode, SourceRef } from "../../model"
import type { TimeNode, TimingTree } from "../../../anim/model"
import { moveTimeNodes, timeNodes } from "../../../anim/prune"
import type { ApplyContext } from "../apply"
import { sameMarkup } from "../../../pptx/sourcePath"
import { heldBytes, isRawPart } from "../ops"
import { fieldless, sameDigest } from "../changes"
import { forEachShape } from "../../shapes"
import { onOwnMarkup } from "./shape"
import { overlayNode, type SlideSourceReading } from "./slide"
import { isRefused } from "../../refusal"
import { sameBytes } from "../../../docx/write/bytes"

// An ODP page's source markup held by an inverse: an undo after a save puts the page back on that markup (as a
// deleted page's restore does), so the next save writes the page as the file had it, edits since then aside.

export function sourceReading(context: ApplyContext): SlideSourceReading | undefined {
	return "readSlides" in context ? (context as SlideSourceReading) : undefined
}

// The shapes of a page as its markup was held, by id.
interface HeldShapes {
	// The element of its page each shape read from it is: an edit since the page was read may have moved the shapes about.
	readonly places: ReadonlyMap<number, number>
	// The markup of its own each other shape read from (one an undo put back), which a save since writes to the page.
	readonly own: ReadonlyMap<number, Uint8Array>
}

const HELD_SHAPES = new WeakMap<Uint8Array, HeldShapes>()

// An ODP page's source markup as it is now (undefined: a page an op made, or no reading here).
export function pageMarkup(node: SlideNode, reading: SlideSourceReading | undefined): Uint8Array | undefined {
	const markup = markupOf(node, reading)
	const own = node.src

	if (markup === undefined || own === undefined) return markup

	const places = new Map<number, number>()
	const apart = new Map<number, Uint8Array>()
	const note = (shapes: readonly ShapeNode[], within: SourceRef | undefined): void => {
		for (const { id, src, children } of shapes) {
			if (src !== undefined && sameMarkup(src, own)) places.set(id, src.node)
			// (A member read from its group's markup is held with it.)
			else if (src !== undefined && reading !== undefined && (within === undefined || !sameMarkup(src, within))) {
				const bytes = heldBytes(reading, src)

				if (bytes instanceof Uint8Array) apart.set(id, bytes)
			}

			if (children !== undefined) note(children, src)
		}
	}

	note(node.shapes, undefined)
	HELD_SHAPES.set(markup, { places, own: apart })

	return markup
}

function markupOf(node: SlideNode, reading: SlideSourceReading | undefined): Uint8Array | undefined {
	const parts = node.src === undefined || reading === undefined ? undefined : reading.rawParts(node)

	return parts === undefined || isRefused(parts) ? undefined : parts[0]?.bytes
}

// The page put back on held markup a save since took out of the file: the slide and its notes read their sources
// there. A refusal's reason when the markup does not read, else what is left to do once the undo has the page's values
// back.
export function onHeldPage(deck: Deck, node: SlideNode, raw: Uint8Array, reading: SlideSourceReading): string | (() => void) {
	const live = markupOf(node, reading)

	if (live !== undefined && sameBytes(live, raw)) return () => undefined

	const read = reading.readSlides(node.ref, [{ name: `/content.xml#${String(node.ref)}`, contentType: "", bytes: raw }])

	if (isRefused(read)) return read.detail ?? read.reason

	const shapes = HELD_SHAPES.get(raw)

	// A shape that read from markup of its own as the page was held, which a save since wrote to the page, does so again:
	// the page as held has none of it.
	if (shapes !== undefined) {
		const { places, own } = shapes
		// (The page may read from held markup now, which another undo put it on.)
		const written = (src: SourceRef): boolean => !isRawPart(src.part) || (node.src !== undefined && sameMarkup(src, node.src))
		const apart = (shapes: readonly ShapeNode[]): ShapeNode[] =>
			shapes.map(shape => {
				if (!places.has(shape.id) && shape.src !== undefined && written(shape.src)) {
					const bytes = own.get(shape.id)
					const read = bytes === undefined ? undefined : reading.readShape(node, bytes)

					if (read === undefined || isRefused(read) || read.src === undefined) return onOwnMarkup(node, shape, reading)

					overlayNode({ ...node, shapes: [shape] }, { ...node, shapes: [read] }, false, new Map([[shape.id, read.src.node]]))
				}

				if (shape.children !== undefined) shape.children = apart(shape.children)

				return shape
			})

		node.shapes = apart(node.shapes)
	}

	if (node.timing !== undefined) ontoHeldTiming(node.timing, read[0]?.timing, reading)

	const page = overlayNode(node, read[0], false, shapes?.places)

	if (page.src === undefined) delete node.src
	else node.src = page.src

	const notes = node.notes === undefined ? undefined : deck.nodes.get(node.notes)

	if (notes !== undefined && read[1] !== undefined) {
		const held = overlayNode(notes, read[1], false)

		if (held.src === undefined) delete notes.src
		else notes.src = held.src
	}

	return () => {
		const now = deck.nodes.get(node.ref)

		if (now !== undefined && shapes !== undefined && read[0] !== undefined) ontoHeldShapes(now, read[0], shapes.places)
	}
}

// The shapes an undo since put on markup of their own, back on the elements they were on the held page: where they read
// the same, those hold all of them (a table's comments), at the text's size of the page.
function ontoHeldShapes(node: SlideNode, held: SlideNode, places: HeldShapes["places"]): void {
	const elements = new Map<number, ShapeNode>()

	forEachShape(held.shapes, shape => {
		if (shape.src !== undefined) elements.set(shape.src.node, shape)
	})
	forEachShape(node.shapes, shape => {
		const at = elements.get(places.get(shape.id) ?? -1)

		if (shape.src === undefined || node.src === undefined || sameMarkup(shape.src, node.src) || at === undefined) return
		if (!sameContent(shape, at)) return

		shape.src = at.src as SourceRef
		if (at.text !== undefined) shape.text = at.text
		if (at.frame?.kind === "table") shape.frame = at.frame
	})
}

// Whether two readings of a shape are the same but for the ids they number its shapes and fields by, and its box (the undo
// puts that back after, and a shape's own element is written with any).
function sameContent(a: ShapeNode, b: ShapeNode): boolean {
	const { id: _idA, xfrm: _boxA, text: textA, frame: frameA, children: membersA = [], ...ownA } = a
	const { id: _idB, xfrm: _boxB, text: textB, frame: frameB, children: membersB = [], ...ownB } = b
	const cells = (frame: ShapeNode["frame"]): unknown =>
		frame?.kind !== "table"
			? frame
			: {
					...frame.table,
					rows: frame.table.rows.map(row => ({ ...row, cells: row.cells.map(cell => ({ ...cell, text: fieldless(cell.text) })) }))
				}

	return (
		sameDigest(ownA, ownB) &&
		sameDigest(fieldless(textA), fieldless(textB)) &&
		sameDigest(cells(frameA), cells(frameB)) &&
		membersA.length === membersB.length &&
		membersA.every((member, k) => sameContent(member, membersB[k] as ShapeNode))
	)
}

// The page's timing moved onto the timing the held markup reads as: a sequence both have byte for byte node for node, the
// effects of any other as the bytes they are now.
function ontoHeldTiming(timing: TimingTree, held: TimingTree | undefined, reading: SlideSourceReading): void {
	const bytes = (src: SourceRef | undefined): Uint8Array | undefined => {
		const own = src === undefined ? undefined : heldBytes(reading, src)

		return own instanceof Uint8Array ? own : undefined
	}
	const places = new Map<TimeNode, SourceRef>()

	if (held?.src !== undefined) places.set(timing.root, held.src)

	timing.root.ctn.children.forEach((sequence, k) => {
		const from = sequence.ctn.src
		const to = held?.root.ctn.children[k]?.ctn.src
		const now = bytes(from)
		const then = bytes(to)

		if (from === undefined || to === undefined || now === undefined || then === undefined || !sameBytes(now, then)) return

		for (const each of timeNodes(sequence)) {
			const src = each.ctn.src

			if (src !== undefined && sameMarkup(src, from)) places.set(each, { ...to, node: to.node + src.node - from.node })
		}
	})

	moveTimeNodes(timing, node => places.get(node), bytes)

	if (held?.src === undefined) delete timing.src
	else timing.src = held.src
}
