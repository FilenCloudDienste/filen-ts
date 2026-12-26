import { describe, expect, it } from "vitest"
import type { Behavior, CommonTimeNode, LayerState, TimeNode, TimegraphInstance } from "../core/anim/model"
import { compile, instantiate } from "../core/anim/timegraph"
import { readTiming } from "../core/pptx/read/timing"
import { PartReader } from "../core/pptx/read/xml"
import type { ColorModel } from "../core/presentation/model"
import { encodeUtf8, parseXml } from "../core/xml/index"
import { BUDGETS, TimingBuilder, animatedSlide, layersOf, shape } from "./animFixtures"

// What a layer shows when several behaviours name one channel of it (its medium, a colour, its text style, whether it is
// shown): the one begun last, however a click cut its step short; and what a click that only finishes a step leaves alone.

const SHAPES = [2, 3, 4]

function play(b: TimingBuilder, children: readonly TimeNode[]): TimegraphInstance {
	const t = instantiate(
		compile(
			animatedSlide(
				b.root(children),
				SHAPES.map(id => shape(id))
			),
			layersOf(SHAPES),
			BUDGETS
		)
	)

	t.fire({ kind: "slideBegin" }, 0)

	return t
}

function stateOf(t: TimegraphInstance, id: number, at: number): LayerState {
	const state = t.sample(at).find(entry => entry.layer === SHAPES.indexOf(id))

	if (state === undefined) throw new Error("no layer state")

	return state
}

function effect(b: TimingBuilder, behaviors: TimeNode[], nodeType: CommonTimeNode["nodeType"] = "clickEffect", delay = 0): TimeNode {
	return b.effect(4, { nodeType }, delay, behaviors)
}

// A media command on shape 4, as PowerPoint writes one: playFrom lasts the medium's length.
function command(b: TimingBuilder, cmd: string, dur = 1, delay = 0): TimeNode {
	return effect(b, [
		b.behavior(
			{ type: "cmd", common: { target: { kind: "shape", shape: 4 }, attrNames: [] }, cmdType: "call", cmd },
			{ dur, stCondLst: [{ delay }] }
		)
	])
}

function setTo(b: TimingBuilder, id: number, attribute: string, to: string | ColorModel, delay = 0): TimeNode {
	return b.behavior(
		{ type: "set", common: { target: { kind: "shape", shape: id }, attrNames: [attribute] }, to },
		{ dur: 1, stCondLst: [{ delay }] }
	)
}

// The commands a player sends that skips one equal to the last.
function sender(t: TimegraphInstance): (at: number) => string | undefined {
	let last: string | undefined

	return at => {
		const media = stateOf(t, 4, at).media
		const key = media === undefined ? undefined : JSON.stringify(media)

		if (key === undefined || key === last) return undefined

		last = key

		return media?.command
	}
}

describe("a keyframe's formula", () => {
	const formulaAnim = (id: number, attribute: string, fmla: string): string =>
		`<p:anim calcmode="lin" valueType="num"><p:cBhvr additive="base"><p:cTn id="${String(id)}" dur="1000" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn>` +
		`<p:tgtEl><p:spTgt spid="2"/></p:tgtEl><p:attrNameLst><p:attrName>${attribute}</p:attrName></p:attrNameLst></p:cBhvr>` +
		`<p:tavLst><p:tav tm="0" fmla="${fmla}"><p:val><p:fltVal val="0"/></p:val></p:tav><p:tav tm="100000"><p:val><p:fltVal val="1"/></p:val></p:tav></p:tavLst></p:anim>`
	const read = (behaviors: string): TimegraphInstance => {
		const xml =
			'<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>' +
			`<p:par><p:cTn id="2" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>${behaviors}</p:childTnLst></p:cTn></p:par>` +
			"</p:childTnLst></p:cTn></p:par></p:tnLst></p:timing></p:sld>"
		const document = parseXml(encodeUtf8(xml))
		const timing = readTiming(
			{ reader: new PartReader(document), part: "ppt/slides/slide1.xml", epoch: 0, budgets: BUDGETS },
			document.documentElement()
		)

		if (timing === undefined) throw new Error("no timing")

		const t = instantiate(compile(animatedSlide(timing, [shape(2, 1905000, 1905000)]), layersOf([2]), BUDGETS))

		t.fire({ kind: "slideBegin" }, 0)

		return t
	}

	it("holds for the keyframes after it: Swivel ends at the shape's own width", () => {
		const t = read(formulaAnim(3, "ppt_w", "#ppt_w*sin(2.5*pi*$)"))

		expect(t.sample(200)[0]?.matrix[0]).toBeCloseTo(Math.sin(2.5 * Math.PI * 0.2), 6)

		for (const at of [1000, 5000]) expect(t.sample(at)[0]?.matrix[0]).toBeCloseTo(1, 6)
	})

	it("holds for the keyframes after it: Spiral In ends at the shape's own place", () => {
		const t = read(
			formulaAnim(3, "ppt_x", "#ppt_x+(cos(-2*pi*(1-$))*-#ppt_x-sin(-2*pi*(1-$))*(1-#ppt_y))*(1-$)") +
				formulaAnim(4, "ppt_y", "#ppt_y+(sin(-2*pi*(1-$))*-#ppt_x+cos(-2*pi*(1-$))*(1-#ppt_y))*(1-$)")
		)

		expect(Math.abs(t.sample(0)[0]?.matrix[4] ?? 0)).toBeGreaterThan(100)

		for (const at of [1000, 5000]) {
			expect(t.sample(at)[0]?.matrix[4]).toBeCloseTo(0, 6)
			expect(t.sample(at)[0]?.matrix[5]).toBeCloseTo(0, 6)
		}
	})
})

describe("a click that only finishes the running step", () => {
	const hiding = (b: TimingBuilder, id: number, nodeType: "clickEffect" | "afterEffect", delay = 0): TimeNode => {
		const fade = b.effect(id, { presetID: 10, presetClass: "entr", nodeType }, delay, [
			setTo(b, id, "style.visibility", "visible"),
			b.behavior(
				{ type: "animEffect", common: { target: { kind: "shape", shape: id }, attrNames: [] }, transition: "in", filter: "fade" },
				{ dur: 500 }
			)
		])

		fade.ctn.subTnLst = [
			b.behavior(
				{ type: "set", common: { target: { kind: "shape", shape: id }, attrNames: ["style.visibility"] }, to: "hidden" },
				{ dur: 1, masterRel: "nextClick", stCondLst: [{ delay: 0 }] }
			)
		]

		return fade
	}
	const shown = (t: TimegraphInstance, at: number): boolean[] =>
		SHAPES.map(id => t.sample(at).find(entry => entry.layer === SHAPES.indexOf(id))?.visible ?? true)
	const next = (t: TimegraphInstance, ...at: number[]): void => {
		for (const time of at) t.fire({ kind: "next" }, time)
	}

	it("leaves the effects that hide on the next click shown until the click that begins the next step", () => {
		const b = new TimingBuilder()
		const t = play(b, [
			b.mainSeq([
				b.click([
					[0, [hiding(b, 2, "clickEffect")]],
					[500, [hiding(b, 3, "afterEffect")]]
				]),
				b.click([[0, [effect(b, [setTo(b, 4, "style.visibility", "visible")])]]])
			])
		])

		next(t, 1000, 1300)
		expect(t.snapshot().step).toBe(1)
		expect(shown(t, 1300)).toEqual([true, true, false])
		expect(shown(t, 2999)).toEqual([true, true, false])

		next(t, 3000)
		expect(t.snapshot().step).toBe(2)

		for (const at of [3000, 60_000]) expect(shown(t, at)).toEqual([false, false, true])

		t.fire({ kind: "prev" }, 61_000)
		expect(t.snapshot().step).toBe(1)
		expect(shown(t, 61_000)).toEqual([true, true, false])

		next(t, 62_000)
		expect(shown(t, 62_000)).toEqual([false, false, true])
	})

	it("leaves a single effect shown too, and a click past it or past the last step hides it", () => {
		const b = new TimingBuilder()
		const t = play(b, [b.mainSeq([b.click([[0, [hiding(b, 2, "clickEffect")]]])])])

		next(t, 1000, 1300)
		expect(shown(t, 2000)[0]).toBe(true)
		next(t, 3000)
		expect(shown(t, 3000)[0]).toBe(false)

		const own = new TimingBuilder()
		// No main sequence: every click is one.
		const free = play(own, [hiding(own, 2, "clickEffect")])

		next(free, 100)
		expect(shown(free, 100)[0]).toBe(false)
	})

	it("hides on a click that ends the running step's repeating effect and begins the next one", () => {
		const b = new TimingBuilder()
		const spin = b.effect(4, { nodeType: "withEffect", endCondLst: [{ evt: "onNext", delay: 0, tgtEl: { kind: "slide" } }] }, 0, [
			b.behavior({ type: "animRot", common: { target: { kind: "shape", shape: 4 }, attrNames: ["r"] }, by: 21600000 }, { dur: 9000 })
		])
		const t = play(b, [
			b.mainSeq([
				b.click([[0, [hiding(b, 2, "clickEffect"), spin]]]),
				b.click([[0, [effect(b, [setTo(b, 3, "style.visibility", "visible")])]]])
			])
		])

		next(t, 1000, 3000)
		expect(t.snapshot().step).toBe(2)
		expect(shown(t, 3000).slice(0, 2)).toEqual([false, true])
	})

	it("finishes a triggered sequence without losing what its effects do on the next click", () => {
		const b = new TimingBuilder()
		const t = play(b, [
			b.mainSeq([b.click([[0, [effect(b, [setTo(b, 4, "style.visibility", "visible")])]]])]),
			b.interactive(4, [hiding(b, 2, "clickEffect"), hiding(b, 3, "afterEffect", 500)])
		])

		t.fire({ kind: "click", shape: 4 }, 1000)
		t.fire({ kind: "click", shape: 4 }, 1300)
		expect(shown(t, 1300).slice(0, 2)).toEqual([true, true])
		next(t, 3000)
		expect(shown(t, 3000)).toEqual([false, false, true])
	})

	it("keeps an entrance it finishes over the exit of an earlier step", () => {
		const b = new TimingBuilder()
		const t = play(b, [
			b.mainSeq([
				b.click([[0, [b.fadeOut(2, "clickEffect", 500)]]]),
				b.click([
					[
						0,
						[
							b.flyIn(2, "clickEffect", 5000),
							effect(b, [
								setTo(b, 3, "style.fontWeight", "bold"),
								setTo(b, 3, "style.fontWeight", "normal", 4000),
								setTo(b, 3, "style.fontWeight", "bold", 3000)
							])
						]
					]
				]),
				b.click([[0, [b.fadeOut(2, "clickEffect", 500), effect(b, [setTo(b, 3, "style.fontWeight", "bold")])]]])
			])
		])

		next(t, 1000, 2000, 2500)
		expect(t.snapshot().step).toBe(2)
		expect(stateOf(t, 2, 2500).visible).toBe(true)
		expect(stateOf(t, 2, 2500).matrix[5]).toBeCloseTo(0, 6)
		// Within the step the order stays: the one begun last holds.
		expect(stateOf(t, 3, 2500).dom?.fontWeight).toBe(400)
		next(t, 3000)
		expect(stateOf(t, 3, 3000).dom?.fontWeight).toBe(700)
		expect(stateOf(t, 2, 4000).visible).toBe(false)
	})
})

describe("what begins with the click that finishes a step", () => {
	const shownAt = (t: TimegraphInstance, at: number): boolean | undefined => stateOf(t, 2, at).visible
	const next = (t: TimegraphInstance, ...at: number[]): void => {
		for (const time of at) t.fire({ kind: "next" }, time)
	}

	it("holds over that step: a listener of its end", () => {
		for (const [first, second] of [
			[1000, 1500],
			// The end moves by a difference that does not add up to the click's time exactly.
			[1000.1, 1300.7]
		] as const) {
			const b = new TimingBuilder()
			const step = b.click([[0, [b.fadeOut(2, "clickEffect", 2000)]]])
			const show = b.behavior(
				{ type: "set", common: { target: { kind: "shape", shape: 2 }, attrNames: ["style.visibility"] }, to: "visible" },
				{ dur: 1, stCondLst: [{ evt: "onEnd", delay: 0, tn: step.ctn.id }] }
			)
			const t = play(b, [b.mainSeq([step]), show])

			next(t, first, second)

			for (const at of [second, second + 1, 60_000]) expect(shownAt(t, at)).toBe(true)
		}
	})

	it("holds over that step: the steps of further clicks at the same time", () => {
		const b = new TimingBuilder()
		const t = play(b, [
			b.mainSeq([
				b.click([[0, [b.fadeOut(2, "clickEffect", 2000)]]]),
				b.click([[0, [b.flyIn(2, "clickEffect", 500)]]]),
				b.click([[0, [b.fadeOut(2, "clickEffect", 2000)]]])
			])
		])

		next(t, 1000, 1500, 1500)
		expect(t.snapshot().step).toBe(2)
		expect(shownAt(t, 1500)).toBe(true)
		expect(shownAt(t, 3000)).toBe(true)
		// The fly-in finished and the last step begun, then finished too.
		next(t, 3000, 3000)
		expect(t.snapshot().step).toBe(3)
		expect(shownAt(t, 6000)).toBe(false)

		const again = new TimingBuilder()
		const u = play(again, [
			again.mainSeq([
				again.click([[0, [again.fadeOut(2, "clickEffect", 2000)]]]),
				again.click([[0, [again.flyIn(2, "clickEffect", 500)]]]),
				again.click([[0, [again.fadeOut(2, "clickEffect", 2000)]]])
			])
		])

		next(u, 1000, 1500, 1500, 1500)
		expect(u.snapshot().step).toBe(2)
		expect(shownAt(u, 1500)).toBe(true)
		next(u, 1500, 1500)
		expect(u.snapshot().step).toBe(3)
		expect(shownAt(u, 1500)).toBe(false)
	})
})

describe("media commands of several triggers", () => {
	for (const [name, order] of [
		["Play before Stop", [2, 3]],
		["Stop before Play", [3, 2]]
	] as const) {
		it(`plays, plays again after its end, stops and plays, ${name} in the file`, () => {
			const b = new TimingBuilder()
			const t = play(b, [
				b.mainSeq([]),
				...order.map(id => b.interactive(id, [id === 2 ? command(b, "playFrom(0.0)", 5000) : command(b, "stop")]))
			])
			const sent = sender(t)

			for (const [button, at, expected] of [
				[2, 1000, "play"],
				[2, 8000, "play"],
				[3, 9000, "stop"],
				[2, 20_000, "play"],
				[3, 21_000, "stop"]
			] as const) {
				t.fire({ kind: "click", shape: button }, at)
				expect(sent(at)).toBe(expected)
				expect(sent(at + 900)).toBeUndefined()
			}
		})
	}

	it("plays again within the medium's length once it was stopped, or ended early", () => {
		const b = new TimingBuilder()
		const t = play(b, [b.mainSeq([]), b.interactive(2, [command(b, "playFrom(0.0)", 60_000)]), b.interactive(3, [command(b, "stop")])])
		const sent = sender(t)
		const click = (id: number, at: number): string | undefined => {
			t.fire({ kind: "click", shape: id }, at)

			return sent(at)
		}

		expect(click(2, 1000)).toBe("play")
		// Every click asks for it anew: whether it still plays only the player knows.
		expect(click(2, 3000)).toBe("play")
		expect(click(2, 4000)).toBe("play")
		expect(click(3, 5000)).toBe("stop")
		expect(click(2, 8000)).toBe("play")
		t.fire({ kind: "mediaEnd", shape: 4 }, 20_000)
		expect(sent(20_000)).toBeUndefined()
		expect(click(2, 21_000)).toBe("play")
		expect(click(3, 22_000)).toBe("stop")
		expect(click(2, 23_000)).toBe("play")
	})

	it("plays on the first click after a pause, and with the effects of its trigger still running", () => {
		const b = new TimingBuilder()
		const t = play(b, [
			b.mainSeq([]),
			b.interactive(2, [command(b, "playFrom(0.0)", 60_000), b.flyIn(3, "withEffect", 1000)]),
			b.interactive(3, [command(b, "togglePause")])
		])
		const sent = sender(t)
		const click = (id: number, at: number): string | undefined => {
			t.fire({ kind: "click", shape: id }, at)

			return sent(at)
		}

		expect(click(2, 1000)).toBe("play")
		// Its fly-in still runs: the click finishes that.
		expect(click(2, 1500)).toBeUndefined()
		expect(stateOf(t, 3, 1500).matrix[5]).toBeCloseTo(0, 6)
		expect(click(3, 5000)).toBe("toggle")
		expect(click(2, 8000)).toBe("play")
		expect(click(3, 9000)).toBe("toggle")
		expect(click(3, 10_000)).toBe("toggle")
		expect(click(2, 11_000)).toBe("play")
		// The fly-in is over: nothing but the medium's length runs on.
		expect(click(3, 13_000)).toBe("toggle")
		expect(click(2, 14_000)).toBe("play")
	})

	it("leaves a main sequence's play for a trigger's click", () => {
		const b = new TimingBuilder()
		const t = play(b, [
			b.mainSeq([
				b.click([
					[0, [command(b, "playFrom(0.0)", 60_000)]],
					[60_000, [effect(b, [setTo(b, 3, "style.visibility", "visible")], "afterEffect")]]
				])
			]),
			b.interactive(2, [command(b, "togglePause")]),
			b.interactive(3, [command(b, "playFrom(0.0)", 60_000)])
		])

		t.fire({ kind: "next" }, 1000)
		t.fire({ kind: "click", shape: 2 }, 2000)
		t.fire({ kind: "click", shape: 3 }, 3000)
		t.fire({ kind: "click", shape: 3 }, 4000)
		expect(stateOf(t, 3, 60_900).visible).toBe(false)
		expect(stateOf(t, 3, 61_000).visible).toBe(true)
	})

	it("ends a play command where a stop scheduled before it begins", () => {
		const b = new TimingBuilder()
		const t = play(b, [
			b.mainSeq([b.click([[0, [command(b, "stop", 1, 5000)]]])]),
			b.interactive(2, [command(b, "playFrom(0.0)", 60_000)])
		])
		const sent = sender(t)

		t.fire({ kind: "next" }, 1000)
		t.fire({ kind: "click", shape: 2 }, 2000)
		expect(sent(2000)).toBe("play")
		expect(sent(5999)).toBeUndefined()
		expect(sent(6000)).toBe("stop")
		t.fire({ kind: "click", shape: 2 }, 7000)
		expect(sent(7000)).toBe("play")
	})

	it("ends a play command at a stop a click brings forward", () => {
		const b = new TimingBuilder()
		const t = play(b, [
			b.mainSeq([b.click([[0, [command(b, "stop", 1, 5000)]]]), b.click([[0, [command(b, "togglePause")]]])]),
			b.interactive(2, [command(b, "playFrom(0.0)", 60_000)])
		])
		const sent = sender(t)

		t.fire({ kind: "click", shape: 2 }, 500)
		expect(sent(500)).toBe("play")
		t.fire({ kind: "next" }, 1000)
		t.fire({ kind: "next" }, 1500)
		expect(sent(1500)).toBe("stop")
		t.fire({ kind: "click", shape: 2 }, 2000)
		expect(sent(2000)).toBe("play")
	})

	it("sends a play again after previous took it back, and nothing when previous leaves it playing", () => {
		const b = new TimingBuilder()
		const t = play(b, [
			b.mainSeq([
				b.click([[0, [command(b, "playFrom(0.0)", 500)]]]),
				b.click([[0, [effect(b, [setTo(b, 2, "style.visibility", "visible")])]]])
			])
		])
		const sent = sender(t)

		t.fire({ kind: "next" }, 1000)
		expect(sent(1000)).toBe("play")
		t.fire({ kind: "next" }, 2000)
		t.fire({ kind: "prev" }, 3000)
		expect(sent(3000)).toBeUndefined()
		t.fire({ kind: "prev" }, 4000)
		expect(sent(4000)).toBeUndefined()
		t.fire({ kind: "next" }, 5000)
		expect(sent(5000)).toBe("play")
	})

	it("gives one unchanging command for a medium its timing starts by a delay, and a later one after it", () => {
		const b = new TimingBuilder()
		const video: Behavior = { type: "video", target: { kind: "shape", shape: 4 } }
		const t = play(b, [b.mainSeq([b.click([[0, [command(b, "stop")]]])]), b.behavior(video, { stCondLst: [{ delay: 0 }] })])

		expect(stateOf(t, 4, 16).media).toMatchObject({ command: "play", atMs: 0 })
		expect(stateOf(t, 4, 60_000).media).toEqual(stateOf(t, 4, 16).media)
		t.fire({ kind: "next" }, 61_000)
		expect(stateOf(t, 4, 61_000).media?.command).toBe("stop")
	})
})

// LibreOffice puts a trigger's click on each click step of its sequence, which itself begins with the slide; an ODF file
// has no p:nextCondLst for either shape.
describe("a trigger's sequence of an ODF file", () => {
	const stepsOf = (
		b: TimingBuilder,
		trigger: number,
		steps: readonly (readonly TimeNode[])[],
		{ on = "steps", restart }: { on?: "steps" | "sequence"; restart?: CommonTimeNode["restart"] } = {}
	): TimeNode => {
		const seq = b.interactive(trigger, [])
		const { stCondLst: click, nextCondLst: _, nextAc: __, concurrent: ___, restart: ____, ...ctn } = seq.ctn
		const wait = (k: number): CommonTimeNode["stCondLst"] => (on === "steps" ? click : [{ delay: k === 0 ? 0 : "indefinite" }])

		return {
			kind: "seq",
			ctn: {
				...ctn,
				...(restart === undefined ? {} : { restart }),
				stCondLst: on === "steps" ? [] : click,
				children: steps.map((children, k) => ({
					kind: "par",
					ctn: b.ctn({ fill: "hold", stCondLst: wait(k), children: [...children] })
				}))
			}
		}
	}

	it("plays, stops and plays a medium again and again", () => {
		for (const on of ["steps", "sequence"] as const) {
			for (const order of [
				[2, 3],
				[3, 2]
			]) {
				const b = new TimingBuilder()
				const t = play(b, [
					b.mainSeq([]),
					...order.map(id =>
						stepsOf(b, id, [[id === 2 ? command(b, "playFrom(0.0)", 60_000) : command(b, "stop")]], {
							on,
							restart: "whenNotActive"
						})
					)
				])
				const sent = sender(t)
				const click = (id: number, at: number): string | undefined => {
					t.fire({ kind: "click", shape: id }, at)

					return sent(at)
				}

				expect(sent(500)).toBeUndefined()
				expect([click(2, 1000), click(3, 5000), click(2, 8000), click(3, 9000), click(2, 10_000), click(2, 12_000)]).toEqual([
					"play",
					"stop",
					"play",
					"stop",
					"play",
					"play"
				])
				t.fire({ kind: "mediaEnd", shape: 4 }, 20_000)
				expect(click(2, 21_000)).toBe("play")
			}
		}
	})

	it("plays its steps one click after another, then from the first again", () => {
		for (const on of ["steps", "sequence"] as const) {
			const b = new TimingBuilder()
			const bold = (id: number, to: string): TimeNode[] => [effect(b, [setTo(b, id, "style.fontWeight", to)])]
			const t = play(b, [
				b.mainSeq([]),
				stepsOf(b, 2, [bold(3, "bold"), bold(4, "bold"), bold(3, "normal")], { on, restart: "whenNotActive" })
			])
			const weights = (at: number): unknown[] => [3, 4].map(id => stateOf(t, id, at).dom?.fontWeight)

			expect(weights(500)).toEqual([undefined, undefined])

			for (const [at, ...expected] of [
				[1000, 700, undefined],
				[2000, 700, 700],
				[3000, 400, 700],
				[4000, 700, undefined],
				[5000, 700, 700]
			]) {
				t.fire({ kind: "click", shape: 2 }, at ?? 0)
				expect(weights((at ?? 0) + 10)).toEqual(expected)
			}
		}
	})

	it("waits for its trigger when nothing else holds the slide's timing open", () => {
		const b = new TimingBuilder()
		const tree = b.root([
			b.mainSeq([b.click([[0, [effect(b, [setTo(b, 4, "style.fontWeight", "bold")])]]])]),
			stepsOf(b, 2, [[effect(b, [setTo(b, 3, "style.fontWeight", "bold")])]], { restart: "whenNotActive" })
		])

		// LibreOffice writes neither.
		delete tree.root.ctn.dur
		delete tree.root.ctn.children[0]?.ctn.dur

		const t = instantiate(
			compile(
				animatedSlide(
					tree,
					SHAPES.map(id => shape(id))
				),
				layersOf(SHAPES),
				BUDGETS
			)
		)

		t.fire({ kind: "slideBegin" }, 0)
		t.fire({ kind: "next" }, 1000)
		t.fire({ kind: "click", shape: 2 }, 5000)
		expect(stateOf(t, 3, 5010).dom?.fontWeight).toBe(700)
	})

	it("finishes the step that runs, and plays once when the file asks for no restart", () => {
		const b = new TimingBuilder()
		const t = play(b, [b.mainSeq([]), stepsOf(b, 2, [[b.flyIn(3, "clickEffect", 1000)]])])
		const click = (at: number): number | undefined => {
			t.fire({ kind: "click", shape: 2 }, at)

			return stateOf(t, 3, at).matrix[5]
		}

		expect(stateOf(t, 3, 500).visible).toBe(false)
		expect(click(1000)).toBeGreaterThan(100)
		expect(click(1500)).toBeCloseTo(0, 6)
		expect(click(3000)).toBeCloseTo(0, 6)
		expect(stateOf(t, 3, 3000).visible).toBe(true)
	})
})

describe("colours and text styles of several triggers", () => {
	it("shows the one begun last", () => {
		const b = new TimingBuilder()
		const t = play(b, [
			b.mainSeq([]),
			b.interactive(2, [
				effect(b, [
					setTo(b, 4, "style.color", { kind: "srgb", rgb: "FF0000" }),
					setTo(b, 4, "style.fontWeight", "bold"),
					setTo(b, 4, "style.fontStyle", "italic"),
					setTo(b, 4, "style.fontSize", "2")
				])
			]),
			b.interactive(3, [
				effect(b, [
					setTo(b, 4, "style.color", { kind: "srgb", rgb: "0000FF" }),
					setTo(b, 4, "style.fontWeight", "normal"),
					setTo(b, 4, "style.fontSize", "0.5")
				])
			])
		])

		for (const [button, at, color, weight, scale] of [
			[2, 1000, 0xff0000ff, 700, 2],
			[3, 3000, 0x0000ffff, 400, 0.5],
			[2, 6000, 0xff0000ff, 700, 2]
		] as const) {
			t.fire({ kind: "click", shape: button }, at)

			const state = stateOf(t, 4, at + 10)

			expect(state.dom).toMatchObject({ textColor: color, fontWeight: weight, fontStyle: "italic" })
			expect(state.fontSize?.scale).toBe(scale)
		}
	})
})
