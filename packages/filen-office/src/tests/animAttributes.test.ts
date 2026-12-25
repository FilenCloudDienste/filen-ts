import { describe, expect, it } from "vitest"
import {
	ATTRIBUTE_MATRIX,
	attributeEntry,
	attributeFromOdf,
	attributeToOdf,
	compileFormula,
	ease,
	hslToRgba,
	lerpHsl,
	rgbToHsl
} from "../core/anim/attributes"
import type { Behavior, LayerState } from "../core/anim/model"
import { EFFECT_PRESETS } from "../core/anim/presets/effects/index"
import { compile, instantiate } from "../core/anim/timegraph"
import { BUDGETS, TimingBuilder, animatedSlide, shape } from "./animFixtures"

// The attribute matrix and its value machinery: routes, formulas, SMIL easing and colour interpolation, and the
// samples of colour emphases equal to the formulas.

const RED = 0xff0000ff
const BLUE = 0x0000ffff

describe("the attribute matrix", () => {
	it("routes every animatable attribute and names it in ODF", () => {
		expect(ATTRIBUTE_MATRIX["ppt_x"]).toMatchObject({ route: "transform", channel: "x", odf: "x" })
		expect(ATTRIBUTE_MATRIX["style.visibility"]?.route).toBe("visibility")
		expect(ATTRIBUTE_MATRIX["style.fontSize"]?.route).toBe("fontSize")
		expect(ATTRIBUTE_MATRIX["fill.color"]).toMatchObject({ route: "dom", dom: "fill" })
		expect(ATTRIBUTE_MATRIX["imageData.grayscale"]?.route).toBe("image")
		expect(attributeFromOdf("rotate")).toBe("style.rotation")
		expect(attributeFromOdf("CharColor")).toBe("style.color")
	})

	it("knows PowerPoint's names in any case, and what they are in ODF", () => {
		for (const name of ["fillcolor", "fillColor", "FillColor", "fill.color"]) {
			expect(attributeEntry(name)).toMatchObject({ route: "dom", dom: "fill" })
			expect(attributeToOdf(name)).toBe("fill-color")
		}

		expect(attributeEntry("PPT_X")).toMatchObject({ route: "transform", channel: "x" })
		expect(attributeToOdf("ppt_c")).toBe("dim")
		expect(attributeFromOdf("fill-color")).toBe("fillcolor")
		expect(attributeFromOdf("FillColor")).toBe("fillcolor")
		expect(attributeFromOdf("dim")).toBe("ppt_c")
		expect(attributeFromOdf("DimColor")).toBe("ppt_c")
		expect(attributeEntry("Constructor")).toBeUndefined()
	})

	it("evaluates time-animate formulas with the shape's geometry and $", () => {
		const vars = Float64Array.of(0.25, 0.4, 0.5, 0.2, 0.1)

		expect(compileFormula("#ppt_x")?.(vars)).toBeCloseTo(0.4)
		expect(compileFormula("1+#ppt_h/2")?.(vars)).toBeCloseTo(1.05)
		expect(compileFormula("#ppt_x+(cos(-2*pi*(1-$))*-#ppt_x-sin(-2*pi*(1-$))*(1-#ppt_y))*(1-$)")?.(vars)).toBeCloseTo(
			0.4 + (Math.cos(-2 * Math.PI * 0.75) * -0.4 - Math.sin(-2 * Math.PI * 0.75) * 0.5) * 0.75
		)
		expect(compileFormula("2^3^2")?.(vars)).toBe(512)
		expect(compileFormula("max(1,-2)+min(3,abs(-4))")?.(vars)).toBe(4)
		expect(compileFormula("#ppt_x+")).toBeUndefined()
		expect(compileFormula("unknown(1)")).toBeUndefined()
	})

	it("resolves only its own names, never inherited members of Object.prototype", () => {
		for (const text of ["constructor", "ppt_x+toString", "valueOf(1)", "toString(1)", "hasOwnProperty(1)", "max(__proto__,1)"]) {
			expect(compileFormula(text)).toBeUndefined()
		}

		expect(attributeEntry("constructor")).toBeUndefined()
		expect(attributeEntry("__proto__")).toBeUndefined()
		expect(attributeToOdf("toString")).toBeUndefined()
		expect(attributeEntry("ppt_x")).toMatchObject({ route: "transform", channel: "x" })
		expect(attributeToOdf("style.rotation")).toBe("rotate")
		expect(compileFormula("sqrt(4)+max(1,2)")?.(new Float64Array(5))).toBe(4)
	})

	it("refuses formulas too long or too deeply nested to compile without throwing", () => {
		const terms = Array.from({ length: 20_000 }, () => "1").join("+")

		expect(compileFormula(terms)).toBeUndefined()
		expect(compileFormula(`${"(".repeat(5000)}1${")".repeat(5000)}`)).toBeUndefined()
		expect(compileFormula(`${"-".repeat(5000)}1`)).toBeUndefined()
		// Under the length bound, the depth bound refuses.
		expect(compileFormula(`${"(".repeat(1500)}1${")".repeat(1500)}`)).toBeUndefined()
		expect(compileFormula(`${"-".repeat(1500)}1`)).toBeUndefined()
		expect(compileFormula(`${"2^".repeat(1500)}1`)).toBeUndefined()
		expect(compileFormula(`${"abs(".repeat(500)}1${")".repeat(500)}`)).toBeUndefined()
		// Nesting within the bound still compiles.
		expect(compileFormula(`${"(".repeat(20)}1${")".repeat(20)}`)?.(new Float64Array(5))).toBe(1)
		expect(compileFormula("--1")?.(new Float64Array(5))).toBe(1)
	})

	it("eases with SMIL acceleration and deceleration", () => {
		expect(ease(0.5, 0, 0)).toBe(0.5)
		expect(ease(0, 0.5, 0.5)).toBe(0)
		expect(ease(1, 0.5, 0.5)).toBeCloseTo(1)
		expect(ease(0.5, 0.5, 0.5)).toBeCloseTo(0.5)
		expect(ease(0.25, 0.5, 0)).toBeCloseTo((0.25 * 0.25) / (2 * 0.5) / 0.75)
	})

	it("turns HSL hues the named way round (counter-clockwise at 0.25, 0.5, 0.75)", () => {
		// Red (0°) to blue (240°): clockwise is +240°, counter-clockwise −120°.
		for (const t of [0.25, 0.5, 0.75]) {
			expect(rgbToHsl(lerpHsl(RED, BLUE, t, "ccw")).h).toBeCloseTo((((0 - 120 * t) % 360) + 360) % 360, 0)
			expect(rgbToHsl(lerpHsl(RED, BLUE, t, "cw")).h).toBeCloseTo(240 * t, 0)
		}

		expect(hslToRgba({ h: 120, s: 1, l: 0.5 })).toBe(0x00ff00ff)
	})

	it("samples a Fill Color emphasis in HSL and a Font Color emphasis as the formula gives", () => {
		const b = new TimingBuilder()
		const fill = b.behavior(
			{
				type: "animClr",
				common: { target: { kind: "shape", shape: 2 }, attrNames: ["fill.color"] },
				clrSpc: "hsl",
				dir: "ccw",
				from: { kind: "srgb", rgb: "FF0000" },
				to: { kind: "srgb", rgb: "0000FF" }
			},
			{ dur: 1000 }
		)
		const font = b.behavior(
			{
				type: "animClr",
				common: { target: { kind: "shape", shape: 3 }, attrNames: ["style.color"] },
				clrSpc: "rgb",
				from: { kind: "srgb", rgb: "FF0000" },
				to: { kind: "srgb", rgb: "0000FF" }
			},
			{ dur: 1000 }
		)
		const tree = b.root([
			b.mainSeq([b.click([[0, [b.effect(2, { presetID: 1, presetClass: "emph", nodeType: "clickEffect" }, 0, [fill, font])]]])])
		])
		const t = instantiate(compile(animatedSlide(tree, [shape(2), shape(3)]), { shapes: Int32Array.of(2, 3) }, BUDGETS))

		t.fire({ kind: "slideBegin" }, 0)
		t.fire({ kind: "next" }, 0)

		for (const at of [0.25, 0.5, 0.75]) {
			const states = t.sample(at * 1000)

			expect(states[0]?.dom?.fill).toBe(lerpHsl(RED, BLUE, at, "ccw"))
		}

		expect(t.sample(500)[1]?.dom?.textColor).toBe(0x800080ff)
	})

	const red = { kind: "srgb", rgb: "FF0000" } as const
	const blue = { kind: "srgb", rgb: "0000FF" } as const
	const paragraph = { kind: "text", shape: 2, unit: "para", start: 0, end: 0 } as const

	// The colours of shape 2 half way through a one second effect, or of its first paragraph.
	function colorsOf(behavior: Behavior): LayerState["dom"] {
		const b = new TimingBuilder()
		const effect = b.effect(2, { presetID: 1, presetClass: "emph", nodeType: "clickEffect" }, 0, [b.behavior(behavior, { dur: 1000 })])
		const slide = animatedSlide(b.root([b.mainSeq([b.click([[0, [effect]]])])]), [shape(2)])
		const layers = { shapes: Int32Array.of(2, 2), ranges: [undefined, { unit: "para", start: 0, end: 0 }] } as const
		const t = instantiate(compile(slide, layers, BUDGETS))

		t.fire({ kind: "slideBegin" }, 0)
		t.fire({ kind: "next" }, 0)

		return t.sample(500)[0]?.dom
	}

	it.each(["fillcolor", "fillColor", "fill.color"])("fades and sets the fill of a shape named %s", name => {
		const common = { target: { kind: "shape", shape: 2 }, attrNames: [name] } as const

		expect(colorsOf({ type: "animClr", common, clrSpc: "rgb", from: red, to: blue })).toEqual({ fill: 0x800080ff })
		expect(colorsOf({ type: "set", common, to: blue })).toEqual({ fill: BLUE })
	})

	it("dims fill, stroke and text of a shape, the text alone of a paragraph, and no text with a background (ppt_c)", () => {
		const whole = { target: { kind: "shape", shape: 2 }, attrNames: ["ppt_c"] } as const
		const text = { target: paragraph, attrNames: ["ppt_c"] } as const
		const background = { target: { kind: "bg", shape: 2 }, attrNames: ["ppt_c"] } as const

		expect(colorsOf({ type: "set", common: whole, to: blue })).toEqual({ fill: BLUE, stroke: BLUE, textColor: BLUE })
		expect(colorsOf({ type: "animClr", common: whole, clrSpc: "rgb", from: red, to: blue })).toEqual({
			fill: 0x800080ff,
			stroke: 0x800080ff,
			textColor: 0x800080ff
		})
		expect(colorsOf({ type: "set", common: text, to: blue })).toEqual({ textColor: BLUE })
		expect(colorsOf({ type: "animClr", common: text, clrSpc: "rgb", from: red, to: blue })).toEqual({ textColor: 0x800080ff })
		expect(colorsOf({ type: "set", common: background, to: blue })).toEqual({ fill: BLUE, stroke: BLUE })
		expect(colorsOf({ type: "animClr", common: background, clrSpc: "rgb", from: red, to: blue })).toEqual({
			fill: 0x800080ff,
			stroke: 0x800080ff
		})
	})

	it("hides a shape before an entrance that names its visibility in another case", () => {
		const b = new TimingBuilder()
		const effect = b.effect(2, { presetID: 1, presetClass: "entr", nodeType: "clickEffect" }, 0, [
			b.set(2, "Style.Visibility", "visible", { stCondLst: [{ delay: 0 }] })
		])
		const slide = animatedSlide(b.root([b.mainSeq([b.click([[0, [effect]]])])]), [shape(2)])
		const t = instantiate(compile(slide, { shapes: Int32Array.of(2) }, BUDGETS))

		t.fire({ kind: "slideBegin" }, 0)
		expect(t.sample(0)[0]?.visible).toBe(false)
		t.fire({ kind: "next" }, 100)
		expect(t.sample(200)[0]?.visible).toBe(true)
	})

	it("authors colour emphases under the names PowerPoint takes in p:animClr", () => {
		const names = EFFECT_PRESETS.flatMap(preset =>
			preset
				.build({
					target: { kind: "shape", shape: 2 },
					subtype: preset.subtypes[0] ?? 0,
					durationMs: 1000,
					color: red,
					aspect: 16 / 9
				})
				.flatMap(node =>
					node.kind === "behavior" && node.behavior.type === "animClr"
						? node.behavior.common.attrNames.map(name => [preset.name, name] as const)
						: []
				)
		)

		expect(names.filter(([, name]) => name === "fillcolor")).toHaveLength(9)
		expect(names.filter(([, name]) => !["style.color", "fillcolor", "stroke.color"].includes(name))).toEqual([])
	})
})
