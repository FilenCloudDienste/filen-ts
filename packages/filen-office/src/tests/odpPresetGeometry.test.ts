import { describe, expect, it } from "vitest"
import { bytesSource, memorySink } from "@filen/office/core/opc"
import { openOdp } from "../core/odp/read/document"
import { odfPresetGeometry, presetOfOdfType } from "../core/odf/presetShapes"
import { writeFreshOdp } from "../core/odp/write/fresh"
import { slideRef, type Geometry, type ShapeNode, type SlideRef, type Xfrm } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { FIXTURE_FIRST_SLIDE, fixtureDeck } from "./fixtures/presentation/deck"
import { presetProgram } from "../core/drawingml/geometry/evaluate"
import { PRESET_GEOMETRY } from "../core/drawingml/geometry/presets.generated"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { freshFromPptx } from "./odpWriteFreshFixtures"
import { entriesOf, openOdpDeck, text } from "./odpWriteFixtures"
import { buildPptx, sp } from "./pptxFixtures"

// DrawingML presets as ODF custom shapes (ODF 1.3 Part 3 §19.145, §19.167): a type that draws the same outline, else
// LibreOffice's ooxml-<preset> with the outline evaluated for the box, and read back as the preset with its adjustments.

const WIDE: Xfrm = { x: 914_400, y: 914_400, cx: 3_600_000, cy: 1_800_000, rot: 0, flipH: false, flipV: false }

function shape(id: number, name: string, geometry: Geometry, xfrm: Xfrm = WIDE): ShapeNode {
	return { id, name, hidden: false, kind: "sp", xfrm, props: { geometry } }
}

function preset(name: string, ...guides: [string, number][]): Geometry {
	return { kind: "preset", preset: name, guides: guides.map(([guide, value]) => ({ name: guide, formula: `val ${value}` })) }
}

async function convert(shapes: ShapeNode[]) {
	const deck = fixtureDeck(1)
	const slide = deck.nodes.get(slideRef(FIXTURE_FIRST_SLIDE))

	if (slide === undefined) throw new Error("fixture slide missing")

	slide.shapes.push(...shapes)

	const sink = memorySink()
	const written = await writeFreshOdp(deck, { theme: () => undefined, picture: () => Promise.resolve(undefined) }, sink)

	if ("kind" in written) throw new Error(`refused ${written.reason}`)

	const content = text((await entriesOf(sink.bytes())).get("content.xml"))
	const opened = await openOdp(bytesSource(sink.bytes()))

	if (opened.kind !== "opened") throw new Error(opened.reason)

	await opened.parts.parseAll()

	const page = opened.deck.nodes.get(opened.deck.slides[0] ?? slideRef(0))
	const back = (name: string): ShapeNode | undefined => page?.shapes.find(each => each.name === name)
	const geometryOf = (name: string): string =>
		new RegExp(`<draw:custom-shape [^>]*draw:name="${name}"[\\s\\S]*?(<draw:enhanced-geometry [^>]*>)`, "u").exec(content)?.[1] ?? ""

	return { report: written.report, back, geometryOf }
}

describe("a trapezoid on ODP", () => {
	it("is ODF's trapezoid turned upside down, with its inset on the width, and reads back as written", async () => {
		const { back, geometryOf, report } = await convert([
			shape(50, "Plain", preset("trapezoid")),
			shape(51, "Flipped", preset("trapezoid"), { ...WIDE, flipV: true }),
			shape(52, "Adjusted", preset("trapezoid", ["adj", 40000]))
		])

		// 25000 of the shorter side (half the width) is 2700 of 21600 across.
		expect(geometryOf("Plain")).toContain('draw:type="trapezoid" draw:modifiers="2700" draw:mirror-vertical="true"')
		expect(geometryOf("Flipped")).not.toContain("draw:mirror-vertical")
		expect(geometryOf("Adjusted")).toContain('draw:modifiers="4320" draw:mirror-vertical="true"')
		expect(back("Plain")?.props?.geometry).toEqual(preset("trapezoid"))
		expect(back("Plain")?.xfrm?.flipV).toBe(false)
		expect(back("Flipped")?.xfrm?.flipV).toBe(true)
		expect(back("Adjusted")?.props?.geometry).toEqual(preset("trapezoid", ["adj", 40000]))
		expect(report.approximated).not.toHaveProperty("outline trapezoid")
	})

	it("writes an adjustment ODF's trapezoid cannot hold (out of its range) as the evaluated outline, and reads it back", async () => {
		const { back, geometryOf } = await convert([shape(58, "Negative", preset("trapezoid", ["adj", -25001]))])

		expect(geometryOf("Negative")).toContain('draw:type="ooxml-trapezoid" draw:modifiers="-25001"')
		expect(back("Negative")?.props?.geometry).toEqual(preset("trapezoid", ["adj", -25001]))
	})

	it("reads an ODF trapezoid without a mirror as DrawingML's flipped, its default inset measured on the width", () => {
		expect(presetOfOdfType("trapezoid", [], 200, 100)).toEqual({
			preset: "trapezoid",
			guides: [{ name: "adj", formula: "val 50000" }],
			invertsV: true
		})
		expect(presetOfOdfType("trapezoid", [], 100, 100)).toEqual({ preset: "trapezoid", guides: [], invertsV: true })
	})
})

describe("an ODF type's modifiers as its preset's adjustments", () => {
	const guidesOf = (type: string, modifiers: number[], w: number, h: number): Record<string, number> =>
		Object.fromEntries(
			(presetOfOdfType(type, modifiers, w, h)?.guides ?? []).map(guide => [guide.name, Number(guide.formula.replace("val ", ""))])
		)

	// The corners LibreOffice draws: the right arrow's head starts at 5000 of 21600 across, its shaft 9000 down.
	it.each([
		["right-arrow", [5000, 9000], 200, 100, { adj1: 16667, adj2: 153704 }],
		["left-arrow", [16600, 9000], 200, 100, { adj1: 16667, adj2: 153704 }],
		["up-arrow", [16600, 9000], 100, 200, { adj1: 16667, adj2: 153704 }],
		["down-arrow", [5000, 9000], 100, 200, { adj1: 16667, adj2: 153704 }],
		// Beyond the box: as deep as it.
		["right-arrow", [-5000, 5400], 200, 100, { adj2: 200000 }],
		["round-rectangle", [10800], 400, 100, { adj: 50000 }],
		["round-rectangle", [0], 400, 100, { adj: 0 }],
		["round-rectangle", [20000], 400, 100, { adj: 50000 }],
		["octagon", [3000], 400, 100, { adj: 13889 }],
		["cross", [2700], 400, 100, { adj: 12500 }],
		["frame", [2000], 400, 100, { adj1: 9259 }],
		["ring", [6000], 100, 100, { adj: 27778 }],
		["isosceles-triangle", [0], 400, 100, { adj: 0 }],
		["hexagon", [2500], 200, 100, { adj: 23148 }],
		["parallelogram", [10800], 200, 100, { adj: 100000 }],
		["smiley", [16515], 100, 100, { adj: 0 }],
		["smiley", [15510], 100, 100, { adj: -4653 }]
	] as const)("reads %s %j on a box %i by %i", (type, modifiers, w, h, guides) => {
		expect(guidesOf(type, [...modifiers], w, h)).toEqual(guides)
	})

	it.each([
		// Heads and corners a quarter of the width (or height), where DrawingML's are of the shorter side.
		["right-arrow", { adj2: 25000 }, { adj2: 100000 }],
		["left-arrow", { adj2: 25000 }, { adj2: 100000 }],
		["up-arrow", { adj2: 25000 }, { adj2: 25000 }],
		["hexagon", {}, { adj: 100000 }],
		["parallelogram", {}, { adj: 100000 }],
		["round-rectangle", {}, {}],
		["octagon", {}, {}],
		["cross", {}, {}],
		["frame", {}, {}],
		["ring", {}, {}],
		["isosceles-triangle", {}, {}],
		["smiley", {}, {}],
		["ellipse", {}, {}]
	])("draws %s without modifiers as LibreOffice does by default, on a square and on a wide box", (type, square, wide) => {
		expect(guidesOf(type, [], 100, 100)).toEqual(square)
		expect(guidesOf(type, [], 400, 100)).toEqual(wide)
		expect(guidesOf(type, [Number.NaN], 400, 100)).toEqual(wide)
	})

	it("leaves out LibreOffice's written defaults", () => {
		expect(guidesOf("octagon", [6326], 400, 100)).toEqual({})
		expect(guidesOf("round-rectangle", [3600], 400, 100)).toEqual({})
		expect(guidesOf("smiley", [18520], 100, 100)).toEqual({})
		expect(guidesOf("right-arrow", [16200, 5400], 200, 100)).toEqual({})
		expect(guidesOf("right-arrow", [16200, 5400], 0, 100)).toEqual({})
	})
})

describe("presets without an ODF type, or adjusted, on ODP", () => {
	it("writes flowChartManualOperation as ODF's manual operation", async () => {
		const { back, geometryOf } = await convert([shape(53, "Manual", preset("flowChartManualOperation"))])

		expect(geometryOf("Manual")).toContain('draw:type="flowchart-manual-operation"')
		expect(back("Manual")?.props?.geometry).toEqual(preset("flowChartManualOperation"))
	})

	it("writes the outline evaluated for the box as ooxml-<preset> and reads back the preset with its adjustments", async () => {
		const shapes = [
			shape(54, "Rounded", preset("roundRect", ["adj", 40000])),
			shape(55, "Pie", preset("pie", ["adj1", 16_200_000], ["adj2", 1_800_000])),
			shape(56, "BentUp", preset("bentUpArrow")),
			shape(57, "Can", preset("can", ["adj", 30000]), { ...WIDE, flipH: true })
		]
		const { back, geometryOf, report } = await convert(shapes)

		expect(geometryOf("Rounded")).toMatch(
			/svg:viewBox="0 0 10000 5000" draw:text-areas="[\d ]+" draw:type="ooxml-roundRect" draw:modifiers="40000"/u
		)
		expect(geometryOf("Pie")).toContain('draw:type="ooxml-pie" draw:modifiers="16200000 1800000"')
		// An unstroked body, an unstroked lid lightened (path fill lighten) and an outline without a fill.
		expect(geometryOf("Can")).toMatch(/draw:mirror-horizontal="true" draw:enhanced-path="S M [^"]* N J S M [^"]* N F M [^"]* N"/u)
		// The rounded rectangle's corner: 40000 of the 5000 short side, so its first line starts 2000 in.
		expect(geometryOf("Rounded")).toContain('draw:enhanced-path="M 0 2000 C')

		for (const each of shapes) {
			expect(back(each.name)?.props?.geometry, each.name).toEqual(each.props?.geometry)
			expect(back(each.name)?.xfrm, each.name).toEqual(each.xfrm)
		}

		expect(Object.keys(report.approximated).filter(what => what.startsWith("outline"))).toEqual([])
	})

	it("starts a line drawn after a close from where the closed figure began, as LibreOffice draws nothing after Z", () => {
		const geometry = odfPresetGeometry("accentCallout1", [], WIDE) ?? ""
		const path = /draw:enhanced-path="([^"]*)"/u.exec(geometry)?.[1] ?? ""

		// The accent bar: moveTo, close, lineTo in ECMA-376.
		expect(path).not.toMatch(/Z L/u)
		expect(path).toMatch(/M (-?\d+) (-?\d+) Z M \1 \2 L/u)
	})

	it("writes a text area with its left above its right and its top above its bottom (pie's rect swaps them)", () => {
		const geometry = odfPresetGeometry("pie", [], WIDE) ?? ""
		const [l, t, r, b] = (/draw:text-areas="([^"]*)"/u.exec(geometry)?.[1] ?? "").split(" ").map(Number)

		expect(l).toBeLessThanOrEqual(r ?? 0)
		expect(t).toBeLessThanOrEqual(b ?? 0)
	})

	it("ignores modifiers that equal the preset's defaults", () => {
		expect(presetOfOdfType("ooxml-roundRect", [16667], 100, 50)).toEqual({ preset: "roundRect", guides: [], invertsV: false })
		expect(presetOfOdfType("ooxml-notAPreset", [1], 100, 50)).toBeUndefined()
	})

	it("refuses no preset the renderer draws", () => {
		expect(odfPresetGeometry("notAPreset", [], WIDE)).toBeUndefined()
		expect(odfPresetGeometry("upArrow", [], WIDE)).toContain('draw:type="ooxml-upArrow"')
	})
})

describe("a preset shape in an ODP moved, resized or turned over", () => {
	// "Rounded" is an outline this writer evaluated, as Save as ODP writes it.
	const SHAPES =
		'<draw:custom-shape draw:name="Trap" svg:x="2cm" svg:y="2cm" svg:width="10cm" svg:height="5cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="trapezoid" draw:modifiers="2700" draw:mirror-vertical="true"/></draw:custom-shape>' +
		'<draw:custom-shape draw:name="Hex" svg:x="2cm" svg:y="9cm" svg:width="6cm" svg:height="3cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="hexagon" draw:modifiers="3000" draw:mirror-horizontal="true"/></draw:custom-shape>' +
		'<draw:custom-shape draw:name="Arrow" svg:x="12cm" svg:y="2cm" svg:width="6cm" svg:height="3cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="right-arrow" draw:modifiers="16000 3000"/></draw:custom-shape>' +
		'<draw:custom-shape draw:name="Long" svg:x="2cm" svg:y="14cm" svg:width="6cm" svg:height="3cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="left-arrow" draw:modifiers="21600 5400"/></draw:custom-shape>' +
		`<draw:custom-shape draw:name="Rounded" svg:x="12cm" svg:y="9cm" svg:width="6cm" svg:height="3cm">${odfPresetGeometry("roundRect", [{ name: "adj", formula: "val 40000" }], { cx: 2_160_000, cy: 1_080_000, flipH: false, flipV: false }) ?? ""}</draw:custom-shape>`
	const geometry = (content: string, name: string): string =>
		new RegExp(`draw:name="${name}"[\\s\\S]*?(<draw:enhanced-geometry [^>]*>)`, "u").exec(content)?.[1] ?? ""

	it("keeps an ODF type and its adjustment and turns only its mirrors; writes an evaluated outline again; undoes to the source", async () => {
		const source = odpBytes({ body: `<draw:page draw:name="One" draw:master-page-name="M">${SHAPES}</draw:page>` })
		const d = await driveSession(source)
		const slide = d.session.deck.slides[0] as SlideRef
		const shapes = (await odpParts(d.session.deck)?.slide(slide))?.shapes ?? []
		const set = async (name: string, change: Partial<Xfrm>): Promise<void> => {
			const shape = shapes.find(each => each.name === name)

			expect(
				(
					await d.command({
						family: "shape",
						kind: "setXfrm",
						target: { slide, id: shape?.id as number },
						xfrm: { ...(shape?.xfrm as Xfrm), ...change }
					})
				).ok
			).toBe(true)
		}
		const content = async (bytes: Uint8Array | undefined): Promise<string> =>
			text((await entriesOf(bytes as Uint8Array)).get("content.xml"))
		const before = await content(source)

		await set("Trap", { cx: 1_800_000 })
		await set("Arrow", { cx: 3_000_000, cy: 2_000_000 })
		await set("Hex", { flipH: false, flipV: true })
		await set("Long", { cx: 2_160_000 / 4 })
		await set("Rounded", { cx: 3_600_000 })

		const savedOnce = await d.save()

		expect(savedOnce.result.kind).toBe("written")

		const after = await content(savedOnce.bytes)

		// The head keeps its length on the shorter side (51852 of it), which the type measures on the new width.
		expect(geometry(after, "Arrow")).toBe(
			geometry(before, "Arrow").replace('draw:modifiers="16000 3000"', 'draw:modifiers="14133.3 3000"')
		)
		// A head longer than the new width, which the type cannot hold: the outline evaluated.
		expect(geometry(after, "Long")).toContain('draw:type="ooxml-leftArrow" draw:modifiers="50000 200000"')
		// Square now: the trapezoid keeps its adjustment (25000 of the side), 5400 of 21600 across.
		expect(geometry(after, "Trap")).toBe(geometry(before, "Trap").replace('draw:modifiers="2700"', 'draw:modifiers="5400"'))
		expect(geometry(after, "Hex")).toBe(
			'<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="hexagon" draw:modifiers="3000" draw:mirror-vertical="true"/>'
		)
		// 40000 of the 3 cm short side: the corner starts 1.2 cm (1200 hundredths of a millimetre) down.
		expect(geometry(after, "Rounded")).toMatch(
			/svg:viewBox="0 0 10000 3000" [^>]*draw:type="ooxml-roundRect" draw:modifiers="40000"[^>]*draw:enhanced-path="M 0 1200 C/u
		)

		for (let k = 0; k < 5; k++) expect((await d.undo()).ok).toBe(true)

		const undone = await content((await d.save()).bytes)

		// (An outline saved evaluated stays one.)
		for (const name of ["Trap", "Hex", "Arrow", "Rounded"]) expect(geometry(undone, name), name).toBe(geometry(before, name))
	})
})

describe("the adjustments of a resized shape in an ODP", () => {
	const typed = (box: string, type: string, modifiers: string): string =>
		`<draw:custom-shape draw:name="Shape" svg:x="2cm" svg:y="2cm" ${box}><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="${type}" draw:modifiers="${modifiers}"/></draw:custom-shape>`
	const rounded = (radius: string): string =>
		`<draw:rect draw:name="Shape" svg:x="2cm" svg:y="2cm" svg:width="6cm" svg:height="3cm" draw:corner-radius="${radius}"/>`
	const resized = async (markup: string, change: Partial<Xfrm>) => {
		const d = await driveSession(odpBytes({ body: `<draw:page draw:name="One" draw:master-page-name="M">${markup}</draw:page>` }))
		const slide = d.session.deck.slides[0] as SlideRef
		const shapeOf = async (): Promise<ShapeNode | undefined> =>
			(await odpParts(d.session.deck)?.slide(slide))?.shapes.find(each => each.name === "Shape")
		const shape = await shapeOf()
		const xfrm = { ...(shape?.xfrm as Xfrm), ...change }

		expect((await d.command({ family: "shape", kind: "setXfrm", target: { slide, id: shape?.id as number }, xfrm })).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const { deck, parts } = await openOdpDeck(saved.bytes as Uint8Array)

		await parts.parseAll()

		const back = deck.nodes.get(deck.slides[0] as SlideRef)?.shapes.find(each => each.name === "Shape")

		expect(back?.props?.geometry).toEqual(shape?.props?.geometry)

		return { d, content: text((await entriesOf(saved.bytes as Uint8Array)).get("content.xml")) }
	}

	// Adjustments at the edge of a rounding step on the exact box, past it on the lengths the file holds.
	it.each([
		["parallelogram", "12649", 'svg:width="1.119cm" svg:height="1.031cm"', { cx: 394_869, cy: 363_816 }],
		["down-arrow", "10457 3450", 'svg:width="3.213cm" svg:height="9.436cm"', { cx: 2_836_748, cy: 8_331_015 }],
		// Flat: no adjustment shows on it.
		["right-arrow", "16000 3000", 'svg:width="6cm" svg:height="3cm"', { cy: 0 }]
	] as const)("saves a resized %s %s with the adjustments it had", async (type, modifiers, box, change) => {
		await resized(typed(box, type, modifiers), change)
	})

	it("writes the corner radius of a rectangle for its new shorter side, and the source's again once undone", async () => {
		const { d, content } = await resized(rounded("0.5cm"), { cx: 3_000_000, cy: 1_100_000 })

		// A sixth of 3.055556 cm.
		expect(content).toMatch(/draw:name="Shape"[^>]*draw:corner-radius="0\.50927cm"/u)
		expect((await d.undo()).ok).toBe(true)
		expect(text((await entriesOf((await d.save()).bytes as Uint8Array)).get("content.xml"))).toContain('draw:corner-radius="0.5cm"')
	})

	it("keeps the corner radius of a rectangle whose shorter side stays, and of one rounded whole", async () => {
		expect((await resized(rounded("0.5cm"), { cx: 3_000_000 })).content).toContain('draw:corner-radius="0.5cm"')
		expect((await resized(rounded("9cm"), { cy: 720_000 })).content).toContain('draw:corner-radius="9cm"')
	})

	it("keeps the share of a corner radius on a rectangle resized flat, a plain decimal, and the source's radius once undone", async () => {
		const { d, content } = await resized(rounded("0.5cm"), { cy: 0 })

		expect(content).toMatch(/draw:name="Shape"[^>]*draw:corner-radius="0\.0000000\d+cm"/u)
		expect((await d.undo()).ok).toBe(true)
		expect(text((await entriesOf((await d.save()).bytes as Uint8Array)).get("content.xml"))).toContain('draw:corner-radius="0.5cm"')
		await resized(rounded("0.5cm"), { cx: 0 })
		await resized(rounded("0.5cm"), { cx: 0, cy: 0 })
		// A radius too small for the share to count one.
		await resized(rounded("0.00001cm"), { cy: 0 })
	})
})

describe("every preset converted from pptx to ODP", () => {
	it("reads back as the preset it was, with its adjustments and flips", { timeout: 60_000 }, async () => {
		// Connectors convert as lines; the rest once plain, once adjusted (angles turned, fractions scaled) and flipped.
		const names = Object.keys(PRESET_GEOMETRY).filter(name => name !== "line" && !name.includes("Connector"))
		const expected = new Map<string, { readonly geometry: Geometry; readonly flipV: boolean }>()
		let markup = ""

		names.forEach((name, k) => {
			const program = presetProgram(name)

			if (program === undefined) return

			const angles = program.handles.flatMap(handle => (handle.polar && handle.refs[1] !== "" ? [handle.refs[1]] : []))
			const guides = program.adjustNames.map((adjust, i): [string, number] => {
				const value = program.adjustDefaults[i] ?? 0

				return [adjust, angles.includes(adjust) ? (value + 1_800_000) % 21_600_000 : Math.round(value * 0.7)]
			})

			for (const [variant, adjusted, flipV] of [
				["plain", false, false],
				["adjusted", true, true]
			] as const) {
				const shapeName = `${variant} ${name}`
				const avLst = adjusted ? guides.map(([adjust, value]) => `<a:gd name="${adjust}" fmla="val ${value}"/>`).join("") : ""

				expected.set(shapeName, {
					geometry: adjusted
						? preset(name, ...guides.filter((_, i) => guides[i]?.[1] !== program.adjustDefaults[i]))
						: preset(name),
					flipV
				})
				markup += sp(
					10 + expected.size,
					shapeName,
					undefined,
					`<a:xfrm${flipV ? ' flipV="1"' : ""}><a:off x="${(k % 8) * 1_450_000}" y="${Math.floor(k / 8) * 300_000}"/><a:ext cx="1300000" cy="${k % 2 === 0 ? 1_000_000 : 700_000}"/></a:xfrm>` +
						`<a:prstGeom prst="${name}"><a:avLst>${avLst}</a:avLst></a:prstGeom>`
				)
			}
		})

		const fresh = await freshFromPptx(buildPptx({ slides: [{ shapes: markup }] }))

		if ("kind" in fresh) throw new Error(fresh.reason)

		const opened = await openOdpDeck(fresh.bytes)
		const page = opened.deck.nodes.get(opened.deck.slides[0] ?? slideRef(0))
		const read = new Map((page?.shapes ?? []).map(each => [each.name, { geometry: each.props?.geometry, flipV: each.xfrm?.flipV }]))

		expect(Object.keys(fresh.report.approximated)).toEqual([])
		expect(read.size).toBe(expected.size)

		for (const [name, value] of expected) expect(read.get(name), name).toEqual(value)
	})
})

describe("a custom outline (a:custGeom) converted from pptx to ODP", () => {
	const style =
		'<a:solidFill><a:srgbClr val="3366CC"/></a:solidFill><a:ln w="19050"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln>'
	const custom = (id: number, name: string, geometry: string): string =>
		`<p:sp><p:nvSpPr><p:cNvPr id="${String(id)}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${String(id * 100_000)}" y="500000"/><a:ext cx="2400000" cy="1400000"/></a:xfrm><a:custGeom>${geometry}</a:custGeom>${style}</p:spPr></p:sp>`
	// A filled body in its own 200 × 100 space under an unfilled line in the box's EMU.
	const two =
		'<a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst><a:path w="200" h="100"><a:moveTo><a:pt x="0" y="50"/></a:moveTo><a:lnTo><a:pt x="100" y="0"/></a:lnTo><a:lnTo><a:pt x="200" y="50"/></a:lnTo><a:lnTo><a:pt x="100" y="100"/></a:lnTo><a:close/></a:path><a:path fill="none"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="1800000" y="1000000"/></a:lnTo></a:path></a:pathLst>'
	// Guides, an arc and a quadratic, the text rectangle a guide's.
	const arcs =
		'<a:avLst/><a:gdLst><a:gd name="hw" fmla="*/ w 1 2"/><a:gd name="hh" fmla="*/ h 1 2"/></a:gdLst><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="hw" b="hh"/><a:pathLst><a:path><a:moveTo><a:pt x="0" y="hh"/></a:moveTo><a:arcTo wR="hw" hR="hh" stAng="10800000" swAng="10800000"/><a:quadBezTo><a:pt x="hw" y="h"/><a:pt x="0" y="hh"/></a:quadBezTo><a:close/></a:path></a:pathLst>'
	// An unstroked darkened path.
	const shade =
		'<a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst><a:path w="10" h="10" stroke="0" fill="darken"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="10" y="0"/></a:lnTo><a:lnTo><a:pt x="10" y="10"/></a:lnTo><a:close/></a:path></a:pathLst>'

	it("writes each path for the box (fill and stroke flags, arcs as curves, guides evaluated) and reads back custom outlines", async () => {
		const fresh = await freshFromPptx(
			buildPptx({ slides: [{ shapes: custom(10, "Two", two) + custom(30, "Arcs", arcs) + custom(50, "Shade", shade) }] })
		)

		if ("kind" in fresh) throw new Error(fresh.reason)

		expect(fresh.report.approximated).toEqual({})

		const content = text((await entriesOf(fresh.bytes)).get("content.xml"))
		const outline = (name: string): string =>
			new RegExp(`draw:name="${name}"[\\s\\S]*?draw:enhanced-path="([^"]*)"`, "u").exec(content)?.[1] ?? ""

		// The body scaled from its 200 × 100 space onto the 6.67 × 3.89 cm box, then the unfilled line (F) in EMU.
		expect(outline("Two")).toBe("M 0 1944 L 3333 0 L 6667 1944 L 3333 3889 Z N F M 0 0 L 5000 2778 N")
		// The arc as cubic curves, the quadratic as itself; the text area the guides' (half the box).
		expect(outline("Arcs")).toMatch(/^M 0 1944 C [\d -]+ C [\d -]+ Q 3333 3889 0 1944 Z N$/u)
		expect(content).toMatch(/draw:name="Arcs"[\s\S]*?draw:text-areas="0 0 3333 1944"/u)
		expect(outline("Shade")).toBe("H S M 0 0 L 6667 0 L 6667 3889 Z N")

		const opened = await openOdpDeck(fresh.bytes)
		const page = opened.deck.nodes.get(opened.deck.slides[0] ?? slideRef(0))
		const geometry = (name: string): Geometry | undefined => page?.shapes.find(shape => shape.name === name)?.props?.geometry

		const twoPaths = geometry("Two")
		const shadePaths = geometry("Shade")

		expect(twoPaths?.kind).toBe("custom")
		expect(twoPaths?.kind === "custom" ? twoPaths.paths.map(path => path.fill) : undefined).toEqual(["norm", "none"])
		expect(shadePaths?.kind === "custom" ? shadePaths.paths[0]?.stroke : undefined).toBe(false)
	})
})
