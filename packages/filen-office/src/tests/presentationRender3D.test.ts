import { describe, expect, it } from "vitest"
import { ITEM_FLOATS, ITEM_INTS, ItemInt, ItemKind, PathCommand } from "../core/drawingml/displayList"
import type { DrawingData } from "../core/drawingml/data"
import { RenderReport } from "../core/presentation/render/effects"
import type { ShapePropsEdit, Xfrm } from "../core/presentation/model"
import { renderSlide } from "../core/presentation/render/slide"
import { shiftedItem } from "../core/presentation/render/threeD"
import type { Slicing } from "../core/slicing"
import type { XmlDocument } from "../core/xml/index"
import {
	NS,
	SLIDE,
	SLIDE_PART,
	THEME,
	THEME_PART,
	body,
	deckOf,
	elementById,
	part,
	renderServices,
	src,
	xfrm
} from "./fixtures/presentation/renderDeck"
import { brush, emf, rectangle } from "./metafileFixtures"

// 3D on a shape (ECMA-376 §20.1.5): camera turns, extrusions and top bevels as a parallel projection.

const EMU = 9525
const SLICING: Slicing = { pause: () => Promise.resolve(), sliceMs: 8, now: () => 0 }
const BOX = xfrm(100 * EMU, 50 * EMU, 200 * EMU, 100 * EMU)

function shapeXml(
	spPrExtra: string,
	options: { readonly style?: string; readonly text?: string; readonly geometry?: string; readonly rot?: number } = {}
): string {
	return (
		'<p:sp><p:nvSpPr><p:cNvPr id="2" name="S"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>' +
		`<a:xfrm${options.rot === undefined ? "" : ` rot="${String(options.rot)}"`}><a:off x="${String(100 * EMU)}" y="${String(50 * EMU)}"/><a:ext cx="${String(200 * EMU)}" cy="${String(100 * EMU)}"/></a:xfrm>` +
		`${options.geometry ?? '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'}<a:solidFill><a:srgbClr val="4472C4"/></a:solidFill>${spPrExtra}</p:spPr>` +
		(options.style ?? "") +
		(options.text ?? "") +
		"</p:sp>"
	)
}

async function render(
	markup: string,
	theme: string = THEME,
	withText: boolean = false,
	box: Xfrm = BOX,
	props?: ShapePropsEdit
): Promise<{ readonly layers: Awaited<ReturnType<typeof renderSlide>>["layers"]; readonly report: RenderReport }> {
	const fixture = renderServices({ parts: { [THEME_PART]: theme, [SLIDE_PART]: part(markup) } })
	const document = fixture.documents.get(SLIDE_PART) as XmlDocument
	const deck = deckOf(
		[],
		[],
		[
			{
				id: 2,
				name: "S",
				hidden: false,
				kind: "sp",
				xfrm: box,
				src: src(fixture, SLIDE_PART, elementById(document, 2)),
				...(withText ? { text: body("Hello") } : {}),
				...(props === undefined ? {} : { props })
			}
		]
	)
	const report = new RenderReport()
	const rendered = await renderSlide(deck, SLIDE, fixture.services, SLICING, report)

	return { layers: rendered.layers, report }
}

// Each path item's fill colour (0xRRGGBBAA) and its bounds in drawing px.
function pathItems(drawing: DrawingData): { readonly color: number | undefined; readonly box: readonly number[] }[] {
	const out: { color: number | undefined; box: number[] }[] = []

	for (let item = 0; item < drawing.itemCount; item++) {
		const ints = drawing.itemInts
		const i = item * ITEM_INTS

		if (ints[i + ItemInt.KIND] !== ItemKind.PATH) continue

		const paint = drawing.paints[ints[i + ItemInt.FILL] ?? -1]
		const f = item * ITEM_FLOATS
		const [a = 1, b = 0, c = 0, d = 1, e = 0, ff = 0] = Array.from(drawing.itemFloats.subarray(f, f + 6))
		const first = ints[i + ItemInt.FIRST_COORD] ?? 0
		const count = ints[i + ItemInt.COMMAND_COUNT] ?? 0
		const box = [Infinity, Infinity, -Infinity, -Infinity]

		// Every coordinate the item's commands read (moves, lines and closes only in these fixtures' 3D items).
		for (let k = 0; k < count * 2 && first + k + 1 < drawing.coords.length; k += 2) {
			const x = drawing.coords[first + k] ?? 0
			const y = drawing.coords[first + k + 1] ?? 0
			const tx = a * x + c * y + e
			const ty = b * x + d * y + ff

			box[0] = Math.min(box[0] ?? 0, tx)
			box[1] = Math.min(box[1] ?? 0, ty)
			box[2] = Math.max(box[2] ?? 0, tx)
			box[3] = Math.max(box[3] ?? 0, ty)
		}

		out.push({ color: paint?.kind === "solid" ? paint.color : undefined, box })
	}

	return out
}

// Each path item's fill colour and the points its moves and lines visit, in drawing px.
function pathPoints(drawing: DrawingData): { readonly color: number | undefined; readonly points: readonly number[] }[] {
	const out: { color: number | undefined; points: number[] }[] = []

	for (let item = 0; item < drawing.itemCount; item++) {
		const i = item * ITEM_INTS

		if (drawing.itemInts[i + ItemInt.KIND] !== ItemKind.PATH) continue

		const paint = drawing.paints[drawing.itemInts[i + ItemInt.FILL] ?? -1]
		const first = drawing.itemInts[i + ItemInt.FIRST_COMMAND] ?? 0
		const count = drawing.itemInts[i + ItemInt.COMMAND_COUNT] ?? 0
		let at = drawing.itemInts[i + ItemInt.FIRST_COORD] ?? 0
		const points: number[] = []

		for (let k = first; k < first + count; k++) {
			const command = drawing.commands[k]

			if (command === PathCommand.MOVE || command === PathCommand.LINE) {
				points.push(drawing.coords[at] ?? 0, drawing.coords[at + 1] ?? 0)
				at += 2
			} else if (command === PathCommand.QUAD) at += 4
			else if (command === PathCommand.CUBIC) at += 6
		}

		out.push({ color: paint?.kind === "solid" ? paint.color : undefined, points })
	}

	return out
}

const BLUE = 0x4472c4ff
const WHITE_OR_BLACK = new Set([0xffffff, 0x000000])
// The donut preset in the 200 x 100 box: its hole is the ellipse 25 px inside the outer one.
const DONUT = '<a:prstGeom prst="donut"><a:avLst/></a:prstGeom>'
const ring = (x: number, y: number): { readonly outer: number; readonly hole: number } => ({
	outer: Math.hypot((x - 100) / 100, (y - 50) / 50),
	hole: Math.hypot((x - 100) / 75, (y - 50) / 25)
})

describe("3D shapes", () => {
	it("turns a shape by its camera's rotation about its centre", async () => {
		const { layers, report } = await render(
			shapeXml(
				'<a:scene3d><a:camera prst="orthographicFront"><a:rot lat="0" lon="3600000" rev="0"/></a:camera><a:lightRig rig="threePt" dir="t"/></a:scene3d>'
			)
		)
		const matrix = layers[0]?.matrix ?? []
		const cos = Math.cos(Math.PI / 3)

		// Turned 60 degrees about the vertical axis: half as wide, still centred on the box.
		expect(matrix[0]).toBeCloseTo(cos, 6)
		expect(matrix[3]).toBeCloseTo(1, 6)
		expect((matrix[0] ?? 0) * 100 + (matrix[4] ?? 0)).toBeCloseTo(200, 6)
		expect(matrix[5]).toBeCloseTo(50, 6)
		expect(layers[0]?.box?.xfrm).toEqual(BOX)
		expect(report.toJSON().approximated).toMatchObject({ scene3d: 1 })
	})

	it("turns a shape by a preset camera", async () => {
		const { layers } = await render(
			shapeXml('<a:scene3d><a:camera prst="isometricOffAxis1Right"/><a:lightRig rig="threePt" dir="t"/></a:scene3d>')
		)
		const matrix = layers[0]?.matrix ?? []

		expect(matrix[0]).not.toBeCloseTo(1, 3)
		expect(Math.abs((matrix[0] ?? 0) * (matrix[3] ?? 0) - (matrix[1] ?? 0) * (matrix[2] ?? 0))).toBeGreaterThan(0.1)
	})

	it("draws a face-on camera without a turn and reports nothing", async () => {
		const { layers, report } = await render(
			shapeXml(
				'<a:scene3d><a:camera prst="orthographicFront"><a:rot lat="0" lon="0" rev="0"/></a:camera><a:lightRig rig="threePt" dir="t"/></a:scene3d>'
			)
		)

		expect(layers[0]?.matrix).toEqual([1, 0, 0, 1, 100, 50])
		expect(pathItems(layers[0]?.drawing as DrawingData)).toHaveLength(1)
		expect(report.toJSON().approximated).toEqual({})
	})

	it("sweeps an oblique camera's extrusion behind the face, in shades of its colour", async () => {
		const { layers, report } = await render(
			shapeXml(
				'<a:scene3d><a:camera prst="obliqueTopRight"/><a:lightRig rig="threePt" dir="t"/></a:scene3d>' +
					'<a:sp3d extrusionH="952500"><a:extrusionClr><a:srgbClr val="FF0000"/></a:extrusionClr></a:sp3d>'
			)
		)
		const items = pathItems(layers[0]?.drawing as DrawingData)
		const face = items.at(-1)

		expect(layers[0]?.matrix).toEqual([1, 0, 0, 1, 100, 50])
		expect(face?.color).toBe(BLUE)
		expect(items.length).toBeGreaterThan(1)

		// The sides (100 px deep, 30% shown, toward the top right) are under the face, red shades only.
		const sides = items.slice(0, -1)

		for (const side of sides) expect(((side.color ?? 0) >>> 24) & 255).toBeGreaterThan(0)
		for (const side of sides) expect(((side.color ?? 0) >>> 8) & 0xffff).toBe(0)

		const right = Math.max(...sides.map(side => side.box[2] ?? 0))
		const top = Math.min(...sides.map(side => side.box[1] ?? 0))

		expect(right).toBeCloseTo(200 + 30 * Math.SQRT1_2, 3)
		expect(top).toBeCloseTo(-30 * Math.SQRT1_2, 3)
		expect(report.toJSON().approximated).toMatchObject({ sp3d: 1 })
	})

	it("extrudes in the face's own colour when the solid names none", async () => {
		const { layers } = await render(
			shapeXml(
				'<a:scene3d><a:camera prst="obliqueBottom"/><a:lightRig rig="threePt" dir="t"/></a:scene3d><a:sp3d extrusionH="952500"/>'
			)
		)
		const items = pathItems(layers[0]?.drawing as DrawingData)
		const sides = items.slice(0, -1)

		expect(sides).toHaveLength(1)
		// Only the bottom side shows; it faces away from a light from the top, so it is the colour at ambient shade.
		expect(sides[0]?.box).toEqual([0, 100, 200, 130])
		expect(((sides[0]?.color ?? 0) >>> 24) & 255).toBe(Math.round(0x44 * 0.375))
	})

	it("draws a top bevel's lit and shaded bands over the face, under its text", async () => {
		const { layers } = await render(
			shapeXml(
				'<a:scene3d><a:camera prst="orthographicFront"/><a:lightRig rig="threePt" dir="t"/></a:scene3d><a:sp3d><a:bevelT w="95250" h="95250"/></a:sp3d>',
				{ text: "<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Hello</a:t></a:r></a:p></p:txBody>" }
			),
			THEME,
			true
		)
		const drawing = layers[0]?.drawing as DrawingData
		const items = pathItems(drawing)

		expect(items[0]?.color).toBe(BLUE)

		const bands = items.slice(1)
		const colors = new Set(bands.map(band => (band.color ?? 0) >>> 8))

		// White over the edge facing the light, black over the one facing away; within the bevel's 10 px.
		expect(colors).toEqual(new Set([0xffffff, 0x000000]))

		for (const band of bands) {
			expect(band.box[0]).toBeGreaterThanOrEqual(-1e-3)
			expect(band.box[3]).toBeLessThanOrEqual(100 + 1e-3)
		}

		const lastPath =
			drawing.itemCount -
			1 -
			[...Array(drawing.itemCount).keys()]
				.reverse()
				.findIndex(item => drawing.itemInts[item * ITEM_INTS + ItemInt.KIND] === ItemKind.PATH)
		const text = [...Array(drawing.itemCount).keys()].find(item => drawing.itemInts[item * ITEM_INTS + ItemInt.KIND] === ItemKind.TEXT)

		if (text !== undefined) expect(lastPath).toBeLessThan(text)
		expect(layers.some(layer => layer.text !== undefined)).toBe(true)
	})

	it("takes a bevel from the theme effect style the shape references", async () => {
		const theme = THEME.replace(
			'<a:effectStyle><a:effectLst><a:glow rad="63500"><a:schemeClr val="phClr"/></a:glow></a:effectLst></a:effectStyle>',
			'<a:effectStyle><a:effectLst/><a:scene3d><a:camera prst="orthographicFront"><a:rot lat="0" lon="0" rev="0"/></a:camera>' +
				'<a:lightRig rig="threePt" dir="t"/></a:scene3d><a:sp3d><a:bevelT w="63500" h="25400"/></a:sp3d></a:effectStyle>'
		)
		const style =
			'<p:style><a:lnRef idx="0"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef>' +
			'<a:effectRef idx="3"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"/></p:style>'
		const { layers } = await render(shapeXml("", { style }), theme)
		const items = pathItems(layers[0]?.drawing as DrawingData)

		expect(layers[0]?.matrix).toEqual([1, 0, 0, 1, 100, 50])
		expect(items[0]?.color).toBe(BLUE)
		expect(items.length).toBeGreaterThan(1)
		expect(new Set(items.slice(1).map(item => (item.color ?? 0) >>> 8))).toEqual(WHITE_OR_BLACK)
	})

	it("draws an edited top bevel over the shape's own a:sp3d, its style's, or none", async () => {
		const bevel: ShapePropsEdit = { bevel: { prst: "circle", w: 95_250, h: 95_250 } }
		const bands = (layers: Awaited<ReturnType<typeof render>>["layers"]): number =>
			pathItems(layers[0]?.drawing as DrawingData).length - 1
		const added = await render(shapeXml(""), THEME, false, BOX, bevel)

		expect(bands(added.layers)).toBeGreaterThan(0)
		expect(
			new Set(
				pathItems(added.layers[0]?.drawing as DrawingData)
					.slice(1)
					.map(item => (item.color ?? 0) >>> 8)
			)
		).toEqual(WHITE_OR_BLACK)

		// "none" takes off the source's bevel, and the theme effect style's.
		const own = await render(shapeXml('<a:sp3d><a:bevelT w="95250" h="95250"/></a:sp3d>'), THEME, false, BOX, { bevel: "none" })

		expect(bands(own.layers)).toBe(0)

		const theme = THEME.replace(
			'<a:effectStyle><a:effectLst><a:glow rad="63500"><a:schemeClr val="phClr"/></a:glow></a:effectLst></a:effectStyle>',
			'<a:effectStyle><a:effectLst/><a:sp3d><a:bevelT w="63500" h="25400"/></a:sp3d></a:effectStyle>'
		)
		const style =
			'<p:style><a:lnRef idx="0"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef>' +
			'<a:effectRef idx="3"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"/></p:style>'

		expect(bands((await render(shapeXml("", { style }), theme)).layers)).toBeGreaterThan(0)
		expect(bands((await render(shapeXml("", { style }), theme, false, BOX, { bevel: "none" })).layers)).toBe(0)
	})

	it("lights an edited bevel by the shape's own scene, never its style's (the writer gives it one)", async () => {
		const theme = THEME.replace(
			'<a:effectStyle><a:effectLst><a:glow rad="63500"><a:schemeClr val="phClr"/></a:glow></a:effectLst></a:effectStyle>',
			'<a:effectStyle><a:effectLst/><a:scene3d><a:camera prst="isometricOffAxis1Right"/><a:lightRig rig="threePt" dir="t"/></a:scene3d></a:effectStyle>'
		)
		const style =
			'<p:style><a:lnRef idx="0"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef>' +
			'<a:effectRef idx="3"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"/></p:style>'
		const bevel: ShapePropsEdit = { bevel: { prst: "circle", w: 95_250, h: 95_250 } }

		expect((await render(shapeXml("", { style }), theme)).layers[0]?.matrix?.[0]).not.toBeCloseTo(1, 3)
		expect((await render(shapeXml("", { style }), theme, false, BOX, bevel)).layers[0]?.matrix).toEqual([1, 0, 0, 1, 100, 50])
	})

	it("bevels a hole's rim inside the material, never across the hole", async () => {
		const { layers } = await render(shapeXml('<a:sp3d><a:bevelT w="95250" h="95250"/></a:sp3d>', { geometry: DONUT }))
		const items = pathPoints(layers[0]?.drawing as DrawingData)
		const bands = items.slice(1)

		expect(items[0]?.color).toBe(BLUE)
		expect(bands.length).toBeGreaterThan(0)

		let nearHole = 0

		for (const band of bands) {
			expect(WHITE_OR_BLACK.has((band.color ?? 0) >>> 8)).toBe(true)

			for (let k = 0; k < band.points.length; k += 2) {
				const { outer, hole } = ring(band.points[k] ?? 0, band.points[k + 1] ?? 0)

				expect(outer).toBeLessThan(1.01)
				expect(hole).toBeGreaterThan(0.99)

				if (hole < 1.2) nearHole++
			}
		}

		// The hole's rim is bevelled too.
		expect(nearHole).toBeGreaterThan(0)
	})

	it("extrudes a hole's inner wall where it shows through the hole", async () => {
		const { layers } = await render(
			shapeXml(
				'<a:scene3d><a:camera prst="obliqueRight"/><a:lightRig rig="threePt" dir="t"/></a:scene3d><a:sp3d extrusionH="952500"/>',
				{ geometry: DONUT }
			)
		)
		const items = pathPoints(layers[0]?.drawing as DrawingData)
		const sides = items.slice(0, -1)
		const inHole = sides.some(side => side.points.some((value, k) => k % 2 === 0 && ring(value, side.points[k + 1] ?? 0).hole < 0.95))

		expect(items.at(-1)?.color).toBe(BLUE)
		expect(inHole).toBe(true)
	})

	it("bevels a metafile picture around its frame, not around each thing it draws", async () => {
		const picture = rectangle(rectangle(brush(emf(), 1, 0xff0000), 100, 100, 300, 300), 600, 600, 900, 900).build()
		const markup =
			'<p:pic><p:nvPicPr><p:cNvPr id="9" name="Chart"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
			'<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' +
			'<a:sp3d><a:bevelT w="63500" h="63500"/></a:sp3d></p:spPr></p:pic>'
		const fixture = renderServices({
			parts: { [THEME_PART]: THEME, [SLIDE_PART]: part(markup) },
			rels: { [SLIDE_PART]: { rId1: "/ppt/media/image1.emf" } },
			types: { "/ppt/media/image1.emf": "image/x-emf" }
		})
		const services = { ...fixture.services, bytes: () => Promise.resolve(picture) }
		const deck = deckOf(
			[],
			[],
			[
				{
					id: 9,
					name: "Chart",
					hidden: false,
					kind: "pic",
					xfrm: xfrm(0, 0, 914400, 914400),
					src: src(fixture, SLIDE_PART, elementById(fixture.documents.get(SLIDE_PART) as XmlDocument, 9))
				}
			]
		)
		const rendered = await renderSlide(deck, SLIDE, services, SLICING, new RenderReport())
		const items = pathPoints(rendered.layers[0]?.drawing as DrawingData)
		const bands = items.filter(item => WHITE_OR_BLACK.has((item.color ?? 0) >>> 8) && ((item.color ?? 0) & 255) < 255)

		expect(items.length).toBeGreaterThan(bands.length)
		expect(bands.length).toBeGreaterThan(0)
		// One band per edge of the frame (four corners each), none around the rectangles inside.
		expect(bands.reduce((sum, band) => sum + band.points.length / 8, 0)).toBe(4)

		// Every band lies along the 96 px frame's edges, within the bevel's width.
		for (const band of bands)
			for (let k = 0; k < band.points.length; k += 2) {
				const x = band.points[k] ?? 0
				const y = band.points[k + 1] ?? 0

				expect(Math.min(x, 96 - x, y, 96 - y)).toBeLessThanOrEqual(63500 / EMU + 1e-3)
			}

		// Over the whole picture: the last items drawn.
		expect(items.slice(-bands.length)).toEqual(bands)
	})

	it("places a camera's turn inside the shape's own rotation", async () => {
		const scene =
			'<a:scene3d><a:camera prst="orthographicFront"><a:rot lat="0" lon="3600000" rev="5400000"/></a:camera><a:lightRig rig="threePt" dir="t"/></a:scene3d>'
		const { layers } = await render(
			shapeXml(scene, { rot: 5400000 }),
			THEME,
			false,
			xfrm(100 * EMU, 50 * EMU, 200 * EMU, 100 * EMU, { rot: 5400000 })
		)
		const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = layers[0]?.matrix ?? []

		// Halved along the shape's own x, which the quarter turn stands upright; still about the box's centre.
		expect(a).toBeCloseTo(0, 6)
		expect(b).toBeCloseTo(0.5, 6)
		expect(c).toBeCloseTo(-1, 6)
		expect(d).toBeCloseTo(0, 6)
		expect(a * 100 + c * 50 + e).toBeCloseTo(200, 6)
		expect(b * 100 + d * 50 + f).toBeCloseTo(100, 6)
	})

	it("draws a shape whose outlines pass the point budget flat and says so", async () => {
		let path = '<a:path w="1000" h="1000"><a:moveTo><a:pt x="0" y="0"/></a:moveTo>'

		for (let k = 0; k < 600; k++)
			path += `<a:cubicBezTo><a:pt x="${String(k)}" y="10"/><a:pt x="${String(k + 1)}" y="990"/><a:pt x="${String(k + 1)}" y="0"/></a:cubicBezTo>`

		const geometry = `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst>${path}<a:close/></a:path></a:pathLst></a:custGeom>`
		const { layers, report } = await render(shapeXml('<a:sp3d><a:bevelT w="95250" h="95250"/></a:sp3d>', { geometry }))

		expect(pathItems(layers[0]?.drawing as DrawingData)).toHaveLength(1)
		expect(report.toJSON().approximated).toMatchObject({ "sp3d:complex": 1 })
	})

	it("reports perspective only where it would show", async () => {
		const front = await render(
			shapeXml('<a:scene3d><a:camera prst="perspectiveFront"/><a:lightRig rig="threePt" dir="t"/></a:scene3d>')
		)
		const faceOn = await render(
			shapeXml(
				'<a:scene3d><a:camera prst="perspectiveRight"><a:rot lat="0" lon="0" rev="0"/></a:camera><a:lightRig rig="threePt" dir="t"/></a:scene3d>'
			)
		)
		const turned = await render(
			shapeXml('<a:scene3d><a:camera prst="perspectiveRight"/><a:lightRig rig="threePt" dir="t"/></a:scene3d>')
		)

		expect(front.report.toJSON().approximated).toEqual({})
		expect(faceOn.report.toJSON().approximated).toEqual({})
		expect(turned.report.toJSON().approximated).toMatchObject({ "scene3d:perspective": 1, scene3d: 1 })
	})

	it("reports a solid's parts it does not draw", async () => {
		const bottom = await render(shapeXml('<a:sp3d><a:bevelB w="95250" h="95250"/></a:sp3d>'))
		const wire = await render(shapeXml('<a:sp3d prstMaterial="legacyWireframe"/>'))
		const plain = await render(shapeXml('<a:sp3d prstMaterial="warmMatte"/>'))

		expect(bottom.report.toJSON().approximated).toMatchObject({ sp3d: 1 })
		expect(wire.report.toJSON().approximated).toMatchObject({ sp3d: 1 })
		expect(plain.report.toJSON().approximated).toEqual({})
	})

	it("keeps a:flatTx text facing the viewer while the shape turns", async () => {
		const scene =
			'<a:scene3d><a:camera prst="orthographicFront"><a:rot lat="0" lon="3600000" rev="0"/></a:camera><a:lightRig rig="threePt" dir="t"/></a:scene3d>'
		const text = (flat: string): string =>
			`<p:txBody><a:bodyPr>${flat}</a:bodyPr><a:lstStyle/><a:p><a:r><a:t>Hello</a:t></a:r></a:p></p:txBody>`
		const turned = await render(shapeXml(scene, { text: text("") }), THEME, true)
		const flat = await render(shapeXml(scene, { text: text('<a:flatTx z="0"/>') }), THEME, true)
		const turnedText = turned.layers.find(layer => layer.text !== undefined)
		const flatText = flat.layers.find(layer => layer.text !== undefined)

		expect(turnedText?.textMatrix?.[0]).toBeCloseTo(0.5, 6)
		expect(flatText?.textMatrix?.[0]).toBeCloseTo(1, 6)
		expect(flatText?.matrix[0]).toBeCloseTo(0.5, 6)
	})
})

describe("3D text and shadows", () => {
	const scene = (prst: string, rot: string = ""): string =>
		`<a:scene3d><a:camera prst="${prst}">${rot}</a:camera><a:lightRig rig="threePt" dir="t"/></a:scene3d>`
	const text = (bodyPr: string): string =>
		`<p:txBody><a:bodyPr>${bodyPr}</a:bodyPr><a:lstStyle/><a:p><a:r><a:t>Hello</a:t></a:r></a:p></p:txBody>`

	it("turns text by its own a:bodyPr camera while the shape stays flat, and says so", async () => {
		const { layers, report } = await render(
			shapeXml("", { text: text(scene("orthographicFront", '<a:rot lat="0" lon="3600000" rev="0"/>')) }),
			THEME,
			true
		)
		const textLayer = layers.find(layer => layer.text !== undefined)

		expect(layers[0]?.matrix).toEqual([1, 0, 0, 1, 100, 50])
		expect(textLayer?.matrix[0]).toBeCloseTo(1, 6)
		expect(textLayer?.textMatrix?.[0]).toBeCloseTo(0.5, 6)
		expect(report.toJSON().approximated).toMatchObject({ text3d: 1 })
	})

	it("turns text by its camera's revolution alone, exactly", async () => {
		const { layers, report } = await render(
			shapeXml("", { text: text(scene("orthographicFront", '<a:rot lat="0" lon="0" rev="5400000"/>')) }),
			THEME,
			true
		)
		const textLayer = layers.find(layer => layer.text !== undefined)
		const turned = textLayer?.textMatrix ?? []

		// A quarter turn clockwise about the box's centre: (100, 50) stays put.
		expect(layers[0]?.matrix).toEqual([1, 0, 0, 1, 100, 50])
		expect(turned[0]).toBeCloseTo(0, 6)
		expect(turned[1]).toBeCloseTo(1, 6)
		expect(turned[2]).toBeCloseTo(-1, 6)
		expect(turned[3]).toBeCloseTo(0, 6)
		expect(report.toJSON().approximated).toEqual({})
	})

	it("turns text by its camera's revolution over its tilt, as a shape's turn is", async () => {
		const { layers, report } = await render(
			shapeXml("", { text: text(scene("orthographicFront", '<a:rot lat="0" lon="3600000" rev="5400000"/>')) }),
			THEME,
			true
		)
		const turned = layers.find(layer => layer.text !== undefined)?.textMatrix ?? []

		// Halved along the text's own x, which the quarter turn then stands upright.
		expect(turned[0]).toBeCloseTo(0, 6)
		expect(turned[1]).toBeCloseTo(0.5, 6)
		expect(turned[2]).toBeCloseTo(-1, 6)
		expect(turned[3]).toBeCloseTo(0, 6)
		expect(report.toJSON().approximated).toEqual({ text3d: 1 })
	})

	it("reports bevelled or extruded text, which it draws flat", async () => {
		const bevel = await render(shapeXml("", { text: text('<a:sp3d><a:bevelT w="38100" h="38100"/></a:sp3d>') }), THEME, true)
		const plain = await render(shapeXml("", { text: text('<a:sp3d><a:bevelT prst="none"/></a:sp3d>') }), THEME, true)

		expect(bevel.report.toJSON().approximated).toMatchObject({ "text3d:sp3d": 1 })
		expect(plain.report.toJSON().approximated).toEqual({})
	})

	it("casts the face's outer shadow from the whole solid, under its sides", async () => {
		const { layers } = await render(
			shapeXml(
				'<a:effectLst><a:outerShdw dist="190500" dir="2700000"><a:srgbClr val="000000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw></a:effectLst>' +
					scene("obliqueBottomRight") +
					'<a:sp3d extrusionH="952500"/>'
			)
		)
		const drawing = layers[0]?.drawing as DrawingData
		const shadowed = [...Array(drawing.itemCount).keys()].filter(
			item => (drawing.itemInts[item * ITEM_INTS + ItemInt.SHADOW] ?? -1) >= 0
		)
		const items = pathItems(drawing)
		const slant = 30 * Math.SQRT1_2

		// One item carries it, drawn first: the face's outline joined with the sides that recede to the bottom right.
		expect(shadowed).toEqual([0])
		expect(items.at(-1)?.color).toBe(BLUE)
		expect(items[0]?.box[0]).toBeCloseTo(0, 3)
		expect(items[0]?.box[1]).toBeCloseTo(0, 3)
		expect(items[0]?.box[2]).toBeCloseTo(200 + slant, 3)
		expect(items[0]?.box[3]).toBeCloseTo(100 + slant, 3)
	})

	it("turns a mirrored shape by the camera unmirrored: the flip is the shape's, the camera the scene's", async () => {
		const camera = scene("isometricOffAxis1Right")
		const triangle = '<a:prstGeom prst="rtTriangle"><a:avLst/></a:prstGeom>'
		const plain = await render(shapeXml(camera, { geometry: triangle }))
		const flipped = await render(
			shapeXml(camera, { geometry: triangle }).replace("<a:xfrm>", '<a:xfrm flipH="1">'),
			THEME,
			false,
			xfrm(100 * EMU, 50 * EMU, 200 * EMU, 100 * EMU, { flipH: true })
		)
		const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = plain.layers[0]?.matrix ?? []
		const mirrored = flipped.layers[0]?.matrix ?? []

		// Latitude and longitude both turn: the projection shears, and a flip on either side of it would change the
		// shear's sign.
		expect(Math.abs(b)).toBeGreaterThan(0.1)
		expect(mirrored[0]).toBeCloseTo(a, 6)
		expect(mirrored[1]).toBeCloseTo(b, 6)
		expect(mirrored[2]).toBeCloseTo(c, 6)
		expect(mirrored[3]).toBeCloseTo(d, 6)
		expect(mirrored[4]).toBeCloseTo(e, 6)
		expect(mirrored[5]).toBeCloseTo(f, 6)

		// The outline is mirrored in the shape's own plane, before the camera turns it.
		// The face's points in drawing px, through its item's matrix.
		const face = (layer: (typeof plain.layers)[number] | undefined): number[] => {
			const drawing = layer?.drawing as DrawingData
			const [ma = 1, mb = 0, mc = 0, md = 1, me = 0, mf = 0] = Array.from(drawing.itemFloats.subarray(0, 6))
			const points = pathPoints(drawing)[0]?.points ?? []

			return points.map((value, k) =>
				k % 2 === 0 ? ma * value + mc * (points[k + 1] ?? 0) + me : mb * (points[k - 1] ?? 0) + md * value + mf
			)
		}
		const outline = face(plain.layers[0])
		const mirroredOutline = face(flipped.layers[0])
		const xs = (points: readonly number[]): number[] =>
			points
				.filter((_, k) => k % 2 === 0)
				.map(x => Math.round(x * 1000) / 1000)
				.sort((p, q) => p - q)

		expect(outline.length).toBeGreaterThan(0)
		expect(xs(mirroredOutline)).toEqual(xs(outline.map((value, k) => (k % 2 === 0 ? 200 - value : value))))
	})
})

describe("3D drawn flat inside groups and SmartArt", () => {
	const BEVEL = '<a:sp3d><a:bevelT w="63500" h="25400"/></a:sp3d>'
	const TILT =
		'<a:scene3d><a:camera prst="orthographicFront"><a:rot lat="0" lon="3600000" rev="0"/></a:camera><a:lightRig rig="threePt" dir="t"/></a:scene3d>'
	const FACE_ON = '<a:scene3d><a:camera prst="orthographicFront"/><a:lightRig rig="threePt" dir="t"/></a:scene3d><a:sp3d/>'
	const childXml = (id: number, spPrExtra: string, extra: string = ""): string =>
		`<p:sp><p:nvSpPr><p:cNvPr id="${String(id)}" name="c${String(id)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>` +
		`<a:xfrm><a:off x="0" y="0"/><a:ext cx="${String(100 * EMU)}" cy="${String(50 * EMU)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
		`<a:solidFill><a:srgbClr val="4472C4"/></a:solidFill>${spPrExtra}</p:spPr>${extra}</p:sp>`

	const camera = (preset: string): string => `<a:scene3d><a:camera prst="${preset}"/><a:lightRig rig="threePt" dir="t"/></a:scene3d>`

	async function renderGroup(
		children: readonly string[],
		theme: string = THEME,
		props: readonly (ShapePropsEdit | undefined)[] = []
	): Promise<RenderReport> {
		const groupBox = xfrm(0, 0, 100 * EMU, 50 * EMU, { chX: 0, chY: 0, chCx: 100 * EMU, chCy: 50 * EMU })
		const markup =
			'<p:grpSp><p:nvGrpSpPr><p:cNvPr id="2" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr>' +
			`<a:xfrm><a:off x="0" y="0"/><a:ext cx="${String(100 * EMU)}" cy="${String(50 * EMU)}"/><a:chOff x="0" y="0"/><a:chExt cx="${String(100 * EMU)}" cy="${String(50 * EMU)}"/></a:xfrm>` +
			`</p:grpSpPr>${children.join("")}</p:grpSp>`
		const fixture = renderServices({ parts: { [THEME_PART]: theme, [SLIDE_PART]: part(markup) } })
		const document = fixture.documents.get(SLIDE_PART) as XmlDocument
		const deck = deckOf(
			[],
			[],
			[
				{
					id: 2,
					name: "G",
					hidden: false,
					kind: "grpSp",
					xfrm: groupBox,
					src: src(fixture, SLIDE_PART, elementById(document, 2)),
					children: children.map((_, k) => ({
						id: 3 + k,
						name: `c${String(3 + k)}`,
						hidden: false,
						kind: "sp" as const,
						xfrm: xfrm(0, 0, 100 * EMU, 50 * EMU),
						src: src(fixture, SLIDE_PART, elementById(document, 3 + k)),
						...(props[k] === undefined ? {} : { props: props[k] })
					}))
				}
			]
		)
		const report = new RenderReport()

		await renderSlide(deck, SLIDE, fixture.services, SLICING, report)

		return report
	}

	it("reports a group's children whose own 3D shows, drawn flat", async () => {
		const report = await renderGroup([
			childXml(3, BEVEL),
			childXml(4, TILT),
			childXml(5, `${camera("obliqueTopRight")}<a:sp3d extrusionH="76200"/>`),
			childXml(6, FACE_ON),
			childXml(
				7,
				"",
				'<p:txBody><a:bodyPr><a:scene3d><a:camera prst="orthographicFront"><a:rot lat="0" lon="0" rev="2700000"/></a:camera><a:lightRig rig="threePt" dir="t"/></a:scene3d></a:bodyPr><a:p/></p:txBody>'
			)
		])

		expect(report.toJSON().approximated).toMatchObject({ "group:child3d": 4 })
	})

	it("reports a group child's 3D from the theme effect style it references", async () => {
		const theme = THEME.replace(
			'<a:effectStyle><a:effectLst><a:glow rad="63500"><a:schemeClr val="phClr"/></a:glow></a:effectLst></a:effectStyle>',
			`<a:effectStyle><a:effectLst/>${BEVEL}</a:effectStyle>`
		)
		const style =
			'<p:style><a:lnRef idx="0"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef>' +
			'<a:effectRef idx="3"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"/></p:style>'
		const styled = await renderGroup([childXml(3, "", style)], theme)
		const overridden = await renderGroup([childXml(3, "<a:sp3d/>", style)], theme)

		expect(styled.toJSON().approximated).toMatchObject({ "group:child3d": 1 })
		expect(overridden.toJSON().approximated).not.toHaveProperty("group:child3d")
	})

	it("reports nothing for face-on or absent 3D in a group", async () => {
		const report = await renderGroup([childXml(3, FACE_ON), childXml(4, "")])

		expect(report.toJSON().approximated).not.toHaveProperty("group:child3d")
	})

	const EXTRUDED = '<a:sp3d extrusionH="76200"/>'
	// 3D a shape on its own draws flat and reports nothing for, and 3D it draws.
	const DRAWN_FLAT = [
		camera("legacyObliqueFront"),
		camera("legacyPerspectiveFront"),
		camera("legacyObliqueTopRight"),
		`${camera("notAPreset")}${EXTRUDED}`,
		EXTRUDED,
		`${camera("orthographicFront")}${EXTRUDED}`,
		`${camera("legacyObliqueFront")}${EXTRUDED}`,
		'<a:sp3d><a:bevelT w="0" h="25400"/></a:sp3d>'
	]
	const DRAWN_3D = [
		`${camera("legacyObliqueTopRight")}${EXTRUDED}`,
		`${camera("legacyPerspectiveFront")}${EXTRUDED}`,
		`${camera("perspectiveFront")}${EXTRUDED}`
	]
	const reports3D = (report: RenderReport): string[] =>
		Object.keys(report.toJSON().approximated).filter(key => key.startsWith("scene3d") || key.startsWith("sp3d"))

	it("reports nothing for a group child's 3D that the shape on its own draws flat", async () => {
		const report = await renderGroup(
			[...DRAWN_FLAT.map((extra, k) => childXml(3 + k, extra)), childXml(3 + DRAWN_FLAT.length, "")],
			THEME,
			[...DRAWN_FLAT.map(() => undefined), { bevel: { prst: "circle", w: 0, h: 0 } }]
		)

		expect(report.toJSON().approximated).not.toHaveProperty("group:child3d")

		for (const extra of DRAWN_FLAT) expect(reports3D((await render(shapeXml(extra))).report)).toEqual([])
		expect(reports3D((await render(shapeXml(""), THEME, false, BOX, { bevel: { prst: "circle", w: 0, h: 0 } })).report)).toEqual([])
	})

	it("reports a group child's extrusion that a slanting or perspective camera shows", async () => {
		const report = await renderGroup(DRAWN_3D.map((extra, k) => childXml(3 + k, extra)))

		expect(report.toJSON().approximated).toMatchObject({ "group:child3d": DRAWN_3D.length })

		for (const extra of DRAWN_3D) expect(reports3D((await render(shapeXml(extra))).report)).not.toEqual([])
	})

	it("reports a group child's material that the shape on its own does not draw", async () => {
		const material = '<a:sp3d prstMaterial="legacyWireframe"/>'
		const report = await renderGroup([childXml(3, material), childXml(4, '<a:sp3d prstMaterial="warmMatte"/>')])

		expect(report.toJSON().approximated).toMatchObject({ "group:child3d": 1 })
		expect(reports3D((await render(shapeXml(material))).report)).not.toEqual([])
	})

	it("reads no style 3D for a group child under an edited bevel, as the shape on its own", async () => {
		const styledTheme = (effect: string): string =>
			THEME.replace(
				'<a:effectStyle><a:effectLst><a:glow rad="63500"><a:schemeClr val="phClr"/></a:glow></a:effectLst></a:effectStyle>',
				`<a:effectStyle><a:effectLst/>${effect}</a:effectStyle>`
			)
		const style =
			'<p:style><a:lnRef idx="0"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef>' +
			'<a:effectRef idx="3"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"/></p:style>'
		const extruded = styledTheme(`${camera("legacyObliqueTopRight")}${EXTRUDED}`)
		const turned = styledTheme(TILT)
		const sized = { bevel: { prst: "circle", w: 0, h: 0 } } as const

		const cases: readonly [string, ShapePropsEdit][] = [
			[extruded, { bevel: "none" }],
			[extruded, sized],
			[turned, sized]
		]

		for (const [theme, props] of cases) {
			expect((await renderGroup([childXml(3, "", style)], theme)).toJSON().approximated).toMatchObject({ "group:child3d": 1 })
			expect((await renderGroup([childXml(3, "", style)], theme, [props])).toJSON().approximated).not.toHaveProperty("group:child3d")
			expect(reports3D((await render(shapeXml("", { style }), theme, false, BOX, props)).report)).toEqual([])
		}
	})

	it("reports a SmartArt drawing's shapes whose own 3D shows, drawn flat", async () => {
		const shape = (k: number, spPrExtra: string): string =>
			`<dsp:sp modelId="{${String(k)}}"><dsp:nvSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvSpPr/></dsp:nvSpPr><dsp:spPr><a:xfrm><a:off x="${String(k * 60 * EMU)}" y="0"/>` +
			`<a:ext cx="${String(50 * EMU)}" cy="${String(50 * EMU)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="4472C4"/></a:solidFill>${spPrExtra}</dsp:spPr></dsp:sp>`
		const drawing =
			`<dsp:drawing ${NS}><dsp:spTree><dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr><dsp:grpSpPr/>` +
			`${shape(0, BEVEL)}${shape(1, FACE_ON)}${shape(2, TILT)}</dsp:spTree></dsp:drawing>`
		const fixture = renderServices({ parts: { [THEME_PART]: THEME, "/ppt/diagrams/drawing1.xml": drawing } })
		const deck = deckOf(
			[],
			[],
			[
				{
					id: 4,
					name: "Diagram",
					hidden: false,
					kind: "frame",
					xfrm: xfrm(0, 0, 170 * EMU, 50 * EMU),
					frame: {
						kind: "smartart",
						data: "/ppt/diagrams/data1.xml",
						layout: "",
						style: "",
						colors: "",
						drawing: "/ppt/diagrams/drawing1.xml"
					}
				}
			]
		)
		const report = new RenderReport()

		await renderSlide(deck, SLIDE, fixture.services, SLICING, report)

		expect(report.toJSON().approximated).toMatchObject({ "smartart:3d": 2 })
	})
})

describe("item positions after 3D insertions", () => {
	// Sides inserted at 0, then bands before what was item 3 (item 5 once the two sides stand before it).
	const inserted = [
		{ at: 0, count: 2 },
		{ at: 5, count: 3 }
	]

	it("moves an overlay past the sides, and past the bands when it stood at or after the text cut", () => {
		expect(shiftedItem(0, inserted)).toBe(2)
		expect(shiftedItem(2, inserted)).toBe(4)
		expect(shiftedItem(3, inserted)).toBe(8)
		expect(shiftedItem(4, inserted)).toBe(9)
		expect(shiftedItem(3, [])).toBe(3)
	})
})
