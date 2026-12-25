import type { Deck, ShapeNode, SlideNode, SourceRef } from "../../model"
import type { TimeNode, TimingTree } from "../../../anim/model"
import { moveTimeNodes, timeNodes } from "../../../anim/prune"
import type { ApplyContext } from "../apply"
import { overlayNode, type SlideSourceReading } from "./slide"
import { heldBytes, isRawPart, type RawPart } from "../ops"
import { isRefused } from "../../refusal"
import { sameBytes } from "../../../docx/write/bytes"
import { sameDocument, visitSources } from "../../../pptx/sourcePath"
import { decodeUtf8 } from "../../../xml/index"

// An ODP page's source markup held by an inverse: an undo after a save puts the page back on that markup (as a
// deleted page's restore does), so the next save writes the page as the file had it, edits since then aside.

export function sourceReading(context: ApplyContext): SlideSourceReading | undefined {
	return "readSlides" in context ? (context as SlideSourceReading) : undefined
}

// An ODP page's source markup as it is now (undefined: a page an op made, or no reading here).
export function pageMarkup(node: SlideNode, reading: SlideSourceReading | undefined): Uint8Array | undefined {
	const parts = node.src === undefined || reading === undefined ? undefined : reading.rawParts(node)

	return parts === undefined || isRefused(parts) ? undefined : parts[0]?.bytes
}

// The page put back on held markup a save since took out of the file: the slide and its notes read their sources
// there, and what that markup does not hold (a shape grouped or ungrouped before, an effect added before) reads from the
// page as it is now. A refusal's reason when the markup does not read.
export function onHeldPage(deck: Deck, node: SlideNode, raw: Uint8Array, reading: SlideSourceReading): string | undefined {
	const live = pageMarkup(node, reading)

	if (live !== undefined && sameBytes(live, raw)) return undefined

	const held = (bytes: Uint8Array): readonly RawPart[] => [{ name: `/content.xml#${String(node.ref)}`, contentType: "", bytes }]
	const read = reading.readSlides(node.ref, held(raw))

	if (isRefused(read)) return read.detail ?? read.reason

	const from = node.src
	// The page as it is now, held too once a shape needs it.
	let now: SourceRef | undefined
	const unmatched = (shape: ShapeNode): SourceRef | undefined => {
		const src = shape.src

		if (src === undefined || from === undefined || isRawPart(src.part)) return src
		if (live === undefined || !sameDocument(src, from)) return undefined

		if (now === undefined) {
			const page = reading.readSlides(node.ref, held(live))

			now = isRefused(page) ? undefined : page[0]?.src
		}

		const to = now

		if (to === undefined) return undefined

		const { children: _children, ...own } = shape

		visitSources(own, ref => (sameDocument(ref, from) ? { ...to, node: ref.node } : ref))

		return own.src
	}

	// An element's bytes, without the declarations it is given to be read on its own.
	const markup = ({ src }: ShapeNode): string | undefined => {
		const bytes = src === undefined ? undefined : reading.sourceBytes(src)

		return bytes instanceof Uint8Array ? decodeUtf8(bytes).replace(/\sxmlns(?::[\w.-]+)?="[^"]*"/gu, "") : undefined
	}

	if (node.timing !== undefined) ontoHeldTiming(node.timing, read[0]?.timing, reading)

	const page = overlayNode(node, read[0], { unmatched, markup })

	if (page.src === undefined) delete node.src
	else node.src = page.src

	const notes = node.notes === undefined ? undefined : deck.nodes.get(node.notes)

	if (notes !== undefined && read[1] !== undefined) {
		const held = overlayNode(notes, read[1], { unmatched, markup })

		if (held.src === undefined) delete notes.src
		else notes.src = held.src
	}

	return undefined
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

			if (src !== undefined && sameDocument(src, from)) places.set(each, { ...to, node: to.node + src.node - from.node })
		}
	})

	moveTimeNodes(timing, node => places.get(node), bytes)

	if (held?.src === undefined) delete timing.src
	else timing.src = held.src
}
