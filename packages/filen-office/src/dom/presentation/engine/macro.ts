import { sliceClock, type SliceClock } from "../../../core/opc/index"
import {
	PresentationError,
	type ShapeNode,
	type ShapeRef,
	type SlideNode,
	type SlideRef,
	type TextBody
} from "../../../core/presentation/model"
import { outlineRole } from "../../../core/presentation/outline"
import { placeholderChain } from "../../../core/presentation/render/resolve"
import type { CallContext, EngineSession, MacroCapability } from "../engine"
import type { MacroDeckShapeInfo, MacroDeckSlideInfo } from "../protocol"
import { isFlatOdpDeck, odpSealing } from "./open/odp"
import { pptxParts } from "./open/pptx"
import { useSlide } from "./residency"
import { viewParts, type ViewParts } from "./view"

// What a macro run reads of the deck: each slide's own top-level shapes with their names, kinds, boxes (a
// placeholder's inherited one when it has none), visibility and text as PowerPoint's TextRange.Text gives it, and a
// shape's text body for the page to build a new one from. Read from the session's model when asked, never kept.

// Levels of the placeholder chain a box is looked up along (slide, layout, master).
const CHAIN_DEPTH = 8
// Groups are walked at most this deep, as the outline walks them.
const GROUP_DEPTH = 128

async function nodeOf(
	session: EngineSession,
	parts: ViewParts | undefined,
	ref: SlideRef,
	clock: SliceClock
): Promise<SlideNode | undefined> {
	const node = session.deck.nodes.get(ref) ?? (parts === undefined ? undefined : await parts.slide(ref, clock))

	if (node !== undefined) useSlide(session, ref)

	return node
}

// The layout and master above `node` parsed, so the placeholder chain reads them.
async function parentsOf(session: EngineSession, parts: ViewParts | undefined, node: SlideNode, clock: SliceClock): Promise<void> {
	let at: SlideNode | undefined = node

	for (let depth = 0; at?.parent !== undefined && depth < CHAIN_DEPTH; depth++) {
		at = session.deck.nodes.get(at.parent) ?? (parts === undefined ? undefined : await parts.slide(at.parent, clock))
	}
}

// Every shape id under `shapes`, groups' members included.
function shapeIds(shapes: readonly ShapeNode[]): number[] {
	const ids: number[] = []
	const stack: { readonly shapes: readonly ShapeNode[]; readonly depth: number }[] = [{ shapes, depth: 0 }]

	for (let level = stack.pop(); level !== undefined; level = stack.pop()) {
		for (const shape of level.shapes) {
			ids.push(shape.id)

			if (shape.children !== undefined && level.depth < GROUP_DEPTH) stack.push({ shapes: shape.children, depth: level.depth + 1 })
		}
	}

	return ids
}

// A body's text as TextRange.Text reads it: paragraphs separated by "\r", a line break as "\v".
export function macroBodyText(body: TextBody): string {
	return body.paragraphs.map(paragraph => paragraph.runs.map(run => (run.kind === "br" ? "\v" : run.text)).join("")).join("\r")
}

// Whether the shape has a text frame: a body, or a plain shape (which takes text when typed into).
function hasTextFrame(shape: ShapeNode): boolean {
	return shape.text !== undefined || (shape.kind === "sp" && shape.frame === undefined)
}

function shapeInfo(session: EngineSession, node: SlideNode, shape: ShapeNode): MacroDeckShapeInfo {
	let xfrm = shape.xfrm

	if (xfrm === undefined && shape.ph !== undefined) {
		for (const level of placeholderChain(session.deck, node, shape)) {
			if (level.shape.xfrm !== undefined) {
				xfrm = level.shape.xfrm
				break
			}
		}
	}

	return {
		id: shape.id,
		name: shape.name,
		kind: outlineRole(shape),
		...(xfrm === undefined ? {} : { xfrm: { ...xfrm } }),
		hidden: shape.hidden,
		text: shape.text === undefined ? (hasTextFrame(shape) ? "" : undefined) : macroBodyText(shape.text),
		...(shape.locks?.noChangeAspect === true ? { lockAspect: true } : {})
	}
}

// Every slide in order, or with `only` just that slide (none when the deck no longer has it). A slide still parsed at
// the revision `known` gives for it answers `unchanged`, unread, as does one `known` names that the session let go of:
// only a slide no edit touched is let go of, and it parses again as it was read.
async function macroDeck(context: CallContext, known?: ReadonlyMap<SlideRef, number>, only?: SlideRef): Promise<MacroDeckSlideInfo[]> {
	const session = context.session
	const deck = session.deck
	const parts = viewParts(deck)
	const pptx = pptxParts(deck)
	const releases = pptx !== undefined
	const clock = sliceClock(context.slicing)
	const out: MacroDeckSlideInfo[] = []
	const refs = only === undefined ? deck.slides : deck.slides.includes(only) ? [only] : []

	for (const ref of refs) {
		if (context.signal.aborted) throw new PresentationError("aborted", "macroDeck")
		if (clock.due) await clock.pause()

		const parsed = deck.nodes.get(ref)
		const held = known?.get(ref)
		const slideId = only === undefined ? pptx?.assignSlideId(ref) : undefined
		const id = slideId === undefined ? {} : { slideId }

		if (held !== undefined && (parsed === undefined ? releases : parsed.revision === held)) {
			out.push({ ref, ...id, revision: held, unchanged: true })
			continue
		}

		const node = await nodeOf(session, parts, ref, clock)

		if (node === undefined) throw new PresentationError("notImplemented", "macroDeck")

		await parentsOf(session, parts, node, clock)

		const shapes: MacroDeckShapeInfo[] = []

		for (const shape of node.shapes) {
			// An ODP master's field shown on the slide is no element of the slide.
			if (shape.synthetic !== true) shapes.push(shapeInfo(session, node, shape))
		}

		out.push({ ref, ...id, revision: node.revision, name: node.name ?? "", shapes, ids: shapeIds(node.shapes) })
	}

	return out
}

// The shape's text body as the model holds it: an empty one for a plain shape without text, null for a shape that has
// no text frame (a picture, a group, a frame, a connector) or that the slide does not have.
async function macroText(context: CallContext, target: ShapeRef): Promise<TextBody | null> {
	const session = context.session

	if (!session.deck.slides.includes(target.slide)) throw new PresentationError("notFound", "slide")

	const node = await nodeOf(session, viewParts(session.deck), target.slide, sliceClock(context.slicing))
	const shape = node?.shapes.find(each => each.id === target.id && each.synthetic !== true)

	if (shape === undefined || !hasTextFrame(shape)) return null

	return shape.text ?? { bodyPr: {}, paragraphs: [] }
}

// The package a password-encrypted OpenDocument deck holds decrypted (as last opened or saved), or a flat one holds
// unflattened (its Basic/ parts drawn from office:scripts), for its macros to be read from. null for any other deck,
// whose stored file is read instead.
async function macroPackage(context: CallContext): Promise<{ readonly bytes: Uint8Array } | null> {
	const session = context.session
	const deck = session.deck
	const archive = session.package.archive

	if (session.package.format !== "odp" || archive === undefined) return null
	if (deck.protection.encrypted === undefined && odpSealing(deck) === undefined && !isFlatOdpDeck(deck)) return null

	const bytes = await archive.source.read(0, archive.source.size)

	if (context.signal.aborted) throw new PresentationError("aborted", "macroPackage")

	// A copy of its own: the answer transfers it, and the read may be a view of the package itself.
	return { bytes: bytes.slice() }
}

export const macroCapability: MacroCapability = {
	macroPackage: context => macroPackage(context),
	macroDeck: (context, known, only) => macroDeck(context, known, only),
	macroText: (context, target) => macroText(context, target)
}
