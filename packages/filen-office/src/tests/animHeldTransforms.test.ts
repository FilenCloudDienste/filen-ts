import { describe, expect, it } from "vitest"
import type { LayerState, TimegraphInstance } from "../core/anim/model"
import { compile, instantiate } from "../core/anim/timegraph"
import { readTiming } from "../core/pptx/read/timing"
import { PartReader } from "../core/pptx/read/xml"
import { encodeUtf8, parseXml } from "../core/xml/index"
import { BUDGETS, animatedSlide, layersOf, shape } from "./animFixtures"

// Held anims of one transform attribute (SMIL non-additive): the one begun later replaces the earlier one rather than
// adding to it, as in Rise Up and Sink Down, which chain two ppt_y anims through a small overshoot.

const P = "http://schemas.openxmlformats.org/presentationml/2006/main"
const A = "http://schemas.openxmlformats.org/drawingml/2006/main"

function anim(id: number, attribute: string, from: string, to: string, timing: string, delay = 0): string {
	return (
		`<p:anim calcmode="lin" valueType="num"><p:cBhvr additive="base"><p:cTn id="${String(id)}" ${timing} fill="hold"><p:stCondLst><p:cond delay="${String(delay)}"/></p:stCondLst></p:cTn>` +
		`<p:tgtEl><p:spTgt spid="2"/></p:tgtEl><p:attrNameLst><p:attrName>${attribute}</p:attrName></p:attrNameLst></p:cBhvr>` +
		`<p:tavLst><p:tav tm="0"><p:val><p:strVal val="${from}"/></p:val></p:tav><p:tav tm="100000"><p:val><p:strVal val="${to}"/></p:val></p:tav></p:tavLst></p:anim>`
	)
}

function visibility(id: number, value: string, delay: number): string {
	return (
		`<p:set><p:cBhvr><p:cTn id="${String(id)}" dur="1" fill="hold"><p:stCondLst><p:cond delay="${String(delay)}"/></p:stCondLst></p:cTn>` +
		'<p:tgtEl><p:spTgt spid="2"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr>' +
		`<p:to><p:strVal val="${value}"/></p:to></p:set>`
	)
}

function fade(id: number, transition: "in" | "out"): string {
	return `<p:animEffect transition="${transition}" filter="fade"><p:cBhvr><p:cTn id="${String(id)}" dur="1000"/><p:tgtEl><p:spTgt spid="2"/></p:tgtEl></p:cBhvr></p:animEffect>`
}

function play(presetClass: "entr" | "exit", behaviors: string): TimegraphInstance {
	const xml =
		`<p:sld xmlns:a="${A}" xmlns:p="${P}"><p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>` +
		'<p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>' +
		'<p:par><p:cTn id="3" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst><p:par><p:cTn id="4" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>' +
		`<p:par><p:cTn id="5" presetID="37" presetClass="${presetClass}" presetSubtype="0" fill="hold" nodeType="clickEffect"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>` +
		behaviors +
		"</p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par>" +
		'</p:childTnLst></p:cTn><p:prevCondLst><p:cond evt="onPrev" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:prevCondLst><p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst></p:seq>' +
		"</p:childTnLst></p:cTn></p:par></p:tnLst></p:timing></p:sld>"
	const document = parseXml(encodeUtf8(xml))
	const timing = readTiming(
		{ reader: new PartReader(document), part: "ppt/slides/slide1.xml", epoch: 0, budgets: BUDGETS },
		document.documentElement()
	)

	if (timing === undefined) throw new Error("no timing")

	const instance = instantiate(compile(animatedSlide(timing, [shape(2, 1905000, 1905000)]), layersOf([2]), BUDGETS))

	instance.fire({ kind: "slideBegin" }, 0)
	instance.fire({ kind: "next" }, 0)

	return instance
}

function dy(t: TimegraphInstance, at: number): number {
	const state: LayerState | undefined = t.sample(at).find(entry => entry.layer === 0)

	if (state === undefined) throw new Error("no layer state")

	return state.matrix[5] ?? Number.NaN
}

describe("held transform anims of one attribute", () => {
	it("Rise Up ends at the shape's own place: the settling anim replaces the rise", () => {
		const t = play(
			"entr",
			visibility(6, "visible", 0) +
				fade(7, "in") +
				anim(8, "ppt_x", "#ppt_x", "#ppt_x", 'dur="1000"') +
				anim(9, "ppt_y", "1+#ppt_h/2", "#ppt_y-.03", 'dur="900" decel="100000"') +
				anim(10, "ppt_y", "#ppt_y-.03", "#ppt_y", 'dur="100" accel="100000"', 900)
		)
		const overshoot = dy(t, 899.9)

		expect(overshoot).toBeLessThan(0)
		// The settle begins where the rise ended, not twice as far up.
		expect(dy(t, 900.1)).toBeCloseTo(overshoot, 0)
		expect(dy(t, 1000)).toBeCloseTo(0, 6)
		expect(dy(t, 60_000)).toBeCloseTo(0, 6)
		// The rise decelerates: more than half its way at half its time.
		expect(dy(t, 0) - dy(t, 450)).toBeGreaterThan((dy(t, 0) - overshoot) / 2)
	})

	it("Sink Down falls from the lift, not from the lift counted twice", () => {
		const t = play(
			"exit",
			anim(6, "ppt_x", "#ppt_x", "#ppt_x", 'dur="1000"') +
				anim(7, "ppt_y", "#ppt_y", "#ppt_y-.03", 'dur="100" decel="100000"') +
				anim(8, "ppt_y", "#ppt_y-.03", "1+#ppt_h/2", 'dur="900" accel="100000"', 100) +
				fade(9, "out") +
				visibility(10, "hidden", 999)
		)
		const lift = dy(t, 99.9)

		expect(lift).toBeLessThan(0)
		expect(dy(t, 100.1)).toBeCloseTo(lift, 0)
		expect(dy(t, 998)).toBeGreaterThan(0)
	})
})
