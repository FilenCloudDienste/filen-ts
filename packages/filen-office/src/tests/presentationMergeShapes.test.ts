import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { MAX_MERGE_SHAPES, mergedOutlines, mergeShapesOp, type MergeKind, type MergeSource } from "../core/presentation/edit/commands/merge"
import { findShape } from "../core/presentation/edit/changes"
import type { DeckOp } from "../core/presentation/edit/ops"
import { PATH_CLOSE, PATH_LINE, PATH_MOVE, slideRef, type Geometry, type ShapeNode, type Xfrm } from "../core/presentation/model"
import { regionFaces, ringComponents, signedArea, type Region, type Ring } from "../core/presentation/pathBoolean"
import { METHOD_HANDLERS } from "../dom/presentation/engine"
import { installPresentationRealm } from "../dom/presentation/services"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { installTestRealm, openDeck } from "./presentationExportFixtures"
import { odpBytes } from "./odpFixtures"
import { odpApplier, openOdpDeck, saveDeck, shapeNamed, slideAt } from "./odpWriteFixtures"

// Merge Shapes: boolean operations on the shapes' filled outlines (union, combine, fragment, intersect, subtract),
// written as custom outlines on the first shape, the others deleted.

function square(x: number, y: number, size: number): Region {
	return [[[x, y, x + size, y, x + size, y + size, x, y + size]]]
}

function area(rings: readonly Ring[]): number {
	return rings.reduce((sum, ring) => sum + signedArea(ring), 0) / 2
}

const UNION = (mask: number): number => (mask === 0 ? 0 : 1)
const INTERSECT = (mask: number): number => (mask === 3 ? 1 : 0)
const SUBTRACT = (mask: number): number => (mask === 1 ? 1 : 0)
const XOR = (mask: number): number => (mask === 1 || mask === 2 ? 1 : 0)

describe("boolean operations on regions", () => {
	const a = square(0, 0, 10)
	const b = square(5, 5, 10)

	it("unites two overlapping squares into one ring", () => {
		const rings = regionFaces([a, b], UNION, 1000)?.get(1) ?? []

		expect(rings.length).toBe(1)
		expect(area(rings)).toBe(175)
		expect((rings[0] ?? []).length / 2).toBe(8)
	})

	it("intersects, subtracts and combines them", () => {
		expect(area(regionFaces([a, b], INTERSECT, 1000)?.get(1) ?? [])).toBe(25)

		const subtracted = regionFaces([a, b], SUBTRACT, 1000)?.get(1) ?? []

		expect(area(subtracted)).toBe(75)
		expect((subtracted[0] ?? []).length / 2).toBe(6)

		const combined = regionFaces([a, b], XOR, 1000)?.get(1) ?? []

		expect(combined.length).toBe(2)
		expect(area(combined)).toBe(150)
	})

	it("fragments them into every piece their outlines bound", () => {
		const faces = regionFaces([a, b], mask => mask, 1000)

		expect([...(faces?.keys() ?? [])].sort()).toEqual([1, 2, 3])
		expect(area(faces?.get(1) ?? [])).toBe(75)
		expect(area(faces?.get(2) ?? [])).toBe(75)
		expect(area(faces?.get(3) ?? [])).toBe(25)
	})

	it("joins squares sharing an edge into one rectangle", () => {
		const rings = regionFaces([square(0, 0, 10), square(10, 0, 10)], UNION, 1000)?.get(1) ?? []

		expect(rings.length).toBe(1)
		expect([...(rings[0] ?? [])].length / 2).toBe(4)
		expect(area(rings)).toBe(200)
	})

	it("keeps squares meeting at a corner as two rings", () => {
		const rings = regionFaces([square(0, 0, 10), square(10, 10, 10)], UNION, 1000)?.get(1) ?? []

		expect(rings.length).toBe(2)
		expect(area(rings)).toBe(200)
	})

	it("cuts a hole, and keeps the hole with the ring that holds it", () => {
		const rings = regionFaces([square(0, 0, 30), square(10, 10, 10)], SUBTRACT, 1000)?.get(1) ?? []

		expect(rings.length).toBe(2)
		expect(area(rings)).toBe(800)

		const pieces = ringComponents(rings)

		expect(pieces.length).toBe(1)
		expect(pieces[0]?.length).toBe(2)
	})

	it("answers nothing for shapes that do not overlap", () => {
		expect(regionFaces([square(0, 0, 10), square(20, 0, 10)], INTERSECT, 1000)?.get(1)).toBeUndefined()
	})

	it("fills each path even-odd: a ring inside another of the same path is a hole", () => {
		const donut: Region = [
			[
				[0, 0, 30, 0, 30, 30, 0, 30],
				[10, 10, 20, 10, 20, 20, 10, 20]
			]
		]

		expect(area(regionFaces([donut, square(12, 12, 4)], UNION, 1000)?.get(1) ?? [])).toBe(800 + 16)
	})

	it("refuses outlines past the edge budget and coordinates out of range", () => {
		expect(regionFaces([a, b], UNION, 3)).toBeUndefined()
		expect(regionFaces([square(2 ** 26, 0, 10), b], UNION, 1000)).toBeUndefined()
	})

	it("refuses outlines whose cut pieces pass the work budget, in bounded time", () => {
		expect(regionFaces([a, b], UNION, 1000, 10)).toBeUndefined()

		// Two combs laid crosswise: few edges, but every tooth crosses every other.
		const comb = (teeth: number, across: boolean): Region => {
			const size = teeth * 2
			const ring = [0, 0, size, 0]

			for (let t = teeth - 1; t >= 0; t--) ring.push(t * 2 + 1, 1, t * 2 + 1, size, t * 2, size, t * 2, 1)

			return [[across ? ring.map((_, i) => ring[i % 2 === 0 ? i + 1 : i - 1] ?? 0) : ring]]
		}
		const started = performance.now()

		expect(regionFaces([comb(400, false), comb(400, true)], UNION, 12_000)).toBeUndefined()
		expect(performance.now() - started).toBeLessThan(2000)
		expect(area(regionFaces([comb(20, false), comb(20, true)], UNION, 12_000)?.get(1) ?? [])).toBeGreaterThan(0)
	})
})

const SLIDE = slideRef(7)
const RECT: Geometry = { kind: "preset", preset: "rect", guides: [] }
const ELLIPSE: Geometry = { kind: "preset", preset: "ellipse", guides: [] }

function box(x: number, y: number, cx: number, cy: number, rot = 0): Xfrm {
	return { x, y, cx, cy, rot, flipH: false, flipV: false }
}

function pieceArea(geometry: Geometry): number {
	if (geometry.kind !== "custom") throw new Error("not a custom outline")

	const path = geometry.paths[0]

	if (path === undefined) throw new Error("no path")

	const rings: number[][] = []
	let at = 0

	for (const command of path.commands) {
		if (command === PATH_MOVE) rings.push([])
		if (command === PATH_MOVE || command === PATH_LINE) {
			rings.at(-1)?.push(path.coords[at] ?? 0, path.coords[at + 1] ?? 0)
			at += 2
		}
	}

	return area(rings)
}

describe("merged outlines of shapes", () => {
	const left: MergeSource = { id: 2, box: box(1_000_000, 1_000_000, 2_000_000, 2_000_000), geometry: RECT }
	const right: MergeSource = { id: 3, box: box(2_000_000, 2_000_000, 2_000_000, 2_000_000), geometry: RECT }

	it("unites two rectangles into one outline filling their joint box", () => {
		const pieces = mergedOutlines([left, right], "union")
		const piece = pieces?.[0]

		if (piece === undefined) throw new Error("no piece")

		expect(pieces?.length).toBe(1)
		expect(piece.xfrm).toEqual(box(1_000_000, 1_000_000, 3_000_000, 3_000_000))
		expect(pieceArea(piece.geometry)).toBe(7e12)

		if (piece.geometry.kind !== "custom") throw new Error("not custom")

		const path = piece.geometry.paths[0]

		expect(path?.fill).toBe("norm")
		expect(path?.w).toBe(3_000_000)
		expect(path?.commands.at(-1)).toBe(PATH_CLOSE)
	})

	it("makes every kind of merge", () => {
		const areas = (kind: MergeKind): number[] => (mergedOutlines([left, right], kind) ?? []).map(piece => pieceArea(piece.geometry))

		expect(areas("intersect")).toEqual([1e12])
		expect(areas("subtract")).toEqual([3e12])
		expect(areas("combine")).toEqual([6e12])
		expect(areas("fragment")).toEqual([3e12, 3e12, 1e12])
		expect(mergedOutlines([left, { ...right, box: box(5_000_000, 5_000_000, 100, 100) }], "intersect")).toEqual([])
	})

	it("follows curves and turns", () => {
		const circle: MergeSource = { id: 4, box: box(0, 0, 2_000_000, 2_000_000), geometry: ELLIPSE }
		const far: MergeSource = { id: 5, box: box(10_000_000, 0, 1_000, 1_000), geometry: RECT }
		const united = mergedOutlines([circle, far], "union")?.[0]

		if (united === undefined) throw new Error("no piece")

		// The flattened circle loses less than a thousandth of its area.
		expect(Math.abs(pieceArea(united.geometry) - (Math.PI * 1e12 + 1e6)) / (Math.PI * 1e12)).toBeLessThan(1e-3)

		// A square turned an eighth of a turn about the same centre: its intersection with the upright one is an octagon.
		const upright: MergeSource = { id: 6, box: box(0, 0, 2_000_000, 2_000_000), geometry: RECT }
		const turned: MergeSource = { id: 7, box: box(0, 0, 2_000_000, 2_000_000, 45 * 60000), geometry: RECT }
		const octagon = mergedOutlines([upright, turned], "intersect")?.[0]

		if (octagon === undefined) throw new Error("no piece")

		expect(pieceArea(octagon.geometry) / 1e12).toBeCloseTo(8 * (Math.SQRT2 - 1), 3)
	})

	it("keeps areas consistent across kinds for turned curves and corners", () => {
		// A fixed pseudo-random sequence, so a failure reproduces.
		let seed = 7
		const random = (): number => {
			seed = (seed * 16807) % 2147483647

			return seed / 2147483647
		}
		const total = (pieces: readonly { readonly geometry: Geometry }[] | undefined): number =>
			(pieces ?? []).reduce((sum, piece) => sum + pieceArea(piece.geometry), 0)

		for (let round = 0; round < 12; round++) {
			const shape = (id: number): MergeSource => ({
				id,
				box: box(
					Math.round(random() * 2e6),
					Math.round(random() * 2e6),
					Math.round(1e6 + random() * 3e6),
					Math.round(1e6 + random() * 3e6),
					Math.round(random() * 21_600_000)
				),
				geometry: [RECT, ELLIPSE, { kind: "preset", preset: "star5", guides: [] } satisfies Geometry][round % 3] ?? RECT
			})
			const pair = [shape(1), shape(2)]
			const union = total(mergedOutlines(pair, "union"))
			const intersect = total(mergedOutlines(pair, "intersect"))
			const a = total(mergedOutlines([pair[0] ?? shape(1), { ...shape(3), box: box(9e7, 9e7, 10, 10) }], "union"))
			const b = total(mergedOutlines([pair[1] ?? shape(2), { ...shape(3), box: box(9e7, 9e7, 10, 10) }], "union"))
			// Cut points are rounded to the merge grid (a hundredth of a pixel).
			const tolerance = 1e-4 * (a + b)

			expect(Math.abs(union + intersect - (a + b))).toBeLessThan(tolerance)
			expect(Math.abs(total(mergedOutlines(pair, "subtract")) - (a - intersect))).toBeLessThan(tolerance)
			expect(Math.abs(total(mergedOutlines(pair, "combine")) - (union - intersect))).toBeLessThan(tolerance)
			expect(Math.abs(total(mergedOutlines(pair, "fragment")) - union)).toBeLessThan(tolerance)
		}
	})

	it("unites and fragments rectangles turned together that share edges but for rounding", () => {
		const layouts: readonly (readonly Xfrm[])[] = [
			[
				box(1_691_943, 1_906_028, 1_524_000, 1_905_000, 7_890_000),
				box(-664_729, 2_511_143, 2_286_000, 2_286_000, 7_890_000),
				box(1_406_591, 2_415_569, 1_524_000, 381_000, 7_890_000),
				box(-1_268_327, 1_849_416, 2_286_000, 1_524_000, 7_890_000)
			],
			[
				box(-189_378, 457_200, 1_828_800, 1_828_800, 18_900_000),
				box(457_200, -189_378, 1_828_800, 1_828_800, 18_900_000),
				box(1_103_778, 457_200, 1_828_800, 1_828_800, 18_900_000)
			],
			// Long edges that share an end and run all but alike.
			[box(-1_048_395, 702_063, 2_743_200, 1_828_800, 2_700_180), box(-2_475_548, 2_318_458, 3_657_600, 1_828_800, 2_700_180)]
		]

		for (const boxes of layouts) {
			const shapes = boxes.map((xfrm, k): MergeSource => ({ id: k + 1, box: xfrm, geometry: RECT }))
			const united = mergedOutlines(shapes, "union") ?? []
			const fragments = mergedOutlines(shapes, "fragment") ?? []
			const total = fragments.reduce((sum, piece) => sum + pieceArea(piece.geometry), 0)

			expect(united.length).toBe(1)
			expect(pieceArea(united[0]?.geometry ?? RECT) / total).toBeCloseTo(1, 4)
		}

		const [first] =
			mergedOutlines(
				(layouts[0] ?? []).map((xfrm, k) => ({ id: k + 1, box: xfrm, geometry: RECT })),
				"union"
			) ?? []

		expect(first?.xfrm.cx).toBeCloseTo(5_125_600, -3)
		expect(first?.xfrm.cy).toBeCloseTo(4_017_100, -3)
	})

	it("unites every layout of rectangles on a lattice turned as a whole", () => {
		// A fixed pseudo-random sequence, so a failure reproduces.
		let seed = 11
		const pick = (from: number, to: number): number => {
			seed = (seed * 16807) % 2147483647

			return from + (seed % (to - from + 1))
		}
		// EMU.
		const cell = 381_000
		const cells = 14
		const wrong: string[] = []

		for (let round = 0; round < 1500; round++) {
			const degrees = round % 3 === 0 ? 45 : pick(1, 23) * 15
			const angle = (degrees * Math.PI) / 180
			const covered = new Set<number>()
			const shapes = Array.from({ length: 4 + (round % 5) }, (_, k): MergeSource => {
				const x = pick(0, 7)
				const y = pick(0, 7)
				const w = pick(1, 6)
				const h = pick(1, 6)

				for (let cy = y; cy < y + h; cy++) for (let cx = x; cx < x + w; cx++) covered.add(cy * cells + cx)

				const centreX = (x + w / 2) * cell
				const centreY = (y + h / 2) * cell

				return {
					id: k + 1,
					box: box(
						Math.round(centreX * Math.cos(angle) - centreY * Math.sin(angle) - (w * cell) / 2),
						Math.round(centreX * Math.sin(angle) + centreY * Math.cos(angle) - (h * cell) / 2),
						w * cell,
						h * cell,
						degrees * 60_000
					),
					geometry: RECT
				}
			})
			const united = (mergedOutlines(shapes, "union") ?? []).reduce((sum, piece) => sum + pieceArea(piece.geometry), 0)

			if (Math.abs(united / (covered.size * cell * cell) - 1) > 1e-3) wrong.push(`round ${String(round)}`)
		}

		expect(wrong).toEqual([])
	})

	it("unites the pieces turned rectangles were cut into", () => {
		// A fixed pseudo-random sequence, so a failure reproduces.
		let seed = 5
		const pick = (from: number, to: number): number => {
			seed = (seed * 16807) % 2147483647

			return from + (seed % (to - from + 1))
		}
		const turned = (): Xfrm =>
			box(pick(0, 5_000_000), pick(0, 4_000_000), pick(500_000, 5_500_000), pick(500_000, 5_500_000), pick(0, 359) * 60_000)
		const layouts: Xfrm[][] = [
			[box(2_338_320, 2_785_400, 4_531_697, 3_202_344, 16_740_000), box(902_988, 1_421_738, 3_948_396, 4_434_323, 17_400_000)],
			...Array.from({ length: 1000 }, (_, round) => Array.from({ length: 2 + (round % 3) }, turned))
		]
		const wrong: string[] = []

		for (const [round, boxes] of layouts.entries()) {
			const pieces =
				mergedOutlines(
					boxes.map((xfrm, k) => ({ id: k + 1, box: xfrm, geometry: RECT })),
					"fragment"
				) ?? []

			if (pieces.length < 2 || pieces.length > MAX_MERGE_SHAPES) continue

			const total = pieces.reduce((sum, piece) => sum + pieceArea(piece.geometry), 0)
			const united = mergedOutlines(
				pieces.map((piece, k) => ({ id: k + 1, box: piece.xfrm, geometry: piece.geometry })),
				"union"
			)
			const area = united?.reduce((sum, piece) => sum + pieceArea(piece.geometry), 0) ?? 0

			if (Math.abs(area / total - 1) > 1e-3) wrong.push(`round ${String(round)}: ${String(area / total)}`)
		}

		expect(wrong).toEqual([])
	})

	it("merges the most shapes at once within a frame budget", () => {
		const shapes = Array.from({ length: 31 }, (_, k): MergeSource => ({
			id: k + 1,
			box: box(k * 200_000, (k % 5) * 300_000, 10_000_000, 6_000_000, k * 1_000_000),
			geometry: ELLIPSE
		}))
		const started = performance.now()
		const united = mergedOutlines(shapes, "union")

		expect(united?.length).toBe(1)
		expect(performance.now() - started).toBeLessThan(2000)
	})

	it("drops slivers left where two flattened copies of an outline meet", () => {
		const ellipse: MergeSource = { id: 1, box: { ...box(1_234_567, 987_654, 3_333_333, 2_222_222, 1_800_000) }, geometry: ELLIPSE }
		const mirrored: MergeSource = { id: 2, box: { ...ellipse.box, flipH: true }, geometry: ELLIPSE }
		const fragments = mergedOutlines([ellipse, mirrored], "fragment") ?? []
		const united = mergedOutlines([ellipse, mirrored], "union")?.[0]

		expect(fragments.length).toBe(1)
		expect(united?.xfrm).toEqual(fragments[0]?.xfrm)
	})

	it("refuses a Fragment of more pieces than it makes shapes", () => {
		const shapes = Array.from({ length: 31 }, (_, k): MergeSource => ({
			id: k + 1,
			box: box(k * 200_000, (k % 5) * 300_000, 6_000_000, 6_000_000, k * 1_000_000),
			geometry: { kind: "preset", preset: "star32", guides: [] }
		}))
		const started = performance.now()

		expect(mergedOutlines(shapes, "fragment")).toBeUndefined()
		expect(mergedOutlines(shapes, "union")?.length).toBe(1)
		expect(performance.now() - started).toBeLessThan(2000)
	})

	it("refuses one shape, an unknown preset and an empty box", () => {
		expect(mergedOutlines([left], "union")).toBeUndefined()
		expect(
			mergedOutlines([left, { ...right, geometry: { kind: "preset", preset: "noSuchPreset", guides: [] } }], "union")
		).toBeUndefined()
		expect(mergedOutlines([left, { ...right, box: box(0, 0, 0, 10) }], "union")).toBeUndefined()
	})

	it("merges into the first shape and deletes the others, as one step", () => {
		const op = mergeShapesOp(SLIDE, [left, right], "union")

		if (typeof op !== "object" || op.family !== "batch") throw new Error("not a batch")

		expect(op.ops.map(inner => `${inner.family}:${inner.kind}`)).toEqual(["shape:setXfrm", "shape:setProps", "shape:delete"])
		expect(op.ops[2]).toEqual({ family: "shape", kind: "delete", slide: SLIDE, shapes: [3] })
		expect(mergeShapesOp(SLIDE, [left, { ...right, box: box(9_000_000, 9_000_000, 10, 10) }], "intersect")).toBe("empty")
	})

	it("gives Fragment's copies ids the slide does not hold, and no text", () => {
		const op = mergeShapesOp(SLIDE, [left, right], "fragment", { taken: [2, 3, 40], text: true })

		if (typeof op !== "object" || op.family !== "batch") throw new Error("not a batch")

		const duplicates = op.ops.filter(
			(inner): inner is Extract<DeckOp, { family: "shape"; kind: "duplicate" }> =>
				inner.family === "shape" && inner.kind === "duplicate"
		)

		expect(duplicates.map(inner => inner.ids)).toEqual([[41], [42]])
		expect(op.ops.filter(inner => inner.kind === "setText").map(inner => (inner as { target: { id: number } }).target.id)).toEqual([
			41, 42
		])
		// Without the slide's ids, copies cannot be named.
		expect(mergeShapesOp(SLIDE, [left, right], "fragment")).toBeUndefined()
	})
})

describe("merging shapes in a session", () => {
	beforeAll(() => {
		installTestRealm()
	})

	afterAll(() => {
		installPresentationRealm(undefined)
	})

	it("unites and fragments a deck's shapes, and undoes them in one step", { timeout: 60_000 }, async () => {
		const shapes =
			sp(4, "First", undefined, `${xfrm(100, 100, 2000, 2000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`, body(para("Hello"))) +
			sp(5, "Second", undefined, `${xfrm(1100, 1100, 2000, 2000)}<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>`)
		const context = await openDeck(buildPptx({ slides: [{ shapes }] }))
		const deck = context.session.deck
		const [slide] = deck.slides

		if (slide === undefined) throw new Error("fixture deck")

		const node = (): ShapeNode[] => deck.nodes.get(slide)?.shapes ?? []
		const source = async (id: number): Promise<MergeSource> => {
			const geometry = await METHOD_HANDLERS.shapeGeometry(context, { slide, id })
			const shape = findShape(node(), id)?.shape

			if (geometry === null || shape?.xfrm === undefined) throw new Error(`shape ${String(id)}`)

			return { id, box: shape.xfrm, geometry }
		}
		const sources = [await source(4), await source(5)]
		const union = mergeShapesOp(slide, sources, "union")

		if (union === undefined || union === "empty") throw new Error("no op")

		expect(await METHOD_HANDLERS.command(context, union)).toMatchObject({ ok: true })
		expect(node().map(shape => shape.id)).toEqual([4])
		expect((await METHOD_HANDLERS.shapeGeometry(context, { slide, id: 4 }))?.kind).toBe("custom")

		expect((await METHOD_HANDLERS.undo(context)).ok).toBe(true)
		expect(node().map(shape => shape.id)).toEqual([4, 5])

		const outline = await METHOD_HANDLERS.outline(context, slide)
		const fragment = mergeShapesOp(slide, sources, "fragment", { taken: outline.shapes.map(shape => shape.id), text: true })

		if (fragment === undefined || fragment === "empty") throw new Error("no op")

		expect((await METHOD_HANDLERS.command(context, fragment)).ok).toBe(true)

		const ids = node().map(shape => shape.id)

		expect(ids.length).toBe(3)
		expect(ids[0]).toBe(4)
		expect(ids).not.toContain(5)

		// The text stays on the first shape's piece; the copies hold none.
		const texts = node().map(shape => shape.text?.paragraphs.flatMap(paragraph => paragraph.runs).length ?? 0)

		expect(texts[0]).toBeGreaterThan(0)
		expect(texts.slice(1)).toEqual([0, 0])
	})
})

const ODP_SHAPES =
	'<draw:page draw:name="One" draw:master-page-name="M">' +
	'<draw:custom-shape draw:name="A" svg:x="2cm" svg:y="2cm" svg:width="4cm" svg:height="4cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle" draw:enhanced-path="M 0 0 L 21600 0 21600 21600 0 21600 Z N"/></draw:custom-shape>' +
	'<draw:custom-shape draw:name="B" svg:x="4cm" svg:y="4cm" svg:width="4cm" svg:height="4cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle" draw:enhanced-path="M 0 0 L 21600 0 21600 21600 0 21600 Z N"/></draw:custom-shape>' +
	"</draw:page>"

describe("merging shapes of an OpenDocument deck", () => {
	it("writes the merged outline as the first shape's custom geometry", async () => {
		const opened = await openOdpDeck(odpBytes({ body: ODP_SHAPES }))
		const node = slideAt(opened, 0)
		const a = shapeNamed(node, "A")
		const b = shapeNamed(node, "B")
		const geometryOf = (shape: ShapeNode): Geometry => shape.props?.geometry ?? RECT

		if (a.xfrm === undefined || b.xfrm === undefined) throw new Error("fixture boxes")

		const op = mergeShapesOp(
			node.ref,
			[
				{ id: a.id, box: a.xfrm, geometry: geometryOf(a) },
				{ id: b.id, box: b.xfrm, geometry: geometryOf(b) }
			],
			"subtract"
		)

		if (op === undefined || op === "empty") throw new Error("no op")

		expect(odpApplier(opened)(op)).toBeUndefined()

		const saved = await saveDeck(opened)

		expect(saved.outcome.kind).toBe("written")

		const reopened = await openOdpDeck(saved.bytes)
		const again = slideAt(reopened, 0)
		const merged = shapeNamed(again, "A")

		expect(() => shapeNamed(again, "B")).toThrow()

		const geometry = merged.props?.geometry

		if (geometry?.kind !== "custom") throw new Error("not a custom outline")

		// An L of three quarters of the 4 cm square, its box the square's.
		expect(merged.xfrm?.cx).toBeCloseTo(a.xfrm.cx, -3)
		expect(pieceArea(geometry) / ((geometry.paths[0]?.w ?? 1) * (geometry.paths[0]?.h ?? 1))).toBeCloseTo(0.75, 3)
	})
})
