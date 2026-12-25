// @vitest-environment happy-dom
import { act, createRef, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CompiledTimegraph, TimeNode, TimingTree, Transition } from "../core/anim/model"
import { compileSource } from "../core/anim/timegraph"
import { DrawingList } from "../core/drawingml/index"
import { DEFAULT_PRESENTATION_BUDGETS } from "../core/presentation/budget"
import { slideRef, type Action, type CustomShow, type ShowSettings, type SlideRef } from "../core/presentation/model"
import { drawingDataOf } from "../core/drawingml/data"
import type { BitmapLike, LayerPlan, PresentationSessionApi, ShowLayer, SlideLayer, SlideRender } from "../dom/presentation/protocol"
import { layerParents, showLayerIndex } from "../dom/presentation/engine/show"
import type { PresentationActionPolicy } from "../react/presentation/links"
import type { ShowController, ShowEvent } from "../react/presentation/show/controller"
import { layerTree } from "../react/presentation/show/layers"
import { DEFAULT_SHOW_BINDINGS, type ShowKeyBindings } from "../react/presentation/presenter/keys"
import { SlideShow } from "../react/presentation/show/player"
import { ShowPlayer } from "../react/presentation/show/runtime"
import type { ShowOptions } from "../react/presentation/show/timeline"
import { transitions3d } from "../react/presentation/show/transitions3d"
import { webglTransitions } from "../react/presentation/show/webgl/index"
import { POINTER_IDLE_MS } from "../react/presentation/show/pointer"
import { buildStageSlide, type ShowMediaMount } from "../react/presentation/show/stage"
import { SlideView, type SlidePainter } from "../react/presentation/SlideView"
import { TimingBuilder } from "./animFixtures"
import { budget, cpuMs } from "./timing"
import { fixtureTextPage } from "./fixtures/presentation/textPage"
import { codeOf } from "./showKeyFixtures"

// Every timeline sample the player takes.
const sampling = vi.hoisted(() => ({ count: 0 }))

vi.mock(import("../core/anim/timegraph"), async importOriginal => {
	const actual = await importOriginal()

	return {
		...actual,
		instantiate: graph => {
			const instance = actual.instantiate(graph)
			const sample = instance.sample.bind(instance)

			Reflect.set(instance, "sample", (t: number) => {
				sampling.count++

				return sample(t)
			})

			return instance
		}
	}
})

// The player over a stand-in session: slides prepared from their timegraph source and layer bitmaps, the first state
// shown before anything moves (entrance shapes hidden), clicks stepping the main sequence and then the slides,
// triggers, actions judged by the policy inside the show (jumps navigate the show, refused ones give a notice, hover
// does nothing), transitions on the two slide boxes, timed advance and kiosks, and the SVG paint for a slide whose
// layers cannot be drawn. Time is faked (performance, animation frames and timers).

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

const SIZE = { cx: 12_192_000, cy: 6_858_000 }
const EMU = 9525

class Bitmap implements BitmapLike {
	readonly width: number
	readonly height: number
	closed = false

	constructor(width: number, height: number) {
		this.width = width
		this.height = height
	}

	close(): void {
		this.closed = true
	}
}

function drawing(width: number, height: number): ReturnType<typeof drawingDataOf> {
	const list = new DrawingList()

	list.width = width
	list.height = height

	return drawingDataOf(list)
}

function layer(ref: SlideRef, id: number, x: number, actions?: { click: Action }): SlideLayer {
	return {
		shape: { slide: ref, id },
		drawing: drawing(100, 50),
		matrix: [1, 0, 0, 1, x, 100],
		role: "shape",
		box: { id, xfrm: { x: x * EMU, y: 100 * EMU, cx: 100 * EMU, cy: 50 * EMU, rot: 0, flipH: false, flipV: false } },
		...(actions === undefined ? {} : { actions })
	}
}

interface SlideSpec {
	readonly timing?: TimingTree
	readonly transition?: Transition
	// The file's own transition beside `transition` (its fallback), for a renderer.
	readonly authored?: Transition
	readonly actions?: Readonly<Record<number, Action>>
	readonly broken?: true
	// Shapes that are click-to-play videos.
	readonly media?: readonly number[]
	// Per shape, the paragraphs of its text, and its alt text.
	readonly texts?: Readonly<Record<number, readonly string[]>>
	readonly alts?: Readonly<Record<number, string>>
}

const slides = [0, 1, 2, 3].map(n => ({ ref: slideRef(300 + n), hidden: n === 2 }))

function renderOf(ref: SlideRef, spec: SlideSpec | undefined): SlideRender {
	return {
		ref,
		index: Number(ref) - 300,
		revision: 0,
		hidden: false,
		background: drawing(1280, 720),
		layers: [2, 3, 4].map(id => {
			const click = spec?.actions?.[id]
			const paragraphs = spec?.texts?.[id]
			const alt = spec?.alts?.[id]
			const drawn = {
				...layer(ref, id, id * 150, click === undefined ? undefined : { click }),
				...(paragraphs === undefined ? {} : { text: fixtureTextPage(paragraphs) }),
				...(alt === undefined ? {} : { alt })
			}

			return spec?.media?.includes(id) === true
				? {
						...drawn,
						alt: `Clip ${String(id)}`,
						media: { kind: "video" as const, part: `/ppt/media/media${String(id)}.mp4`, contentType: "video/mp4" }
					}
				: drawn
		}),
		notesText: "",
		animated: spec?.timing !== undefined
	}
}

interface Drawing {
	// How long the worker takes for a slide's layers (of a width).
	readonly delayMs?: number | ((width: number) => number)
	// The background's bitmap at the width asked for, as the worker draws it.
	readonly toWidth?: true
	// Asked for more than this width, a slide comes in one layer more.
	readonly splitAbove?: number
}

interface LayerRequest {
	readonly slide: SlideRef
	readonly width: number
}

function session(
	specs: ReadonlyMap<SlideRef, SlideSpec>,
	background: readonly [number, number] = [640, 360],
	drawing: Drawing = {}
): { readonly api: PresentationSessionApi; readonly plans: LayerPlan[]; readonly requests: LayerRequest[] } {
	const plans: LayerPlan[] = []
	const requests: LayerRequest[] = []
	const api = {
		timegraph: (ref: SlideRef): Promise<CompiledTimegraph> => {
			const spec = specs.get(ref)
			const layers = showLayerIndex(spec?.timing)
			const geometry = Float64Array.from([2, 3, 4].flatMap(id => [id, id * 150 * EMU, 100 * EMU, 100 * EMU, 50 * EMU]))
			const source = {
				timing: spec?.timing,
				layers,
				parents: layerParents(layers, []),
				slideSize: SIZE,
				geometry,
				colors: [],
				...(spec?.transition === undefined ? {} : { transition: spec.transition }),
				...(spec?.authored === undefined ? {} : { authored: spec.authored })
			}
			const graph = compileSource(ref, source, DEFAULT_PRESENTATION_BUDGETS.timing)

			return Promise.resolve({ slide: ref, mainSteps: graph.mainSteps, interactive: graph.interactive, tracks: graph.tracks, source })
		},
		layers: async (ref: SlideRef, width: number, plan: LayerPlan): Promise<readonly ShowLayer[]> => {
			plans.push(plan)
			requests.push({ slide: ref, width })

			if (specs.get(ref)?.broken === true) throw new Error("no canvas")

			const { delayMs } = drawing

			if (delayMs !== undefined)
				await new Promise(resolve => setTimeout(resolve, typeof delayMs === "number" ? delayMs : delayMs(width)))

			const [w, h] = drawing.toWidth === true ? [width, Math.round((width * 9) / 16)] : background
			const out: ShowLayer[] = [{ shape: -1, bitmap: new Bitmap(w, h), x: 0, y: 0, width: 1280, height: 720 }]

			if (drawing.splitAbove !== undefined && width > drawing.splitAbove)
				out.push({ shape: -1, bitmap: new Bitmap(10, 10), x: 0, y: 0, width: 10, height: 10 })

			for (const id of [2, 3, 4]) {
				const animated = plan.shapes.includes(id)

				if (animated) out.push({ shape: id, bitmap: new Bitmap(50, 25), x: id * 150, y: 100, width: 100, height: 50 })
			}

			return out
		}
	}

	return { api: api as unknown as PresentationSessionApi, plans, requests }
}

const painter: SlidePainter = vi.fn((render: SlideRender, context) => {
	const root = context.document.createElement("div")

	root.dataset["foPainted"] = String(render.ref)

	return { root, release: vi.fn() }
})

let host: HTMLDivElement
let root: Root

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] })
	host = document.createElement("div")
	document.body.appendChild(host)
	root = createRoot(host)
})

afterEach(() => {
	act(() => root.unmount())
	host.remove()
	vi.useRealTimers()
})

async function settle(ms = 0): Promise<void> {
	await act(async () => {
		for (let k = 0; k < 10; k++) await Promise.resolve()

		await vi.advanceTimersByTimeAsync(ms)

		for (let k = 0; k < 10; k++) await Promise.resolve()
	})
}

interface Mounted {
	readonly controller: ShowController
	readonly events: ShowEvent[]
	readonly onSlide: ReturnType<typeof vi.fn>
	readonly onEnd: ReturnType<typeof vi.fn>
	readonly plans: LayerPlan[]
	readonly requests: LayerRequest[]
	readonly stage: HTMLElement
	key(key: string): void
	// The page's renders from now on: those of `held` only.
	hold(held: readonly SlideRef[]): void
	layerOf(slide: number, layer: number): HTMLElement | null
}

async function mount(
	specs: ReadonlyMap<SlideRef, SlideSpec>,
	extra: {
		settings?: ShowSettings
		policy?: PresentationActionPolicy
		noSession?: true
		overlay?: ReactNode
		background?: readonly [number, number]
		media?: ShowMediaMount
		// The pointer's idle timer off, for counting the player's own timers.
		keepPointer?: true
		bindings?: ShowKeyBindings
		options?: Partial<ShowOptions>
		customShows?: readonly CustomShow[]
		// The slides the page holds a render of at first (all without it).
		held?: readonly SlideRef[]
		drawing?: Drawing
	} = {}
): Promise<Mounted> {
	const { api, plans, requests } = session(specs, extra.background, extra.drawing)
	const controller = createRef<ShowController>()
	const onSlide = vi.fn()
	const onEnd = vi.fn()
	const renders = new Map(slides.map(slide => [slide.ref, renderOf(slide.ref, specs.get(slide.ref))]))
	const customShows = extra.customShows ?? []
	const paint = (held?: readonly SlideRef[]): void =>
		root.render(
			<SlideShow
				slides={slides}
				customShows={customShows}
				renders={held === undefined ? renders : new Map([...renders].filter(([ref]) => held.includes(ref)))}
				size={SIZE}
				painter={painter}
				{...(extra.noSession === true ? {} : { session: api })}
				{...(extra.settings === undefined ? {} : { settings: extra.settings })}
				{...(extra.policy === undefined ? {} : { policy: extra.policy })}
				{...(extra.overlay === undefined ? {} : { overlay: extra.overlay })}
				{...(extra.media === undefined ? {} : { media: extra.media })}
				{...(extra.options === undefined ? {} : { options: extra.options })}
				{...(extra.keepPointer === true ? { autoHidePointer: false } : {})}
				bindings={extra.bindings ?? DEFAULT_SHOW_BINDINGS}
				onSlide={onSlide}
				onEnd={onEnd}
				label="Slide show"
				blackLabel="Black screen"
				whiteLabel="White screen"
				slideLabel={(index, count) => `Slide ${String(index + 1)} of ${String(count)}`}
				ref={controller}
			/>
		)

	act(() => paint(extra.held))

	const events: ShowEvent[] = []

	for (const type of ["slide", "step", "notice", "ended", "screen"] as const) controller.current?.on(type, event => events.push(event))

	await settle()

	const stage = host.querySelector<HTMLElement>("[data-fo-show-stage]")

	if (stage === null || controller.current === null) throw new Error("no stage")

	return {
		controller: controller.current,
		events,
		onSlide,
		onEnd,
		plans,
		requests,
		stage,
		hold: held => {
			act(() => paint(held))
		},
		key: key => {
			act(() => {
				stage.dispatchEvent(new KeyboardEvent("keydown", { key, code: codeOf(key), bubbles: true }))
			})
		},
		layerOf: (slide, index) => {
			const boxes = [...host.querySelectorAll<HTMLElement>(".fo-show-slide-box")]

			return boxes[slide]?.querySelector<HTMLElement>(`[data-fo-show-layer="${String(index)}"]`) ?? null
		}
	}
}

const TIMED: ShowSettings = {
	kind: "present",
	loop: false,
	showNarration: true,
	showAnimation: true,
	useTimings: true,
	range: { kind: "all" }
}

// An after-previous fly-in that starts with the slide (PowerPoint: the first group begins on the main sequence's begin).
function withSlide(duration: number): TimingTree {
	const b = new TimingBuilder()

	return startingWithSlide(b, [b.flyIn(3, "afterEffect", duration)])
}

// After-previous effects that start with the slide, and sequences of their own beside the main one.
function startingWithSlide(b: TimingBuilder, effects: readonly TimeNode[], beside: readonly TimeNode[] = []): TimingTree {
	const probe = b.mainSeq([])
	const group = b.click([[0, effects]], [{ delay: "indefinite" }, { evt: "onBegin", delay: 0, tn: probe.ctn.id }])
	const sequence: TimeNode = { kind: "seq", ctn: { ...probe.ctn, children: [group] } }

	return b.root([sequence, ...beside])
}

function flyIn(): TimingTree {
	const b = new TimingBuilder()

	return b.root([b.mainSeq([b.click([[0, [b.flyIn(3, "clickEffect", 500)]]])])])
}

// The layer canvases of the slides on stage.
function shown(): HTMLCanvasElement[] {
	return [...host.querySelectorAll<HTMLCanvasElement>(".fo-show-slide-box canvas.fo-show-bitmap")]
}

// A call that plays a medium from its start, held for its length.
function playing(b: TimingBuilder, shape: number, dur: number): TimeNode {
	return b.behavior(
		{ type: "cmd", common: { target: { kind: "shape", shape }, attrNames: [] }, cmdType: "call", cmd: "playFrom(0.0)" },
		{ dur, fill: "hold" }
	)
}

interface RecordedMedium {
	mounts: number
	readonly box: HTMLElement
	readonly log: string[]
	released: boolean
	ended(): void
}

// Media that record what they are told, by shape id.
function recorded(): { readonly mount: ShowMediaMount; readonly mounted: Record<number, RecordedMedium | undefined> } {
	const mounted: Record<number, RecordedMedium | undefined> = {}

	return {
		mounted,
		mount: {
			mount: (box, layer, _session, events) => {
				const id = layer.shape.id
				const medium: RecordedMedium = {
					mounts: (mounted[id]?.mounts ?? 0) + 1,
					box,
					log: [],
					released: false,
					ended: () => {
						events.ended()
					}
				}

				mounted[id] = medium

				return {
					command: command => {
						medium.log.push(command.command)
					},
					click: () => {
						medium.log.push("click")
					},
					playing: () => true,
					release: () => {
						medium.released = true
					}
				}
			}
		}
	}
}

// A show whose slides are drawn at the width asked for, from a stage `width` px wide.
async function sized(
	width: number,
	specs: ReadonlyMap<SlideRef, SlideSpec>,
	extra: Parameters<typeof mount>[1] = {}
): Promise<{ readonly player: ShowPlayer; readonly show: Mounted; readonly requests: LayerRequest[] }> {
	const measured = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width)
	const tall = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(width)
	const resize = vi.spyOn(ShowPlayer.prototype, "resize")
	const show = await mount(specs, { drawing: { toWidth: true }, ...extra })
	const player = resize.mock.contexts[0] as ShowPlayer

	resize.mockRestore()
	measured.mockRestore()
	tall.mockRestore()
	await settle(100)

	return { player, show, requests: show.requests }
}

describe("SlideShow", () => {
	it("shows a slide's first state, steps its animation on a click, then moves on with the next slide's transition", async () => {
		const fade: Transition = { kind: "fade", namespace: "p", options: {}, durationMs: 500, advance: { onClick: true } }
		const show = await mount(
			new Map([
				[slides[0]!.ref, { timing: flyIn() }],
				[slides[1]!.ref, { transition: fade }]
			])
		)

		expect(show.plans[0]).toEqual({ shapes: [3], dpr: 1 })
		expect(show.onSlide).toHaveBeenLastCalledWith(0)
		// Before the click the fly-in shape is hidden.
		expect(show.layerOf(0, 0)?.style.visibility).toBe("hidden")
		expect(show.events.find(event => event.type === "slide")).toMatchObject({ index: 0, step: 0, steps: 1 })

		show.key("ArrowRight")
		await settle(250)

		const moving = show.layerOf(0, 0)

		expect(moving?.style.visibility).toBe("")
		expect(moving?.style.transform).toMatch(/^matrix\(1,0,0,1,0,\d/u)
		expect(show.events.filter(event => event.type === "step")).toEqual([{ type: "step", index: 0, step: 1 }])

		await settle(1000)
		expect(show.layerOf(0, 0)?.style.transform).toBe("")

		// Slide 2 fades in over slide 1 (both boxes on stage), then slide 1 leaves.
		show.key(" ")
		await settle(100)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)
		expect(host.querySelectorAll(".fo-show-slide-box")).toHaveLength(2)
		await settle(600)
		expect(host.querySelectorAll(".fo-show-slide-box")).toHaveLength(1)

		// The hidden slide 3 is skipped.
		show.key("n")
		await settle(1000)
		expect(show.onSlide).toHaveBeenLastCalledWith(3)
		// PowerPoint's "End with black slide": the end screen first, then the next advance ends the show.
		show.key("n")
		await settle()
		expect(show.onEnd).not.toHaveBeenCalled()
		expect(show.stage.dataset["foScreen"]).toBe("end")
		show.key("n")
		await settle()
		expect(show.onEnd).toHaveBeenCalledTimes(1)
		expect(show.events.at(-1)).toEqual({ type: "ended" })
	})

	it("speaks only the page's words: the stage is a region named by its label, announcing each slide politely", async () => {
		const show = await mount(new Map())
		const stage = host.querySelector<HTMLElement>(".fo-show-stage")
		const live = stage?.querySelector<HTMLElement>("[aria-live]")

		expect(stage?.getAttribute("role")).toBe("region")
		expect(stage?.getAttribute("aria-label")).toBe("Slide show")
		expect(stage?.hasAttribute("aria-roledescription")).toBe(false)
		expect(live?.getAttribute("aria-live")).toBe("polite")
		expect(live?.textContent).toBe(`Slide 1 of ${String(slides.length)}`)

		show.key("ArrowRight")
		await settle(100)
		expect(live?.textContent).toBe(`Slide 2 of ${String(slides.length)}`)
	})

	it("gives each slide a hidden text alternative in layer order, its drawings hidden, and announces black and white", async () => {
		const flip: Transition = { kind: "fade", namespace: "p", options: {}, durationMs: 800, advance: { onClick: true } }
		const run = vi.spyOn(transitions3d, "start")
		const show = await mount(
			new Map<SlideRef, SlideSpec>([
				[
					slides[0]!.ref,
					{ texts: { 2: ["Quarterly results", "Up 4%"], 4: ["Thanks"] }, alts: { 2: "Not this", 3: "Bar chart of sales" } }
				],
				[slides[1]!.ref, { transition: flip, authored: { ...flip, kind: "flip", namespace: "p14" }, texts: { 3: ["Next"] } }]
			])
		)
		const alternative = (): (string | null)[] => [...host.querySelectorAll(".fo-show-text p")].map(line => line.textContent)
		const live = host.querySelector<HTMLElement>("[aria-live]")

		try {
			expect(alternative()).toEqual(["Quarterly results Up 4%", "Bar chart of sales", "Thanks"])
			expect(shown().length).toBeGreaterThan(0)
			expect(shown().every(canvas => canvas.getAttribute("aria-hidden") === "true")).toBe(true)
			// Outside the slide boxes, which the transition renderers walk.
			expect(host.querySelector(".fo-show-slide-box .fo-show-text")).toBeNull()

			show.key("b")
			expect(live?.textContent).toBe("Black screen")
			expect(alternative()).toEqual([])
			show.key("w")
			expect(live?.textContent).toBe("White screen")
			act(() => show.stage.click())
			expect(live?.textContent).toBe(`Slide 1 of ${String(slides.length)}`)

			// The 3D transition still runs on its renderer, not its fallback.
			show.key("ArrowRight")
			await settle(100)
			expect(run).toHaveBeenCalledTimes(1)
			expect(run.mock.results[0]?.value).toBeDefined()
			await settle(1000)
			expect(alternative()).toEqual(["Next"])
		} finally {
			run.mockRestore()
		}
	})

	it("gives each medium of a slide a labelled keyboard hotspot that plays it without advancing, and its chords", async () => {
		const pressed: number[] = []
		const commands: [number, string][] = []
		const media: ShowMediaMount = {
			mount: (_box, layer) => ({
				command: command => commands.push([layer.shape.id, command.command]),
				click: () => pressed.push(layer.shape.id),
				release: () => undefined
			})
		}
		const show = await mount(new Map([[slides[0]!.ref, { media: [2, 3] }]]), { media })
		const keys = [...host.querySelectorAll<HTMLButtonElement>("button[data-fo-media]")]

		expect(keys.map(key => key.getAttribute("aria-label"))).toEqual(["Clip 2", "Clip 3"])
		// In the tab order, and out of the pointer's way (the box under it keeps the native controls).
		expect(keys.map(key => [key.tabIndex, key.disabled, key.style.pointerEvents])).toEqual([
			[0, false, "none"],
			[0, false, "none"]
		])

		const second = keys[1]!

		act(() => {
			second.focus()
			second.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }))
			// The button's own activation by Enter.
			second.click()
		})
		await settle(100)

		expect(pressed).toEqual([3])
		expect(show.onSlide).toHaveBeenLastCalledWith(0)

		// Alt+P on the focused hotspot: that medium, of the two.
		act(() => {
			second.dispatchEvent(new KeyboardEvent("keydown", { key: "p", code: "KeyP", altKey: true, bubbles: true }))
		})
		expect(commands).toContainEqual([3, "toggle"])
		expect(commands.some(([shape]) => shape === 2)).toBe(false)
	})

	it("plays a slide's transition sound as it enters, looping until the next sound or a stop, and stops it at the end", async () => {
		const chime: Transition = {
			kind: "fade",
			namespace: "p",
			options: {},
			durationMs: 500,
			advance: { onClick: true },
			sound: { kind: "embedded", part: "/ppt/media/audio1.wav", name: "chime.wav", loop: true }
		}
		const stop: Transition = { ...chime, sound: { kind: "stop" } }
		const sounds: { part: string; loop: boolean; stopped: boolean }[] = []
		const media: ShowMediaMount = {
			mount: () => ({ command: () => undefined, click: () => undefined, release: () => undefined }),
			sound: (_session, sound) => {
				const entry = { ...sound, stopped: false }

				sounds.push(entry)

				return {
					stop: () => {
						entry.stopped = true
					}
				}
			}
		}
		const show = await mount(
			new Map([
				[slides[1]!.ref, { transition: chime }],
				[slides[3]!.ref, { transition: stop }]
			]),
			{ media }
		)

		expect(sounds).toEqual([])
		show.key(" ")
		await settle(100)
		expect(sounds).toEqual([{ part: "/ppt/media/audio1.wav", loop: true, stopped: false }])
		await settle(600)

		// The next slide's "stop previous sound" ends it.
		show.key("n")
		await settle(1000)
		expect(show.onSlide).toHaveBeenLastCalledWith(3)
		expect(sounds.map(sound => sound.stopped)).toEqual([true])

		// Back on the sounding slide by a jump, then the end of the show stops it.
		act(() => show.controller.goto(1))
		await settle(1000)
		expect(sounds).toHaveLength(2)
		act(() => show.controller.end())
		expect(sounds.map(sound => sound.stopped)).toEqual([true, true])
	})

	it("tells a slide's transition sound when its slide is left", async () => {
		const chime: Transition = {
			kind: "fade",
			namespace: "p",
			options: {},
			durationMs: 500,
			advance: { onClick: true },
			sound: { kind: "embedded", part: "/ppt/media/audio1.wav", loop: false }
		}
		const stop = vi.fn()
		const leave = vi.fn()
		const media: ShowMediaMount = {
			mount: () => ({ command: () => undefined, click: () => undefined, release: () => undefined }),
			sound: () => ({ stop, leave })
		}
		const show = await mount(new Map([[slides[1]!.ref, { transition: chime }]]), { media })

		show.key(" ")
		await settle(600)
		expect(leave).not.toHaveBeenCalled()

		// The next slide has no sound of its own: the one playing goes on.
		show.key("n")
		await settle(600)
		expect(leave).toHaveBeenCalledOnce()
		expect(stop).not.toHaveBeenCalled()
	})

	it("asks for no frame while a slide waits, and wakes for an effect that begins later", async () => {
		const b = new TimingBuilder()
		const timing = b.root([
			b.mainSeq([
				b.click([
					[0, [b.flyIn(3, "clickEffect", 400)]],
					[3000, [b.flyIn(4, "afterEffect", 400)]]
				])
			])
		])
		const show = await mount(new Map([[slides[0]!.ref, { timing }]]), { keepPointer: true })

		show.key("ArrowRight")
		await settle(1000)
		expect(show.layerOf(0, 0)?.style.visibility).toBe("")
		expect(show.layerOf(0, 1)?.style.visibility).toBe("hidden")
		// Between the two: a timer for the later begin, no animation frames.
		expect(vi.getTimerCount()).toBe(1)
		await settle(3000)
		expect(show.layerOf(0, 1)?.style.visibility).toBe("")
		await settle(1000)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("hides a still mouse pointer, and keeps it where the page asks", async () => {
		const show = await mount(new Map())

		await settle(POINTER_IDLE_MS)
		expect(show.stage.getAttribute("data-fo-pointer")).toBe("hidden")
		act(() => {
			show.stage.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse", bubbles: true }))
		})
		expect(show.stage.hasAttribute("data-fo-pointer")).toBe(false)

		act(() => root.render(null))

		const kept = await mount(new Map(), { keepPointer: true })

		await settle(POINTER_IDLE_MS)
		expect(kept.stage.hasAttribute("data-fo-pointer")).toBe(false)
	})

	it("goes back a step, then to the previous slide at its end state", async () => {
		const show = await mount(new Map([[slides[0]!.ref, { timing: flyIn() }]]))

		show.key("ArrowRight")
		await settle(1000)
		show.key("ArrowRight")
		await settle(1000)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)
		show.key("ArrowLeft")
		await settle(100)
		expect(show.onSlide).toHaveBeenLastCalledWith(0)
		// At its end: the fly-in shape shown where it lands.
		expect(show.layerOf(0, 0)?.style.visibility).toBe("")
		expect(show.layerOf(0, 0)?.style.transform).toBe("")
		show.key("ArrowLeft")
		await settle(100)
		expect(show.layerOf(0, 0)?.style.visibility).toBe("hidden")
	})

	it("shows every build at its end state without animation, a click and a back key moving whole slides", async () => {
		const show = await mount(new Map([[slides[0]!.ref, { timing: flyIn() }]]), {
			settings: { kind: "present", loop: false, showNarration: true, showAnimation: false, useTimings: true, range: { kind: "all" } }
		})

		expect(show.layerOf(0, 0)?.style.visibility).toBe("")
		expect(show.layerOf(0, 0)?.style.transform).toBe("")
		expect(show.events.find(event => event.type === "slide")).toMatchObject({ index: 0, step: 1, steps: 1 })
		show.key("ArrowRight")
		await settle(100)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)
		expect(show.events.some(event => event.type === "step")).toBe(false)
		show.key("ArrowLeft")
		await settle(100)
		expect(show.onSlide).toHaveBeenLastCalledWith(0)
		expect(show.layerOf(0, 0)?.style.visibility).toBe("")
		show.key("ArrowLeft")
		await settle(100)
		expect(show.layerOf(0, 0)?.style.visibility).toBe("")
		expect(show.events.some(event => event.type === "step")).toBe(false)
	})

	it("keeps a slide's end state through its transition in a show without animation", async () => {
		const fade: Transition = { kind: "fade", namespace: "p", options: {}, durationMs: 500, advance: { onClick: true } }
		const show = await mount(new Map([[slides[1]!.ref, { timing: flyIn(), transition: fade }]]), {
			settings: { kind: "present", loop: false, showNarration: true, showAnimation: false, useTimings: true, range: { kind: "all" } }
		})

		show.key("ArrowRight")
		await settle(100)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)
		expect(host.querySelectorAll(".fo-show-slide-box")).toHaveLength(2)
		expect(show.layerOf(1, 0)?.style.visibility).toBe("")
		await settle(1000)
		// The outgoing slide has left: the incoming one is the only box.
		expect(show.layerOf(0, 0)?.style.visibility).toBe("")
		expect(show.layerOf(0, 0)?.style.transform).toBe("")
	})

	it("plays an interactive sequence when its trigger shape is clicked, without advancing", async () => {
		const b = new TimingBuilder()
		const timing = b.root([b.mainSeq([]), b.interactive(2, [b.flyIn(3, "clickEffect", 400)])])
		const show = await mount(new Map([[slides[0]!.ref, { timing }]]))
		const trigger = host.querySelector<HTMLButtonElement>('[data-fo-trigger="2"]')

		expect(trigger).not.toBeNull()
		expect(show.layerOf(0, 0)?.style.visibility).toBe("hidden")
		act(() => trigger?.click())
		await settle(1000)
		expect(show.layerOf(0, 0)?.style.visibility).toBe("")
		expect(show.onSlide).toHaveBeenLastCalledWith(0)
	})

	it("follows actions inside the show, reports refused ones, and never acts on hover", async () => {
		const policy: PresentationActionPolicy = { link: { allow: () => true, open: vi.fn() }, refused: vi.fn() }
		const show = await mount(
			new Map([
				[
					slides[0]!.ref,
					{
						actions: {
							2: { kind: "slide", slide: slides[3]!.ref },
							4: { kind: "refused", what: "program", raw: "ppaction://program" }
						}
					}
				]
			]),
			{ policy }
		)
		const jump = host.querySelector<HTMLButtonElement>('[data-fo-action="slide"]')
		const refusedButton = host.querySelector<HTMLButtonElement>('[data-fo-action="refused"]')

		act(() => jump?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })))
		await settle()
		expect(show.onSlide).toHaveBeenLastCalledWith(0)

		act(() => refusedButton?.click())
		await settle()
		expect(policy.refused).toHaveBeenCalledWith({ kind: "refusedAction", shape: { slide: slides[0]!.ref, id: 4 }, what: "program" })
		expect(show.events.some(event => event.type === "notice")).toBe(true)
		expect(show.onSlide).toHaveBeenLastCalledWith(0)

		act(() => jump?.click())
		await settle(1000)
		expect(show.onSlide).toHaveBeenLastCalledWith(3)
	})

	it("goes to the next slide on a jump to a slide the deck no longer has", async () => {
		const policy: PresentationActionPolicy = { link: { allow: () => true, open: vi.fn() } }
		const show = await mount(new Map([[slides[0]!.ref, { actions: { 2: { kind: "slide", slide: slideRef(999) } } }]]), { policy })

		act(() => host.querySelector<HTMLButtonElement>('[data-fo-action="slide"]')?.click())
		await settle(1000)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)
	})

	it("keeps the stage focused when a hotspot is pressed, so Space goes on with the show", async () => {
		const b = new TimingBuilder()
		const timing = b.root([b.mainSeq([]), b.interactive(2, [b.flyIn(3, "clickEffect", 400)])])
		const show = await mount(new Map([[slides[0]!.ref, { timing }]]))
		const trigger = host.querySelector<HTMLButtonElement>('[data-fo-trigger="2"]')
		const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true })

		expect(document.activeElement).toBe(show.stage)
		act(() => trigger?.dispatchEvent(press))
		// The default of a press on a button focuses it (Chromium, Firefox on Windows): the hotspot never takes it.
		expect(press.defaultPrevented).toBe(true)
		act(() => trigger?.click())
		await settle(1000)
		show.key(" ")
		await settle(1000)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)
	})

	it("gives the keyboard back to the stage when the focused hotspot leaves with its slide", async () => {
		const policy: PresentationActionPolicy = { link: { allow: () => true, open: vi.fn() }, refused: vi.fn() }
		const show = await mount(new Map([[slides[0]!.ref, { actions: { 2: { kind: "slide", slide: slides[1]!.ref } } }]]), { policy })
		const jump = host.querySelector<HTMLButtonElement>('[data-fo-action="slide"]')

		// Reached with Tab and pressed with Enter (the browser's activation of a focused button is its click).
		act(() => jump?.focus())
		expect(document.activeElement).toBe(jump)
		act(() => jump?.click())
		await settle(1000)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)
		expect(jump?.isConnected).toBe(false)
		expect(document.activeElement).toBe(show.stage)
		act(() => {
			document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "n", code: "KeyN", bubbles: true }))
		})
		await settle(1000)
		expect(show.onSlide).toHaveBeenLastCalledWith(3)
	})

	it("advances by timing once a slide is idle, and a kiosk ignores clicks", async () => {
		const timed: Transition = { kind: "cut", namespace: "p", options: {}, durationMs: 0, advance: { onClick: true, afterMs: 2000 } }
		const show = await mount(new Map([[slides[0]!.ref, { transition: timed }]]), {
			settings: { kind: "kiosk", loop: false, showNarration: true, showAnimation: true, useTimings: true, range: { kind: "all" } }
		})

		act(() => show.stage.click())
		await settle(500)
		expect(show.onSlide).toHaveBeenLastCalledWith(0)
		await settle(2000)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)
	})

	it("loops back to the first slide when the show loops", async () => {
		const show = await mount(new Map(), {
			settings: { kind: "present", loop: true, showNarration: true, showAnimation: true, useTimings: false, range: { kind: "all" } }
		})

		show.controller.goto(3)
		await settle()
		show.key("ArrowRight")
		await settle()
		expect(show.onSlide).toHaveBeenLastCalledWith(0)
		expect(show.onEnd).not.toHaveBeenCalled()
	})

	it("paints a slide whose layers cannot be drawn with the SVG compositor, and keeps going", async () => {
		const show = await mount(new Map([[slides[0]!.ref, { broken: true, timing: flyIn() }]]))

		expect(host.querySelector(`[data-fo-painted="${String(slides[0]!.ref)}"]`)).not.toBeNull()
		show.key("ArrowRight")
		await settle()
		expect(show.onSlide).toHaveBeenLastCalledWith(1)
	})

	it("toggles black and white screens, and a click returns to the slide", async () => {
		const show = await mount(new Map())

		show.key("b")
		expect(show.stage.dataset["foScreen"]).toBe("black")
		show.key("w")
		expect(show.stage.dataset["foScreen"]).toBe("white")
		act(() => show.stage.click())
		expect(show.stage.dataset["foScreen"]).toBe("slide")
		expect(show.onSlide).toHaveBeenLastCalledWith(0)
	})
})

describe("SlideView in the editor", () => {
	it("follows a Mod+click on a link or action under its selection layer, and a plain click never", () => {
		const ref = slides[0]!.ref
		const base = renderOf(ref, { actions: { 4: { kind: "url", href: "https://filen.io" } } })
		const render: SlideRender = base
		const link = vi.fn(() => "opened" as const)
		const action = vi.fn(() => "opened" as const)
		const paint: SlidePainter = (_render, context) => {
			const root = context.document.createElement("div")
			const layerElement = context.document.createElement("div")
			const span = context.document.createElement("span")

			layerElement.dataset["foLayer"] = "1"
			span.dataset["foLink"] = "0"
			layerElement.appendChild(span)
			root.appendChild(layerElement)

			return { root, release: () => undefined }
		}
		const withLink: SlideRender = {
			...render,
			layers: render.layers.map((entry, k) =>
				k === 1
					? {
							...entry,
							text: {
								page: {} as never,
								styles: [],
								paints: [],
								strokes: [],
								textEffects: [],
								decorations: [],
								links: [{ kind: "external", href: "https://filen.io/a", tooltip: undefined }]
							}
						}
					: entry
			)
		}

		act(() =>
			root.render(
				<SlideView
					render={withLink}
					size={SIZE}
					painter={paint}
					label="Slide"
					mode="edit"
					actions={{ link, action }}
					overlay={<div data-overlay="" />}
				/>
			)
		)

		const overlay = host.querySelector<HTMLElement>("[data-overlay]")
		const span = host.querySelector<HTMLElement>("[data-fo-link]")
		const hotspot = host.querySelector<HTMLElement>('[data-fo-hotspot="2"]')
		const click = (modifier: boolean): void => {
			act(() => {
				overlay?.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, ctrlKey: modifier, metaKey: modifier }))
			})
		}

		expect(span).not.toBeNull()
		expect(hotspot).not.toBeNull()
		Reflect.set(document, "elementsFromPoint", () => [overlay, span])
		click(false)
		expect(link).not.toHaveBeenCalled()
		click(true)
		expect(link).toHaveBeenCalledWith(
			{ kind: "external", href: "https://filen.io/a", tooltip: undefined },
			expect.objectContaining({ mode: "edit", modifier: true })
		)

		Reflect.set(document, "elementsFromPoint", () => [overlay, hotspot])
		click(true)
		expect(action).toHaveBeenCalledWith(
			{ kind: "url", href: "https://filen.io" },
			expect.objectContaining({ mode: "edit", modifier: true, shape: { slide: ref, id: 4 } })
		)
		Reflect.deleteProperty(document, "elementsFromPoint")
	})

	it("lets clicks through its overlay to the slide's targets, and keeps the overlay's own controls", async () => {
		const policy: PresentationActionPolicy = { link: { allow: () => true, open: vi.fn() }, refused: vi.fn() }
		const tool = vi.fn()
		const show = await mount(
			new Map([[slides[0]!.ref, { actions: { 4: { kind: "refused", what: "program", raw: "ppaction://program" } } }]]),
			{
				policy,
				overlay: (
					<button
						type="button"
						data-tool=""
						style={{ pointerEvents: "auto" }}
						onClick={event => {
							event.stopPropagation()
							tool()
						}}
					/>
				)
			}
		)
		const overlay = host.querySelector<HTMLElement>(".fo-show-overlay")

		expect(overlay?.style.pointerEvents).toBe("none")
		act(() => host.querySelector<HTMLButtonElement>('[data-fo-action="refused"]')?.click())
		await settle()
		expect(policy.refused).toHaveBeenCalled()
		expect(show.onSlide).toHaveBeenLastCalledWith(0)

		const button = host.querySelector<HTMLButtonElement>("[data-tool]")

		act(() => button?.click())
		// Enter on the focused control presses it; the show does not take it as next.
		act(() => button?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true })))
		await settle()
		expect(tool).toHaveBeenCalledTimes(1)
		expect(show.onSlide).toHaveBeenLastCalledWith(0)
	})

	it("tells its overlay's controls the scale the slide is shown at, and 1 while the stage has no size", async () => {
		const scale = (): string | undefined =>
			host.querySelector<HTMLElement>(".fo-show-overlay")?.style.getPropertyValue("--fo-show-scale")

		await mount(new Map(), { overlay: <div /> })
		expect(scale()).toBe("1")
		act(() => root.unmount())
		root = createRoot(host)

		// A phone in portrait: a 1280 px slide on a 390 px stage.
		const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(390)
		const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(844)

		await mount(new Map(), { overlay: <div /> })
		expect(Number(scale())).toBeCloseTo(390 / 1280)
		width.mockRestore()
		height.mockRestore()
	})

	// A user's rebind moves the command: the old key no longer runs it, on the stage as in the presenter view.
	it("runs the show's commands on the keys bound to them, and no longer on a key moved off", async () => {
		const show = await mount(new Map(), { bindings: { ...DEFAULT_SHOW_BINDINGS, next: "arrowright", end: "q" } })

		show.key("n")
		await settle()
		expect(show.onSlide).toHaveBeenLastCalledWith(0)

		show.key("Escape")
		await settle()
		expect(show.onEnd).not.toHaveBeenCalled()

		show.key("ArrowRight")
		await settle(1000)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)

		show.key("q")
		await settle()
		expect(show.onEnd).toHaveBeenCalledTimes(1)
	})

	it("keeps every key inside the stage, also those the show does not use", async () => {
		const show = await mount(new Map())
		const outside = vi.fn()

		document.body.addEventListener("keydown", outside)

		for (const key of ["m", "d", "z", "F6", "Escape"]) show.key(key)

		document.body.removeEventListener("keydown", outside)
		expect(outside).not.toHaveBeenCalled()
		expect(show.onEnd).toHaveBeenCalledTimes(1)
	})

	it("plays a timed slide's transition through before it advances", async () => {
		const fade: Transition = { kind: "fade", namespace: "p", options: {}, durationMs: 1000, advance: { onClick: true, afterMs: 0 } }
		const show = await mount(new Map([[slides[1]!.ref, { transition: fade }]]), { settings: TIMED })

		show.controller.next()
		await settle(300)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)
		// Mid-transition: both slide boxes on stage.
		expect(host.querySelectorAll(".fo-show-slide-box")).toHaveLength(2)
		await settle(1500)
		expect(show.onSlide).toHaveBeenLastCalledWith(3)
	})

	it("waits for a slide's automatic animations before its advance-after time passes", async () => {
		const cut: Transition = { kind: "cut", namespace: "p", options: {}, durationMs: 0, advance: { onClick: true, afterMs: 1000 } }
		const show = await mount(new Map([[slides[0]!.ref, { timing: withSlide(3000), transition: cut }]]), { settings: TIMED })

		await settle(1500)
		expect(show.onSlide).toHaveBeenLastCalledWith(0)
		await settle(3000)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)
	})

	it("advances at its timing over an effect repeating until the end of the slide, and arms no timer after", async () => {
		const cut: Transition = { kind: "cut", namespace: "p", options: {}, durationMs: 0, advance: { onClick: true, afterMs: 1000 } }
		const b = new TimingBuilder()
		const timing = startingWithSlide(b, [b.spin(3, "afterEffect", 400, { repeatCount: "indefinite" })])
		const show = await mount(new Map([[slides[0]!.ref, { timing, transition: cut }]]), { settings: TIMED, keepPointer: true })

		await settle(500)
		expect(show.onSlide).toHaveBeenLastCalledWith(0)
		await settle(700)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)
		await settle(1000)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("holds the timed advance for a finite effect longer than it, and for an effect a medium's end begins", async () => {
		const cut: Transition = { kind: "cut", namespace: "p", options: {}, durationMs: 0, advance: { onClick: true, afterMs: 1000 } }
		const b = new TimingBuilder()
		const play = b.behavior(
			{ type: "cmd", common: { target: { kind: "shape", shape: 3 }, attrNames: [] }, cmdType: "call", cmd: "playFrom(0.0)" },
			{ dur: 3000 }
		)
		const afterEnd: TimeNode = {
			kind: "par",
			ctn: b.ctn({
				fill: "hold",
				stCondLst: [{ evt: "onEnd", delay: 0, tgtEl: { kind: "shape", shape: 3 } }],
				children: [b.spin(4, "withEffect", 2000)]
			})
		}
		const timing = startingWithSlide(b, [b.spin(2, "afterEffect", 400, { repeatCount: "indefinite" }), play], [afterEnd])
		let ended: (() => void) | undefined
		const media: ShowMediaMount = {
			mount: (_box, _layer, _session, events) => {
				ended = events.ended

				return { command: () => undefined, click: () => undefined, release: () => undefined }
			}
		}
		const show = await mount(new Map([[slides[0]!.ref, { timing, transition: cut, media: [3] }]]), { settings: TIMED, media })

		// The medium plays past the advance time.
		await settle(2500)
		expect(show.onSlide).toHaveBeenLastCalledWith(0)
		act(() => ended?.())
		// Its end began a two-second spin.
		await settle(1500)
		expect(show.onSlide).toHaveBeenLastCalledWith(0)
		await settle(1000)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)
	})

	it("plays transitions as cross-fades under reduced motion, keeping their sounds and timings, unless the page says not", async () => {
		const sounds: string[] = []
		const media: ShowMediaMount = {
			mount: () => ({ command: () => undefined, click: () => undefined, release: () => undefined }),
			sound: (_session, sound) => {
				sounds.push(sound.part)

				return { stop: () => undefined }
			}
		}
		const push: Transition = {
			kind: "push",
			namespace: "p",
			options: { dir: "l" },
			durationMs: 1000,
			advance: { onClick: true, afterMs: 500 },
			sound: { kind: "embedded", part: "/ppt/media/audio1.wav", loop: false }
		}
		const specs = new Map<SlideRef, SlideSpec>([
			[slides[1]!.ref, { transition: push, authored: { ...push, kind: "flip", namespace: "p14" } }],
			[slides[3]!.ref, { transition: push, authored: { ...push, kind: "particles", namespace: "p14" } }]
		])
		const drawn = vi.spyOn(transitions3d, "start").mockReturnValue({ frame: () => true, finish: () => undefined })
		const draws = vi.spyOn(webglTransitions, "draws").mockImplementation(kind => kind === "particles")
		const prepare = vi.spyOn(webglTransitions, "prepare").mockResolvedValue(undefined)
		const reduce = vi.fn((query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)" }))

		vi.stubGlobal("matchMedia", reduce)

		try {
			const show = await mount(specs, { settings: TIMED, media })

			expect(reduce).toHaveBeenCalled()
			show.controller.next()
			await settle(500)

			const [, incoming] = [...host.querySelectorAll<HTMLElement>(".fo-show-slide-box")]

			// Halfway through: a fade in place, no push.
			expect(Number(incoming?.style.opacity)).toBeGreaterThan(0)
			expect(Number(incoming?.style.opacity)).toBeLessThan(1)
			expect(incoming?.style.transform ?? "").not.toContain("translate")
			expect(sounds).toEqual(["/ppt/media/audio1.wav"])
			// Its advance-after still moves on, into the next one's cross-fade.
			await settle(1500)
			expect(show.onSlide).toHaveBeenLastCalledWith(3)
			expect(sounds).toHaveLength(2)
			expect(drawn).not.toHaveBeenCalled()
			expect(prepare).not.toHaveBeenCalled()

			act(() => root.unmount())
			root = createRoot(host)

			// The page turns it off: the authored 3D transition plays.
			const authored = await mount(specs, { settings: TIMED, media, options: { reducedMotion: false } })

			authored.controller.next()
			await settle(100)
			expect(drawn).toHaveBeenCalledTimes(1)
		} finally {
			vi.unstubAllGlobals()
			drawn.mockRestore()
			draws.mockRestore()
			prepare.mockRestore()
		}
	})

	it("advances by timing in a hidden tab, where no animation frame runs", async () => {
		const fade: Transition = { kind: "fade", namespace: "p", options: {}, durationMs: 500, advance: { onClick: true, afterMs: 1000 } }
		const show = await mount(
			new Map([
				[slides[0]!.ref, { timing: withSlide(1500), transition: { ...fade, kind: "cut", durationMs: 0 } }],
				[slides[1]!.ref, { transition: fade }]
			]),
			{ settings: TIMED }
		)
		const frames = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1)

		await settle(2500)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)
		await settle(2500)
		expect(show.onSlide).toHaveBeenLastCalledWith(3)
		frames.mockRestore()
	})

	it("samples a slide once per frame while an effect plays and a later one waits to begin", async () => {
		const b = new TimingBuilder()
		const timing = b.root([
			b.mainSeq([
				b.click([
					[0, [b.spin(3, "clickEffect", 2000)]],
					[3000, [b.flyIn(4, "afterEffect", 400)]]
				])
			])
		])
		const show = await mount(new Map([[slides[0]!.ref, { timing }]]))

		show.key("ArrowRight")
		await settle(100)

		const frames = vi.spyOn(window, "requestAnimationFrame")
		const before = sampling.count

		await settle(1000)

		const samples = sampling.count - before
		const asked = frames.mock.calls.length

		frames.mockRestore()
		expect(asked).toBeGreaterThan(30)
		// One per frame, and two per probe at most every 777 ms.
		expect(samples).toBeLessThanOrEqual(asked + 6)
	})

	it("keeps the slide a navigation goes to while a transition plays, ahead or back", async () => {
		const fade: Transition = { kind: "fade", namespace: "p", options: {}, durationMs: 1000, advance: { onClick: true } }
		// Each slide's background layer: 640 x 360 px.
		const slideBytes = 640 * 360 * 4
		const heldBytes = (): number => Number(host.querySelector<HTMLElement>(".fo-show-host")?.dataset["foShowBytes"] ?? 0)

		for (const target of [3, 0]) {
			const show = await mount(new Map([[slides[1]!.ref, { transition: fade }]]))

			show.controller.next()
			await settle(100)
			expect(host.querySelectorAll(".fo-show-slide-box")).toHaveLength(2)

			// Mid-transition: the target's preparation lands while slide 2 still fades in.
			show.controller.goto(target)
			await settle(0)
			await settle(1500)

			expect(show.onSlide).toHaveBeenLastCalledWith(target)
			expect(host.querySelectorAll(".fo-show-slide-box")).toHaveLength(1)
			expect(shown().length).toBeGreaterThan(0)

			for (const canvas of shown()) expect([canvas.width, canvas.height]).toEqual([640, 360])

			// The slide on stage and the one kept beside it.
			expect(heldBytes()).toBe(2 * slideBytes)
			act(() => root.unmount())
			root = createRoot(host)
		}
	})

	it("swaps in a slide redrawn at a larger size during its transition once the transition ends, and begins it", async () => {
		const fade: Transition = { kind: "fade", namespace: "p", options: {}, durationMs: 1000, advance: { onClick: true, afterMs: 500 } }
		const resize = vi.spyOn(ShowPlayer.prototype, "resize")
		// Drawn in other layers than before, so its canvases cannot take the redraw.
		const show = await mount(new Map([[slides[1]!.ref, { transition: fade }]]), { settings: TIMED, drawing: { splitAbove: 1300 } })
		const player = resize.mock.contexts[0] as ShowPlayer

		await settle(0)
		player.resize(600, 1)
		show.controller.next()
		await settle(100)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)

		const before = shown()

		// The stage grows past the redraw ratio mid-transition; the redraw lands before the transition ends.
		player.resize(1400, 1)
		await settle(0)
		expect(shown()).toEqual(before)
		await settle(1100)

		// The redrawn slide is on stage, its timeline began: the timed advance moves on.
		expect(shown().some(canvas => !before.includes(canvas))).toBe(true)

		for (const canvas of before) expect(canvas.width).toBe(0)

		await settle(1000)
		expect(show.onSlide).toHaveBeenLastCalledWith(3)
		resize.mockRestore()
	})

	it("releases the slide replaced by a redraw when it leaves without a transition", async () => {
		const resize = vi.spyOn(ShowPlayer.prototype, "resize")
		const show = await mount(new Map(), { drawing: { splitAbove: 1300 } })
		const player = resize.mock.contexts[0] as ShowPlayer

		player.resize(600, 1)
		await settle(0)

		const first = shown()

		// A redraw in other layers is under way when the presenter moves on (no transition), and lands while the next
		// slide (dropped by the resize) is drawn again.
		player.resize(2000, 1)
		show.controller.next()
		await settle(0)
		await settle(100)

		expect(show.onSlide).toHaveBeenLastCalledWith(1)
		expect(first.length).toBeGreaterThan(0)

		for (const canvas of first) expect(canvas.width).toBe(0)

		resize.mockRestore()
	})

	it("keeps the media, their events and the click targets of a slide drawn again as the stage grows", async () => {
		const b = new TimingBuilder()
		const afterEnd: TimeNode = {
			kind: "par",
			ctn: b.ctn({
				fill: "hold",
				stCondLst: [{ evt: "onEnd", delay: 0, tgtEl: { kind: "shape", shape: 3 } }],
				children: [b.spin(4, "withEffect", 2000)]
			})
		}
		const timing = startingWithSlide(b, [playing(b, 3, 30_000)], [afterEnd])
		const { mount: media, mounted } = recorded()
		const { player, show } = await sized(
			900,
			new Map([[slides[0]!.ref, { timing, media: [2, 3], actions: { 4: { kind: "internal", jump: "last" } } }]]),
			{ media, policy: { link: { allow: () => true, open: vi.fn() } } }
		)
		const canvases = shown()
		const targets = [...host.querySelectorAll(".fo-slide-hotspot, .fo-show-media")]

		// Shape 3 plays by the timeline, shape 2 by a click.
		await settle(200)
		act(() => mounted[2]?.box.click())
		expect(canvases[0]?.width).toBe(900)

		player.resize(1600, 1)
		await settle(200)
		expect(shown()).toEqual(canvases)
		expect([canvases[0]?.width, canvases[0]?.height]).toEqual([1600, 900])
		expect(canvases[0]?.style.width).toBe("1280px")
		expect([...host.querySelectorAll(".fo-slide-hotspot, .fo-show-media")]).toEqual(targets)
		expect(mounted[3]).toMatchObject({ mounts: 1, log: ["play"], released: false })
		expect(mounted[2]).toMatchObject({ mounts: 1, log: ["click"], released: false })

		// The medium's end still begins the effect waiting for it.
		act(() => mounted[3]?.ended())
		await settle(500)
		expect(show.layerOf(0, showLayerIndex(timing).shapes.indexOf(4))?.style.transform).not.toBe("")

		show.controller.next()
		await settle(200)
		expect(mounted[3]?.log).toEqual(["play", "stop"])
	})

	it("draws the slide on stage and the next one again as the stage grows in small steps, few times", async () => {
		const { player, requests, show } = await sized(400, new Map())

		expect(shown()[0]?.width).toBe(400)

		const before = requests.length

		for (let width = 420; width <= 1600; width += 20) {
			player.resize(width, 1)
			await settle(16)
		}

		expect((shown()[0]?.width ?? 0) * 1.25).toBeGreaterThanOrEqual(1600)
		expect(requests.length - before).toBeLessThanOrEqual(14)

		const drawn = requests.length

		// Smaller and back: drawn large enough already.
		player.resize(500, 1)
		await settle(16)
		player.resize(1600, 1)
		await settle(16)
		expect(requests).toHaveLength(drawn)

		show.controller.next()
		await settle(100)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)
		expect((shown()[0]?.width ?? 0) * 1.25).toBeGreaterThanOrEqual(1600)
	})

	it("keeps the largest of the redraws under way, whichever lands last", async () => {
		const { player } = await sized(400, new Map(), {
			drawing: { toWidth: true, delayMs: width => (width === 600 ? 300 : 50) }
		})

		player.resize(600, 1)
		await settle(10)
		player.resize(1600, 1)
		await settle(100)
		expect(shown()[0]?.width).toBe(1600)
		await settle(500)
		expect(shown()[0]?.width).toBe(1600)
	})

	it("draws a slide again that was still being drawn for a small stage when it grew, and keeps it for a return", async () => {
		const resize = vi.spyOn(ShowPlayer.prototype, "resize")
		const show = await mount(new Map(), { drawing: { toWidth: true, delayMs: 100 } })

		const player = resize.mock.contexts[0] as ShowPlayer

		resize.mockRestore()
		expect(shown()).toHaveLength(0)
		player.resize(2000, 1)
		await settle(100)
		await settle(200)
		expect(shown()[0]?.width).toBe(2000)

		show.controller.next()
		await settle(300)
		expect(show.onSlide).toHaveBeenLastCalledWith(1)

		const drawn = show.requests.length

		show.controller.prev()
		await settle(300)
		expect(show.onSlide).toHaveBeenLastCalledWith(0)
		expect(shown()[0]?.width).toBe(2000)
		expect(show.requests).toHaveLength(drawn)
	})

	it("lets go of the outgoing slide's own transition preparation before a renderer is given its budget", async () => {
		const particles: Transition = { kind: "particles", namespace: "p14", options: {}, durationMs: 500, advance: { onClick: true } }
		const spec = { transition: { ...particles, kind: "fade", namespace: "p" } as const, authored: particles }
		const held = 50 * 1024 * 1024
		const released: SlideRef[] = []
		const budgets: { readonly bytes: number; readonly released: readonly SlideRef[] }[] = []
		const draws = vi.spyOn(webglTransitions, "draws").mockImplementation(kind => kind === "particles")
		const prepare = vi.spyOn(webglTransitions, "prepare").mockImplementation(request =>
			Promise.resolve({
				outgoing: request.outgoing,
				bytes: held,
				release: () => {
					released.push(request.incoming)
				}
			})
		)
		const start = vi.spyOn(webglTransitions, "start").mockImplementation(context => {
			budgets.push({ bytes: context.budgetBytes, released: [...released] })

			return { frame: () => true, finish: () => undefined }
		})

		try {
			const show = await mount(
				new Map([
					[slides[1]!.ref, spec],
					[slides[3]!.ref, spec]
				])
			)

			show.controller.next()
			await settle(1000)
			show.controller.next()
			await settle(100)
			expect(budgets).toHaveLength(2)
			expect(budgets[1]?.released).toEqual([slides[1]!.ref])
			// The two slides on stage and the incoming one's preparation.
			expect(budgets[1]?.bytes).toBe(256 * 1024 * 1024 - 2 * 640 * 360 * 4 - held)
		} finally {
			start.mockRestore()
			prepare.mockRestore()
			draws.mockRestore()
		}
	})

	it("prepares each transition of a two-slide loop as the one before it ends, so none waits at its advance", async () => {
		const particles: Transition = {
			kind: "particles",
			namespace: "p14",
			options: {},
			durationMs: 500,
			advance: { onClick: true, afterMs: 2000 }
		}
		const spec = { transition: { ...particles, kind: "fade", namespace: "p" } as const, authored: particles }
		const prepared: { readonly incoming: SlideRef; readonly outgoing: SlideRef | undefined; readonly at: number }[] = []
		const started: { readonly incoming: SlideRef | undefined; readonly at: number; readonly ready: boolean }[] = []
		const draws = vi.spyOn(webglTransitions, "draws").mockImplementation(kind => kind === "particles")
		const prepare = vi.spyOn(webglTransitions, "prepare").mockImplementation(async request => {
			prepared.push({ incoming: request.incoming, outgoing: request.outgoing, at: performance.now() })
			await new Promise(resolve => setTimeout(resolve, 300))

			return { outgoing: request.outgoing, bytes: 0, release: () => undefined }
		})
		const start = vi.spyOn(webglTransitions, "start").mockImplementation(context => {
			started.push({ incoming: context.incomingSlide, at: performance.now(), ready: context.prepared !== undefined })

			return { frame: () => true, finish: () => undefined }
		})
		const [one, two] = [slides[0]!.ref, slides[1]!.ref]

		try {
			await mount(
				new Map([
					[one, spec],
					[two, spec]
				]),
				{ settings: { ...TIMED, loop: true, range: { kind: "range", start: 1, end: 2 } } }
			)
			await settle(14_000)

			expect(started.length).toBeGreaterThanOrEqual(4)
			expect(started.map(run => run.incoming)).toEqual(started.map((_, k) => (k % 2 === 0 ? two : one)))
			expect(started.every(run => run.ready)).toBe(true)

			for (const [k, run] of started.entries()) {
				const last = started[k - 1]

				if (last === undefined) continue

				// The advance counts from the slide's own transition; no preparation is waited for after it.
				expect(run.at - last.at).toBeLessThan(2000 + 100)

				const asked = prepared.filter(request => request.at >= last.at && request.at < run.at)

				expect(asked).toEqual([
					{ incoming: run.incoming, outgoing: run.incoming === one ? two : one, at: expect.any(Number) as number }
				])
			}
		} finally {
			start.mockRestore()
			prepare.mockRestore()
			draws.mockRestore()
		}
	})

	it.each(["during a transition", "from the black screen"])("advances a timed slide gone to %s", async from => {
		const cut: Transition = { kind: "cut", namespace: "p", options: {}, durationMs: 0, advance: { onClick: true, afterMs: 9000 } }
		const fade: Transition = { ...cut, kind: "fade", durationMs: 1000 }
		const show = await mount(
			new Map([
				[slides[0]!.ref, { transition: cut }],
				[slides[1]!.ref, { transition: fade }],
				[slides[3]!.ref, { transition: { ...fade, advance: { onClick: true, afterMs: 1000 } } }]
			]),
			{ settings: { ...TIMED, loop: true } }
		)

		if (from === "during a transition") {
			show.controller.next()
			await settle(300)
			expect(host.querySelectorAll(".fo-show-slide-box")).toHaveLength(2)
		} else show.controller.black()

		show.controller.goto(3)
		await settle(500)
		expect(show.onSlide).toHaveBeenLastCalledWith(3)
		await settle(2000)
		expect(show.onSlide).toHaveBeenLastCalledWith(0)
	})

	it("goes to the slide asked for although the timing of the one left runs out while it is drawn", async () => {
		const timed: Transition = { kind: "fade", namespace: "p", options: {}, durationMs: 1000, advance: { onClick: true, afterMs: 500 } }
		const show = await mount(new Map([[slides[1]!.ref, { transition: timed }]]), {
			settings: { ...TIMED, loop: true },
			drawing: { delayMs: 300 }
		})
		const shown = (): readonly number[] => show.onSlide.mock.calls.map(([index]) => index as number)

		await settle(500)
		show.controller.goto(3)
		await settle(1000)
		show.controller.goto(1)
		await settle(320)
		expect(shown()).toEqual([0, 3, 1])
		await settle(850)
		expect(host.querySelectorAll(".fo-show-slide-box")).toHaveLength(2)
		// Its transition ends and its timing runs out before the slide asked for is drawn.
		show.controller.goto(0)
		await settle(200)
		expect(host.querySelectorAll(".fo-show-slide-box")).toHaveLength(1)
		expect(shown()).toEqual([0, 3, 1])
		await settle(1000)
		expect(shown()).toEqual([0, 3, 1, 0])
	})

	it("plays a medium whose slide's render comes after the slide is shown, and asks no frame for another slide's", async () => {
		const b = new TimingBuilder()
		const { mount: media, mounted } = recorded()
		const show = await mount(new Map([[slides[0]!.ref, { timing: startingWithSlide(b, [playing(b, 3, 30_000)]), media: [3] }]]), {
			media,
			held: []
		})

		await settle(2000)
		expect(mounted[3]).toBeUndefined()

		const frames = vi.spyOn(window, "requestAnimationFrame")

		show.hold([slides[1]!.ref])
		expect(frames).not.toHaveBeenCalled()
		show.hold([slides[0]!.ref, slides[1]!.ref])
		await settle(50)
		expect(mounted[3]?.log).toEqual(["play"])
		frames.mockRestore()
	})

	it.each([
		["a custom show", { kind: "customShow", id: 7, returnAfter: true }, [0, 3, 1, 0]],
		["a zoom", { kind: "slide", slide: slideRef(303), zoom: { returnAfter: true } }, [0, 3, 0, 1]]
	] as const)("plays %s that returns once, however often its link is clicked before it is drawn", async (_name, action, order) => {
		const show = await mount(new Map([[slides[0]!.ref, { actions: { 2: action } }]]), {
			policy: { link: { allow: () => true, open: vi.fn() } },
			customShows: [{ name: "Short", id: 7, slides: [slides[3]!.ref, slides[1]!.ref] }],
			drawing: { delayMs: 200 }
		})
		const link = (): void => host.querySelector<HTMLButtonElement>(`[data-fo-action="${action.kind}"]`)?.click()

		await settle(500)
		act(link)
		await settle(120)
		act(link)
		await settle(500)

		for (let k = 0; k < 2; k++) {
			show.controller.next()
			await settle(500)
		}

		expect(show.onSlide.mock.calls.map(([index]) => index as number)).toEqual(order)
	})

	it("leaves nothing of a zoom behind that another move overtook", async () => {
		const zoom: Action = { kind: "slide", slide: slides[3]!.ref, zoom: { returnAfter: true } }
		const show = await mount(new Map([[slides[0]!.ref, { actions: { 2: zoom } }]]), {
			policy: { link: { allow: () => true, open: vi.fn() } },
			drawing: { delayMs: 200 }
		})

		await settle(500)
		act(() => host.querySelector<HTMLButtonElement>('[data-fo-action="slide"]')?.click())
		await settle(50)
		show.controller.next()
		await settle(500)
		show.controller.next()
		await settle(500)
		expect(show.onSlide.mock.calls.map(([index]) => index as number)).toEqual([0, 1, 3])
	})

	it("starts a custom show at its first slide, on to its second when the show moves on before that is drawn", async () => {
		const resize = vi.spyOn(ShowPlayer.prototype, "resize")

		await mount(new Map(), {
			customShows: [{ name: "Short", id: 7, slides: [slides[3]!.ref, slides[1]!.ref] }],
			drawing: { delayMs: 200 }
		})

		const player = resize.mock.contexts[0] as ShowPlayer

		resize.mockRestore()
		void player.start({ customShow: 7 })
		player.next()
		await settle(200)
		await settle(200)
		expect(player.state()?.index).toBe(1)
	})

	it("holds at most 256 MiB of layer bitmaps over the slides it keeps", async () => {
		// Each slide at the worker's 128 MiB cap.
		const show = await mount(new Map(), { background: [8192, 4096] })

		show.controller.next()
		await settle(100)

		const bytes = Number(host.querySelector<HTMLElement>(".fo-show-host")?.dataset["foShowBytes"] ?? 0)

		expect(bytes).toBeLessThanOrEqual(256 * 1024 * 1024)
		expect(bytes).toBeGreaterThan(0)
	})

	it("shows a slide jumped or gone back to although the slide on stage and the next one fill that budget", async () => {
		const show = await mount(new Map(), { background: [8192, 4096], drawing: { delayMs: 50 } })
		const heldBytes = (): number => Number(host.querySelector<HTMLElement>(".fo-show-host")?.dataset["foShowBytes"] ?? 0)

		await settle(200)

		for (const target of [3, 0, 1, 0]) {
			show.controller.goto(target)
			await settle(200)
			expect(show.onSlide).toHaveBeenLastCalledWith(target)
			expect(shown().map(canvas => canvas.width)).toEqual([8192])
			expect(heldBytes()).toBeLessThanOrEqual(256 * 1024 * 1024)
		}
	})
})

describe("stage colour paint", () => {
	it("hides the bitmaps of a layer's nested runs while its text shows in a colour", () => {
		const ref = slides[0]!.ref
		const drawn = (shape: number, range?: { target: "para" | "char"; range: [number, number] }): ShowLayer => ({
			shape,
			...(range === undefined ? {} : { range }),
			bitmap: new Bitmap(10, 10),
			x: 0,
			y: 0,
			width: 10,
			height: 10
		})
		// Shape 3's drawing (layer 0) with a by-letter run (layer 1) inside it.
		const stage = buildStageSlide(
			document,
			{ w: 1280, h: 720 },
			[drawn(3), drawn(3, { target: "char", range: [0, 0] })],
			layerTree(Int32Array.of(0, 1), Int32Array.of(-1, 0)),
			2
		)
		const canvases = [...stage.element.querySelectorAll<HTMLCanvasElement>("canvas.fo-show-bitmap")]

		stage.paintDom(renderOf(ref, undefined), layer => (layer.shape.id === 3 ? 0 : -1), new Set([0]), painter, undefined)
		stage.apply(
			[{ layer: 0, visible: true, opacity: 1, matrix: [1, 0, 0, 1, 0, 0], dom: { textColor: 0xff0000ff } }],
			new Float64Array(8)
		)
		expect(canvases.map(canvas => canvas.style.visibility)).toEqual(["hidden", "hidden"])
		stage.apply([{ layer: 0, visible: true, opacity: 1, matrix: [1, 0, 0, 1, 0, 0] }], new Float64Array(8))
		expect(canvases.map(canvas => canvas.style.visibility)).toEqual(["", ""])
	})

	it("scales a layer's text by a sampled font size: a factor of its own, or a size in points", () => {
		const stage = buildStageSlide(document, { w: 1280, h: 720 }, [], layerTree(Int32Array.of(0), Int32Array.of(-1)), 1)
		const render = renderOf(slides[0]!.ref, { texts: { 3: ["Text"] } })
		const px = Number(/([\d.]+)px/u.exec(render.layers.find(layer => layer.shape.id === 3)?.text?.styles[0]?.font ?? "")?.[1])

		stage.paintDom(render, layer => (layer.shape.id === 3 ? 0 : -1), new Set([0]), painter, undefined)

		const scaled = (scale: number, points: number): string | undefined => {
			stage.apply(
				[{ layer: 0, visible: true, opacity: 1, matrix: [1, 0, 0, 1, 0, 0], fontSize: { scale, points } }],
				new Float64Array(4)
			)

			return stage.element.querySelector<HTMLElement>(".fo-show-dom")?.style.getPropertyValue("--fo-show-font-scale")
		}

		expect(scaled(1.5, 0)).toBe("1.5")
		expect(scaled(0, px * 0.75 * 2)).toBe("2")
		expect(scaled(0.5, px * 0.75)).toBe("1.5")
		// Never mirrored.
		expect(scaled(1, px * -0.75 * 2)).toBe("0")
	})

	it("tints a by-letter run's glyphs for a colour change (a dim after the build), and shows them as drawn after", () => {
		const drawn = (range?: { target: "para" | "char"; range: [number, number] }): ShowLayer => ({
			shape: 3,
			...(range === undefined ? {} : { range }),
			bitmap: new Bitmap(10, 10),
			x: 5,
			y: 6,
			width: 10,
			height: 10
		})
		const stage = buildStageSlide(
			document,
			{ w: 1280, h: 720 },
			[drawn(), drawn({ target: "char", range: [0, 0] })],
			layerTree(Int32Array.of(0, 1), Int32Array.of(-1, 0)),
			2
		)
		const run = stage.element.querySelector<HTMLElement>('[data-fo-show-layer="1"]')
		const glyphs = run?.querySelector<HTMLCanvasElement>(":scope > canvas.fo-show-bitmap")
		const still = { visible: true, opacity: 1, matrix: [1, 0, 0, 1, 0, 0] }

		stage.apply([{ layer: 1, ...still, dom: { textColor: 0xa0a0a0ff } }], new Float64Array(8))

		const tint = run?.querySelector<HTMLCanvasElement>(":scope > canvas.fo-show-tint")

		expect(glyphs?.style.visibility).toBe("hidden")
		expect(tint?.style.display).toBe("")
		expect([tint?.style.left, tint?.style.width]).toEqual(["5px", "10px"])
		stage.apply([{ layer: 1, ...still }], new Float64Array(8))
		expect(glyphs?.style.visibility).toBe("")
		expect(tint?.style.display).toBe("none")
	})

	it("puts a colour change on a run's glyphs only, not on what the worker drew apart under them", () => {
		const drawn = (untinted?: true): ShowLayer => ({
			shape: 3,
			range: { target: "char", range: [0, 0] },
			bitmap: new Bitmap(10, 10),
			x: 5,
			y: 6,
			width: 10,
			height: 10,
			...(untinted === undefined ? {} : { untinted })
		})
		const stage = buildStageSlide(
			document,
			{ w: 1280, h: 720 },
			[drawn(true), drawn()],
			layerTree(Int32Array.of(0, 0), Int32Array.of(-1)),
			1
		)
		const state = { layer: 0, visible: true, opacity: 1, matrix: [1, 0, 0, 1, 0, 0] }

		stage.apply([{ ...state, dom: { textColor: 0xa0a0a0ff } }], new Float64Array(4))
		expect(
			[...stage.element.querySelectorAll("canvas")].map(canvas => [canvas.className, canvas.style.visibility, canvas.style.display])
		).toEqual([
			["fo-show-bitmap", "", ""],
			["fo-show-bitmap", "hidden", ""],
			["fo-show-tint", "", ""]
		])
		stage.release()
	})

	it("takes its layers drawn at another size into its canvases, tinted copies and all, but not other layers", () => {
		const bitmaps: Bitmap[] = []
		const drawn = (size: number, range?: { target: "para" | "char"; range: [number, number] }): ShowLayer => {
			const bitmap = new Bitmap(size, size)

			bitmaps.push(bitmap)

			return { shape: 3, ...(range === undefined ? {} : { range }), bitmap, x: 5, y: 6, width: 10, height: 10 }
		}
		const layers = (size: number): ShowLayer[] => [drawn(size), drawn(size, { target: "char", range: [0, 0] })]
		const tree = layerTree(Int32Array.of(0, 1), Int32Array.of(-1, 0))
		const stage = buildStageSlide(document, { w: 1280, h: 720 }, layers(10), tree, 2)
		const canvases = (): HTMLCanvasElement[] => [...stage.element.querySelectorAll("canvas")]

		stage.apply(
			[{ layer: 1, visible: true, opacity: 1, matrix: [1, 0, 0, 1, 0, 0], dom: { textColor: 0xa0a0a0ff } }],
			new Float64Array(8)
		)

		const before = canvases()

		// A medium that hides while it does not play holds its poster at opacity 0.
		if (before[0] !== undefined) before[0].style.opacity = "0"

		expect(before.map(canvas => canvas.className)).toEqual(["fo-show-bitmap", "fo-show-bitmap", "fo-show-tint"])
		expect(stage.redraw(layers(20))).toBe(true)
		expect(canvases()).toEqual(before)
		expect(before.map(canvas => canvas.width)).toEqual([20, 20, 20])
		expect(before.map(canvas => canvas.style.visibility)).toEqual(["", "hidden", ""])
		expect(before[0]?.style.opacity).toBe("0")
		expect(stage.bytes).toBe(2 * 20 * 20 * 4)
		expect(bitmaps.every(bitmap => bitmap.closed)).toBe(true)

		expect(stage.redraw([drawn(40), drawn(40, { target: "para", range: [0, 0] })])).toBe(false)
		expect(stage.redraw([drawn(40)])).toBe(false)
		expect(before[0]?.width).toBe(20)
		stage.release()
		expect(before.map(canvas => canvas.width)).toEqual([0, 0, 0])
	})

	it("applies a frame of many tinted by-letter runs in time linear in its layers", () => {
		const count = 4000
		// Shape 3's drawing (layer 0) holding `count - 1` by-letter runs (layers 1..), each drawn once.
		const drawn = Array.from({ length: count }, (_, k): ShowLayer => ({
			shape: 3,
			...(k === 0 ? {} : { range: { target: "char", range: [k - 1, k - 1] } }),
			bitmap: new Bitmap(1, 1),
			x: 0,
			y: 0,
			width: 1,
			height: 1
		}))
		const order = Int32Array.from({ length: count }, (_, k) => k)
		const parents = Int32Array.from({ length: count }, (_, k) => (k === 0 ? -1 : 0))
		const stage = buildStageSlide(document, { w: 1280, h: 720 }, drawn, layerTree(order, parents), count)
		const boxes = new Float64Array(count * 4)
		const still = { visible: true, opacity: 1, matrix: [1, 0, 0, 1, 0, 0] }
		const dimmed = Array.from({ length: count }, (_, layer) => ({ layer, ...still, dom: { textColor: 0xa0a0a0ff } }))
		const plain = Array.from({ length: count }, (_, layer) => ({ layer, ...still }))

		// Every run tinted once (its tint then held for the slide), then frames with none tinted.
		stage.apply(dimmed, boxes)
		stage.apply(plain, boxes)

		const frames = 20
		const start = cpuMs()

		for (let frame = 0; frame < frames; frame++) stage.apply(plain, boxes)

		const perFrame = (cpuMs() - start) / frames

		expect(stage.element.querySelectorAll<HTMLCanvasElement>("canvas.fo-show-tint")).toHaveLength(count)
		expect(perFrame).toBeLessThan(budget(8))
		stage.release()
	})

	it("paints a layer's colour text in a box of the slide's size, see-through", () => {
		const paint = vi.fn(painter)
		const stage = buildStageSlide(document, { w: 1280, h: 720 }, [], layerTree(Int32Array.of(0), Int32Array.of(-1)), 1)

		stage.paintDom(renderOf(slides[0]!.ref, undefined), layer => (layer.shape.id === 3 ? 0 : -1), new Set([0]), paint, undefined)

		const background = paint.mock.calls[0]?.[0].background

		expect([background?.width, background?.height]).toEqual([1280, 720])
		expect(background?.itemCount).toBe(0)
		expect(stage.element.querySelector<HTMLElement>(".fo-show-dom > *")?.style.background).toBe("transparent")
	})
})

describe("presenter mirror", () => {
	const copyLayer = (target: HTMLElement, slide: number, index: number): HTMLElement | null =>
		[...target.querySelectorAll<HTMLElement>(".fo-show-slide-box")][slide]?.querySelector<HTMLElement>(
			`[data-fo-show-layer="${String(index)}"]`
		) ?? null

	it("copies the audience frame (build state, transition, screens) as the player writes it, sampling nothing more", async () => {
		const fade: Transition = { kind: "fade", namespace: "p", options: {}, durationMs: 500, advance: { onClick: true } }
		const show = await mount(
			new Map([
				[slides[0]!.ref, { timing: flyIn() }],
				[slides[1]!.ref, { timing: flyIn(), transition: fade }]
			])
		)

		// Slide 1's build without a copy: the samples it takes.
		let before = sampling.count

		show.key("ArrowRight")
		await settle(1500)

		const alone = sampling.count - before
		const target = document.createElement("div")

		document.body.appendChild(target)

		const mirror = show.controller.mirror?.(target, 1)

		expect(mirror).toBeDefined()
		expect(target.querySelectorAll(".fo-show-slide-box")).toHaveLength(1)
		// Click targets and the stage's own scale are not copied; the bitmaps are.
		expect(target.querySelector("button")).toBeNull()
		expect(target.querySelectorAll("canvas").length).toBe(host.querySelectorAll(".fo-show-slide-box canvas").length)

		// Slide 2 fades in: both boxes in the copy, the incoming one at the audience's opacity in the same frame.
		show.key(" ")
		await settle(100)

		const boxes = (root: ParentNode): HTMLElement[] => [...root.querySelectorAll<HTMLElement>(".fo-show-slide-box")]

		expect(boxes(target)).toHaveLength(2)
		expect(boxes(target).map(box => box.style.opacity)).toEqual(boxes(host).map(box => box.style.opacity))
		await settle(600)
		expect(boxes(target)).toHaveLength(1)
		// Before its click the fly-in shape is hidden in both.
		expect(copyLayer(target, 0, 0)?.style.visibility).toBe("hidden")

		// The same build with the copy attached: the same samples, and the copy moves with the stage.
		before = sampling.count
		show.key("ArrowRight")
		await settle(250)

		const audience = show.layerOf(0, 0)

		expect(audience?.style.transform).toMatch(/^matrix\(/u)
		expect(copyLayer(target, 0, 0)?.style.transform).toBe(audience?.style.transform)
		expect(copyLayer(target, 0, 0)?.style.visibility).toBe("")
		await settle(1250)
		expect(sampling.count - before).toBe(alone)

		// Black screen: the slide hidden in the copy as on stage.
		show.key("b")
		await settle()
		expect(target.style.visibility).toBe("hidden")
		show.key("b")
		await settle()
		expect(target.style.visibility).toBe("")

		mirror?.release()
		expect(target.childNodes).toHaveLength(0)
		target.remove()
	})

	it("drops its copy when the show goes away", async () => {
		const show = await mount(new Map())
		const target = document.createElement("div")

		show.controller.mirror?.(target, 1)
		expect(target.querySelectorAll(".fo-show-slide-box")).toHaveLength(1)
		act(() => root.render(null))
		expect(target.childNodes).toHaveLength(0)
	})
})
