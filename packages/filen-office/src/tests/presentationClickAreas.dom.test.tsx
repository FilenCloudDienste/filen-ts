// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { describe, expect, it, vi } from "vitest"
import { slideRef, type Action } from "../core/presentation/model"
import type { ClickArea, SlideLayer, SlideRender } from "../core/presentation/output"
import { SlideView, type SlidePainter } from "../react/presentation/SlideView"
import { buildStageSlide, type StageTargets } from "../react/presentation/show/stage"
import { fixtureDeck } from "./fixtures/presentation/deck"
import { fixtureSlideRender } from "./fixtures/presentation/slideRender"

// A group's layers carry the click areas of the shapes they draw: the viewer and the show place a target per area, back
// to front, each acting as its own shape.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

const SIZE = { cx: 12_192_000, cy: 6_858_000 }
const REF = slideRef(10)

function to(slide: number): Action {
	return { kind: "slide", slide: slideRef(slide) }
}

const GROUP: ClickArea = { id: 10, click: to(20), width: 400, height: 40, matrix: [1, 0, 0, 1, 100, 100], drawn: true }
const PICTURE: ClickArea = { id: 11, alt: "Home", click: to(21), width: 100, height: 40, matrix: [1, 0, 0, 1, 100, 100] }
// Turned a quarter.
const LABEL: ClickArea = { id: 12, alt: "Next", click: to(22), width: 40, height: 100, matrix: [0, 1, -1, 0, 350, 100], drawn: true }

// A group of a picture and a label (both on the label's layer), then a layer of a shape without an action.
function grouped(areas: readonly ClickArea[]): SlideRender {
	const base = fixtureSlideRender(fixtureDeck(1), 0)
	const layer = base.layers[0]

	if (layer === undefined) throw new Error("fixture")

	const { actions: _actions, ...plain } = layer
	const label: SlideLayer = {
		...plain,
		shape: { slide: REF, id: 12 },
		drawing: { ...plain.drawing, width: 400, height: 40 },
		matrix: [1, 0, 0, 1, 100, 100],
		actions: { click: to(22) },
		clicks: areas
	}

	return { ...base, ref: REF, layers: [label, { ...plain, shape: { slide: REF, id: 13 }, clicks: [] }] }
}

const PLACES = [
	["400px", "40px", "matrix(1,0,0,1,100,100)"],
	["100px", "40px", "matrix(1,0,0,1,100,100)"],
	["40px", "100px", "matrix(0,1,-1,0,350,100)"]
]

function placeOf(element: HTMLElement): string[] {
	return [element.style.width, element.style.height, element.style.transform.replace(/\s/gu, "")]
}

const paint: SlidePainter = (_render, { document }) => ({ root: document.createElement("div"), release: () => undefined })

function targetsOf(render: SlideRender, triggers: readonly number[], targets: Partial<StageTargets>): HTMLButtonElement[] {
	const stage = buildStageSlide(document, { w: 1280, h: 720 }, [], { layer: -1, children: [] }, 0)

	stage.targets(render, () => -1, new Set(triggers), {
		action: () => undefined,
		trigger: () => undefined,
		link: () => undefined,
		session: undefined,
		mediaEvents: () => ({ ended: () => undefined, bookmark: () => undefined }),
		labels: { action: (_action, layer) => layer.alt ?? "", trigger: layer => layer.alt ?? "", link: () => "" },
		...targets
	})

	return [...stage.element.querySelectorAll<HTMLButtonElement>(".fo-slide-hotspot")]
}

describe("a group's click areas", () => {
	it("are the viewer's hotspots, each named by and acting as its shape", () => {
		const action = vi.fn((_action: Action, _trigger: { readonly shape: { readonly id: number } }) => "navigated" as const)
		const host = document.createElement("div")
		const root = createRoot(host)

		act(() =>
			root.render(
				<SlideView
					render={grouped([GROUP, PICTURE, LABEL])}
					size={SIZE}
					painter={paint}
					label="s"
					actions={{ action, link: () => "ignored" }}
				/>
			)
		)

		const hotspots = [...host.querySelectorAll<HTMLButtonElement>(".fo-slide-hotspot")]

		expect(hotspots.map(placeOf)).toEqual(PLACES)
		expect(hotspots.slice(1).map(hotspot => hotspot.getAttribute("aria-label"))).toEqual(["Home", "Next"])

		for (const hotspot of hotspots) act(() => hotspot.click())

		expect(action.mock.calls.map(([clicked, trigger]) => [clicked, trigger.shape.id])).toEqual([
			[to(20), 10],
			[to(21), 11],
			[to(22), 12]
		])
		act(() => root.unmount())
	})

	it("are the one a Mod+click in the editor falls on", () => {
		const action = vi.fn((_action: Action, _trigger: { readonly shape: { readonly id: number } }) => "navigated" as const)
		const host = document.createElement("div")
		const root = createRoot(host)

		act(() =>
			root.render(
				<SlideView
					render={grouped([GROUP, PICTURE, LABEL])}
					size={SIZE}
					painter={paint}
					label="s"
					mode="edit"
					actions={{ action, link: () => "ignored" }}
				/>
			)
		)

		const [whole, picture] = host.querySelectorAll(".fo-slide-hotspot")

		Reflect.set(document, "elementsFromPoint", () => [picture, whole])
		act(() => {
			host.querySelector(".fo-slide-frame")?.dispatchEvent(
				new MouseEvent("click", { bubbles: true, button: 0, detail: 1, ctrlKey: true, metaKey: true })
			)
		})
		Reflect.deleteProperty(document, "elementsFromPoint")
		expect(action.mock.calls.map(([clicked, trigger]) => [clicked, trigger.shape.id])).toEqual([[to(21), 11]])
		act(() => root.unmount())
	})

	it("are the show's targets", () => {
		const action = vi.fn<StageTargets["action"]>()
		const targets = targetsOf(grouped([GROUP, PICTURE, LABEL]), [], { action })

		expect(targets.map(placeOf)).toEqual(PLACES)
		expect(targets.map(target => target.getAttribute("aria-label"))).toEqual(["", "Home", "Next"])

		for (const target of targets) target.click()

		expect(action.mock.calls.map(([clicked, layer]) => [clicked, layer.shape.id])).toEqual([
			[to(20), 10],
			[to(21), 11],
			[to(22), 12]
		])
	})

	it("start animations over the member that triggers them, or over the whole group", () => {
		const trigger = vi.fn()
		const { click: _whole, ...whole } = GROUP
		const { click: _member, ...member } = PICTURE
		const [over] = targetsOf(grouped([GROUP, member]), [11], { trigger }).slice(1)

		if (over === undefined) throw new Error("no target")

		expect(placeOf(over)).toEqual(PLACES[1])
		over.click()
		expect(trigger).toHaveBeenLastCalledWith(11)

		const [group, ...rest] = targetsOf(grouped([whole]), [10], { trigger })

		if (group === undefined) throw new Error("no target")

		expect(rest).toEqual([])
		expect(placeOf(group)).toEqual(PLACES[0])
		group.click()
		expect(trigger).toHaveBeenLastCalledWith(10)
	})

	it("lie under what later shapes take in a layer of their own, inside the group's or beside it", () => {
		const { layers, ...slide } = grouped([GROUP, PICTURE, LABEL])
		const [label] = layers

		if (label?.text === undefined) throw new Error("fixture")

		const { page } = label.text
		const text = {
			...label.text,
			links: [{ kind: "external", href: "https://example.com", tooltip: undefined } as const],
			page: { ...page, linkCount: 1, linkInts: Int32Array.of(page.lineInts[5] ?? 0, 0, 3, 0) }
		}
		const render = { ...slide, layers: [{ ...label, text }] }

		// A member in a layer of its own at the slide's root; then in one inside the group's own layer.
		for (const inside of [false, true]) {
			const member = { layer: 1, children: [] }
			const stage = buildStageSlide(
				document,
				{ w: 1280, h: 720 },
				[],
				{ layer: -1, children: inside ? [{ layer: 0, children: [member] }] : [member] },
				2
			)

			stage.targets(render, layer => (layer.shape.id === 12 ? 1 : inside ? 0 : -1), new Set(), {
				action: () => undefined,
				trigger: () => undefined,
				link: () => undefined,
				session: undefined,
				mediaEvents: () => ({ ended: () => undefined, bookmark: () => undefined }),
				labels: { action: (_action, layer) => String(layer.shape.id), trigger: () => "", link: () => "text" }
			})

			const own = stage.layers[1]?.[0]
			const targets = [...stage.element.querySelectorAll(".fo-slide-hotspot")]

			expect(targets.map(target => [target.getAttribute("aria-label"), own?.contains(target)])).toEqual([
				["10", false],
				["11", false],
				["12", true],
				["text", true]
			])
		}
	})
})
