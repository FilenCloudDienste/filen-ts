import { describe, expect, it } from "vitest"
import { convertPresentation, type ConversionSource, type PresentationTarget } from "../core/convert/presentation/index"
import { bytesSource, memorySink, ZipArchive } from "../core/opc/index"
import type { Action, Deck, ShapeNode, SlideNode, SlideRef, TextBody, Xfrm } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text } from "./odpWriteFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"

// A layout's or master's shape may jump to a slide: its action names that slide, and an edit of the shape keeps it.

const OFFICE_RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const JUMP = '<a:hlinkClick r:id="rId20" action="ppaction://hlinksldjump"/>'
const LAYOUT_RELS =
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
	`<Relationship Id="rId1" Type="${OFFICE_RELS}/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
	`<Relationship Id="rId20" Type="${OFFICE_RELS}/slide" Target="../slides/slide2.xml"/></Relationships>`
const BUTTON = sp(2, "Next", undefined, xfrm(100_000, 100_000, 3_000_000, 500_000), body(para("Next"))).replace(
	'name="Next"/>',
	`name="Next">${JUMP}</p:cNvPr>`
)

type Drive = Awaited<ReturnType<typeof driveSession>>

function buttonOf(d: Drive, layout: SlideRef): ShapeNode {
	return (d.session.deck.nodes.get(layout) as SlideNode).shapes[0] as ShapeNode
}

describe("a slide jump on a layout's shape", () => {
	it("names its slide, also after the shape is moved and saved", async () => {
		const d = await driveSession(
			buildPptx({
				layouts: [{ name: "Layout", shapes: BUTTON }],
				parts: { "ppt/slideLayouts/_rels/slideLayout1.xml.rels": { data: LAYOUT_RELS } },
				slides: [{ shapes: "" }, { shapes: "" }]
			}),
			"pptx"
		)
		const layout = d.session.deck.layouts[0] as SlideRef
		const box = buttonOf(d, layout).xfrm as Xfrm

		expect(buttonOf(d, layout).actions?.click).toEqual({ kind: "slide", slide: d.session.deck.slides[1] })
		expect(
			(
				await d.command({
					family: "shape",
					kind: "setXfrm",
					target: { slide: layout, id: 2 },
					xfrm: { ...box, x: box.x + 12_700 }
				})
			).ok
		).toBe(true)

		const { bytes } = await d.save()

		if (bytes === undefined) throw new Error("no saved file")

		const again = await driveSession(bytes, "pptx")
		const saved = buttonOf(again, again.session.deck.layouts[0] as SlideRef)

		expect(saved.xfrm?.x).toBe(box.x + 12_700)
		expect(saved.actions?.click).toEqual({ kind: "slide", slide: again.session.deck.slides[1] })
	})
})

const RECT = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
const NEXT: Action = { kind: "internal", jump: "next" }
// A layout with a button and a linked text, both to the second of three slides.
const LINKED = buildPptx({
	layouts: [
		{
			name: "Layout",
			shapes:
				sp(2, "Button", undefined, xfrm(100_000, 100_000, 3_000_000, 500_000) + RECT, body(para("Go"))).replace(
					'name="Button"/>',
					`name="Button">${JUMP}</p:cNvPr>`
				) +
				sp(
					3,
					"Text",
					undefined,
					xfrm(100_000, 900_000, 3_000_000, 500_000) + RECT,
					body(`<a:p><a:r><a:rPr>${JUMP}</a:rPr><a:t>Linked</a:t></a:r></a:p>`)
				)
		}
	],
	parts: { "ppt/slideLayouts/_rels/slideLayout1.xml.rels": { data: LAYOUT_RELS } },
	slides: [{ shapes: "" }, { shapes: "" }, { shapes: "" }]
})

function layoutOf(d: Drive): SlideNode {
	return d.session.deck.nodes.get(d.session.deck.layouts[0] as SlideRef) as SlideNode
}

// Where the button and the linked text jump.
function jumpsOf(d: Drive): (Action | undefined)[] {
	const [button, box] = layoutOf(d).shapes
	const run = box?.text?.paragraphs[0]?.runs[0]

	return [button?.actions?.click, run?.kind === "r" ? run.rPr.hlinkClick : undefined]
}

async function deleteSecond(d: Drive): Promise<void> {
	expect((await d.command({ family: "slide", kind: "delete", slides: [d.session.deck.slides[1] as SlideRef] })).ok).toBe(true)
}

interface Copy {
	readonly losses: readonly unknown[]
	readonly bytes: Uint8Array
}

async function copy(d: Drive, source: ConversionSource, target: PresentationTarget): Promise<Copy> {
	const sink = memorySink()
	const converted = await convertPresentation(d.session.deck, source, target, sink, {})

	if ("kind" in converted) throw new Error(`${converted.reason} ${converted.detail ?? ""}`)

	return { losses: converted.losses, bytes: sink.bytes() }
}

async function copyOfLinked(d: Drive, target: PresentationTarget): Promise<Copy> {
	const parts = pptxParts(d.session.deck)

	if (parts === undefined) throw new Error("no parts")

	return copy(d, { format: "pptx", parts, source: { archive: await ZipArchive.open(bytesSource(LINKED)), package: parts.opc } }, target)
}

// The deck as an ODP copy: its losses and the master pages it writes.
async function odpCopy(d: Drive): Promise<{ readonly losses: readonly unknown[]; readonly styles: string }> {
	const { losses, bytes } = await copyOfLinked(d, "odp")

	return { losses, styles: text((await entriesOf(bytes)).get("styles.xml")) }
}

describe("a slide a layout jumps to, deleted", () => {
	it("turns the jumps to the next slide until the delete is undone", async () => {
		const d = await driveSession(LINKED, "pptx")
		const target: Action = { kind: "slide", slide: d.session.deck.slides[1] as SlideRef }

		expect(jumpsOf(d)).toEqual([target, target])
		await deleteSecond(d)
		expect(jumpsOf(d)).toEqual([NEXT, NEXT])

		const { losses, styles } = await odpCopy(d)

		expect(losses).toEqual([])
		expect(styles).toContain('presentation:action="next-page"')
		expect(styles).toContain("Go")
		expect(styles).toContain("Linked")

		expect((await d.undo()).ok).toBe(true)
		expect(jumpsOf(d)).toEqual([target, target])
	})

	it("is jumped to again when the delete is undone after a save", async () => {
		const d = await driveSession(LINKED, "pptx")

		await deleteSecond(d)
		expect((await d.save()).result.kind).toBe("written")
		expect((await d.undo()).ok).toBe(true)

		// Typed into the linked text: the save writes its paragraph anew.
		const box = layoutOf(d).shapes[1]?.text as TextBody
		const [first] = box.paragraphs

		if (first === undefined) throw new Error("no text")

		const typed = { ...box, paragraphs: [{ ...first, runs: [...first.runs, { kind: "r" as const, text: " more", rPr: {} }] }] }

		expect((await d.command({ family: "text", kind: "setText", target: { slide: layoutOf(d).ref, id: 3 }, body: typed })).ok).toBe(true)

		const { bytes } = await d.save()

		if (bytes === undefined) throw new Error("no saved file")

		const again = await driveSession(bytes, "pptx")
		const target: Action = { kind: "slide", slide: again.session.deck.slides[1] as SlideRef }

		expect(jumpsOf(again)).toEqual([target, target])
	})

	it("is deleted although a locked shape jumps to it, and an ODP copy keeps that shape", async () => {
		const d = await driveSession(LINKED, "pptx")
		const target: Action = { kind: "slide", slide: d.session.deck.slides[1] as SlideRef }

		for (const shape of layoutOf(d).shapes) shape.lock = "proofFailed"

		await deleteSecond(d)
		expect(jumpsOf(d)).toEqual([target, target])

		const { losses, styles } = await odpCopy(d)

		expect(losses).toEqual([])
		expect(styles).toContain('presentation:action="next-page"')
		expect(styles).toContain("Linked")
	})

	it("is left out of a PowerPoint copy although a locked shape jumps to it", async () => {
		const d = await driveSession(LINKED, "pptx")

		for (const shape of layoutOf(d).shapes) shape.lock = "proofFailed"

		await deleteSecond(d)

		const { losses, bytes } = await copyOfLinked(d, "pptx")

		expect(losses).toEqual([])
		expect([...(await entriesOf(bytes)).keys()].filter(name => /^ppt\/slides\/[^/]+\.xml$/u.test(name))).toHaveLength(2)
		expect(jumpsOf(await driveSession(bytes, "pptx"))).toEqual([NEXT, NEXT])
	})
})

// `inner` in a group of the layout that itself jumps to the second slide.
function jumpingGroup(id: number, inner: string): string {
	return (
		`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="Group ${String(id)}">${JUMP}</p:cNvPr><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
		'<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="4000000" cy="4000000"/><a:chOff x="0" y="0"/><a:chExt cx="4000000" cy="4000000"/></a:xfrm></p:grpSpPr>' +
		`${inner}</p:grpSp>`
	)
}

describe("a slide a group of a layout and its member both jump to, deleted", () => {
	const box = xfrm(100_000, 100_000, 3_000_000, 500_000) + RECT
	const button = sp(4, "Button", undefined, box, body(para("Go"))).replace('name="Button"/>', `name="Button">${JUMP}</p:cNvPr>`)
	const linked = sp(4, "Text", undefined, box, body(`<a:p><a:r><a:rPr>${JUMP}</a:rPr><a:t>Linked</a:t></a:r></a:p>`))

	it.each([
		["a button", jumpingGroup(2, button), 2],
		["linked text", jumpingGroup(2, linked), 2],
		["a button in a group of its own", jumpingGroup(2, jumpingGroup(3, button)), 3]
	])("%s: every jump is saved as the next slide, and as its slide again once undone", async (_name, shapes, jumps) => {
		const d = await driveSession(
			buildPptx({
				layouts: [{ name: "Layout", shapes }],
				parts: { "ppt/slideLayouts/_rels/slideLayout1.xml.rels": { data: LAYOUT_RELS } },
				slides: [{ shapes: "" }, { shapes: "" }, { shapes: "" }]
			}),
			"pptx"
		)
		const saved = async (): Promise<string> => {
			const { result, bytes } = await d.save()

			expect(result.kind).toBe("written")

			return text((await entriesOf(bytes as Uint8Array)).get("ppt/slideLayouts/slideLayout1.xml"))
		}

		await deleteSecond(d)
		expect((await saved()).match(/jump=nextslide/gu)).toHaveLength(jumps)
		expect((await d.undo()).ok).toBe(true)

		const back = await saved()

		expect(back).not.toContain("jump=nextslide")
		expect(back.match(/hlinksldjump/gu)).toHaveLength(jumps)
	})
})

describe("a slide an ODP master jumps to, deleted", () => {
	const LISTENER =
		'<office:event-listeners><presentation:event-listener script:event-name="dom:click" presentation:action="show" xlink:href="#Two" xlink:type="simple"/></office:event-listeners>'
	const box = (name: string, y: number, content: string): string =>
		`<draw:rect draw:name="${name}" svg:x="1cm" svg:y="${String(y)}cm" svg:width="8cm" svg:height="2cm">${content}</draw:rect>`
	const DECK = odpBytes({
		masters:
			'<style:master-page style:name="M" style:page-layout-name="PM1" draw:style-name="Mdp">' +
			box("Button", 1, `${LISTENER}<text:p>Go</text:p>`) +
			box("Text", 5, '<text:p><text:a xlink:href="#Two" xlink:type="simple">Linked</text:a></text:p>') +
			"</style:master-page>",
		body: ["One", "Two", "Three"].map(name => `<draw:page draw:name="${name}" draw:master-page-name="M"/>`).join("")
	})

	// Where the shapes of the masters and layouts of a PowerPoint copy jump.
	async function copiedJumps(d: Drive): Promise<{ readonly losses: readonly unknown[]; readonly jumps: unknown; readonly deck: Deck }> {
		const parts = odpParts(d.session.deck)

		if (parts === undefined) throw new Error("no parts")

		const { losses, bytes } = await copy(d, { format: "odp", parts }, "pptx")
		const { deck } = (await driveSession(bytes, "pptx")).session
		const jumps = [...deck.masters, ...deck.layouts].flatMap(ref =>
			(deck.nodes.get(ref)?.shapes ?? []).flatMap(shape => {
				const run = shape.text?.paragraphs[0]?.runs[0]

				return [shape.actions?.click, run?.kind === "r" ? run.rPr.hlinkClick : undefined].filter(action => action !== undefined)
			})
		)

		return { losses, jumps, deck }
	}

	it("is written as the next slide in a PowerPoint copy", async () => {
		const d = await driveSession(DECK, "odp")
		const before = await copiedJumps(d)
		const target: Action = { kind: "slide", slide: before.deck.slides[1] as SlideRef }

		expect(before.jumps).toMatchObject([target, target])
		await deleteSecond(d)

		const { losses, jumps } = await copiedJumps(d)

		expect(losses).toEqual(before.losses)
		expect(jumps).toMatchObject([NEXT, NEXT])
	})
})
