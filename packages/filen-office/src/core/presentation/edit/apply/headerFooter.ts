import {
	refused,
	type Deck,
	type Paragraph,
	type Refused,
	type Run,
	type RunProps,
	type ShapeNode,
	type SlideNode,
	type SlideRef,
	type TextBody
} from "../../model"
import type { ApplyContext, ApplyResult, Inverse } from "../apply"
import type { DeckOp, FooterPlaceholderType, HeaderFooterSettings, MadeFooter, OpOf } from "../ops"
import { isRefused } from "../../refusal"
import { fieldText } from "../../text/fields"
import { PLACEHOLDER_NAMES } from "../placeholders"
import { applyShape } from "./shape"
import { applyText } from "./text"
import { applyTiming } from "./timing"
import { applyMotionPath } from "./motionPath"

// Header and Footer on the model (pptx): per slide, its date, footer and slide number placeholders taken off, put on
// at the layout's placeholder of the type (no box or formatting of their own: they inherit the layout's), or given the
// settings' text, by the shape and text ops that do each, so their inverses undo it. A slide placeholder that already
// shows what is asked is left as it is (its own box and formatting kept), shown again when hidden.

type SetHeaderFooter = OpOf<"slide"> & { kind: "setHeaderFooter" }

export const FOOTER_PLACEHOLDERS: readonly FooterPlaceholderType[] = ["dt", "ftr", "sldNum"]

export const DATE_FIELD = /^datetime(?:1[0-3]|[1-9])?$/

// The Date and Time list's format a date field of `type` shows ("datetime" and "datetimeFigureOut" are "datetime1");
// undefined for any other field.
export function dateFieldFormat(type: string): string | undefined {
	if (type === "datetime" || type === "datetimeFigureOut") return "datetime1"

	return DATE_FIELD.test(type) ? type : undefined
}

export const TITLE_LAYOUT = "title"

// A sub-op applied: its inverse and the op as applied. The families its op or its inverse belongs to: a delete's inverse
// puts the slide's timing back, a moved shape's locked motion paths follow it.
function run(deck: Deck, op: DeckOp, context: ApplyContext): { readonly inverse: Inverse; readonly op: DeckOp } | Refused {
	if (op.family === "batch") {
		const back: Inverse[] = []

		for (const each of op.ops) {
			const result = run(deck, each, context)

			if (isRefused(result)) {
				undo(deck, back, context)

				return result
			}

			back.push(result.inverse)
		}

		return { inverse: joined(back), op }
	}

	let result: ApplyResult

	switch (op.family) {
		case "shape":
			result = applyShape.apply(deck, op, context)
			break
		case "text":
			result = applyText.apply(deck, op, context)
			break
		case "timing":
			result = applyTiming.apply(deck, op, context)
			break
		case "motionPath":
			result = applyMotionPath.apply(deck, op, context)
			break
		default:
			return refused("unsupported", `a ${op.family} op in Header and Footer`)
	}

	return result.kind === "refused" ? result : { inverse: result.inverse, op: result.op }
}

function undo(deck: Deck, inverses: readonly Inverse[], context: ApplyContext): void {
	for (let index = inverses.length - 1; index >= 0; index--) for (const back of (inverses[index] as Inverse).ops) run(deck, back, context)
}

// Inverses of ops applied in order, as one: the last one's first.
function joined(inverses: readonly Inverse[]): Inverse {
	const ops: DeckOp[] = []
	let bytes = 0

	for (let index = inverses.length - 1; index >= 0; index--) {
		const inverse = inverses[index] as Inverse

		for (const each of inverse.ops) ops.push(each)

		bytes += inverse.bytes
	}

	return { ops, bytes }
}

// The runs a footer placeholder of `type` shows with `settings`, in `rPr`; undefined when the settings take it off.
function wantedRuns(
	deck: Deck,
	position: number,
	type: FooterPlaceholderType,
	settings: HeaderFooterSettings,
	rPr: RunProps
): Run[] | undefined {
	switch (type) {
		case "dt": {
			const date = settings.dateTime

			if (date === undefined) return undefined
			if (date.kind === "fixed") return date.text === "" ? [] : [{ kind: "r", text: date.text, rPr }]

			const props = date.lang === undefined ? rPr : { ...rPr, lang: date.lang }

			return [
				{ kind: "fld", type: date.type, id: date.id, text: fieldText(date.type, "", { now: new Date() }, props.lang), rPr: props }
			]
		}
		case "ftr":
			return settings.footer === undefined ? undefined : settings.footer === "" ? [] : [{ kind: "r", text: settings.footer, rPr }]
		case "sldNum": {
			if (settings.slideNumber === undefined) return undefined

			const number = deck.firstSlideNumber + position

			return [{ kind: "fld", type: "slidenum", id: settings.slideNumber.id, text: String(number), rPr }]
		}
	}
}

function plainText(body: TextBody | undefined): string {
	return (body?.paragraphs ?? [])
		.map(paragraph => paragraph.runs.map(each => (each.kind === "br" ? "\n" : each.text)).join(""))
		.join("\n")
}

// Whether `body` already shows what `runs` would: a slide number field (any id), a date field of the same format
// (dateFieldFormat; in the language asked, when one is), the same text.
function shows(body: TextBody | undefined, type: FooterPlaceholderType, runs: readonly Run[]): boolean {
	const all = (body?.paragraphs ?? []).flatMap(paragraph => paragraph.runs)

	if (type === "sldNum") return all.some(each => each.kind === "fld" && each.type === "slidenum")

	const wanted = runs[0]
	const only = all.length === 1 ? all[0] : undefined

	if (wanted?.kind === "fld")
		return (
			only?.kind === "fld" &&
			dateFieldFormat(only.type) === dateFieldFormat(wanted.type) &&
			(wanted.rPr.lang === undefined || only.rPr.lang === wanted.rPr.lang)
		)

	return !all.some(each => each.kind === "fld") && plainText(body) === (wanted?.kind === "r" ? wanted.text : "")
}

// A body of one paragraph with `runs`, keeping the first paragraph's properties and the body's own.
function bodyWith(body: TextBody | undefined, runs: Run[]): TextBody {
	const first: Paragraph | undefined = body?.paragraphs[0]

	return {
		bodyPr: body?.bodyPr ?? {},
		...(body?.lstStyle === undefined ? {} : { lstStyle: body.lstStyle }),
		paragraphs: [{ pPr: first?.pPr ?? {}, runs, ...(first?.endRPr === undefined ? {} : { endRPr: first.endRPr }) }]
	}
}

// The formatting the body's text has: its first run's, else its first paragraph end's.
function textProps(body: TextBody | undefined): RunProps {
	for (const paragraph of body?.paragraphs ?? []) {
		for (const each of paragraph.runs) if (each.kind !== "opaque") return each.rPr

		if (paragraph.endRPr !== undefined) return paragraph.endRPr
	}

	return {}
}

interface Step {
	readonly type: FooterPlaceholderType
	// The op, given an id for a new shape.
	readonly op: (id: () => number) => DeckOp
}

// What Header and Footer changes on one slide, in order. `position`: the slide's index in the deck's order; `given`:
// the ids a redo gives its new placeholders.
function slideSteps(
	deck: Deck,
	slide: SlideNode,
	position: number,
	settings: HeaderFooterSettings,
	given: ReadonlyMap<FooterPlaceholderType, number> | undefined
): Step[] {
	const layout = slide.parent === undefined ? undefined : deck.nodes.get(slide.parent)
	const none = settings.notOnTitle === true && layout?.layoutType === TITLE_LAYOUT
	const out: Step[] = []

	for (const type of FOOTER_PLACEHOLDERS) {
		const own = slide.shapes.filter(shape => shape.ph?.type === type)
		// A shown one before one hidden (Selection Pane), which is shown again rather than left hidden.
		const shape = own.find(each => each.hidden !== true) ?? own[0]
		const runs = none ? undefined : wantedRuns(deck, position, type, settings, textProps(shape?.text))

		if (runs === undefined) {
			if (own.length > 0)
				out.push({ type, op: () => ({ family: "shape", kind: "delete", slide: slide.ref, shapes: own.map(each => each.id) }) })

			continue
		}

		if (shape !== undefined) {
			const target = { slide: slide.ref, id: shape.id }

			if (shape.hidden === true)
				out.push({ type, op: () => ({ family: "shape", kind: "setHidden", slide: slide.ref, shapes: [shape.id], hidden: false }) })

			if (!shows(shape.text, type, runs))
				out.push({ type, op: () => ({ family: "text", kind: "setText", target, body: bodyWith(shape.text, runs) }) })

			continue
		}

		const at = layout?.shapes.find(each => each.ph?.type === type)?.ph

		// A layout without the placeholder gives the slide nowhere to show it.
		if (at === undefined) continue

		const ph = { type, idx: at.idx, idxWritten: true as const, ...(at.sz === undefined ? {} : { sz: at.sz }) }

		out.push({
			type,
			op: next => {
				const id = given?.get(type) ?? next()
				const made: ShapeNode = {
					id,
					name: `${PLACEHOLDER_NAMES[type] ?? "Placeholder"} ${String(Math.max(1, id - 1))}`,
					hidden: false,
					kind: "sp",
					ph,
					text: bodyWith(undefined, runs)
				}

				return { family: "shape", kind: "insert", slide: slide.ref, shape: made }
			}
		})
	}

	return out
}

export function setHeaderFooter(deck: Deck, op: SetHeaderFooter, context: ApplyContext): ApplyResult<SetHeaderFooter> {
	if (deck.format === "odp") return refused("unsupported", "Header and Footer on an ODP deck")
	if (op.slides.length === 0) return refused("malformed", "no slides")

	const date = op.settings.dateTime

	if (date?.kind === "field" && !DATE_FIELD.test(date.type)) return refused("malformed", `date field ${date.type}`)

	const given = new Map<SlideRef, Map<FooterPlaceholderType, number>>()

	for (const entry of op.made ?? []) {
		const types = given.get(entry.slide) ?? new Map<FooterPlaceholderType, number>()

		types.set(entry.type, entry.id)
		given.set(entry.slide, types)
	}

	const positions = new Map<SlideRef, number>()

	for (const [index, ref] of deck.slides.entries()) positions.set(ref, index)

	const inverses: Inverse[] = []
	const made: MadeFooter[] = []

	for (const ref of new Set(op.slides)) {
		const slide = deck.nodes.get(ref)
		const position = positions.get(ref)

		if (slide?.kind !== "slide" || position === undefined) {
			undo(deck, inverses, context)

			return refused("notFound", `slide ${String(ref)}`)
		}

		for (const step of slideSteps(deck, slide, position, op.settings, given.get(ref))) {
			const result = run(
				deck,
				step.op(() => context.newShapeId(ref)),
				context
			)

			if (isRefused(result)) {
				undo(deck, inverses, context)

				return result
			}

			inverses.push(result.inverse)

			if (result.op.family === "shape" && result.op.kind === "insert")
				made.push({ slide: ref, type: step.type, id: result.op.shape.id })
		}
	}

	const { made: _given, ...rest } = op

	return { kind: "applied", inverse: joined(inverses), op: made.length === 0 ? rest : { ...rest, made } }
}
