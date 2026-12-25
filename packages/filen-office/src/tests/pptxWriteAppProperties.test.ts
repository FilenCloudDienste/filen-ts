import { describe, expect, it } from "vitest"
import { insertShapeOp } from "../core/presentation/edit/commands/insert"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { SlideRef } from "../core/presentation/model"
import { review } from "../dom/presentation/engine/review"
import { reopened } from "./modelVsFile"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { partsOf, text } from "./pptxWriteFixtures"

// docProps/app.xml lists every slide's title (TitlesOfParts): a title a save changes is changed there too, and nothing
// else of the part is touched.

const APP =
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
	'<Slides>3</Slides><Notes>9</Notes><HiddenSlides>8</HiddenSlides><HeadingPairs><vt:vector size="4" baseType="variant"><vt:variant><vt:lpstr>Theme</vt:lpstr></vt:variant><vt:variant><vt:i4>1</vt:i4></vt:variant>' +
	"<vt:variant><vt:lpstr>Slide Titles</vt:lpstr></vt:variant><vt:variant><vt:i4>3</vt:i4></vt:variant></vt:vector></HeadingPairs>" +
	'<TitlesOfParts><vt:vector size="4" baseType="lpstr"><vt:lpstr>Plain</vt:lpstr><vt:lpstr> Old  one </vt:lpstr><vt:lpstr>Two</vt:lpstr><vt:lpstr>PowerPoint Presentation</vt:lpstr></vt:vector></TitlesOfParts></Properties>'

type Drive = Awaited<ReturnType<typeof reopened>>

function deck(app = APP): Uint8Array {
	const title = (value: string): string => sp(2, "Title 1", 'type="title"', "", body(para(value)))
	const box = sp(3, "Box", undefined, `${xfrm(0, 0, 500, 500)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`, body(para("note")))

	return buildPptx({
		slides: [{ shapes: title("Old one") + box }, { shapes: title("Two") + box }, { shapes: box }],
		packageRels: [["rId2", "extended-properties", "docProps/app.xml"]],
		parts: { "docProps/app.xml": { data: app, type: "application/vnd.openxmlformats-officedocument.extended-properties+xml" } }
	})
}

async function opened(app?: string): Promise<{ d: Drive; slides: readonly SlideRef[] }> {
	const d = await reopened(deck(app), "pptx")

	for (const ref of d.session.deck.slides) await review(d.context, ref)

	return { d, slides: [...d.session.deck.slides] }
}

const write = (slide: SlideRef, id: number, value: string): DeckOp => ({
	family: "text",
	kind: "setText",
	target: { slide, id },
	body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: value === "" ? [] : [{ kind: "r", text: value, rPr: {} }] }] }
})

async function run(d: Drive, op: DeckOp): Promise<void> {
	const result = await d.command(op)

	if (!result.ok) throw new Error(JSON.stringify(result))
}

async function app(d: Drive): Promise<string> {
	const { result, bytes } = await d.save()

	if (result.kind !== "written" || bytes === undefined) throw new Error(JSON.stringify(result))

	return text((await partsOf(bytes)).get("docProps/app.xml"))
}

const titles = (markup: string): string[] =>
	[...(markup.split("<TitlesOfParts>")[1] ?? "").matchAll(/<vt:lpstr>([^<]*)<\/vt:lpstr>|<vt:lpstr\/>/gu)].map(match => match[1] ?? "")

describe("the slide titles of docProps/app.xml", () => {
	it("follows a changed title, and changes nothing else", async () => {
		const { d, slides } = await opened()

		await run(d, write(slides[0] as SlideRef, 2, "New & improved"))
		expect(await app(d)).toBe(APP.replace(" Old  one ", "New &amp; improved"))
	})

	it("empties the entry of a cleared or deleted title", async () => {
		const { d, slides } = await opened()

		await run(d, write(slides[0] as SlideRef, 2, ""))
		await run(d, { family: "shape", kind: "delete", slide: slides[1] as SlideRef, shapes: [2] })
		expect(titles(await app(d))).toEqual(["Plain", "", "", "PowerPoint Presentation"])
	})

	it("stays byte for byte with an edit that leaves every title as it was", async () => {
		const { d, slides } = await opened()

		await run(d, write(slides[0] as SlideRef, 3, "changed"))
		await run(d, write(slides[2] as SlideRef, 3, "changed"))
		await run(d, insertShapeOp({ size: d.session.deck.size, format: "pptx" }, slides[1] as SlideRef, "rect", 40))
		expect(await app(d)).toBe(APP)
	})

	it("follows a changed title beside slides that came and went", async () => {
		const { d, slides } = await opened()

		await run(d, write(slides[0] as SlideRef, 2, "New"))
		await run(d, { family: "slide", kind: "duplicate", slide: slides[0] as SlideRef })
		await run(d, { family: "slide", kind: "delete", slides: [slides[1] as SlideRef] })

		const markup = await app(d)

		expect(titles(markup)).toEqual(["Plain", "New", "New", "PowerPoint Presentation"])
		expect(markup).toContain("<Slides>3</Slides>")
	})

	it("follows a title changed after a save that only moved slides", async () => {
		const { d, slides } = await opened()

		await run(d, { family: "slide", kind: "move", slides: [slides[0] as SlideRef], to: 2 })
		await app(d)
		await run(d, write(slides[0] as SlideRef, 2, "New"))
		expect(titles(await app(d)).sort()).toEqual(["New", "Plain", "PowerPoint Presentation", "Two"])
		await run(d, write(slides[1] as SlideRef, 2, "Second"))
		expect(titles(await app(d)).sort()).toEqual(["New", "Plain", "PowerPoint Presentation", "Second"])
	})

	it("leaves a damaged part as it is, and saves", async () => {
		for (const damaged of [
			"",
			"<Properties><broken",
			`<!DOCTYPE p [<!ENTITY e "x">]>${APP.slice(APP.indexOf("<Properties"))}`,
			APP.replace(" Old  one ", "&undefined;"),
			APP.replaceAll("xmlns:vt", "xmlns:other")
		])
			for (const structural of [false, true]) {
				const { d, slides } = await opened(damaged)

				await run(d, write(slides[0] as SlideRef, 2, "New"))
				if (structural) await run(d, { family: "slide", kind: "duplicate", slide: slides[0] as SlideRef })

				expect(await app(d)).toBe(damaged)
			}
	})

	it("leaves a list that does not count the slides as it is", async () => {
		const other = APP.replace("<vt:i4>3</vt:i4>", "<vt:i4>2</vt:i4>")
		const { d, slides } = await opened(other)

		await run(d, write(slides[0] as SlideRef, 2, "New"))
		expect(await app(d)).toBe(other)
	})
})
