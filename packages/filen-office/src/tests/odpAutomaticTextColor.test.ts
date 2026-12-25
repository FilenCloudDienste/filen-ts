import { describe, expect, it } from "vitest"
import type { Run, ShapeNode, SlideNode, SlideRef, TextBody } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { DEFAULT_MASTER, odpBytes, openOdpFixture, page, slideOf, type OdpFixture } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { partsOf } from "./pptxWriteFixtures"

// fo:color and style:use-window-font-color (ODF 1.3 Part 3) are one property. LibreOffice's graphic
// default style always says automatic, and its coloured styles write the colour alone.

const AUTOMATIC = 'style:use-window-font-color="true"'
const TX1 = { kind: "solid", color: { kind: "scheme", slot: "tx1" } }
const solid = (rgb: string) => ({ kind: "solid", color: { kind: "srgb", rgb } })

const style = (name: string, family: string, properties: string, parent?: string): string =>
	`<style:style style:name="${name}" style:family="${family}"${parent === undefined ? "" : ` style:parent-style-name="${parent}"`}><style:text-properties ${properties}/></style:style>`

const frame = (attributes: string, content: string): string =>
	`<draw:frame draw:name="T" ${attributes} svg:x="1cm" svg:y="1cm" svg:width="9cm" svg:height="3cm"><draw:text-box>${content}</draw:text-box></draw:frame>`

const DECK: OdpFixture = {
	styles:
		`<style:default-style style:family="graphic"><style:text-properties ${AUTOMATIC}/></style:default-style>` +
		style("M-title", "presentation", 'fo:color="#ff0000"') +
		style("Green", "graphic", 'fo:color="#00ff00"') +
		style("Plain", "graphic", AUTOMATIC, "Green"),
	masters: DEFAULT_MASTER,
	automatic: style("T1", "text", AUTOMATIC) + style("T2", "text", 'fo:color="#0000ff"') + style("P1", "paragraph", AUTOMATIC),
	body: page(
		frame(
			'presentation:class="title"',
			'<text:p>red <text:span text:style-name="T1">automatic <text:span text:style-name="T2">blue</text:span></text:span></text:p><text:p text:style-name="P1">automatic</text:p>'
		) +
			frame('draw:style-name="Green"', "<text:p>green</text:p>") +
			frame('draw:style-name="Plain"', "<text:p>plain</text:p>") +
			frame("", '<text:p text:style-name="P1">automatic</text:p>')
	)
}

const levelFill = (shape: ShapeNode | undefined): unknown => shape?.text?.lstStyle?.levels[0]?.defRPr?.fill
const fills = (shape: ShapeNode | undefined): unknown[] =>
	(shape?.text?.paragraphs ?? []).flatMap(paragraph =>
		paragraph.runs.map(run => [run.kind === "br" ? "" : run.text, "rPr" in run ? run.rPr.fill : undefined])
	)

describe("the colour of an ODP deck's text", () => {
	it("is the nearest style's, whatever the default style says of the automatic colour", async () => {
		const [title, green, plain] = (await slideOf(await openOdpFixture(DECK), 0)).shapes

		expect(levelFill(title)).toEqual(solid("FF0000"))
		expect(levelFill(green)).toEqual(solid("00FF00"))
		expect(levelFill(plain)).toBeUndefined()
	})

	it("is the default text's where a span or paragraph says automatic in a coloured shape", async () => {
		const [title] = (await slideOf(await openOdpFixture(DECK), 0)).shapes

		expect(fills(title)).toEqual([
			["red ", undefined],
			["automatic ", TX1],
			["blue", solid("0000FF")],
			["automatic", TX1]
		])
	})

	it("stays automatic in a paragraph written again, and in one copied into a shape without a colour", async () => {
		const d = await driveSession(odpBytes(DECK), "odp")
		const slide = d.session.deck.slides[0] as SlideRef
		const read = async (): Promise<SlideNode> => (await odpParts(d.session.deck)?.slide(slide)) as SlideNode
		const [title, green, , last] = (await read()).shapes as [ShapeNode, ShapeNode, ShapeNode, ShapeNode]
		const put = async (shape: ShapeNode, body: TextBody): Promise<void> => {
			expect((await d.command({ family: "text", kind: "setText", target: { slide, id: shape.id }, body })).ok).toBe(true)
		}
		const text = title.text as TextBody
		const copied = fills(title)
		const typed = (run: Run): Run => (run.kind === "r" ? { ...run, text: `${run.text}!` } : run)

		await put(title, { ...text, paragraphs: text.paragraphs.map(each => ({ ...each, runs: each.runs.map(typed) })) })
		await put(green, { ...(green.text as TextBody), paragraphs: text.paragraphs.map(({ src: _src, ...each }) => each) })
		await put(last, { ...(last.text as TextBody), paragraphs: text.paragraphs.map(({ src: _src, ...each }) => each) })

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const content = new TextDecoder().decode((await partsOf(saved.bytes as Uint8Array)).get("content.xml"))

		expect(content).not.toContain("#000000")
		// The title's own styles read as its text does: used again.
		expect(content).toContain('<text:span text:style-name="T1">automatic !')
		expect(content).toContain('<text:p text:style-name="P1">automatic!')

		const again = await driveSession(saved.bytes as Uint8Array, "odp")
		const back = (await odpParts(again.session.deck)?.slide(again.session.deck.slides[0] as SlideRef))?.shapes

		expect(fills(back?.[0])).toEqual([
			["red !", undefined],
			["automatic !", TX1],
			["blue!", solid("0000FF")],
			["automatic!", TX1]
		])
		expect(fills(back?.[1])).toEqual(copied)
		expect(fills(back?.[3])).toEqual(copied)
	})
})
