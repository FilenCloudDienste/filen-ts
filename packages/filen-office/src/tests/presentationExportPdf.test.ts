import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { standardSecurityKey } from "../core/pdfwrite/crypto"
import { pasteShapesOp } from "../core/presentation/edit/clip"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { SlideRef } from "../core/presentation/model"
import { fitBox, handoutPage, pageCount, type HandoutsPerPage } from "../core/presentation/pages"
import { JPEG_32x24, inflatedStreams } from "./pdfWriteFixtures"
import { COLOR_MAP, NS, body, buildPptx, para, sp, tree, xfrm } from "./pptxFixtures"
import { deckPdf, installTestRealm, jobSession, openDeck } from "./presentationExportFixtures"
import { installPresentationRealm, type RealmCanvas } from "../dom/presentation/services"
import { openPdf, pageText, paintAlphas, pdfAssets, structRoles } from "./docxPdfFixtures"
import { pdfJob } from "../dom/presentation/jobs/pdf"
import { installJobsRealm } from "../dom/presentation/raster"
import { METHOD_HANDLERS, PRESENTATION_LANES } from "../dom/presentation/engine"
import { clip } from "../dom/presentation/engine/clip"
import { editCapability } from "../dom/presentation/engine/edit"
import { review } from "../dom/presentation/engine/review"

// Slides as a tagged PDF: text drawn and extractable, the structure (H1 title, list items, Figure with alt text,
// artifacts for layout art and footers), only http/https/mailto and slide links, picture bullets drawn, handouts in
// their grid, and a protected deck's PDF encrypted under its password.

const EMU = 9525
const TITLE = sp(2, "Title 1", 'type="title"', xfrm(100 * EMU, 40 * EMU, 760 * EMU, 80 * EMU), body(para("Quarterly results")))
// A JPEG passes through as it is (no decoder needed).
const PIXEL = JPEG_32x24

function pic(id: number, descr: string, rId: string): string {
	return (
		`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="Picture ${String(id)}" descr="${descr}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>` +
		`<p:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
		`<p:spPr>${xfrm(600 * EMU, 300 * EMU, 200 * EMU, 150 * EMU)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
	)
}

function bodyShape(paragraphs: string): string {
	return sp(3, "Content 2", 'idx="1"', xfrm(100 * EMU, 150 * EMU, 450 * EMU, 300 * EMU), body(paragraphs))
}

const LINKED =
	'<a:p><a:r><a:rPr lang="en-GB"><a:hlinkClick r:id="rId10"/></a:rPr><a:t>Read the report</a:t></a:r></a:p>' +
	'<a:p><a:r><a:rPr lang="en-GB"><a:hlinkClick r:id="rId11"/></a:rPr><a:t>Run me</a:t></a:r></a:p>' +
	'<a:p><a:r><a:rPr lang="en-GB"><a:hlinkClick r:id="rId12" action="ppaction://hlinksldjump"/></a:rPr><a:t>See appendix</a:t></a:r></a:p>'

// A link per relative jump (ECMA-376 Part 1 §21.1.2.3.5, ppaction://hlinkshowjump).
const JUMPS = ["nextslide", "previousslide", "firstslide", "lastslide"]
	.map(
		jump =>
			`<a:p><a:r><a:rPr lang="en-GB"><a:hlinkClick r:id="" action="ppaction://hlinkshowjump?jump=${jump}"/></a:rPr><a:t>${jump}</a:t></a:r></a:p>`
	)
	.join("")

// A one-cell table.
function table(paragraphs: string): string {
	return (
		'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="7" name="Table 6"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
		`<p:xfrm><a:off x="${String(100 * EMU)}" y="${String(150 * EMU)}"/><a:ext cx="${String(400 * EMU)}" cy="${String(200 * EMU)}"/></p:xfrm>` +
		'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">' +
		`<a:tbl><a:tblGrid><a:gridCol w="${String(400 * EMU)}"/></a:tblGrid><a:tr h="${String(200 * EMU)}"><a:tc>` +
		`<a:txBody><a:bodyPr/>${paragraphs}</a:txBody><a:tcPr/></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
	)
}

// Four slides and a handout master with a header and date hf turns off, a footer, a page number, a body placeholder (no
// handout page prints one) and a plain shape.
function handoutDeck(): Uint8Array {
	const slides = Array.from({ length: 4 }, (_, index) => ({ shapes: TITLE.replace("Quarterly results", `Slide ${String(index + 1)}`) }))
	const pageNumber =
		'<a:p><a:r><a:rPr lang="en-GB"/><a:t>Sheet </a:t></a:r><a:fld id="{B6F15528-21DE-4FAA-801E-634DDDAF4B2B}" type="slidenum"><a:rPr lang="en-GB"/><a:t>‹#›</a:t></a:fld></a:p>'
	const master =
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:handoutMaster ${NS}>` +
		tree(
			sp(2, "Header Placeholder 1", 'type="hdr" sz="quarter"', xfrm(0, 0, 2971800, 458788), body(para("Hidden header"))) +
				sp(
					3,
					"Footer Placeholder 2",
					'type="ftr" sz="quarter" idx="2"',
					xfrm(0, 8685213, 2971800, 458787),
					body(para("Handout footer"))
				) +
				sp(
					4,
					"Slide Number Placeholder 3",
					'type="sldNum" sz="quarter" idx="3"',
					xfrm(3884613, 8685213, 2971800, 458787),
					body(pageNumber)
				) +
				sp(5, "Body Placeholder 4", 'type="body" idx="4"', xfrm(0, 4000000, 2971800, 458787), body(para("Master prompt"))) +
				sp(6, "Company mark", undefined, xfrm(3884613, 0, 2971800, 458788), body(para("Company mark")))
		) +
		`<p:clrMap ${COLOR_MAP}/><p:hf hdr="0" dt="0"/></p:handoutMaster>`

	return buildPptx({
		slides,
		presentationRels: [["rId4", "handoutMaster", "handoutMasters/handoutMaster1.xml"]],
		presentation: '<p:handoutMasterIdLst><p:handoutMasterId r:id="rId4"/></p:handoutMasterIdLst>',
		parts: {
			"ppt/handoutMasters/handoutMaster1.xml": {
				data: master,
				type: "application/vnd.openxmlformats-officedocument.presentationml.handoutMaster+xml"
			},
			"ppt/handoutMasters/_rels/handoutMaster1.xml.rels": {
				data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>'
			}
		}
	})
}

function deck(): Uint8Array {
	return buildPptx({
		sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
		slides: [
			{
				shapes: TITLE + bodyShape(para("Revenue up") + para("Costs down")) + pic(5, "A rising chart", "rId9"),
				rels: [["rId9", "image", "../media/image1.jpeg"]]
			},
			{
				shapes: TITLE + bodyShape(LINKED),
				rels: [
					["rId10", "hyperlink", "https://example.com/report", "External"],
					["rId11", "hyperlink", "javascript:alert(1)", "External"],
					["rId12", "slide", "slide3.xml"]
				]
			},
			{ shapes: sp(2, "Title 1", 'type="title"', xfrm(100 * EMU, 40 * EMU, 760 * EMU, 80 * EMU), body(para("Appendix"))) }
		],
		parts: { "ppt/media/image1.jpeg": { data: PIXEL, type: "image/jpeg" } }
	})
}

// A deck with an SVG picture (no raster fallback) on each slide, its blip's children and crop as given; with `fill`
// (a:fillRect's sides), the picture fills a rectangle of the same box, `upright` one turned by 45 degrees that its fill does not turn with.
function svgDeck(
	slides: readonly { readonly effects?: string; readonly crop?: string; readonly fill?: string; readonly upright?: boolean }[]
): Uint8Array {
	const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="20" height="20" fill="#ff0000"/></svg>'

	return buildPptx({
		sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
		slides: slides.map(({ effects = "", crop = "", fill, upright = false }) => {
			const blip = `<a:blip r:embed="rId9">${effects}</a:blip>${crop === "" ? "" : `<a:srcRect ${crop}/>`}`

			return {
				shapes:
					fill === undefined
						? pic(5, "A red square", "rId9").replace('<a:blip r:embed="rId9"/>', blip)
						: sp(
								5,
								"A red square",
								undefined,
								`${xfrm(100 * EMU, 100 * EMU, 200 * EMU, 150 * EMU).replace("<a:xfrm>", `<a:xfrm rot="${upright ? "2700000" : "0"}">`)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
									`<a:blipFill${upright ? ' rotWithShape="0"' : ""}>${blip}<a:stretch><a:fillRect ${fill}/></a:stretch></a:blipFill>`
							),
				rels: [["rId9", "image", "../media/image1.svg"]]
			}
		}),
		parts: { "ppt/media/image1.svg": { data: new TextEncoder().encode(svg), type: "image/svg+xml" } }
	})
}

// A realm canvas whose SVG rasters are opaque red, recording the side asked for each.
function redSvgRealm(): { readonly canvas: RealmCanvas; readonly asked: number[] } {
	const asked: number[] = []
	const canvas: RealmCanvas = {
		canvas: (width, height) =>
			({
				width,
				height,
				close: () => undefined,
				getContext: () => ({
					drawImage: () => undefined,
					getImageData: (_x: number, _y: number, w: number, h: number) => {
						const data = new Uint8ClampedArray(w * h * 4)

						for (let at = 0; at < data.length; at += 4) data.set([255, 0, 0, 255], at)

						return { width: w, height: h, data }
					}
				}),
				transferToImageBitmap: () => ({ width, height, close: () => undefined })
			}) as never,
		svg: (_bytes, side) => {
			asked.push(side)

			return Promise.resolve({ width: side, height: side, close: () => undefined })
		},
		decode: () => Promise.resolve(undefined),
		copy: () => Promise.resolve(undefined),
		fontsReady: () => Promise.resolve()
	}

	return { canvas, asked }
}

// The first pixel (r, g, b) of the picture a page draws.
async function picturePixel(document: pdfjs.PDFDocumentProxy, number: number): Promise<number[]> {
	const page = await document.getPage(number)
	const { fnArray, argsArray } = await page.getOperatorList()
	const name = (argsArray[fnArray.indexOf(pdfjs.OPS.paintImageXObject)] as [string])[0]
	const image = await new Promise<{ readonly data: ArrayLike<number> }>(resolve => {
		// A picture several pages draw is held for the document.
		const objects = name.startsWith("g_") ? page.commonObjs : page.objs

		objects.get(name, resolve)
	})

	return Array.from(image.data).slice(0, 3)
}

async function annotations(pdf: pdfjs.PDFDocumentProxy, page: number): Promise<{ url?: string; dest?: unknown }[]> {
	return (await (await pdf.getPage(page)).getAnnotations()) as { url?: string; dest?: unknown }[]
}

beforeAll(() => {
	installTestRealm()
})

afterAll(() => {
	installPresentationRealm(undefined)
})

describe("presentation PDF export", () => {
	it("writes a jump to a slide deleted since as one to the next slide, as a save does", { timeout: 60_000 }, async () => {
		const shapes = (words: string): string => sp(5, "Box", undefined, xfrm(100 * EMU, 300 * EMU, 90 * EMU, 50 * EMU), body(para(words)))
		const context = await openDeck(buildPptx({ slides: ["one", "two", "three"].map(words => ({ shapes: shapes(words) })) }))
		const [first, second, third] = context.session.deck.slides as SlideRef[]
		const run = async (op: DeckOp): Promise<void> => {
			expect(await editCapability.command(context, op)).toMatchObject({ ok: true })
		}

		for (const slide of context.session.deck.slides) await review(context, slide)

		await run({
			family: "shape",
			kind: "setAction",
			target: { slide: first as SlideRef, id: 5 },
			trigger: "click",
			action: { kind: "slide", slide: third as SlideRef }
		})

		const copied = await clip(context, { kind: "shapes", slide: first as SlideRef, shapes: [5] })

		if (!copied.ok || copied.clip.kind !== "shapes") throw new Error("not copied")

		await run({ family: "slide", kind: "delete", slides: [third as SlideRef] })

		const paste = pasteShapesOp(copied.clip, { slide: first as SlideRef, boxes: [], sameDeck: true, format: "pptx" })

		if (typeof paste === "string") throw new Error(paste)

		await run(paste)

		const links = await annotations(await openPdf((await deckPdf(context)).bytes), 1)

		expect(links.map(({ dest }) => dest)).toEqual([`slide:${String(second)}`, `slide:${String(second)}`])
	})

	it("writes one page per slide at the slide's size, its text extractable", { timeout: 60_000 }, async () => {
		const context = await openDeck(deck())
		const { bytes } = await deckPdf(context)
		const pdf = await openPdf(bytes)

		expect(pdf.numPages).toBe(3)

		const [width, height] = (await pdf.getPage(1)).view.slice(2)

		// 9144000 x 5143500 EMU = 960 x 540 px = 720 x 405 pt.
		expect([width, height]).toEqual([720, 405])
		expect((await pageText(pdf, 1)).replace(/\s+/gu, " ")).toContain("Quarterly results")
		expect((await pageText(pdf, 1)).replace(/\s+/gu, "")).toContain("Revenueup")
	})

	it("tags the title H1, the body P, and a picture a Figure with its alt text", { timeout: 60_000 }, async () => {
		const context = await openDeck(deck())
		const pdf = await openPdf((await deckPdf(context)).bytes)
		const roles = await structRoles(pdf, 1)

		expect(roles).toContain("Sect")
		expect(roles).toContain("H1")
		expect(roles).toContain("Figure")
		expect(roles.filter(role => role === "H1")).toHaveLength(1)

		const tree = JSON.stringify(await (await pdf.getPage(1)).getStructTree())

		expect(tree).toContain("A rising chart")
	})

	it("tags bulleted paragraphs as list items", { timeout: 60_000 }, async () => {
		const context = await openDeck(deck())
		const roles = await structRoles(await openPdf((await deckPdf(context)).bytes), 1)

		expect(roles).toContain("L")
		expect(roles.filter(role => role === "LI")).toHaveLength(2)
	})

	it("links http(s) URLs and slide jumps, never another scheme", { timeout: 60_000 }, async () => {
		const context = await openDeck(deck())
		const pdf = await openPdf((await deckPdf(context)).bytes)
		const links = await annotations(pdf, 2)

		expect(links.map(link => link.url).filter(url => url !== undefined)).toEqual(["https://example.com/report"])
		// The jump to slide 3 resolves to its page.
		const jump = links.find(link => link.dest !== undefined)

		expect(jump).toBeDefined()

		const dest = typeof jump?.dest === "string" ? await pdf.getDestination(jump.dest) : (jump?.dest as unknown[])
		const target = dest?.[0] as { num: number; gen: number }

		expect(await pdf.getPageIndex(target)).toBe(2)
		expect(JSON.stringify(links)).not.toContain("javascript")
	})

	it("writes a shape's own link under the links of its text", { timeout: 60_000 }, async () => {
		const shape = bodyShape(LINKED).replace(/(<p:cNvPr [^>]*)\/>/u, '$1><a:hlinkClick r:id="rId9"/></p:cNvPr>')
		const context = await openDeck(
			buildPptx({
				slides: [
					{
						shapes: shape,
						rels: [
							["rId9", "hyperlink", "https://example.com/shape", "External"],
							["rId10", "hyperlink", "https://example.com/report", "External"],
							["rId11", "hyperlink", "https://example.com/run", "External"],
							["rId12", "slide", "slide1.xml"]
						]
					}
				]
			})
		)
		const links = await annotations(await openPdf((await deckPdf(context)).bytes), 1)

		// The last annotation is the topmost.
		expect(links.map(link => link.url)).toEqual([
			"https://example.com/shape",
			"https://example.com/report",
			"https://example.com/run",
			undefined
		])
	})

	it("drops a slide jump to a slide the export leaves out", { timeout: 60_000 }, async () => {
		const context = await openDeck(deck())
		const refs = context.session.deck.slides.slice(0, 2)
		const pdf = await openPdf((await deckPdf(context, { refs })).bytes)

		expect((await annotations(pdf, 2)).filter(link => link.dest !== undefined)).toHaveLength(0)
	})

	it("links next, previous, first and last slide jumps in a table cell as in a text box", { timeout: 60_000 }, async () => {
		const plain = { shapes: TITLE }
		const context = await openDeck(
			buildPptx({ slides: [plain, plain, { shapes: bodyShape(JUMPS) }, { shapes: table(JUMPS) }, plain, plain] })
		)
		const { bytes, outcome } = await deckPdf(context)
		const pdf = await openPdf(bytes)
		const targets = async (page: number): Promise<number[]> =>
			await Promise.all(
				(await annotations(pdf, page)).map(async ({ dest }) => {
					const target = (typeof dest === "string" ? await pdf.getDestination(dest) : (dest as unknown[]))?.[0]

					return (await pdf.getPageIndex(target as { num: number; gen: number })) + 1
				})
			)

		expect(await targets(3)).toEqual([4, 2, 1, 6])
		expect(await targets(4)).toEqual([5, 3, 1, 6])
		expect(outcome.pdf?.refused).toEqual([])
	})

	it("draws a picture bullet's picture", { timeout: 60_000 }, async () => {
		const bullet =
			'<a:p><a:pPr marL="342900" indent="-342900"><a:buBlip><a:blip r:embed="rId9"/></a:buBlip></a:pPr><a:r><a:rPr lang="en-GB" sz="2400"/><a:t>Pictured</a:t></a:r></a:p>'
		const bytes = buildPptx({
			sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
			slides: [{ shapes: bodyShape(bullet), rels: [["rId9", "image", "../media/image1.jpeg"]] }],
			parts: { "ppt/media/image1.jpeg": { data: PIXEL, type: "image/jpeg" } }
		})
		const context = await openDeck(bytes)
		const pdf = await openPdf((await deckPdf(context)).bytes)
		const operators = await (await pdf.getPage(1)).getOperatorList()
		const images = operators.fnArray.filter(fn => fn === pdfjs.OPS.paintImageXObject || fn === pdfjs.OPS.paintInlineImageXObject)

		expect(images.length).toBe(1)
	})

	it("draws a picture bullet opaque beside translucent text", { timeout: 60_000 }, async () => {
		const bullet =
			'<a:p><a:pPr marL="342900" indent="-342900"><a:buBlip><a:blip r:embed="rId9"/></a:buBlip></a:pPr><a:r><a:rPr lang="en-GB" sz="2400">' +
			'<a:solidFill><a:srgbClr val="FF0000"><a:alpha val="20000"/></a:srgbClr></a:solidFill></a:rPr><a:t>Faint</a:t></a:r></a:p>'
		const context = await openDeck(
			buildPptx({
				sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
				slides: [{ shapes: bodyShape(bullet), rels: [["rId9", "image", "../media/image1.jpeg"]] }],
				parts: { "ppt/media/image1.jpeg": { data: PIXEL, type: "image/jpeg" } }
			})
		)
		const pdf = await openPdf((await deckPdf(context)).bytes)

		expect((await paintAlphas(pdf, 1)).filter(([kind]) => kind === "image")).toEqual([["image", 1]])
	})

	it("draws an SVG picture without a raster fallback from the realm's raster of it", { timeout: 60_000 }, async () => {
		const svg = new TextEncoder().encode(
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="20" height="20"/></svg>'
		)
		const bytes = buildPptx({
			sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
			slides: [{ shapes: pic(5, "A red square", "rId9"), rels: [["rId9", "image", "../media/image1.svg"]] }],
			parts: { "ppt/media/image1.svg": { data: svg, type: "image/svg+xml" } }
		})
		const asked: number[] = []
		const canvas: RealmCanvas = {
			canvas: (width, height) =>
				({
					width,
					height,
					close: () => undefined,
					getContext: () => ({
						drawImage: () => undefined,
						getImageData: (_x: number, _y: number, w: number, h: number) => ({
							width: w,
							height: h,
							data: new Uint8ClampedArray(w * h * 4).fill(255)
						})
					}),
					transferToImageBitmap: () => ({ width, height, close: () => undefined })
				}) as never,
			svg: (_bytes, side) => {
				asked.push(side)

				return Promise.resolve({ width: side, height: side, close: () => undefined })
			},
			decode: () => Promise.resolve(undefined),
			copy: () => Promise.resolve(undefined),
			fontsReady: () => Promise.resolve()
		}
		const { bytes: pdfBytes, outcome } = await deckPdf(await openDeck(bytes), { canvas })
		const operators = await (await (await openPdf(pdfBytes)).getPage(1)).getOperatorList()

		// 200 px on the page, rasterised at 2 px per px, in 128 px steps.
		expect(asked).toEqual([512])
		expect(operators.fnArray.filter(fn => fn === pdfjs.OPS.paintImageXObject)).toHaveLength(1)
		expect(new TextDecoder("latin1").decode(pdfBytes)).toContain("/Width 512")
		expect(outcome.pdf?.refused ?? []).toEqual([])
	})

	it("rasterises a cropped SVG picture at the size its whole picture lands at", { timeout: 60_000 }, async () => {
		const crops: readonly (readonly [crop: string, side: number])[] = [
			// A fifth of 200 px × 150 px left: 1000 px × 750 px whole.
			['l="40000" t="40000" r="40000" b="40000"', 2048],
			// Cut on its shorter side alone: 200 px × 1500 px whole.
			['t="45000" b="45000"', 3072],
			// Padded, not cut: 100 px × 75 px whole.
			['l="-50000" t="-50000" r="-50000" b="-50000"', 256]
		]

		for (const [crop, side] of crops) {
			const { canvas, asked } = redSvgRealm()

			await deckPdf(await openDeck(svgDeck([{ crop }])), { canvas })

			expect(asked).toEqual([side])
		}
	})

	it("rasterises an SVG picture fill at the size its fill rectangle lands at", { timeout: 60_000 }, async () => {
		const fills: readonly (readonly [fill: string, crop: string, side: number])[] = [
			["", "", 512],
			// Two boxes past each side: 1000 px × 750 px.
			['l="-200000" t="-200000" r="-200000" b="-200000"', "", 2048],
			// The left half of the box, a quarter of the picture's width shown there: 400 px × 150 px whole.
			['r="50000"', 'l="75000"', 896],
			// Nothing of the box left to fill.
			['l="60000" r="60000"', "", 0]
		]

		for (const [fill, crop, side] of fills) {
			const { canvas, asked } = redSvgRealm()

			await deckPdf(await openDeck(svgDeck([{ fill, crop }])), { canvas })

			expect(asked).toEqual(side === 0 ? [] : [side])

			asked.length = 0
			await deckPdf(await openDeck(svgDeck([{ fill, crop, upright: true }])), { canvas })

			expect(asked).toEqual(side === 0 ? [] : [side])
		}
	})

	it("recolours an SVG picture as the slide shows it, the same part plain elsewhere", { timeout: 60_000 }, async () => {
		const { canvas, asked } = redSvgRealm()
		const deckBytes = svgDeck([{}, { effects: "<a:grayscl/>" }, {}, { effects: "<a:grayscl/>" }])
		const { bytes, outcome } = await deckPdf(await openDeck(deckBytes), { canvas })
		const pdf = await openPdf(bytes)
		const [red = 0, green, blue] = await picturePixel(pdf, 2)

		expect(await picturePixel(pdf, 1)).toEqual([255, 0, 0])
		expect(await picturePixel(pdf, 3)).toEqual([255, 0, 0])
		expect(red).toBeLessThan(255)
		expect([green, blue]).toEqual([red, red])
		expect(await picturePixel(pdf, 4)).toEqual([red, red, red])
		// One raster per colouring, however many slides draw it.
		expect(asked).toEqual([512, 512])
		expect(outcome.pdf?.refused).toEqual([])
	})

	it("lays handouts out in their grid: ceil(N / k) pages", { timeout: 60_000 }, async () => {
		const slides = Array.from({ length: 7 }, (_, index) => ({
			shapes: TITLE.replace("Quarterly results", `Slide ${String(index + 1)}`)
		}))
		const context = await openDeck(buildPptx({ slides }))

		for (const perPage of [3, 6] as const) {
			const pdf = await openPdf((await deckPdf(context, { layout: "handouts", perPage })).bytes)

			expect(pdf.numPages).toBe(Math.ceil(7 / perPage))
			expect((await pageText(pdf, 1)).replace(/\s+/gu, " ")).toContain("Slide 2")
		}
	})

	it(
		"draws each handout page over the handout master: its art, the placeholders hf shows, the page's number",
		{ timeout: 60_000 },
		async () => {
			const context = await openDeck(handoutDeck())

			expect(context.session.deck.handoutMaster).toBeDefined()

			const pdf = await openPdf((await deckPdf(context, { layout: "handouts", perPage: 2 })).bytes)
			const first = (await pageText(pdf, 1)).replace(/\s+/gu, " ")
			const second = (await pageText(pdf, 2)).replace(/\s+/gu, " ")

			expect(pdf.numPages).toBe(2)
			expect(first).toContain("Slide 1")
			expect(first).toContain("Handout footer")
			expect(first).toContain("Company mark")
			expect(first).toContain("Sheet 1")
			expect(second).toContain("Sheet 2")
			// Turned off by hf, or not a placeholder a handout page prints.
			expect(first).not.toContain("Hidden header")
			expect(first).not.toContain("Master prompt")
		}
	)

	it(
		"answers a handout page's master in the background lane: footer and number as pagination, null without one",
		{ timeout: 60_000 },
		async () => {
			const context = await openDeck(handoutDeck())
			const master = await METHOD_HANDLERS.handoutMaster(context, 3)

			expect(PRESENTATION_LANES.handoutMaster).toBe("background")
			expect(master?.width).toBeCloseTo(720)
			expect(master?.height).toBeCloseTo(960)
			expect(master?.page.kinds).toEqual(["footer", "number", "art"])
			expect(master?.page.render.layers).toHaveLength(3)

			const plain = await openDeck(buildPptx({ slides: [{ shapes: TITLE }] }))

			expect(await METHOD_HANDLERS.handoutMaster(plain, 1)).toBeNull()
		}
	)

	it("encrypts the PDF (AES-256) with a key made from the source's password", { timeout: 60_000 }, async () => {
		const context = await openDeck(deck())
		const securityKey = await standardSecurityKey("tika")
		const { bytes } = await deckPdf(context, { securityKey })

		await expect(openPdf(bytes)).rejects.toThrow()

		const pdf = await openPdf(bytes, "tika")

		expect(pdf.numPages).toBe(3)
		expect(new TextDecoder("latin1").decode(bytes)).toContain("/V 5")
	})

	it("refuses a protected PDF of a deck with no password with the typed password reason", { timeout: 60_000 }, async () => {
		const context = await openDeck(deck())
		const reader = jobSession(context)
		let written = 0

		installJobsRealm({ assets: pdfAssets, lang: "en-GB" })

		try {
			const outcome = await pdfJob.run(
				{ layout: "slides", includeHidden: true, protect: true },
				{
					session: reader.session,
					output: {
						write: chunk => {
							written += chunk.length

							return Promise.resolve()
						},
						close: () => Promise.resolve()
					},
					signal: { aborted: false, onAbort: () => undefined },
					progress: () => undefined
				}
			)

			expect(outcome).toMatchObject({ kind: "refused", reason: "passwordUnsupported" })
			expect(written).toBe(0)
		} finally {
			reader.close()
			installJobsRealm(undefined)
		}
	})

	it("writes an archival PDF/A-2b file when asked", { timeout: 60_000 }, async () => {
		const context = await openDeck(deck())
		const { bytes } = await deckPdf(context, { pdfa: true })
		const text = new TextDecoder("latin1").decode(bytes)

		expect(text).toContain("<pdfaid:part>2</pdfaid:part>")
		expect(text).toContain("<pdfaid:conformance>B</pdfaid:conformance>")
		expect(inflatedStreams(bytes)).toContain("/GTS_PDFA1")
	})

	it("writes the same bytes for the same deck", { timeout: 60_000 }, async () => {
		const context = await openDeck(deck())

		expect((await deckPdf(context)).bytes).toEqual((await deckPdf(context)).bytes)
	})
})

describe("handout and notes page geometry", () => {
	const slide = { cx: 9144000, cy: 5143500 }
	const paper = { cx: 6858000, cy: 9144000 }

	it("places k slides per page row by row inside a half-inch margin", () => {
		const grid: Record<HandoutsPerPage, number> = { 1: 1, 2: 2, 3: 3, 4: 4, 6: 6, 9: 9 }

		for (const perPage of [1, 2, 3, 4, 6, 9] as const) {
			const page = handoutPage(perPage, slide, paper)

			expect(page.slides).toHaveLength(grid[perPage])

			for (const box of page.slides) {
				expect(box.x).toBeGreaterThanOrEqual(48 - 1e-6)
				expect(box.y).toBeGreaterThanOrEqual(48 - 1e-6)
				expect(box.x + box.width).toBeLessThanOrEqual(page.width - 48 + 1e-6)
				expect(box.y + box.height).toBeLessThanOrEqual(page.height - 48 + 1e-6)
				// The slide's proportions kept.
				expect(box.width / box.height).toBeCloseTo(slide.cx / slide.cy, 6)
			}

			// Reading order: left to right, then down.
			const second = page.slides[1]
			const first = page.slides[0]

			if (first !== undefined && second !== undefined)
				expect(second.y > first.y + first.height - 1e-6 || (second.x > first.x && second.y === first.y)).toBe(true)
		}
	})

	it("rules notes lines beside each slide of the 3-per-page layout only", () => {
		expect(handoutPage(3, slide, paper).rules.every(rule => rule.ys.length > 0)).toBe(true)
		expect(handoutPage(6, slide, paper).rules).toHaveLength(0)
	})

	it("counts N pages for slides and notes, ceil(N / k) for handouts", () => {
		expect(pageCount(81)).toBe(81)
		expect(pageCount(81, 6)).toBe(14)
		expect(pageCount(81, 9)).toBe(9)
	})

	it("fits a slide into a box centred with its proportions", () => {
		expect(fitBox(16, 9, { x: 0, y: 0, width: 160, height: 160 })).toEqual({ x: 0, y: 35, width: 160, height: 90 })
	})
})
