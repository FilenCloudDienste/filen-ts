import { describe, expect, it } from "vitest"
import { customGeometry, enhancedPath, Evaluator, GeometryError, parseFormula, svgPath, type SubPath } from "../core/odt/geometry"
import { transformMatrix } from "../core/odf/transform"
import { xfrmOf } from "../core/odp/read/shapes"
import { documentXml, partText, translated } from "./odtFixtures"
import { png } from "./security/generate"

const WRAP = (mode: string): string =>
	`<style:style style:name="fr" style:family="graphic"><style:graphic-properties style:wrap="${mode}" style:horizontal-pos="right" style:horizontal-rel="paragraph" style:vertical-pos="top" style:vertical-rel="paragraph" fo:margin-left="0cm" fo:margin-right="0cm"/></style:style>`
const FRAME = (gap: number): string =>
	`<text:p>i i i<draw:frame draw:style-name="fr" text:anchor-type="paragraph" svg:width="${17 - gap}cm" svg:height="2cm"><draw:text-box><text:p>box</text:p></draw:text-box></draw:frame></text:p>`

describe("ODT frames", () => {
	it("makes a text box a shape whose text is its blocks", async () => {
		const xml = await documentXml({ automatic: WRAP("parallel"), body: FRAME(5) })

		expect(xml).toMatch(/<wps:wsp>.*<wps:cNvSpPr txBox="1"\/>.*<w:txbxContent><w:p>.*box.*<\/w:p><\/w:txbxContent>/)
		expect(xml).toContain('<wp:positionH relativeFrom="column"><wp:align>right</wp:align></wp:positionH>')
	})

	// Measured over UNO on LibreOffice 7.5 (a 17 cm column, the frame aligned right): optimal wrapping leaves a
	// 1.99 cm gap empty and fills a 2.01 cm one; parallel wrapping fills a 0.2 cm gap.
	it("flows text beside an optimally wrapped frame only into a gap of 2 cm or more", async () => {
		expect(await documentXml({ automatic: WRAP("dynamic"), body: FRAME(1.99) })).toContain("<wp:wrapTopAndBottom/>")
		expect(await documentXml({ automatic: WRAP("dynamic"), body: FRAME(2.01) })).toContain('<wp:wrapSquare wrapText="left"/>')
		expect(await documentXml({ automatic: WRAP("parallel"), body: FRAME(0.2) })).toContain('<wp:wrapSquare wrapText="bothSides"/>')
	})

	it("shows an embedded object's replacement image (StarView too), or a placeholder box, and counts the objects", async () => {
		const chart = (n: number): string =>
			`<manifest:file-entry manifest:full-path="Object ${String(n)}/" manifest:media-type="application/vnd.oasis.opendocument.chart"/>`
		const frame = (n: number): string =>
			`<draw:frame text:anchor-type="as-char" svg:width="4cm" svg:height="3cm"><draw:object xlink:href="./Object ${String(n)}"/><draw:image xlink:href="./ObjectReplacements/Object ${String(n)}"/></draw:frame>`
		const svm = new Uint8Array([0x56, 0x43, 0x4c, 0x4d, 0x54, 0x46, 0, 0])
		const translation = await translated({
			body: `<text:p>${frame(1)}${frame(2)}${frame(3)}</text:p>`,
			extra: [
				{ name: "ObjectReplacements/Object 1", data: png(4, 3) },
				{ name: "ObjectReplacements/Object 2", data: svm },
				{ name: "ObjectReplacements/Object 3", data: new Uint8Array([1, 2, 3, 4]) }
			],
			manifestExtra: chart(1) + chart(2) + chart(3)
		})
		const xml = new TextDecoder().decode(translation.parts.get("word/document.xml") as Uint8Array)

		expect(xml.split("<pic:pic>")).toHaveLength(3)
		expect(xml).toContain('<a:srgbClr val="F2F2F2"/>')
		expect(translation.objects.get("chart")).toBe(3)
		expect(translation.parts.has("word/media/image1.png")).toBe(true)
		expect(translation.parts.has("word/media/image2.svm")).toBe(true)
		expect(partText(translation, "[Content_Types].xml")).toContain('<Default Extension="svm" ContentType="image/x-svm"/>')
		expect(translation.origins[0]?.lossy).toContain("embeddedObject")
	})

	it("reports an embedded object as lost only when its replacement image is not drawn", async () => {
		const svm = new Uint8Array([0x56, 0x43, 0x4c, 0x4d, 0x54, 0x46, 0, 0])
		const translation = await translated({
			body: '<text:p><draw:frame text:anchor-type="as-char" svg:width="4cm" svg:height="3cm"><draw:object xlink:href="./Object 1"/><draw:image xlink:href="./ObjectReplacements/Object 1"/></draw:frame></text:p>',
			extra: [{ name: "ObjectReplacements/Object 1", data: svm }],
			manifestExtra:
				'<manifest:file-entry manifest:full-path="Object 1/" manifest:media-type="application/vnd.oasis.opendocument.formula"/>'
		})

		expect(translation.objects.get("formula")).toBe(1)
		expect(translation.origins[0]?.lossy ?? []).not.toContain("embeddedObject")
	})

	it("carries a StarView picture as a picture, not a placeholder", async () => {
		const svm = new Uint8Array([0x56, 0x43, 0x4c, 0x4d, 0x54, 0x46, 0, 0])
		const translation = await translated({
			body: '<text:p><draw:frame text:anchor-type="as-char" svg:width="4cm" svg:height="3cm"><draw:image xlink:href="Pictures/1.svm"/></draw:frame></text:p>',
			extra: [{ name: "Pictures/1.svm", data: svm }]
		})

		expect(partText(translation, "word/document.xml")).toContain("<pic:pic>")
		expect(translation.parts.has("word/media/image1.svm")).toBe(true)
		expect(translation.origins[0]?.lossy ?? []).not.toContain("unsupportedImage")
	})

	it("draws a custom shape from its enhanced geometry", async () => {
		const xml = await documentXml({
			body: '<text:p><draw:custom-shape text:anchor-type="paragraph" svg:width="2cm" svg:height="1cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:modifiers="5400" draw:enhanced-path="M ?f0 0 L right ?f1 0 bottom Z N"><draw:equation draw:name="f0" draw:formula="$0 "/><draw:equation draw:name="f1" draw:formula="bottom / 2"/></draw:enhanced-geometry></draw:custom-shape></text:p>'
		})

		expect(xml).toContain(
			'<a:path w="100000" h="100000"><a:moveTo><a:pt x="25000" y="0"/></a:moveTo><a:lnTo><a:pt x="100000" y="50000"/></a:lnTo><a:lnTo><a:pt x="0" y="100000"/></a:lnTo><a:close/></a:path>'
		)
	})

	it("draws a straight polyline whose view box has a zero side as long as its frame", async () => {
		const line = (attributes: string): string => `<text:p><draw:polyline text:anchor-type="paragraph" ${attributes}/></text:p>`
		const flat = await documentXml({
			body: line('svg:width="10cm" svg:height="0cm" svg:viewBox="0 0 10000 0" draw:points="0,0 5000,0 10000,0"')
		})
		const upright = await documentXml({
			body: line('svg:width="0cm" svg:height="6cm" svg:viewBox="0 0 0 6000" draw:points="0,0 0,3000 0,6000"')
		})

		expect([...flat.matchAll(/<a:pt x="(\d+)"/gu)].map(match => match[1])).toEqual(["0", "50000", "100000"])
		expect(flat).toContain('<a:path w="100000"')
		expect([...upright.matchAll(/<a:pt x="\d+" y="(\d+)"/gu)].map(match => match[1])).toEqual(["0", "50000", "100000"])
	})
})

describe("a custom shape its type draws", () => {
	it("is the DrawingML preset it names, a trapezoid turned the way ODF draws it and its inset measured on the width", async () => {
		const shape = (type: string, extra = ""): string =>
			`<draw:custom-shape text:anchor-type="paragraph" svg:width="4cm" svg:height="2cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="${type}"${extra}/></draw:custom-shape>`
		const xml = await documentXml({
			body: `<text:p>${shape("trapezoid")}${shape("trapezoid", ' draw:mirror-vertical="true"')}${shape("right-arrow", ' draw:mirror-horizontal="true"')}</text:p>`
		})
		const shapes = xml.match(/<wps:spPr>.*?<\/a:prstGeom>/gu) ?? []

		// ODF's default 5400 of 21600 across a 2:1 box is 50000 of the shorter side.
		expect(shapes[0]).toMatch(
			/<a:xfrm flipV="1">.*<a:prstGeom prst="trapezoid"><a:avLst><a:gd name="adj" fmla="val 50000"\/><\/a:avLst>/u
		)
		expect(shapes[1]).toMatch(/<a:xfrm><.*<a:prstGeom prst="trapezoid">/u)
		expect(shapes[2]).toMatch(/<a:xfrm flipH="1">.*<a:prstGeom prst="rightArrow">/u)
	})

	it("carries its type's modifiers and a rectangle's corner radius as the preset's adjustments", async () => {
		const xml = await documentXml({
			body: '<text:p><draw:custom-shape text:anchor-type="paragraph" svg:width="4cm" svg:height="2cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="round-rectangle" draw:modifiers="10800"/></draw:custom-shape><draw:rect text:anchor-type="paragraph" svg:width="4cm" svg:height="2cm" draw:corner-radius="0.4cm"/><draw:rect text:anchor-type="paragraph" svg:width="4cm" svg:height="2cm" draw:corner-radius="0cm"/></text:p>'
		})

		expect(xml.match(/<a:prstGeom .*?<\/a:prstGeom>/gu)).toEqual([
			'<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 50000"/></a:avLst></a:prstGeom>',
			'<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 20000"/></a:avLst></a:prstGeom>',
			'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
		])
	})
})

describe("Fontwork", () => {
	it("shows a text-path shape's text without drawing its path", async () => {
		const xml = await documentXml({
			body: '<text:p><draw:custom-shape text:anchor-type="paragraph" svg:width="4cm" svg:height="2cm"><text:p>curved</text:p><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:text-path="true" draw:enhanced-path="U 10800 10800 10800 10800 0 360 Z N"/></draw:custom-shape></text:p>'
		})

		expect(xml).toContain("curved")
		expect(xml).not.toContain("<a:custGeom>")
		expect(xml).toMatch(/<a:noFill\/><a:ln><a:noFill\/><\/a:ln>/)
	})
})

describe("enhanced geometry", () => {
	const evaluator = (equations: Record<string, string>, modifiers: number[] = []): Evaluator =>
		new Evaluator({
			left: 0,
			top: 0,
			width: 100,
			height: 50,
			logWidth: 1000,
			logHeight: 500,
			modifiers,
			equations: new Map(Object.entries(equations))
		})

	it("evaluates formulas with functions, constants, modifiers and other equations", () => {
		const value = evaluator({ a: "max(width, height) / 2 + $0", b: "if(?a - 60, sqrt(16), abs(-3)) * cos(pi)" }, [20])

		expect(value.value("?a")).toBe(70)
		expect(value.value("?b")).toBeCloseTo(-4)
		expect(value.value("logwidth")).toBe(1000)
	})

	it("refuses formulas that refer to themselves", () => {
		expect(() => evaluator({ a: "?b + 1", b: "?a" }).value("?a")).toThrow(GeometryError)
		expect(() => parseFormula("1 + (2")).toThrow(GeometryError)
	})

	it("turns arcs and quadrants into cubic curves that end where the arc ends", () => {
		const [path] = enhancedPath("U 50 25 50 25 0 360 Z N", evaluator({}))
		const segments = path?.segments ?? []
		const last = segments[segments.length - 2]

		expect(segments[0]).toEqual({ kind: "M", x: 100, y: 25 })
		expect(segments.filter(segment => segment.kind === "C")).toHaveLength(4)
		expect(last?.kind === "C" ? [Math.round(last.x), Math.round(last.y)] : []).toEqual([100, 25])

		const [quadrant] = enhancedPath("M 0 0 X 10 10 Y 20 0", evaluator({}))

		expect(quadrant?.segments.map(segment => segment.kind)).toEqual(["M", "C", "C"])
	})

	// Where a path's pen goes: its moves, lines and curve ends, rounded.
	const pen = (path: SubPath | undefined): string[] =>
		(path?.segments ?? []).map(segment =>
			segment.kind === "Z" ? "Z" : `${segment.kind} ${String(Math.round(segment.x))} ${String(Math.round(segment.y))}`
		)

	// As LibreOffice draws them: 0 at the right, 90 at the bottom.
	it.each([
		["U 50 50 50 50 0 90 N", ["M 100 50", "C 50 100"]],
		["U 50 50 50 50 180 360 N", ["M 0 50", "C 50 0", "C 100 50"]],
		["M 50 50 T 50 50 50 50 90 0 Z N", ["M 50 50", "L 50 100", "C 0 50", "C 50 0", "C 100 50", "Z"]]
	])("sweeps the angles of T and U clockwise on screen: %s", (path, expected) => {
		expect(pen(enhancedPath(path, evaluator({}))[0])).toEqual(expected)
	})

	it("ends an arc of unequal radii where the ray at its angle meets the ellipse", () => {
		const last = enhancedPath("U 0 0 50 20 0 45 N", evaluator({}))[0]?.segments.at(-1)

		if (last?.kind !== "C") throw new Error("no curve")

		expect(last.x).toBeCloseTo(last.y, 6)
		expect((last.x / 50) ** 2 + (last.y / 20) ** 2).toBeCloseTo(1, 6)
	})

	// Angles so large that a turn added to them rounds away.
	it.each(["U 50 50 50 50 0 -4.903455603126624e+48 N", "U 50 50 50 50 9e30 0 N", "M 0 50 G 50 50 9e30 -90 N"])(
		"ends for angles no arc has: %s",
		path => {
			expect(enhancedPath(path, evaluator({}))[0]?.segments.length).toBeLessThan(8)
		}
	)

	it("draws G's arc from the current point, its angles DrawingML's", () => {
		expect(pen(enhancedPath("M 0 45 G 90 45 180 180 L 180 90 N", evaluator({}))[0])).toEqual([
			"M 0 45",
			"C 90 0",
			"C 180 45",
			"L 180 90"
		])
		expect(pen(enhancedPath("M 0 45 G 90 45 180 -90 N", evaluator({}))[0])).toEqual(["M 0 45", "C 90 90"])
	})

	it("evaluates a long chain of formulas, and refuses one without end", () => {
		const chain = (links: number): Record<string, string> => ({
			f0: "width",
			...Object.fromEntries(Array.from({ length: links }, (_, k) => [`f${String(k + 1)}`, `?f${String(k)} +1-0`]))
		})

		expect(evaluator(chain(70)).value("?f70")).toBe(170)
		expect(() => evaluator(chain(5000)).value("?f5000")).toThrow(GeometryError)
	})

	it("reads svg:d coordinates in exponent form", () => {
		expect(svgPath("M 0 1E-5 L 100 -2.5e-6 Z")[0]?.segments).toEqual([
			{ kind: "M", x: 0, y: 1e-5 },
			{ kind: "L", x: 100, y: -2.5e-6 },
			{ kind: "Z" }
		])
		expect(() => svgPath("M 0 0 L 1e999 0")).toThrow(GeometryError)
		expect(() => svgPath("M 0 0 L 100 Z")).toThrow(GeometryError)
	})

	it("reads SVG path data, relative commands and arcs included", () => {
		const [path] = svgPath("m 10 10 h 10 v 10 a 5 5 0 0 1 -10 0 z")

		expect(path?.segments[1]).toEqual({ kind: "L", x: 20, y: 10 })
		expect(path?.segments[2]).toEqual({ kind: "L", x: 20, y: 20 })
		expect(
			customGeometry(
				{ left: 0, top: 0, width: 40, height: 40, paths: [path ?? { segments: [], fill: true, stroke: true }] },
				false,
				false
			)
		).toContain("<a:cubicBezTo>")
	})
})

// draw:transform (§19.229) applies its steps in order: LibreOffice's "rotate (a) translate (x y)" turns the box about
// its corner, then places that corner. DrawingML places the unrotated box and turns it about its centre.
describe("a frame or shape under draw:transform", () => {
	const QUARTER = "1.5707963267949"
	const offsets = (xml: string): { readonly x: number; readonly y: number } => ({
		x: Number(/<wp:positionH relativeFrom="[^"]*"><wp:posOffset>(-?\d+)</u.exec(xml)?.[1]),
		y: Number(/<wp:positionV relativeFrom="[^"]*"><wp:posOffset>(-?\d+)</u.exec(xml)?.[1])
	})

	it("is placed as its unrotated box, the same box the ODP reader reads", async () => {
		const transform = `rotate (${QUARTER}) translate (2cm 5cm)`
		const expected = xfrmOf({ x: 0, y: 0, w: (4 / 2.54) * 72, h: (2 / 2.54) * 72 }, transformMatrix(transform))
		const xml = await documentXml({
			body: `<text:p><draw:custom-shape text:anchor-type="paragraph" svg:width="4cm" svg:height="2cm" draw:transform="${transform}"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape></text:p>`
		})
		const { x, y } = offsets(xml)

		expect(expected.rot).toBe(16_200_000)
		expect(Math.abs(x - expected.x)).toBeLessThanOrEqual(1)
		expect(Math.abs(y - expected.y)).toBeLessThanOrEqual(1)
		// The corner at (2cm, 5cm) turned a quarter counter-clockwise: the unrotated 4x2 box starts 1cm left of it
		// and 3cm above it.
		expect(Math.abs(x - 360_000)).toBeLessThanOrEqual(1)
		expect(Math.abs(y - 720_000)).toBeLessThanOrEqual(1)
		expect(xml).toContain('<a:xfrm rot="16200000">')
	})

	it("keeps a plain translate as the offset", async () => {
		const translation = await translated({
			body: '<text:p><draw:rect text:anchor-type="paragraph" svg:width="4cm" svg:height="2cm" draw:transform="translate (2cm 5cm)"/></text:p>'
		})
		const xml = new TextDecoder().decode(translation.parts.get("word/document.xml") as Uint8Array)

		expect(offsets(xml)).toEqual({ x: 720_000, y: 1_800_000 })
		expect(xml).toContain("<a:xfrm><a:off")
		expect(translation.origins[0]?.lossy ?? []).not.toContain("shapeApproximated")
	})

	it("turns a picture too", async () => {
		const xml = await documentXml({
			body: `<text:p><draw:frame text:anchor-type="paragraph" svg:width="4cm" svg:height="2cm" draw:transform="rotate (${QUARTER}) translate (2cm 5cm)"><draw:image xlink:href="Pictures/a.png"/></draw:frame></text:p>`,
			extra: [{ name: "Pictures/a.png", data: png(4, 2) }]
		})

		expect(xml).toMatch(/<pic:spPr><a:xfrm rot="16200000">/u)
		expect(Math.abs(offsets(xml).x - 360_000)).toBeLessThanOrEqual(1)
	})

	it("reads the turn the other way under one draw:mirror", async () => {
		const xml = await documentXml({
			body: `<text:p><draw:custom-shape text:anchor-type="paragraph" svg:width="4cm" svg:height="2cm" draw:transform="rotate (${QUARTER}) translate (2cm 5cm)"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle" draw:mirror-horizontal="true"/></draw:custom-shape></text:p>`
		})

		expect(xml).toContain('<a:xfrm rot="5400000" flipH="1">')
	})

	it("folds a mirror into flipV and flags a skew", async () => {
		const mirrored = await documentXml({
			body: '<text:p><draw:rect text:anchor-type="paragraph" svg:width="4cm" svg:height="2cm" draw:transform="scale (1 -1) translate (2cm 5cm)"/></text:p>'
		})

		expect(mirrored).toContain('<a:xfrm flipV="1">')

		const skewed = await translated({
			body: '<text:p><draw:rect text:anchor-type="paragraph" svg:width="4cm" svg:height="2cm" draw:transform="skewX (0.5) translate (2cm 5cm)"/></text:p>'
		})

		expect(skewed.origins[0]?.lossy).toContain("shapeApproximated")
	})
})

describe("a frame or shape's draw:fill", () => {
	const RESOURCES =
		'<draw:gradient draw:name="G" draw:style="linear" draw:start-color="#ff0000" draw:end-color="#0000ff" draw:angle="0" draw:border="0%"/>' +
		'<draw:hatch draw:name="H" draw:style="single" draw:color="#000000" draw:distance="0.1cm" draw:rotation="450"/>' +
		'<draw:fill-image draw:name="B" xlink:href="Pictures/tile.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>'
	const style = (name: string, properties: string): string =>
		`<style:style style:name="${name}" style:family="graphic"><style:graphic-properties ${properties}/></style:style>`
	const shape = (name: string): string =>
		`<draw:custom-shape draw:style-name="${name}" text:anchor-type="paragraph" svg:width="4cm" svg:height="2cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>`
	const box = (name: string): string =>
		`<draw:frame draw:style-name="${name}" text:anchor-type="paragraph" svg:width="4cm" svg:height="2cm"><draw:text-box><text:p>box</text:p></draw:text-box></draw:frame>`

	it("draws a gradient on a shape and a text box as a:gradFill, not a flat colour", async () => {
		const translation = await translated({
			styles: RESOURCES,
			automatic: style("g", 'draw:fill="gradient" draw:fill-gradient-name="G" draw:fill-color="#00ff00"'),
			body: `<text:p>${shape("g")}${box("g")}</text:p>`
		})
		const xml = partText(translation, "word/document.xml")
		const gradient =
			'<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:lin ang="5400000" scaled="0"/></a:gradFill>'

		expect(xml.split(gradient)).toHaveLength(3)
		expect(xml).not.toContain('val="00FF00"')
		expect(translation.origins[0]?.lossy ?? []).not.toContain("shapeApproximated")
	})

	it("draws a hatch as the nearest pattern and flags it", async () => {
		const translation = await translated({
			styles: RESOURCES,
			automatic: style("h", 'draw:fill="hatch" draw:fill-hatch-name="H" draw:fill-hatch-solid="true" draw:fill-color="#ffff00"'),
			body: `<text:p>${shape("h")}</text:p>`
		})

		expect(partText(translation, "word/document.xml")).toContain(
			'<a:pattFill prst="upDiag"><a:fgClr><a:srgbClr val="000000"/></a:fgClr><a:bgClr><a:srgbClr val="FFFF00"/></a:bgClr></a:pattFill>'
		)
		expect(translation.origins[0]?.lossy).toContain("shapeApproximated")
	})

	it("draws a bitmap as a tiled a:blipFill whose picture is carried", async () => {
		const translation = await translated({
			styles: RESOURCES,
			automatic: style("b", 'draw:fill="bitmap" draw:fill-image-name="B" style:repeat="repeat"'),
			body: `<text:p>${shape("b")}</text:p>`,
			extra: [{ name: "Pictures/tile.png", data: png(4, 4) }]
		})
		const xml = partText(translation, "word/document.xml")
		const id =
			/<a:blipFill><a:blip r:embed="(rId\d+)"\/><a:tile tx="0" ty="0" sx="100000" sy="100000" flip="none" algn="tl"\/><\/a:blipFill>/u.exec(
				xml
			)?.[1]

		expect(id).toBeDefined()
		expect(partText(translation, "word/_rels/document.xml.rels")).toContain(`Id="${id ?? ""}"`)
		expect(translation.parts.has("word/media/image1.png")).toBe(true)
		expect(translation.origins[0]?.lossy ?? []).not.toContain("shapeApproximated")
	})

	it("falls back to the fill colour, flagged, when the resource is missing or its picture is not carried", async () => {
		const translation = await translated({
			styles: RESOURCES,
			automatic:
				style("m", 'draw:fill="gradient" draw:fill-gradient-name="Missing" draw:fill-color="#123456"') +
				style("u", 'draw:fill="bitmap" draw:fill-image-name="B" draw:fill-color="#654321"'),
			body: `<text:p>${shape("m")}${shape("u")}</text:p>`
		})
		const xml = partText(translation, "word/document.xml")

		expect(xml).toContain('<a:solidFill><a:srgbClr val="123456"/></a:solidFill>')
		expect(xml).toContain('<a:solidFill><a:srgbClr val="654321"/></a:solidFill>')
		expect(xml).not.toContain("<a:blipFill>")
		expect(translation.origins[0]?.lossy).toContain("shapeApproximated")
	})

	it("applies draw:opacity, and a malformed one leaves the fill opaque", async () => {
		const xml = await documentXml({
			automatic:
				style("half", 'draw:fill="solid" draw:fill-color="#112233" draw:opacity="40%"') +
				style("bad", 'draw:fill="solid" draw:fill-color="#445566" draw:opacity="abc"') +
				style("gh", 'draw:fill="gradient" draw:fill-gradient-name="G" draw:opacity="50%"'),
			styles: RESOURCES,
			body: `<text:p>${shape("half")}${shape("bad")}${shape("gh")}</text:p>`
		})

		expect(xml).toContain('<a:srgbClr val="112233"><a:alpha val="40000"/></a:srgbClr>')
		expect(xml).toContain('<a:srgbClr val="445566"/>')
		expect(xml).toContain('<a:gs pos="0"><a:srgbClr val="FF0000"><a:alpha val="50000"/></a:srgbClr></a:gs>')
		expect(xml).not.toContain("NaN")
	})
})

// A custom shape 5 x 2.5 cm with an enhanced geometry as LibreOffice writes it for a DrawingML freeform.
function freeform(attributes: string, content = ""): string {
	return `<text:p><draw:custom-shape text:anchor-type="paragraph" svg:width="5cm" svg:height="2.5cm">${content}<draw:enhanced-geometry xmlns:drawooo="http://openoffice.org/2010/draw" draw:type="ooxml-non-primitive" ${attributes}/></draw:custom-shape></text:p>`
}

// The points of each a:path as shares of its box.
function shares(xml: string): [number, number][][] {
	return [...xml.matchAll(/<a:path w="(\d+)" h="(\d+)"[^>]*>(.*?)<\/a:path>/gu)].map(([, w, h, commands]) =>
		[...(commands ?? "").matchAll(/<a:pt x="(-?\d+)" y="(-?\d+)"\/>/gu)].map(([, x, y]) => [
			Math.round((Number(x) / Number(w)) * 100) / 100,
			Math.round((Number(y) / Number(h)) * 100) / 100
		])
	)
}

describe("a freeform in an empty view box", () => {
	it("scales each sub-path from its own drawooo:sub-view-size, an unsized one from the shape's 1/100 mm", async () => {
		const one = await documentXml({
			body: freeform(
				'svg:viewBox="0 0 0 0" drawooo:sub-view-size="1800000 900000" draw:enhanced-path="M 0 450000 C 0 0 1800000 0 1800000 450000 L 900000 900000 Z N"'
			)
		})

		expect(shares(one)).toEqual([
			[
				[0, 0.5],
				[0, 0],
				[1, 0],
				[1, 0.5],
				[0.5, 1]
			]
		])

		const several = await documentXml({
			body: freeform(
				'svg:viewBox="0 0 0 0" drawooo:sub-view-size="1000 1000 7 7 100 100 0 0" draw:enhanced-path="M 0 0 L 1000 1000 N N M 0 0 L 100 100 N M 0 0 L 5000 2500 N M 0 0 L 2500 2500 N"'
			)
		})

		expect(shares(several).map(points => points[1])).toEqual([
			[1, 1],
			[1, 1],
			[1, 1],
			[0.5, 1]
		])
	})

	it("draws the arc only drawooo:enhanced-path holds, and draw:enhanced-path where that one does not read", async () => {
		const paths = (extended: string): string =>
			`svg:viewBox="0 0 0 0" drawooo:sub-view-size="1800000 900000" draw:enhanced-path="M 0 0 L 1800000 900000 N" drawooo:enhanced-path="${extended}"`

		expect(shares(await documentXml({ body: freeform(paths("M 0 450000 G 900000 450000 180 180 N")) }))[0]).toHaveLength(7)
		expect(shares(await documentXml({ body: freeform(paths("M 0 450000 L 5 ?")) }))).toEqual([
			[
				[0, 0],
				[1, 1]
			]
		])
	})
})

describe("a shape whose outline does not evaluate", () => {
	const rect = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'

	it("keeps its box and its text", async () => {
		const translation = await translated({
			body: freeform(
				'svg:viewBox="0 0 100 100" draw:mirror-horizontal="true" draw:enhanced-path="M 0 ?f0 L 1 1 N"',
				"<text:p>kept</text:p>"
			).replace(
				/<draw:enhanced-geometry([^>]*)\/>/u,
				'<draw:enhanced-geometry$1><draw:equation draw:name="f0" draw:formula="-sin(90*(pi/180)*5000+5000"/></draw:enhanced-geometry>'
			)
		})
		const xml = partText(translation, "word/document.xml")

		expect(xml).toContain("kept")
		expect(xml).toContain(rect)
		expect(xml).toContain('<a:xfrm flipH="1">')
		expect(translation.origins[0]?.lossy).toContain("shapeApproximated")
	})

	it("is its box for path data that ends early too", async () => {
		expect(
			await documentXml({
				body: '<text:p><draw:path text:anchor-type="paragraph" svg:width="4cm" svg:height="2cm" svg:viewBox="0 0 10 10" svg:d="M0 0L5"/></text:p>'
			})
		).toContain(rect)
	})
})

describe("a shape's or picture's outline", () => {
	const style = (properties: string): string =>
		`<style:style style:name="g" style:family="graphic" style:parent-style-name="P"><style:graphic-properties ${properties}/></style:style>`
	const DEFAULT =
		'<style:default-style style:family="graphic"><style:graphic-properties svg:stroke-color="#3465a4"/></style:default-style>'
	const place = 'draw:style-name="g" text:anchor-type="paragraph"'
	const line = `<text:p><draw:line ${place} svg:x1="0cm" svg:y1="0cm" svg:x2="4cm" svg:y2="1cm"/></text:p>`
	const picture = `<text:p><draw:frame ${place} svg:width="4cm" svg:height="2cm"><draw:image xlink:href="Pictures/a.png"/></draw:frame></text:p>`
	const textBox = `<text:p><draw:frame ${place} svg:width="4cm" svg:height="2cm"><draw:text-box><text:p>box</text:p></draw:text-box></draw:frame></text:p>`
	const outline = async (body: string, properties: string, styles = DEFAULT): Promise<string | undefined> =>
		/<a:ln\b.*?<\/a:ln>/u.exec(
			await documentXml({ styles, automatic: style(properties), body, extra: [{ name: "Pictures/a.png", data: png(4, 2) }] })
		)?.[0]
	const NONE = "<a:ln><a:noFill/></a:ln>"
	const ln = (w: number, hex: string): string => `<a:ln w="${String(w)}"><a:solidFill><a:srgbClr val="${hex}"/></a:solidFill></a:ln>`

	it("draws a shape's line where its style leaves draw:stroke out, and no picture's", async () => {
		expect(await outline(line, 'draw:fill="none"')).toBe(ln(3175, "3465A4"))
		expect(await outline(line, 'draw:stroke="none"')).toBe(NONE)
		expect(await outline(picture, 'draw:fill="none"')).toBeUndefined()
	})

	it("wraps text around a stroke its style leaves out", async () => {
		expect(await documentXml({ automatic: style('svg:stroke-width="2pt"'), body: line })).toContain('distT="12700"')
	})

	it("draws a picture's border", async () => {
		const red = 'fo:border="2pt solid #ff0000"'
		const blue =
			'<style:default-style style:family="graphic"><style:graphic-properties draw:stroke="solid" svg:stroke-color="#0000ff" svg:stroke-width="1pt"/></style:default-style>'
		const bordered = `<style:style style:name="P" style:family="graphic"><style:graphic-properties ${red}/></style:style>`

		expect(await outline(picture, red)).toBe(ln(25_400, "FF0000"))
		expect(await outline(picture, `${red} draw:stroke="none"`)).toBe(ln(25_400, "FF0000"))
		expect(await outline(picture, 'draw:stroke="none"', bordered)).toBe(ln(25_400, "FF0000"))
		// An inherited stroke is not the picture's own, its border is.
		expect(await outline(picture, red, blue)).toBe(ln(25_400, "FF0000"))
		expect(await outline(picture, 'fo:border="0.01042in none"', blue)).toBe(NONE)
		// A stroke alone, as pictures were written before.
		expect(await outline(picture, 'draw:stroke="solid" svg:stroke-color="#00ff00" svg:stroke-width="1pt"')).toBe(ln(12_700, "00FF00"))
		expect(await outline(picture, 'draw:stroke="solid" svg:stroke-color="#00ff00" svg:stroke-width="1pt"', bordered)).toBe(
			ln(12_700, "00FF00")
		)
	})

	it.each(["0.01042in none", "1pt hidden #000000", "0pt solid #000000"])("draws no border of %s", async border => {
		expect(await outline(textBox, `fo:border="${border}"`)).toBe(NONE)
		expect(await outline(picture, `fo:border="${border}"`)).toBe(NONE)
	})

	it.each([
		['fo:border-bottom="2pt solid #ff0000"', true],
		['fo:border="1pt solid #ff0000" fo:border-left="none"', true],
		['fo:border="3pt double #ff0000"', true],
		['fo:border="2pt solid #ff0000"', false],
		['fo:border="0.01042in none"', false]
	])("flags a border it cannot draw as it is: %s", async (graphic, flagged) => {
		for (const drawing of [picture, textBox]) {
			const translation = await translated({
				styles: DEFAULT,
				automatic: style(graphic),
				body: drawing,
				extra: [{ name: "Pictures/a.png", data: png(4, 2) }]
			})

			expect(translation.origins[0]?.lossy.includes("shapeApproximated")).toBe(flagged)
		}
	})
})

describe("a draw:path", () => {
	it.each([
		["an open figure", "M0 0c1000 3000 2000 3000 3000 0", false],
		["ends that meet without a close", "M0 0L3000 0L3000 3000L0 0", false],
		["one open figure of two", "M0 0L3000 0L3000 3000ZM0 0L10 10", false],
		["closed figures", "M0 0L3000 0L3000 3000ZM0 0L10 0L10 10Z", true]
	])("is filled only when every figure closes: %s", async (_, d, filled) => {
		const xml = await documentXml({
			body: `<text:p><draw:path text:anchor-type="paragraph" svg:width="3cm" svg:height="3cm" svg:viewBox="0 0 3000 3000" svg:d="${d}"/></text:p>`
		})

		expect(xml).toContain("<a:path ")
		expect(!xml.includes('fill="none"')).toBe(filled)
	})
})
