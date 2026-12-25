import { describe, expect, it } from "vitest"
import type { Behavior, BehaviorCommon, LayerState, TimegraphInstance } from "../core/anim/model"
import { compile, instantiate } from "../core/anim/timegraph"
import { PresentationError } from "../core/presentation/model"
import { BUDGETS, TimingBuilder, animatedSlide, layersOf, shape } from "./animFixtures"

// Event-log driven tests of the timegraph: each fires a sequence of events at slide times and samples the layers.

const SHAPES = [shape(2, 0, 0), shape(3, 1905000, 0), shape(4, 3810000, 0), shape(5, 0, 1905000), shape(9, 5715000, 1905000)]
const LAYERS = layersOf([2, 3, 4, 5, 9])

function layer(states: readonly LayerState[], index: number): LayerState {
	const state = states.find(entry => entry.layer === index)

	if (state === undefined) throw new Error(`layer ${String(index)} not sampled`)

	return state
}

function rotation(state: LayerState): number {
	const [a = 1, b = 0] = state.matrix

	return (Math.atan2(b, a) * 180) / Math.PI
}

function started(build: (b: TimingBuilder) => ReturnType<TimingBuilder["root"]>): TimegraphInstance {
	const b = new TimingBuilder()
	const instance = instantiate(compile(animatedSlide(build(b), SHAPES), LAYERS, BUDGETS))

	instance.fire({ kind: "slideBegin" }, 0)

	return instance
}

describe("the timegraph", () => {
	it("hides a shape before its entrance and plays click groups with their after-effects", () => {
		const t = started(b =>
			b.root([
				b.mainSeq([
					b.click([
						[0, [b.flyIn(4, "clickEffect")]],
						[500, [b.spin(2, "afterEffect")]]
					])
				])
			])
		)

		expect(layer(t.sample(0), 2).visible).toBe(false)
		t.fire({ kind: "next" }, 1000)
		expect(t.snapshot().step).toBe(1)

		const mid = layer(t.sample(1250), 2)

		expect(mid.visible).toBe(true)
		// Half way up from below the slide: ppt_y from 1 + h/2 to y.
		expect(mid.matrix[5]).toBeGreaterThan(0)
		expect(layer(t.sample(1500), 2).matrix[5]).toBeCloseTo(0, 6)
		// The spin begins after the fly-in: 2000 ms after 1500.
		expect(rotation(layer(t.sample(1500), 0))).toBeCloseTo(0, 6)
		expect(rotation(layer(t.sample(2000), 0))).toBeCloseTo(90, 4)
		expect(t.nextActivation()).toBe(1001)
	})

	it("answers the next begin or end after a sampled time, and none once everything has ended", () => {
		const t = started(b =>
			b.root([
				b.mainSeq([
					b.click([
						[0, [b.flyIn(4, "clickEffect")]],
						[500, [b.spin(2, "afterEffect")]]
					])
				])
			])
		)

		t.fire({ kind: "next" }, 1000)

		// From the click's time: the fly-in under way. Sampled past the fly-in's end (1500): the spin's end (it runs
		// 1500–3500); past that, nothing is left to wait for.
		expect(t.nextActivation()).toBe(1001)
		expect(t.nextActivation(1600)).toBe(3500)
		expect(t.nextActivation(10_000)).toBeUndefined()
	})

	it("seeks a running step to its end on next when nextAc is seek, spending the click", () => {
		const t = started(b =>
			b.root([b.mainSeq([b.click([[0, [b.spin(2, "clickEffect", 2000)]]]), b.click([[0, [b.flyIn(4, "clickEffect")]]])])])
		)

		t.fire({ kind: "next" }, 0)
		expect(rotation(layer(t.sample(500), 0))).toBeCloseTo(90, 4)
		t.fire({ kind: "next" }, 500)
		// At its end state at once; the second step has not begun.
		expect(rotation(layer(t.sample(500), 0)) % 360).toBeCloseTo(0, 4)
		expect(t.snapshot().step).toBe(1)
		expect(layer(t.sample(600), 2).visible).toBe(false)
		t.fire({ kind: "next" }, 700)
		expect(t.snapshot().step).toBe(2)
		expect(layer(t.sample(701), 2).visible).toBe(true)
	})

	it("ends an until-next-click emphasis with the click that begins the next step", () => {
		const t = started(b =>
			b.root([
				b.mainSeq([
					b.click([
						[
							0,
							[
								b.spin(2, "clickEffect", 1000, {
									repeatCount: "indefinite",
									endCondLst: [{ evt: "onNext", delay: 0, tgtEl: { kind: "slide" } }]
								})
							]
						]
					]),
					b.click([[0, [b.flyIn(4, "clickEffect")]]])
				])
			])
		)

		t.fire({ kind: "next" }, 0)
		expect(rotation(layer(t.sample(2250), 0))).toBeCloseTo(90, 4)
		t.fire({ kind: "next" }, 2250)
		expect(t.snapshot().step).toBe(2)
		expect(layer(t.sample(2260), 2).visible).toBe(true)
	})

	it("plays a trigger fired mid-step beside the main sequence, which keeps running", () => {
		const t = started(b =>
			b.root([b.mainSeq([b.click([[0, [b.spin(2, "clickEffect", 2000)]]])]), b.interactive(9, [b.spin(5, "clickEffect", 1000)])])
		)
		const graph = compile(animatedSlide(new TimingBuilder().root([new TimingBuilder().interactive(9, [])]), SHAPES), LAYERS, BUDGETS)

		expect(graph.interactive).toEqual([{ trigger: { slide: 1, id: 9 }, seq: 0 }])
		t.fire({ kind: "next" }, 0)
		t.fire({ kind: "click", shape: 9 }, 500)
		// Both run: the main step at 750 ms of 2000, the trigger at 250 of 1000.
		expect(rotation(layer(t.sample(750), 0))).toBeCloseTo(135, 4)
		expect(rotation(layer(t.sample(750), 3))).toBeCloseTo(90, 4)
		expect(t.snapshot().step).toBe(1)
	})

	it("does not restart a whenNotActive node clicked while it plays, and restarts it once it has ended", () => {
		const t = started(b => {
			const effect = b.spin(5, "clickEffect", 1000)

			effect.ctn.restart = "whenNotActive"
			effect.ctn.stCondLst.splice(0, 1, { evt: "onClick", delay: 0, tgtEl: { kind: "shape", shape: 9 } })

			return b.root([b.mainSeq([]), effect])
		})

		t.fire({ kind: "click", shape: 9 }, 0)
		t.fire({ kind: "click", shape: 9 }, 500)
		expect(rotation(layer(t.sample(750), 3))).toBeCloseTo(-90, 4)
		t.fire({ kind: "click", shape: 9 }, 2000)
		expect(rotation(layer(t.sample(2250), 3))).toBeCloseTo(90, 4)
	})

	it("begins an effect on a media bookmark", () => {
		const t = started(b => {
			const effect = b.flyIn(4, "clickEffect")

			effect.ctn.stCondLst.splice(0, 1, { evt: "onMediaBookmark", delay: 0, tgtEl: { kind: "shape", shape: 5 }, bookmark: "chorus" })

			return b.root([b.mainSeq([]), effect])
		})

		t.fire({ kind: "mediaBookmark", shape: 5, bookmark: "verse" }, 100)
		expect(layer(t.sample(200), 2).visible).toBe(false)
		t.fire({ kind: "mediaBookmark", shape: 5, bookmark: "chorus" }, 300)
		expect(layer(t.sample(301), 2).visible).toBe(true)
	})

	it("restores the boundary state on previous, across a step whose effect has fill remove", () => {
		const t = started(b =>
			b.root([
				b.mainSeq([
					b.click([[0, [b.flyIn(4, "clickEffect")]]]),
					b.click([[0, [b.spin(2, "clickEffect", 1000, { fill: "remove" }), b.fadeOut(4, "withEffect")]]])
				])
			])
		)

		t.fire({ kind: "next" }, 0)
		const boundary = t.snapshot()
		const atBoundary = t.sample(2000)

		t.fire({ kind: "next" }, 2000)
		expect(layer(t.sample(3000), 2).visible).toBe(false)
		expect(rotation(layer(t.sample(2500), 0))).toBeCloseTo(180, 4)
		t.fire({ kind: "prev" }, 3000)
		expect(t.snapshot().step).toBe(1)
		expect(t.sample(3000)).toEqual(atBoundary)

		// The player's path: restore the boundary snapshot taken when the step began.
		t.fire({ kind: "next" }, 4000)
		t.restore(boundary)
		expect(t.sample(5000)).toEqual(atBoundary)
		expect(t.snapshot().step).toBe(1)
	})

	it("restores a snapshot whose log grew after it was taken", () => {
		const t = started(b =>
			b.root([
				b.mainSeq([
					b.click([[0, [b.flyIn(4, "clickEffect")]]]),
					b.click([[0, [b.spin(2, "clickEffect", 1000)]]]),
					b.click([[0, [b.fadeOut(4, "clickEffect")]]])
				])
			])
		)

		t.fire({ kind: "next" }, 0)
		const boundary = t.snapshot()
		const atBoundary = t.sample(2000)

		// Both events append to the log the snapshot was taken from; its state still holds only the events before it.
		t.fire({ kind: "next" }, 2000)
		t.fire({ kind: "next" }, 4000)
		expect(t.snapshot().step).toBe(3)
		t.restore(boundary)
		expect(t.snapshot().step).toBe(1)
		expect(t.sample(6000)).toEqual(atBoundary)
		// Read twice, the state is the same bytes.
		expect(boundary.state).toBe(boundary.state)
	})

	it("samples each frame afresh: nothing of an earlier frame carries into a later one", () => {
		const build = (b: TimingBuilder): ReturnType<TimingBuilder["root"]> =>
			b.root([
				b.mainSeq([
					b.click([[0, [b.flyIn(4, "clickEffect")]]]),
					b.click([[0, [b.spin(2, "clickEffect", 1000), b.fadeOut(4, "withEffect")]]])
				])
			])
		const played = (): TimegraphInstance => {
			const t = started(build)

			t.fire({ kind: "next" }, 0)
			t.fire({ kind: "next" }, 2000)

			return t
		}
		const t = played()
		const times = [2500, 0, 3500, 1000, 2200, 0]
		const frames = times.map(at => t.sample(at))

		times.forEach((at, k) => expect(frames[k]).toEqual(played().sample(at)))
	})

	it("counts main-sequence steps and reports the slide done past the last one", () => {
		const b = new TimingBuilder()
		const first = b.click([[0, [b.flyIn(4, "clickEffect")]]])
		const main = b.mainSeq([first, b.click([[0, [b.spin(2, "clickEffect")]]])])

		// "With previous" as the first effect: the group begins with the main sequence.
		first.ctn.stCondLst.push({ evt: "onBegin", delay: 0, tn: main.ctn.id })

		const tree = b.root([main])
		const graph = compile(animatedSlide(tree, SHAPES), LAYERS, BUDGETS)
		const t = instantiate(graph)

		expect(graph.mainSteps).toBe(1)
		t.fire({ kind: "slideBegin" }, 0)
		// The first group begins with the main sequence.
		expect(layer(t.sample(10), 2).visible).toBe(true)
		t.fire({ kind: "next" }, 1000)
		t.fire({ kind: "next" }, 4000)
		expect(t.snapshot().step).toBe(2)
	})

	it("warps a behaviour's simple time through its tmFilter and ignores a malformed one", () => {
		// A half turn over 2000 ms under the Bounce entrance's ppt_x filter as PowerPoint writes it.
		const turn = (b: TimingBuilder, tmFilter: string, extra: Partial<Parameters<TimingBuilder["ctn"]>[0]> = {}) =>
			b.root([
				b.mainSeq([
					b.click([
						[
							0,
							[
								b.effect(2, { presetID: 8, presetClass: "emph", presetSubtype: 0, nodeType: "clickEffect" }, 0, [
									b.behavior(
										{
											type: "animRot",
											common: { target: { kind: "shape", shape: 2 }, attrNames: ["r"] },
											by: 10800000
										},
										{ dur: 2000, tmFilter, ...extra }
									)
								])
							]
						]
					])
				])
			])
		const bounce = "0,0; 0.14,0.36; 0.43,0.73; 0.71,0.91; 1.0,1.0"
		const t = started(b => turn(b, bounce))

		t.fire({ kind: "next" }, 1000)

		// At each breakpoint t the rotation is t' of the half turn; between them it is linear.
		for (const [at, filtered] of [
			[0.14, 0.36],
			[0.43, 0.73],
			[0.71, 0.91]
		] as const) {
			expect(rotation(layer(t.sample(1000 + at * 2000), 0))).toBeCloseTo(filtered * 180, 4)
		}

		expect(rotation(layer(t.sample(1000 + 0.07 * 2000), 0))).toBeCloseTo(0.18 * 180, 4)

		// The filter warps the eased time: accel 50% puts u = 0.5 at eased 1/3, filtered by the 0.14..0.43 segment.
		const eased = started(b => turn(b, bounce, { accel: 50000 }))

		eased.fire({ kind: "next" }, 1000)

		const third = 1 / 3

		expect(rotation(layer(eased.sample(2000), 0))).toBeCloseTo((0.36 + ((0.73 - 0.36) * (third - 0.14)) / (0.43 - 0.14)) * 180, 4)

		// Descending t, a value past 1 and a single pair play linear time.
		for (const malformed of ["0,0; 0.5,0.9; 0.4,1", "0,0; 0.5,1.2; 1,1", "0,0", "0,0; x,1; 1,1"]) {
			const linear = started(b => turn(b, malformed))

			linear.fire({ kind: "next" }, 1000)
			expect(rotation(layer(linear.sample(1500), 0))).toBeCloseTo(45, 4)
		}
	})

	it("refuses a tree past the node budget and depth", () => {
		const b = new TimingBuilder()
		const tree = b.root([b.mainSeq([b.click([[0, [b.flyIn(4, "clickEffect")]]])])])

		expect(() => compile(animatedSlide(tree, SHAPES), LAYERS, { ...BUDGETS, nodesPerSlide: 5 })).toThrow(PresentationError)
		expect(() => compile(animatedSlide(tree, SHAPES), LAYERS, { ...BUDGETS, depth: 3 })).toThrow(/deeper/u)
	})
})

describe("an anim given by from, to or by", () => {
	type Anim = Extract<Behavior, { type: "anim" }>

	// Layer 2 (shape 4, x 400..600 and y 0..100 of a 960 by 720 slide) at `at` ms, half way through, and at the end of the
	// anim.
	function played(attribute: string, values: Partial<Anim>, additive?: BehaviorCommon["additive"], at = 500): [LayerState, LayerState] {
		const t = started(b =>
			b.root([
				b.mainSeq([
					b.click([
						[
							0,
							[
								b.effect(4, { presetClass: "emph", nodeType: "clickEffect" }, 0, [
									b.behavior(
										{
											type: "anim",
											common: {
												target: { kind: "shape", shape: 4 },
												attrNames: [attribute],
												...(additive === undefined ? {} : { additive })
											},
											calcmode: "lin",
											valueType: "num",
											tavLst: [],
											...values
										},
										{ dur: 1000 }
									)
								])
							]
						]
					])
				])
			])
		)

		t.fire({ kind: "next" }, 0)

		return [layer(t.sample(at), 2), layer(t.sample(1000), 2)]
	}

	const dx = (states: readonly LayerState[]): number[] => states.map(state => Math.round((state.matrix[4] ?? 0) * 1000) / 1000)

	it("moves between its ends, numbers or formulas, from the layer's own place when it names no start", () => {
		expect(dx(played("ppt_x", { from: "(-#ppt_w/2)", to: "(#ppt_x)" }))).toEqual([-300, 0])
		expect(dx(played("ppt_x", { to: "1" }))).toEqual([230, 460])
		expect(dx(played("ppt_x", { from: "0", by: "0.5" }))).toEqual([-260, -20])
		// Nothing to go to.
		expect(dx(played("ppt_x", { from: "0" }))).toEqual([0, 0])
	})

	it("adds by to its start once, additive or not", () => {
		for (const additive of [undefined, "base", "sum"] as const) {
			expect(dx(played("ppt_x", { by: "(#ppt_w*0.5)" }, additive))).toEqual([50, 100])
			expect(played("ppt_w", { by: "(#ppt_w)" }, additive).map(state => state.matrix[0])).toEqual([1.5, 2])
			expect(played("style.rotation", { by: "90" }, additive).map(state => Math.round(rotation(state)))).toEqual([45, 90])
		}

		expect(played("style.opacity", { by: "-0.5" }).map(state => state.opacity)).toEqual([0.75, 0.5])
		expect(played("style.opacity", { to: "0" }).map(state => state.opacity)).toEqual([0.5, 0])
	})

	it("holds a discrete anim's end from its begin, or from half way when it has a start", () => {
		const states = (values: Partial<Anim>, attribute = "ppt_x"): [LayerState, LayerState] =>
			played(attribute, { calcmode: "discrete", ...values }, undefined, 499)

		expect(dx(states({ to: "1" }))).toEqual([460, 460])
		expect(states({ to: "0.5" }, "style.opacity").map(state => state.opacity)).toEqual([0.5, 0.5])
		expect(states({ to: "24pt" }, "style.fontSize").map(state => state.fontSize)).toEqual([
			{ scale: 0, points: 24 },
			{ scale: 0, points: 24 }
		])
		expect(dx(states({ by: "(#ppt_w*0.5)" }))).toEqual([0, 100])
		expect(dx(states({ from: "0", to: "1" }))).toEqual([-500, 460])
		expect(dx(played("ppt_x", { calcmode: "discrete", by: "(#ppt_w*0.5)" }))).toEqual([100, 100])
	})

	it("takes a blank start, end or offset as not given", () => {
		expect(dx(played("ppt_x", { from: "", to: " ", by: "" }))).toEqual([0, 0])
		expect(dx(played("ppt_x", { from: "", to: "1" }))).toEqual([230, 460])
		expect(dx(played("ppt_x", { to: "", by: "(#ppt_w*0.5)" }))).toEqual([50, 100])
	})

	it("plays the value list instead when it has one", () => {
		const tavLst = [
			{ tm: 0, val: "#ppt_x" },
			{ tm: 100000, val: "#ppt_x+0.25" }
		]

		expect(dx(played("ppt_x", { tavLst, from: "0", to: "0" }))).toEqual([120, 240])
	})

	it("sizes text by a factor of its own size, or to a size in points", () => {
		const sizes = (values: Partial<Anim>): (LayerState["fontSize"] | undefined)[] =>
			played("style.fontSize", values).map(state => state.fontSize)

		for (const values of [
			{ to: "1.5" },
			{ by: "0.5" },
			{
				tavLst: [
					{ tm: 0, val: "1" },
					{ tm: 100000, val: 1.5 }
				]
			}
		])
			expect(sizes(values)).toEqual([
				{ scale: 1.25, points: 0 },
				{ scale: 1.5, points: 0 }
			])

		expect(sizes({ to: "24pt" })).toEqual([
			{ scale: 0.5, points: 12 },
			{ scale: 0, points: 24 }
		])
		expect(sizes({ from: "18pt", to: "24pt" })).toEqual([
			{ scale: 0, points: 21 },
			{ scale: 0, points: 24 }
		])
		expect(sizes({ by: "6pt" })).toEqual([
			{ scale: 1, points: 3 },
			{ scale: 1, points: 6 }
		])
		expect(sizes({ by: "-10pt" })).toEqual([
			{ scale: 1, points: -5 },
			{ scale: 1, points: -10 }
		])
		expect(sizes({ from: "18pt", by: "6pt" })).toEqual([
			{ scale: 0, points: 21 },
			{ scale: 0, points: 24 }
		])
		expect(sizes({ from: "18pt", by: "0.5" })).toEqual([
			{ scale: 0.25, points: 18 },
			{ scale: 0.5, points: 18 }
		])
	})
})
