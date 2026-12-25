import { describe, expect, it } from "vitest"
import type { ArtProperty } from "../core/doc/toDocx/officeArt"
import { bytesSource } from "../core/opc/index"
import { shapeGeometry } from "../core/ppt/officeArt"
import { pptToPptx } from "../core/ppt/toPptx"
import { buildPpt, concat, u16, u32 } from "./pptFixtures"

// The adjust values of built-in shapes (MS-ODRAW §2.3.6.10) as DrawingML guides. The expected numbers follow the
// shapes' formulas as LibreOffice draws them, and match what it writes when it converts such a .ppt to .pptx.

const WIDE = { w: 4000, h: 2000 }
const TALL = { w: 1000, h: 4000 }

function geometry(type: number, adjusts: readonly number[] = [], box?: { readonly w: number; readonly h: number }) {
	const properties = new Map<number, ArtProperty>(
		adjusts.map((value, index) => [0x0147 + index, { value: value >>> 0, complex: undefined }])
	)

	return shapeGeometry([properties], type, box)
}

function guides(type: number, adjusts?: readonly number[], box?: { readonly w: number; readonly h: number }): number[] {
	return [...(geometry(type, adjusts, box)?.xml ?? "").matchAll(/fmla="val (-?\d+)"/gu)].map(match => Number(match[1]))
}

// An IMsoArray (MS-ODRAW §2.2.51) of 8-byte points.
const points = (...coordinates: readonly number[]): Uint8Array =>
	concat(u16(coordinates.length / 2), u16(coordinates.length / 2), u16(8), ...coordinates.map(u32))

describe("the adjust values of a .ppt's or .doc's built-in shapes", () => {
	it("keeps what both formats measure alike, and names no guide a shape does not need", () => {
		expect(guides(2, [5400], WIDE)).toEqual([25000])
		expect(guides(10, [6326], WIDE)).toEqual([29287])
		for (const type of [2, 5, 10, 11, 16, 21, 23, 34, 47, 48, 84, 85, 95, 96, 183, 184, 185, 186, 187])
			expect(guides(type, [], WIDE)).toEqual([])
	})

	it("measures parallelogram and hexagon insets on the width, set or not", () => {
		for (const type of [7, 9]) {
			expect(guides(type, [5400], WIDE)).toEqual([50000])
			expect(guides(type, [], WIDE)).toEqual([50000])
			expect(guides(type, [], TALL)).toEqual([])
		}
	})

	it("measures a can's lid and a brace's curves on the height", () => {
		expect(guides(22, [], TALL)).toEqual([100000])
		expect(guides(22, [2700], WIDE)).toEqual([12500])
		expect(guides(88, [600, 4538], TALL)).toEqual([11111, 21009])
	})

	it("takes a folded corner's size from where it starts", () => {
		expect(guides(65, [], WIDE)).toEqual([12500])
		expect(guides(65, [16200], WIDE)).toEqual([25000])
	})

	it("draws a trapezoid wide at the top, its text between the slanted sides", () => {
		const { xml = "" } = geometry(8, [5400], WIDE) ?? {}

		expect(xml).toContain(
			'<a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="21600" y="0"/></a:lnTo><a:lnTo><a:pt x="16200" y="21600"/></a:lnTo><a:lnTo><a:pt x="5400" y="21600"/></a:lnTo><a:close/>'
		)
		expect(xml).toContain('<a:rect l="tl" t="tt" r="tr" b="tb"/>')
		expect(xml).toContain('<a:gd name="tl" fmla="*/ w 4750 21600"/>')
		// Without an adjust the same; past half the width the bottom is a point.
		expect(geometry(8)?.xml).toBe(xml)
		expect(geometry(8, [50000])?.xml).toContain('<a:pt x="10800" y="21600"/></a:lnTo><a:lnTo><a:pt x="10800" y="21600"/>')
	})

	it("points a callout's tail where the shape does", () => {
		expect(guides(61, [-3000, 30000], WIDE)).toEqual([-63889, 88889])
		expect(guides(62, [24005, -10781], WIDE)).toEqual([61134, -99912])
		expect(guides(106, [], WIDE)).toEqual([-43750, 70000])
	})

	it("writes a line callout from its text to its end", () => {
		// (x, y) from the end; DrawingML's are (y, x) from the text.
		expect(guides(47, [-10800, 27000, -2160, 5400], WIDE)).toEqual([25000, -10000, 125000, -50000])
	})

	it("measures an arrow's head from the end it points to, along the arrow", () => {
		expect(guides(13, [18000, 2000], WIDE)).toEqual([81481, 33333])
		expect(guides(66, [3600, 2000], WIDE)).toEqual([81481, 33333])
		expect(guides(67, [16200, 5400], TALL)).toEqual([50000, 100000])
		expect(guides(68, [5400, 5400], TALL)).toEqual([50000, 100000])
		// Only one of the two stored: the other has the binary format's default.
		expect(guides(13, [18000], WIDE)).toEqual([50000, 33333])
		expect(guides(13, [], WIDE)).toEqual([])
		expect(guides(15, [19440], WIDE)).toEqual([20000])
		expect(guides(55, [], WIDE)).toEqual([])
		expect(guides(55, [], TALL)).toEqual([25000])
	})

	it("carries triangles, cubes and bent connectors", () => {
		expect(guides(5, [2000], WIDE)).toEqual([9259])
		expect(guides(16, [10800], WIDE)).toEqual([50000])
		expect(guides(34, [-21], WIDE)).toEqual([-97])
		expect(guides(36, [0, 5400, 21600], WIDE)).toEqual([0, 25000, 100000])
	})

	it("reads a block arc's angle as degrees and mirrors it for its other end", () => {
		expect(guides(95, [-135 * 65536, 8100], { w: 10, h: 10 })).toEqual([13500000, 18900000, 12500])
	})

	it("draws an arc over its box, which holds the arc and not its ellipse", () => {
		const { xml = "" } = geometry(19) ?? {}

		// From the top to the right, about the box's lower left corner.
		expect(xml).toContain(
			'<a:path w="21600" h="21600" fill="none"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:arcTo wR="21600" hR="21600" stAng="16200000" swAng="5400000"/></a:path>'
		)

		// An arc whose vertices and geometry rectangle place its ellipse: the lower right quarter of one about (0, 0).
		const quarter = shapeGeometry(
			[
				new Map<number, ArtProperty>([
					[0x0145, { value: 0, complex: points(-21600, -21600, 21600, 21600) }],
					[0x0147, { value: 0, complex: undefined }],
					[0x0148, { value: 90 * 65536, complex: undefined }]
				])
			],
			19
		)

		expect(quarter?.xml).toContain('<a:pt x="21600" y="0"/></a:moveTo><a:arcTo wR="21600" hR="21600" stAng="0" swAng="5400000"/>')
	})

	it("reads an arc's ellipse from 16-bit vertices, whose corners may be negative or past 32767", () => {
		const arc = (...corners: readonly number[]) =>
			shapeGeometry(
				[
					new Map<number, ArtProperty>([
						[0x0145, { value: 0, complex: concat(u16(2), u16(2), u16(0xfff0), ...corners.map(u16)) }],
						[0x0147, { value: 0, complex: undefined }],
						[0x0148, { value: 90 * 65536, complex: undefined }]
					])
				],
				19
			)?.xml

		expect(arc(-21600, -21600, 21600, 21600)).toContain('<a:pt x="21600" y="0"/></a:moveTo><a:arcTo wR="21600" hR="21600"')
		expect(arc(0, 0, 43200, 43200)).toContain('<a:pt x="43200" y="21600"/></a:moveTo><a:arcTo wR="21600" hR="21600"')
		// No ellipse: the type's own.
		expect(arc(0, 0, 0, 0)).toContain('<a:pt x="21600" y="21600"/></a:moveTo><a:arcTo wR="21600" hR="21600"')
	})

	it("falls back to a square's proportions without a box, and keeps hostile values in range", () => {
		expect(guides(7, [5400])).toEqual([25000])
		expect(guides(7, [5400], { w: 4000, h: 0 })).toEqual([25000])
		expect(guides(7, [0x7fffffff], { w: 1_000_000, h: 1 })).toEqual([0x7fffffff])
		expect(guides(61, [-0x80000000, 0x7fffffff], WIDE)).toEqual([-0x7fffffff, 0x7fffffff])
	})

	it("says when a preset is drawn without the shape's adjustment", () => {
		expect(geometry(103, [16403, 20301, 5400], WIDE)?.standsIn).toBe(true)
		// Its default, and one written a little differently, are drawn as they are.
		expect(geometry(103, [12960, 19440, 7200], WIDE)?.standsIn).toBe(false)
		expect(geometry(76, [6500, 8600, 4300], WIDE)?.standsIn).toBe(false)
		expect(geometry(103, [], WIDE)?.standsIn).toBe(false)
		expect(geometry(13, [18000, 2000], WIDE)?.standsIn).toBe(false)
	})

	it("draws the freeforms of later PowerPoint versions from their vertices, one whose path names guides as its preset", () => {
		const freeform = (...coordinates: readonly number[]) =>
			shapeGeometry([new Map<number, ArtProperty>([[0x0145, { value: 0, complex: points(...coordinates) }]])], 100, WIDE)

		expect(freeform(0, 0, 21600, 0, 0, 21600)?.xml).toContain("<a:custGeom>")
		expect(freeform(0, 0, 0x80000002, 0, 0, 21600)).toMatchObject({ xml: expect.stringContaining("circularArrow"), standsIn: true })
		expect(geometry(100)?.standsIn).toBe(false)
	})
})

describe("adjusted shapes on a .ppt slide", () => {
	async function slide(shapes: Parameters<typeof buildPpt>[0]["slides"][number]["shapes"]) {
		const converted = await pptToPptx(bytesSource((await buildPpt({ slides: [{ shapes }] })).bytes))

		if (converted.kind !== "converted") throw new Error(converted.reason)

		return { xml: new TextDecoder().decode(await converted.pptx.read("ppt/slides/slide1.xml")), losses: converted.losses }
	}

	it("measures a shape on its own box, its sides swapped back when it is turned", async () => {
		// 4 : 1 lying, and the same shape turned by 90°, whose anchor holds the turned box.
		const { xml, losses } = await slide([
			{ shapeType: 7, anchor: [100, 100, 2100, 600] },
			{ shapeType: 7, anchor: [100, 100, 600, 2100], properties: [[0x0004, 90 * 65536]] }
		])

		expect(xml.match(/<a:gd name="adj" fmla="val 100000"\/>/gu)).toHaveLength(2)
		expect(losses).toEqual([])
	})

	it("measures a group's member as its groups stretch it", async () => {
		const member = { shapeType: 7, anchor: [0, 0, 1000, 250] } as const
		// A square space on a 2 : 1 box: the member is 4 : 1 in the group, 8 : 1 on the slide.
		const stretched = await slide([{ anchor: [100, 100, 2100, 1100], group: { space: [1000, 1000], members: [member] } }])

		expect(stretched.xml).toContain('<a:gd name="adj" fmla="val 200000"/>')

		// A group in the lower half of that one: 16 : 1; the same turned by 90°, whose anchor holds the turned box.
		const nested = (anchor: readonly [number, number, number, number], rotation: number) =>
			slide([
				{
					anchor: [100, 100, 2100, 1100],
					group: {
						space: [1000, 1000],
						members: [{ anchor, properties: [[0x0004, rotation * 65536]], group: { space: [1000, 1000], members: [member] } }]
					}
				}
			])

		expect((await nested([500, 0, 1000, 1000], 0)).xml).toContain('<a:gd name="adj" fmla="val 400000"/>')
		expect((await nested([0, 250, 750, 1000], 90)).xml).toContain('<a:gd name="adj" fmla="val 400000"/>')
	})

	it("takes the proportions of the enclosing space for a group whose own space is empty", async () => {
		const { xml } = await slide([
			{
				anchor: [100, 100, 2100, 1100],
				group: { space: [0, 1000], members: [{ shapeType: 7, anchor: [0, 0, 1000, 250] }] }
			}
		])

		expect(xml).toContain('<a:gd name="adj" fmla="val 100000"/>')
	})

	it("counts the shapes drawn as their nearest preset", async () => {
		const { losses } = await slide([
			{ shapeType: 103, anchor: [100, 100, 2100, 600], properties: [[0x0147, 16000]] },
			{ shapeType: 13, anchor: [100, 100, 2100, 600], properties: [[0x0147, 18000]] }
		])

		expect(losses).toEqual([{ kind: "geometry", count: 1, slides: [1] }])
	})
})
