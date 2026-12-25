import type { TimeNode, TimingTree, Transition } from "../../anim/model"
import { odpTargetIds } from "../../anim/odf"
import { odpWritesAction } from "../../odp/write/emit/shape"
import { odpWritesLink } from "../../odp/write/emit/text"
import { refused, type Action, type Refused, type ShapeNode, type SlideNode, type SlideRef, type TextBody } from "../model"
import { isRefused } from "../refusal"
import { cloneModel } from "./changes"
import { JUMP_REPLACEMENT } from "./integrity"
import type { CarriedImage, PortableSlide } from "./ops"

// A page of an ODP deck as another ODP deck takes it (ops.ts PortableSlide): its model with every source reference
// taken out, so the deck taking it writes it from the model alone. Content kept only as its source (a run the reader
// did not model) goes as its text; a master's header and footer shown on the page are left out (the page taking it
// shows its own neighbour's). Its animations go with it on the shape ids it keeps; a jump to a slide names its deck's
// slide until the deck taking it names its own (withDeckIds). What the deck taking it cannot write from the model (a
// sound of the source package, an action ODF has no form for, an animation of a shape the page leaves out) refuses
// the page.

// The deepest the model is walked: the readers' element, group and timing budgets keep a page's nodes far shallower.
const MAX_DEPTH = 1024

// Model fields naming the source deck's markup.
const SOURCE_FIELDS: ReadonlySet<string> = new Set(["src", "sourceId", "fallback"])
// A timing tree's, with the source bytes an inverse holds for its nodes and builds.
const TIMING_SOURCE_FIELDS: ReadonlySet<string> = new Set([...SOURCE_FIELDS, "raw", "alternate", "alternateRaw"])

// What a picture fill shows: the package entry of its deck, or the deck's inserted image by registry id.
export type PortablePicture = { readonly kind: "part"; readonly part: string } | { readonly kind: "inserted"; readonly id: number }

function pictureKey(picture: PortablePicture): string {
	return picture.kind === "part" ? `p:${picture.part}` : `i:${String(picture.id)}`
}

function asPicture(value: object): PortablePicture | undefined {
	const fill = value as { readonly kind?: unknown; readonly part?: unknown; readonly inserted?: unknown }

	if (fill.kind !== "picture") return undefined
	if (typeof fill.inserted === "number") return { kind: "inserted", id: fill.inserted }
	if (typeof fill.part === "string") return { kind: "part", part: fill.part }

	return undefined
}

// The pictures `value` (shapes, a background) shows by a picture fill anywhere in it, once each, in order.
export function portablePictures(value: unknown): PortablePicture[] {
	const out = new Map<string, PortablePicture>()
	const walk = (item: unknown, depth: number): void => {
		if (typeof item !== "object" || item === null || depth > MAX_DEPTH || ArrayBuffer.isView(item)) return

		if (Array.isArray(item)) {
			for (const each of item) walk(each, depth + 1)

			return
		}

		const picture = asPicture(item)

		if (picture !== undefined) out.set(pictureKey(picture), picture)

		for (const each of Object.values(item)) walk(each, depth + 1)
	}

	walk(value, 0)

	return [...out.values()]
}

// Why a shape's actions are not written to an ODP deck from the model: ODF runs an action on a click alone, and has no
// form for some.
export function odpActionRefusal({ click, hover }: { readonly click?: Action; readonly hover?: Action }): Refused | undefined {
	if (hover !== undefined) return refused("unsupported", "a hover action")
	if (click !== undefined && !odpWritesAction(click)) return refused("unsupported", `a ${click.kind} action`)

	return undefined
}

// Why an action a page holds as `name` (a shape's `actions`, a run's link) is not written from the model, else
// undefined.
function actionRefusal(name: string, value: unknown): Refused | undefined {
	if (typeof value !== "object" || value === null) return undefined

	if (name === "actions") return odpActionRefusal(value as { readonly click?: Action; readonly hover?: Action })
	if (name === "hlinkClick" && !odpWritesLink(value as Action))
		return refused("unsupported", `a text link of kind ${(value as Action).kind}`)

	return undefined
}

// A copy of `value` without the fields `dropped` names (its source references), each picture fill naming the carried
// image `ids` gives its picture. Refused for a picture without one, an action the deck taking it cannot write, or a
// model past MAX_DEPTH. Typed arrays are shared: the copy crosses to the page by structured clone.
function detached<T>(
	value: T,
	ids: ReadonlyMap<string, number>,
	dropped: ReadonlySet<string> = SOURCE_FIELDS
): { readonly value: T } | Refused {
	let refusal: Refused | undefined
	const walk = (item: unknown, depth: number): unknown => {
		if (refusal !== undefined || typeof item !== "object" || item === null || ArrayBuffer.isView(item)) return item
		if (depth > MAX_DEPTH) {
			refusal = refused("tooDeep", "the copied slide")

			return item
		}
		if (Array.isArray(item)) return item.flatMap(each => portableRun(walk(each, depth + 1)))

		const out: Record<string, unknown> = {}

		for (const [name, each] of Object.entries(item)) {
			if (dropped.has(name)) continue

			refusal ??= actionRefusal(name, each)
			out[name] = walk(each, depth + 1)
		}

		const picture = asPicture(item)

		if (picture === undefined) return out

		const id = ids.get(pictureKey(picture))

		if (id === undefined) refusal ??= refused("unsupported", "a picture of the slide")
		else {
			delete out["part"]
			out["inserted"] = id
		}

		return out
	}
	const out = walk(value, 0) as T

	return refusal ?? { value: out }
}

// A run kept as its source (its source reference taken out: its kind and text alone) goes as its text, none when it
// has none; any other item as it is.
function portableRun(item: unknown): unknown[] {
	if (typeof item !== "object" || item === null) return [item]

	const run = item as { readonly kind?: unknown; readonly text?: unknown }

	if (run.kind !== "opaque" || typeof run.text !== "string" || Object.keys(item).some(name => name !== "kind" && name !== "text"))
		return [item]

	return run.text === "" ? [] : [{ kind: "r", text: run.text, rPr: {} }]
}

// A transition without its source references; a sound of its deck's package (which the deck taking the page does not
// hold) refuses it, a "stop" goes as it is.
function portableTransition(transition: Transition, ids: ReadonlyMap<string, number>): Transition | Refused {
	if (transition.sound?.kind === "embedded") return refused("unsupported", "the sound of the slide's transition")

	const out = detached(transition, ids)

	return isRefused(out) ? out : out.value
}

// An IRI that names the same resource from any package: absolute, and not into the package (LibreOffice's own scheme).
function isAbsoluteIri(iri: string): boolean {
	return /^[a-z][a-z\d+.-]*:/iu.test(iri) && !/^vnd\.sun\.star\./iu.test(iri)
}

// Why the page's animations are not carried as they are: one of a shape the page leaves out, or one playing a sound
// of its deck's package; else undefined.
function timingRefusal(timing: TimingTree, shapes: readonly ShapeNode[]): Refused | undefined {
	const kept = new Set<number>()
	const collect = (list: readonly ShapeNode[]): void => {
		for (const shape of list) {
			kept.add(shape.id)

			if (shape.children !== undefined) collect(shape.children)
		}
	}

	collect(shapes)

	for (const id of odpTargetIds(timing))
		if (!kept.has(id)) return refused("unsupported", "an animation of an object the slide leaves out")

	const stack: TimeNode[] = [timing.root]

	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		if (node.kind === "behavior" && (node.behavior.type === "audio" || node.behavior.type === "video")) {
			const target = node.behavior.target

			if (target.kind === "sound" && (target.embed !== undefined || (target.name !== undefined && !isAbsoluteIri(target.name))))
				return refused("unsupported", "a sound of the slide's animations")
		}

		stack.push(...node.ctn.children, ...(node.ctn.subTnLst ?? []))
	}

	return undefined
}

// The page as another ODP deck takes it: `images` the carried images its pictures were given (by portablePictures'
// keys: `ids`), the shapes but for the master's header and footer, its animations on them. Refused for what the deck
// taking it could not write as the page shows it.
export function portableSlide(node: SlideNode, ids: ReadonlyMap<string, number>, images: readonly CarriedImage[]): PortableSlide | Refused {
	const shapes: ShapeNode[] = []

	for (const shape of node.shapes) {
		if (shape.synthetic === true) continue

		const out = detached(shape, ids)

		if (isRefused(out)) return out

		shapes.push(out.value)
	}

	const background = node.background === undefined ? undefined : detached(node.background, ids)

	if (background !== undefined && isRefused(background)) return background

	const transition = node.transition === undefined ? undefined : portableTransition(node.transition, ids)

	if (transition !== undefined && isRefused(transition)) return transition

	const blocked = node.timing === undefined ? undefined : timingRefusal(node.timing, shapes)

	if (blocked !== undefined) return blocked

	const timing = node.timing === undefined ? undefined : detached(node.timing, ids, TIMING_SOURCE_FIELDS)

	if (timing !== undefined && isRefused(timing)) return timing

	return {
		from: node.ref,
		shapes,
		images,
		...(background === undefined ? {} : { background: background.value }),
		...(transition === undefined ? {} : { transition }),
		...(timing === undefined ? {} : { timing: timing.value }),
		...(node.hidden ? { hidden: true as const } : {}),
		...(node.showMasterShapes ? {} : { showMasterShapes: false as const })
	}
}

// A page's notes body as another ODP deck takes it: without its source references, refused for a link the deck taking
// it cannot write.
export function portableNotesBody(body: TextBody): TextBody | Refused {
	const out = detached(body, new Map())

	return isRefused(out) ? out : out.value
}

// The key portableSlide's `ids` takes a picture by.
export function portablePictureKey(picture: PortablePicture): string {
	return pictureKey(picture)
}

// The fields of a shape (its click and hover actions) and of a run (its links) that hold an action.
const ACTION_FIELDS: ReadonlySet<string> = new Set(["click", "hover", "hlinkClick", "hlinkMouseOver"])

// A jump to `slide`; to the next one for none, as a jump to a deleted slide becomes.
function jumpTo(action: Extract<Action, { kind: "slide" }>, slide: SlideRef | undefined): Action {
	if (slide !== undefined) return { ...action, slide }

	return { ...JUMP_REPLACEMENT, ...(action.color === undefined ? {} : { color: action.color }) }
}

// The jumps in `value` (copied shapes) to a slide that is not `listed` any more changed to the next slide, in place.
export function landJumps(value: unknown, listed: ReadonlySet<SlideRef>): void {
	if (typeof value !== "object" || value === null || ArrayBuffer.isView(value)) return

	const fields = value as Record<string, unknown>

	for (const [name, each] of Object.entries(fields)) {
		const action = ACTION_FIELDS.has(name) ? (each as Action | undefined) : undefined

		if (action?.kind !== "slide") landJumps(each, listed)
		else if (!listed.has(action.slide)) fields[name] = jumpTo(action, undefined)
	}
}

// A copy of `value` (a portable slide's shapes, background or timing, a pasted slide's notes: the model a deck holds,
// so nothing shared with the op) whose picture fills name the inserted image `images` gives the carried image they
// name, and whose jumps to a slide of the deck it came from name the slide `slides` gives that one (a slide pasted
// with it), else the next slide (as a jump to a deleted slide does). Refused past MAX_DEPTH.
export function withDeckIds<T>(
	value: T,
	images: ReadonlyMap<number, number>,
	slides: ReadonlyMap<SlideRef, SlideRef>
): { readonly value: T } | Refused {
	const copy = cloneModel(value)
	let deep = false
	const walk = (item: unknown, depth: number): void => {
		if (deep || typeof item !== "object" || item === null || ArrayBuffer.isView(item)) return
		if (depth > MAX_DEPTH) {
			deep = true

			return
		}

		if (Array.isArray(item)) {
			for (const each of item) walk(each, depth + 1)

			return
		}

		const picture = asPicture(item)
		const id = picture?.kind === "inserted" ? images.get(picture.id) : undefined

		if (id !== undefined) (item as { inserted?: number }).inserted = id

		const fields = item as Record<string, unknown>

		for (const [name, each] of Object.entries(fields)) {
			const action = ACTION_FIELDS.has(name) ? (each as Action | undefined) : undefined

			if (action?.kind === "slide") fields[name] = jumpTo(action, slides.get(action.slide))
			else walk(each, depth + 1)
		}
	}

	walk(copy, 0)

	return deep ? refused("tooDeep", "the pasted slide") : { value: copy }
}
