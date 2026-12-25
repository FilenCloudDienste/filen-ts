import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { draggedHandle, evaluateGuides, geometryHandles, presetProgram } from "../core/drawingml/geometry/evaluate"
import { BUILTIN_COUNT } from "../core/drawingml/geometry/program"
import { PRESET_GEOMETRY } from "../core/drawingml/geometry/presets.generated"
import { emitPptx } from "../core/pptx/write/emit"
import { adjustHandles, adjustOp, adjustedGeometry } from "../core/presentation/edit/commands/adjust"
import { findShape } from "../core/presentation/edit/changes"
import type { PlacedShape } from "../core/presentation/edit/commands/shape"
import type { PresetGeometry, SlideRef, Xfrm } from "../core/presentation/model"
import type { PlaceholderPrompts } from "../core/presentation/render/prompts"
import { renderSlide } from "../core/presentation/render/slide"
import type { Slicing } from "../core/slicing"
import { adjustGuideValue } from "../core/smartart/adjust"
import { ShapeDrag, adjustPoints, handleAt } from "../react/presentation/edit/handles"
import { openRenderDeck } from "./fixtures/presentation/renderDeck"
import { fixtureTextPage } from "./fixtures/presentation/textPage"
import { buildPptx, xfrm } from "./pptxFixtures"
import { openDeck, saveEdits, slideNode } from "./pptxWriteFixtures"
import { editHarness } from "./presentationEditFixtures"

// Adjust handles (ECMA-376 Part 1 §20.1.9.1 a:ahLst): every preset's handles generated with their limits and
// positions, placed by the guides the outline is drawn with, dragged to the a:avLst values that
// put them under the pointer, and written as the shape's outline.

const SLICING: Slicing = { pause: () => Promise.resolve(), sliceMs: 1e9, now: () => 0 }
const EDIT = { emit: emitPptx } as never

function never(): never {
	throw new Error("unexpected undefined")
}

function box(x: number, y: number, cx: number, cy: number, extra: Partial<Xfrm> = {}): Xfrm {
	return { x, y, cx, cy, rot: 0, flipH: false, flipV: false, ...extra }
}

function roundRect(adj?: number): PresetGeometry {
	return { kind: "preset", preset: "roundRect", guides: adj === undefined ? [] : [{ name: "adj", formula: `val ${String(adj)}` }] }
}

function values(name: string, w: number, h: number): Float64Array {
	const program = presetProgram(name) ?? never()

	return evaluateGuides(program, w, h).slice(BUILTIN_COUNT, BUILTIN_COUNT + program.adjustNames.length)
}

describe("preset adjust handles", () => {
	it("are generated for every preset with an a:ahLst, each setting adjust values of its own", () => {
		let withHandles = 0

		for (const name of Object.keys(PRESET_GEOMETRY)) {
			const program = presetProgram(name) ?? never()

			if (program.handles.length > 0) withHandles++

			for (const handle of program.handles) {
				expect(handle.refs.some(ref => ref !== "")).toBe(true)

				for (const ref of handle.refs) if (ref !== "") expect(program.adjustNames).toContain(ref)

				expect(handle.args).toHaveLength(6)
			}
		}

		// The 5th edition's definitions hold 120 a:ahLst, upDownArrow's twice; upArrow (downArrow upside down) has one.
		expect(withHandles).toBe(120)
	})

	it("name the angles a polar handle turns", () => {
		const turned = Object.keys(PRESET_GEOMETRY).filter(name =>
			(presetProgram(name) ?? never()).handles.some(handle => handle.polar && handle.refs[1] !== "")
		)

		expect(turned.sort()).toEqual([
			"arc",
			"blockArc",
			"chord",
			"circularArrow",
			"leftCircularArrow",
			"leftRightCircularArrow",
			"mathNotEqual",
			"pie"
		])
		expect(adjustGuideValue("pie", "adj1", 90)).toBe(5_400_000)
		expect(adjustGuideValue("roundRect", "adj", 0.25)).toBe(25_000)
	})

	it("sit where the drawing's guides put them", () => {
		const program = presetProgram("roundRect") ?? never()
		const [handle] = geometryHandles(program, evaluateGuides(program, 1000, 500))

		// x1 = ss * adj / 100000 on the top edge; adj from 0 to 50000.
		expect(handle?.x).toBeCloseTo((500 * 16667) / 100000, 6)
		expect(handle?.y).toBe(0)
		expect(handle?.limits.slice(0, 2)).toEqual([0, 50000])
		expect(handle?.refs).toEqual(["adj", ""])
	})

	it("turn upside down with upArrow: the head's handle measured from the top", () => {
		const down = geometryHandles(presetProgram("downArrow") ?? never(), evaluateGuides(presetProgram("downArrow") ?? never(), 100, 200))
		const up = geometryHandles(presetProgram("upArrow") ?? never(), evaluateGuides(presetProgram("upArrow") ?? never(), 100, 200))

		expect(up).toHaveLength(down.length)
		expect(up[1]?.y).toBeCloseTo(200 - (down[1]?.y ?? 0), 6)
		expect(up[1]?.refs).toEqual(down[1]?.refs)
	})

	it("drag to the value under the pointer, within its limits", () => {
		const program = presetProgram("roundRect") ?? never()

		expect(draggedHandle(program, 1000, 500, values("roundRect", 1000, 500), 0, 200, 40)).toEqual(new Map([["adj", 40000]]))
		expect(draggedHandle(program, 1000, 500, values("roundRect", 1000, 500), 0, 900, 0)).toEqual(new Map([["adj", 50000]]))
		expect(draggedHandle(program, 1000, 500, values("roundRect", 1000, 500), 0, -50, 0)).toEqual(new Map([["adj", 0]]))
		expect(draggedHandle(program, 1000, 500, values("roundRect", 1000, 500), 1, 0, 0)).toBeUndefined()
	})

	it("follow both axes of an XY handle with two values", () => {
		const program = presetProgram("wedgeRectCallout") ?? never()
		const set = draggedHandle(program, 1000, 1000, values("wedgeRectCallout", 1000, 1000), 0, 800, 1300) ?? never()
		const slots = evaluateGuides(program, 1000, 1000, name => set.get(name))
		const [handle] = geometryHandles(program, slots)

		expect(handle?.x).toBeCloseTo(800, 0)
		expect(handle?.y).toBeCloseTo(1300, 0)
	})

	it("turn a polar handle to the pointer's angle", () => {
		const program = presetProgram("pie") ?? never()
		const set = draggedHandle(program, 1000, 1000, values("pie", 1000, 1000), 0, 500, 1000) ?? never()

		expect(Math.abs((set.get("adj1") ?? 0) - 5_400_000)).toBeLessThan(100)
	})

	it("move a polar handle's radius and angle together", () => {
		const program = presetProgram("blockArc") ?? never()
		const set = draggedHandle(program, 1000, 1000, values("blockArc", 1000, 1000), 1, 500, 800) ?? never()
		const [, handle] = geometryHandles(
			program,
			evaluateGuides(program, 1000, 1000, name => set.get(name))
		)

		expect(Math.hypot((handle?.x ?? 0) - 500, (handle?.y ?? 0) - 800)).toBeLessThan(2)
	})
})

describe("adjusting a shape's outline", () => {
	it("writes the values the handle sets, keeping the outline's other guides", () => {
		const geometry: PresetGeometry = {
			kind: "preset",
			preset: "wedgeRoundRectCallout",
			guides: [{ name: "adj3", formula: "val 20000" }]
		}
		const handles = adjustHandles(geometry, 1000, 1000)
		const moved = adjustedGeometry(geometry, 1000, 1000, 0, { x: (handles[0]?.x ?? 0) + 100, y: handles[0]?.y ?? 0 }) ?? never()

		expect(moved.guides[0]).toEqual({ name: "adj3", formula: "val 20000" })
		expect(moved.guides.slice(1).map(guide => guide.name)).toEqual(["adj1", "adj2"])
		expect(moved.guides[1]?.formula).toBe("val -10833")
		// Nowhere to go: nothing changes.
		expect(adjustedGeometry(geometry, 1000, 1000, 0, handles[0] ?? never())).toBeUndefined()
	})

	it("drags a turned, flipped shape's handle along its own axes", () => {
		const slide = { id: "s" } as unknown as SlideRef
		const xfrm = box(1000, 1000, 1000, 500, { rot: 90 * 60000, flipH: true })
		const shape: PlacedShape = { id: 7, xfrm, adjust: roundRect() }
		const [point] = adjustPoints(shape)

		expect(handleAt([shape], point ?? never(), 10, 100, 1)).toEqual({ kind: "adjust", id: 7, index: 0 })

		const drag = new ShapeDrag({ kind: "adjust", slide, shapes: [shape], id: 7, adjust: 0, start: point ?? never(), threshold: 0 })

		expect(drag.adjusting).toBe(7)

		// Turned a quarter clockwise, the box's own x runs down the slide; flipped, from its right end: 116.7 EMU
		// further along its own x is 116.7 EMU up the slide.
		const own = (500 * 40000) / 100000 - (500 * 16667) / 100000
		const frame = drag.move({ x: (point?.x ?? 0) + 3, y: (point?.y ?? 0) - own }, { shift: false, ctrl: false, alt: false })

		expect(frame.shapes[0]?.adjust).toEqual(roundRect(40000))
		expect(drag.end()).toEqual(adjustOp(slide, 7, roundRect(40000)))
	})

	it("takes the nearest of adjust handles that lie close together, over the box's own", () => {
		const shape: PlacedShape = { id: 7, xfrm: box(0, 0, 40, 40), adjust: { kind: "preset", preset: "rightArrow", guides: [] } }
		const points = adjustPoints(shape)

		expect(points).toHaveLength(2)

		points.forEach((point, index) => {
			expect(handleAt([shape], point, 60, 100, 1)).toEqual({ kind: "adjust", id: 7, index })
		})
	})

	it("shows no handles the file locks, and ends in no op when the drag changes nothing", () => {
		const slide = { id: "s" } as unknown as SlideRef
		const shape: PlacedShape = { id: 7, xfrm: box(0, 0, 1000, 500), adjust: roundRect() }
		const [point] = adjustPoints(shape)

		expect(adjustPoints({ ...shape, locks: { noAdjustHandles: true } })).toEqual([])
		expect(handleAt([{ ...shape, locks: { noAdjustHandles: true } }], point ?? never(), 10, 100, 1)?.kind).not.toBe("adjust")

		const drag = new ShapeDrag({ kind: "adjust", slide, shapes: [shape], id: 7, adjust: 0, start: point ?? never(), threshold: 0 })

		drag.move(point ?? never(), { shift: false, ctrl: false, alt: false })
		expect(drag.end()).toBeUndefined()
	})
})

const ROUND = (avLst: string): string => `<a:prstGeom prst="roundRect"><a:avLst>${avLst}</a:avLst></a:prstGeom>`

function shape(id: number, geometry: string, locks = ""): string {
	return (
		`<p:sp><p:nvSpPr><p:cNvPr id="${String(id)}" name="Shape ${String(id)}"/><p:cNvSpPr>${locks}</p:cNvSpPr><p:nvPr/></p:nvSpPr>` +
		`<p:spPr>${xfrm(0, 0, 1000, 500)}${geometry}</p:spPr></p:sp>`
	)
}

function deck(): Uint8Array {
	return buildPptx({
		slides: [
			{
				shapes:
					shape(2, ROUND('<a:gd name="adj" fmla="val 30000"/>')) +
					shape(3, '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>') +
					shape(4, ROUND(""), '<a:spLocks noAdjustHandles="1"/>') +
					'<p:grpSp><p:nvGrpSpPr><p:cNvPr id="6" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
					'<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="500"/><a:chOff x="0" y="0"/><a:chExt cx="1000" cy="500"/></a:xfrm></p:grpSpPr>' +
					shape(5, ROUND("")) +
					"</p:grpSp>"
			}
		]
	})
}

describe("adjust handles in the editor", () => {
	it("a render for the editor carries the adjustable outline of a shape and of a group's member", async () => {
		const opened = (await openRenderDeck(deck())) ?? never()
		const ref: SlideRef = opened.deck.slides[0] ?? never()
		const services = { ...opened.services, layoutText: () => ({ page: fixtureTextPage(["x"], { width: 10 }), height: 10 }) }
		const render = await renderSlide(opened.deck, ref, services, SLICING, undefined, { prompts: {} as PlaceholderPrompts })
		const boxOf = (id: number) => render.layers.find(layer => layer.box?.id === id)?.box

		expect(boxOf(2)?.adjust).toEqual(roundRect(30000))
		expect(boxOf(3)?.adjust).toBeUndefined()
		expect(boxOf(4)?.adjust).toEqual(roundRect())
		expect(boxOf(4)?.locks).toEqual({ noAdjustHandles: true })
		expect(boxOf(6)?.members?.[0]?.adjust).toEqual(roundRect())

		const plain = await renderSlide(opened.deck, ref, services, SLICING)

		expect(plain.layers.some(layer => layer.box?.adjust !== undefined)).toBe(false)
		expect(plain.layers.find(layer => layer.box?.id === 6)?.box?.members?.[0]?.adjust).toBeUndefined()
	})

	it("writes the dragged values as the shape's a:avLst", async () => {
		const h = await editHarness(deck(), EDIT)
		const node = await h.slide(0)
		const geometry = adjustedGeometry(roundRect(30000), 1000, 500, 0, { x: 200, y: 0 }) ?? never()

		expect(await h.command(adjustOp(node.ref, 2, geometry))).toMatchObject({ ok: true })
		expect(findShape(node.shapes, 2)?.shape.props?.geometry).toEqual(roundRect(40000))

		const saved = await saveEdits(h, 1)
		const xml = strFromU8(unzipSync(saved)["ppt/slides/slide1.xml"] ?? never())

		expect(xml).toContain('<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 40000"/></a:avLst></a:prstGeom>')

		const reopened = slideNode(await openDeck(saved), 0)

		expect(findShape(reopened.shapes, 4)?.shape.locks).toEqual({ noAdjustHandles: true })
	})
})
