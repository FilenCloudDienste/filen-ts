import { describe, expect, it } from "vitest"
import { bytesSource, ZipArchive } from "@filen/office/core/opc"
import type { DeckOp, InsertedImage } from "../core/presentation/edit/ops"
import type { Effect, FillProps, Geometry, LineProps, ShapeNode, SlideRef } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { review } from "../dom/presentation/engine/review"
import { modelVsFile, reopened } from "./modelVsFile"
import { odpBytes, page } from "./odpFixtures"
import { image } from "./presentationObjectsFixtures"
import { buildPptx, sp, THEME, xfrm } from "./pptxFixtures"

// Format Shape: a gradient, pattern or picture fill (the picture brought by the op), a dash and arrowheads, and
// shape effects patched by kind (the others kept as drawn), written by both formats' saves and read back as set.

const RECT = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
const GRADIENT: FillProps = {
	kind: "gradient",
	stops: [
		{ pos: 0, color: { kind: "srgb", rgb: "4472C4" } },
		{ pos: 100_000, color: { kind: "srgb", rgb: "FFFFFF" } }
	],
	linear: { angle: 5_400_000, scaled: false }
}
const PATTERN: FillProps = { kind: "pattern", preset: "pct25", fg: { kind: "srgb", rgb: "000000" }, bg: { kind: "srgb", rgb: "FFFFFF" } }
const PICTURE: FillProps = { kind: "picture", stretch: { l: 0, t: 0, r: 0, b: 0 } }
const SHADOW: Effect = {
	kind: "outerShdw",
	color: { kind: "srgb", rgb: "000000", mods: [{ name: "alpha", value: 40_000 }] },
	blurRad: 50_800,
	dist: 38_100,
	dir: 2_700_000,
	algn: "tl",
	rotWithShape: false
}
const GLOW: Effect = { kind: "glow", color: { kind: "srgb", rgb: "4472C4" }, rad: 63_500 }

type Drive = Awaited<ReturnType<typeof reopened>>

async function text(bytes: Uint8Array, name: string): Promise<string> {
	const zip = await ZipArchive.open(bytesSource(bytes))
	const entry = zip.get(name)

	if (entry === undefined) throw new Error(`no ${name}`)

	return new TextDecoder().decode(await zip.read(entry))
}

async function shapeOf(d: Drive, name: string): Promise<{ readonly slide: SlideRef; readonly shape: ShapeNode }> {
	if (d.session.deck.format === "odp") await odpParts(d.session.deck)?.parseAll()

	const slide = d.session.deck.slides[0] as SlideRef

	await review(d.context, slide)

	const shape = d.session.deck.nodes.get(slide)?.shapes.find(each => each.name === name)

	if (shape === undefined) throw new Error(`no ${name}`)

	return { slide, shape }
}

async function command(d: Drive, op: DeckOp): Promise<void> {
	expect(await d.command(op)).toMatchObject({ ok: true })
}

async function saved(d: Drive, format: "pptx" | "odp"): Promise<Uint8Array> {
	const result = await d.save()

	expect(result.result.kind).toBe("written")

	const bytes = result.bytes as Uint8Array

	expect(await modelVsFile(d, bytes, format)).toBe("")

	return bytes
}

function pptxDeck(): Uint8Array {
	return buildPptx({
		slides: [
			{
				shapes:
					sp(
						2,
						"Shadowed",
						undefined,
						`${xfrm(100, 100, 1000, 500)}${RECT}<a:effectLst><a:outerShdw blurRad="50800" dist="38100" dir="2700000" algn="tl" rotWithShape="0">` +
							'<a:srgbClr val="000000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw></a:effectLst>'
					) + sp(3, "Plain", undefined, `${xfrm(2000, 100, 1000, 500)}${RECT}`)
			}
		]
	})
}

const ODP_AUTOMATIC =
	'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#729fcf" draw:stroke="solid" svg:stroke-width="0.1cm" svg:stroke-color="#3465a4"/></style:style>'

function odpDeck(): Uint8Array {
	return odpBytes({
		automatic: ODP_AUTOMATIC,
		body: page(
			'<draw:custom-shape draw:name="Box" draw:style-name="gr1" svg:x="3cm" svg:y="6cm" svg:width="4cm" svg:height="2cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>'
		)
	})
}

describe("Format Shape fills", () => {
	it("pptx: a picture fill brought by the op is saved as the shape's a:blipFill, read back, and undone", async () => {
		const d = await reopened(pptxDeck(), "pptx")
		const { slide, shape } = await shapeOf(d, "Plain")
		const picture: InsertedImage = image(4, 2)

		await command(d, { family: "shape", kind: "setProps", target: { slide, id: shape.id }, props: { fill: PICTURE }, image: picture })

		const fill = (await shapeOf(d, "Plain")).shape.props?.fill

		expect(fill).toMatchObject({ kind: "picture", inserted: expect.any(Number) })

		const bytes = await saved(d, "pptx")
		const markup = await text(bytes, "ppt/slides/slide1.xml")

		expect(/<p:sp>(?:(?!<\/p:sp>)[\s\S])*name="Plain"[\s\S]*?<\/p:sp>/u.exec(markup)?.[0]).toMatch(
			/<a:blipFill><a:blip r:embed="rId\d+"\/>/u
		)

		const zip = await ZipArchive.open(bytesSource(bytes))

		expect(zip.entries.some(entry => /^ppt\/media\/.+\.png$/u.test(entry.name))).toBe(true)
		expect(await d.undo()).toMatchObject({ ok: true })
		expect((await shapeOf(d, "Plain")).shape.props?.fill).toBeUndefined()
		expect(await d.redo()).toMatchObject({ ok: true })
		expect((await shapeOf(d, "Plain")).shape.props?.fill).toMatchObject({ kind: "picture" })
	})

	it("a picture fill naming no image, or an image without a picture fill, is refused", async () => {
		const d = await reopened(pptxDeck(), "pptx")
		const { slide, shape } = await shapeOf(d, "Plain")
		const target = { slide, id: shape.id }

		expect(await d.command({ family: "shape", kind: "setProps", target, props: { fill: PICTURE } })).toMatchObject({ ok: false })
		expect(await d.command({ family: "shape", kind: "setProps", target, props: { fill: GRADIENT }, image: image() })).toMatchObject({
			ok: false
		})
	})

	it("odp: a pattern fill, which ODF writes as a bitmap tile, is refused on a shape", async () => {
		const d = await reopened(odpDeck(), "odp")
		const { slide, shape } = await shapeOf(d, "Box")

		expect(
			await d.command({ family: "shape", kind: "setProps", target: { slide, id: shape.id }, props: { fill: PATTERN } })
		).toMatchObject({
			ok: false
		})
	})

	for (const [label, fill, picture] of [
		["gradient", GRADIENT, undefined],
		["picture", PICTURE, image(4, 2)]
	] as const)
		it(`odp: a ${label} fill on a source shape is written as a drawing resource of styles.xml and read back`, async () => {
			const d = await reopened(odpDeck(), "odp")
			const { slide, shape } = await shapeOf(d, "Box")

			await command(d, {
				family: "shape",
				kind: "setProps",
				target: { slide, id: shape.id },
				props: { fill },
				...(picture === undefined ? {} : { image: picture })
			})

			const bytes = await saved(d, "odp")
			const read = (await shapeOf(await reopened(bytes, "odp"), "Box")).shape.props?.fill

			expect(read).toMatchObject({ kind: fill.kind })

			const styles = await text(bytes, "styles.xml")

			expect(styles).toContain(label === "gradient" ? "<draw:gradient " : "<draw:fill-image ")
		})
})

describe("Format Shape lines", () => {
	it("odp: a dash and arrowheads on a source shape are written, read back, and taken off again", async () => {
		const d = await reopened(odpDeck(), "odp")
		const { slide, shape } = await shapeOf(d, "Box")
		const target = { slide, id: shape.id }
		const line: LineProps = {
			dash: "dash",
			head: { type: "triangle", w: "med", len: "med" },
			tail: { type: "oval", w: "med", len: "med" }
		}

		await command(d, { family: "shape", kind: "patchLine", target, line })

		const bytes = await saved(d, "odp")
		const read = (await shapeOf(await reopened(bytes, "odp"), "Box")).shape.props?.ln

		expect(read).toMatchObject({ head: { type: "triangle" }, tail: { type: "oval" } })
		expect(read !== undefined && read !== "none" && (read.dash !== undefined || read.custDash !== undefined)).toBe(true)
		expect(await text(bytes, "styles.xml")).toContain("<draw:stroke-dash ")

		await command(d, {
			family: "shape",
			kind: "patchLine",
			target,
			line: { dash: "solid", head: { type: "none", w: "med", len: "med" } }
		})

		const after = await saved(d, "odp")
		const plain = (await shapeOf(await reopened(after, "odp"), "Box")).shape.props?.ln

		expect(plain).toMatchObject({ tail: { type: "oval" } })
		expect(plain !== undefined && plain !== "none" ? [plain.head?.type ?? "none", plain.custDash] : []).toEqual(["none", undefined])
	})
})

describe("Format Shape effects", () => {
	it("pptx: a glow pick keeps the source shadow; No Shadow then keeps the glow; undo puts the source list back", async () => {
		const d = await reopened(pptxDeck(), "pptx")
		const { slide, shape } = await shapeOf(d, "Shadowed")
		const target = { slide, id: shape.id }

		await command(d, { family: "shape", kind: "patchEffects", target, kinds: ["glow"], effects: [GLOW] })

		expect((await shapeOf(d, "Shadowed")).shape.props?.effects?.effects).toEqual([GLOW, SHADOW])

		await command(d, { family: "shape", kind: "patchEffects", target, kinds: ["outerShdw", "innerShdw", "prstShdw"], effects: [] })

		expect((await shapeOf(d, "Shadowed")).shape.props?.effects?.effects).toEqual([GLOW])

		const bytes = await saved(d, "pptx")

		expect(await text(bytes, "ppt/slides/slide1.xml")).toContain('<a:effectLst><a:glow rad="63500">')
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await d.undo()).toMatchObject({ ok: true })
		expect((await shapeOf(d, "Shadowed")).shape.props?.effects).toBeUndefined()
	})

	const FAMILIES: readonly Effect[] = [
		SHADOW,
		GLOW,
		{ kind: "softEdge", rad: 31_750 },
		{ kind: "reflection", blurRad: 6350, stA: 50_000, endA: 300, endPos: 35_000, dist: 0, dir: 5_400_000, sy: -100_000 }
	]
	const PAIRS = FAMILIES.flatMap(first => FAMILIES.filter(second => second !== first).map(second => [first, second] as const))

	it.each(PAIRS.map(([first, second]) => [first.kind, second.kind, first, second] as const))(
		"pptx: %s then %s, picked one after the other or set together, save and stay",
		async (_first, _second, first, second) => {
			const d = await reopened(pptxDeck(), "pptx")
			const { slide, shape } = await shapeOf(d, "Plain")
			const target = { slide, id: shape.id }
			const kinds = (each: ShapeNode | undefined): string[] => (each?.props?.effects?.effects ?? []).map(effect => effect.kind)
			const expected = [first.kind, second.kind].sort()

			for (const effect of [first, second])
				await command(d, { family: "shape", kind: "patchEffects", target, kinds: [effect.kind], effects: [effect] })

			await command(d, {
				family: "shape",
				kind: "setProps",
				target: { slide, id: (await shapeOf(d, "Shadowed")).shape.id },
				props: { effects: { effects: [first, second] } }
			})

			const xml = await text(await saved(d, "pptx"), "ppt/slides/slide1.xml")

			for (const kind of expected) expect(xml.split(`<a:${kind} `)).toHaveLength(3)
			for (const name of ["Plain", "Shadowed"]) expect(kinds((await shapeOf(d, name)).shape).sort()).toEqual(expected)
		}
	)

	it("an effect of a kind the op does not replace is refused", async () => {
		const d = await reopened(pptxDeck(), "pptx")
		const { slide, shape } = await shapeOf(d, "Plain")

		expect(
			await d.command({
				family: "shape",
				kind: "patchEffects",
				target: { slide, id: shape.id },
				kinds: ["softEdge"],
				effects: [GLOW]
			})
		).toMatchObject({ ok: false })
	})

	it("odp: an outer shadow is written and read back; a glow, which a graphic style cannot hold, is refused", async () => {
		const d = await reopened(odpDeck(), "odp")
		const { slide, shape } = await shapeOf(d, "Box")
		const target = { slide, id: shape.id }

		expect(await d.command({ family: "shape", kind: "patchEffects", target, kinds: ["glow"], effects: [GLOW] })).toMatchObject({
			ok: false
		})

		await command(d, {
			family: "shape",
			kind: "patchEffects",
			target,
			kinds: ["outerShdw"],
			effects: [{ kind: "outerShdw", color: { kind: "srgb", rgb: "000000" }, blurRad: 50_800, dist: 38_100, dir: 2_700_000 }]
		})

		const bytes = await saved(d, "odp")

		expect((await shapeOf(await reopened(bytes, "odp"), "Box")).shape.props?.effects?.effects).toMatchObject([{ kind: "outerShdw" }])
	})
})

const NO_SHADOW: Pick<Extract<DeckOp, { kind: "patchEffects" }>, "kinds" | "effects"> = {
	kinds: ["outerShdw", "innerShdw", "prstShdw"],
	effects: []
}
const ODP_RESOURCES =
	'<draw:hatch draw:name="Lines" draw:style="single" draw:color="#000000" draw:distance="0.1cm" draw:rotation="450"/>' +
	'<draw:stroke-dash draw:name="Dashed" draw:style="rect" draw:dots1="1" draw:dots1-length="0.2cm" draw:distance="0.1cm"/>' +
	'<draw:marker draw:name="Arrow" svg:viewBox="0 0 20 30" svg:d="M10 0L20 30H0Z"/>'
const ODP_STYLED =
	`${ODP_AUTOMATIC}<style:style style:name="gr2" style:family="graphic"><style:graphic-properties draw:fill="hatch" draw:fill-hatch-name="Lines" draw:fill-hatch-solid="false" draw:stroke="solid" svg:stroke-width="0.1cm" svg:stroke-color="#3465a4"/></style:style>` +
	'<style:style style:name="gr3" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#729fcf" draw:stroke="dash" draw:stroke-dash="Dashed" svg:stroke-width="0.05cm" svg:stroke-color="#3465a4" draw:marker-end="Arrow" draw:marker-end-width="0.3cm"/></style:style>'

function odpStyledDeck(): Uint8Array {
	const shape = (name: string, style: string, y: number): string =>
		`<draw:custom-shape draw:name="${name}" draw:style-name="${style}" svg:x="3cm" svg:y="${String(y)}cm" svg:width="4cm" svg:height="2cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>`

	return odpBytes({
		automatic: ODP_STYLED,
		styles: ODP_RESOURCES,
		body: page(`${shape("Box", "gr1", 1)}${shape("Hatched", "gr2", 4)}${shape("Dashed", "gr3", 7)}`)
	})
}

// A theme whose third effect style is a shadow in the reference's colour, and a shape drawn by it (p:style).
const THEMED_SHADOW =
	'<a:effectStyle><a:effectLst><a:outerShdw blurRad="40000" dist="23000" dir="5400000" rotWithShape="0"><a:schemeClr val="phClr"><a:alpha val="35000"/></a:schemeClr></a:outerShdw></a:effectLst></a:effectStyle></a:effectStyleLst>'
const SHAPE_STYLE =
	'<p:style><a:lnRef idx="2"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef>' +
	'<a:effectRef idx="3"><a:schemeClr val="accent2"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef></p:style>'

function styledPptx(spPr: string): Uint8Array {
	return buildPptx({
		slides: [
			{
				shapes: sp(2, "Styled", undefined, `${xfrm(100, 100, 1000, 500)}${RECT}${spPr}`).replace(
					"</p:spPr>",
					`</p:spPr>${SHAPE_STYLE}`
				)
			}
		],
		parts: {
			"ppt/theme/theme1.xml": {
				data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${THEME.replace(
					"<a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>",
					THEMED_SHADOW
				)}`
			}
		}
	})
}

describe("Format Shape effects over a theme style", () => {
	it("pptx: a glow pick and No Glow keep the shadow of the shape's theme effect style", async () => {
		const d = await reopened(styledPptx(""), "pptx")
		const { slide, shape } = await shapeOf(d, "Styled")
		const target = { slide, id: shape.id }
		const themed = {
			kind: "outerShdw",
			color: { kind: "scheme", slot: "accent2", mods: [{ name: "alpha", value: 35_000 }] },
			blurRad: 40_000,
			dist: 23_000,
			dir: 5_400_000,
			rotWithShape: false
		}

		await command(d, { family: "shape", kind: "patchEffects", target, kinds: ["glow"], effects: [GLOW] })

		expect((await shapeOf(d, "Styled")).shape.props?.effects?.effects).toEqual([GLOW, themed])

		await command(d, { family: "shape", kind: "patchEffects", target, kinds: ["glow"], effects: [] })

		expect((await shapeOf(d, "Styled")).shape.props?.effects?.effects).toEqual([themed])
		expect(await text(await saved(d, "pptx"), "ppt/slides/slide1.xml")).toMatch(
			/<a:effectLst><a:outerShdw [^>]*><a:schemeClr val="accent2"><a:alpha val="35000"\/><\/a:schemeClr><\/a:outerShdw><\/a:effectLst>/u
		)
	})

	it("pptx: a transparency alone keeps the colour of the shape's theme line style", async () => {
		const d = await reopened(styledPptx(""), "pptx")
		const { slide, shape } = await shapeOf(d, "Styled")

		await command(d, { family: "shape", kind: "patchLine", target: { slide, id: shape.id }, line: {}, alpha: 50_000 })

		expect((await shapeOf(d, "Styled")).shape.props?.ln).toEqual({
			fill: { kind: "solid", color: { kind: "scheme", slot: "accent1", mods: [{ name: "alpha", value: 50_000 }] } }
		})
		expect(await text(await saved(d, "pptx"), "ppt/slides/slide1.xml")).toMatch(
			/<a:ln><a:solidFill><a:schemeClr val="accent1"><a:alpha val="50000"\/><\/a:schemeClr><\/a:solidFill><\/a:ln>/u
		)
	})

	it("pptx: a transparency alone keeps the shape's own line colour and weight, its alpha replaced", async () => {
		const d = await reopened(
			styledPptx('<a:ln w="25400"><a:solidFill><a:srgbClr val="FF0000"><a:alpha val="20000"/></a:srgbClr></a:solidFill></a:ln>'),
			"pptx"
		)
		const { slide, shape } = await shapeOf(d, "Styled")
		const target = { slide, id: shape.id }

		await command(d, { family: "shape", kind: "patchLine", target, line: {}, alpha: 50_000 })

		expect((await shapeOf(d, "Styled")).shape.props?.ln).toMatchObject({
			w: 25_400,
			fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000", mods: [{ name: "alpha", value: 50_000 }] } }
		})

		await command(d, { family: "shape", kind: "patchLine", target, line: {}, alpha: 100_000 })

		expect((await shapeOf(d, "Styled")).shape.props?.ln).toMatchObject({
			fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } }
		})
		expect((await shapeOf(d, "Styled")).shape.props?.ln).not.toMatchObject({ fill: { color: { mods: expect.anything() } } })
		await saved(d, "pptx")
	})

	it("a colour given with an alpha is set as given", async () => {
		const d = await reopened(styledPptx(""), "pptx")
		const { slide, shape } = await shapeOf(d, "Styled")
		const fill: FillProps = { kind: "solid", color: { kind: "srgb", rgb: "00FF00" } }

		await command(d, { family: "shape", kind: "patchLine", target: { slide, id: shape.id }, line: { fill }, alpha: 50_000 })

		expect((await shapeOf(d, "Styled")).shape.props?.ln).toEqual({ fill })
	})

	for (const [label, effects] of [
		[
			"an a:fillOverlay",
			'<a:effectLst><a:fillOverlay blend="mult"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:fillOverlay></a:effectLst>'
		],
		["an a:effectDag", '<a:effectDag><a:glow rad="63500"><a:srgbClr val="4472C4"/></a:glow></a:effectDag>']
	] as const)
		it(`pptx: a pick on a shape whose effects hold ${label}, which the model does not read, is refused`, async () => {
			const d = await reopened(styledPptx(effects), "pptx")
			const { slide, shape } = await shapeOf(d, "Styled")

			expect(
				await d.command({
					family: "shape",
					kind: "patchEffects",
					target: { slide, id: shape.id },
					kinds: ["glow"],
					effects: [GLOW]
				})
			).toMatchObject({ ok: false })
		})
})

describe("Format Shape on ODF shapes", () => {
	it("odp: No Shadow saves, on a plain shape and after a shadow pick", async () => {
		const d = await reopened(odpDeck(), "odp")
		const { slide, shape } = await shapeOf(d, "Box")
		const target = { slide, id: shape.id }

		await command(d, { family: "shape", kind: "patchEffects", target, ...NO_SHADOW })
		await saved(d, "odp")
		await command(d, { family: "shape", kind: "patchEffects", target, kinds: ["outerShdw"], effects: [SHADOW] })
		await saved(d, "odp")
		await command(d, { family: "shape", kind: "patchEffects", target, ...NO_SHADOW })

		const bytes = await saved(d, "odp")

		expect((await shapeOf(await reopened(bytes, "odp"), "Box")).shape.props?.effects?.effects ?? []).toEqual([])
	})

	it("odp: a gallery style (fill, line and no effects) saves on each kind of source shape", async () => {
		const d = await reopened(odpStyledDeck(), "odp")

		for (const name of ["Box", "Hatched", "Dashed"]) {
			const { slide, shape } = await shapeOf(d, name)

			await command(d, {
				family: "shape",
				kind: "setProps",
				target: { slide, id: shape.id },
				props: {
					fill: { kind: "solid", color: { kind: "srgb", rgb: "FFFFFF" } },
					ln: { w: 12_700, fill: { kind: "solid", color: { kind: "srgb", rgb: "4472C4" } } },
					effects: { effects: [] }
				}
			})
		}

		await saved(d, "odp")
	})

	it("odp: a fill change on a hatch-filled shape is undone, saved and redone", async () => {
		const d = await reopened(odpStyledDeck(), "odp")
		const { slide, shape } = await shapeOf(d, "Hatched")

		expect(shape.props?.fill).toMatchObject({ kind: "pattern" })

		await command(d, {
			family: "shape",
			kind: "setProps",
			target: { slide, id: shape.id },
			props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } }
		})
		await saved(d, "odp")
		expect(await d.undo()).toMatchObject({ ok: true })
		expect((await shapeOf(d, "Hatched")).shape.props?.fill).toMatchObject({ kind: "pattern" })

		const bytes = await saved(d, "odp")

		expect((await shapeOf(await reopened(bytes, "odp"), "Hatched")).shape.props?.fill).toMatchObject({ kind: "pattern" })
		expect(await d.redo()).toMatchObject({ ok: true })
		await saved(d, "odp")
		expect(await d.undo()).toMatchObject({ ok: true })
	})

	it("odp: a line change on a dashed shape with an arrowhead is undone and saved", async () => {
		const d = await reopened(odpStyledDeck(), "odp")
		const { slide, shape } = await shapeOf(d, "Dashed")
		const target = { slide, id: shape.id }

		await command(d, { family: "shape", kind: "patchLine", target, line: { dash: "sysDot" } })
		await saved(d, "odp")
		expect(await d.undo()).toMatchObject({ ok: true })

		const bytes = await saved(d, "odp")

		expect((await shapeOf(await reopened(bytes, "odp"), "Dashed")).shape.props?.ln).toEqual(shape.props?.ln)
	})

	it("odp: a marker on a line thinner than 2 pt is sized against a 2 pt line", async () => {
		for (const [stroke, marker, size] of [
			["0cm", "0.2cm", "med"],
			["0.035cm", "0.21cm", "med"],
			["0.035cm", "0.35cm", "lg"],
			["0.035cm", "0.106cm", "sm"],
			["0.1cm", "0.3cm", "med"]
		] as const) {
			const style = `<style:style style:name="gr4" style:family="graphic"><style:graphic-properties draw:stroke="solid" svg:stroke-width="${stroke}" svg:stroke-color="#3465a4" draw:marker-end="Arrow" draw:marker-end-width="${marker}"/></style:style>`
			const d = await reopened(
				odpBytes({
					automatic: `${ODP_AUTOMATIC}${style}`,
					styles: ODP_RESOURCES,
					body: page(
						'<draw:custom-shape draw:name="Ended" draw:style-name="gr4" svg:x="3cm" svg:y="1cm" svg:width="4cm" svg:height="2cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>'
					)
				}),
				"odp"
			)

			expect((await shapeOf(d, "Ended")).shape.props?.ln, `${stroke} ${marker}`).toMatchObject({
				tail: { type: "triangle", w: size }
			})
		}
	})

	it("odp: a new weight keeps a source shape's dash and arrowhead as drawn", async () => {
		const d = await reopened(odpStyledDeck(), "odp")
		const { slide, shape } = await shapeOf(d, "Dashed")
		const before = shape.props?.ln

		await command(d, { family: "shape", kind: "patchLine", target: { slide, id: shape.id }, line: { w: 50_800 } })

		const bytes = await saved(d, "odp")
		const read = (await shapeOf(await reopened(bytes, "odp"), "Dashed")).shape.props?.ln

		expect(before !== undefined && before !== "none" && before.custDash !== undefined && before.tail !== undefined).toBe(true)
		expect(read).toMatchObject({ w: 50_800, tail: { type: "triangle" } })
		expect(read !== undefined && read !== "none" && read.custDash !== undefined).toBe(true)
	})

	it("odp: a transparency alone keeps a source shape's stroke colour and is read back", async () => {
		const d = await reopened(odpDeck(), "odp")
		const { slide, shape } = await shapeOf(d, "Box")
		const before = shape.props?.ln
		const color =
			before !== undefined && before !== "none" && before.fill !== undefined && before.fill !== "none" ? before.fill : undefined

		expect(color).toMatchObject({ kind: "solid", color: { kind: "srgb" } })

		await command(d, { family: "shape", kind: "patchLine", target: { slide, id: shape.id }, line: {}, alpha: 50_000 })

		const bytes = await saved(d, "odp")
		const read = (await shapeOf(await reopened(bytes, "odp"), "Box")).shape.props?.ln

		expect(read).toMatchObject({
			fill: {
				kind: "solid",
				color: {
					rgb: color?.kind === "solid" && color.color.kind === "srgb" ? color.color.rgb : "",
					mods: [{ name: "alpha", value: 50_000 }]
				}
			}
		})
	})

	it("odp: a setProps effect list is checked when applied as patchEffects is", async () => {
		const d = await reopened(odpDeck(), "odp")
		const { slide, shape } = await shapeOf(d, "Box")
		const target = { slide, id: shape.id }

		expect(await d.command({ family: "shape", kind: "setProps", target, props: { effects: { effects: [GLOW] } } })).toMatchObject({
			ok: false
		})

		await command(d, {
			family: "shape",
			kind: "setProps",
			target,
			props: { effects: { effects: [{ ...SHADOW, algn: "b", rotWithShape: true }] } }
		})

		expect((await shapeOf(d, "Box")).shape.props?.effects?.effects).toEqual([SHADOW])
		await saved(d, "odp")
	})
})

describe("What an ODP shape cannot hold", () => {
	const ROUNDED: Geometry = { kind: "preset", preset: "roundRect", guides: [] }
	const at = (y: number): string => `svg:x="3cm" svg:y="${String(y)}cm" svg:width="4cm" svg:height="2cm"`
	const deck = (): Uint8Array =>
		odpBytes({
			automatic: `${ODP_AUTOMATIC}<style:style style:name="P1" style:family="paragraph"/>`,
			body:
				page(
					`<draw:frame draw:name="Title" presentation:class="title" ${at(0)}><draw:text-box><text:p>Title</text:p></draw:text-box></draw:frame>` +
						`<draw:frame draw:name="Text" draw:text-style-name="P1" ${at(2)}><draw:text-box><text:p>Text</text:p></draw:text-box></draw:frame>` +
						`<draw:rect draw:name="Rect" draw:style-name="gr1" ${at(4)}/>` +
						`<draw:ellipse draw:name="Ellipse" draw:style-name="gr1" ${at(6)}/>` +
						`<draw:custom-shape draw:name="Box" draw:style-name="gr1" ${at(8)}><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>` +
						`<draw:custom-shape draw:name="Script" draw:style-name="gr1" ${at(10)}><office:event-listeners><presentation:event-listener script:event-name="dom:click" presentation:action="execute" xlink:href="file:///bin/true"/></office:event-listeners><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>`
				) + page("")
		})

	it.each(["Title", "Text", "Rect", "Ellipse"])(
		"a new outline is refused on %s, whose element has none, and the deck still saves",
		async name => {
			const d = await reopened(deck(), "odp")
			const { slide, shape } = await shapeOf(d, name)
			const target = { slide, id: shape.id }

			expect(await d.command({ family: "shape", kind: "setProps", target, props: { geometry: ROUNDED } })).toMatchObject({
				ok: false,
				refusal: "unsupported"
			})
			// The outline it has is no change.
			await command(d, { family: "shape", kind: "setProps", target, props: { geometry: shape.props?.geometry ?? ROUNDED } })
			await command(d, { family: "slide", kind: "hide", slides: [d.session.deck.slides[1] as SlideRef], hidden: true })
			await saved(d, "odp")
		}
	)

	it("a new outline is written on a custom shape and on a text box made here, and refused on a new page's placeholder", async () => {
		const d = await reopened(deck(), "odp")
		const { slide, shape } = await shapeOf(d, "Box")
		const made = (id: number, ph: boolean): DeckOp => ({
			family: "shape",
			kind: "insert",
			slide,
			shape: {
				id,
				name: ph ? "Made placeholder" : "Made",
				hidden: false,
				kind: "sp",
				...(ph ? { ph: { type: "body", idx: 9, idxWritten: true } } : { txBox: true }),
				xfrm: { x: 360_000, y: 360_000 * id, cx: 720_000, cy: 720_000, rot: 0, flipH: false, flipV: false },
				text: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Made", rPr: {} }] }] }
			}
		})
		const outline = async (id: number): Promise<unknown> =>
			d.command({ family: "shape", kind: "setProps", target: { slide, id }, props: { geometry: ROUNDED } })

		await command(d, made(40, false))
		await command(d, made(41, true))
		expect(await outline(shape.id)).toMatchObject({ ok: true })
		expect(await outline(40)).toMatchObject({ ok: true })
		expect(await outline(41)).toMatchObject({ ok: false, refusal: "unsupported" })

		const again = await reopened(await saved(d, "odp"), "odp")

		for (const name of ["Box", "Made"])
			expect((await shapeOf(again, name)).shape.props?.geometry).toMatchObject({ kind: "preset", preset: "roundRect" })
	})

	it("an action ODF has no form for is refused; a jump and a link are written, and an undo gives a script its action back", async () => {
		const d = await reopened(deck(), "odp")
		const { slide, shape } = await shapeOf(d, "Box")
		const target = { slide, id: shape.id }
		const refusals: readonly Extract<DeckOp, { kind: "setAction" }>[] = [
			{ family: "shape", kind: "setAction", target, trigger: "hover", action: { kind: "internal", jump: "next" } },
			{ family: "shape", kind: "setAction", target, trigger: "click", action: { kind: "customShow", id: 0, returnAfter: false } },
			{ family: "shape", kind: "setAction", target, trigger: "click", action: { kind: "media" } }
		]

		for (const op of refusals) expect(await d.command(op)).toMatchObject({ ok: false, refusal: "unsupported" })

		expect((await d.save()).result.kind).toBe("unchanged")

		const scripted = await shapeOf(d, "Script")
		const held = structuredClone(scripted.shape.actions)
		const script = { slide, id: scripted.shape.id }

		expect(held?.click?.kind).toBe("refused")
		await command(d, {
			family: "shape",
			kind: "setAction",
			target: script,
			trigger: "click",
			action: { kind: "url", href: "https://filen.io" }
		})
		await command(d, { family: "shape", kind: "setAction", target, trigger: "click", action: { kind: "internal", jump: "next" } })
		await command(d, { family: "shape", kind: "setAction", target, trigger: "hover", action: undefined })

		const again = await reopened(await saved(d, "odp"), "odp")

		expect((await shapeOf(again, "Box")).shape.actions).toEqual({ click: { kind: "internal", jump: "next" } })
		expect((await shapeOf(again, "Script")).shape.actions?.click).toMatchObject({ kind: "url" })

		while ((await shapeOf(d, "Script")).shape.actions?.click?.kind !== "refused") expect(await d.undo()).toMatchObject({ ok: true })

		expect((await shapeOf(d, "Script")).shape.actions).toEqual(held)
	})
})
