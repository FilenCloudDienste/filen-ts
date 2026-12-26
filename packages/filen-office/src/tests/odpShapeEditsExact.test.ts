import { describe, expect, it } from "vitest"
import { ungroupOps } from "../core/presentation/edit/commands/group"
import { insertPictureOp, insertTableOp } from "../core/presentation/edit/commands/insert"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef, TextBody, Xfrm } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { review } from "../dom/presentation/engine/review"
import { odpBytes, type OdpFixture } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, openOdpDeck, text } from "./odpWriteFixtures"
import { image } from "./presentationObjectsFixtures"

// ODP shapes edited and edited back: custom outlines flipped, grouped, resized and ungrouped; a turned shape turned
// back; the same state saved twice. Each saves, and returning to a state writes that state's bytes.

const STYLE =
	'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#3366cc" draw:stroke="solid" svg:stroke-color="#000000"/></style:style>'
const CUSTOM =
	'<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="non-primitive" draw:modifiers="5400" draw:enhanced-path="M ?f0 0 L 21600 0 21600 21600 0 21600 Z N"><draw:equation draw:name="f0" draw:formula="$0 "/><draw:handle draw:handle-position="$0 top" draw:handle-range-x-minimum="0" draw:handle-range-x-maximum="21600"/></draw:enhanced-geometry>'
const SHAPES =
	'<draw:custom-shape draw:name="hexagon" draw:style-name="gr1" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="3cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="hexagon" draw:modifiers="3000"/></draw:custom-shape>' +
	`<draw:custom-shape draw:name="custom" draw:style-name="gr1" svg:x="7cm" svg:y="1cm" svg:width="4cm" svg:height="3cm">${CUSTOM}</draw:custom-shape>` +
	'<draw:custom-shape draw:name="nopath" draw:style-name="gr1" svg:x="13cm" svg:y="1cm" svg:width="4cm" svg:height="3cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:enhanced-path="M 0 0 L 21600 10800 0 21600 Z N"/></draw:custom-shape>' +
	'<draw:custom-shape draw:name="rot" draw:style-name="gr1" svg:width="4cm" svg:height="3cm" draw:transform="rotate (0.5235987756) translate (12cm 12cm)"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="can" draw:modifiers="3000"/></draw:custom-shape>'
const SOURCE = odpBytes({ automatic: STYLE, body: `<draw:page draw:name="One" draw:master-page-name="M">${SHAPES}</draw:page>` })

async function content(bytes: Uint8Array | undefined): Promise<string> {
	return text((await entriesOf(bytes as Uint8Array)).get("content.xml"))
}

function element(markup: string, name: string): string {
	return new RegExp(`<draw:custom-shape draw:name="${name}"[\\s\\S]*?</draw:custom-shape>`, "u").exec(markup)?.[0] ?? ""
}

async function session(bytes = SOURCE) {
	const d = await driveSession(bytes)
	const slide = d.session.deck.slides[0] as SlideRef
	const shapes = async (): Promise<readonly ShapeNode[]> => (await odpParts(d.session.deck)?.slide(slide))?.shapes ?? []
	const set = async (name: string, change: (xfrm: Xfrm) => Partial<Xfrm>) => {
		const shape = (await shapes()).find(each => each.name === name) as ShapeNode
		const xfrm = shape.xfrm as Xfrm

		return d.command({ family: "shape", kind: "setXfrm", target: { slide, id: shape.id }, xfrm: { ...xfrm, ...change(xfrm) } })
	}

	return { d, slide, shapes, set }
}

describe("a custom outline in an ODP flipped", () => {
	it("saves, the flip as the outline's mirror, its formulas and handles kept; undone it writes the source", async () => {
		const { d, set } = await session()

		expect((await set("custom", xfrm => ({ flipH: !xfrm.flipH }))).ok).toBe(true)
		expect((await set("nopath", xfrm => ({ flipV: !xfrm.flipV }))).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const after = await content(saved.bytes)

		expect(element(after, "custom")).toContain('draw:mirror-horizontal="true"')
		expect(element(after, "custom")).toContain('<draw:handle draw:handle-position="$0 top"')
		expect(element(after, "nopath")).toContain('draw:mirror-vertical="true"')

		expect((await d.undo()).ok).toBe(true)
		expect((await d.undo()).ok).toBe(true)
		expect(await content((await d.save()).bytes)).toBe(await content(SOURCE))
	})
})

describe("a custom outline in an ODP grouped, resized with its group and ungrouped", () => {
	it("saves each step keeping the outlines; undone it writes the source", async () => {
		const { d, slide, shapes } = await session()
		const ids = (await shapes()).filter(each => each.name === "hexagon" || each.name === "custom").map(each => each.id)

		expect((await d.command({ family: "shape", kind: "group", slide, shapes: ids })).ok).toBe(true)

		const group = (await shapes()).find(each => each.kind === "grpSp") as ShapeNode
		const box = group.xfrm as Xfrm

		expect(
			(
				await d.command({
					family: "shape",
					kind: "setXfrm",
					target: { slide, id: group.id },
					xfrm: { ...box, cx: Math.round(box.cx * 1.2) }
				})
			).ok
		).toBe(true)

		const grouped = await d.save()

		expect(grouped.result.kind).toBe("written")
		expect((await d.command({ family: "shape", kind: "ungroup", slide, group: group.id })).ok).toBe(true)

		const ungrouped = await d.save()

		expect(ungrouped.result.kind).toBe("written")

		const markup = await content(ungrouped.bytes)

		expect(element(markup, "custom")).toContain(CUSTOM)
		// Its corners' depth, a share of the shorter side, on the new width: 3000 / 1.2.
		expect(element(markup, "hexagon")).toContain('draw:type="hexagon" draw:modifiers="2500"')

		for (let k = 0; k < 3; k++) expect((await d.undo()).ok).toBe(true)

		expect(await content((await d.save()).bytes)).toBe(await content(SOURCE))
	})

	it("flips a group as LibreOffice does: each member mirrored in the group's box, its mirror turned; undone it writes the source", async () => {
		const { d, slide, shapes } = await session()
		const ids = (await shapes()).filter(each => each.name === "hexagon" || each.name === "custom").map(each => each.id)

		expect((await d.command({ family: "shape", kind: "group", slide, shapes: ids })).ok).toBe(true)
		expect((await d.save()).result.kind).toBe("written")

		const group = (await shapes()).find(each => each.kind === "grpSp") as ShapeNode
		const box = group.xfrm as Xfrm

		expect(
			(await d.command({ family: "shape", kind: "setXfrm", target: { slide, id: group.id }, xfrm: { ...box, flipH: !box.flipH } })).ok
		).toBe(true)

		const flipped = await d.save()

		expect(flipped.result.kind).toBe("written")

		const markup = await content(flipped.bytes)

		// The hexagon (1–5 cm) and the custom outline (7–11 cm) change places in the 1–11 cm group box.
		expect(element(markup, "hexagon")).toContain('svg:x="7cm"')
		expect(element(markup, "hexagon")).toContain('draw:type="hexagon" draw:modifiers="3000" draw:mirror-horizontal="true"')
		expect(element(markup, "custom")).toContain('svg:x="1cm"')
		expect(element(markup, "custom")).toContain('draw:mirror-horizontal="true"')

		// Read again: a group as ODF holds one (never mirrored), its members mirrored.
		const read = await openOdpDeck(flipped.bytes as Uint8Array)
		const page = read.deck.nodes.get(read.deck.slides[0] as SlideRef)
		const again = page?.shapes.find(each => each.kind === "grpSp")

		expect(again?.xfrm?.flipH).toBe(false)
		expect(again?.children?.map(member => member.xfrm?.flipH)).toEqual([true, true])

		for (let k = 0; k < 2; k++) expect((await d.undo()).ok).toBe(true)

		expect(await content((await d.save()).bytes)).toBe(await content(SOURCE))
	})
})

describe("an ODP outline of formulas on a shape resized, saved and edited on", () => {
	const shape = (name: string, x: number, geometry: string): string =>
		`<draw:custom-shape draw:name="${name}" draw:style-name="gr1" svg:x="${String(x)}cm" svg:y="1cm" svg:width="4cm" svg:height="3cm"><text:p>${name}</text:p>${geometry}</draw:custom-shape>`
	const TRIANGLE =
		'<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:glue-points="?f0 0 ?f1 10800 0 21600" draw:text-areas="?f1 10800 ?f2 18000" draw:type="isosceles-triangle" draw:modifiers="10800" draw:enhanced-path="M ?f0 0 L 21600 21600 0 21600 Z N"><draw:equation draw:name="f0" draw:formula="$0 "/><draw:equation draw:name="f1" draw:formula="$0 /2"/><draw:equation draw:name="f2" draw:formula="?f1 +10800"/><draw:handle draw:handle-position="$0 top" draw:handle-range-x-minimum="0" draw:handle-range-x-maximum="21600"/></draw:enhanced-geometry>'
	// Its corner is as long on any box.
	const CORNER =
		'<draw:enhanced-geometry svg:viewBox="0 0 0 0" draw:text-areas="0 0 ?f1 ?f2" draw:type="ooxml-non-primitive" draw:enhanced-path="M ?f0 0 L ?f1 0 ?f1 ?f2 0 ?f2 0 ?f0 Z N"><draw:equation draw:name="f0" draw:formula="logheight/4"/><draw:equation draw:name="f1" draw:formula="logwidth"/><draw:equation draw:name="f2" draw:formula="logheight"/></draw:enhanced-geometry>'
	const source = odpBytes({
		automatic: STYLE,
		body: `<draw:page draw:name="One" draw:master-page-name="M">${shape("triangle", 1, TRIANGLE)}${shape("corner", 7, CORNER)}</draw:page><draw:page draw:name="Two" draw:master-page-name="M"/>`
	})
	const outlines = (markup: string): string[] => markup.match(/<draw:enhanced-geometry[\s\S]*?<\/draw:enhanced-geometry>/gu) ?? []
	const wider = (xfrm: Xfrm): Partial<Xfrm> => ({ cx: xfrm.cx + 360_000 })
	const aside = (xfrm: Xfrm): Partial<Xfrm> => ({ x: xfrm.x + 360_000 })

	it("keeps its formulas, handles and glue points when it is moved, copied or its page edited", async () => {
		const { d, slide, shapes, set } = await session(source)
		const saved = async (): Promise<string> => {
			const save = await d.save()

			expect(save.result.kind).toBe("written")

			return content(save.bytes)
		}

		for (const name of ["triangle", "corner"]) expect((await set(name, wider)).ok).toBe(true)

		expect(outlines(await saved())).toEqual([TRIANGLE, CORNER])
		expect((await set("triangle", aside)).ok).toBe(true)
		expect(outlines(await saved())).toEqual([TRIANGLE, CORNER])
		for (const name of ["triangle", "corner"]) expect((await set(name, wider)).ok).toBe(true)
		expect(outlines(await saved())).toEqual([TRIANGLE, CORNER])

		const ids = (await shapes()).map(({ id }) => id)

		expect((await d.command({ family: "shape", kind: "duplicate", slide, shapes: ids, dx: 0, dy: 1_800_000 })).ok).toBe(true)
		expect(outlines(await saved())).toEqual([TRIANGLE, CORNER, TRIANGLE, CORNER])
	})

	it("moved while the resize uploads, keeps them too", async () => {
		const { d, set } = await session(source)

		for (const name of ["triangle", "corner"]) expect((await set(name, wider)).ok).toBe(true)

		const release = d.drive.hold()
		const begun = d.begin()

		await expect.poll(() => d.drive.received).toBeGreaterThan(0)
		expect((await set("triangle", aside)).ok).toBe(true)
		release()
		await (await begun).commit()
		expect(outlines(await content((await d.save()).bytes))).toEqual([TRIANGLE, CORNER])
	})

	it("each undo and redo writes the bytes it had, a delete and its undo in between too", async () => {
		const { d, slide, shapes, set } = await session(source)
		const states = [await content(source)]
		const step = async (run: () => Promise<{ readonly ok: boolean }>): Promise<string> => {
			expect((await run()).ok).toBe(true)

			return content((await d.save()).bytes)
		}

		for (const change of [wider, aside, wider]) states.push(await step(() => set("triangle", change)))

		const { id } = (await shapes()).find(({ name }) => name === "triangle") as ShapeNode

		await step(() => d.command({ family: "shape", kind: "delete", slide, shapes: [id] }))
		expect(await step(() => d.undo())).toBe(states[3])

		for (const at of [2, 1, 0]) expect(await step(() => d.undo())).toBe(states[at])
		for (const at of [1, 2, 3]) expect(await step(() => d.redo())).toBe(states[at])
	})

	it("an outline changed and put back is written as the outline it has", async () => {
		const { d, slide, shapes, set } = await session(source)
		const target = { slide, id: (await shapes()).find(({ name }) => name === "triangle")?.id as number }

		expect((await set("triangle", wider)).ok).toBe(true)
		await d.save()
		expect(
			(
				await d.command({
					family: "shape",
					kind: "setProps",
					target,
					props: { geometry: { kind: "preset", preset: "hexagon", guides: [] } }
				})
			).ok
		).toBe(true)
		expect(outlines(await content((await d.save()).bytes))[0]).not.toContain("isosceles-triangle")
		expect((await d.undo()).ok).toBe(true)

		const { bytes } = await d.save()
		const back = await driveSession(bytes as Uint8Array)
		const node = await odpParts(back.session.deck)?.slide(back.session.deck.slides[0] as SlideRef)
		const paths = (each: ShapeNode | undefined) =>
			each?.props?.geometry?.kind === "custom" ? each.props.geometry.paths.map(({ commands }) => Array.from(commands)) : undefined

		expect(paths(node?.shapes[0])).toEqual(paths((await shapes())[0]))
	})

	it("one written new for its box is written for the next box too", async () => {
		const hexagon = { geometry: { kind: "preset", preset: "hexagon", guides: [] } } as const

		// The outline's text area, as the saved file reads and as the session has it.
		for (const [steps, twice] of [
			["resize save change save undo save undo save", false],
			["change save undo save resize save", true],
			["change save undo save resize save undo save", false]
		] as const) {
			const { d, slide, shapes, set } = await session(source)
			const triangle = async (): Promise<ShapeNode> => (await shapes()).find(({ name }) => name === "triangle") as ShapeNode
			const areaOf = (each: ShapeNode | undefined) =>
				each?.props?.geometry?.kind === "custom" ? each.props.geometry.textRect : undefined
			const { id, xfrm } = await triangle()
			const area = areaOf(await triangle())
			let last = source

			expect(area).toBeDefined()

			for (const step of steps.split(" "))
				if (step === "save") last = (await d.save()).bytes as Uint8Array
				else if (step === "undo") expect((await d.undo()).ok).toBe(true)
				else if (step === "resize") expect((await set("triangle", ({ cx }) => ({ cx: cx * 2 }))).ok).toBe(true)
				else expect((await d.command({ family: "shape", kind: "setProps", target: { slide, id }, props: hexagon })).ok).toBe(true)

			const back = await driveSession(last)
			const node = await odpParts(back.session.deck)?.slide(back.session.deck.slides[0] as SlideRef)

			expect(node?.shapes[0]?.xfrm?.cx).toBe((xfrm?.cx ?? 0) * (twice ? 2 : 1))
			expect(areaOf(node?.shapes[0])).toEqual(area)
		}
	})
})

describe("a turned ODP shape turned back", () => {
	it("writes its source's draw:transform text again", async () => {
		const { d, set } = await session()

		expect((await set("rot", xfrm => ({ rot: xfrm.rot + 30 * 60000 }))).ok).toBe(true)
		expect((await d.save()).result.kind).toBe("written")
		expect((await d.undo()).ok).toBe(true)
		expect(await content((await d.save()).bytes)).toBe(await content(SOURCE))
	})
})

describe("the same ODP state saved twice", () => {
	const body = (value: string): TextBody => ({ bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: value, rPr: {} }] }] })

	it("writes the same bytes: a style a save retired is named again, not renumbered", async () => {
		const { d, slide } = await session()

		expect((await d.command({ family: "notes", kind: "setNotes", slide, body: body("") } as DeckOp)).ok).toBe(true)

		const first = await d.save()

		expect((await d.undo()).ok).toBe(true)
		expect((await d.save()).result.kind).toBe("written")
		expect((await d.redo()).ok).toBe(true)

		const again = await d.save()

		expect(await content(again.bytes)).toBe(await content(first.bytes))
	})

	it("keeps an emptied notes frame a placeholder", async () => {
		const { d, slide } = await session()

		expect((await d.command({ family: "notes", kind: "setNotes", slide, body: body("note") } as DeckOp)).ok).toBe(true)
		expect((await d.save()).result.kind).toBe("written")

		const target = (await review(d.context, slide, { comments: false })).notes

		expect(
			(await d.command({ family: "text", kind: "setText", target: target as NonNullable<typeof target>, body: body("") } as DeckOp))
				.ok
		).toBe(true)

		const markup = await content((await d.save()).bytes)
		const frame = /<draw:frame [^>]*presentation:class="notes"[^>]*>[\s\S]*?<\/draw:frame>/u.exec(markup)?.[0] ?? ""

		expect(frame).toContain('presentation:placeholder="true"')
		expect(frame).not.toContain("<text:span")
	})
})

describe("an ODP placeholder moved and moved back", () => {
	it("is marked user-transformed while moved, and loses the mark again when an undo after a save moves it back", async () => {
		const source = odpBytes({
			body: '<draw:page draw:name="One" draw:master-page-name="M"><draw:frame presentation:class="title" svg:x="2cm" svg:y="1cm" svg:width="20cm" svg:height="3cm"><draw:text-box><text:p>Title</text:p></draw:text-box></draw:frame></draw:page>'
		})
		const d = await driveSession(source)
		const slide = d.session.deck.slides[0] as SlideRef
		const title = ((await odpParts(d.session.deck)?.slide(slide))?.shapes ?? [])[0] as ShapeNode
		const xfrm = title.xfrm as Xfrm

		expect(
			(await d.command({ family: "shape", kind: "setXfrm", target: { slide, id: title.id }, xfrm: { ...xfrm, x: xfrm.x + 12700 } }))
				.ok
		).toBe(true)

		const moved = await content((await d.save()).bytes)

		expect(moved).toContain('presentation:user-transformed="true"')
		expect((await d.undo()).ok).toBe(true)
		expect(await content((await d.save()).bytes)).toBe(await content(source))
	})
})

describe("ODP notes the session added, on a slide deleted and restored", () => {
	it("save each step: notes, save, delete, save, undo, save", async () => {
		const source = odpBytes({
			body: [0, 1, 2]
				.map(
					i =>
						`<draw:page draw:name="P${String(i)}" draw:master-page-name="M"><draw:frame draw:name="T" svg:x="1cm" svg:y="1cm" svg:width="5cm" svg:height="2cm"><draw:text-box><text:p>T${String(i)}</text:p></draw:text-box></draw:frame></draw:page>`
				)
				.join("")
		})
		const d = await driveSession(source)
		const slide = d.session.deck.slides[1] as SlideRef
		const notes: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "N", rPr: {} }] }] }

		expect((await d.command({ family: "notes", kind: "setNotes", slide, body: notes } as DeckOp)).ok).toBe(true)
		expect((await d.save()).result.kind).toBe("written")
		expect((await d.command({ family: "slide", kind: "delete", slides: [slide] } as DeckOp)).ok).toBe(true)
		expect((await d.save()).result.kind).toBe("written")
		expect((await d.undo()).ok).toBe(true)
		expect((await d.save()).result.kind).toBe("written")
	})
})

describe("ODP elements without a mirror of their own, flipped", () => {
	const ELEMENTS =
		'<draw:rect draw:name="Rect" draw:style-name="gr1" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="2cm"><text:p>Rect</text:p></draw:rect>' +
		'<draw:ellipse draw:name="Ellipse" draw:style-name="gr1" svg:x="6cm" svg:y="1cm" svg:width="4cm" svg:height="2cm"/>' +
		'<draw:polyline draw:name="Polyline" draw:style-name="gr1" svg:x="11cm" svg:y="1cm" svg:width="4cm" svg:height="3cm" svg:viewBox="0 0 4000 3000" draw:points="0,0 4000,1000 1000,3000"/>' +
		'<draw:polygon draw:name="Polygon" draw:style-name="gr1" svg:x="16cm" svg:y="1cm" svg:width="4cm" svg:height="3cm" svg:viewBox="0 0 4000 3000" draw:points="0,0 4000,1000 1000,3000"/>' +
		'<draw:path draw:name="Path" draw:style-name="gr1" svg:width="4cm" svg:height="3cm" svg:viewBox="0 0 4000 3000" svg:d="M 0 0 L 4000 1000 1000 3000 Z" draw:transform="rotate (0.5235987756) translate (2cm 8cm)"/>' +
		'<dr3d:scene xmlns:dr3d="urn:oasis:names:tc:opendocument:xmlns:dr3d:1.0" svg:x="8cm" svg:y="8cm" svg:width="4cm" svg:height="3cm"/>'
	const source = odpBytes({ automatic: STYLE, body: `<draw:page draw:name="One" draw:master-page-name="M">${ELEMENTS}</draw:page>` })

	for (const [label, change] of [
		["horizontally", (xfrm: Xfrm): Partial<Xfrm> => ({ flipH: !xfrm.flipH })],
		["vertically", (xfrm: Xfrm): Partial<Xfrm> => ({ flipV: !xfrm.flipV })]
	] as const)
		it(`saves each flipped ${label} as DrawingML means it, and undoes to the source`, async () => {
			const d = await driveSession(source)
			const slide = d.session.deck.slides[0] as SlideRef
			const shapes = (await odpParts(d.session.deck)?.slide(slide))?.shapes ?? []

			for (const shape of shapes)
				expect(
					(
						await d.command({
							family: "shape",
							kind: "setXfrm",
							target: { slide, id: shape.id },
							xfrm: { ...(shape.xfrm as Xfrm), ...change(shape.xfrm as Xfrm) }
						})
					).ok,
					shape.name
				).toBe(true)

			const saved = await d.save()

			expect(saved.result.kind).toBe("written")

			const read = await openOdpDeck(saved.bytes as Uint8Array)
			const page = read.deck.nodes.get(read.deck.slides[0] as SlideRef)
			const box = (name: string): Xfrm | undefined => page?.shapes.find(shape => shape.name === name)?.xfrm
			const before = (name: string): Xfrm => shapes.find(shape => shape.name === name)?.xfrm as Xfrm
			// Under DrawingML's meaning a horizontal flip is a vertical one half a turn round.
			const half = (rot: number): number => (rot + 10_800_000) % 21_600_000

			// Mirrored, a rectangle and an ellipse are themselves: a vertical flip turns their text half round.
			for (const name of ["Rect", "Ellipse"]) {
				expect(box(name)?.flipH || box(name)?.flipV, name).toBe(false)
				expect(box(name)?.rot, name).toBe(label === "vertically" ? half(before(name).rot) : before(name).rot)
			}

			// A polyline, polygon and path hold the mirror in their transform, read back as a vertical one.
			for (const name of ["Polyline", "Polygon", "Path"]) {
				expect(box(name)?.flipV, name).toBe(true)
				expect(box(name)?.rot, name).toBe(label === "vertically" ? before(name).rot : half(before(name).rot))
				expect(box(name)?.x, name).toBe(before(name).x)
				expect(box(name)?.y, name).toBe(before(name).y)
			}

			for (let k = 0; k < shapes.length; k++) expect((await d.undo()).ok).toBe(true)

			expect(await content((await d.save()).bytes)).toBe(await content(source))
		})
})

describe("partial ellipses in an ODP (draw:kind)", () => {
	const PARTS =
		'<draw:circle draw:name="Arc" draw:style-name="gr1" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="4cm" draw:kind="arc" draw:start-angle="0" draw:end-angle="90"/>' +
		'<draw:ellipse draw:name="Pie" draw:style-name="gr1" svg:x="6cm" svg:y="1cm" svg:width="6cm" svg:height="3cm" draw:kind="section" draw:start-angle="0" draw:end-angle="45"/>' +
		'<draw:ellipse draw:name="Cut" draw:style-name="gr1" svg:width="4cm" svg:height="3cm" draw:transform="rotate (0.5235987756) translate (2cm 8cm)" draw:kind="cut" draw:start-angle="30" draw:end-angle="200"/>'
	const source = odpBytes({ automatic: STYLE, body: `<draw:page draw:name="One" draw:master-page-name="M">${PARTS}</draw:page>` })
	const open = async () => {
		const d = await driveSession(source)
		const slide = d.session.deck.slides[0] as SlideRef

		return { d, slide, shapes: (await odpParts(d.session.deck)?.slide(slide))?.shapes ?? [] }
	}
	const angles = (markup: string): string[] => markup.match(/draw:kind="[^"]*" draw:start-angle="[^"]*" draw:end-angle="[^"]*"/gu) ?? []

	it("move, resize and restyle with their source's kind and angles", async () => {
		const { d, slide, shapes } = await open()

		for (const shape of shapes) {
			const target = { slide, id: shape.id }
			const xfrm = shape.xfrm as Xfrm

			expect(
				(
					await d.command({
						family: "shape",
						kind: "setXfrm",
						target,
						xfrm: { ...xfrm, x: xfrm.x + 360_000, cx: Math.round(xfrm.cx * 1.5) }
					})
				).ok
			).toBe(true)
			expect(
				(
					await d.command({
						family: "shape",
						kind: "setProps",
						target,
						props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "00AA00" } } }
					})
				).ok
			).toBe(true)
		}

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")
		expect(angles(await content(saved.bytes))).toEqual(angles(await content(source)))
	})

	// LibreOffice reads a mirroring transform on a partial ellipse as its angles mirrored (checked outside the suite).
	for (const [label, flip] of [
		["horizontally", { flipH: true }],
		["vertically", { flipV: true }]
	] as const)
		it(`flipped ${label}, are mirrored by their transform; every later save writes, and an undo the source`, async () => {
			const { d, slide, shapes } = await open()

			for (const shape of shapes)
				expect(
					(
						await d.command({
							family: "shape",
							kind: "setXfrm",
							target: { slide, id: shape.id },
							xfrm: { ...(shape.xfrm as Xfrm), ...flip }
						})
					).ok
				).toBe(true)

			const saved = await d.save()

			expect(saved.result.kind).toBe("written")

			const markup = await content(saved.bytes)

			expect(markup.match(/draw:transform="scale \(1 -1\) rotate/gu)).toHaveLength(3)
			expect(angles(markup)).toEqual(angles(await content(source)))

			const read = await openOdpDeck(saved.bytes as Uint8Array)
			const back = read.deck.nodes.get(read.deck.slides[0] as SlideRef)?.shapes ?? []

			expect(back.map(shape => shape.props?.geometry)).toEqual(shapes.map(shape => shape.props?.geometry))
			expect(back.map(shape => shape.xfrm?.flipV)).toEqual([true, true, true])

			// The saved file opened again: a flipped one is edited as any other, and flipped back.
			const again = await driveSession(saved.bytes as Uint8Array)
			const reopened = again.session.deck.slides[0] as SlideRef

			for (const shape of (await odpParts(again.session.deck)?.slide(reopened))?.shapes ?? []) {
				const target = { slide: reopened, id: shape.id }

				expect(
					await again.command({
						family: "shape",
						kind: "setProps",
						target,
						props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "00AA00" } } }
					})
				).toMatchObject({ ok: true })
				expect(shape.lock).toBeUndefined()
				expect(
					await again.command({
						family: "shape",
						kind: "setXfrm",
						target,
						xfrm: { ...(shape.xfrm as Xfrm), flipV: false }
					})
				).toMatchObject({ ok: true })
			}

			const unflipped = await again.save()

			expect(unflipped.result.kind).toBe("written")
			expect(await content(unflipped.bytes)).not.toContain("scale (")

			for (let k = 0; k < shapes.length; k++) expect((await d.undo()).ok).toBe(true)

			expect(await content((await d.save()).bytes)).toBe(await content(source))
		})
})

// The mark is a graphic property of the shape's style: LibreOffice's loext:decorative there, draw:decorative as PowerPoint
// writes it. LibreOffice reads neither on the shape's own element (checked outside the suite).
describe("an ODP shape marked as decorative", () => {
	type Drive = Awaited<ReturnType<typeof driveSession>>

	const frame = (style = "", inner = ""): string =>
		`<draw:frame draw:name="S"${style === "" ? "" : ` draw:style-name="${style}"`} svg:x="1cm" svg:y="1cm" svg:width="5cm" svg:height="2cm"><draw:text-box><text:p>S</text:p></draw:text-box>${inner}</draw:frame>`
	const styled = (name: string, properties: string): string =>
		`<style:style style:name="${name}" style:family="graphic"><style:graphic-properties draw:stroke="none"${properties === "" ? "" : ` ${properties}`}/></style:style>`
	const fixture = (shape: string, properties = ""): OdpFixture => ({
		automatic: styled("own", properties),
		styles: `${styled("base", 'loext:decorative="true"')}`,
		body: `<draw:page draw:name="One" draw:master-page-name="M">${shape}</draw:page>`
	})
	const shapesOf = async (d: Drive): Promise<readonly ShapeNode[]> =>
		(await odpParts(d.session.deck)?.slide(d.session.deck.slides[0] as SlideRef))?.shapes ?? []
	const mark = async (d: Drive, decorative: boolean, at = 0): Promise<string> => {
		const slide = d.session.deck.slides[0] as SlideRef
		const shape = (await shapesOf(d))[at] as ShapeNode

		expect(
			(
				await d.command({
					family: "shape",
					kind: "setAlt",
					target: { slide, id: shape.id },
					alt: decorative ? { decorative } : undefined
				})
			).ok
		).toBe(true)

		const saved = await d.save()

		expect(saved.result).toMatchObject({ kind: "written" })

		const read = await openOdpDeck(saved.bytes as Uint8Array)

		expect(read.deck.nodes.get(read.deck.slides[0] as SlideRef)?.shapes[at]?.alt?.decorative).toBe(decorative ? true : undefined)

		return content(saved.bytes)
	}
	const TABLE =
		'<draw:frame draw:name="T" draw:style-name="own" svg:x="1cm" svg:y="1cm" svg:width="5cm" svg:height="1cm"><table:table><table:table-column/><table:table-row><table:table-cell/></table:table-row></table:table></draw:frame>'
	const GROUP =
		'<draw:g draw:name="G" draw:style-name="own"><draw:rect svg:x="1cm" svg:y="1cm" svg:width="1cm" svg:height="1cm"/><draw:rect svg:x="3cm" svg:y="1cm" svg:width="1cm" svg:height="1cm"/></draw:g>'

	for (const [label, shape, properties] of [
		["without a description", frame("own"), ""],
		["with a description", frame("own", "<svg:title>T</svg:title><svg:desc>D</svg:desc>"), ""],
		["LibreOffice marks as not decorative", frame("own"), 'loext:decorative="false"'],
		["PowerPoint marks as not decorative", frame("own"), 'draw:decorative="false"'],
		["that is a group", GROUP, ""],
		["that is a table", TABLE, ""]
	] as const)
		it(`${label} saves the mark, and an undo writes the source again`, async () => {
			const source = odpBytes(fixture(shape, properties))
			const d = await driveSession(source)

			expect(await mark(d, true)).toMatch(/<style:graphic-properties[^>]* loext:decorative="true"/u)
			expect((await d.undo()).ok).toBe(true)
			expect(await content((await d.save()).bytes)).toBe(await content(source))
		})

	for (const [label, style, properties] of [
		["LibreOffice's", "own", 'loext:decorative="true"'],
		["PowerPoint's", "own", 'draw:decorative="true"'],
		["both", "own", 'loext:decorative="true" draw:decorative="true"'],
		["a parent style's", "base", ""]
	] as const)
		it(`is read from its style (${label} mark), turned off, and undone to the source`, async () => {
			const source = odpBytes(fixture(frame(style), properties))
			const d = await driveSession(source)

			expect((await shapesOf(d))[0]?.alt).toEqual({ decorative: true })
			expect(await mark(d, false)).not.toContain('decorative="true"')
			expect((await d.undo()).ok).toBe(true)

			const back = await openOdpDeck((await d.save()).bytes as Uint8Array)

			expect(back.deck.nodes.get(back.deck.slides[0] as SlideRef)?.shapes[0]?.alt).toEqual({ decorative: true })
		})

	// The save after the delete drops the shape's automatic style, which the undo's shape names again.
	it("changes on a shape put back by an undo after its style went with a save", async () => {
		const STYLED = 'loext:decorative="true" draw:fill="solid" draw:fill-color="#ff0000"'

		for (const kind of ["unmarked", "described", "filled"] as const) {
			const d = await driveSession(odpBytes(fixture(frame("own"), STYLED)))
			const slide = d.session.deck.slides[0] as SlideRef
			const target = { slide, id: ((await shapesOf(d))[0] as ShapeNode).id }

			expect((await d.command({ family: "shape", kind: "delete", slide, shapes: [target.id] })).ok).toBe(true)
			expect(await content((await d.save()).bytes)).not.toContain('style:name="own"')
			expect((await d.undo()).ok).toBe(true)
			expect((await shapesOf(d))[0]?.alt).toEqual({ decorative: true })
			expect(
				(
					await d.command(
						kind === "filled"
							? {
									family: "shape",
									kind: "setProps",
									target,
									props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "00AA00" } } }
								}
							: { family: "shape", kind: "setAlt", target, alt: kind === "unmarked" ? undefined : { descr: "D" } }
					)
				).ok
			).toBe(true)

			const saved = await d.save()

			expect(saved.result, kind).toMatchObject({ kind: "written" })

			const read = await openOdpDeck(saved.bytes as Uint8Array)

			expect(read.deck.nodes.get(read.deck.slides[0] as SlideRef)?.shapes[0]?.alt).toEqual(
				kind === "filled" ? { decorative: true } : kind === "described" ? { descr: "D" } : undefined
			)
			// The rest of the style comes along.
			expect(await content(saved.bytes)).toMatch(/draw:stroke="none"[^>]* draw:fill="solid"/u)
		}
	})

	it("keeps the mark of a shape, a table and a group the session made", async () => {
		const d = await driveSession(odpBytes(fixture(frame())))
		const slide = d.session.deck.slides[0] as SlideRef
		const xfrm: Xfrm = { x: 360_000, y: 360_000, cx: 720_000, cy: 720_000, rot: 0, flipH: false, flipV: false }

		await shapesOf(d)

		for (const name of ["A", "B"])
			expect(
				(
					await d.command({
						family: "shape",
						kind: "insert",
						slide,
						shape: {
							id: 0,
							name,
							hidden: false,
							kind: "sp",
							xfrm,
							props: { geometry: { kind: "preset", preset: "star5", guides: [] } }
						}
					})
				).ok
			).toBe(true)

		expect((await d.command(insertTableOp(d.session.deck, slide, 2, 2, 0) as DeckOp)).ok).toBe(true)
		await mark(d, true, 1)
		await mark(d, true, 3)
		expect(
			(
				await d.command({
					family: "shape",
					kind: "group",
					slide,
					shapes: (await shapesOf(d)).slice(1).map(each => each.id)
				} as DeckOp)
			).ok
		).toBe(true)
		await mark(d, true, 1)

		const saved = await openOdpDeck(d.drive.files.get(d.drive.current) ?? new Uint8Array())
		const group = saved.deck.nodes.get(saved.deck.slides[0] as SlideRef)?.shapes[1]

		expect(group?.children?.map(member => member.alt?.decorative)).toEqual([true, undefined, true])
	})

	it("before its first save keeps the mark (a picture, a freeform ink stroke)", async () => {
		const strokes = [
			{
				points: new Float64Array([1_000_000, 5_000_000, 2_000_000, 5_500_000, 3_000_000, 5_000_000]),
				width: 12_700,
				color: { kind: "srgb", rgb: "FF0000" } as const,
				highlighter: false
			}
		]

		for (const object of ["picture", "ink"]) {
			const d = await driveSession(odpBytes(fixture("")))
			const slide = d.session.deck.slides[0] as SlideRef

			await shapesOf(d)
			expect(
				await d.command(
					object === "picture"
						? insertPictureOp(d.session.deck, slide, image(16, 9), 0)
						: { family: "ink", kind: "add", slide, strokes, name: "Ink" }
				)
			).toMatchObject({ ok: true })

			if (object === "ink")
				for (const op of ungroupOps(slide, [{ id: (await shapesOf(d))[0]?.id ?? 0, role: "group" }]))
					expect(await d.command(op)).toMatchObject({ ok: true })

			await mark(d, true)
		}
	})
})
