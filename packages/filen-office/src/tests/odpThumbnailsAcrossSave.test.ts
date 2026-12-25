import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { SlideRef } from "../core/presentation/model"
import { encodeUtf8 } from "../core/xml/index"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { review } from "../dom/presentation/engine/review"
import { thumbsCapabilityOf } from "../dom/presentation/engine/thumbs"
import { readPart, renderSlideFor } from "../dom/presentation/engine/view"
import { installPresentationRealm, type RasterCanvas, type RasterImage } from "../dom/presentation/services"
import { HmtxMeasurer, nodeFontAssets, nodeFontHost } from "./layoutFixtures"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { RecordingCanvas } from "./presentationCanvasRecorder"

// Slides asked for while an OpenDocument deck is saved: the save's commit moves the deck onto the file it made, and every
// slide whose parse ends after it is read from that file, so the next save still knows where each came from.

const bitmap = (width: number, height: number): RasterImage => ({ width, height, close: () => undefined })

class Canvas extends RecordingCanvas implements RasterCanvas {
	getContext(): RecordingCanvas {
		return this
	}

	transferToImageBitmap(): RasterImage {
		return bitmap(this.width, this.height)
	}

	close(): void {}
}

beforeAll(() => {
	installPresentationRealm({
		text: {
			fontHost: nodeFontHost,
			replayFonts: true,
			fontAssets: nodeFontAssets,
			measurer: new HmtxMeasurer(),
			yield: () => Promise.resolve()
		},
		canvas: {
			canvas: (width, height) => new Canvas(Math.ceil(width), Math.ceil(height), "canvas"),
			decode: () => Promise.resolve(bitmap(1, 1)),
			copy: image => Promise.resolve(bitmap(image.width, image.height)),
			fontsReady: () => Promise.resolve()
		}
	})
})

afterAll(() => {
	installPresentationRealm(undefined)
})

const page = (name: string, extra = ""): string =>
	`<draw:page draw:name="${name}" draw:master-page-name="M">` +
	`<draw:frame svg:x="1cm" svg:y="1cm" svg:width="5cm" svg:height="2cm"><draw:text-box><text:p>${name}</text:p></draw:text-box></draw:frame>${extra}</draw:page>`

type Driven = Awaited<ReturnType<typeof driveSession>>

async function nudge(d: Driven, slide: SlideRef): Promise<boolean> {
	await review(d.context, slide)

	const shape = d.session.deck.nodes.get(slide)?.shapes[0]

	if (shape?.xfrm === undefined) throw new Error("no shape")

	const { ok } = await d.command({
		family: "shape",
		kind: "setXfrm",
		target: { slide, id: shape.id },
		xfrm: { ...shape.xfrm, x: shape.xfrm.x + 12_700 }
	})

	return ok
}

const epochsOf = (d: Driven): (number | undefined)[] =>
	d.session.deck.slides.map(slide => {
		const src = d.session.deck.nodes.get(slide)?.src

		return src?.format === "odp" ? src.epoch : undefined
	})

describe("thumbnails across a save's commit", () => {
	it("leave slides the next save still writes", async () => {
		const d = await driveSession(odpBytes({ body: ["One", "Two", "Three", "Four"].map(name => page(name)).join("") }), "odp")
		const slides = [...d.session.deck.slides]

		expect(await nudge(d, slides[0] as SlideRef)).toBe(true)

		let saved: string | undefined
		const capability = thumbsCapabilityOf(async (context, ref) => {
			const drawn = await renderSlideFor(context, ref)

			saved ??= (await d.save()).result.kind

			return drawn
		}, readPart)

		await capability.thumbnails(d.context, slides, 192)
		expect(saved).toBe("written")
		expect(epochsOf(d)).toEqual([1, 1, 1, 1])
		expect(await nudge(d, slides[2] as SlideRef)).toBe(true)
		expect((await d.save()).result.kind).toBe("written")
	})
})

// The header of a 100 x 80 px PNG.
const PNG = Uint8Array.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 100, 0, 0, 0, 80, 8, 6, 0, 0, 0, 0, 0, 0,
	0
])
const FRAME = 'svg:x="6cm" svg:y="6cm" svg:width="8cm" svg:height="6cm"'
const CHART =
	'<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.3"><office:body><office:chart><chart:chart chart:class="chart:bar"><chart:plot-area><chart:series chart:values-cell-range-address="local-table.$B$1:.$B$2"/></chart:plot-area><table:table table:name="local-table"><table:table-rows><table:table-row><table:table-cell/><table:table-cell office:value-type="float" office:value="1"/></table:table-row><table:table-row><table:table-cell/><table:table-cell office:value-type="float" office:value="2"/></table:table-row></table:table-rows></table:table></chart:chart></office:chart></office:body></office:document-content>'
const FORMULA = '<math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math>'
const NOTES = "<presentation:notes><draw:frame><draw:text-box><text:p>Said</text:p></draw:text-box></draw:frame></presentation:notes>"

// Pages that read more of the package than their own markup before they are done, each with notes.
const READING = odpBytes({
	automatic:
		'<style:style style:name="clip" style:family="graphic"><style:graphic-properties fo:clip="rect(0.1cm, 0.1cm, 0.1cm, 0.1cm)"/></style:style>',
	body: [
		page("One"),
		page("Cropped", `<draw:frame draw:style-name="clip" ${FRAME}><draw:image xlink:href="Pictures/a.png"/></draw:frame>${NOTES}`),
		page("Untyped", `<draw:frame ${FRAME}><draw:image xlink:href="Pictures/b.bin"/></draw:frame>${NOTES}`),
		page("Chart", `<draw:frame ${FRAME}><draw:object xlink:href="./Object 1"/></draw:frame>${NOTES}`),
		page("Formula", `<draw:frame ${FRAME}><draw:object xlink:href="./Object 2"/></draw:frame>${NOTES}`)
	].join(""),
	extra: [
		{ name: "Pictures/a.png", data: PNG, mediaType: "image/png" },
		{ name: "Pictures/b.bin", data: PNG },
		{ name: "Object 1/content.xml", data: encodeUtf8(CHART), mediaType: "text/xml" },
		{ name: "Object 2/content.xml", data: encodeUtf8(FORMULA), mediaType: "text/xml" }
	],
	manifestEntries:
		'<manifest:file-entry manifest:full-path="Object 1/" manifest:media-type="application/vnd.oasis.opendocument.chart"/>' +
		'<manifest:file-entry manifest:full-path="Object 2/" manifest:media-type="application/vnd.oasis.opendocument.formula"/>'
})

// A save whose upload has ended (the old file's reads wait for its commit), with what `start` asks for meanwhile.
async function straddle<T>(start: (d: Driven) => Promise<T>): Promise<{ readonly d: Driven; readonly answer: T }> {
	const d = await driveSession(READING, "odp")

	expect(await nudge(d, d.session.deck.slides[0] as SlideRef)).toBe(true)

	const begun = await d.begin()

	expect(begun.result.kind).toBe("written")

	const asked = start(d)

	// Every parse is at a read of the old file by now.
	await new Promise(resolve => setTimeout(resolve, 20))
	expect(epochsOf(d).slice(1)).toEqual([undefined, undefined, undefined, undefined])
	await begun.commit()

	return { d, answer: await asked }
}

async function savesOn(d: Driven): Promise<void> {
	const { deck } = d.session

	expect(epochsOf(d)).toEqual([1, 1, 1, 1, 1])

	// Each page with its own notes, and no notes left of the parses given up.
	const notes = deck.slides.flatMap(ref => deck.nodes.get(ref)?.notes ?? [])

	expect(new Set(notes).size).toBe(4)
	expect(notes.map(ref => deck.nodes.get(ref)?.kind)).toEqual(["notes", "notes", "notes", "notes"])
	expect([...deck.nodes.values()].filter(node => node.kind === "notes")).toHaveLength(4)

	for (const slide of deck.slides) expect(await nudge(d, slide)).toBe(true)

	expect((await d.save()).result.kind).toBe("written")
}

describe("slides whose parse a save's commit overtakes", () => {
	it("are read from the saved file for thumbnails", async () => {
		const { d } = await straddle(each =>
			thumbsCapabilityOf(renderSlideFor, readPart).thumbnails(each.context, each.session.deck.slides, 192)
		)

		await savesOn(d)
	})

	it("are read from the saved file for a caller that holds the replaced reading", async () => {
		const { d, answer: held } = await straddle(async each => {
			const parts = odpParts(each.session.deck)
			const [one, cropped, , , formula] = each.session.deck.slides

			await Promise.all([one, cropped, formula].map(ref => parts?.slide(ref as SlideRef)))

			return parts
		})

		// The others asked of it only after the commit.
		await held?.parseAll()

		const [, cropped, , , formula] = d.session.deck.slides.map(ref => d.session.deck.nodes.get(ref)?.shapes[1])

		expect(held).not.toBe(odpParts(d.session.deck))
		expect(cropped?.props?.fill).toMatchObject({ kind: "picture", crop: { l: expect.any(Number) as number } })
		expect(formula?.text?.paragraphs[0]?.runs[0]?.kind).toBe("math")
		// What it reads beside the pages is there too.
		expect(held?.contentTypes.typeOf("Pictures/b.bin")).toBe("image/png")
		expect(held?.document("/Object 1/chart.xml")).toBeDefined()
		await savesOn(d)
	})

	it("are drawn with their charts", async () => {
		const chart = (d: Driven): SlideRef => d.session.deck.slides[3] as SlideRef
		const { d, answer } = await straddle(each => renderSlideFor(each.context, chart(each)))
		const items = ({ layers }: typeof answer): number[] => layers.map(layer => layer.drawing.itemCount)

		expect(items(answer)).toEqual(items(await renderSlideFor(d.context, chart(d))))
		expect(items(answer).at(-1)).toBeGreaterThan(0)
	})
})
