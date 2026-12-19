import { DEFAULT_PRESENTATION_BUDGETS } from "../../budget"
import {
	refused,
	slideViewAids,
	type ColorModel,
	type CustomShow,
	type Deck,
	type Refused,
	type ShowSettings,
	type SlideViewAids
} from "../../model"
import type { ApplyFamily, ApplyResult, Touch } from "../apply"
import { cloneModel } from "../changes"
import type { DeckOp, PresentationOp } from "../ops"

// Set Up Slide Show: deck.show replaced whole; its inverse sets the settings it replaced. The custom shows: replaced
// whole too, a show range naming one that is gone set to every slide (the inverse puts both back, the shows first).
// The slide view's grid and guides: replaced whole, a PowerPoint deck's only (ODF keeps them in settings.xml, which
// the ODP writer does not write).

const SHOW_TOUCHES: readonly Touch[] = [{ kind: "presentation", what: "show" }]
const CUSTOM_SHOW_TOUCHES: readonly Touch[] = [
	{ kind: "presentation", what: "customShows" },
	{ kind: "presentation", what: "show" }
]
// p:custShow@id is an xsd:unsignedInt (ECMA-376 Part 1 §19.2.1.6).
const MAX_CUSTOM_SHOW_ID = 4_294_967_295
// p:kiosk@restart is an xsd:unsignedInt (ECMA-376 Part 1 §19.2.1.18).
export const MAX_RESTART_MS = 4_294_967_295
const KINDS: ReadonlySet<string> = new Set(["present", "browse", "kiosk"])
const VIEW_AIDS_TOUCHES: readonly Touch[] = [{ kind: "presentation", what: "viewAids" }]
// p:guide@pos as PowerPoint and LibreOffice write and read it: in eighths of a point, not the EMU its
// ST_Coordinate32 type names (a centred guide on a 7.5 in tall slide is pos="2160").
export const GUIDE_POS_EMU = 1587.5
// The most drawing guides a deck keeps.
export const MAX_SLIDE_GUIDES = 256
// p:gridSpacing's sizes are ST_PositiveCoordinate; no grid step is wider than the largest slide (ECMA-376 Part 1
// §19.7.16 ST_SlideSizeCoordinate).
export const MAX_GRID_SPACING = 51_206_400
// p:guide@pos is an xsd:int.
const MAX_GUIDE_POS = 2_147_483_647

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1
}

function isColor(value: unknown): value is ColorModel {
	return typeof value === "object" && value !== null && typeof (value as { kind?: unknown }).kind === "string"
}

// The settings, or why the deck cannot hold them.
export function checkShow(deck: Deck, show: ShowSettings): Refused | undefined {
	if (!KINDS.has(show.kind)) return refused("malformed", `show kind ${String(show.kind)}`)

	for (const flag of [show.loop, show.showAnimation, show.useTimings])
		if (typeof flag !== "boolean") return refused("malformed", "show flag")
	if (show.showNarration !== undefined && typeof show.showNarration !== "boolean") return refused("malformed", "show flag")

	const range = show.range

	switch (range.kind) {
		case "all":
			break
		case "range":
			if (!isCount(range.start) || !isCount(range.end) || range.start > range.end)
				return refused("malformed", `show range ${String(range.start)}–${String(range.end)}`)
			if (range.end > deck.slides.length) return refused("notFound", `show range ends after slide ${String(deck.slides.length)}`)
			break
		case "customShow":
			if (!deck.customShows.some(custom => custom.id === range.id)) return refused("notFound", `custom show ${String(range.id)}`)
			break
		default:
			return refused("malformed", "show range")
	}

	if (show.penColor !== undefined && !isColor(show.penColor)) return refused("malformed", "pen colour")
	if (show.laserColor !== undefined && !isColor(show.laserColor)) return refused("malformed", "laser pointer colour")

	const restart = show.restartMs

	if (restart !== undefined && (!Number.isInteger(restart) || restart < 0 || restart > MAX_RESTART_MS))
		return refused("malformed", `restart ${String(restart)} ms`)

	return deck.format === "odp"
		? checkOdpShow(deck, show)
		: restart !== undefined && show.kind !== "kiosk"
			? refused("unsupported", "a restart outside kiosk mode")
			: undefined
}

// ODF presentation:settings (§9.6) has no kiosk mode, show without narration, pen or laser colour or range end: a
// range runs from its start page to the last page, and a pause is the one between loops.
export function checkOdpShow(deck: Deck, show: ShowSettings): Refused | undefined {
	if (show.kind === "kiosk") return refused("unsupported", "kiosk mode in ODF")
	if (show.showNarration === false) return refused("unsupported", "a show without narration in ODF")
	if (show.penColor !== undefined) return refused("unsupported", "a pen colour in ODF")
	if (show.laserColor !== undefined) return refused("unsupported", "a laser pointer colour in ODF")
	if (show.range.kind === "range" && show.range.end !== deck.slides.length)
		return refused("unsupported", "a slide range ending before the last slide in ODF")
	if (show.restartMs !== undefined && !show.loop) return refused("unsupported", "a pause without looping in ODF")

	return undefined
}

// The custom shows, or why the deck cannot hold them: each named (in ODF, which finds a show by its name, no two by
// the same name), with its own id, holding the deck's slides (a slide may come more than once).
export function checkCustomShows(deck: Deck, shows: readonly CustomShow[]): Refused | undefined {
	if (!Array.isArray(shows)) return refused("malformed", "custom shows")
	if (shows.length > DEFAULT_PRESENTATION_BUDGETS.customShows) return refused("tooLarge", "custom shows")

	const slides = new Set(deck.slides)
	const names = new Set<string>()
	const ids = new Set<number>()

	for (const show of shows) {
		if (typeof show.name !== "string" || show.name.trim() === "") return refused("malformed", "custom show name")

		if (deck.format === "odp" && names.has(show.name)) return refused("malformed", `custom show name ${show.name} given twice`)
		if (!Number.isInteger(show.id) || show.id < 0 || show.id > MAX_CUSTOM_SHOW_ID || ids.has(show.id))
			return refused("malformed", `custom show id ${String(show.id)}`)
		if (!Array.isArray(show.slides)) return refused("malformed", `custom show ${show.name} slides`)

		for (const ref of show.slides) if (!slides.has(ref)) return refused("notFound", `a slide of custom show ${show.name}`)

		names.add(show.name)
		ids.add(show.id)
	}

	return undefined
}

// The view aids, or why the deck cannot hold them.
export function checkViewAids(deck: Deck, aids: SlideViewAids): Refused | undefined {
	if (deck.format !== "pptx") return refused("unsupported", `grid and guides in ${deck.format}`)

	const { grid, guides } = aids

	if (typeof grid !== "object" || grid === null || typeof grid.snap !== "boolean" || typeof aids.showGuides !== "boolean")
		return refused("malformed", "view aids")

	for (const step of [grid.cx, grid.cy])
		if (!Number.isInteger(step) || step < 1 || step > MAX_GRID_SPACING) return refused("malformed", `grid spacing ${String(step)}`)

	if (!Array.isArray(guides)) return refused("malformed", "guides")
	if (guides.length > MAX_SLIDE_GUIDES) return refused("tooLarge", "guides")

	for (const guide of guides) {
		if (guide.axis !== "x" && guide.axis !== "y") return refused("malformed", "guide axis")
		if (!Number.isFinite(guide.at) || Math.abs(guide.at / GUIDE_POS_EMU) > MAX_GUIDE_POS)
			return refused("malformed", `guide at ${String(guide.at)}`)
	}

	return undefined
}

export const applyPresentation: ApplyFamily<PresentationOp> = {
	apply(deck, op) {
		if (op.kind === "setViewAids") {
			const failure = checkViewAids(deck, op.aids)

			if (failure !== undefined) return failure

			const prior = slideViewAids(deck)

			deck.grid = { cx: op.aids.grid.cx, cy: op.aids.grid.cy, snap: op.aids.grid.snap }
			deck.guides = op.aids.guides.map(guide => ({ axis: guide.axis, at: guide.at }))
			deck.showGuides = op.aids.showGuides

			return {
				kind: "applied",
				inverse: { ops: [{ family: "presentation", kind: "setViewAids", aids: prior }], bytes: 0 },
				op
			}
		}

		if (op.kind === "setCustomShows") {
			const failure = checkCustomShows(deck, op.shows)

			if (failure !== undefined) return failure

			const prior = deck.customShows
			const priorShow = deck.show
			const inverse: DeckOp[] = [{ family: "presentation", kind: "setCustomShows", shows: prior }]

			deck.customShows = op.shows.map(show => ({ name: show.name, id: show.id, slides: [...show.slides] }))

			const range = priorShow.range

			if (range.kind === "customShow" && !deck.customShows.some(show => show.id === range.id)) {
				deck.show = { ...cloneModel(priorShow), range: { kind: "all" } }
				inverse.push({ family: "presentation", kind: "setShow", show: priorShow })
			}

			deck.revision++

			return { kind: "applied", inverse: { ops: inverse, bytes: 0 }, op }
		}

		const failure = checkShow(deck, op.show)

		if (failure !== undefined) return failure

		const prior = deck.show

		deck.show = cloneModel(op.show)
		deck.revision++

		return { kind: "applied", inverse: { ops: [{ family: "presentation", kind: "setShow", show: prior }], bytes: 0 }, op }
	},
	touches: op => (op.kind === "setCustomShows" ? CUSTOM_SHOW_TOUCHES : op.kind === "setViewAids" ? VIEW_AIDS_TOUCHES : SHOW_TOUCHES)
}

// A slide op that changes the slide list keeps the show's slide range inside the deck: a range never ends past the
// last slide (p:sldRg holds slide numbers), and an ODF range runs from its start page to the last slide. A range left
// with no slide plays them all. The range it replaced comes back with the op's inverse.
export const SLIDE_LIST_SHOW_TOUCH: Touch = { kind: "presentation", what: "show" }

export function fittedShowRange(deck: Deck): ShowSettings["range"] {
	const range = deck.show.range
	const count = deck.slides.length

	if (range.kind !== "range") return range
	if (count === 0 || range.start > count) return { kind: "all" }

	const end = deck.format === "odp" ? count : Math.min(range.end, count)

	return end === range.end ? range : { kind: "range", start: range.start, end }
}

export function withFittedShowRange<O extends DeckOp>(deck: Deck, result: ApplyResult<O>): ApplyResult<O> {
	if (result.kind !== "applied") return result

	const prior = deck.show
	const range = fittedShowRange(deck)

	if (range === prior.range) return result

	deck.show = { ...cloneModel(prior), range }
	deck.revision++

	return {
		...result,
		inverse: { ops: [...result.inverse.ops, { family: "presentation", kind: "setShow", show: prior }], bytes: result.inverse.bytes }
	}
}
