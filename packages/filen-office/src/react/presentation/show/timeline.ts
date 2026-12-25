import type { Transition } from "../../../core/anim/model"
import type { CustomShow, ShowSettings, SlideRef } from "../../../core/presentation/model"
import { DEFAULT_CLR_MAP, resolveColor } from "../../../core/presentation/theme"

// Which slide the show is on and where next and previous go: the slides a show runs through (a custom show's in its
// order; else the deck's, hidden ones skipped, within the settings' slide range), a slide shown by a jump outside
// that run (its neighbours are then the deck's), a custom show entered by an action that returns to where it was
// left, and the end (or the first slide again when the show loops). DOM-free: the player drives it.

export interface ShowSlide {
	readonly ref: SlideRef
	readonly hidden: boolean
}

// The deck indices a show runs through: a custom show's slides in its order, else every visible slide (within
// `range`, 1-based inclusive slide numbers, when given).
export function showSequence(
	slides: readonly ShowSlide[],
	customShow: CustomShow | undefined,
	range?: { readonly start: number; readonly end: number }
): number[] {
	if (customShow !== undefined) {
		const indices = new Map(slides.map((slide, index) => [slide.ref, index]))

		return customShow.slides.flatMap(ref => {
			const index = indices.get(ref)

			return index === undefined ? [] : [index]
		})
	}

	const out: number[] = []

	slides.forEach((slide, index) => {
		if (slide.hidden) return
		if (range !== undefined && (index + 1 < range.start || index + 1 > range.end)) return

		out.push(index)
	})

	return out
}

// The deck index right after `index` when that slide is hidden (where PowerPoint's H goes), else undefined.
export function hiddenAfter(slides: readonly ShowSlide[], index: number): number | undefined {
	return slides[index + 1]?.hidden === true ? index + 1 : undefined
}

export interface ShowPosition {
	// Into the run; -1 for a slide shown by a jump outside it (`index` holds it).
	readonly step: number
	readonly index: number
}

export type ShowMove = { readonly kind: "slide"; readonly position: ShowPosition } | { readonly kind: "end" } | { readonly kind: "none" }

// The settings a show runs with (the deck's p:showPr, or what Set Up Slide Show chose).
export interface ShowOptions {
	readonly loop: boolean
	// Kiosk: loops, clicks do not advance (only actions, triggers and timings do).
	readonly kiosk: boolean
	// Slides advance by their timings (transition advance-after).
	readonly useTimings: boolean
	readonly range?: { readonly start: number; readonly end: number }
	readonly customShow?: number
	// Kiosk restart after this long without input (ms).
	readonly restartMs?: number
	// Show without animation (showAnimation="0"): every slide enters with its main sequence at its end state.
	readonly withoutAnimation?: boolean
	// Show without narration (an explicit showNarration="0"): recorded narration (p:audio isNarration) never plays.
	readonly withoutNarration?: boolean
	// Transitions play as plain cross-fades (their sounds and timings kept), builds inside a slide as authored; the
	// viewer's prefers-reduced-motion when the host leaves it out.
	readonly reducedMotion?: boolean
	// The pen's colour (penClr), RGB hex; the ink's default without it.
	readonly penColor?: string
	// The laser pointer's colour (p14:laserClr), RGB hex; the laser's default red without it.
	readonly laserColor?: string
	// Browsed by an individual (p:browse; ODF presentation:full-screen="false"): the page runs it in a window with a
	// status bar instead of full screen.
	readonly browse?: boolean
}

export const DEFAULT_SHOW_OPTIONS: ShowOptions = { loop: false, kiosk: false, useTimings: true }

// The options of a deck's own show settings.
export function showOptionsOf(settings: ShowSettings | undefined): ShowOptions {
	if (settings === undefined) return DEFAULT_SHOW_OPTIONS

	const kiosk = settings.kind === "kiosk"
	// A theme slot has no RGB outside a slide: the pen and the laser keep their defaults.
	const pen = settings.penColor === undefined ? undefined : resolveColor(settings.penColor, { theme: undefined, clrMap: DEFAULT_CLR_MAP })
	const laser =
		settings.laserColor === undefined ? undefined : resolveColor(settings.laserColor, { theme: undefined, clrMap: DEFAULT_CLR_MAP })

	return {
		loop: settings.loop || kiosk,
		kiosk,
		useTimings: settings.useTimings || kiosk,
		...(settings.range.kind === "range" ? { range: { start: settings.range.start, end: settings.range.end } } : {}),
		...(settings.range.kind === "customShow" ? { customShow: settings.range.id } : {}),
		...(kiosk && settings.restartMs !== undefined ? { restartMs: settings.restartMs } : {}),
		...(settings.showAnimation ? {} : { withoutAnimation: true }),
		...(settings.showNarration === false ? { withoutNarration: true } : {}),
		...(pen === undefined ? {} : { penColor: pen.hex }),
		...(laser === undefined ? {} : { laserColor: laser.hex }),
		...(settings.kind === "browse" ? { browse: true } : {})
	}
}

interface CustomRun {
	readonly show: CustomShow
	// Where an action entered it from, to return to after its last slide; undefined: the show ends with it.
	readonly returnTo: ShowPosition | undefined
	// The run it was entered from (another custom show or zoom), taken up again on that return.
	readonly outer: CustomRun | undefined
}

// A custom show or zoom asked for: entered once the show goes to `position`, its first slide.
interface PendingRun {
	readonly position: ShowPosition
	readonly show: CustomShow
	readonly returnAfter: boolean
}

export class ShowNavigator {
	private readonly slides: readonly ShowSlide[]
	private readonly customShows: readonly CustomShow[]
	private readonly options: ShowOptions
	private custom: CustomRun | undefined
	private pending: PendingRun | undefined
	private sequence: number[]
	// Whether the show went to a slide yet (`position` is the run's first before).
	private shown = false
	position: ShowPosition
	// The slide shown before the current one ("last viewed" jumps).
	lastViewed: number | undefined

	constructor(slides: readonly ShowSlide[], customShows: readonly CustomShow[], options: ShowOptions) {
		this.slides = slides
		this.customShows = customShows
		this.options = options

		const show = customShows.find(candidate => candidate.id === options.customShow)

		this.custom = show === undefined ? undefined : { show, returnTo: undefined, outer: undefined }
		this.sequence = this.run()
		this.position = { step: 0, index: this.sequence[0] ?? 0 }
	}

	private run(): number[] {
		return showSequence(this.slides, this.custom?.show, this.custom === undefined ? this.options.range : undefined)
	}

	get length(): number {
		return this.sequence.length
	}

	get indices(): readonly number[] {
		return this.sequence
	}

	// The position of deck slide `index` (in the run, or outside it).
	at(index: number): ShowPosition {
		const step = this.sequence.indexOf(index)

		return { step, index }
	}

	first(): ShowPosition {
		return { step: 0, index: this.sequence[0] ?? 0 }
	}

	last(): ShowPosition {
		return { step: this.sequence.length - 1, index: this.sequence[this.sequence.length - 1] ?? 0 }
	}

	// Where one slide forward (1) or back (-1) goes from the current position.
	following(delta: 1 | -1): ShowMove {
		const position = this.position

		if (this.sequence.length === 0) return delta === 1 ? { kind: "end" } : { kind: "none" }

		// From a slide outside the run (a jump), the next one is the run's first after it in the deck.
		const after = position.step === -1 ? this.sequence.findIndex(index => index > position.index) : -1
		const following = after === -1 ? this.sequence.length : after
		const step = position.step === -1 ? (delta === 1 ? following : following - 1) : position.step + delta

		if (step >= this.sequence.length) {
			if (this.custom?.returnTo !== undefined) return { kind: "slide", position: this.custom.returnTo }
			if (this.options.loop || this.options.kiosk) return { kind: "slide", position: this.first() }

			return { kind: "end" }
		}

		if (step < 0) return { kind: "none" }

		return { kind: "slide", position: { step, index: this.sequence[step] ?? 0 } }
	}

	// Moves to `position` (as following(), at(), enterCustom() or enterZoom() gave it); leaving a custom show past its end
	// returns from it.
	go(position: ShowPosition): void {
		const pending = this.pending

		this.pending = undefined

		if (pending !== undefined && position === pending.position) {
			this.custom = pending.returnAfter
				? { show: pending.show, returnTo: this.position, outer: this.custom }
				: { show: pending.show, returnTo: undefined, outer: undefined }
			this.sequence = this.run()
		} else if (this.custom?.returnTo !== undefined && position === this.custom.returnTo) {
			this.custom = this.custom.outer
			this.sequence = this.run()
		}

		if (this.shown && position.index !== this.position.index) this.lastViewed = this.position.index

		this.shown = true
		this.position = position
	}

	// The first slide of custom show `id`, which go() enters the show at; undefined when it has none.
	enterCustom(id: number, returnAfter: boolean): ShowPosition | undefined {
		const show = this.customShows.find(candidate => candidate.id === id)

		return show === undefined ? undefined : this.enter(show, returnAfter)
	}

	// The first of a zoom's slides (deck order, as a section lists them), which go() enters them at, to return to the slide
	// left then after the last; undefined when none is in the deck.
	enterZoom(slides: readonly SlideRef[]): ShowPosition | undefined {
		return this.enter({ name: "", id: -1, slides: [...slides] }, true)
	}

	// Nothing changes until go(): the slide asked for may still be drawn, and another move can overtake it.
	private enter(show: CustomShow, returnAfter: boolean): ShowPosition | undefined {
		const index = showSequence(this.slides, show)[0]

		if (index === undefined) return undefined

		const position = { step: 0, index }

		this.pending = { position, show, returnAfter }

		return position
	}

	// The deck index the run shows after the current slide (the presenter's and the prefetch's "next"), or undefined
	// at the end.
	peek(): number | undefined {
		const move = this.following(1)

		return move.kind === "slide" ? move.position.index : undefined
	}
}

// When a slide shown since `shownAt` advances by its timing: its transition's advance-after once nothing is left to
// play on it (`idleAt`), undefined when it waits for a click.
export function advanceAt(
	transition: Transition | undefined,
	options: ShowOptions,
	shownAt: number,
	idleAt: number | undefined
): number | undefined {
	const after = transition?.advance.afterMs

	if (!options.useTimings || after === undefined || idleAt === undefined) return undefined

	return Math.max(shownAt + after, idleAt)
}
