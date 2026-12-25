import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { movePoint } from "../core/anim/motionEdit"
import { cubicExtremes } from "../core/presentation/edit/commands/insert"
import { editPointsOp, shapeOutline } from "../core/presentation/edit/commands/points"
import { findShape } from "../core/presentation/edit/changes"
import { PATH_CLOSE, PATH_CUBIC, PATH_LINE, PATH_MOVE, type Geometry, type ShapeNode, type Xfrm } from "../core/presentation/model"
import { METHOD_HANDLERS, PRESENTATION_LANES } from "../dom/presentation/engine"
import { installPresentationRealm } from "../dom/presentation/services"
import { buildPptx, sp, xfrm } from "./pptxFixtures"
import { installTestRealm, openDeck } from "./presentationExportFixtures"

// Edit Points on a shape: its outline as one editable path (slide fractions from its box's centre, as it shows), an
// edited path written back as a custom outline with the box fitted to it, and the session's resolved outline the
// editor starts from.

const SIZE = { cx: 12_192_000, cy: 6_858_000 }
const BOX: Xfrm = { x: 1_000_000, y: 2_000_000, cx: 4_000_000, cy: 2_000_000, rot: 0, flipH: false, flipV: false }

function rect(): Geometry {
	return { kind: "preset", preset: "rect", guides: [] }
}

// The slide point (EMU) of an outline point.
function slidePoint(box: Xfrm, fx: number, fy: number): [number, number] {
	return [box.x + box.cx / 2 + fx * SIZE.cx, box.y + box.cy / 2 + fy * SIZE.cy]
}

describe("shape outlines for Edit Points", () => {
	it("reads a rectangle as four corner points of one closed path, placed on the slide", () => {
		const outline = shapeOutline(rect(), BOX, SIZE)

		if (outline === undefined) throw new Error("no outline")

		expect(outline.path.closed).toBe(true)
		expect(outline.path.xs.length).toBe(4)
		expect([...outline.path.curves]).toEqual([0, 0, 0, 0])
		expect(outline.fill).toBe("norm")
		expect(outline.stroke).toBe(true)

		const [x, y] = slidePoint(BOX, outline.path.xs[2] ?? 0, outline.path.ys[2] ?? 0)

		expect(x).toBeCloseTo(BOX.x + BOX.cx, -1)
		expect(y).toBeCloseTo(BOX.y + BOX.cy, -1)
	})

	it("reads an ellipse's arcs as curves, its return to the start as the closing segment", () => {
		const outline = shapeOutline({ kind: "preset", preset: "ellipse", guides: [] }, BOX, SIZE)

		if (outline === undefined) throw new Error("no outline")

		expect(outline.path.closed).toBe(true)
		expect(outline.path.xs.length).toBe(4)
		expect([...outline.path.curves]).toEqual([1, 1, 1, 1])
	})

	it("follows the adjust values of a preset", () => {
		const plain = shapeOutline({ kind: "preset", preset: "triangle", guides: [] }, BOX, SIZE)
		const left = shapeOutline({ kind: "preset", preset: "triangle", guides: [{ name: "adj", formula: "val 0" }] }, BOX, SIZE)

		// The apex is the second point (the outline starts at the bottom left).
		const apex = (outline: typeof plain): number => slidePoint(BOX, outline?.path.xs[1] ?? 0, 0)[0]

		expect(apex(plain)).toBeCloseTo(BOX.x + BOX.cx / 2, -1)
		expect(apex(left)).toBeCloseTo(BOX.x, -1)
	})

	it("refuses an outline of more than one subpath", () => {
		expect(shapeOutline({ kind: "preset", preset: "donut", guides: [] }, BOX, SIZE)).toBeUndefined()
		expect(shapeOutline({ kind: "preset", preset: "noSuchPreset", guides: [] }, BOX, SIZE)).toBeUndefined()
	})

	it("places a turned and flipped box's outline as it shows", () => {
		const turned: Xfrm = { ...BOX, rot: 90 * 60000, flipH: true }
		const outline = shapeOutline(rect(), turned, SIZE)

		if (outline === undefined) throw new Error("no outline")

		// The first point is the box's top-left; flipped it is the top-right, turned a quarter clockwise it shows at the
		// bottom-right of the turned box: (+cy/2, +cx/2) from the centre.
		const [x, y] = slidePoint(turned, outline.path.xs[0] ?? 0, outline.path.ys[0] ?? 0)

		expect(x - (turned.x + turned.cx / 2)).toBeCloseTo(turned.cy / 2, -1)
		expect(y - (turned.y + turned.cy / 2)).toBeCloseTo(turned.cx / 2, -1)
	})
})

describe("edited outlines", () => {
	const write = (
		box: Xfrm,
		geometry: Geometry,
		edit: (outline: NonNullable<ReturnType<typeof shapeOutline>>) => ReturnType<typeof movePoint>
	) => {
		const outline = shapeOutline(geometry, box, SIZE)

		if (outline === undefined) throw new Error("no outline")

		const op = editPointsOp(1 as never, 5, box, outline, edit(outline), SIZE)

		if (op?.family !== "batch") throw new Error("not one step")

		const [setXfrm, setProps] = op.ops

		if (setXfrm?.family !== "shape" || setXfrm.kind !== "setXfrm" || setProps?.family !== "shape" || setProps.kind !== "setProps")
			throw new Error("unexpected ops")

		const written = setProps.props.geometry

		if (written?.kind !== "custom" || setXfrm.xfrm === undefined) throw new Error("not a custom outline")

		return { xfrm: setXfrm.xfrm, geometry: written }
	}

	it("writes an untouched rectangle back as the same box and a closed four-point path", () => {
		const { xfrm: written, geometry } = write(BOX, rect(), outline => outline.path)

		expect(written).toEqual(BOX)

		const [path] = geometry.paths

		expect([...(path?.commands ?? [])]).toEqual([PATH_MOVE, PATH_LINE, PATH_LINE, PATH_LINE, PATH_CLOSE])
		expect([...(path?.coords ?? [])]).toEqual([0, 0, 4_000_000, 0, 4_000_000, 2_000_000, 0, 2_000_000])
	})

	it("fits the box to a point dragged outside it, and reads back as it was edited", () => {
		const dragged = (outline: NonNullable<ReturnType<typeof shapeOutline>>) =>
			movePoint(outline.path, 2, (outline.path.xs[2] ?? 0) + 1_000_000 / SIZE.cx, (outline.path.ys[2] ?? 0) + 500_000 / SIZE.cy)
		const { xfrm: written, geometry } = write(BOX, rect(), dragged)

		expect(written).toEqual({ ...BOX, cx: 5_000_000, cy: 2_500_000 })

		const again = shapeOutline(geometry, written, SIZE)
		const expected = dragged(shapeOutline(rect(), BOX, SIZE) as NonNullable<ReturnType<typeof shapeOutline>>)

		if (again === undefined) throw new Error("no outline")

		// Same points on the slide.
		for (let i = 0; i < 4; i++) {
			const [ax, ay] = slidePoint(written, again.path.xs[i] ?? 0, again.path.ys[i] ?? 0)
			const [ex, ey] = slidePoint(BOX, expected.xs[i] ?? 0, expected.ys[i] ?? 0)

			expect(Math.abs(ax - ex)).toBeLessThan(2)
			expect(Math.abs(ay - ey)).toBeLessThan(2)
		}
	})

	it("keeps a turned, flipped shape's turn and flips and its points where they show", () => {
		const turned: Xfrm = { ...BOX, rot: 30 * 60000, flipV: true }
		const geometry: Geometry = { kind: "preset", preset: "ellipse", guides: [] }
		const dragged = (outline: NonNullable<ReturnType<typeof shapeOutline>>) =>
			movePoint(outline.path, 1, (outline.path.xs[1] ?? 0) + 300_000 / SIZE.cx, (outline.path.ys[1] ?? 0) - 200_000 / SIZE.cy)
		const { xfrm: written, geometry: custom } = write(turned, geometry, dragged)

		expect(written.rot).toBe(turned.rot)
		expect(written.flipV).toBe(true)

		const again = shapeOutline(custom, written, SIZE)
		const expected = dragged(shapeOutline(geometry, turned, SIZE) as NonNullable<ReturnType<typeof shapeOutline>>)

		if (again === undefined) throw new Error("no outline")

		expect(again.path.xs.length).toBe(4)
		expect([...again.path.curves]).toEqual([1, 1, 1, 1])

		for (let i = 0; i < 4; i++) {
			const [ax, ay] = slidePoint(written, again.path.xs[i] ?? 0, again.path.ys[i] ?? 0)
			const [ex, ey] = slidePoint(turned, expected.xs[i] ?? 0, expected.ys[i] ?? 0)

			expect(Math.abs(ax - ex)).toBeLessThan(3)
			expect(Math.abs(ay - ey)).toBeLessThan(3)
		}

		const [path] = custom.paths

		// The closing curve is written out before the close.
		expect([...(path?.commands ?? [])]).toEqual([PATH_MOVE, PATH_CUBIC, PATH_CUBIC, PATH_CUBIC, PATH_CUBIC, PATH_CLOSE])
	})
})

describe("a curve's extremes", () => {
	it("are found where the cubic term is only rounding noise", () => {
		const out: number[] = []

		cubicExtremes(0.1, 1e6 + 0.3, 1e6 + 0.3, 0.1, out)

		expect(out).toHaveLength(1)
		expect(out[0]).toBeCloseTo(750_000.25, 2)
	})

	it("are none for a point, one for a true quadratic and two for an S curve", () => {
		const of = (...p: [number, number, number, number]): number[] => {
			const out: number[] = []

			cubicExtremes(...p, out)

			return out
		}

		expect(of(5, 5, 5, 5)).toEqual([])
		expect(of(0, 1, 1, 0)).toEqual([0.75])
		expect(of(0, 3e6, -2e6, 1e6)).toHaveLength(2)
	})

	it("keep a turned symmetric arch inside the box fitted to it", () => {
		const arch: Geometry = {
			kind: "custom",
			guides: [],
			paths: [
				{
					w: 1000,
					h: 1000,
					fill: "norm",
					stroke: true,
					commands: Uint8Array.from([PATH_MOVE, PATH_CUBIC, PATH_LINE, PATH_CLOSE]),
					coords: Float64Array.from([0, 500, 0, 0, 1000, 0, 1000, 500, 500, 1000])
				}
			]
		} as never

		for (let degrees = 0; degrees < 360; degrees += 15) {
			const box: Xfrm = { ...BOX, rot: degrees * 60000 }
			const outline = shapeOutline(arch, box, SIZE)

			if (outline === undefined) throw new Error("no outline")

			const op = editPointsOp(1 as never, 5, box, outline, movePoint(outline.path, 2, outline.path.xs[2] ?? 0, 0.1), SIZE)
			const written = op?.family === "batch" && op.ops[1]?.kind === "setProps" ? op.ops[1].props.geometry : undefined

			if (written?.kind !== "custom") throw new Error("not a custom outline")

			const [path] = written.paths
			const [x0 = 0, y0 = 0, x1 = 0, y1 = 0, x2 = 0, y2 = 0, x3 = 0, y3 = 0] = path?.coords ?? []

			for (let step = 0; step <= 20; step++) {
				const t = step / 20
				const u = 1 - t
				const x = u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3
				const y = u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3

				expect(Math.min(x, y, (path?.w ?? 0) - x, (path?.h ?? 0) - y), String(degrees)).toBeGreaterThan(-3)
			}
		}
	})
})

describe("outlines measured from a fixed origin", () => {
	it("reads an edited outline back as the path the edit sent, the box fitted anew", () => {
		const turned: Xfrm = { ...BOX, rot: 45 * 60000 }
		const origin = { x: 3_000_000, y: 3_000_000 }
		const outline = shapeOutline(rect(), turned, SIZE, origin)

		if (outline === undefined) throw new Error("no outline")

		const sent = movePoint(outline.path, 0, (outline.path.xs[0] ?? 0) - 0.05, (outline.path.ys[0] ?? 0) - 0.02)
		const op = editPointsOp(1 as never, 5, turned, outline, sent, SIZE, origin)
		const [setXfrm, setProps] = op?.family === "batch" ? op.ops : []

		if (
			setXfrm?.kind !== "setXfrm" ||
			setXfrm.xfrm === undefined ||
			setProps?.kind !== "setProps" ||
			setProps.props.geometry === undefined
		)
			throw new Error("unexpected ops")

		expect(setXfrm.xfrm).not.toEqual(turned)

		const back = shapeOutline(setProps.props.geometry, setXfrm.xfrm, SIZE, origin)

		if (back === undefined) throw new Error("no outline")

		expect(back.path.closed).toBe(true)

		for (const [read, wrote] of [
			[back.path.xs, sent.xs],
			[back.path.ys, sent.ys]
		] as const)
			for (let i = 0; i < wrote.length; i++) expect(Math.abs((read[i] ?? 0) - (wrote[i] ?? 0))).toBeLessThan(2e-5)
	})
})

describe("the session's shape outlines", () => {
	beforeAll(() => {
		installTestRealm()
	})

	afterAll(() => {
		installPresentationRealm(undefined)
	})

	it("answers a shape's source outline with its adjust values, and a typed one once edited", { timeout: 60_000 }, async () => {
		const shapes =
			sp(
				4,
				"Rounded",
				undefined,
				`${xfrm(100, 100, 4000, 2000)}<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 30000"/></a:avLst></a:prstGeom>`
			) +
			sp(
				5,
				"Freeform",
				undefined,
				`${xfrm(100, 3000, 1000, 1000)}<a:custGeom><a:pathLst><a:path w="10" h="10"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="10" y="0"/></a:lnTo><a:lnTo><a:pt x="5" y="10"/></a:lnTo><a:close/></a:path></a:pathLst></a:custGeom>`
			)
		const context = await openDeck(buildPptx({ slides: [{ shapes }] }))
		const [slide] = context.session.deck.slides

		if (slide === undefined) throw new Error("fixture deck")

		expect(PRESENTATION_LANES.shapeGeometry).toBe("priority")
		expect(await METHOD_HANDLERS.shapeGeometry(context, { slide, id: 4 })).toEqual({
			kind: "preset",
			preset: "roundRect",
			guides: [{ name: "adj", formula: "val 30000" }]
		})

		const custom = await METHOD_HANDLERS.shapeGeometry(context, { slide, id: 5 })

		if (custom?.kind !== "custom") throw new Error("not a custom outline")

		expect([...(custom.paths[0]?.commands ?? [])]).toEqual([PATH_MOVE, PATH_LINE, PATH_LINE, PATH_CLOSE])

		const box = (findShape(context.session.deck.nodes.get(slide)?.shapes ?? [], 4)?.shape as ShapeNode).xfrm as Xfrm
		const outline = shapeOutline({ kind: "preset", preset: "roundRect", guides: [{ name: "adj", formula: "val 30000" }] }, box, SIZE)

		if (outline === undefined) throw new Error("no outline")

		const op = editPointsOp(slide, 4, box, outline, outline.path, context.session.deck.size)

		if (op === undefined) throw new Error("no op")

		expect((await METHOD_HANDLERS.command(context, op)).ok).toBe(true)
		expect((await METHOD_HANDLERS.shapeGeometry(context, { slide, id: 4 }))?.kind).toBe("custom")
	})
})
