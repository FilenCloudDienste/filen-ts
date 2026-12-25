import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import type { TimeNode } from "../core/anim/model"
import { effectPreset } from "../core/anim/presets/effects/index"
import { pasteShapesOp } from "../core/presentation/edit/clip"
import { insertShapeOp } from "../core/presentation/edit/commands/insert"
import { addEffectsOp, slideEffects, type EffectChoice } from "../core/presentation/edit/commands/timing"
import { shownShapes } from "../core/presentation/connectors"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { forEachShape } from "../core/presentation/shapes"
import { clip } from "../dom/presentation/engine/clip"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { TimingBuilder } from "./animFixtures"
import { fixtureBody } from "./fixtures/presentation/deck"
import { odpBytes, page } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"

// What an animation on a slide a session added names (ODF 1.3 Part 1 §19.914: xml:id is unique in the document, model
// shape and time node ids only on their slide): two new slides alike are written with ids apart, each page's timing
// naming its own.

type Drive = Awaited<ReturnType<typeof driveSession>>

const FADE: EffectChoice = { preset: effectPreset("entr", 10) ?? never(), aspect: 16 / 9 }

function never(): never {
	throw new Error("unexpected undefined")
}

async function run(h: Drive, op: DeckOp | undefined): Promise<void> {
	expect(await h.command(op ?? never())).toMatchObject({ ok: true })
}

async function newSlide(h: Drive): Promise<SlideNode> {
	const deck = h.session.deck
	const first = await odpParts(deck)?.slide(deck.slides[0] ?? never())
	const before = new Set(deck.slides)

	await run(h, { family: "slide", kind: "add", at: deck.slides.length, layout: first?.parent ?? never() })

	return deck.nodes.get(deck.slides.find(ref => !before.has(ref)) ?? never()) ?? never()
}

interface PageIds {
	readonly ids: string[]
	// The ids its timing and connectors name: effect targets, after-effects' masters and glued shapes.
	readonly refs: string[]
}

// Saves, checks that no id is given twice and that every page's timing and connectors name ids of that page, and reads the file back.
async function saved(h: Drive): Promise<{ readonly pages: readonly PageIds[]; readonly slides: readonly SlideNode[] }> {
	const out = await h.save()

	expect(out.result.kind).toBe("written")

	const xml = strFromU8(unzipSync(out.bytes ?? never())["content.xml"] ?? never())
	const pages = [...xml.matchAll(/<draw:page [\s\S]*?<\/draw:page>/gu)].map(([markup]) => ({
		ids: [...markup.matchAll(/ (?:xml|text):id="([^"]+)"/gu)].map(match => match[1] ?? ""),
		refs: [...markup.matchAll(/ (?:smil:targetElement|presentation:master-element|draw:(?:start|end)-shape)="([^"]+)"/gu)].map(
			match => match[1] ?? ""
		)
	}))
	const all = pages.flatMap(each => each.ids)

	expect(new Set(all).size).toBe(all.length)

	for (const { ids, refs } of pages) expect(ids).toEqual(expect.arrayContaining(refs))

	const again = await driveSession(out.bytes ?? never())

	await odpParts(again.session.deck)?.parseAll()

	return { pages, slides: again.session.deck.slides.map(ref => again.session.deck.nodes.get(ref) ?? never()) }
}

function deck(): Promise<Drive> {
	return driveSession(odpBytes({ body: page('<draw:rect svg:x="1cm" svg:y="1cm" svg:width="2cm" svg:height="2cm"/>') }))
}

async function animated(h: Drive, slide: SlideRef, shape: number, paragraphs?: number): Promise<void> {
	await run(
		h,
		addEffectsOp(slide, [], [{ id: shape, ...(paragraphs === undefined ? {} : { paragraphs }) }], {
			...FADE,
			...(paragraphs === undefined ? {} : { byParagraph: true })
		})
	)
}

function effectShapes(slide: SlideNode | undefined): readonly (number | undefined)[] {
	const effects = slideEffects(slide?.timing)

	return effects.kind === "effects" ? effects.rows.map(row => row.shape) : never()
}

describe("animations on slides a session added", () => {
	it("name the paragraphs of a by-paragraph effect by ids the paragraphs carry", async () => {
		const h = await deck()

		for (let k = 0; k < 2; k++) {
			const slide = await newSlide(h)

			await run(h, insertShapeOp({ size: h.session.deck.size, format: "odp" }, slide.ref, "rect", 50))
			await run(h, { family: "text", kind: "setText", target: { slide: slide.ref, id: 50 }, body: fixtureBody(["One", "Two"]) })
			await animated(h, slide.ref, 50, 2)
		}

		const { pages, slides } = await saved(h)

		for (const index of [1, 2]) {
			expect(new Set(pages[index]?.refs).size).toBe(2)

			const effects = slideEffects(slides[index]?.timing)

			expect(effects.kind === "effects" ? effects.rows.map(row => row.paragraph) : effects.kind).toEqual([0, 1])
		}
	})

	it("name the effect an after-effect follows, as a slide pasted from another deck has it", async () => {
		const h = await deck()

		for (let k = 0; k < 2; k++) {
			const slide = await newSlide(h)
			const b = new TimingBuilder()
			const fade: TimeNode = b.fadeOut(50, "clickEffect")

			fade.ctn.subTnLst = [b.set(50, "style.visibility", "hidden", { masterRel: "nextClick", stCondLst: [{ delay: 0 }] })]

			await run(h, insertShapeOp({ size: h.session.deck.size, format: "odp" }, slide.ref, "rect", 50))
			await run(h, { family: "timing", kind: "setTiming", slide: slide.ref, timing: b.root([b.mainSeq([b.click([[0, [fade]]])])]) })
		}

		const { pages } = await saved(h)

		// The shape and the effect the after-effect names as its master.
		for (const index of [1, 2]) expect(new Set(pages[index]?.refs).size).toBe(2)
	})

	it("name kept ink by the id its stroke is written with", async () => {
		const h = await deck()

		for (let k = 0; k < 2; k++) {
			const slide = await newSlide(h)

			await run(h, {
				family: "ink",
				kind: "add",
				slide: slide.ref,
				name: "Ink",
				strokes: [
					{
						points: new Float64Array([100_000, 200_000, 500_000, 260_000, 900_000, 800_000]),
						width: 28_575,
						color: { kind: "srgb", rgb: "FF0000" },
						highlighter: false
					}
				]
			})

			const group = slide.shapes.at(-1) ?? never()

			await run(h, { family: "shape", kind: "ungroup", slide: slide.ref, group: group.id })
			await animated(h, slide.ref, slide.shapes.at(-1)?.id ?? never())
		}

		const { slides } = await saved(h)

		for (const index of [1, 2]) expect(effectShapes(slides[index])).toEqual([slides[index]?.shapes.at(-1)?.id])
	})
})

describe("shapes pasted on slides a session added, named by ids of their own", () => {
	const box = (name: string, x: number, id: string, text = ""): string =>
		`<draw:rect draw:name="${name}" xml:id="${id}" draw:id="${id}" svg:x="${String(x)}cm" svg:y="1cm" svg:width="2cm" svg:height="2cm">${text}</draw:rect>`
	const glued = (a: string, b: string): string =>
		box("A", 1, a) +
		box("B", 9, b) +
		`<draw:connector draw:name="Line" draw:type="line" svg:x1="3cm" svg:y1="2cm" svg:x2="9cm" svg:y2="2cm" draw:start-shape="${a}" draw:start-glue-point="1" draw:end-shape="${b}" draw:end-glue-point="3"><text:p/></draw:connector>`

	function named(slide: SlideNode | undefined, name: string): ShapeNode {
		let found: ShapeNode | undefined

		forEachShape((slide ?? never()).shapes, shape => {
			if (shape.name === name) found ??= shape
		})

		return found ?? never()
	}

	async function open(body: string): Promise<{ readonly h: Drive; readonly first: SlideNode; readonly added: SlideNode }> {
		const h = await driveSession(odpBytes({ body: page(body) }))

		await odpParts(h.session.deck)?.parseAll()

		const { deck } = h.session

		return { h, first: deck.nodes.get(deck.slides[0] ?? never()) ?? never(), added: await newSlide(h) }
	}

	async function paste(h: Drive, from: SlideNode, to: SlideNode, shapes: readonly ShapeNode[] = from.shapes): Promise<void> {
		const copied = await clip(h.context, { kind: "shapes", slide: from.ref, shapes: shapes.map(shape => shape.id) })

		if (!copied.ok || copied.clip.kind !== "shapes") throw new Error(JSON.stringify(copied))

		const op = pasteShapesOp(copied.clip, {
			slide: to.ref,
			boxes: to.shapes.flatMap(shape => (shape.xfrm === undefined ? [] : [shape.xfrm])),
			sameDeck: true,
			format: "odp"
		})

		if (typeof op === "string") throw new Error(op)

		await run(h, op)
	}

	function expectGlued(slide: SlideNode | undefined, line: string, ends: { readonly start?: string; readonly end?: string }): void {
		const connection = named(slide, line).connection

		expect(connection?.start?.id).toBe(ends.start === undefined ? undefined : named(slide, ends.start).id)
		expect(connection?.end?.id).toBe(ends.end === undefined ? undefined : named(slide, ends.end).id)
	}

	for (const [what, wrap] of [
		["ungrouped", (shapes: string) => shapes],
		["in a group", (shapes: string) => `<draw:g draw:name="Group">${shapes}</draw:g>`]
	] as const)
		// The first are names the save gives of its own.
		for (const [a, b] of [
			["id1", "id2"],
			["own1", "own2"]
		] as const) {
			it(`keep the glue between them, ${what}, as ${a} and ${b}`, async () => {
				const { h, first, added } = await open(wrap(glued(a, b)))

				await paste(h, first, added)

				const { slides } = await saved(h)

				for (const index of [0, 1]) expectGlued(slides[index], "Line", { start: "A", end: "B" })
			})

			it(`keep it once a new connector is glued and an effect added to one, ${what}, as ${a} and ${b}`, async () => {
				const { h, first, added } = await open(wrap(glued(a, b)))

				await paste(h, first, added)
				await run(h, insertShapeOp({ size: h.session.deck.size, format: "odp" }, added.ref, "line", 90))
				await run(h, { family: "shape", kind: "setName", target: { slide: added.ref, id: 90 }, name: "New" })
				await run(h, {
					family: "shape",
					kind: "setConnection",
					target: { slide: added.ref, id: 90 },
					connection: { start: { id: named(added, "A").id, idx: 0 } }
				})
				await animated(h, added.ref, named(added, "B").id)

				const { slides } = await saved(h)

				expectGlued(slides[0], "Line", { start: "A", end: "B" })
				expectGlued(slides[1], "Line", { start: "A", end: "B" })
				expectGlued(slides[1], "New", { start: "A" })
				expect(effectShapes(slides[1])).toEqual([named(slides[1], "B").id])
			})
		}

	// The slide's connectors in order, each with the boxes its ends are glued to.
	function gluedBoxes(slide: SlideNode | undefined): unknown[] {
		const { shapes } = slide ?? never()
		const shown = shownShapes(shapes)
		const out: unknown[] = []
		const end = (id: number | undefined): unknown => {
			const at = id === undefined ? undefined : shown.get(id)

			return at === undefined ? undefined : [at.shape.name, at.box?.x, at.box?.y]
		}

		forEachShape(shapes, shape => {
			if (shape.kind === "cxnSp") out.push([end(shape.connection?.start?.id), end(shape.connection?.end?.id)])
		})

		return out
	}

	const CM = 360_000

	for (const [what, wrap] of [
		["ungrouped", (shapes: string) => shapes],
		["in a group", (shapes: string) => `<draw:g draw:name="Group">${shapes}</draw:g>`]
	] as const) {
		it(`are written as edited since, ${what}`, async () => {
			const { h, first, added } = await open(wrap(glued("id1", "id2")))

			await paste(h, first, added)

			const at = (name: string) => ({ slide: added.ref, id: named(added, name).id })
			const box = named(added, "B").xfrm ?? never()

			await run(h, { family: "text", kind: "setText", target: at("A"), body: fixtureBody(["Typed"]) })
			await run(h, { family: "shape", kind: "setXfrm", target: at("B"), xfrm: { ...box, y: box.y + 3 * CM } })
			await run(h, { family: "shape", kind: "setName", target: at("A"), name: "Renamed" })

			const { slides } = await saved(h)
			const renamed = named(slides[1], "Renamed")

			expect(renamed.text?.paragraphs.flatMap(({ runs }) => runs.map(each => (each.kind === "r" ? each.text : each.kind)))).toEqual([
				"Typed"
			])
			expect(named(slides[1], "B").xfrm?.y).toBe(box.y + 3 * CM)
			expectGlued(slides[1], "Line", { start: "Renamed", end: "B" })
			expectGlued(slides[0], "Line", { start: "A", end: "B" })
		})

		it(`have their connector glued to another shape or to none, ${what}`, async () => {
			const { h, first, added } = await open(wrap(glued("id1", "id2")) + box("P", 15, "id3"))

			await paste(h, first, added)

			const line = { slide: added.ref, id: named(added, "Line").id }

			await run(h, {
				family: "shape",
				kind: "setConnection",
				target: line,
				connection: { ...named(added, "Line").connection, start: { id: named(added, "P").id, idx: 1 } }
			})
			expectGlued((await saved(h)).slides[1], "Line", { start: "P", end: "B" })

			await run(h, { family: "shape", kind: "setConnection", target: line, connection: undefined })
			expectGlued((await saved(h)).slides[1], "Line", {})
		})

		it(`keep the glue of each copy to its own shapes, pasted twice and duplicated, ${what}`, async () => {
			const { h, first, added } = await open(wrap(glued("id1", "id2")))

			await paste(h, first, added)

			const once = added.shapes.map(shape => shape.id)

			await paste(h, first, added)
			await run(h, { family: "shape", kind: "duplicate", slide: added.ref, shapes: once, dx: 5 * CM, dy: 5 * CM })

			const expected = gluedBoxes(added)

			expect(new Set(expected.map(each => JSON.stringify(each))).size).toBe(3)
			expect(gluedBoxes((await saved(h)).slides[1])).toEqual(expected)
		})
	}

	it("keep a by-paragraph effect on their text once it is edited", async () => {
		const { h, first, added } = await open(
			box("A", 1, "own", '<text:p xml:id="pa">One</text:p><text:p text:id="pb">Two</text:p><text:p>Three</text:p>')
		)

		await paste(h, first, added)

		const { id, text } = named(added, "A")
		const last = fixtureBody(["Typed"]).paragraphs

		await animated(h, added.ref, id, 3)
		await run(h, {
			family: "text",
			kind: "setText",
			target: { slide: added.ref, id },
			body: { ...(text ?? never()), paragraphs: [...(text ?? never()).paragraphs.slice(0, 2), ...last] }
		})

		const { slides } = await saved(h)
		const effects = slideEffects(slides[1]?.timing)

		expect(named(slides[1], "A").text?.paragraphs).toHaveLength(3)
		expect(effects.kind === "effects" ? effects.rows.map(row => row.paragraph) : effects.kind).toEqual([0, 1, 2])
	})

	// ODF shapes with sites at other places than their sides' middles, and one with a glue point of its own.
	const outlined = (type: string): string => {
		const shape = (name: string, x: number, id: string): string =>
			`<draw:custom-shape draw:name="${name}" xml:id="${id}" draw:id="${id}" svg:x="${String(x)}cm" svg:y="1cm" svg:width="3cm" svg:height="2cm"><draw:glue-point draw:id="4" svg:x="2cm" svg:y="1cm"/><text:p/><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="${type}"/></draw:custom-shape>`

		return shape("A", 1, "id1") + shape("B", 9, "id2")
	}

	for (const type of ["ooxml-triangle", "ooxml-trapezoid", "ooxml-star5"])
		for (const point of ["1", "4", undefined])
			// Pasted on their own slide, the copies are moved and named anew: only a point every shape has stays.
			for (const where of ["an added slide", "a slide of the file", ...(point === "1" ? ["their own slide"] : [])])
				it(`keep their connector's glue to an ${type} at ${point ?? "no"} point on ${where}`, async () => {
					const glue = point === undefined ? "" : ` draw:start-glue-point="${point}"`
					const line = `<draw:connector draw:name="Line" draw:type="line" svg:x1="4cm" svg:y1="2cm" svg:x2="9cm" svg:y2="2cm" draw:start-shape="id1"${glue} draw:end-shape="id2" draw:end-glue-point="3"><text:p/></draw:connector>`
					const h = await driveSession(
						odpBytes({ body: page(outlined(type) + line) + page(box("Z", 1, "id9")).replace('"page"', '"two"') })
					)

					await odpParts(h.session.deck)?.parseAll()

					const { deck } = h.session
					const slide = (at: number): SlideNode => deck.nodes.get(deck.slides[at] ?? never()) ?? never()
					const to = where === "an added slide" ? await newSlide(h) : slide(where === "a slide of the file" ? 1 : 0)

					await paste(h, slide(0), to)

					const out = await h.save()

					expect(out.result.kind).toBe("written")

					const xml = strFromU8(unzipSync(out.bytes ?? never())["content.xml"] ?? never())
					const ends = [...xml.matchAll(/<draw:connector [^>]*>/gu)].map(([tag]) => ({
						start: / draw:start-shape="([^"]+)"/u.exec(tag)?.[1],
						point: / draw:start-glue-point="([^"]+)"/u.exec(tag)?.[1],
						end: / draw:end-shape="([^"]+)"/u.exec(tag)?.[1]
					}))

					expect(ends).toHaveLength(2)
					expect(ends.map(each => each.point)).toEqual([point, point])
					expect(new Set(ends.flatMap(each => [each.start, each.end])).size).toBe(4)
					expect(ends.every(each => each.start !== undefined && xml.includes(` xml:id="${each.start}"`))).toBe(true)
				})

	it("are unglued from shapes not copied with them", async () => {
		const { h, first, added } = await open(glued("id1", "id2"))

		await paste(h, first, added, [named(first, "B"), named(first, "Line")])

		expectGlued((await saved(h)).slides[1], "Line", { end: "B" })
	})

	it("name a by-paragraph effect's paragraphs by the ids they have, and one without by a new one", async () => {
		const { h, first, added } = await open(
			box("A", 1, "own", '<text:p xml:id="pa">One</text:p><text:p text:id="pb">Two</text:p><text:p>Three</text:p>')
		)

		await paste(h, first, added)
		await animated(h, added.ref, named(added, "A").id, 3)

		const { slides } = await saved(h)
		const effects = slideEffects(slides[1]?.timing)

		expect(effects.kind === "effects" ? effects.rows.map(row => [row.shape, row.paragraph]) : effects.kind).toEqual(
			[0, 1, 2].map(paragraph => [named(slides[1], "A").id, paragraph])
		)
	})
})
