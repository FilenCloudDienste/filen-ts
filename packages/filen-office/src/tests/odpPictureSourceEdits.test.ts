import { describe, expect, it } from "vitest"
import { prepareOdpPictureOp } from "../core/odp/write/emit/picture"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef, Xfrm } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { changes, entriesOf, odpApplier, openOdpDeck, saveDeck, slideAt, text } from "./odpWriteFixtures"
import { png } from "./presentationObjectsFixtures"

// A picture an ODP file already holds is cropped and adjusted in its frame's graphic style: fo:clip in points of the
// image's own size (read from the Pictures/ entry's header) and the adjustments, saved at once, read back as applied.

const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"/>')

// 100 × 100 px, its SOF0 only.
const JPEG = Uint8Array.of(0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 100, 0, 100, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 0xff, 0xd9)

const PICTURE =
	'<draw:frame draw:name="Cat" draw:style-name="gr1" svg:x="2cm" svg:y="4cm" svg:width="8cm" svg:height="4cm">' +
	'<draw:image xlink:href="Pictures/cat.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"><text:p/></draw:image>' +
	"<svg:title>A cat</svg:title></draw:frame>"

function deck(mirror?: string): Uint8Array {
	return odpBytes({
		automatic: `<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:stroke="none" draw:fill="none"${mirror === undefined ? "" : ` style:mirror="${mirror}"`}/></style:style>`,
		body: `<draw:page draw:name="One" draw:master-page-name="M">${PICTURE}</draw:page>`,
		extra: [{ name: "Pictures/cat.png", data: png(200, 100), mediaType: "image/png" }]
	})
}

type Target = { readonly slide: SlideRef; readonly id: number }

async function edited(
	op: (target: Target, shape: ShapeNode) => DeckOp | readonly DeckOp[],
	source: Uint8Array = deck()
): Promise<{ readonly content: string; readonly shape: ShapeNode }> {
	const opened = await openOdpDeck(source)
	const node = slideAt(opened, 0)
	const shape = node.shapes.find(each => each.kind === "pic")

	if (shape === undefined) throw new Error("no picture")

	const made = op({ slide: node.ref, id: shape.id }, shape)

	for (const edit of Array.isArray(made) ? (made as readonly DeckOp[]) : [made as DeckOp]) {
		// What the engine does before the op applies.
		await prepareOdpPictureOp(opened.deck, edit, opened.parts.opc)
		expect(odpApplier(opened)(edit)).toBeUndefined()
	}

	const { outcome, bytes } = await saveDeck(opened, changes())

	expect(outcome).toMatchObject({ kind: "written" })

	const reopened = await openOdpDeck(bytes ?? new Uint8Array())
	const back = slideAt(reopened, 0).shapes.find(each => each.kind === "pic")

	if (back === undefined) throw new Error("no picture after the save")

	return { content: text((await entriesOf(bytes ?? new Uint8Array())).get("content.xml")), shape: back }
}

describe("odp source pictures", () => {
	it("crops a source picture by its image's own size and reads the crop back", async () => {
		const { content, shape } = await edited(target => ({
			family: "picture",
			kind: "crop",
			target,
			crop: { l: 0, t: 0, r: 50_000, b: 10_000 }
		}))

		// 200 × 100 px at 96 dpi: half the width is 75pt, a tenth of the height 7.5pt.
		expect(content).toMatch(/fo:clip="rect\(0pt, 75pt, 7\.5pt, 0pt\)"/u)
		expect(content).toContain('xlink:href="Pictures/cat.png"')
		expect(shape.props?.fill).toMatchObject({ kind: "picture", crop: { l: 0, t: 0, r: 50_000, b: 10_000 } })
	})

	it("adjusts a source picture in its graphic style, keeps its image and reads the adjustments back", async () => {
		const { content, shape } = await edited(target => ({
			family: "picture",
			kind: "adjust",
			target,
			adjust: { grayscale: true, brightness: 20_000 }
		}))

		expect(content).toContain('draw:color-mode="greyscale"')
		expect(content).toContain('draw:luminance="20%"')
		expect(content).toContain('xlink:href="Pictures/cat.png"')
		// Read back as applied.
		expect(shape.props?.fill).toMatchObject({ kind: "picture", adjust: { grayscale: true, brightness: 20_000 } })
	})

	it("crops and flips a picture in one save, one style carrying both", async () => {
		const { content, shape } = await edited((target, source) => [
			{ family: "picture", kind: "crop", target, crop: { l: 0, t: 0, r: 50_000, b: 10_000 } },
			{ family: "shape", kind: "setXfrm", target, xfrm: { ...(source.xfrm as Xfrm), flipH: true } }
		])

		expect(content).toMatch(/fo:clip="rect\(0pt, 75pt, 7\.5pt, 0pt\)"/u)
		expect(content).toContain('style:mirror="horizontal"')
		expect(shape.xfrm).toMatchObject({ flipH: true, flipV: false })
		expect(shape.props?.fill).toMatchObject({ kind: "picture", crop: { l: 0, t: 0, r: 50_000, b: 10_000 } })
	})

	it("un-flips a picture the file flips and crops it in one save", async () => {
		const { shape } = await edited(
			(target, source) => [
				{ family: "picture", kind: "crop", target, crop: { l: 10_000, t: 0, r: 0, b: 0 } },
				{ family: "shape", kind: "setXfrm", target, xfrm: { ...(source.xfrm as Xfrm), flipH: false } }
			],
			deck("horizontal")
		)

		expect(shape.xfrm).toMatchObject({ flipH: false, flipV: false })
		expect(shape.props?.fill).toMatchObject({ kind: "picture", crop: { l: 10_000, t: 0, r: 0, b: 0 } })
	})

	it("crops a picture in a file whose drawing namespace has another prefix", async () => {
		const bytes = odpBytes({
			automatic:
				'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:stroke="none" draw:fill="none"/></style:style>',
			body:
				'<draw:page draw:name="One" draw:master-page-name="M">' +
				'<d:frame xmlns:d="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" d:name="Cat" d:style-name="gr1" svg:x="2cm" svg:y="4cm" svg:width="8cm" svg:height="4cm">' +
				'<d:image xlink:href="Pictures/cat.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"><text:p/></d:image></d:frame>' +
				"</draw:page>",
			extra: [{ name: "Pictures/cat.png", data: png(200, 100), mediaType: "image/png" }]
		})
		const { content, shape } = await edited(
			target => ({ family: "picture", kind: "crop", target, crop: { l: 0, t: 0, r: 50_000, b: 10_000 } }),
			bytes
		)

		expect(content).toMatch(/fo:clip="rect\(0pt, 75pt, 7\.5pt, 0pt\)"/u)
		expect(shape.props?.fill).toMatchObject({ kind: "picture", crop: { l: 0, t: 0, r: 50_000, b: 10_000 } })

		// The frame's own attributes keep its own prefix: one name and one style name, none written again under draw:.
		const tag = /<d:frame\b[^>]*>/u.exec(content)?.[0] ?? ""

		expect(tag.match(/style-name=/gu)).toHaveLength(1)
		expect(tag.match(/:name=/gu)).toHaveLength(1)
		expect(tag).not.toMatch(/\sdraw:/u)
	})

	it("un-flips a picture its presentation style flips and crops it in one save", async () => {
		const bytes = odpBytes({
			automatic:
				'<style:style style:name="pr1" style:family="presentation"><style:graphic-properties draw:stroke="none" draw:fill="none" style:mirror="horizontal"/></style:style>',
			body:
				'<draw:page draw:name="One" draw:master-page-name="M">' +
				'<draw:frame draw:name="Cat" presentation:style-name="pr1" presentation:class="graphic" svg:x="2cm" svg:y="4cm" svg:width="8cm" svg:height="4cm">' +
				'<draw:image xlink:href="Pictures/cat.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"><text:p/></draw:image></draw:frame>' +
				"</draw:page>",
			extra: [{ name: "Pictures/cat.png", data: png(200, 100), mediaType: "image/png" }]
		})
		const opened = await openOdpDeck(bytes)

		expect(slideAt(opened, 0).shapes.find(each => each.kind === "pic")?.xfrm).toMatchObject({ flipH: true })

		const { shape } = await edited(
			(target, source) => [
				{ family: "picture", kind: "crop", target, crop: { l: 10_000, t: 0, r: 0, b: 0 } },
				{ family: "shape", kind: "setXfrm", target, xfrm: { ...(source.xfrm as Xfrm), flipH: false } }
			],
			bytes
		)

		expect(shape.xfrm).toMatchObject({ flipH: false, flipV: false })
		expect(shape.props?.fill).toMatchObject({ kind: "picture", crop: { l: 10_000, t: 0, r: 0, b: 0 } })
	})

	// An SVG picture as LibreOffice writes it: the SVG and a PNG beside it, here with the drawing namespace's prefix `d`.
	function pairDeck(d = "draw"): Uint8Array {
		const image = (name: string, type: string): string =>
			`<${d}:image xlink:href="Pictures/${name}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad" ${d}:mime-type="${type}"/>`

		return odpBytes({
			automatic:
				'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:stroke="none" draw:fill="none"/></style:style>',
			body:
				'<draw:page draw:name="One" draw:master-page-name="M">' +
				`<${d}:frame${d === "draw" ? "" : ` xmlns:${d}="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"`} ${d}:name="Cat" ${d}:style-name="gr1" svg:x="2cm" svg:y="4cm" svg:width="8cm" svg:height="4cm">` +
				`\n${image("cat.svg", "image/svg+xml")}\n${image("cat.png", "image/png")}\n<svg:title>A cat</svg:title></${d}:frame></draw:page>`,
			extra: [
				{ name: "Pictures/cat.svg", data: SVG, mediaType: "image/svg+xml" },
				{ name: "Pictures/cat.png", data: png(200, 100), mediaType: "image/png" }
			]
		})
	}

	it.each([
		["image/jpeg", "draw", JPEG],
		["image/jpeg", "d", JPEG],
		["image/svg+xml", "draw", new Uint8Array([...SVG, 0x0a])]
	])("a picture replaced by %s in a frame with a fallback image (%s:) leaves only the new one", async (contentType, prefix, bytes) => {
		const { content, shape } = await edited(
			target => ({ family: "picture", kind: "replace", target, image: { bytes, contentType, width: 100, height: 100 } }),
			pairDeck(prefix)
		)
		const images = [...content.matchAll(/<\w+:image\b[^>]*xlink:href="([^"]*)"/gu)].map(match => match[1])

		expect(images).toHaveLength(1)
		expect(images[0]).toMatch(/^Pictures\/inserted-/u)
		expect(content).toContain("<svg:title>A cat</svg:title>")
		expect(shape.props?.fill).toMatchObject({ kind: "picture", part: `/${images[0] ?? ""}` })
	})

	it("a picture cropped in a frame with a fallback image keeps both", async () => {
		const { content } = await edited(
			target => ({ family: "picture", kind: "crop", target, crop: { l: 0, t: 0, r: 50_000, b: 10_000 } }),
			pairDeck()
		)

		expect(content.match(/<draw:image\b/gu)).toHaveLength(2)
	})

	it("the images of a replaced picture leave the package with the save", async () => {
		const s = await driveSession(pairDeck(), "odp")

		await odpParts(s.session.deck)?.parseAll()

		const slide = s.session.deck.slides[0] as SlideRef
		const id = s.session.deck.nodes.get(slide)?.shapes.find(each => each.kind === "pic")?.id ?? -1
		const image = { bytes: JPEG, contentType: "image/jpeg", width: 100, height: 100 }

		expect(await s.command({ family: "picture", kind: "replace", target: { slide, id }, image })).toMatchObject({ ok: true })

		const { result, bytes } = await s.save()

		expect(result).toMatchObject({ kind: "written" })
		expect([...(await entriesOf(bytes ?? new Uint8Array())).keys()].filter(name => name.startsWith("Pictures/"))).toEqual([
			expect.stringMatching(/^Pictures\/inserted-.*\.jpg$/u)
		])
	})

	it("refuses at the command the crop of a picture whose image size cannot be read, never at the save", async () => {
		const opened = await openOdpDeck(
			odpBytes({
				body: `<draw:page draw:name="One" draw:master-page-name="M">${PICTURE}</draw:page>`,
				extra: [{ name: "Pictures/cat.png", data: new Uint8Array([1, 2, 3, 4]), mediaType: "image/png" }]
			})
		)
		const node = slideAt(opened, 0)
		const shape = node.shapes.find(each => each.kind === "pic")
		const edit: DeckOp = {
			family: "picture",
			kind: "crop",
			target: { slide: node.ref, id: shape?.id ?? -1 },
			crop: { l: 10_000, t: 0, r: 0, b: 0 }
		}

		await prepareOdpPictureOp(opened.deck, edit, opened.parts.opc)

		expect(odpApplier(opened)(edit)).toMatchObject({ kind: "refused", reason: "unsupported" })
	})

	it("a picture adjusted and given a border and a shadow in one save keeps all, on the page and in a group", async () => {
		const line = { fill: { kind: "solid" as const, color: { kind: "srgb" as const, rgb: "FF0000" } }, w: 25_400 }

		for (const grouped of [false, true]) {
			const body = `<draw:page draw:name="One" draw:master-page-name="M">${grouped ? `<draw:g draw:name="G">${PICTURE}</draw:g>` : PICTURE}</draw:page>`
			const s = await driveSession(
				odpBytes({
					automatic:
						'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:stroke="none" draw:fill="none"/></style:style>',
					body,
					extra: [{ name: "Pictures/cat.png", data: png(200, 100), mediaType: "image/png" }]
				}),
				"odp"
			)
			const slide = s.session.deck.slides[0] as SlideRef
			const [top] = (await odpParts(s.session.deck)?.slide(slide))?.shapes ?? []
			const target = { slide, id: (grouped ? top?.children?.[0] : top)?.id ?? 0 }

			for (const op of [
				{ family: "picture", kind: "adjust", target, adjust: { brightness: 20_000 } },
				{ family: "shape", kind: "patchLine", target, line },
				{
					family: "shape",
					kind: "patchEffects",
					target,
					kinds: ["outerShdw"],
					effects: [{ kind: "outerShdw", color: { kind: "srgb", rgb: "000000" }, blurRad: 50_800, dist: 38_100, dir: 2_700_000 }]
				}
			] as DeckOp[])
				expect(await s.command(op)).toMatchObject({ ok: true })

			const { result, bytes } = await s.save()

			expect(result).toMatchObject({ kind: "written" })

			const [saved] = slideAt(await openOdpDeck(bytes ?? new Uint8Array()), 0).shapes
			const props = (grouped ? saved?.children?.[0] : saved)?.props

			expect(props?.ln).toMatchObject(line)
			expect(props?.effects?.effects).toHaveLength(1)
			expect(props?.fill).toMatchObject({ kind: "picture", adjust: { brightness: 20_000 } })
		}
	})
})
