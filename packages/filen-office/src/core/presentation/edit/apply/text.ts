import { resolveShape } from "../../inherit"
import {
	refused,
	type Deck,
	type Paragraph,
	type Refused,
	type RunProps,
	type ShapeNode,
	type ShapeRef,
	type ShapeStyleRefs,
	type SlideNode,
	type SourceRef,
	type TextBody
} from "../../model"
import type { ApplyContext, ApplyFamily, ApplyResult, Inverse, Touch } from "../apply"
import { copyMarkup } from "../markupScale"
import { cloneModel, digestOf, fieldless, findShape, sameDigest } from "../changes"
import { matcherOf, replaceInBody } from "../find"
import type { DeckOp, OpOf, TextOp } from "../ops"
import { applyShape, moveLock, type SourceReading } from "./shape"
import { withGluedEnds } from "./connectors"
import { applyTable, replaceInFrame } from "./table"
import { remapParagraphs } from "./timing"
import { odpParagraphTargets } from "../../../anim/odf"
import { parseXml, type XmlDocument } from "../../../xml/index"
import { isRefused } from "../../refusal"
import { checkTextBody } from "../xmlText"
import { sameBytes } from "../../../docx/write/bytes"
import { passesOn, withLevelStyles } from "../levelStyle"

// The text ops on the model, in place. setText puts a whole new body on one shape; its inverse is a setText of the
// body it had, with the shape's source markup as bytes when that body came from the source (`raw`), so an undo after
// a save's rebase re-reads the body from those bytes instead of naming paragraphs of a document that is gone. A body
// built on the page from a TextSeed names source paragraphs of the epoch it was seeded in: a stale ref is rebound to
// the live paragraph with the same content, or dropped (the paragraph is written from the model); content kept as
// source with a stale ref cannot be written and refuses the op. setAutofitResult writes the worker's autofit result
// (normAutofit's fontScale and lnSpcReduction, spAutoFit's height). replace replaces a query in several bodies as one
// step (edit/find.ts). setStyleColor is a setStyle (pptx) or a setText (ODP) of what the shape holds with its colour.

type SetText = OpOf<"text"> & { kind: "setText" }
type SetAutofit = OpOf<"text"> & { kind: "setAutofitResult" }
type Replace = OpOf<"text"> & { kind: "replace" }
type SetStyleColor = OpOf<"text"> & { kind: "setStyleColor" }

const AUTOFIT_UNIT = 100_000

function reading(context: ApplyContext): SourceReading | undefined {
	return "readShape" in context ? (context as SourceReading) : undefined
}

function textTouch(target: ShapeRef): Touch {
	return { kind: "shape", slide: target.slide, shape: target.id, dirt: { kind: "text" } }
}

// The shape a text op edits: parsed, of a kind that holds a body, not locked.
function editable(deck: Deck, target: ShapeRef): { readonly node: SlideNode; readonly shape: ShapeNode } | Refused {
	const node = deck.nodes.get(target.slide)

	if (node === undefined) return refused("notFound", `slide ${String(target.slide)} is not parsed`)

	const shape = findShape(node.shapes, target.id)?.shape

	if (shape === undefined) return refused("notFound", `shape ${String(target.id)}`)
	if (shape.kind !== "sp") return refused("unsupported", `a ${shape.kind} holds no text body`)
	if (shape.lock !== undefined) return refused("locked", shape.lock)

	return { node, shape }
}

function live(src: SourceRef, context: ApplyContext): boolean {
	return !isRefused(context.sourceBytes(src))
}

function paragraphDigest(paragraph: Paragraph): string {
	return digestOf({ pPr: paragraph.pPr, runs: paragraph.runs, endRPr: paragraph.endRPr })
}

function staleOpaque(paragraph: Paragraph, context: ApplyContext): boolean {
	return paragraph.runs.some(run => run.kind === "opaque" && !live(run.src, context))
}

// The op's body with every source ref live: a stale paragraph ref takes the live ref of a current paragraph with the
// same content (each once), or goes; a stale ref of kept content refuses.
function rebind(body: TextBody, current: TextBody | undefined, context: ApplyContext): TextBody | Refused {
	const stale = body.paragraphs.some(
		paragraph => (paragraph.src !== undefined && !live(paragraph.src, context)) || staleOpaque(paragraph, context)
	)

	if (!stale) return body

	const candidates = new Map<string, Paragraph[]>()

	for (const paragraph of current?.paragraphs ?? []) {
		if (paragraph.src === undefined || !live(paragraph.src, context)) continue

		const key = paragraphDigest(paragraph)
		const list = candidates.get(key)

		if (list === undefined) candidates.set(key, [paragraph])
		else list.push(paragraph)
	}

	const paragraphs: Paragraph[] = []
	const kept = keptContent(current, context)

	for (const paragraph of body.paragraphs) {
		if ((paragraph.src === undefined || live(paragraph.src, context)) && !staleOpaque(paragraph, context)) {
			paragraphs.push(paragraph)
			continue
		}

		const match = candidates.get(paragraphDigest(paragraph))?.shift()

		if (match !== undefined) {
			// Its kept content is its own: never bound into another paragraph too.
			for (const run of match.runs) {
				if (run.kind !== "opaque") continue

				const list = kept.get(digestOf(run))
				const at = list?.indexOf(run.src) ?? -1

				if (at >= 0) list?.splice(at, 1)
			}

			paragraphs.push(match)
			continue
		}

		const runs = staleOpaque(paragraph, context) ? liveRuns(paragraph, kept, context) : paragraph.runs

		if (runs === undefined) return refused("stale", "content kept as source of another epoch")

		const { src: _stale, ...rest } = paragraph

		paragraphs.push(paragraph.src !== undefined && live(paragraph.src, context) ? { ...paragraph, runs } : { ...rest, runs })
	}

	return { ...body, paragraphs }
}

// The kept content of the current body by its digest (its text; source refs left out), in body order, with live refs.
function keptContent(body: TextBody | undefined, context: ApplyContext): Map<string, SourceRef[]> {
	const out = new Map<string, SourceRef[]>()

	for (const paragraph of body?.paragraphs ?? []) {
		for (const run of paragraph.runs) {
			if (run.kind !== "opaque" || !live(run.src, context)) continue

			const key = digestOf(run)
			const list = out.get(key)

			if (list === undefined) out.set(key, [run.src])
			else list.push(run.src)
		}
	}

	return out
}

// A paragraph's runs with each stale kept content bound to the next live one alike in the current body (kept content
// is never edited, only moved or deleted with its paragraph); undefined when one has none left.
function liveRuns(paragraph: Paragraph, kept: Map<string, SourceRef[]>, context: ApplyContext): Paragraph["runs"] | undefined {
	const runs: Paragraph["runs"] = []

	for (const run of paragraph.runs) {
		if (run.kind !== "opaque" || live(run.src, context)) {
			runs.push(run)
			continue
		}

		const src = kept.get(digestOf(run))?.shift()

		if (src === undefined) return undefined

		runs.push({ ...run, src })
	}

	return runs
}

// The source markup of a shape whose body is (partly) source, for an inverse; undefined when nothing in it names the
// source.
function rawOf(shape: ShapeNode, context: ApplyContext): Uint8Array | Refused | undefined {
	const text = shape.text

	if (shape.src === undefined || text === undefined) return undefined

	// (An ODP equation is a formula object of the frame: no paragraph of its own.)
	const sourced = text.paragraphs.some(
		paragraph =>
			paragraph.src !== undefined ||
			paragraph.runs.some(run => run.kind === "opaque" || (run.kind === "math" && shape.src?.format === "odp"))
	)

	if (!sourced) return undefined

	const bytes = context.sourceBytes(shape.src)

	return isRefused(bytes) ? bytes : copyMarkup(bytes)
}

// The inverse of a body change on one shape: its body as it is now (none: an empty one), with its source bytes.
export function bodyInverse(target: ShapeRef, shape: ShapeNode, context: ApplyContext): SetText | Refused {
	const raw = rawOf(shape, context)

	if (isRefused(raw)) return raw

	const prior: TextBody = shape.text === undefined ? { bodyPr: {}, paragraphs: [] } : cloneModel(shape.text)

	return { family: "text", kind: "setText", target, body: prior, asIs: true, ...(raw === undefined ? {} : { raw }) }
}

// The body a setText puts in: the op's own with its refs live, or, when it carries the source bytes of a body whose
// refs went stale with a rebase, the body read back from those bytes. When those bytes hold the op's body unchanged
// (an undo after a save), the shape takes them as its source too, so the writer copies the body as the file had it
// (PowerPoint's self-closed elements and attributes included) instead of writing it again from the model.
function bodyToPut(node: SlideNode, shape: ShapeNode, op: SetText, context: ApplyContext): BodyToPut | Refused {
	const body = cloneModel(op.body)
	const held = heldBody(node, shape, op, body, context)

	if (held !== undefined) return held

	const bound = rebind(body, shape.text, context)

	if (op.raw === undefined || !isRefused(bound)) return bound

	const reader = reading(context)

	if (reader === undefined) return refused("stale", "source markup cannot be read back here")

	const read = reader.readShape(node, op.raw)

	if (isRefused(read)) return read

	const from = read.text !== undefined && sameDigest(read.text, body) ? read.text : rebind(body, read.text, context)

	return isRefused(from) ? from : keptInPlace(from, shape, context)
}

// Whether every paragraph of shape `id` the effects target has an id (xml:id or text:id) in held ODP markup of
// `count` paragraphs, its text:p and text:h elements read in document order (the reader's paragraph order; markup
// whose paragraph elements are not exactly its paragraphs, a frame anchored in the text, does not count).
function heldIdsCover(
	raw: Uint8Array,
	count: number,
	targets: readonly { readonly shape: number; readonly paragraph: number }[],
	id: number
): boolean {
	const own = targets.filter(target => target.shape === id)

	if (own.length === 0) return true

	let document: XmlDocument

	try {
		document = parseXml(raw)
	} catch {
		return false
	}

	const paragraphs: boolean[] = []
	const stack = [document.documentElement()]

	// Depth first, children in order: pushed last to first.
	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		if (document.prefix(node) === "text" && (document.localName(node) === "p" || document.localName(node) === "h"))
			paragraphs.push(document.attribute(node, "xml:id") !== undefined || document.attribute(node, "text:id") !== undefined)

		const from = stack.length

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) stack.push(child)

		// In place, last to first (no spread: a paragraph may hold more children than a call takes arguments).
		for (let low = from, high = stack.length - 1; low < high; low++, high--) {
			const kept = stack[low] as number

			stack[low] = stack[high] as number
			stack[high] = kept
		}
	}

	return paragraphs.length === count && own.every(target => paragraphs[target.paragraph] === true)
}

interface HeldBody {
	readonly body: TextBody
	readonly src: SourceRef
}

type BodyToPut = TextBody | HeldBody

// The op's held markup read back, when the shape's live source is other bytes and the markup holds the op's body as it
// is; undefined otherwise (nothing held, still live, unreadable or another body: the model is written). Both writers
// write a shape from held markup (pptx/write/emit/shape.ts rawShape; the ODP splice compares it with what the held
// markup reads as), so an undo after a save gives the body back as the file had it. An ODP body whose paragraphs
// effects target takes held markup only when it carries an id on each of them: the effects name their paragraphs by id,
// and a save gives the ones without one ids that markup held from before it does not have (the body is then written
// from the model, which gets them again).
function heldBody(node: SlideNode, shape: ShapeNode, op: SetText, body: TextBody, context: ApplyContext): HeldBody | undefined {
	if (op.raw === undefined || (shape.src?.format !== "pptx" && shape.src?.format !== "odp")) return undefined

	const live = context.sourceBytes(shape.src)

	if (!isRefused(live) && sameBytes(live, op.raw)) return undefined

	const read = reading(context)?.readShape(node, op.raw)

	if (read === undefined || isRefused(read) || read.src === undefined || read.text === undefined) return undefined
	if (shape.src.format === "odp" && !heldIdsCover(op.raw, read.text.paragraphs.length, odpParagraphTargets(node.timing), shape.id))
		return undefined

	const same = shape.src.format === "odp" ? sameDigest(fieldless(read.text), fieldless(body)) : sameDigest(read.text, body)

	return same ? { body: read.text, src: read.src } : undefined
}

// Content kept as source that was read back from held markup, bound to the same content in the shape's live source
// (byte for byte), so the writer copies it from the part it writes; held markup is written only as a whole shape. Kept
// content the live source no longer has cannot be written into it and refuses the op.
function keptInPlace(body: TextBody, shape: ShapeNode, context: ApplyContext): TextBody | Refused {
	const part = shape.src?.format === "pptx" ? shape.src.part : undefined
	const held = (src: SourceRef): boolean => src.format === "pptx" && src.part !== part

	if (!body.paragraphs.some(paragraph => paragraph.runs.some(run => run.kind === "opaque" && held(run.src)))) return body

	const live: { readonly bytes: Uint8Array; readonly src: SourceRef }[] = []

	for (const paragraph of shape.text?.paragraphs ?? []) {
		for (const run of paragraph.runs) {
			if (run.kind !== "opaque" || held(run.src)) continue

			const bytes = context.sourceBytes(run.src)

			if (!isRefused(bytes)) live.push({ bytes, src: run.src })
		}
	}

	const paragraphs: Paragraph[] = []

	for (const paragraph of body.paragraphs) {
		const runs: Paragraph["runs"] = []

		for (const run of paragraph.runs) {
			if (run.kind !== "opaque" || !held(run.src)) {
				runs.push(run)
				continue
			}

			const bytes = context.sourceBytes(run.src)
			const at = isRefused(bytes) ? -1 : live.findIndex(entry => sameBytes(entry.bytes, bytes))
			const found = live[at]

			if (found === undefined) return refused("stale", "content kept as source that the saved file no longer holds")

			live.splice(at, 1)
			runs.push({ ...run, src: found.src })
		}

		paragraphs.push({ ...paragraph, runs })
	}

	return { ...body, paragraphs }
}

function inverseOf(ops: readonly DeckOp[]): Inverse {
	let bytes = 0

	for (const op of ops) if (op.family === "text" && op.kind === "setText" && op.raw !== undefined) bytes += op.raw.length

	return { ops, bytes }
}

// A body put in, each paragraph rebind left without a source naming the one the op's paragraph named, stale or not: what
// tells it from the others.
function withNamedSources(body: TextBody | undefined, named: TextBody): TextBody | undefined {
	if (body === undefined) return undefined

	return {
		...body,
		paragraphs: body.paragraphs.map((paragraph, k) => {
			const src = named.paragraphs[k]?.src

			return paragraph.src !== undefined || src === undefined ? paragraph : { ...paragraph, src }
		})
	}
}

// An empty body with nothing of its own is no body (an a:txBody PowerPoint would not write).
function putBody(node: SlideNode, shape: ShapeNode, body: TextBody): void {
	if (body.paragraphs.length === 0 && Object.keys(body.bodyPr).length === 0 && body.lstStyle === undefined) delete shape.text
	else shape.text = body

	node.revision++
}

function setText(deck: Deck, op: SetText, context: ApplyContext): ApplyResult<SetText> {
	// A table cell's body (the text editor open on a cell): the table family's setCellText.
	if (op.target.cell !== undefined) {
		const { cell, ...frame } = op.target
		const result = applyTable.apply(
			deck,
			{
				family: "table",
				kind: "setCellText",
				target: frame,
				row: cell.row,
				col: cell.col,
				body: op.body,
				...(op.burst === undefined ? {} : { burst: op.burst }),
				...(op.raw === undefined ? {} : { raw: op.raw })
			},
			context
		)

		return result.kind === "refused" ? result : { kind: "applied", inverse: result.inverse, op }
	}

	const found = editable(deck, op.target)

	if (isRefused(found)) return found

	const checked = checkTextBody(op.body, found.shape.text)

	if (checked !== undefined) return checked

	const back = bodyInverse(op.target, found.shape, context)

	if (isRefused(back)) return back

	const put = bodyToPut(found.node, found.shape, op, context)

	if (isRefused(put)) return put

	const before = found.shape.text

	if ("src" in put) {
		found.shape.src = put.src
		putBody(found.node, found.shape, put.body)
	} else
		putBody(
			found.node,
			found.shape,
			op.asIs === true || !passesOn(deck, found.node, found.shape) ? put : withLevelStyles(put, before?.lstStyle)
		)

	// By-paragraph effects move with their paragraphs (apply/timing.ts); the inverse puts the timing back after the body. A
	// body put back as it was moves none: without a timing op beside it, the step it takes back moved none either.
	const timing =
		op.asIs === true
			? undefined
			: remapParagraphs(deck.format, found.node, op.target.id, before, withNamedSources(found.shape.text, op.body), context)

	if (timing === undefined) return { kind: "applied", inverse: inverseOf([back]), op }

	const inverse = inverseOf([back, ...timing.ops])

	return { kind: "applied", inverse: { ops: inverse.ops, bytes: inverse.bytes + timing.bytes }, op }
}

function setAutofit(deck: Deck, op: SetAutofit, context: ApplyContext): ApplyResult<SetAutofit> {
	const found = editable(deck, op.target)

	if (isRefused(found)) return found

	const { node, shape } = found
	const back: DeckOp[] = []
	const scaled = op.fontScale !== undefined || op.lnSpcReduction !== undefined
	const xfrm = op.height === undefined ? undefined : (shape.xfrm ?? resolveShape(deck, node.ref, shape).xfrm)

	if (op.height !== undefined && xfrm === undefined) return refused("unsupported", "a shape without a box grows nowhere")

	if (scaled) {
		const inverse = bodyInverse(op.target, shape, context)

		if (isRefused(inverse)) return inverse

		back.push(inverse)
	}

	if (xfrm !== undefined)
		back.push({ family: "shape", kind: "setXfrm", target: op.target, xfrm: shape.xfrm === undefined ? undefined : { ...shape.xfrm } })

	if (scaled) {
		const body: TextBody = shape.text ?? { bodyPr: {}, paragraphs: [] }
		const bodyPr = { ...body.bodyPr, autofit: "normal" as const }

		if (op.fontScale !== undefined) bodyPr.fontScale = Math.max(0.01, Math.min(1, op.fontScale / AUTOFIT_UNIT))
		if (op.lnSpcReduction !== undefined) bodyPr.lineSpacingReduction = Math.max(0, Math.min(1, op.lnSpcReduction / AUTOFIT_UNIT))

		shape.text = { ...body, bodyPr }
	}

	if (xfrm !== undefined && op.height !== undefined) shape.xfrm = { ...xfrm, cy: Math.max(0, Math.round(op.height)) }

	node.revision++

	return { kind: "applied", inverse: inverseOf(back.reverse()), op }
}

function replace(deck: Deck, op: Replace, context: ApplyContext): ApplyResult<Replace> {
	const matcher = matcherOf(op)

	if (matcher === undefined) return refused("malformed", "an empty query")

	const back: DeckOp[] = []
	const applied: Replace["targets"][number][] = []
	const puts: (() => void)[] = []
	let heldBytes = 0

	for (const entry of op.targets) {
		let target = entry.target

		// A table's cells (edit/apply/table.ts): one frame, every match in its cells, undone as one.
		if (entry.notes !== true && isTable(deck, target)) {
			const replaced = replaceInFrame(deck, target, matcher, op.replacement, entry.match, context)

			if (replaced === undefined) return refused("stale", "the match is no longer there")
			if (isRefused(replaced)) return replaced
			if (replaced.count === 0) continue

			back.push({ family: "batch", kind: "batch", ops: replaced.inverse.ops })
			heldBytes += replaced.inverse.bytes
			applied.push(entry)
			puts.push(replaced.put)

			continue
		}

		if (entry.notes === true) {
			const notes = deck.nodes.get(target.slide)?.notes

			if (notes === undefined) return refused("notFound", `notes of slide ${String(target.slide)}`)

			target = { slide: notes, id: target.id }
		}

		const found = editable(deck, target)

		if (isRefused(found)) return found

		const text = found.shape.text
		const replaced = text === undefined ? undefined : replaceInBody(text, matcher, op.replacement, entry.match)

		if (replaced === undefined) {
			if (entry.match !== undefined) return refused("stale", "the match is no longer there")

			continue
		}

		if (replaced.count === 0) continue

		const checked = checkTextBody(replaced.body, text)

		if (checked !== undefined) return checked

		const inverse = bodyInverse(target, found.shape, context)

		if (isRefused(inverse)) return inverse

		back.push(inverse)
		applied.push({ target, ...(entry.match === undefined ? {} : { match: entry.match }) })
		puts.push(() => putBody(found.node, found.shape, replaced.body))
	}

	// Nothing changes before every target is known to apply.
	for (const put of puts) put()

	const inverse = inverseOf(back.reverse())

	return { kind: "applied", inverse: { ops: inverse.ops, bytes: inverse.bytes + heldBytes }, op: { ...op, targets: applied } }
}

// Style references that name no style and no font: the shape draws as it did without them.
const NO_STYLE: ShapeStyleRefs = { ln: { idx: 0 }, fill: { idx: 0 }, effect: { idx: 0 }, font: { idx: "none" } }

function setStyleColor(deck: Deck, op: SetStyleColor, context: ApplyContext): ApplyResult<SetStyleColor> {
	const { target, color } = op
	const found = editable(deck, target)

	if (isRefused(found)) return found
	// A placeholder's text takes no colour from a p:style (text/resolve.ts).
	if (found.shape.ph !== undefined) return refused("unsupported", "a style's text colour on a placeholder")

	if (deck.format !== "odp") {
		const style = found.shape.style ?? NO_STYLE
		const result = applyShape.apply(
			deck,
			{ family: "shape", kind: "setStyle", target, style: { ...style, font: { ...style.font, color } } },
			context
		)

		return isRefused(result) ? result : { kind: "applied", inverse: result.inverse, op }
	}

	const text = found.shape.text
	let recoloured = false
	const recolour = (rPr: RunProps): RunProps => {
		const fill = rPr.fill

		if (fill === undefined || fill === "none" || fill.kind !== "solid" || fill.color.kind !== "srgb") return rPr
		if (fill.color.mods !== undefined || !op.replaces.includes(fill.color.rgb.toUpperCase())) return rPr

		recoloured = true

		return { ...rPr, fill: { kind: "solid", color } }
	}
	const paragraphs = (text?.paragraphs ?? []).map(paragraph => ({
		...paragraph,
		runs: paragraph.runs.map(run => (run.kind === "opaque" ? run : { ...run, rPr: recolour(run.rPr) })),
		...(paragraph.endRPr === undefined ? {} : { endRPr: recolour(paragraph.endRPr) })
	}))

	if (text === undefined || !recoloured) return { kind: "applied", inverse: inverseOf([]), op }

	const result = setText(deck, { family: "text", kind: "setText", target, body: { ...text, paragraphs }, asIs: true }, context)

	return isRefused(result) ? result : { kind: "applied", inverse: result.inverse, op }
}

function isTable(deck: Deck, target: ShapeRef): boolean {
	const node = deck.nodes.get(target.slide)

	return node !== undefined && findShape(node.shapes, target.id)?.shape.frame?.kind === "table"
}

export const applyText: ApplyFamily<TextOp> = {
	apply: (deck, op, context) => {
		switch (op.kind) {
			case "setText":
				return setText(deck, op, context)
			case "setAutofitResult": {
				const node = op.height === undefined ? undefined : deck.nodes.get(op.target.slide)

				// A box that grows to its text carries the connectors glued to it along.
				return node === undefined
					? setAutofit(deck, op, context)
					: withGluedEnds(
							deck,
							node,
							context,
							(shape, at) => moveLock(shape, at) === undefined,
							() => setAutofit(deck, op, context)
						)
			}
			case "replace":
				return replace(deck, op, context)
			case "setStyleColor":
				return setStyleColor(deck, op, context)
		}
	},
	touches: op => {
		switch (op.kind) {
			case "setText":
				return [textTouch(op.target)]
			case "setAutofitResult": {
				const touches: Touch[] = []

				if (op.fontScale !== undefined || op.lnSpcReduction !== undefined) touches.push(textTouch(op.target))
				if (op.height !== undefined)
					touches.push({ kind: "shape", slide: op.target.slide, shape: op.target.id, dirt: { kind: "xfrm" } })

				return touches
			}
			case "replace":
				// A notes target names its slide until applied (the op as applied names the notes slide's ref): the slide is
				// named so it is parsed with its notes; a touch whose fingerprint does not change is never dirty.
				return op.targets.map(entry =>
					entry.notes === true
						? ({ kind: "slide", slide: entry.target.slide, dirt: { kind: "slidePart", part: "attributes" } } as const)
						: textTouch(entry.target)
				)
			case "setStyleColor":
				return [
					{ kind: "shape", slide: op.target.slide, shape: op.target.id, dirt: { kind: "props", group: "style" } },
					textTouch(op.target)
				]
		}
	}
}
