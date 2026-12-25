import { describe, expect, it } from "vitest"
import { prepareOdpPictureOp } from "../core/odp/write/emit/picture"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef, Xfrm } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { review } from "../dom/presentation/engine/review"
import { odpBytes } from "./odpFixtures"
import { modelVsFile } from "./modelVsFile"
import { driveSession } from "./odpWriteDrive"
import { changes, entriesOf, odpApplier, openOdpDeck, saveDeck, slideAt, text } from "./odpWriteFixtures"
import { image, png } from "./presentationObjectsFixtures"

// A picture an ODP file already holds is cropped and adjusted in its frame's graphic style: fo:clip in points of the
// image's own size (read from the Pictures/ entry's header) and the adjustments, saved at once, read back as applied.

const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"/>')

// 100 × 100 px, its SOF0 only.
const JPEG = Uint8Array.of(0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 100, 0, 100, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 0xff, 0xd9)

const PICTURE =
	'<draw:frame draw:name="Cat" draw:style-name="gr1" svg:x="2cm" svg:y="4cm" svg:width="8cm" svg:height="4cm">' +
	'<draw:image xlink:href="Pictures/cat.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"><text:p/></draw:image>' +
	"<svg:title>A cat</svg:title></draw:frame>"

function deck(mirror?: string, listeners = ""): Uint8Array {
	return odpBytes({
		automatic: `<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:stroke="none" draw:fill="none"${mirror === undefined ? "" : ` style:mirror="${mirror}"`}/></style:style>`,
		body: `<draw:page draw:name="One" draw:master-page-name="M">${PICTURE.replace("<svg:title>", `${listeners}<svg:title>`)}</draw:page>`,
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

	it("adjusts a picture whose click runs a script, its listener kept", async () => {
		const listener =
			'<office:event-listeners><script:event-listener script:language="ooo:script" script:event-name="dom:click" xlink:href="vnd.sun.star.script:Standard.M.Go?language=Basic&amp;location=document" xlink:type="simple"/></office:event-listeners>'
		const { content, shape } = await edited(
			target => ({ family: "picture", kind: "adjust", target, adjust: { brightness: 20_000 } }),
			deck(undefined, listener)
		)

		expect(content).toContain(listener)
		expect(shape.props?.fill).toMatchObject({ kind: "picture", adjust: { brightness: 20_000 } })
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

describe("odp source pictures' edits undone and redone across saves", () => {
	const CROP = (target: Target): DeckOp => ({ family: "picture", kind: "crop", target, crop: { l: 0, t: 25_000, r: 0, b: 25_000 } })
	const ADJUST = (target: Target): DeckOp => ({ family: "picture", kind: "adjust", target, adjust: { grayscale: true } })
	const REPLACE = (target: Target): DeckOp => ({ family: "picture", kind: "replace", target, image: image(4, 2) })

	const styled = (properties: string, frame = PICTURE, extra: Parameters<typeof odpBytes>[0]["extra"] = []): Uint8Array =>
		odpBytes({
			automatic: `<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:stroke="none" draw:fill="none"${properties}/></style:style>`,
			body: `<draw:page draw:name="One" draw:master-page-name="M">${frame}</draw:page>`,
			extra: [{ name: "Pictures/cat.png", data: png(200, 100), mediaType: "image/png" }, ...(extra ?? [])]
		})

	async function drive(source: Uint8Array) {
		const d = await driveSession(source, "odp")
		const slide = d.session.deck.slides[0] as SlideRef
		const shape = (await odpParts(d.session.deck)?.slide(slide))?.shapes.find(each => each.kind === "pic")

		return { d, target: { slide, id: shape?.id ?? -1 }, fill: shape?.props?.fill }
	}

	// The picture of the file a save wrote: its fill as another session reads it, and the images its frame names, each
	// in the package.
	async function written(bytes: Uint8Array | undefined) {
		const entries = await entriesOf(bytes ?? new Uint8Array())
		const content = text(entries.get("content.xml"))
		const images = [...content.matchAll(/<draw:image [^>]*xlink:href="([^"]+)"/gu)].map(match => match[1] ?? "")

		for (const name of images) {
			expect(entries.has(name)).toBe(true)
			expect(text(entries.get("META-INF/manifest.xml"))).toContain(`full-path="${name}"`)
		}

		return { fill: (await drive(bytes ?? new Uint8Array())).fill, images }
	}

	const SOURCES = [
		["plain", ""],
		["cropped", ' fo:clip="rect(0pt, 75pt, 7.5pt, 0pt)"'],
		["cropped by uneven lengths", ' fo:clip="rect(0.113cm, 1.37cm, 0.29cm, 0.041cm)"'],
		["adjusted", ' draw:luminance="10%"'],
		["cropped and adjusted", ' fo:clip="rect(0pt, 75pt, 7.5pt, 0pt)" draw:luminance="10%"'],
		["with its defaults written", ' draw:luminance="0%" draw:contrast="0%" draw:image-opacity="100%" draw:color-mode="standard"']
	] as const

	it.each([
		["replace", REPLACE],
		["crop", CROP],
		["adjust", ADJUST]
	] as const)("%s: each undo and redo reaches the file", async (_name, op) => {
		for (const [name, properties] of SOURCES) {
			const { d, target, fill } = await drive(styled(properties))
			const saved = async () => {
				const { result, bytes } = await d.save()

				expect(result, name).toMatchObject({ kind: "written" })

				return await written(bytes)
			}

			expect(await d.command(op(target))).toMatchObject({ ok: true })

			const edited = await saved()

			expect(edited.fill).not.toEqual(fill)

			for (let k = 0; k < 2; k++) {
				expect(await d.undo()).toMatchObject({ ok: true })
				expect(await saved(), name).toEqual({ fill, images: ["Pictures/cat.png"] })
				expect(await d.redo()).toMatchObject({ ok: true })
				expect(await saved(), name).toEqual(edited)
			}
		}
	})

	it("undoes each of two edits one save wrote together", async () => {
		const { d, target, fill } = await drive(styled(""))

		expect(await d.command(CROP(target))).toMatchObject({ ok: true })
		expect(await d.command(ADJUST(target))).toMatchObject({ ok: true })
		expect((await d.save()).result).toMatchObject({ kind: "written" })
		expect(await d.undo()).toMatchObject({ ok: true })

		const cropped = await written((await d.save()).bytes)

		expect(cropped.fill).toMatchObject({ crop: { l: 0, t: 25_000, r: 0, b: 25_000 } })
		expect(cropped.fill).not.toHaveProperty("adjust")
		expect(await d.undo()).toMatchObject({ ok: true })
		expect((await written((await d.save()).bytes)).fill).toEqual(fill)
	})

	it("shows another image alone in a frame that held an SVG with its PNG", async () => {
		const frame =
			'<draw:frame draw:name="Vector" draw:style-name="gr1" svg:x="2cm" svg:y="4cm" svg:width="8cm" svg:height="4cm">' +
			'<draw:image xlink:href="Pictures/cat.svg" xlink:type="simple"/><draw:image xlink:href="Pictures/cat.png" xlink:type="simple"/></draw:frame>'
		const source = styled("", frame, [
			{
				name: "Pictures/cat.svg",
				data: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'),
				mediaType: "image/svg+xml"
			}
		])
		const cropped = await drive(source)

		expect(await cropped.d.command(CROP(cropped.target))).toMatchObject({ ok: true })
		expect((await written((await cropped.d.save()).bytes)).images).toEqual(["Pictures/cat.svg", "Pictures/cat.png"])

		const { d, target } = await drive(source)

		expect(await d.command(REPLACE(target))).toMatchObject({ ok: true })

		for (let k = 0; k < 2; k++) {
			expect((await written((await d.save()).bytes)).images).toEqual([expect.stringMatching(/^Pictures\/inserted-/u)])
			expect(await d.undo()).toMatchObject({ ok: true })
			expect((await written((await d.save()).bytes)).images).toEqual(["Pictures/cat.svg", "Pictures/cat.png"])
			expect(await d.redo()).toMatchObject({ ok: true })
		}
	})

	it("gives an image of unknown size its own fo:clip back", async () => {
		const clip = 'fo:clip="rect(1cm, 0.5cm, 1cm, 0.5cm)"'
		const { d, target } = await drive(
			styled(` ${clip}`, PICTURE.replace("cat.png", "cat.svg"), [
				{
					name: "Pictures/cat.svg",
					data: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'),
					mediaType: "image/svg+xml"
				}
			])
		)
		const content = async () => text((await entriesOf((await d.save()).bytes ?? new Uint8Array())).get("content.xml"))

		expect(await d.command(REPLACE(target))).toMatchObject({ ok: true })

		for (let k = 0; k < 2; k++) {
			expect(await content()).not.toContain("fo:clip")
			expect(await d.undo()).toMatchObject({ ok: true })

			const back = await content()

			expect(back).toContain('xlink:href="Pictures/cat.svg"')
			expect(back).toContain(clip)
			expect(await d.redo()).toMatchObject({ ok: true })
		}
	})

	it("crops the image an undo brought back before a save writes it", async () => {
		const { d, target } = await drive(styled(""))

		expect(await d.command(REPLACE(target))).toMatchObject({ ok: true })
		expect((await d.save()).result).toMatchObject({ kind: "written" })
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await d.command(CROP(target))).toMatchObject({ ok: true })

		const cropped = await written((await d.save()).bytes)

		expect(cropped.images).toEqual(["Pictures/cat.png"])
		expect(cropped.fill).toMatchObject({ crop: { l: 0, t: 25_000, r: 0, b: 25_000 } })
	})

	it("takes the other image's crop away with it", async () => {
		const { d, target, fill } = await drive(styled(""))

		expect(await d.command(REPLACE(target))).toMatchObject({ ok: true })
		expect(await d.command(CROP(target))).toMatchObject({ ok: true })
		expect((await d.save()).result).toMatchObject({ kind: "written" })
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await written((await d.save()).bytes)).toEqual({ fill, images: ["Pictures/cat.png"] })
	})

	it.each([
		["replaced", REPLACE],
		["deleted", ({ slide, id }: Target): DeckOp => ({ family: "shape", kind: "delete", slide, shapes: [id] })]
	] as const)("writes the image of a %s picture put back by an undo that another edit followed", async (_name, op) => {
		for (const where of ["the picture", "its slide", "another slide"]) {
			const { d, target, fill } = await drive(
				odpBytes({
					automatic:
						'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:stroke="none" draw:fill="none"/></style:style>',
					body:
						`<draw:page draw:name="One" draw:master-page-name="M">${PICTURE}</draw:page>` +
						'<draw:page draw:name="Two" draw:master-page-name="M"></draw:page>',
					extra: [{ name: "Pictures/cat.png", data: png(200, 100), mediaType: "image/png" }]
				})
			)
			const other = d.session.deck.slides[1] as SlideRef
			const xfrm = d.session.deck.nodes.get(target.slide)?.shapes.find(shape => shape.id === target.id)?.xfrm as Xfrm

			expect(await d.command(op(target))).toMatchObject({ ok: true })
			expect((await d.save()).result).toMatchObject({ kind: "written" })
			expect(await d.undo()).toMatchObject({ ok: true })

			// The redo is gone with it: no step of the history names the image any more.
			expect(
				await d.command(
					where === "the picture"
						? { family: "shape", kind: "setXfrm", target, xfrm: { ...xfrm, x: 0 } }
						: { family: "slide", kind: "hide", slides: [where === "its slide" ? target.slide : other], hidden: true }
				)
			).toMatchObject({ ok: true })

			for (let k = 0; k < 2; k++) {
				const { result, bytes } = await d.save()

				expect(result, where).toMatchObject({ kind: "written" })
				expect(await written(bytes), where).toEqual({ fill, images: ["Pictures/cat.png"] })
				// The next save's own change.
				expect(
					await d.command({ family: "slide", kind: "hide", slides: [other], hidden: (k === 0) !== (where === "another slide") })
				).toMatchObject({ ok: true })
			}
		}
	})

	it("writes an edited picture put back after the save that wrote its deletion", async () => {
		const DELETE = ({ slide, id }: Target): DeckOp => ({ family: "shape", kind: "delete", slide, shapes: [id] })
		const DELETE_SLIDE = ({ slide }: Target): DeckOp => ({ family: "slide", kind: "delete", slides: [slide] })
		const steps: readonly (readonly (((target: Target) => DeckOp) | "undo" | "save")[])[] = [
			[REPLACE, "undo", DELETE, "save", "undo"],
			[REPLACE, DELETE, "save", "undo", "undo"],
			[REPLACE, "save", DELETE, "save", "undo", "save", "undo"],
			[CROP, DELETE, "save", "undo", "save", "undo"],
			[CROP, "save", DELETE, "save", "undo", "save", "undo"],
			[ADJUST, "save", DELETE, "save", "undo", "save", "undo"],
			[REPLACE, "save", DELETE_SLIDE, "save", "undo", "save", "undo"],
			[CROP, "save", DELETE_SLIDE, "save", "undo", "save", "undo"]
		]

		for (const [name, properties] of SOURCES)
			for (const [at, sequence] of steps.entries()) {
				const { d, target, fill } = await drive(
					odpBytes({
						automatic: `<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:stroke="none" draw:fill="none"${properties}/></style:style>`,
						body:
							`<draw:page draw:name="One" draw:master-page-name="M">${PICTURE}</draw:page>` +
							'<draw:page draw:name="Two" draw:master-page-name="M"></draw:page>',
						extra: [{ name: "Pictures/cat.png", data: png(200, 100), mediaType: "image/png" }]
					})
				)
				const other = d.session.deck.slides[1] as SlideRef
				const label = `${name}, sequence ${String(at)}`

				for (const step of sequence)
					if (step === "save") expect((await d.save()).result, label).toMatchObject({ kind: "written" })
					else expect(await (step === "undo" ? d.undo() : d.command(step(target))), label).toMatchObject({ ok: true })

				// The save of the last undo, and one a later edit makes.
				for (const hidden of [undefined, true]) {
					if (hidden !== undefined)
						expect(await d.command({ family: "slide", kind: "hide", slides: [other], hidden })).toMatchObject({ ok: true })

					const { result, bytes } = await d.save()

					expect(result, label).toMatchObject({ kind: "written" })
					expect(await written(bytes), label).toEqual({ fill, images: ["Pictures/cat.png"] })
				}
			}
	})

	it("writes a border or shadow edited along with the image, in one save or several, and undone with it", async () => {
		const BORDER = ({ slide, id }: Target): DeckOp => ({
			family: "shape",
			kind: "setProps",
			target: { slide, id },
			props: { ln: { w: 25_400, fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } } }
		})
		const SHADOW = ({ slide, id }: Target): DeckOp => ({
			family: "shape",
			kind: "setProps",
			target: { slide, id },
			props: {
				effects: {
					effects: [{ kind: "outerShdw", blurRad: 0, dist: 50_800, dir: 2_700_000, color: { kind: "srgb", rgb: "000000" } }]
				}
			}
		})

		for (const [name, properties] of [SOURCES[0], SOURCES[1]])
			for (const [what, op] of [
				["replace", REPLACE],
				["crop", CROP],
				["adjust", ADJUST]
			] as const)
				for (const [mark, style] of [
					['draw:stroke="solid"', BORDER],
					['draw:shadow="visible"', SHADOW]
				] as const)
					for (const between of [true, false])
						for (const steps of [
							[op, style],
							[style, op]
						]) {
							const label = `${name}, ${what}, ${mark}, ${String(between)}`
							const { d, target, fill } = await drive(styled(properties))
							const saved = async (): Promise<string> => {
								const { result, bytes } = await d.save()

								expect(result, label).toMatchObject({ kind: "written" })
								expect(await modelVsFile(d, bytes ?? new Uint8Array(), "odp"), label).toBe("")

								return text((await entriesOf(bytes ?? new Uint8Array())).get("content.xml"))
							}

							for (const [at, step] of steps.entries()) {
								expect(await d.command(step(target)), label).toMatchObject({ ok: true })
								if (between || at === 1) expect((await saved()).includes(mark), label).toBe(at === 1 || step === style)
							}

							for (let k = 0; k < 2; k++) {
								expect(await d.undo(), label).toMatchObject({ ok: true })
								if (between) await saved()
							}

							if (!between) await saved()

							const shape = d.session.deck.nodes.get(target.slide)?.shapes.find(each => each.id === target.id)

							expect(shape?.props?.fill, label).toEqual(fill)
						}
	})

	it("takes a crop of the file off, undone, redone and across a deletion", async () => {
		const UNCROP = (target: Target): DeckOp => ({ family: "picture", kind: "crop", target, crop: undefined })
		const DELETE = ({ slide, id }: Target): DeckOp => ({ family: "shape", kind: "delete", slide, shapes: [id] })

		for (const [name, properties] of SOURCES.filter(([each]) => each.startsWith("cropped")))
			for (const deleted of [false, true]) {
				const { d, target, fill } = await drive(styled(properties))
				const saved = async () => {
					const { result, bytes } = await d.save()

					expect(result, name).toMatchObject({ kind: "written" })

					return (await written(bytes)).fill
				}

				expect(await d.command(UNCROP(target))).toMatchObject({ ok: true })

				if (deleted) {
					expect(await d.command(DELETE(target))).toMatchObject({ ok: true })
					expect((await d.save()).result).toMatchObject({ kind: "written" })
					expect(await d.undo()).toMatchObject({ ok: true })
				}

				expect(await saved(), name).not.toHaveProperty("crop")
				expect(await d.undo()).toMatchObject({ ok: true })
				expect(await saved(), name).toEqual(fill)
				expect(await d.redo()).toMatchObject({ ok: true })
				expect(await saved(), name).not.toHaveProperty("crop")
			}
	})

	// A page with a cropped picture (id 2), a box and a group of an adjusted picture and a box.
	const mixed = (): Uint8Array => {
		const box = (name: string, y: number): string =>
			`<draw:custom-shape draw:name="${name}" svg:x="2cm" svg:y="${String(y)}cm" svg:width="5cm" svg:height="2cm"><text:p/><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle" draw:enhanced-path="M 0 0 L 21600 0 21600 21600 0 21600 0 0 Z N"/></draw:custom-shape>`
		const cat = (name: string, style: string, y: number): string =>
			PICTURE.replace('draw:name="Cat" draw:style-name="gr1"', `draw:name="${name}" draw:style-name="${style}"`).replace(
				'svg:y="4cm"',
				`svg:y="${String(y)}cm"`
			)

		return odpBytes({
			automatic:
				'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:stroke="none" draw:fill="none" fo:clip="rect(5pt, 10pt, 7.5pt, 3pt)"/></style:style>' +
				'<style:style style:name="gr2" style:family="graphic"><style:graphic-properties draw:stroke="none" draw:fill="none" draw:luminance="20%"/></style:style>',
			body:
				`<draw:page draw:name="One" draw:master-page-name="M">${cat("Cropped", "gr1", 1)}${box("Box", 6)}<draw:g draw:name="G">${cat("Member", "gr2", 9)}${box("Beside", 14)}</draw:g></draw:page>` +
				'<draw:page draw:name="Two" draw:master-page-name="M"></draw:page>',
			extra: [{ name: "Pictures/cat.png", data: png(200, 100), mediaType: "image/png" }]
		})
	}
	const opened = async () => {
		const d = await driveSession(mixed())
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const find = (name: string, shapes = d.session.deck.nodes.get(slide)?.shapes ?? []): ShapeNode => {
			for (const shape of shapes) {
				if (shape.name === name) return shape

				const inner = shape.children?.find(child => child.name === name)

				if (inner !== undefined) return inner
			}

			throw new Error(name)
		}
		const run = async (op: DeckOp): Promise<void> => {
			expect(JSON.stringify(await d.command(op))).toContain('"ok":true')
		}
		const saves = async (): Promise<void> => {
			const { result, bytes } = await d.save()

			expect(result).toMatchObject({ kind: "written" })
			expect(await modelVsFile(d, bytes ?? new Uint8Array(), "odp")).toBe("")
		}

		return { d, slide, find, run, saves }
	}

	it("writes a picture the file crops wherever it goes without a crop edit", async () => {
		const DELETE = (slide: SlideRef, find: (name: string) => ShapeNode): DeckOp => ({
			family: "shape",
			kind: "delete",
			slide,
			shapes: [find("Cropped").id]
		})
		const GROUP = (slide: SlideRef, find: (name: string) => ShapeNode): DeckOp => ({
			family: "shape",
			kind: "group",
			slide,
			shapes: [find("Cropped").id, find("Box").id]
		})

		// Undone while the save that has it uploads.
		for (const op of [DELETE, GROUP]) {
			const { d, slide, find, run, saves } = await opened()
			const crop = find("Cropped").props?.fill

			await run(op(slide, find))

			const release = d.drive.hold()
			const saving = d.begin()

			while (d.drive.received === 0) await new Promise(resolve => setTimeout(resolve, 1))

			expect((await d.undo()).ok).toBe(true)
			release()
			await (await saving).commit()
			await saves()
			expect(find("Cropped").props?.fill).toEqual(crop)
		}

		// A copy or a group, then a delete of the slide or a size change, undone after its save.
		for (const first of ["copy", "group"])
			for (const then of ["delete", "size"]) {
				const { d, slide, find, run, saves } = await opened()
				const { cx, cy } = d.session.deck.size

				await run(
					first === "group"
						? GROUP(slide, find)
						: { family: "shape", kind: "duplicate", slide, shapes: [find("Cropped").id], dx: 1000, dy: 1000 }
				)
				await run(
					then === "delete"
						? { family: "slide", kind: "delete", slides: [slide] }
						: { family: "design", kind: "setSize", scale: "ensureFit", cx: cx / 2, cy: cy / 2 }
				)
				await saves()
				expect((await d.undo()).ok).toBe(true)
				await saves()
			}
	})

	it("writes an image's edit and a new image with the move and scale of their group", async () => {
		const { slide, find, run, saves, d } = await opened()
		const group = find("G")
		const box = group.xfrm as Xfrm

		await run({ family: "picture", kind: "adjust", target: { slide, id: find("Member").id }, adjust: { grayscale: true } })
		await run({
			family: "shape",
			kind: "setXfrm",
			target: { slide, id: group.id },
			xfrm: { ...box, x: box.x + 720_000, cx: box.cx / 2, cy: box.cy / 2, rot: 5_400_000 }
		})
		await saves()
		expect(find("Member").props?.fill).toMatchObject({ adjust: { grayscale: true } })

		// Its image replaced in a group flipped before the same save, then put back.
		await run({
			family: "shape",
			kind: "setXfrm",
			target: { slide, id: find("G").id },
			xfrm: { ...(find("G").xfrm as Xfrm), rot: 0, flipH: true }
		})
		await run({ family: "picture", kind: "replace", target: { slide, id: find("Member").id }, image: image(40, 20) })
		await saves()

		for (let k = 0; k < 4; k++) expect((await d.undo()).ok).toBe(true)

		await saves()
	})
})
