import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { pasteShapesOp, pasteSlidesOps, type ShapeClip } from "../core/presentation/edit/clip"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef, Xfrm } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { review } from "../dom/presentation/engine/review"
import { CORPUS_DIR } from "./corpusDir"
import { odpBytes } from "./odpFixtures"
import { reopened } from "./modelVsFile"
import { driveSession } from "./odpWriteDrive"

// A scaled slide size change on an ODP deck scales the indents of styles.xml's presentation styles with their text
// (an outline level's fo:margin-left and fo:text-indent, which LibreOffice places a list label by), and the text of a
// shape kept as written (a locked frame or group): its automatic text styles are written again at the text scale under
// new names, and the references inside the kept markup renamed, the rest of it as the source has it.

const HALF = { family: "design", kind: "setSize", scale: "ensureFit" } as const

function entry(bytes: Uint8Array | undefined, name: string): string {
	return strFromU8(unzipSync(bytes ?? new Uint8Array())[name] ?? new Uint8Array())
}

function styleOf(markup: string, name: string): string {
	return new RegExp(`<style:style[^>]*style:name="${name}"[^>]*>.*?</style:style>`, "su").exec(markup)?.[0] ?? ""
}

const OUTLINE = join(CORPUS_DIR, "odp/lo__tdf169524.odp")

describe("an ODP outline style after Ensure fit", () => {
	it.skipIf(!existsSync(OUTLINE))("has its indents scaled with its text", async () => {
		const d = await driveSession(new Uint8Array(readFileSync(OUTLINE)))
		// 28 × 21 cm to 21 × 15.75 cm: the text at 0.75.
		const applied = await d.command({ ...HALF, cx: 7_560_000, cy: 5_670_000 } as DeckOp)

		expect(applied.ok).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const style = styleOf(entry(saved.bytes, "styles.xml"), "Standard-outline2")

		expect(style).toContain('fo:margin-left="1.2cm"')
		expect(style).toContain('fo:text-indent="-0.75cm"')
	})
})

const KEPT = odpBytes({
	automatic:
		'<style:style style:name="P9" style:family="paragraph"><style:paragraph-properties fo:margin-left="1in" fo:text-indent="-0.5in" fo:margin-top="12pt"/><style:text-properties fo:font-size="24pt"/></style:style>' +
		'<style:style style:name="T9" style:family="text"><style:text-properties fo:font-size="20pt"/></style:style>',
	body:
		'<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="Kept" svg:x="2cm" svg:y="2cm" svg:width="20cm" svg:height="6cm">' +
		'<draw:text-box><text:p text:style-name="P9">One <text:span text:style-name="T9">two</text:span></text:p></draw:text-box></draw:frame></draw:page>'
})

function kept(shapes: readonly ShapeNode[]): ShapeNode {
	return shapes.find(shape => shape.name === "Kept") as ShapeNode
}

describe("a kept ODP text frame after Ensure fit", () => {
	it("is written with its text styles scaled under new names, reads back scaled, and an undo writes it as it was", async () => {
		const d = await driveSession(KEPT)
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const frame = kept(d.session.deck.nodes.get(slide)?.shapes ?? [])

		// Kept as written, its box still written by attributes.
		frame.lock = "proofFailed"

		const half = { ...HALF, cx: d.session.deck.size.cx / 2, cy: d.session.deck.size.cy / 2 } as DeckOp

		expect((await d.command(half)).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const content = entry(saved.bytes, "content.xml")
		const paragraph = /<text:p text:style-name="([^"]+)">One <text:span text:style-name="([^"]+)">two<\/text:span><\/text:p>/u.exec(
			content
		)

		expect(paragraph?.[1]).toBeDefined()
		expect(paragraph?.[1]).not.toBe("P9")
		expect(paragraph?.[2]).not.toBe("T9")

		const scaledParagraph = styleOf(content, paragraph?.[1] ?? "")
		const scaledSpan = styleOf(content, paragraph?.[2] ?? "")

		expect(scaledParagraph).toContain('fo:font-size="12pt"')
		expect(scaledParagraph).toContain('fo:margin-left="0.5in"')
		expect(scaledParagraph).toContain('fo:text-indent="-0.25in"')
		expect(scaledParagraph).toContain('fo:margin-top="6pt"')
		expect(scaledSpan).toContain('fo:font-size="10pt"')

		const again = await reopened(saved.bytes as Uint8Array, "odp")
		const first = again.session.deck.slides[0] as SlideRef

		await review(again.context, first)

		const runs = kept(again.session.deck.nodes.get(first)?.shapes ?? []).text?.paragraphs[0]?.runs ?? []

		expect(runs.map(run => (run.kind === "opaque" ? undefined : run.rPr.sz))).toEqual([1200, 1000])

		expect((await d.undo()).ok).toBe(true)

		const back = await d.save()

		expect(entry(back.bytes, "content.xml")).toBe(entry(KEPT, "content.xml"))
	})
})

// Tab stops, their distance and a right margin: in a paragraph style of the page (margin and stops whose sum rounds), a
// common paragraph style under it, and a graphic style of the page.
const TABS = {
	automatic:
		'<style:style style:name="P9" style:family="paragraph"><style:paragraph-properties fo:margin-left="1.2345in" fo:margin-right="1in" style:tab-stop-distance="0.5in">' +
		'<style:tab-stops><style:tab-stop style:position="2.34567in" style:type="right"/><style:tab-stop style:position="-0.33333in"/></style:tab-stops></style:paragraph-properties></style:style>' +
		'<style:style style:name="P8" style:family="paragraph" style:parent-style-name="Tabbed"><style:paragraph-properties><style:tab-stops><style:tab-stop style:position="1.23457in"/></style:tab-stops></style:paragraph-properties></style:style>' +
		'<style:style style:name="G9" style:family="graphic"><style:paragraph-properties fo:margin-left="2cm" fo:margin-right="1cm" style:tab-stop-distance="4cm">' +
		'<style:tab-stops><style:tab-stop style:position="6cm"/></style:tab-stops></style:paragraph-properties></style:style>',
	styles:
		'<style:style style:name="Tabbed" style:family="paragraph"><style:paragraph-properties fo:margin-left="0.77777in" fo:margin-right="1in" style:tab-stop-distance="0.5in">' +
		'<style:tab-stops><style:tab-stop style:position="4in" style:type="center"/></style:tab-stops></style:paragraph-properties></style:style>',
	body:
		'<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="Kept" svg:x="2cm" svg:y="2cm" svg:width="20cm" svg:height="6cm">' +
		'<draw:text-box><text:p text:style-name="P9">One<text:tab/>two</text:p><text:p text:style-name="P8">Three<text:tab/>four</text:p><text:p text:style-name="Tabbed">Five</text:p></draw:text-box></draw:frame>' +
		'<draw:frame draw:name="Own" draw:style-name="G9" svg:x="2cm" svg:y="9cm" svg:width="20cm" svg:height="6cm"><draw:text-box><text:p>Six<text:tab/>seven</text:p></draw:text-box></draw:frame></draw:page>'
}

describe("tab stops, their distance and right margins in an ODP deck after Ensure fit", () => {
	it("are written scaled in a kept frame's styles, a common style and a shape's own style, and read back as the session has them", async () => {
		const bytes = odpBytes(TABS)
		const d = await driveSession(bytes)
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		kept(d.session.deck.nodes.get(slide)?.shapes ?? []).lock = "proofFailed"

		expect((await d.command({ ...HALF, cx: d.session.deck.size.cx / 2, cy: d.session.deck.size.cy / 2 } as DeckOp)).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const content = entry(saved.bytes, "content.xml")
		const scaled = styleOf(content, /<text:p text:style-name="([^"]+)">One/u.exec(content)?.[1] ?? "")

		expect(scaled).toContain('fo:margin-right="0.5in"')
		expect(scaled).toContain('style:tab-stop-distance="0.25in"')
		expect(scaled).toMatch(
			/<style:tab-stop style:position="1\.17283\d*in" style:type="right"\/><style:tab-stop style:position="-0\.16666\d*in"\/>/u
		)

		const common = styleOf(entry(saved.bytes, "styles.xml"), "Tabbed")

		expect(common).toContain('fo:margin-right="0.5in"')
		expect(common).toContain('style:tab-stop-distance="0.25in"')
		expect(common).toContain('<style:tab-stop style:position="2in" style:type="center"/>')

		const again = await reopened(saved.bytes as Uint8Array, "odp")
		const first = again.session.deck.slides[0] as SlideRef

		await review(again.context, first)

		const read = again.session.deck.nodes.get(first)?.shapes ?? []
		const own = (shapes: readonly ShapeNode[]): unknown => shapes.find(shape => shape.name === "Own")?.text?.lstStyle?.levels[0]

		expect(own(read)).toMatchObject({ marL: 360_000, marR: 180_000, defTabSz: 720_000, tabs: [{ pos: 1_440_000, algn: "l" }] })
		expect(own(read)).toEqual(own(d.session.deck.nodes.get(slide)?.shapes ?? []))

		expect((await d.undo()).ok).toBe(true)

		const back = await d.save()

		expect(entry(back.bytes, "content.xml")).toBe(entry(bytes, "content.xml"))
		expect(entry(back.bytes, "styles.xml")).toBe(entry(bytes, "styles.xml"))
	})
})

// Paragraphs of a kept frame by where the left margin and the stops stand: both in the paragraph's style, one of them in
// its common parent, each in one common style of a chain. Lengths in inches whose EMU round.
const LENGTHS = [
	["1.7058in", "9.867in"],
	["0.3334in", "2.2223in"],
	["1.0891in", "4.0129in"],
	["2.7347in", "7.1111in"]
] as const

const paragraphStyle = (name: string, margin: string | undefined, stop: string | undefined, parent?: string): string =>
	`<style:style style:name="${name}" style:family="paragraph"${parent === undefined ? "" : ` style:parent-style-name="${parent}"`}>` +
	`<style:paragraph-properties${margin === undefined ? "" : ` fo:margin-left="${margin}"`}>` +
	`${stop === undefined ? "" : `<style:tab-stops><style:tab-stop style:position="${stop}"/></style:tab-stops>`}</style:paragraph-properties></style:style>`

// A frame beside the kept one.
const OTHER =
	'<draw:frame draw:name="Other" svg:x="2cm" svg:y="9cm" svg:width="20cm" svg:height="6cm"><draw:text-box><text:p>Six</text:p></draw:text-box></draw:frame>'

const SPLIT = odpBytes({
	automatic: LENGTHS.map(
		([margin, stop], k) =>
			paragraphStyle(`A${k}`, margin, stop) +
			paragraphStyle(`B${k}`, undefined, stop, `Margin${k}`) +
			paragraphStyle(`C${k}`, margin, undefined, `Stops${k}`)
	).join(""),
	styles: LENGTHS.map(
		([margin, stop], k) =>
			paragraphStyle(`Margin${k}`, margin, undefined) +
			paragraphStyle(`Stops${k}`, undefined, stop) +
			paragraphStyle(`Chain${k}`, margin, undefined, `Stops${k}`)
	).join(""),
	body:
		'<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="Kept" svg:x="2cm" svg:y="2cm" svg:width="20cm" svg:height="6cm"><draw:text-box>' +
		LENGTHS.flatMap((_, k) => [`A${k}`, `B${k}`, `C${k}`, `Chain${k}`])
			.map(name => `<text:p text:style-name="${name}">One<text:tab/>two</text:p>`)
			.join("") +
		`</draw:text-box></draw:frame>${OTHER}</draw:page>`
})

// Later edits beside a kept frame are written, whatever the session's rounded lengths differ from the file's by.
async function writesOn(d: Awaited<ReturnType<typeof driveSession>>, slide: SlideRef): Promise<void> {
	for (const x of [1_000_000, 2_000_000, 3_000_000]) {
		const other = d.session.deck.nodes.get(slide)?.shapes.find(shape => shape.name === "Other")

		expect(
			(
				await d.command({
					family: "shape",
					kind: "setXfrm",
					target: { slide, id: other?.id ?? -1 },
					xfrm: { ...(other?.xfrm as Xfrm), x }
				})
			).ok
		).toBe(true)
		expect((await d.save()).result.kind).toBe("written")
	}
}

describe("tab stops of a kept ODP text frame in lengths that round", () => {
	it.each([0.5, 4 / 3, 3, 4])("are written at a slide %s times the size", async scale => {
		const d = await driveSession(SPLIT)
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		kept(d.session.deck.nodes.get(slide)?.shapes ?? []).lock = "proofFailed"

		const { cx, cy } = d.session.deck.size

		expect((await d.command({ ...HALF, cx: Math.round(cx * scale), cy: Math.round(cy * scale) } as DeckOp)).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const again = await reopened(saved.bytes as Uint8Array, "odp")
		const first = again.session.deck.slides[0] as SlideRef

		await review(again.context, first)

		const stops = kept(again.session.deck.nodes.get(first)?.shapes ?? []).text?.paragraphs.map(each => each.pPr.tabs?.[0]?.pos ?? 0)

		LENGTHS.forEach(([margin, stop], k) => {
			const wanted = (Number.parseFloat(margin) + Number.parseFloat(stop)) * 914_400 * scale

			for (let at = 0; at < 4; at++) expect(Math.abs((stops?.[k * 4 + at] ?? 0) - wanted)).toBeLessThan(scale + 3)
		})

		await writesOn(d, slide)

		for (let at = 0; at < 3; at++) expect((await d.undo()).ok).toBe(true)

		expect((await d.undo()).ok).toBe(true)

		const back = await d.save()

		expect(entry(back.bytes, "content.xml")).toBe(entry(SPLIT, "content.xml"))
		expect(entry(back.bytes, "styles.xml")).toBe(entry(SPLIT, "styles.xml"))
	})
})

// A kept frame with lengths and sizes that round, each in a paragraph of its own.
const ROUNDING = {
	"left margin": 'fo:margin-left="0.4925in"',
	"right margin": 'fo:margin-right="0.4925in"',
	"first line indent": 'fo:text-indent="0.4925in"',
	"tab distance": 'style:tab-stop-distance="0.4925in"',
	spacing: 'fo:margin-top="10.5pt" fo:margin-bottom="0.07in"'
}

const keptWith = (properties: string, size = "24pt"): Uint8Array =>
	odpBytes({
		automatic: `<style:style style:name="P9" style:family="paragraph"><style:paragraph-properties ${properties}/><style:text-properties fo:font-size="${size}"/></style:style>`,
		body:
			'<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="Kept" svg:x="2cm" svg:y="2cm" svg:width="20cm" svg:height="6cm">' +
			`<draw:text-box><text:p text:style-name="P9">One</text:p></draw:text-box></draw:frame>${OTHER}</draw:page>`
	})

describe("a kept ODP text frame after two scaled size changes before one save", () => {
	const cases = [
		...Object.entries(ROUNDING).map(([what, properties]) => [what, keptWith(properties)] as const),
		["font size", keptWith("", "10.5pt")] as const
	]

	it.each(
		cases.flatMap(([what, bytes]) =>
			[
				[0.75, 4 / 3],
				[0.5, 2],
				[0.125, 8],
				[0.75, 0.75]
			].map(([first, second]) => [what, first as number, second as number, bytes] as const)
		)
	)("is saved with its %s scaled by %s and then %s", async (_what, first, second, bytes) => {
		const d = await driveSession(bytes)
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		kept(d.session.deck.nodes.get(slide)?.shapes ?? []).lock = "proofFailed"

		for (const scale of [first, second]) {
			const { cx, cy } = d.session.deck.size

			expect((await d.command({ ...HALF, cx: Math.round(cx * scale), cy: Math.round(cy * scale) } as DeckOp)).ok).toBe(true)
		}

		expect((await d.save()).result.kind).toBe(Math.abs(first * second - 1) < 1e-9 ? "unchanged" : "written")

		await writesOn(d, slide)
	})
})

// Common paragraph and span styles a slide and its notes both name, the notes also through a style of the page.
const SHARED = {
	"tab stops":
		'<style:paragraph-properties><style:tab-stops><style:tab-stop style:position="1.2345in"/></style:tab-stops></style:paragraph-properties>',
	"a tab distance": '<style:paragraph-properties style:tab-stop-distance="0.4925in"/>',
	"a right margin": '<style:paragraph-properties fo:margin-right="0.4925in"/>',
	"a font size": '<style:text-properties fo:font-size="24pt"/>'
}

describe("notes naming the common styles of a scaled ODP slide", () => {
	it.each(Object.entries(SHARED).flatMap(([what, properties]) => [0.75, 4 / 3].map(scale => [what, scale, properties] as const)))(
		"keep %s at a slide %s times the size, also after the undo of a landed save",
		async (_what, scale, properties) => {
			const bytes = odpBytes({
				automatic:
					'<style:style style:name="P7" style:family="paragraph" style:parent-style-name="Shared"><style:paragraph-properties fo:text-align="center"/></style:style>',
				styles:
					`<style:style style:name="Shared" style:family="paragraph">${properties}</style:style>` +
					'<style:style style:name="Large" style:family="text"><style:text-properties fo:font-size="30pt"/></style:style>',
				body:
					'<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="Own" svg:x="2cm" svg:y="2cm" svg:width="20cm" svg:height="6cm">' +
					'<draw:text-box><text:p text:style-name="Shared">One</text:p></draw:text-box></draw:frame>' +
					'<presentation:notes><draw:frame presentation:class="notes" svg:x="2cm" svg:y="14cm" svg:width="17cm" svg:height="12cm"><draw:text-box>' +
					'<text:p text:style-name="Shared">Two <text:span text:style-name="Large">three</text:span></text:p><text:p text:style-name="P7">Four</text:p>' +
					"</draw:text-box></draw:frame></presentation:notes></draw:page>"
			})
			const d = await driveSession(bytes)
			const notesOf = async (saved: Uint8Array): Promise<unknown> => {
				const again = await reopened(saved, "odp")
				const first = again.session.deck.slides[0] as SlideRef

				await review(again.context, first)

				const notes = again.session.deck.nodes.get(first)?.notes

				return again.session.deck.nodes
					.get(notes as SlideRef)
					?.shapes.flatMap(shape => shape.text?.paragraphs.map(({ pPr, runs }) => ({ pPr, runs })) ?? [])
			}
			const source = await notesOf(bytes)
			const { cx, cy } = d.session.deck.size

			expect((await d.command({ ...HALF, cx: Math.round(cx * scale), cy: Math.round(cy * scale) } as DeckOp)).ok).toBe(true)

			const saved = await d.save()

			expect(saved.result.kind).toBe("written")
			expect(await notesOf(saved.bytes as Uint8Array)).toEqual(source)
			expect((await d.undo()).ok).toBe(true)

			const back = await d.save()

			expect(entry(back.bytes, "content.xml")).toBe(entry(bytes, "content.xml"))
			expect(entry(back.bytes, "styles.xml")).toBe(entry(bytes, "styles.xml"))
		}
	)
})

describe("notes taking their text's sizes from the frame's style on a scaled ODP slide", () => {
	const LENGTHS = {
		"tab stops": '<style:tab-stops><style:tab-stop style:position="1.2345in"/></style:tab-stops>',
		"a tab distance": ' style:tab-stop-distance="0.4925in"',
		"a left margin": ' fo:margin-left="0.4925in"'
	}
	const paragraph = (properties: string): string =>
		properties.startsWith("<")
			? `<style:paragraph-properties>${properties}</style:paragraph-properties>`
			: `<style:paragraph-properties${properties}/>`
	const places: readonly (readonly [
		string,
		(properties: string) => { readonly styles: string; readonly automatic: string; readonly frame: string }
	])[] = [
		[
			"the default style",
			properties => ({
				styles: `<style:default-style style:family="graphic">${properties}</style:default-style>`,
				automatic: '<style:style style:name="N1" style:family="graphic"><style:text-properties fo:font-size="20pt"/></style:style>',
				frame: ""
			})
		],
		[
			"a common style",
			properties => ({
				styles: `<style:style style:name="CG" style:family="graphic">${properties}</style:style>`,
				automatic: '<style:style style:name="N1" style:family="graphic" style:parent-style-name="CG"/>',
				frame: ' draw:style-name="N1"'
			})
		]
	]

	it.each(
		places.flatMap(([place, styled]) =>
			Object.entries(LENGTHS).map(([what, properties]) => [what, place, styled(paragraph(properties))] as const)
		)
	)("keep %s of %s, also after the undo of a landed save", async (_what, _place, { styles, automatic, frame }) => {
		const bytes = odpBytes({
			automatic,
			styles,
			body:
				'<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="Own" svg:x="2cm" svg:y="2cm" svg:width="20cm" svg:height="6cm">' +
				"<draw:text-box><text:p>One</text:p></draw:text-box></draw:frame>" +
				`<presentation:notes><draw:frame${frame} presentation:class="notes" svg:x="2cm" svg:y="14cm" svg:width="17cm" svg:height="12cm"><draw:text-box>` +
				"<text:p>Two</text:p></draw:text-box></draw:frame></presentation:notes></draw:page>"
		})
		const notesOf = async (saved: Uint8Array): Promise<unknown> => {
			const again = await reopened(saved, "odp")
			const first = again.session.deck.slides[0] as SlideRef

			await review(again.context, first)

			const notes = again.session.deck.nodes.get(again.session.deck.nodes.get(first)?.notes as SlideRef)

			return notes?.shapes.map(shape => shape.text?.lstStyle)
		}
		const source = await notesOf(bytes)
		const d = await driveSession(bytes)
		const { cx, cy } = d.session.deck.size

		expect((await d.command({ ...HALF, cx: Math.round(cx * 0.75), cy: Math.round(cy * 0.75) } as DeckOp)).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")
		expect(await notesOf(saved.bytes as Uint8Array)).toEqual(source)
		expect((await d.undo()).ok).toBe(true)

		const back = await d.save()

		expect(entry(back.bytes, "content.xml")).toBe(entry(bytes, "content.xml"))
		expect(entry(back.bytes, "styles.xml")).toBe(entry(bytes, "styles.xml"))
	})
})

// Lengths of an automatic style, of the common one under it and of the frame's own style, in a frame (or its
// slide) copied or cut before the slide's size changes and pasted after it.
const copied = (): Uint8Array =>
	odpBytes({
		automatic:
			'<style:style style:name="P9" style:family="paragraph" style:parent-style-name="Shared"><style:paragraph-properties fo:margin-top="12pt"/></style:style>' +
			'<style:style style:name="T9" style:family="text"><style:text-properties fo:font-size="20pt"/></style:style>' +
			'<style:style style:name="G9" style:family="graphic" style:parent-style-name="Graphic"><style:paragraph-properties fo:margin-bottom="6pt"/></style:style>',
		styles:
			'<style:style style:name="Shared" style:family="paragraph"><style:paragraph-properties fo:margin-left="1in" fo:text-indent="-0.5in"><style:tab-stops><style:tab-stop style:position="2in"/></style:tab-stops></style:paragraph-properties><style:text-properties fo:font-size="16pt"/></style:style>' +
			'<style:style style:name="Graphic" style:family="graphic"><style:paragraph-properties fo:margin-right="0.25in"/><style:text-properties fo:font-size="30pt"/></style:style>',
		body:
			'<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="Kept" draw:style-name="G9" svg:x="2cm" svg:y="2cm" svg:width="20cm" svg:height="6cm">' +
			'<draw:text-box><text:p text:style-name="P9">One <text:span text:style-name="T9">two</text:span></text:p><text:p text:style-name="Shared">Three</text:p><text:p>Four</text:p></draw:text-box></draw:frame></draw:page>' +
			'<draw:page draw:name="Q" draw:master-page-name="M"></draw:page>'
	})
const textProps = (shapes: readonly ShapeNode[]): unknown =>
	shapes.map(shape =>
		shape.text?.paragraphs.map(({ pPr, runs }) => ({ pPr, runs: runs.map(run => (run.kind === "opaque" ? run : run.rPr)) }))
	)

describe("an ODP text frame copied before a scaled size change", () => {
	it.each(["copied, then scaled", "copied, scaled and saved", "scaled, copied and put back", "scaled, saved, copied and scaled on"])(
		"%s, is pasted as the frame is now and saved",
		async when => {
			const d = await driveSession(copied())
			const [slide, other] = d.session.deck.slides as [SlideRef, SlideRef]
			const shapesOn = (ref: SlideRef): readonly ShapeNode[] => d.session.deck.nodes.get(ref)?.shapes ?? []

			await review(d.context, slide)
			await review(d.context, other)

			let made: ShapeClip | undefined
			const copy = async (): Promise<void> => {
				const taken = await clip(d.context, { kind: "shapes", slide, shapes: [kept(shapesOn(slide)).id] })

				if (!taken.ok || taken.clip.kind !== "shapes") throw new Error(JSON.stringify(taken))

				made = structuredClone(taken.clip)
			}
			const half = async (): Promise<void> => {
				const { cx, cy } = d.session.deck.size

				expect((await d.command({ ...HALF, cx: cx / 2, cy: cy / 2 } as DeckOp)).ok).toBe(true)
			}
			const save = async (): Promise<Uint8Array> => {
				const saved = await d.save()

				expect(saved.result).toMatchObject({ kind: "written" })

				return saved.bytes as Uint8Array
			}

			if (when === "scaled, saved, copied and scaled on") {
				await half()
				await save()
			}

			if (when === "scaled, copied and put back") {
				await half()
				await copy()
				expect((await d.undo()).ok).toBe(true)
			} else {
				await copy()
				await half()
			}

			if (when === "copied, scaled and saved") await save()

			const op = pasteShapesOp(made as ShapeClip, { slide: other, boxes: [], sameDeck: true, format: "odp" })

			if (typeof op === "string") throw new Error(op)

			expect(await d.command(op)).toMatchObject({ ok: true })
			expect(textProps(shapesOn(other))).toEqual(textProps(shapesOn(slide)))

			const again = await reopened(await save(), "odp")

			for (const ref of again.session.deck.slides) await review(again.context, ref)

			const [first, second] = again.session.deck.slides.map(ref => textProps(again.session.deck.nodes.get(ref)?.shapes ?? []))

			expect(second).toEqual(first)
			await writesOnPasted(d, other)
		}
	)
})

describe("an ODP slide cut before a scaled size change", () => {
	it.each(
		[false, true].flatMap(locked =>
			[["half"], ["save", "half"], ["half", "save"], ["save", "half", "save"], ["save", "half", "save", "half"]].map(
				steps => [steps.join(", "), locked, steps] as const
			)
		)
	)("is pasted after %s (its frame kept as written: %s) and saved", async (_name, locked, steps) => {
		const bytes = copied()
		const d = await driveSession(bytes)
		const [slide, other] = d.session.deck.slides as [SlideRef, SlideRef]

		await review(d.context, slide)
		await review(d.context, other)

		if (locked) kept(d.session.deck.nodes.get(slide)?.shapes ?? []).lock = "proofFailed"

		const cut = await clip(d.context, { kind: "slides", slides: [slide], cut: true })

		if (!cut.ok || cut.clip.kind !== "slides") throw new Error(JSON.stringify(cut))

		const run = async (op: DeckOp): Promise<void> => {
			expect(await d.command(op)).toMatchObject({ ok: true })
		}
		const save = async (): Promise<Uint8Array> => {
			const saved = await d.save()

			expect(saved.result).toMatchObject({ kind: "written" })

			return saved.bytes as Uint8Array
		}

		await run({ family: "slide", kind: "delete", slides: [slide] })

		for (const step of steps)
			if (step === "save") await save()
			else await run({ ...HALF, cx: d.session.deck.size.cx / 2, cy: d.session.deck.size.cy / 2 } as DeckOp)

		const ops = pasteSlidesOps(structuredClone(cut.clip), d.session.deck.slides, -1, true)

		if (typeof ops === "string") throw new Error(ops)

		for (const op of ops) await run(op)

		const again = await reopened(await save(), "odp")
		const pasted = again.session.deck.slides[0] as SlideRef

		await review(again.context, pasted)
		expect(textProps(again.session.deck.nodes.get(pasted)?.shapes ?? [])).toEqual(
			textProps(d.session.deck.nodes.get(slide)?.shapes ?? [])
		)
		await run({ family: "slide", kind: "hide", slides: [other], hidden: true })
		await save()
		expect((await d.undo()).ok).toBe(true)
		expect((await d.undo()).ok).toBe(true)
		await save()
	})
})

describe("a scaled size change of an ODP deck while a save uploads", () => {
	const HALVED = { ...HALF, cx: 5_040_000, cy: 3_780_000 } as DeckOp
	// styles.xml and content.xml as the last save wrote them: `during` upload of a save of `before`, saved then.
	const files = async (before: readonly ("undo" | "redo" | DeckOp)[], during: readonly ("undo" | "redo" | DeckOp)[]) => {
		const d = await driveSession(copied())
		const take = async (steps: typeof before): Promise<void> => {
			for (const step of steps)
				expect(await (step === "undo" || step === "redo" ? d[step]() : d.command(step))).toMatchObject({ ok: true })
		}

		await review(d.context, d.session.deck.slides[0] as SlideRef)
		await take([{ family: "slide", kind: "hide", slides: [d.session.deck.slides[1] as SlideRef], hidden: true }, ...before])

		const release = d.drive.hold()
		const saving = d.begin()

		while (d.drive.received === 0) await new Promise(resolve => setTimeout(resolve, 1))

		await take(during)
		release()
		await (await saving).commit()

		const saved = await d.save()

		expect(["written", "unchanged"]).toContain(saved.result.kind)

		const bytes = d.drive.files.get(d.drive.current)

		return { styles: entry(bytes, "styles.xml"), texts: await paragraphsOf(bytes as Uint8Array) }
	}
	const paragraphsOf = async (bytes: Uint8Array): Promise<unknown> => {
		const again = await reopened(bytes, "odp")
		const slide = again.session.deck.slides[0] as SlideRef

		await review(again.context, slide)

		return textProps(again.session.deck.nodes.get(slide)?.shapes ?? [])
	}

	it.each([
		["made", [], [HALVED], [HALVED]],
		["undone", [HALVED], ["undo"], []],
		["made again", [HALVED, "undo"], ["redo"], [HALVED]],
		["made and undone", [], [HALVED, "undo"], []]
	] as const)("%s, scales the masters and common styles as one before the save does", async (_name, before, during, all) => {
		expect(await files(before, during)).toEqual(await files(all, []))
	})
})

// Later edits of a pasted frame, and its undo and redo, are written.
async function writesOnPasted(d: Awaited<ReturnType<typeof driveSession>>, slide: SlideRef): Promise<void> {
	const pasted = kept(d.session.deck.nodes.get(slide)?.shapes ?? [])

	expect(
		(await d.command({ family: "shape", kind: "setXfrm", target: { slide, id: pasted.id }, xfrm: { ...(pasted.xfrm as Xfrm), x: 0 } }))
			.ok
	).toBe(true)
	expect((await d.save()).result).toMatchObject({ kind: "written" })

	for (const step of ["undo", "undo", "redo"] as const) {
		expect(await d[step]()).toMatchObject({ ok: true })
		expect((await d.save()).result).toMatchObject({ kind: "written" })
	}
}

const KEPT_LIST = odpBytes({
	automatic:
		'<text:list-style style:name="L9"><text:list-level-style-bullet text:level="1" text:bullet-char="•">' +
		'<style:list-level-properties text:space-before="1in" text:min-label-width="0.5in"/>' +
		'<style:text-properties fo:font-size="20pt"/></text:list-level-style-bullet></text:list-style>' +
		'<text:list-style style:name="L8"><text:list-level-style-bullet text:level="1" text:bullet-char="■">' +
		'<style:list-level-properties text:list-level-position-and-space-mode="label-alignment">' +
		'<style:list-level-label-alignment text:label-followed-by="listtab" fo:margin-left="2cm" fo:text-indent="-1cm"/></style:list-level-properties>' +
		"</text:list-level-style-bullet></text:list-style>" +
		'<style:style style:name="P8" style:family="paragraph" style:list-style-name="L8"><style:text-properties fo:font-size="24pt"/></style:style>',
	body:
		'<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="Kept" svg:x="2cm" svg:y="2cm" svg:width="20cm" svg:height="6cm">' +
		'<draw:text-box><text:list text:style-name="L9"><text:list-item><text:p>One</text:p></text:list-item></text:list>' +
		'<text:list><text:list-item><text:p text:style-name="P8">Two</text:p></text:list-item></text:list></draw:text-box></draw:frame></draw:page>'
})

function listOf(markup: string, name: string): string {
	return new RegExp(`<text:list-style[^>]*style:name="${name}"[^>]*>.*?</text:list-style>`, "su").exec(markup)?.[0] ?? ""
}

describe("a kept ODP text frame's lists after Ensure fit", () => {
	it("are written with their list styles scaled under new names, and an undo writes them as they were", async () => {
		const d = await driveSession(KEPT_LIST)
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		kept(d.session.deck.nodes.get(slide)?.shapes ?? []).lock = "proofFailed"

		expect((await d.command({ ...HALF, cx: d.session.deck.size.cx / 2, cy: d.session.deck.size.cy / 2 } as DeckOp)).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const content = entry(saved.bytes, "content.xml")
		const list = /<text:list text:style-name="([^"]+)"><text:list-item><text:p>One/u.exec(content)?.[1] ?? ""

		expect(list).not.toBe("")
		expect(list).not.toBe("L9")
		expect(listOf(content, list)).toMatch(/text:space-before="(1\.27cm|0\.5in)"/u)
		expect(listOf(content, list)).toMatch(/text:min-label-width="(0\.635cm|0\.25in)"/u)
		expect(listOf(content, list)).toContain('fo:font-size="10pt"')

		// A paragraph style naming a list style: its copy names the list style's scaled copy.
		const paragraph = /<text:p text:style-name="([^"]+)">Two/u.exec(content)?.[1] ?? ""
		const named = /style:list-style-name="([^"]+)"/u.exec(styleOf(content, paragraph))?.[1] ?? ""

		expect(paragraph).not.toBe("P8")
		expect(named).not.toBe("L8")
		expect(listOf(content, named)).toContain('fo:margin-left="1cm"')
		expect(listOf(content, named)).toContain('fo:text-indent="-0.5cm"')

		expect((await d.undo()).ok).toBe(true)

		const back = await d.save()

		expect(entry(back.bytes, "content.xml")).toBe(entry(KEPT_LIST, "content.xml"))
	})
})

const SHAPING = join(CORPUS_DIR, "odp/govuk__Shaping_the_Qualifications_Landscape.odp")

describe("govuk Shaping after Ensure fit", () => {
	it.skipIf(!existsSync(SHAPING))("writes its kept groups' labels at the scaled size", async () => {
		const d = await driveSession(new Uint8Array(readFileSync(SHAPING)))
		const applied = await d.command({ ...HALF, cx: 9_144_000, cy: 6_858_000, type: "screen4x3" } as DeckOp)

		expect(applied.ok).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const content = entry(saved.bytes, "content.xml")
		// Page 65: a group the open-time proof kept as written (a picture whose fill does not read back) labelled "EPAO".
		const page = [...content.matchAll(/<draw:page\b.*?<\/draw:page>/gsu)][64]?.[0] ?? ""
		const name = /text:style-name="([^"]+)"[^>]*>EPAO</u.exec(page)?.[1] ?? ""

		expect(name).not.toBe("")
		expect(name).not.toBe("a4899")
		// 0.14583in (10.5 pt) × 0.75.
		expect(styleOf(content, name)).toContain('fo:font-size="7.88pt"')
	})
})
