import { isMacPlatform } from "@filen/shared/keymap"
import type {
	CompiledTimegraph,
	LayerState,
	TimeEvent,
	TimegraphInstance,
	TimegraphSource,
	TimeNode,
	TimingTree,
	Transition
} from "../../../core/anim/model"
import { attributeEntry, narrationShapes } from "../../../core/anim/attributes"
import { compileSource, holdsAdvance, instantiate } from "../../../core/anim/timegraph"
import { randomTransitionKind } from "../../../core/anim/transitions"
import type { DocxLinkTarget } from "../../../core/docx/layout/pageData"
import { EMU_PER_PX } from "../../../core/drawingml/index"
import { DEFAULT_PRESENTATION_BUDGETS } from "../../../core/presentation/budget"
import {
	PresentationError,
	type Action,
	type CustomShow,
	type Section,
	type SlideRef,
	type SlideZoom
} from "../../../core/presentation/model"
import type { PresentationNotice, PresentationSessionApi, ShowLayer, SlideLayer, SlideRender } from "../../../dom/presentation/protocol"
import {
	presentationActions,
	type ActionTrigger,
	type PresentationActionActivator,
	type PresentationActionPolicy,
	type PresentationJump
} from "../links"
import { showKeyCommand, type ShowKeyBindings } from "../presenter/keys"
import type { PaintedSlide, SlidePainter } from "../SlideView"
import type { ShowController, ShowEvent, ShowEventType, ShowFrom, ShowMirror, ShowScreen, ShowStart } from "./controller"
import { layerBoxes, layerIndices, layerPlanOf, layerTree } from "./layers"
import { StageMirror } from "./mirror"
import {
	buildStageSlide,
	yieldFocus,
	type ShowMediaControl,
	type ShowMediaHandle,
	type ShowMediaMount,
	type ShowSoundHandle,
	type StageSlide
} from "./stage"
import { advanceAt, hiddenAfter, ShowNavigator, type ShowOptions, type ShowPosition, type ShowSlide } from "./timeline"
import { transitionDurationMs, transitionStyles } from "./transitions"
import { transitions3d } from "./transitions3d"
import { webglTransitions } from "./webgl/index"

// The slide show player: a ShowController over the slides' timegraphs and the worker's layer bitmaps. Each slide is
// prepared before it is shown (its timing compiled here from the worker's source, its layers drawn by the worker at the
// stage's size) while the one before plays; the slide after the current one is prepared ahead. A frame samples the
// current slide's timegraph and writes compositor properties only; the frame loop runs while something moves and
// stops when nothing will (no CPU while a slide waits for a click), waking for the next timed begin. Transitions play
// on the two slide boxes. A slide whose layers cannot be drawn is painted by the SVG compositor, without animation.

export interface PlayerProps {
	readonly slides: readonly ShowSlide[]
	readonly customShows: readonly CustomShow[]
	// The deck's sections, which a section or summary Zoom plays; absent: those play their jump's slide alone.
	readonly sections?: readonly Section[]
	readonly renders: ReadonlyMap<SlideRef, SlideRender>
	// EMU.
	readonly size: { readonly cx: number; readonly cy: number }
	readonly painter: SlidePainter
	readonly session: PresentationSessionApi | undefined
	readonly options: ShowOptions
	readonly policy: PresentationActionPolicy | undefined
	readonly actions: PresentationActionActivator | undefined
	readonly media: ShowMediaMount | undefined
	readonly onSlide: ((index: number) => void) | undefined
	readonly onEnd: () => void
	// The show's keys: only these run a command, so a key moved off one no longer does.
	readonly bindings: ShowKeyBindings
	readonly labels: {
		readonly action: (action: Action, layer: SlideLayer) => string
		readonly trigger: (layer: SlideLayer) => string
		readonly link: (link: DocxLinkTarget) => string
		readonly media: (layer: SlideLayer) => string
	}
}

// A renderer of the transitions the 2D stage does not draw (3D, particles, morph). The worker sends the slide's own
// transition (TimegraphSource.authored) beside the one the stage draws for it (its mc:Fallback); a renderer that
// draws the authored kind is asked to run it, and when it declines (or stops mid-run) the fallback plays.
export interface ShowTransitionContext {
	readonly document: Document
	// The stage host: the slide boxes live in it, at slide px, scaled with it.
	readonly host: HTMLElement
	readonly outgoing: HTMLElement | undefined
	readonly incoming: HTMLElement
	// The authored transition.
	readonly transition: Transition
	// Slide px.
	readonly slide: { readonly w: number; readonly h: number }
	// Device px per slide px.
	readonly pixelRatio: number
	// Bitmap bytes the run may hold beside the slides on stage (their own and their preparations' counted).
	readonly budgetBytes: number
	// What the renderer prepared for this pair of slides, when it prepared against this outgoing slide.
	readonly prepared?: ShowTransitionPrepared
	readonly outgoingSlide?: SlideRef
	readonly incomingSlide: SlideRef
}

export interface ShowTransitionRun {
	// Draws progress 0..1; false when it can draw no more (the player plays the fallback from there).
	frame(progress: number): boolean
	// Leaves both slide boxes as they were and frees everything the run held.
	finish(): void
}

export interface ShowTransitionPrepared {
	// The outgoing slide it was prepared against.
	readonly outgoing: SlideRef | undefined
	// Bytes held until release.
	readonly bytes: number
	release(): void
}

export interface ShowTransitionRequest {
	readonly transition: Transition
	readonly session: PresentationSessionApi | undefined
	readonly outgoing: SlideRef | undefined
	readonly outgoingSource: TimegraphSource | undefined
	readonly incoming: SlideRef
	readonly incomingSource: TimegraphSource | undefined
	// The stage width (CSS px) layers are drawn for, and the device pixel ratio.
	readonly widthPx: number
	readonly dpr: number
	readonly signal: { readonly aborted: boolean }
}

export interface ShowTransitionRenderer {
	draws(kind: string, namespace: Transition["namespace"]): boolean
	// Work done while the slide is prepared (programs compiled, objects drawn), so the run's start does none of it.
	prepare?(request: ShowTransitionRequest): Promise<ShowTransitionPrepared | undefined>
	// undefined: the player plays the file's mc:Fallback.
	start(context: ShowTransitionContext): ShowTransitionRun | undefined
	// Called once per show with the transition kinds the deck's slides use, at the first slide's preparation (before
	// it is shown): set-up a renderer would otherwise do while a slide animates. Released when the show ends.
	warm?(document: Document, kinds: readonly string[]): { release(): void } | undefined
}

const TRANSITION_RENDERERS: readonly ShowTransitionRenderer[] = [transitions3d, webglTransitions]

// A section by its p14:section id, compared as a GUID (braces and case aside).
function sectionById(sections: readonly Section[], id: string): Section | undefined {
	const key = guidKey(id)

	return sections.find(section => guidKey(section.id) === key)
}

function guidKey(id: string): string {
	return id
		.trim()
		.replace(/^\{|\}$/gu, "")
		.toUpperCase()
}

function rendererOf(transition: Transition | undefined): ShowTransitionRenderer | undefined {
	if (transition === undefined) return undefined

	return TRANSITION_RENDERERS.find(renderer => renderer.draws(transition.kind, transition.namespace))
}

// p:random plays a kind picked afresh for each run (ECMA-376 Part 1 §19.3.1 random: it can differ each time), with
// that kind's default options and random's own duration, advance and sound.
function resolveRandom(transition: Transition | undefined): Transition | undefined {
	if (transition?.kind !== "random" || transition.namespace !== "p") return transition

	return { ...transition, kind: randomTransitionKind(Math.random()), options: {} }
}

// Reduced motion: a transition plays as a plain cross-fade of its duration (its sound and advance kept); a cut stays one.
function crossFade(transition: Transition | undefined): Transition | undefined {
	if (transition === undefined) return undefined

	const durationMs = transitionDurationMs(transition)

	return durationMs === 0 ? transition : { ...transition, kind: "fade", namespace: "p", options: {}, durationMs }
}

// A renderer's preparation for a slide, held with the slide.
interface TransitionPreparation {
	readonly renderer: ShowTransitionRenderer
	// The outgoing slide it is made against.
	readonly outgoing: SlideRef | undefined
	readonly signal: { aborted: boolean }
	readonly promise: Promise<ShowTransitionPrepared | undefined>
	result: ShowTransitionPrepared | undefined
}

// What the player tells its React shell.
export interface PlayerView {
	slide(index: number): void
	screen(screen: ShowScreen): void
}

interface Prepared {
	readonly index: number
	readonly ref: SlideRef
	// The stage width (CSS px) the layers were drawn for, and the one they are being drawn again for.
	width: number
	redrawing: number | undefined
	readonly stage: StageSlide
	readonly graph: CompiledTimegraph | undefined
	readonly source: TimegraphSource | undefined
	readonly boxes: Float64Array
	readonly transition: Transition | undefined
	// The slide's own transition when `transition` is its fallback (a renderer may draw it).
	readonly authored: Transition | undefined
	// A renderer's preparation of `authored` (against the slide on stage when this one was prepared).
	preparation: TransitionPreparation | undefined
	// The sound the slide's own transition plays as it enters (also when the player draws its fallback).
	readonly sound: Transition["sound"]
	readonly triggers: ReadonlySet<number>
	// Whole-shape layer by shape id.
	readonly layerOf: ReadonlyMap<number, number>
	// Layers whose colours or text style animate (painted again as DOM for those frames).
	readonly domLayers: ReadonlySet<number>
	// The render its click targets (or its fallback paint) came from.
	render: SlideRender | undefined
	painted: PaintedSlide | undefined
	// Shown without layers (the SVG compositor).
	readonly fallback: boolean
	// Media that play over more than their own slide (p:cMediaNode numSld): slides played over, by shape id.
	readonly spans: ReadonlyMap<number, number>
	// Show without narration: the shapes whose recorded narration is never played (empty otherwise).
	readonly narration: ReadonlySet<number>
	// A medium was taken off it to play on (its targets are placed again when it is shown).
	taken: boolean
}

// A medium playing on past its slide, in the show's carry host.
interface Carried {
	readonly index: number
	readonly handle: ShowMediaHandle
	readonly box: HTMLElement
	// Slides it may still play over.
	left: number
}

interface Playing {
	readonly prepared: Prepared
	readonly instance: TimegraphInstance | undefined
	// performance time of the slide's t = 0.
	clock: number
	readonly shownAt: number
	step: number
	readonly steps: number
	// The media commands sent, by shape.
	readonly media: Map<number, string>
	// Where the last play sent to a medium began (LayerState.media atMs), by shape, unless previous took it back.
	readonly plays: Map<number, number | undefined>
	// While no probe found the slide settled again.
	busyUntil: number
	// Shapes whose font-size effect was reported.
	readonly scaled: Set<number>
	// The slide's timeline began (its transition is over): its timed advance may be armed.
	began: boolean
}

interface TransitionRun {
	readonly from: Prepared | undefined
	readonly to: Prepared
	// The fallback the stage draws (from the start, or from where a renderer stopped).
	readonly transition: Transition
	readonly start: number
	readonly duration: number
	// The renderer's run of the authored transition, while it draws.
	custom: ShowTransitionRun | undefined
}

const BUDGETS = DEFAULT_PRESENTATION_BUDGETS.timing
// Main-sequence steps are fired this far apart when a slide is shown at its end (previous from the next slide).
const STEP_SPACING_MS = 10 * 60 * 1000
// A slide is settled when samples this far ahead equal the current one (an indefinitely repeating effect differs).
const PROBES_MS = [333, 777] as const
// Until a frame wakes the loop for a timed begin that is further away than this, the loop sleeps on a timer.
const AWAKE_MS = 48
// Stage widths are drawn again once the stage grew past this ratio of what the layers were drawn for.
const REDRAW_RATIO = 1.25
// Layer bitmap bytes held over all prepared slides (each slide's own are capped by the worker at half of it): the
// slide on stage is pinned, the one before it goes first.
export const SHOW_HELD_BYTES = 256 * 1024 * 1024
// A transition also ends on a timer this long after its duration: animation frames never run in a hidden tab.
const TRANSITION_GRACE_MS = 100
// Media carried past their slide at once (the oldest stops first).
const MAX_CARRIED = 4
// PowerPoint's media keys: Alt+Up/Down volume, Alt+Shift+PageDown/PageUp 3 s, Alt+Shift+Right/Left 0.25 s.
const VOLUME_STEP = 0.1
const SKIP_MS = 3000
const STEP_MS = 250

// What a key does in the show (`code` for the Alt chords: Option changes the key's character on a Mac).
export interface ShowKeyInput {
	readonly key: string
	readonly code?: string
	readonly typed: string
	readonly altKey?: boolean
	readonly ctrlKey?: boolean
	readonly metaKey?: boolean
	readonly shiftKey?: boolean
}

type MediaKey = { readonly kind: "toggle" } | { readonly kind: "stop" } | ShowMediaControl

// The media command of a slide show media chord (support.microsoft.com, keyboard shortcuts to deliver a presentation).
function mediaKeyOf(event: ShowKeyInput): MediaKey | undefined {
	const code = event.code ?? ""
	const alt = event.altKey === true
	const ctrl = event.ctrlKey === true
	const meta = event.metaKey === true
	const shift = event.shiftKey === true

	if (ctrl && !alt && !meta && !shift && (code === "Space" || event.key === " ")) return { kind: "toggle" }
	if (!alt || ctrl || meta) return undefined

	if (shift) {
		switch (code) {
			case "PageDown":
				return { kind: "seekBy", ms: SKIP_MS }
			case "PageUp":
				return { kind: "seekBy", ms: -SKIP_MS }
			case "ArrowRight":
				return { kind: "seekBy", ms: STEP_MS }
			case "ArrowLeft":
				return { kind: "seekBy", ms: -STEP_MS }
		}

		return undefined
	}

	switch (code) {
		case "KeyP":
			return { kind: "toggle" }
		case "KeyQ":
			return { kind: "stop" }
		case "KeyU":
			return { kind: "mute" }
		case "ArrowUp":
			return { kind: "volumeBy", by: VOLUME_STEP }
		case "ArrowDown":
			return { kind: "volumeBy", by: -VOLUME_STEP }
		case "End":
			return { kind: "bookmark", direction: 1 }
		case "Home":
			return { kind: "bookmark", direction: -1 }
	}

	return undefined
}

// Per shape, the slides its audio or video plays over when that is more than its own (numSld, ECMA-376 §19.5.17).
function mediaSpans(timing: TimingTree | undefined): ReadonlyMap<number, number> {
	const spans = new Map<number, number>()

	if (timing === undefined) return spans

	const stack: TimeNode[] = [timing.root]

	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		if (node.kind === "behavior") {
			const behavior = node.behavior

			if ((behavior.type === "audio" || behavior.type === "video") && behavior.target.kind === "shape" && (behavior.numSld ?? 1) > 1)
				spans.set(behavior.target.shape, Math.max(spans.get(behavior.target.shape) ?? 0, behavior.numSld ?? 1))
		}

		stack.push(...node.ctn.children, ...(node.ctn.subTnLst ?? []))
	}

	return spans
}

const NO_SHAPES: ReadonlySet<number> = new Set()

type Listeners = {
	[T in ShowEventType]?: Set<(event: Extract<ShowEvent, { type: T }>) => void>
}

function modifierOf(event: { readonly metaKey: boolean; readonly ctrlKey: boolean }): boolean {
	return isMacPlatform() ? event.metaKey : event.ctrlKey
}

function stepOf(instance: TimegraphInstance): number {
	return instance.snapshot().step
}

export class ShowPlayer implements ShowController {
	private props: PlayerProps
	private readonly view: PlayerView
	private readonly host: HTMLDivElement
	private readonly document: Document
	private readonly window: Window
	private nav: ShowNavigator
	private readonly cache = new Map<number, { width: number; readonly promise: Promise<Prepared | undefined> }>()
	private readonly ready = new Map<number, Prepared>()
	private playing: Playing | undefined
	private run: TransitionRun | undefined
	// The slide a navigation is about to show (prepared, not yet on stage): never evicted, by the navigation's
	// generation.
	private arriving: { readonly prepared: Prepared; readonly generation: number } | undefined
	private screenState: ShowScreen = "slide"
	private ended = false
	private disposed = false
	// What the renderers set up for the deck at show entry (undefined: not yet asked).
	private warmed: { release(): void }[] | undefined
	private readonly listeners: Listeners = {}
	private raf = 0
	private wake: ReturnType<typeof setTimeout> | undefined
	private advance: ReturnType<typeof setTimeout> | undefined
	private wakeAt = Number.NaN
	private transitionEnd: ReturnType<typeof setTimeout> | undefined
	// Media playing on past their slide (Play Across Slides), oldest first, their boxes in `carryHost`.
	private readonly carried: Carried[] = []
	private carryHost: HTMLDivElement | undefined
	// The transition sound playing (a looped one until the next sound or a stop).
	private sounding: ShowSoundHandle | undefined
	private restart: ReturnType<typeof setTimeout> | undefined
	// Bumped by every navigation: an older navigation's preparation does not show its slide.
	private generation = 0
	// The slide a navigation goes to, from its start until that slide is on stage: it stays held meanwhile, and the slide
	// being left arms no timed advance.
	private navigating: number | undefined
	private stageWidth = 0
	private dpr = 1
	private readonly blackout: HTMLDivElement
	// The blackout's colour as last written (black, or a transition's overlay).
	private overlay = "#000000"
	private activator: PresentationActionActivator | undefined
	// Live copies of the stage (the presenter's current slide), given each frame as it is written.
	private readonly mirrors = new Set<StageMirror>()
	// The viewer's prefers-reduced-motion (live), for a show whose options leave reducedMotion out.
	private readonly motionQuery: MediaQueryList | undefined

	constructor(host: HTMLDivElement, props: PlayerProps, view: PlayerView) {
		this.host = host
		this.props = props
		this.view = view
		this.document = host.ownerDocument
		this.window = this.document.defaultView ?? (globalThis as unknown as Window)
		this.nav = new ShowNavigator(props.slides, props.customShows, props.options)
		this.motionQuery =
			typeof this.window.matchMedia === "function" ? this.window.matchMedia("(prefers-reduced-motion: reduce)") : undefined
		this.blackout = this.document.createElement("div")
		this.blackout.className = "fo-show-black"
		this.blackout.style.cssText = "position:absolute;inset:0;background:#000000;opacity:0;pointer-events:none;z-index:2"
		this.host.appendChild(this.blackout)
		this.activator = this.activatorOf(props)
	}

	// Transitions play as cross-fades, without their renderers (ShowOptions.reducedMotion, else the viewer's setting).
	private reducedMotion(): boolean {
		return this.props.options.reducedMotion ?? this.motionQuery?.matches === true
	}

	// --- Props and size ---

	update(props: PlayerProps): void {
		const rendersChanged = props.renders !== this.props.renders

		this.props = props
		this.activator = this.activatorOf(props)

		if (!rendersChanged) return

		const staged = this.playing?.prepared
		const render = staged?.render

		for (const prepared of this.ready.values()) this.place(prepared)

		// A medium placed on the slide on stage just now has a command of the timeline waiting, which rests.
		if (staged?.render !== render) this.wakeFrame()
	}

	// The stage's slide width on screen (CSS px) and the device pixel ratio.
	resize(width: number, dpr: number): void {
		this.stageWidth = width
		this.dpr = dpr

		// Not laid out (yet, or hidden).
		if (width <= 0) return

		const target = this.width()
		const playing = this.playing
		let evicted = false

		// Drawn again at the new size from the next preparation on; the slide on stage at once.
		for (const [index, entry] of this.cache) {
			if (entry.width * REDRAW_RATIO >= target || index === playing?.prepared.index) continue

			this.evict(index)
			evicted = true
		}

		this.redraw()

		if (evicted && playing?.began === true && this.run === undefined) this.prefetch()
	}

	// Draws the slide on stage again once the stage grew past REDRAW_RATIO of the width its layers are drawn for. Its
	// canvases take the new drawing, so its media, click targets and timeline go on. A transition into it first ends
	// (begin() asks again): its renderer may read the canvases.
	private redraw(): void {
		const session = this.props.session
		const prepared = this.playing?.prepared
		const width = this.width()

		if (session === undefined || prepared === undefined || prepared.fallback || this.run !== undefined) return
		if ((prepared.redrawing ?? prepared.width) * REDRAW_RATIO >= width) return

		prepared.redrawing = width
		void this.drawLayers(session, prepared.ref, width, prepared.source).then(
			layers => {
				this.redrawn(prepared, width, layers)
			},
			() => {
				// It stays as it is, to be asked for again.
				if (prepared.redrawing === width) prepared.redrawing = undefined
			}
		)
	}

	private redrawn(prepared: Prepared, width: number, layers: readonly ShowLayer[]): void {
		const current = prepared.redrawing === width
		const playing = this.playing
		const staged = playing?.prepared === prepared

		if (current) prepared.redrawing = undefined

		// A larger one was asked for since, the slide was let go, or a transition shows it.
		const wanted =
			current &&
			!this.disposed &&
			(staged || this.ready.get(prepared.index) === prepared) &&
			this.run?.from !== prepared &&
			this.run?.to !== prepared

		if (wanted && prepared.stage.redraw(layers)) {
			const held = this.cache.get(prepared.index)

			prepared.width = width

			if (held !== undefined && this.ready.get(prepared.index) === prepared) held.width = width

			// Made for the old size; the slide on stage needs none.
			if (staged) this.releasePreparation(prepared)

			this.fitBudget()

			return
		}

		// Not while a navigation is about to show this very slide again.
		if (wanted && staged && this.arriving?.prepared !== prepared)
			this.swap(playing, this.assemble(prepared.index, prepared.ref, width, prepared.graph, prepared.source, layers))
		else for (const layer of layers) layer.bitmap.close()
	}

	private activatorOf(props: PlayerProps): PresentationActionActivator | undefined {
		if (props.policy === undefined) return props.actions

		const policy = props.policy

		return presentationActions({
			...policy,
			navigate: jump => {
				this.jump(jump)
			},
			refused: notice => {
				policy.refused?.(notice)
				this.emit({ type: "notice", notice })
			},
			media: request => {
				this.playing?.prepared.stage.media.get(request.shape.id)?.click()
				policy.media?.(request)
			}
		})
	}

	// --- Controller ---

	start(from?: ShowFrom): Promise<ShowStart> {
		if (this.disposed) return Promise.resolve({ kind: "refused", reason: "closed" })

		this.ended = false

		// A kiosk restarts after its inactivity time also when nobody touches it.
		const started = (): ShowStart => {
			this.armRestart()

			return { kind: "started" }
		}

		if (from !== undefined && "customShow" in from) {
			const first = this.nav.enterCustom(from.customShow, false)

			if (first === undefined) return Promise.resolve({ kind: "refused", reason: "notFound" })

			// Nothing is on stage yet: a move before its first slide shows is one within it.
			this.nav.go(first)

			return this.show(first, { transition: true }).then(started)
		}

		const index =
			from === undefined ? undefined : "index" in from ? from.index : this.props.slides.findIndex(slide => slide.ref === from.slide)

		if (index === undefined && this.nav.length === 0) return Promise.resolve({ kind: "refused", reason: "notFound" })
		if (index !== undefined && (index < 0 || index >= this.props.slides.length))
			return Promise.resolve({ kind: "refused", reason: "notFound" })

		return this.show(index === undefined ? this.nav.first() : this.nav.at(index), { transition: true }).then(started)
	}

	next(): void {
		this.input()
		this.advanceStep()
	}

	// The next step or slide; a timed advance is no input (a kiosk's inactivity time runs on).
	private advanceStep(): void {
		if (this.ended) return
		// Past the end screen the show ends.
		if (this.screenState === "end") {
			this.end()

			return
		}

		if (this.screenState !== "slide") {
			this.setScreen("slide")

			return
		}

		// A click during a transition completes it.
		if (this.run !== undefined) {
			this.finishTransition(this.now())

			return
		}

		const playing = this.playing
		const instance = playing?.instance

		if (playing !== undefined && instance !== undefined && playing.step < playing.steps) {
			instance.fire({ kind: "next" }, this.now() - playing.clock)

			const step = stepOf(instance)

			if (step <= playing.steps) {
				playing.step = step
				this.emit({ type: "step", index: playing.prepared.index, step })
				this.kick()

				return
			}
		}

		this.forward()
	}

	prev(): void {
		this.input()

		if (this.ended) return
		if (this.screenState !== "slide") {
			this.setScreen("slide", this.screenState === "end")

			return
		}

		const playing = this.playing

		if (this.run !== undefined) this.finishTransition(this.now())

		// Without animation a slide holds its end state: back goes to the previous slide.
		if (playing?.instance !== undefined && playing.step > 0 && this.props.options.withoutAnimation !== true) {
			const t = this.now() - playing.clock

			playing.instance.fire({ kind: "prev" }, t)
			playing.step = stepOf(playing.instance)

			if (playing.plays.size > 0)
				for (const state of playing.instance.sample(t))
					if (state.media === undefined) playing.plays.delete(playing.prepared.source?.layers.shapes[state.layer] ?? -1)

			this.emit({
				type: "step",
				index: playing.prepared.index,
				step: playing.step
			})
			this.kick()

			return
		}

		const move = this.nav.following(-1)

		if (move.kind === "slide") void this.show(move.position, { transition: false, atEnd: true })
	}

	goto(index: number): void {
		this.input()

		if (this.ended || index < 0 || index >= this.props.slides.length) return

		void this.show(this.nav.at(index), { transition: true })
	}

	nextHidden(): void {
		const index = hiddenAfter(this.props.slides, this.nav.position.index)

		if (index !== undefined) this.goto(index)
		else this.input()
	}

	// The first and last slide of the running show (custom show, range, hidden slides skipped).
	first(): void {
		this.input()
		this.jump({ kind: "internal", jump: "first" })
	}

	last(): void {
		this.input()
		this.jump({ kind: "internal", jump: "last" })
	}

	// The end screen is already black: B and W leave it as it is.
	black(): void {
		this.input()

		if (this.screenState !== "end") this.setScreen(this.screenState === "black" ? "slide" : "black")
	}

	white(): void {
		this.input()

		if (this.screenState !== "end") this.setScreen(this.screenState === "white" ? "slide" : "white")
	}

	end(): void {
		if (this.ended) return

		this.ended = true
		this.stop()
		this.emit({ type: "ended" })
		this.props.onEnd()
	}

	on<T extends ShowEventType>(type: T, listener: (event: Extract<ShowEvent, { type: T }>) => void): () => void {
		const store = this.listeners as Record<string, Set<unknown>>
		const set = (store[type] ??= new Set())

		set.add(listener)

		return () => {
			set.delete(listener)
		}
	}

	// --- Input from the stage ---

	key(event: ShowKeyInput): "handled" | "typed" | "ignored" {
		const key = event.key
		const media = mediaKeyOf(event)

		if (media !== undefined) {
			this.input()
			this.mediaKey(media)

			return "handled"
		}

		const modified = event.altKey === true || event.ctrlKey === true || event.metaKey === true

		// A slide number typed and then Enter goes to that slide.
		if (!modified && /^[0-9]$/u.test(key)) return "typed"

		if (!modified && key === "Enter" && event.typed !== "") {
			this.goto(Number(event.typed) - 1)

			return "handled"
		}

		const command = showKeyCommand(
			{
				key,
				code: event.code ?? "",
				altKey: event.altKey === true,
				ctrlKey: event.ctrlKey === true,
				metaKey: event.metaKey === true,
				shiftKey: event.shiftKey === true
			},
			this.props.bindings,
			isMacPlatform()
		)

		// Only the commands the player itself runs; the ink and pointer are the host's (presenter/keys.ts).
		switch (command) {
			case "next":
				this.next()
				return "handled"
			case "previous":
				this.prev()
				return "handled"
			case "first":
				this.first()
				return "handled"
			case "last":
				this.last()
				return "handled"
			case "nextHidden":
				this.nextHidden()
				return "handled"
			case "black":
				this.black()
				return "handled"
			case "white":
				this.white()
				return "handled"
			case "end":
				this.end()
				return "handled"
			default:
				return "ignored"
		}
	}

	// A plain click on the stage (not on a target): the next step, except in a kiosk. With the slide's "On Mouse Click"
	// off (transition advClick="0") a click plays its builds and completes its transition, never leaves it.
	click(): void {
		this.input()

		if (this.props.options.kiosk) return

		const playing = this.playing

		if (
			this.screenState === "slide" &&
			this.run === undefined &&
			playing !== undefined &&
			playing.step >= playing.steps &&
			playing.prepared.transition?.advance.onClick === false
		)
			return

		this.next()
	}

	// The media chord on the slide's focused medium, else its only one, else the topmost one playing.
	private mediaKey(command: MediaKey): void {
		const stage = this.playing?.prepared.stage

		if (stage === undefined || stage.media.size === 0) return

		let target = stage.mediaAt(this.document.activeElement)

		if (target === undefined && stage.media.size === 1) target = stage.media.values().next().value
		if (target === undefined) for (const handle of stage.media.values()) if (handle.playing?.() === true) target = handle

		if (target === undefined) return

		if (command.kind === "toggle") target.command({ command: "toggle" })
		else if (command.kind === "stop") target.command({ command: "stop" })
		else target.control?.(command)
	}

	// --- Navigation ---

	private forward(): void {
		const move = this.nav.following(1)

		// PowerPoint's "End with black slide": the next advance after the last slide ends the show.
		if (move.kind === "end") this.endScreen()
		else if (move.kind === "slide") void this.show(move.position, { transition: true })
	}

	// The last slide's media stop as when another slide follows, but those authored to play across slides.
	private endScreen(): void {
		if (this.advance !== undefined) clearTimeout(this.advance)

		this.advance = undefined
		this.setScreen("end")

		const prepared = this.playing?.prepared

		for (const [shape, handle] of prepared?.stage.media ?? [])
			if ((prepared?.spans.get(shape) ?? 1) <= 1) handle.command({ command: "stop" })
	}

	private jump(target: PresentationJump): void {
		switch (target.kind) {
			case "internal":
				switch (target.jump) {
					case "next":
						this.forward()
						return
					case "previous": {
						const move = this.nav.following(-1)

						if (move.kind === "slide") void this.show(move.position, { transition: true })
						return
					}
					case "first":
						void this.show(this.nav.first(), { transition: true })
						return
					case "last":
						void this.show(this.nav.last(), { transition: true })
						return
					case "end":
						this.end()
						return
					case "lastViewed":
						if (this.nav.lastViewed !== undefined) this.goto(this.nav.lastViewed)
				}

				return
			case "slide": {
				if (target.zoom !== undefined && this.zoom(target.slide, target.zoom)) return

				const index = this.props.slides.findIndex(slide => slide.ref === target.slide)

				// A deleted slide, still named by a locked shape of a layout or by an ODP master: the next one, as for the jumps a delete rewrites.
				if (index >= 0) this.goto(index)
				else this.forward()

				return
			}
			case "customShow": {
				const first = this.nav.enterCustom(target.id, target.returnAfter)

				if (first !== undefined) void this.show(first, { transition: true })
			}
		}
	}

	// A Zoom's jump: its section's slides (hidden ones skipped) or its slide, then back to the zoom's slide when it
	// returns; one that does not return goes on from the first of them. False when none is in the deck.
	private zoom(slide: SlideRef, zoom: SlideZoom): boolean {
		const section = zoom.section === undefined ? undefined : sectionById(this.props.sections ?? [], zoom.section)
		const hidden = new Set(this.props.slides.flatMap(each => (each.hidden ? [each.ref] : [])))
		const slides = section === undefined ? [slide] : section.slides.filter(ref => !hidden.has(ref))

		if (zoom.returnAfter) {
			const position = this.nav.enterZoom(slides)

			if (position === undefined) return false

			void this.show(position, { transition: true })

			return true
		}

		const first = slides[0]
		const index = first === undefined ? -1 : this.props.slides.findIndex(each => each.ref === first)

		if (index < 0) return false

		this.goto(index)

		return true
	}

	private setScreen(screen: ShowScreen, returned = false): void {
		if (this.screenState === screen) return

		const from = this.screenState

		this.screenState = screen
		this.host.style.visibility = screen === "slide" ? "" : "hidden"
		this.view.screen(screen)
		this.emit(returned ? { type: "screen", screen, returned } : { type: "screen", screen })

		const playing = this.playing

		if (screen !== "slide") return

		// Back from the end screen the last slide stays (its timing already ran out), and media commands held back there go.
		if (from === "end") this.wakeFrame()
		else if (playing?.began === true) this.armAdvance(playing)
	}

	private async show(position: ShowPosition, how: { readonly transition: boolean; readonly atEnd?: boolean }): Promise<void> {
		const generation = ++this.generation
		// Show without animation: every slide enters with its main sequence played through.
		const atEnd = how.atEnd === true || this.props.options.withoutAnimation === true

		// The slide on stage advances no more by its timing.
		if (this.advance !== undefined) clearTimeout(this.advance)

		this.advance = undefined
		this.navigating = position.index

		const prepared = await this.prepare(position.index)

		if (generation !== this.generation || this.disposed || this.ended) return

		// Held from here until it is on stage: a transition ending meanwhile prefetches around the new position, which
		// does not hold the slide itself.
		this.arriving = prepared === undefined ? undefined : { prepared, generation }

		const authored = how.transition && this.playing !== undefined && !this.reducedMotion() ? prepared?.authored : undefined
		const renderer = rendererOf(authored)

		if (prepared !== undefined && renderer !== undefined) {
			await this.prepareTransition(prepared, renderer, this.playing?.prepared)

			if (generation !== this.generation || this.disposed || this.ended) {
				if (this.arriving?.generation === generation) this.arriving = undefined

				return
			}
		}

		this.nav.go(position)
		this.setScreen("slide")

		if (prepared === undefined) {
			// Nothing could be drawn for it: the show goes on past it.
			this.navigating = undefined
			this.forward()

			return
		}

		const from = this.playing
		const now = this.now()

		if (this.run !== undefined) this.finishTransition(now)
		if (from !== undefined && from.prepared !== prepared) {
			this.leave(from, true)
			this.sounding?.leave?.()
		}

		this.countCarried(prepared)

		const instance = prepared.graph === undefined ? undefined : instantiate(prepared.graph)
		const playing: Playing = {
			prepared,
			instance,
			clock: now,
			shownAt: now,
			step: 0,
			steps: prepared.graph?.mainSteps ?? 0,
			media: new Map(),
			plays: new Map(),
			busyUntil: 0,
			scaled: new Set(),
			began: false
		}

		this.navigating = undefined
		this.playing = playing
		this.arriving = undefined

		if (prepared.stage.element.parentElement !== this.host) this.host.insertBefore(prepared.stage.element, this.blackout)

		prepared.stage.element.style.zIndex = "1"

		const transition =
			!how.transition || from === undefined
				? undefined
				: this.reducedMotion()
					? crossFade(prepared.transition)
					: resolveRandom(prepared.transition)

		// The slide entered with its transition plays its sound: a new one ends the one playing, as "stop previous sound"
		// does.
		if (how.transition) this.playSound(prepared.sound)

		if (instance !== undefined && atEnd) {
			instance.fire({ kind: "slideBegin" }, 0)

			for (let step = 1; step <= playing.steps; step++) instance.fire({ kind: "next" }, step * STEP_SPACING_MS)

			playing.step = Math.min(stepOf(instance), playing.steps)
			playing.clock = now - (playing.steps + 1) * STEP_SPACING_MS
		}

		// The incoming slide shows its first state (entrance shapes hidden) before anything of it is seen.
		this.applyAt(playing, now)
		// Only the slides on stage stay while a transition plays; the next one is prepared once the timeline begins.
		this.trim(new Set([prepared.index, ...(from === undefined ? [] : [from.prepared.index])]))

		// The authored transition drawn by its renderer, else the fallback (the stage's own durations for each).
		const custom =
			transition === undefined || authored === undefined ? undefined : this.startCustom(authored, renderer, from?.prepared, prepared)
		const duration =
			custom !== undefined && authored !== undefined
				? transitionDurationMs(authored)
				: transition === undefined
					? 0
					: transitionDurationMs(transition)

		if (transition !== undefined && duration > 0) {
			const run: TransitionRun = {
				from: from?.prepared,
				to: prepared,
				transition,
				start: now,
				duration,
				custom
			}

			this.run = run
			this.transitionFrame(now)
			this.clearTransitionEnd()
			this.transitionEnd = setTimeout(() => {
				this.transitionEnd = undefined

				if (this.run === run) this.finishTransition(this.now())
			}, run.duration + TRANSITION_GRACE_MS)
		} else {
			custom?.finish()
			this.detach(from?.prepared, prepared)

			// Off stage and no longer the one held for its index (a redraw replaced it, or it was evicted while shown).
			if (
				from !== undefined &&
				from.prepared !== prepared &&
				this.ready.get(from.prepared.index) !== from.prepared &&
				!this.inUse(from.prepared)
			) {
				this.releasePrepared(from.prepared)
			}

			this.begin(playing, now, atEnd)
		}

		this.view.slide(prepared.index)
		this.props.onSlide?.(prepared.index)
		// With the slide the show goes to after this one (the presenter's next preview), null at the end.
		const slideEvent = {
			type: "slide" as const,
			index: prepared.index,
			slide: prepared.ref,
			step: playing.step,
			steps: playing.steps,
			next: this.nav.peek() ?? null
		}

		this.emit(slideEvent)
		this.kick()
	}

	// A renderer's preparation of the authored transition for the pair (outgoing → prepared), made again when the one
	// held was prepared against another outgoing slide (a jump, a custom show).
	private async prepareTransition(prepared: Prepared, renderer: ShowTransitionRenderer, outgoing: Prepared | undefined): Promise<void> {
		if (renderer.prepare === undefined || prepared.authored === undefined) return

		const held = prepared.preparation

		if (held !== undefined && held.renderer === renderer) {
			const result = await held.promise

			if (prepared.preparation !== held) return
			if (result === undefined || result.outgoing === outgoing?.ref) return
		}

		this.releasePreparation(prepared)

		const preparation = this.requestPreparation(prepared, renderer, outgoing)

		if (preparation !== undefined) await preparation.promise
	}

	private requestPreparation(
		prepared: Prepared,
		renderer: ShowTransitionRenderer,
		outgoing: Prepared | undefined
	): TransitionPreparation | undefined {
		if (renderer.prepare === undefined || prepared.authored === undefined) return undefined

		const signal = { aborted: false }
		const preparation: TransitionPreparation = {
			renderer,
			outgoing: outgoing?.ref,
			signal,
			result: undefined,
			promise: renderer
				.prepare({
					transition: prepared.authored,
					session: this.props.session,
					outgoing: outgoing?.ref,
					outgoingSource: outgoing?.source,
					incoming: prepared.ref,
					incomingSource: prepared.source,
					widthPx: prepared.width,
					dpr: this.dpr,
					signal
				})
				.catch(() => undefined)
				.then(result => {
					// Released (or replaced) while it was made: freed at once.
					if (signal.aborted || prepared.preparation !== preparation) {
						result?.release()

						return undefined
					}

					preparation.result = result
					this.fitBudget()

					return result
				})
		}

		prepared.preparation = preparation

		return preparation
	}

	private releasePreparation(prepared: Prepared): void {
		const preparation = prepared.preparation

		if (preparation === undefined) return

		prepared.preparation = undefined
		preparation.signal.aborted = true
		preparation.result?.release()
	}

	private startCustom(
		authored: Transition,
		renderer: ShowTransitionRenderer | undefined,
		from: Prepared | undefined,
		to: Prepared
	): ShowTransitionRun | undefined {
		if (renderer === undefined) return undefined

		// What the outgoing slide entered with is done with (made again when it is gone to again).
		if (from !== undefined && from !== to) this.releasePreparation(from)

		const size = {
			w: this.props.size.cx / EMU_PER_PX,
			h: this.props.size.cy / EMU_PER_PX
		}
		const held = to.preparation?.renderer === renderer ? to.preparation.result : undefined
		const prepared = held !== undefined && held.outgoing === from?.ref ? held : undefined
		const pixelRatio = (this.stageWidth > 0 ? this.stageWidth / size.w : 1) * this.dpr

		try {
			return renderer.start({
				document: this.document,
				host: this.host,
				outgoing: from?.stage.element,
				incoming: to.stage.element,
				transition: authored,
				slide: size,
				pixelRatio,
				budgetBytes: Math.max(0, SHOW_HELD_BYTES - this.countBytes()),
				...(prepared === undefined ? {} : { prepared }),
				...(from === undefined ? {} : { outgoingSlide: from.ref }),
				incomingSlide: to.ref
			})
		} catch {
			return undefined
		}
	}

	private playSound(sound: Transition["sound"]): void {
		if (sound === undefined) return

		this.sounding?.stop()
		this.sounding = undefined

		const session = this.props.session

		if (sound.kind === "embedded" && session !== undefined)
			this.sounding = this.props.media?.sound?.(session, {
				part: sound.part,
				loop: sound.loop
			})
	}

	// The slide's timeline begins (after its transition): its timed advance is armed, the next slide prepared.
	private begin(playing: Playing, now: number, atEnd: boolean): void {
		if (!atEnd) {
			playing.clock = now
			playing.instance?.fire({ kind: "slideBegin" }, 0)
		}

		playing.began = true
		this.kick()
		// The stage may have grown while it was drawn or its transition played.
		this.redraw()
		this.prefetch()
	}

	// The slide's media stop, but (`carry`) those playing that play over more slides (Play Across Slides, Play in
	// Background) go on in the carry host: in the document all along, so the element is never paused by its removal.
	private leave(playing: Playing, carry: boolean): void {
		const prepared = playing.prepared
		const stage = prepared.stage

		for (const [shape, handle] of [...stage.media]) {
			const span = carry ? (prepared.spans.get(shape) ?? 1) : 1

			if (span <= 1 || handle.playing?.() !== true) {
				handle.command({ command: "stop" })

				continue
			}

			const taken = stage.take(shape)

			if (taken === undefined) continue

			if (this.carryHost === undefined) {
				this.carryHost = this.document.createElement("div")
				this.carryHost.className = "fo-show-carried"
				this.carryHost.style.cssText = "position:absolute;left:0;top:0;width:0;height:0;overflow:hidden;visibility:hidden"
				this.host.appendChild(this.carryHost)
			}

			yieldFocus(taken.box)
			this.carryHost.appendChild(taken.box)
			prepared.taken = true
			this.carried.push({ index: prepared.index, handle: taken.handle, box: taken.box, left: span - 1 })

			if (this.carried.length > MAX_CARRIED) this.dropCarried(0)
		}
	}

	// A slide shown: each carried medium has one slide fewer to play over; one whose own slide this is stops (the
	// slide plays it again from its timing). Backward moves count as slides shown too.
	private countCarried(prepared: Prepared): void {
		for (let k = this.carried.length - 1; k >= 0; k--) {
			const entry = this.carried[k]

			if (entry === undefined) continue

			entry.left--

			if (entry.index === prepared.index || entry.left < 0) this.dropCarried(k)
		}

		// Its medium went to the carry host: placed on it again.
		if (prepared.taken) {
			prepared.taken = false
			prepared.render = undefined
			this.place(prepared)
		}
	}

	private dropCarried(at: number): void {
		const [entry] = this.carried.splice(at, 1)

		if (entry === undefined) return

		entry.handle.command({ command: "stop" })
		entry.handle.release()
		entry.box.remove()
	}

	// Takes the outgoing slide off the stage (kept prepared for a return).
	private detach(from: Prepared | undefined, to: Prepared): void {
		if (from === undefined || from === to) return

		yieldFocus(from.stage.element)
		from.stage.element.remove()
		from.stage.element.style.cssText += ";transform:;opacity:;clip-path:"
	}

	// The slide shown again in other layers (its canvases could not take them); its timeline goes on.
	private swap(playing: Playing, prepared: Prepared): void {
		const old = playing.prepared

		yieldFocus(old.stage.element)
		this.host.replaceChild(prepared.stage.element, old.stage.element)
		;(playing as { prepared: Prepared }).prepared = prepared
		this.ready.set(prepared.index, prepared)
		this.cache.set(prepared.index, { width: prepared.width, promise: Promise.resolve(prepared) })
		this.releasePrepared(old)
		this.fitBudget()
		this.applyAt(playing, this.now())
	}

	// --- Preparation ---

	private now(): number {
		return this.window.performance.now()
	}

	private width(): number {
		return Math.max(16, Math.min(8192, Math.round(this.stageWidth > 0 ? this.stageWidth : this.window.innerWidth || 1280)))
	}

	private prepare(index: number): Promise<Prepared | undefined> {
		const held = this.cache.get(index)

		if (held !== undefined) return held.promise

		const width = this.width()
		const promise: Promise<Prepared | undefined> = this.build(index, width).then(prepared => {
			if (prepared === undefined) return undefined

			if (this.disposed) {
				this.releasePrepared(prepared)

				return undefined
			}

			const newer = this.cache.get(index)

			// Dropped while it was drawn and asked for again: whoever waits for it gets that one.
			if (newer !== undefined && newer.promise !== promise) {
				this.releasePrepared(prepared)

				return newer.promise
			}

			const previous = this.ready.get(index)

			if (previous !== undefined && previous !== prepared && !this.inUse(previous)) this.releasePrepared(previous)

			// Held until a prefetch drops it, also when it was dropped while it was drawn (a navigation may wait for it).
			this.ready.set(index, prepared)
			this.fitBudget()

			return prepared
		})

		this.cache.set(index, { width, promise })

		return promise
	}

	private async build(index: number, width: number): Promise<Prepared | undefined> {
		const slide = this.props.slides[index]

		if (slide === undefined) return undefined

		const session = this.props.session
		let graph: CompiledTimegraph | undefined
		let source: TimegraphSource | undefined

		if (session !== undefined) {
			try {
				const compiled = await session.timegraph(slide.ref)

				if (compiled.source !== undefined) {
					graph = compileSource(slide.ref, compiled.source, BUDGETS)
					source = compiled.source

					const kinds = compiled.source.transitionKinds

					if (kinds !== undefined && this.warmed === undefined && !this.disposed && !this.reducedMotion()) {
						this.warmed = TRANSITION_RENDERERS.flatMap(renderer => renderer.warm?.(this.document, kinds) ?? [])
					}
				}
			} catch (error) {
				// A timing over its budgets plays without animation; anything else (no timing support) silently so.
				if (error instanceof PresentationError && (error.reason === "tooLarge" || error.reason === "tooDeep"))
					this.notice({ kind: "budget", what: "timing" })
			}
		}

		let layers: readonly ShowLayer[] | undefined

		if (session !== undefined) {
			try {
				layers = await this.drawLayers(session, slide.ref, width, source)
			} catch {
				layers = undefined
			}
		}

		if (this.disposed) {
			for (const layer of layers ?? []) layer.bitmap.close()

			return undefined
		}

		return this.assemble(index, slide.ref, width, graph, source, layers)
	}

	private drawLayers(
		session: PresentationSessionApi,
		ref: SlideRef,
		width: number,
		source: TimegraphSource | undefined
	): Promise<readonly ShowLayer[]> {
		return session.layers(ref, width, source === undefined ? { shapes: [], dpr: this.dpr } : layerPlanOf(source, this.dpr))
	}

	// The slide of drawn layers (without: the SVG compositor's), its targets placed.
	private assemble(
		index: number,
		ref: SlideRef,
		width: number,
		graph: CompiledTimegraph | undefined,
		source: TimegraphSource | undefined,
		layers: readonly ShowLayer[] | undefined
	): Prepared {
		const size = {
			w: this.props.size.cx / EMU_PER_PX,
			h: this.props.size.cy / EMU_PER_PX
		}
		const layerCount = source?.layers.shapes.length ?? 0
		const fallback = layers === undefined
		const stage =
			layers === undefined
				? buildStageSlide(this.document, size, [], { layer: -1, children: [] }, 0)
				: buildStageSlide(this.document, size, layers, layerTree(layerIndices(source, layers), source?.parents), layerCount)
		const layerOf = new Map<number, number>()

		source?.layers.shapes.forEach((shape, k) => {
			if (source.layers.ranges?.[k] === undefined && !layerOf.has(shape)) layerOf.set(shape, k)
		})

		const prepared: Prepared = {
			index,
			ref,
			width,
			redrawing: undefined,
			stage,
			graph: fallback ? undefined : graph,
			source: fallback ? undefined : source,
			boxes: source === undefined ? new Float64Array(0) : layerBoxes(source),
			transition: source?.transition,
			authored: source?.authored,
			preparation: undefined,
			sound: (source?.authored ?? source?.transition)?.sound,
			triggers: new Set(graph?.interactive.map(trigger => trigger.trigger.id) ?? []),
			layerOf,
			domLayers: new Set(
				(fallback ? [] : (graph?.tracks ?? []))
					.filter(
						track =>
							track.kind === "color" ||
							attributeEntry(track.attribute)?.route === "dom" ||
							attributeEntry(track.attribute)?.route === "fontSize"
					)
					.map(track => track.layer)
			),
			render: undefined,
			painted: undefined,
			fallback,
			spans: mediaSpans(source?.timing),
			narration: this.props.options.withoutNarration === true ? narrationShapes(source?.timing) : NO_SHAPES,
			taken: false
		}

		this.place(prepared)

		// Prepared against the slide on stage now (the likely outgoing one); show() prepares again for another.
		const renderer = this.reducedMotion() ? undefined : rendererOf(prepared.authored)

		if (renderer !== undefined) this.requestPreparation(prepared, renderer, this.playing?.prepared)

		return prepared
	}

	// Click targets (and, without layers, the SVG paint) from the slide's render once the page has it.
	private place(prepared: Prepared): void {
		const render = this.props.renders.get(prepared.ref)

		if (render === undefined || render === prepared.render) return

		prepared.render = render

		if (prepared.fallback) {
			prepared.painted?.release()

			const painted = this.props.painter(render, {
				document: this.document,
				session: this.props.session,
				signal: { aborted: false }
			})

			prepared.painted = painted
			// The slide's text alternative (show/player.tsx) speaks for it; its click targets are placed beside it.
			painted.root.setAttribute("aria-hidden", "true")
			yieldFocus(prepared.stage.element)
			prepared.stage.element.replaceChildren(painted.root)
		}

		const owner = (layer: SlideLayer): number =>
			layer.shape.slide !== render.ref
				? -1
				: (prepared.layerOf.get(layer.shape.id) ?? prepared.layerOf.get(layer.box?.id ?? -1) ?? -1)

		if (prepared.domLayers.size > 0) prepared.stage.paintDom(render, owner, prepared.domLayers, this.props.painter, this.props.session)

		prepared.stage.targets(render, owner, prepared.triggers, {
			session: this.props.session,
			...(this.props.media === undefined ? {} : { media: this.props.media }),
			labels: this.props.labels,
			action: (action, layer, event, opacity) => {
				this.input()

				const handled = this.activator?.action(action, { ...this.trigger(layer, event), opacity }) ?? "ignored"

				if (handled === "ignored" || handled === "inert") this.click()
			},
			trigger: shape => {
				this.input()
				this.fire(prepared, { kind: "click", shape })
			},
			link: (link, layer, event) => {
				this.input()

				const handled = this.activator?.link(link, this.trigger(layer, event)) ?? "ignored"

				if (handled === "ignored" || handled === "inert") this.click()
			},
			mediaEvents: shape => ({
				ended: () => {
					this.fire(prepared, { kind: "mediaEnd", shape })
				},
				bookmark: name => {
					this.fire(prepared, { kind: "mediaBookmark", shape, bookmark: name })
				}
			})
		})
	}

	private trigger(layer: SlideLayer, event: MouseEvent): ActionTrigger {
		return {
			via: "click",
			mode: "show",
			modifier: modifierOf(event),
			shape: layer.shape,
			layer
		}
	}

	private fire(prepared: Prepared, event: TimeEvent): void {
		const playing = this.playing

		if (playing?.prepared !== prepared || playing.instance === undefined) return

		playing.instance.fire(event, this.now() - playing.clock)
		this.kick()
	}

	// The slide after the current one, prepared while this one plays, its transition with it; slides beyond the neighbours
	// are dropped.
	private prefetch(): void {
		const playing = this.playing
		const current = playing?.prepared.index
		const next = this.nav.peek()
		const previous = this.nav.following(-1)
		const keep = new Set<number>()

		if (current !== undefined) keep.add(current)
		if (next !== undefined) keep.add(next)
		if (previous.kind === "slide") keep.add(previous.position.index)

		this.trim(keep)

		if (next === undefined) return

		void this.prepare(next).then(prepared => {
			// A navigation under way prepares its own.
			if (prepared === undefined || this.disposed || this.playing !== playing || this.navigating !== undefined) return

			const renderer = this.reducedMotion() ? undefined : rendererOf(prepared.authored)
			const held = prepared.preparation

			// A slide held from before (a loop of two) has none, or one made against another slide.
			if (renderer === undefined || (held?.renderer === renderer && held.outgoing === playing?.prepared.ref)) return

			this.releasePreparation(prepared)
			this.requestPreparation(prepared, renderer, playing?.prepared)
		})
	}

	// Drops every slide held but `keep`.
	private trim(keep: ReadonlySet<number>): void {
		for (const index of new Set([...this.cache.keys(), ...this.ready.keys()])) if (!keep.has(index)) this.evict(index)
	}

	// While the slides held pass SHOW_HELD_BYTES, the others go but the one shown next: the one a navigation waits for,
	// else the one after the slide on stage (the worker caps each slide at half of it, so these two fit).
	private fitBudget(): void {
		let bytes = this.countBytes()

		if (bytes <= SHOW_HELD_BYTES) return

		const next = this.navigating ?? this.nav.peek()

		for (const [index, prepared] of [...this.ready]) {
			if (bytes <= SHOW_HELD_BYTES) break
			if (index === next || this.inUse(prepared)) continue

			this.evict(index)
			bytes = this.countBytes()
		}
	}

	// Whether a prepared slide is in use: on stage, in the transition playing, or about to be shown.
	private inUse(prepared: Prepared): boolean {
		return (
			this.playing?.prepared === prepared ||
			this.run?.from === prepared ||
			this.run?.to === prepared ||
			this.arriving?.prepared === prepared
		)
	}

	private evict(index: number): void {
		const prepared = this.ready.get(index)

		// The slide a navigation waits for or is about to show stays held for its index.
		if (index === this.navigating || (prepared !== undefined && this.arriving?.prepared === prepared)) return

		this.cache.delete(index)
		this.ready.delete(index)
		this.countBytes()

		if (prepared !== undefined && !this.inUse(prepared)) this.releasePrepared(prepared)
	}

	private releasePrepared(prepared: Prepared): void {
		this.releasePreparation(prepared)
		prepared.painted?.release()
		prepared.stage.release()
	}

	// Bitmap bytes of the slides held (the stage's GPU-resident layers at most; an outgoing slide still on stage
	// counts), on the host as data-fo-show-bytes.
	private countBytes(): number {
		let bytes = 0

		for (const prepared of this.ready.values()) bytes += prepared.stage.bytes + (prepared.preparation?.result?.bytes ?? 0)

		const outgoing = this.run?.from

		if (outgoing !== undefined && this.ready.get(outgoing.index) !== outgoing)
			bytes += outgoing.stage.bytes + (outgoing.preparation?.result?.bytes ?? 0)

		this.host.dataset["foShowBytes"] = String(bytes)

		return bytes
	}

	// --- Frames ---

	private kick(): void {
		const playing = this.playing

		if (playing?.began === true) this.armAdvance(playing)

		this.wakeFrame()
	}

	private wakeFrame(): void {
		if (this.raf !== 0 || this.disposed) return

		if (this.wake !== undefined) {
			clearTimeout(this.wake)
			this.wake = undefined
			this.wakeAt = Number.NaN
		}

		this.raf = this.window.requestAnimationFrame(this.tick)
	}

	private readonly tick = (now: number): void => {
		this.raf = 0

		if (this.disposed) return

		let more = false

		if (this.run !== undefined) more = this.transitionFrame(now)

		const playing = this.playing

		if (playing !== undefined && this.run === undefined) more = this.frameOf(playing, now) || more

		for (const mirror of this.mirrors) mirror.frame()

		if (more) this.raf = this.window.requestAnimationFrame(this.tick)
	}

	// The slide's state at `now`, applied to the stage (one sample).
	private applyAt(playing: Playing, now: number): { readonly t: number; readonly states: readonly LayerState[] } | undefined {
		const instance = playing.instance

		if (instance === undefined) return undefined

		const t = now - playing.clock
		const states = instance.sample(t)

		playing.prepared.stage.apply(states, playing.prepared.boxes)
		this.mediaCommands(playing, states)
		this.fontScales(playing, states)

		return { t, states }
	}

	// Samples and applies the slide's state at `now`; whether the next frame is needed (a timed begin further away
	// sets a timer instead). Probing whether the slide still moves samples twice more, at most once per probe span.
	private frameOf(playing: Playing, now: number): boolean {
		const instance = playing.instance
		const at = this.applyAt(playing, now)

		if (instance === undefined || at === undefined) return false

		// Before the slide's timeline begins (under its transition), nothing moves.
		if (this.run?.to === playing.prepared) return false

		const next = instance.nextActivation(at.t)

		if (next !== undefined && Number.isFinite(next)) {
			if (next - at.t <= AWAKE_MS) return true

			this.sleep(playing.clock + next - AWAKE_MS / 2)
		}

		return this.busy(playing, instance, now, at.t, at.states)
	}

	// Whether the slide still moves at `now` (an effect playing); a probe that finds it moving holds for PROBES_MS[1].
	private busy(playing: Playing, instance: TimegraphInstance, now: number, t: number, states: readonly LayerState[]): boolean {
		if (now < playing.busyUntil) return true
		if (this.settled(instance, t, states)) return false

		playing.busyUntil = now + PROBES_MS[1]

		return true
	}

	private settled(instance: TimegraphInstance, t: number, states: readonly LayerState[]): boolean {
		const now = JSON.stringify(states)

		return PROBES_MS.every(ahead => JSON.stringify(instance.sample(t + ahead)) === now)
	}

	private sleep(at: number): void {
		// The same wake again (every frame of a slide waiting for a later begin asks for it).
		if (this.wake !== undefined && Math.abs(at - this.wakeAt) < 1) return
		if (this.wake !== undefined) clearTimeout(this.wake)

		this.wakeAt = at
		this.wake = setTimeout(
			() => {
				this.wake = undefined
				this.wakeAt = Number.NaN
				this.kick()
			},
			Math.max(0, at - this.now())
		)
	}

	// The slide's timed advance, on timers only (they run in a hidden tab, animation frames do not): at its advance
	// time, once no finitely timed effect on it plays or waits to begin (indefinite repeats play on); probed again until
	// then.
	private armAdvance(playing: Playing, after = 0): void {
		if (this.advance !== undefined || this.navigating !== undefined) return

		const now = this.now()
		const at = advanceAt(playing.prepared.transition, this.props.options, playing.shownAt, now)

		if (at === undefined) return

		this.advance = setTimeout(
			() => {
				this.advance = undefined

				if (this.playing !== playing || this.screenState !== "slide" || this.ended || this.disposed) return

				if (this.idle(playing)) this.advanceStep()
				else this.armAdvance(playing, PROBES_MS[0])
			},
			Math.max(after, at - now)
		)
	}

	// No finitely timed effect on the slide plays or waits for a timed begin (applied here, so a hidden tab's timeline
	// goes on too).
	private idle(playing: Playing): boolean {
		const instance = playing.instance
		const at = this.applyAt(playing, this.now())

		if (instance === undefined || at === undefined) return true

		return !holdsAdvance(instance, at.t)
	}

	// A font-size effect plays as each run scaled about its baseline start, not laid out again: said once per shape.
	private fontScales(playing: Playing, states: readonly LayerState[]): void {
		for (const state of states) {
			if (state.fontSize === undefined) continue

			const shape = playing.prepared.source?.layers.shapes[state.layer] ?? -1

			if (shape < 0 || playing.scaled.has(shape)) continue

			playing.scaled.add(shape)
			this.notice({
				kind: "fontScale",
				shape: { slide: playing.prepared.ref, id: shape }
			})
		}
	}

	private mediaCommands(playing: Playing, states: readonly LayerState[]): void {
		const media = playing.prepared.stage.media

		// Nothing starts behind the end screen: a command due there is sent back on the slide.
		if (media.size === 0 || this.screenState === "end") return

		const shapes = playing.prepared.source?.layers.shapes
		const narration = playing.prepared.narration

		for (const state of states) {
			if (state.media === undefined) continue

			const shape = shapes?.[state.layer] ?? -1

			if (narration.has(shape)) continue

			const handle: ShowMediaHandle | undefined = media.get(shape)
			const key = JSON.stringify(state.media)

			if (handle === undefined || playing.media.get(shape) === key) continue

			playing.media.set(shape, key)

			if (state.media.command === "play") {
				// The play it already plays by (its trigger clicked again) leaves it where it is.
				if (playing.plays.has(shape) && playing.plays.get(shape) === state.media.atMs && handle.playing?.() === true) continue

				playing.plays.set(shape, state.media.atMs)
			}

			handle.command(state.media)
		}
	}

	private transitionFrame(now: number): boolean {
		const run = this.run

		if (run === undefined) return false

		const p = run.duration <= 0 ? 1 : (now - run.start) / run.duration

		if (p >= 1) {
			this.finishTransition(now)

			return this.playing !== undefined
		}

		if (run.custom !== undefined) {
			if (run.custom.frame(p)) return true

			// It can draw no more (a lost context): the fallback plays the rest.
			run.custom.finish()
			run.custom = undefined
		}

		const size = {
			w: this.props.size.cx / EMU_PER_PX,
			h: this.props.size.cy / EMU_PER_PX
		}
		const styles = transitionStyles(run.transition, p, size)
		const incoming = run.to.stage.element.style
		const outgoing = run.from?.stage.element.style

		// Outgoing, black (thruBlk), incoming; pull and zoom in draw the outgoing slide on top.
		incoming.transform = styles.incoming.transform
		incoming.opacity = String(styles.incoming.opacity)
		incoming.clipPath = styles.incoming.clipPath
		incoming.zIndex = styles.outgoingOnTop ? "1" : "3"

		if (outgoing !== undefined) {
			outgoing.transform = styles.outgoing.transform
			outgoing.opacity = String(styles.outgoing.opacity)
			outgoing.zIndex = styles.outgoingOnTop ? "3" : "1"
		}

		this.blackout.style.opacity = String(styles.black)

		if (this.overlay !== styles.overlay) {
			this.overlay = styles.overlay
			this.blackout.style.background = styles.overlay
		}

		return true
	}

	private finishTransition(now: number): void {
		const run = this.run

		if (run === undefined) return

		this.run = undefined
		this.clearTransitionEnd()
		run.custom?.finish()
		run.custom = undefined

		const style = run.to.stage.element.style

		style.transform = ""
		style.opacity = ""
		style.clipPath = ""
		style.zIndex = "1"
		this.blackout.style.opacity = "0"

		if (this.overlay !== "#000000") {
			this.overlay = "#000000"
			this.blackout.style.background = "#000000"
		}

		if (run.from !== undefined && run.from !== run.to) {
			const from = run.from.stage.element.style

			from.transform = ""
			from.opacity = ""
			from.zIndex = ""
			yieldFocus(run.from.stage.element)
			run.from.stage.element.remove()

			if (this.ready.get(run.from.index) !== run.from && !this.inUse(run.from)) this.releasePrepared(run.from)
		}

		const playing = this.playing

		// Only a show without animation enters a slide at its end with a transition (show() played it through).
		if (playing?.prepared === run.to) this.begin(playing, now, this.props.options.withoutAnimation === true)
	}

	private clearTransitionEnd(): void {
		if (this.transitionEnd !== undefined) clearTimeout(this.transitionEnd)

		this.transitionEnd = undefined
	}

	// --- Lifecycle ---

	// Input restarts a kiosk's inactivity timer; the slide's timed advance runs on (it counts from the slide's start).
	private input(): void {
		this.armRestart()
	}

	// A kiosk goes back to its first slide after its inactivity time (armed when the show starts, again on input and
	// after each restart); one already on its first slide at its start stays as it is.
	private armRestart(): void {
		const restartMs = this.props.options.restartMs

		if (restartMs === undefined || this.ended || this.disposed) return
		if (this.restart !== undefined) clearTimeout(this.restart)

		this.restart = setTimeout(() => {
			this.restart = undefined

			if (this.ended || this.disposed) return

			const first = this.nav.first()
			const playing = this.playing
			const atStart =
				this.screenState === "slide" && this.run === undefined && playing?.prepared.index === first.index && playing.step === 0

			if (!atStart) void this.show(first, { transition: true })

			this.armRestart()
		}, restartMs)
	}

	private notice(notice: PresentationNotice): void {
		this.emit({ type: "notice", notice })
	}

	private emit(event: ShowEvent): void {
		const set = this.listeners[event.type] as Set<(event: ShowEvent) => void> | undefined

		if (set !== undefined) for (const listener of [...set]) listener(event)
	}

	private stop(): void {
		if (this.raf !== 0) this.window.cancelAnimationFrame(this.raf)

		this.raf = 0

		for (const timer of [this.wake, this.advance, this.restart, this.transitionEnd]) if (timer !== undefined) clearTimeout(timer)

		this.wake = undefined
		this.wakeAt = Number.NaN
		this.advance = undefined
		this.restart = undefined
		this.transitionEnd = undefined
		this.sounding?.stop()
		this.sounding = undefined

		if (this.playing !== undefined) this.leave(this.playing, false)

		while (this.carried.length > 0) this.dropCarried(this.carried.length - 1)
	}

	dispose(): void {
		if (this.disposed) return

		this.stop()
		this.disposed = true
		this.generation++
		this.run?.custom?.finish()

		for (const mirror of [...this.mirrors]) mirror.release()

		for (const warmed of this.warmed ?? []) warmed.release()

		this.warmed = []

		// The slides held, and the ones on stage no longer held for their index (replaced by a redraw).
		const held = new Set([...this.ready.values(), this.playing?.prepared, this.run?.from, this.run?.to])

		for (const prepared of held) if (prepared !== undefined) this.releasePrepared(prepared)

		this.ready.clear()
		this.cache.clear()
		this.playing = undefined
		this.run = undefined
		this.arriving = undefined
		this.blackout.remove()
		this.carryHost?.remove()
		this.carryHost = undefined
	}

	// A live copy of the stage in `target` (the presenter's current slide): each frame as written here, at `ratio`
	// device px per slide px.
	mirror(target: HTMLElement, ratio: number): ShowMirror | undefined {
		if (this.disposed) return undefined

		const mirror = new StageMirror(
			this.host,
			target,
			ratio,
			() => (this.stageWidth > 0 ? (this.stageWidth * EMU_PER_PX) / this.props.size.cx : 1) * this.dpr,
			() => {
				this.mirrors.delete(mirror)
			}
		)

		this.mirrors.add(mirror)

		return mirror
	}

	// The slide on stage and its step (tests).
	state():
		| {
				readonly index: number
				readonly step: number
				readonly steps: number
				readonly screen: ShowScreen
		  }
		| undefined {
		const playing = this.playing

		return playing === undefined
			? undefined
			: {
					index: playing.prepared.index,
					step: playing.step,
					steps: playing.steps,
					screen: this.screenState
				}
	}
}
