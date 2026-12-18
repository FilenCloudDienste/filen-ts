import { describe, expect, it } from "vitest"
import { curvePath, polylinePath, type EditablePath } from "../core/anim/motionEdit"
import { emitPptx } from "../core/pptx/write/emit"
import { presetProgram } from "../core/drawingml/geometry/evaluate"
import { galleryIcon } from "../core/presentation/edit/commands/galleryIcons"
import { SHAPE_GALLERY, galleryPresetOf, insertFreeformOp, insertShapeOp } from "../core/presentation/edit/commands/insert"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode } from "../core/presentation/model"
import { odpBytes } from "./odpFixtures"
import { changes, entriesOf, odpApplier, openOdpDeck, saveDeck, slideAt, text as odpText } from "./odpWriteFixtures"
import { tableDeck } from "./presentationObjectsFixtures"
import { editHarness } from "./presentationEditFixtures"
import { openDeck, partsOf, saveEdits, slideNode, text } from "./pptxWriteFixtures"

// The Shapes gallery: PowerPoint's groups (lines with arrowheads, rectangles, basic shapes, block arrows, equation
// shapes, flowchart, stars and banners, callouts, action buttons) and the Curve, Freeform and Scribble tools, each
// inserted as one op, written in pptx and ODP and read back.

const EDIT = { emit: emitPptx } as never

function drawn(path: EditablePath | { reason: string }): EditablePath {
	if ("reason" in path) throw new Error(path.reason)

	return path
}

// Slide fractions: a closed curve through three points, an open polyline.
const CLOSED_CURVE = drawn(
	curvePath(
		[
			{ x: 0.2, y: 0.2 },
			{ x: 0.5, y: 0.6 },
			{ x: 0.3, y: 0.7 }
		],
		true
	)
)
const OPEN_STROKE = drawn(
	polylinePath([
		{ x: 0.1, y: 0.1 },
		{ x: 0.4, y: 0.15 },
		{ x: 0.45, y: 0.5 }
	])
)

function byName(shapes: readonly ShapeNode[], prefix: string): ShapeNode | undefined {
	return shapes.find(shape => shape.name?.startsWith(prefix) === true)
}

describe("the shapes gallery", () => {
	it("offers PowerPoint's groups, every entry a preset the geometry engine draws", () => {
		expect(Object.keys(SHAPE_GALLERY)).toEqual([
			"lines",
			"rectangles",
			"basic",
			"arrows",
			"equation",
			"flowchart",
			"stars",
			"callouts",
			"actionButtons"
		])

		const items = Object.values(SHAPE_GALLERY).flat()

		expect(items.length).toBeGreaterThan(160)
		expect(new Set(items).size).toBe(items.length)

		for (const item of items) {
			expect(presetProgram(galleryPresetOf(item, "pptx")), item).toBeDefined()

			const icon = galleryIcon(item)

			expect(icon?.paths.length, item).toBeGreaterThan(0)
			expect(
				icon?.paths.every(path => path.d.startsWith("M")),
				item
			).toBe(true)
		}

		// A line's arrowheads are drawn on its icon.
		expect(galleryIcon("lineDoubleArrow")?.paths.length).toBe((galleryIcon("line")?.paths.length ?? 0) + 1)
		expect(galleryIcon("lineDoubleArrow")?.paths.at(-1)?.d.match(/M/g)?.length).toBe(2)
		expect(galleryPresetOf("lineArrow", "odp")).toBe("line")
	})

	it("inserts lines with arrowheads, action buttons with their jumps, and drawn freeforms into pptx", async () => {
		const h = await editHarness(tableDeck(), EDIT)
		const deck = h.session.deck
		const slide = deck.slides[0] as never
		const ops: DeckOp[] = [
			insertShapeOp(deck, slide, "lineDoubleArrow", 0),
			insertShapeOp(deck, slide, "actionButtonForwardNext", 0),
			insertShapeOp(deck, slide, "actionButtonHelp", 0),
			insertShapeOp(deck, slide, "flowChartDecision", 0),
			insertShapeOp(deck, slide, "wedgeRoundRectCallout", 0),
			insertFreeformOp(deck, slide, "curve", CLOSED_CURVE, 0) as DeckOp,
			insertFreeformOp(deck, slide, "scribble", OPEN_STROKE, 0) as DeckOp
		]
		let revision = 0

		for (const op of ops) {
			const result = await h.command(op)

			expect(result.ok).toBe(true)
			revision = (result as { revision: number }).revision
		}

		const saved = await saveEdits(h, revision)
		const xml = text((await partsOf(saved)).get("ppt/slides/slide1.xml"))

		expect(xml).toContain('<a:prstGeom prst="straightConnector1">')
		expect(xml).toContain('<a:headEnd type="triangle"')
		expect(xml).toContain('<a:tailEnd type="triangle"')
		expect(xml).toContain('<a:prstGeom prst="flowChartDecision">')
		expect(xml).toContain("ppaction://hlinkshowjump?jump=nextslide")
		expect(xml).toContain("<a:custGeom>")
		expect(xml).toContain('fill="none"')

		const shapes = slideNode(await openDeck(saved), 0).shapes
		const arrow = byName(shapes, "Straight Arrow Connector")

		expect(arrow?.kind).toBe("cxnSp")
		expect(byName(shapes, "Action Button: Go Forward or Next")?.actions?.click).toMatchObject({ kind: "internal", jump: "next" })
		expect(byName(shapes, "Action Button: Help")?.actions?.click).toBeUndefined()

		const scribble = byName(shapes, "Freeform: Scribble")

		// The closed curve is filled, the open stroke a line only.
		expect(xml.match(/<a:custGeom>/g)).toHaveLength(2)
		expect(xml).toMatch(
			/<a:path w="\d+" h="\d+" fill="norm"[^>]*>(?:(?!<\/a:path>).)*<a:cubicBezTo>(?:(?!<\/a:path>).)*<a:close\/><\/a:path>/
		)
		expect(xml).toMatch(/<a:path w="\d+" h="\d+" fill="none"[^>]*>(?:(?!<a:close|<\/a:path>).)*<\/a:path>/)
		expect(byName(shapes, "Freeform: Shape")).toBeDefined()
		// The open stroke's box is its extent on the slide.
		expect(scribble?.xfrm).toMatchObject({
			x: Math.round(0.1 * deck.size.cx),
			y: Math.round(0.1 * deck.size.cy),
			cx: Math.round(0.45 * deck.size.cx) - Math.round(0.1 * deck.size.cx),
			cy: Math.round(0.5 * deck.size.cy) - Math.round(0.1 * deck.size.cy)
		})
	})

	it("inserts them into an ODP deck, written whole and read back", async () => {
		const opened = await openOdpDeck(odpBytes({ body: '<draw:page draw:name="One" draw:master-page-name="M"></draw:page>' }))
		const apply = odpApplier(opened)
		const node = slideAt(opened, 0)
		const deck = opened.deck

		for (const op of [
			insertShapeOp(deck, node.ref, "lineArrow", 0),
			insertShapeOp(deck, node.ref, "actionButtonBackPrevious", 0),
			insertShapeOp(deck, node.ref, "flowChartMagneticDisk", 0),
			insertShapeOp(deck, node.ref, "borderCallout2", 0),
			insertFreeformOp(deck, node.ref, "freeform", CLOSED_CURVE, 0),
			insertFreeformOp(deck, node.ref, "scribble", OPEN_STROKE, 0)
		])
			expect(apply(op ?? (undefined as never))).toBeUndefined()

		const { outcome, bytes } = await saveDeck(opened, changes())

		expect(JSON.stringify(outcome)).toContain("written")

		const entries = await entriesOf(bytes)
		const content = odpText(entries.get("content.xml"))

		// The arrowhead is a drawing resource the source's styles.xml takes.
		expect(odpText(entries.get("styles.xml"))).toContain("<draw:marker")

		expect(content).toContain("<draw:line")
		expect(content).toContain('draw:type="ooxml-flowChartMagneticDisk"')
		expect(content).toContain("previous-page")

		const shapes = slideAt(await openOdpDeck(bytes), 0).shapes

		expect(shapes).toHaveLength(6)
		expect(shapes[0]?.props?.ln).toMatchObject({ tail: { type: "triangle" } })
		expect(shapes[1]?.actions?.click).toMatchObject({ kind: "internal", jump: "previous" })
		expect(shapes[4]?.props?.geometry?.kind).toBe("custom")
		expect(shapes[5]?.props?.geometry?.kind).toBe("custom")
	})

	it("refuses a drawn path of fewer than two points", () => {
		const deck = { size: { cx: 9_144_000, cy: 6_858_000 }, format: "pptx" as const }

		expect(
			insertFreeformOp(deck, 1 as never, "scribble", { xs: [0.5], ys: [0.5], curves: [], controls: [], closed: false }, 0)
		).toBeUndefined()
	})
})
