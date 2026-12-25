import { describe, expect, it } from "vitest"
import { bytesSource, memorySink, ZipArchive } from "@filen/office/core/opc"
import { convertPresentation, type ConversionLoss } from "../core/convert/presentation/index"
import { encodePng } from "../core/metafile/dib"
import { openPptx } from "../core/pptx/package"
import type { ShapeNode } from "../core/presentation/model"
import { entriesOf, openOdpDeck, shapeNamed, slideAt, text } from "./odpWriteFixtures"
import { THEME, body, buildPptx, para, sp, xfrm } from "./pptxFixtures"

// A converted picture's crop, adjustments and border, a shape's line and a shape's and a picture's shadow: written in the graphic style
// (ODF 1.3 Part 3 §20.180 fo:clip, §20.120–§20.125, §20.164, §20.299 draw:shadow) and read back; what ODF has no form
// for is named, the shape or picture kept.

// 400 × 200 px: 300 × 150 pt.
const WIDE = encodePng(new Uint8Array(400 * 200 * 4).fill(255), 400, 200)
const BOX = xfrm(914_400, 914_400, 1_828_800, 1_828_800)
const RECT = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
const HOVER =
	'<a:rPr lang="en-GB"><a:hlinkMouseOver xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="" action="ppaction://hlinkshowjump?jump=nextslide"/></a:rPr>'
const SHADOW =
	'<a:outerShdw blurRad="50800" dist="38100" dir="2700000" algn="tl" rotWithShape="0"><a:srgbClr val="0000FF"><a:alpha val="40000"/></a:srgbClr></a:outerShdw>'

function pic(id: number, name: string, blipFill: string, spPr = "", blip = "", style = ""): string {
	return (
		`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="${name}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>` +
		`<p:blipFill><a:blip r:embed="${name.startsWith("Emf") ? "rId8" : "rId9"}">${blip}</a:blip>${blipFill}<a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
		`<p:spPr>${BOX}${RECT}${spPr}</p:spPr>${style}</p:pic>`
	)
}

function styleRefs(effect: number, line = 0): string {
	return (
		`<p:style><a:lnRef idx="${String(line)}"><a:schemeClr val="accent2"/></a:lnRef><a:fillRef idx="0"><a:schemeClr val="accent1"/></a:fillRef>` +
		`<a:effectRef idx="${String(effect)}"><a:schemeClr val="accent2"/></a:effectRef><a:fontRef idx="minor"/></p:style>`
	)
}

// Shapes in a group of their own space, its a:xfrm with `attributes` (a turn, a mirror).
function group(attributes: string, shapes: string, properties = ""): string {
	return (
		`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="50" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm${attributes}>` +
		'<a:off x="914400" y="914400"/><a:ext cx="1828800" cy="1828800"/><a:chOff x="914400" y="914400"/><a:chExt cx="1828800" cy="1828800"/>' +
		`</a:xfrm>${properties}</p:grpSpPr>${shapes}</p:grpSp>`
	)
}

async function convert(
	shapes: string,
	theme = THEME
): Promise<{ readonly losses: readonly ConversionLoss[]; shape(name: string): ShapeNode; style(name: string): string }> {
	const bytes = buildPptx({
		slides: [
			{
				layout: 2,
				shapes,
				rels: [
					["rId8", "image", "../media/image2.emf"],
					["rId9", "image", "../media/image1.png"]
				]
			}
		],
		defaults: '<Default Extension="png" ContentType="image/png"/><Default Extension="emf" ContentType="image/x-emf"/>',
		parts: {
			"ppt/media/image1.png": { data: WIDE },
			"ppt/media/image2.emf": { data: new Uint8Array(64) },
			"ppt/theme/theme1.xml": { data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${theme}` }
		}
	})
	const open = await openPptx(bytesSource(bytes))

	if (open.kind !== "opened") throw new Error(open.reason)

	const sink = memorySink()
	const converted = await convertPresentation(
		open.deck,
		{
			format: "pptx",
			parts: open.parts,
			source: { archive: await ZipArchive.open(bytesSource(bytes)), package: open.parts.opc }
		},
		"odp",
		sink
	)

	if ("kind" in converted) throw new Error(`${converted.reason} ${converted.detail ?? ""}`)

	const content = text((await entriesOf(sink.bytes())).get("content.xml"))
	const page = slideAt(await openOdpDeck(sink.bytes()), 0)

	return {
		losses: converted.losses,
		shape: name => shapeNamed(page, name),
		style: name => {
			const tag = new RegExp(`<draw:[a-z-]+ [^>]*draw:name="${name}"[^>]*>`, "u").exec(content)?.[0] ?? ""
			const style = /draw:style-name="([^"]+)"/u.exec(tag)?.[1] ?? ""

			return new RegExp(`<style:style style:name="${style}"[^>]*>(.*?)</style:style>`, "su").exec(content)?.[1] ?? ""
		}
	}
}

describe("a converted picture's look", () => {
	it("keeps its crop, opacity, grayscale and border", async () => {
		const { losses, shape, style } = await convert(
			pic(
				5,
				"Photo",
				'<a:srcRect l="25000" r="25000"/>',
				'<a:ln w="76200"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln>',
				'<a:alphaModFix amt="50000"/><a:grayscl/>'
			)
		)

		expect(style("Photo")).toContain('fo:clip="rect(0pt, 75pt, 0pt, 75pt)"')
		expect(shape("Photo").props).toMatchObject({
			fill: { kind: "picture", crop: { l: 25_000, t: 0, r: 25_000, b: 0 }, adjust: { alpha: 50_000, grayscale: true } },
			ln: { w: 76_200, fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } }
		})
		expect(losses).toEqual([])
	})

	it("draws no border where the picture has none", async () => {
		const { style } = await convert(
			pic(5, "NoFill", "", "<a:ln><a:noFill/></a:ln>") + pic(6, "WidthOnly", "", '<a:ln w="25400"/>') + pic(7, "Plain", "")
		)

		for (const name of ["NoFill", "WidthOnly", "Plain"]) expect(style(name)).toContain('draw:stroke="none"')
	})

	it("takes the colour of a border that only sets a width from the picture's style", async () => {
		const { shape } = await convert(pic(5, "Styled", "", '<a:ln w="38100"/>', "", styleRefs(0, 1)))

		expect(shape("Styled").props?.ln).toMatchObject({ w: 38_100, fill: { kind: "solid", color: { kind: "srgb", rgb: "ED7D31" } } })
	})

	it("keeps a dashed border's dash, width and colour", async () => {
		const { losses, shape, style } = await convert(
			pic(5, "Dashed", "", '<a:ln w="38100"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:prstDash val="dash"/></a:ln>')
		)

		expect(style("Dashed")).toContain('draw:stroke="dash"')
		expect(shape("Dashed").props?.ln).toMatchObject({ w: 38_100, fill: { kind: "solid", color: { kind: "srgb", rgb: "4472C4" } } })
		expect(losses).toEqual([])
	})

	it("keeps the opacity of a cropped picture whose size is not known, its crop named", async () => {
		const { losses, shape } = await convert(pic(5, "Emf", '<a:srcRect l="25000"/>', "", '<a:alphaModFix amt="50000"/>'))

		expect(shape("Emf").props?.fill).toMatchObject({ kind: "picture", adjust: { alpha: 50_000 } })
		expect(losses).toEqual([{ kind: "fill", count: 1 }])
	})

	it("cuts only the sides inside the picture, a side past its edge named", async () => {
		const { losses, shape } = await convert(
			pic(5, "Shrunk", '<a:srcRect l="-10000" r="20000"/>') + pic(6, "Whole", '<a:srcRect l="0"/>')
		)

		expect(shape("Shrunk").props?.fill).toMatchObject({ crop: { l: 0, t: 0, r: 20_000, b: 0 } })
		expect(losses).toEqual([{ kind: "fill", count: 1 }])
	})

	it("names a picture inset in its frame", async () => {
		const { losses } = await convert(
			pic(5, "Inset", "").replace("<a:fillRect/>", '<a:fillRect l="20000" r="20000"/>') +
				pic(6, "Cut", '<a:srcRect l="-10000"/>').replace("<a:fillRect/>", '<a:fillRect t="20000"/>') +
				pic(7, "Filled", "").replace("<a:fillRect/>", '<a:fillRect l="0"/>')
		)

		expect(losses).toEqual([{ kind: "fill", count: 2 }])
	})

	it("names the outline a picture is cut to", async () => {
		const { losses, shape } = await convert(
			pic(5, "Rounded", "").replace('prst="rect"', 'prst="roundRect"') + pic(6, "Round", "").replace('prst="rect"', 'prst="ellipse"')
		)

		expect(shape("Rounded").kind).toBe("pic")
		expect(losses).toEqual([{ kind: "geometry", count: 2 }])
	})

	it("keeps the crop of a duotone picture, its duotone named", async () => {
		const { losses, shape } = await convert(
			pic(5, "Duotone", '<a:srcRect t="10000"/>', "", '<a:duotone><a:srgbClr val="000000"/><a:srgbClr val="FF0000"/></a:duotone>')
		)

		expect(shape("Duotone").props?.fill).toMatchObject({ kind: "picture", crop: { t: 10_000 } })
		expect(losses).toEqual([{ kind: "fill", count: 1 }])
	})
})

describe("a converted text's mouse-over action", () => {
	it("is named, the text kept", async () => {
		const { losses, shape } = await convert(
			sp(5, "Hover", undefined, `${BOX}${RECT}`, body(para("Next").replace('<a:rPr lang="en-GB"/>', HOVER)))
		)

		expect(shape("Hover").text?.paragraphs[0]?.runs).toMatchObject([{ text: "Next" }])
		expect(losses).toEqual([{ kind: "action", count: 1 }])
	})
})

describe("a converted shape's line", () => {
	it("takes what its a:ln leaves unset from the shape's style", async () => {
		const styled = (id: number, name: string, ln: string): string =>
			sp(id, name, undefined, `${BOX}${RECT}${ln}`).replace("</p:sp>", `${styleRefs(0, 2)}</p:sp>`)
		const { shape } = await convert(
			styled(5, "Colour", '<a:ln w="38100"/>') +
				styled(6, "Width", '<a:ln><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln>') +
				styled(7, "None", '<a:ln><a:noFill/><a:prstDash val="dash"/></a:ln>')
		)

		expect(shape("Colour").props?.ln).toMatchObject({ w: 38_100, fill: { color: { rgb: "ED7D31" } } })
		expect(shape("Width").props?.ln).toMatchObject({ w: 12_700, fill: { color: { rgb: "FF0000" } } })
		expect(shape("None").props?.ln).toBe("none")
	})

	it("is not drawn without a fill of its own or its style's", async () => {
		const { losses, shape } = await convert(
			sp(5, "Unstyled", undefined, `${BOX}${RECT}<a:ln w="38100"/>`) +
				sp(
					6,
					"Unreferenced",
					undefined,
					`${BOX}${RECT}<a:ln w="12700" cmpd="dbl"><a:prstDash val="dash"/><a:miter/></a:ln>`
				).replace("</p:sp>", `${styleRefs(0)}</p:sp>`)
		)

		expect(shape("Unstyled").props?.ln).toBe("none")
		expect(shape("Unreferenced").props?.ln).toBe("none")
		expect(losses).toEqual([])
	})
})

describe("a converted shape's shadow", () => {
	const effects = (list: string): string =>
		`${BOX}${RECT}<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill><a:effectLst>${list}</a:effectLst>`
	const held = {
		kind: "outerShdw",
		color: { kind: "srgb", rgb: "0000FF", mods: [{ name: "alpha", value: 40_000 }] },
		blurRad: 50_800,
		dist: 38_100,
		dir: 2_700_000
	}

	it("is written for a shape and a picture and reads back", async () => {
		const { losses, shape } = await convert(
			sp(5, "Card", undefined, effects(SHADOW)) + pic(6, "Photo", "", `<a:effectLst>${SHADOW}</a:effectLst>`)
		)

		expect(shape("Card").props?.effects?.effects).toMatchObject([held])
		expect(shape("Photo").props?.effects?.effects).toMatchObject([held])
		expect(losses).toEqual([])
	})

	it("turns with a rotated shape it rotates with", async () => {
		const rotated = effects(SHADOW.replace(' rotWithShape="0"', "")).replace("<a:xfrm>", '<a:xfrm rot="5400000">')
		const { shape } = await convert(sp(5, "Card", undefined, rotated))

		expect(shape("Card").props?.effects?.effects).toMatchObject([{ ...held, dir: 8_100_000 }])
	})

	it("turns with the group of a shape or picture it rotates with", async () => {
		const turning = SHADOW.replace(' rotWithShape="0"', "")
		const card = (id: number, name: string, xfrmAttributes = "", shadow = turning): string =>
			sp(id, name, undefined, effects(shadow).replace("<a:xfrm>", `<a:xfrm${xfrmAttributes}>`))
		const { losses, shape } = await convert(
			group(
				' rot="5400000"',
				card(5, "Card") +
					card(6, "Upright", "", SHADOW) +
					pic(7, "Photo", "", `<a:effectLst>${turning}</a:effectLst>`) +
					group(' rot="2700000"', card(8, "Nested", ' rot="2700000"'))
			) +
				group(' flipH="1" rot="5400000"', card(9, "Mirrored", ' rot="2700000"')) +
				group(' flipV="1"', card(10, "Turned over", ' rot="2700000"') + group(' flipV="1"', card(11, "Back", ' rot="2700000"'))) +
				group(' flipH="1" flipV="1"', card(12, "Both", ' rot="2700000"')) +
				group(' flipV="1"', card(13, "Upside down")) +
				// Taller than its members' space: what it holds turned is not turned any further by the stretch.
				group("", group(' rot="2700000"', card(14, "Stretched"))).replace('cy="1828800"/><a:chOff', 'cy="3657600"/><a:chOff')
		)
		const direction = (name: string): number => {
			const effect = shape(name).props?.effects?.effects[0]

			return effect?.kind === "outerShdw" ? effect.dir : -1
		}

		expect(direction("Card")).toBeCloseTo(8_100_000, -4)
		expect(direction("Upright")).toBeCloseTo(2_700_000, -4)
		expect(direction("Photo")).toBeCloseTo(8_100_000, -4)
		expect(direction("Nested")).toBeCloseTo(13_500_000, -4)
		// A mirrored group's member turns the other way; a mirror by itself, as a shape's own, turns no shadow.
		expect(direction("Mirrored")).toBeCloseTo(5_400_000, -4)
		expect(direction("Turned over")).toBeCloseTo(0, -4)
		expect(direction("Back")).toBeCloseTo(5_400_000, -4)
		expect(direction("Both")).toBeCloseTo(5_400_000, -4)
		expect(direction("Upside down")).toBeCloseTo(2_700_000, -4)
		expect(direction("Stretched")).toBeCloseTo(5_400_000, -4)
		expect(losses).toEqual([])
	})

	it("is kept of a list with a glow, unscaled and unskewed, the rest named", async () => {
		const { losses, shape } = await convert(
			sp(5, "Mixed", undefined, effects(`<a:glow rad="63500"><a:schemeClr val="accent1"/></a:glow>${SHADOW}`)) +
				sp(6, "Scaled", undefined, effects(SHADOW.replace("<a:outerShdw", '<a:outerShdw sx="102000" sy="102000" kx="60000"'))) +
				sp(7, "Glowing", undefined, effects('<a:glow rad="63500"><a:schemeClr val="accent1"/></a:glow>'))
		)

		expect(shape("Mixed").props?.effects?.effects).toMatchObject([held])
		expect(shape("Scaled").props?.effects?.effects).toMatchObject([held])
		expect(shape("Glowing").props?.effects).toBeUndefined()
		expect(losses).toEqual([{ kind: "effect", count: 3 }])
	})

	it("comes from the theme's effect style where the shape names none of its own", async () => {
		const theme = THEME.replace(
			"</a:effectStyle><a:effectStyle><a:effectLst/>",
			`</a:effectStyle><a:effectStyle><a:effectLst>${SHADOW.replace('<a:srgbClr val="0000FF">', '<a:schemeClr val="phClr">').replace("</a:srgbClr>", "</a:schemeClr>")}</a:effectLst>`
		)
		const styled = (id: number, name: string, spPr: string): string =>
			sp(id, name, undefined, `${BOX}${RECT}${spPr}`).replace("</p:sp>", `${styleRefs(2)}</p:sp>`)
		const { losses, shape } = await convert(styled(5, "Themed", "") + styled(6, "Cleared", "<a:effectLst/>"), theme)

		expect(shape("Themed").props?.effects?.effects).toMatchObject([
			{ ...held, color: { kind: "srgb", rgb: "ED7D31", mods: [{ name: "alpha", value: 40_000 }] } }
		])
		expect(shape("Cleared").props?.effects).toBeUndefined()
		expect(losses).toEqual([])
	})

	it("is named when a group's", async () => {
		const child = sp(6, "Member", undefined, `${BOX}${RECT}`)
		const { losses, shape } = await convert(group("", child, `<a:effectLst>${SHADOW}</a:effectLst>`))

		expect(shape("Member")).toBeDefined()
		expect(losses).toEqual([{ kind: "effect", count: 1 }])
	})
})
