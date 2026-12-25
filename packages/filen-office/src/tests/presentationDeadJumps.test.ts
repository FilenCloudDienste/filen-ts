import { describe, expect, it } from "vitest"
import { pasteShapesOp, pasteSlidesOps } from "../core/presentation/edit/clip"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { Action, Run, ShapeNode, SlideNode, SlideRef, TextBody } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { viewCapability } from "../dom/presentation/engine/view"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text as decoded } from "./odpWriteFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { PNG } from "./sheetDrawingsFixtures"

// A copy taken before a slide was deleted, pasted after it: its links to that slide are written as the delete turns the
// deck's own, to the next slide, and never keep the deck from being saved. Once the slide is back, they go to it again.

type Format = "odp" | "pptx"
type Drive = Awaited<ReturnType<typeof driveSession>>

const RECT = '<draw:rect draw:name="Box" svg:x="1cm" svg:y="1cm" svg:width="2cm" svg:height="2cm"><text:p>Go</text:p></draw:rect>'
const LISTENER =
	'<office:event-listeners><presentation:event-listener script:event-name="dom:click" presentation:action="show" xlink:href="#Two" xlink:type="simple"/></office:event-listeners>'
const table = (text: string): string =>
	`<table:table><table:table-column/><table:table-row><table:table-cell><text:p>${text}</text:p></table:table-cell></table:table-row></table:table>`
const SP = sp(
	2,
	"Box",
	undefined,
	`${xfrm(200000, 200000, 300000, 100000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`,
	body(para("Go"))
)

// Shapes linked to the second page as a file holds them, each with what reads the link.
const HELD: Readonly<Record<string, { readonly markup: string; readonly link: (shapes: readonly ShapeNode[]) => Action | undefined }>> = {
	"a click": { markup: RECT.replace("</draw:rect>", `${LISTENER}</draw:rect>`), link: shapes => shapes[0]?.actions?.click },
	"a text link": {
		markup: RECT.replace("Go", '<text:a xlink:href="#Two">Go</text:a>'),
		link: shapes => linkOf(shapes[0], "text")
	},
	"a click on a group's member": {
		markup: `<draw:g draw:name="G">${RECT.replace("</draw:rect>", `${LISTENER}</draw:rect>`)}</draw:g>`,
		link: shapes => shapes[0]?.children?.[0]?.actions?.click
	},
	"a click on a picture": {
		markup: `<draw:frame draw:name="P" svg:x="1cm" svg:y="1cm" svg:width="2cm" svg:height="2cm"><draw:image xlink:href="Pictures/a.png"/>${LISTENER}</draw:frame>`,
		link: shapes => shapes[0]?.actions?.click
	},
	"a click on a table": {
		markup: `<draw:frame draw:name="T" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="1cm">${table("a")}${LISTENER}</draw:frame>`,
		link: shapes => shapes[0]?.actions?.click
	},
	"a table cell's text link": {
		markup: `<draw:frame draw:name="T" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="1cm">${table('<text:a xlink:href="#Two">a</text:a>')}</draw:frame>`,
		link: shapes => {
			const run =
				shapes[0]?.frame?.kind === "table" ? shapes[0].frame.table.rows[0]?.cells[0]?.text.paragraphs[0]?.runs[0] : undefined

			return run?.kind === "r" ? run.rPr.hlinkClick : undefined
		}
	}
}

function file(format: Format): Uint8Array {
	if (format === "pptx") return buildPptx({ slides: [{ shapes: SP }, { shapes: SP }, { shapes: SP }] })

	return odpBytes({
		body: ["One", "Two", "Three"].map(name => `<draw:page draw:name="${name}" draw:master-page-name="M">${RECT}</draw:page>`).join("")
	})
}

async function open(bytes: Uint8Array, format: Format): Promise<Drive> {
	const drive = await driveSession(bytes, format)

	await viewCapability.render(drive.context, drive.session.deck.slides)

	return drive
}

function boxes(drive: Drive, slide: SlideRef): ShapeNode[] {
	return (drive.session.deck.nodes.get(slide) as SlideNode).shapes.filter(shape => shape.name === "Box")
}

async function run(drive: Drive, op: DeckOp | string): Promise<void> {
	if (typeof op === "string") throw new Error(op)

	expect(await drive.command(op)).toMatchObject({ ok: true })
}

async function contentOf(bytes: Uint8Array): Promise<string> {
	return decoded((await entriesOf(bytes)).get("content.xml"))
}

function linked(text: TextBody, action: Action): TextBody {
	return { ...text, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Go", rPr: { hlinkClick: action } }] }] }
}

function said(text: string): TextBody {
	return { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text, rPr: {} }] }] }
}

function linkOf(shape: ShapeNode | undefined, where: "click" | "text"): Action | undefined {
	return where === "click" ? shape?.actions?.click : (shape?.text?.paragraphs[0]?.runs[0] as Extract<Run, { kind: "r" }>).rPr.hlinkClick
}

// Cuts slides and pastes them back at the front, `between` run while they are out.
async function cutAndPaste(drive: Drive, slide: SlideRef, between: () => Promise<void>): Promise<void> {
	const cut = await clip(drive.context, { kind: "slides", slides: [slide], cut: true })

	if (!cut.ok || cut.clip.kind !== "slides") throw new Error(JSON.stringify(cut))

	await run(drive, { family: "slide", kind: "delete", slides: [slide] })
	await between()

	const ops = pasteSlidesOps(cut.clip, drive.session.deck.slides, -1, true)

	if (typeof ops === "string") throw new Error(ops)

	for (const op of ops) await run(drive, op)
}

for (const [what, { markup, link }] of Object.entries(HELD)) {
	describe(`odp: ${what} the file has, to a slide deleted while its own was cut`, () => {
		for (const edit of ["nothing", "another shape", "the shape itself"] as const) {
			it(`with ${edit} changed after the paste`, async () => {
				const other = '<draw:rect draw:name="Other" svg:x="9cm" svg:y="9cm" svg:width="2cm" svg:height="2cm"/>'
				const page = (name: string, shapes: string): string =>
					`<draw:page draw:name="${name}" draw:master-page-name="M">${shapes}</draw:page>`
				const events: { readonly type?: string; readonly notice?: { readonly kind: string } }[] = []
				const drive = await driveSession(
					odpBytes({
						body: page("One", markup + other) + page("Two", other) + page("Three", other),
						extra: [{ name: "Pictures/a.png", data: PNG, mediaType: "image/png" }]
					}),
					"odp",
					events
				)

				await viewCapability.render(drive.context, drive.session.deck.slides)

				const [one, two] = drive.session.deck.slides as [SlideRef, SlideRef]
				const shapes = (): ShapeNode[] => (drive.session.deck.nodes.get(one) as SlideNode).shapes

				expect(link(shapes())).toEqual({ kind: "slide", slide: two })

				await cutAndPaste(drive, one, () => run(drive, { family: "slide", kind: "delete", slides: [two] }))

				const moved = edit === "nothing" ? undefined : (shapes()[edit === "another shape" ? 1 : 0] as ShapeNode)

				if (moved?.xfrm !== undefined)
					await run(drive, {
						family: "shape",
						kind: "setXfrm",
						target: { slide: one, id: moved.id },
						xfrm: { ...moved.xfrm, x: moved.xfrm.x + 360_000 }
					})

				const x = shapes().map(shape => shape.xfrm?.x)
				const saved = await drive.save()

				expect(saved.result).toMatchObject({ kind: "written" })
				expect(events.filter(event => event.notice?.kind === "saveReverted")).toEqual([])
				expect((await drive.save()).result).toMatchObject({ kind: "unchanged" })

				const back = await open(saved.bytes as Uint8Array, "odp")
				const [first, next] = back.session.deck.slides as [SlideRef, SlideRef]
				const read = (back.session.deck.nodes.get(first) as SlideNode).shapes
				const action = link(read)

				expect(action?.kind === "slide" ? action.slide === next : action).toEqual(
					what.includes("click") ? { kind: "internal", jump: "next" } : true
				)
				expect(read.map(shape => shape.xfrm?.x)).toEqual(x)
			})
		}
	})
}

for (const format of ["odp", "pptx"] as const) {
	describe(`${format}: a link to a slide deleted since the copy`, () => {
		// The box on the first slide linked to the second, by a click on it or in its text.
		const linkedDeck = async (where: "click" | "text", save: boolean) => {
			const drive = await open(file(format), format)
			const [one, two] = drive.session.deck.slides as [SlideRef, SlideRef]
			const box = boxes(drive, one)[0] as ShapeNode
			const target = { slide: one, id: box.id }
			const action: Action = { kind: "slide", slide: two }
			const text = linked(box.text as TextBody, action)

			await run(
				drive,
				where === "click"
					? { family: "shape", kind: "setAction", target, trigger: "click", action }
					: { family: "text", kind: "setText", target, body: text }
			)

			if (save) expect((await drive.save()).result).toMatchObject({ kind: "written" })

			return { drive, one, two, target, text }
		}

		// Saves; the links of the first slide's boxes as the file reads back, the next slide's as "next".
		const written = async (drive: Drive, where: "click" | "text"): Promise<unknown[]> => {
			const saved = await drive.save()

			expect(saved.result).toMatchObject({ kind: "written" })
			expect((await drive.save()).result).toMatchObject({ kind: "unchanged" })

			const back = await open(saved.bytes as Uint8Array, format)
			const [one, next] = back.session.deck.slides as [SlideRef, SlideRef]

			return boxes(back, one).map(shape => {
				const action = linkOf(shape, where)

				return action?.kind === "slide"
					? action.slide === next
						? "next"
						: action.slide
					: action?.kind === "internal"
						? action.jump
						: action
			})
		}

		for (const where of ["click", "text"] as const) {
			for (const save of [false, true]) {
				const when = save ? "saved before the copy" : "never saved"

				it(`${where} of a pasted shape, ${when}`, async () => {
					const { drive, one, two, target } = await linkedDeck(where, save)
					const copied = await clip(drive.context, { kind: "shapes", slide: one, shapes: [target.id] })

					if (!copied.ok || copied.clip.kind !== "shapes") throw new Error(JSON.stringify(copied))

					await run(drive, { family: "slide", kind: "delete", slides: [two] })
					await run(drive, pasteShapesOp(copied.clip, { slide: one, boxes: [], sameDeck: true, format }))

					expect(await written(drive, where)).toEqual(["next", "next"])
				})

				// A pptx slide with edits not saved is not cut; an ODP one the file holds as it is goes back as its bytes.
				if (save === (format === "pptx"))
					it(`${where} on a cut slide pasted back, ${when}`, async () => {
						const { drive, one, two } = await linkedDeck(where, save)

						await cutAndPaste(drive, one, () => run(drive, { family: "slide", kind: "delete", slides: [two] }))

						expect(await written(drive, where)).toEqual(["next"])
					})
			}

			it(`${where} of a shape pasted and saved while the slide was cut goes to it once it is back`, async () => {
				const { drive, one, two, target } = await linkedDeck(where, true)
				const copied = await clip(drive.context, { kind: "shapes", slide: one, shapes: [target.id] })

				if (!copied.ok || copied.clip.kind !== "shapes") throw new Error(JSON.stringify(copied))

				const shapes = copied.clip

				await cutAndPaste(drive, two, async () => {
					await run(drive, pasteShapesOp(shapes, { slide: one, boxes: [], sameDeck: true, format }))
					expect(await written(drive, where)).toEqual(["next", "next"])
				})

				// Pasted at the front: the slide the links name is the first now, theirs the second.
				const links = async (): Promise<unknown[]> => {
					const saved = await drive.save()

					expect(saved.result).toMatchObject({ kind: "written" })
					expect((await drive.save()).result).toMatchObject({ kind: "unchanged" })

					const back = await open(saved.bytes as Uint8Array, format)
					const at = drive.session.deck.slides.indexOf(one)

					return boxes(back, back.session.deck.slides[at] as SlideRef).map(shape => {
						const action = linkOf(shape, where)

						return action?.kind === "slide"
							? back.session.deck.slides.indexOf(action.slide)
							: (action as { jump?: string }).jump
					})
				}
				const next = format === "odp" && where === "text" ? 1 : "next"

				// The delete turned the first box's own link into "next slide"; the pasted one's names the slide.
				const pasted = drive.session.deck.slides.indexOf(two)

				expect((await links())[1]).toBe(pasted)

				await drive.undo()
				expect((await links())[1]).toBe(next)

				await drive.redo()
				expect((await links())[1]).toBe(pasted)
			})
		}

		it("pasted text", async () => {
			const { drive, two, target, text } = await linkedDeck("text", false)

			await run(drive, { family: "slide", kind: "delete", slides: [two] })
			await run(drive, { family: "text", kind: "setText", target, body: text })

			expect(await written(drive, "text")).toEqual(["next"])
		})
	})
}

describe("shapes whose links go to a slide pasted back", () => {
	const next: Action = { kind: "internal", jump: "next" }
	const cutSlide = async (drive: Drive, slide: SlideRef): Promise<() => Promise<void>> => {
		const cut = await clip(drive.context, { kind: "slides", slides: [slide], cut: true })

		if (!cut.ok || cut.clip.kind !== "slides") throw new Error(JSON.stringify(cut))

		const held = cut.clip

		await run(drive, { family: "slide", kind: "delete", slides: [slide] })

		return async () => {
			const ops = pasteSlidesOps(held, drive.session.deck.slides, -1, true)

			if (typeof ops === "string") throw new Error(ops)

			for (const op of ops) await run(drive, op)
		}
	}

	for (const format of ["odp", "pptx"] as const) {
		for (const count of [1, 2]) {
			it(`${format}: ${String(count)} on a slide of nothing else, deleted, are out of the file`, async () => {
				const base = await open(file(format), format)
				const [first, second] = base.session.deck.slides as [SlideRef, SlideRef]

				if (count === 2)
					await run(base, {
						family: "shape",
						kind: "duplicate",
						slide: first,
						shapes: [(boxes(base, first)[0] as ShapeNode).id],
						dx: 360_000,
						dy: 0
					})

				for (const box of boxes(base, first))
					await run(base, {
						family: "shape",
						kind: "setAction",
						target: { slide: first, id: box.id },
						trigger: "click",
						action: { kind: "slide", slide: second }
					})

				const drive = await open((await base.save()).bytes as Uint8Array, format)
				const [one, two] = drive.session.deck.slides as [SlideRef, SlideRef]
				const pasteOne = await cutSlide(drive, one)
				const pasteTwo = await cutSlide(drive, two)

				await pasteOne()
				expect((await drive.save()).result).toMatchObject({ kind: "written" })
				await pasteTwo()
				await run(drive, { family: "shape", kind: "delete", slide: one, shapes: boxes(drive, one).map(box => box.id) })

				const saved = await drive.save()

				expect(saved.result).toMatchObject({ kind: "written" })

				const back = await open(saved.bytes as Uint8Array, format)

				expect(boxes(back, back.session.deck.slides[drive.session.deck.slides.indexOf(one)] as SlideRef)).toEqual([])
			})
		}

		it(`${format}: a pasted one, saved while the slide was cut, is edited once it is back`, async () => {
			const drive = await open(file(format), format)
			const [one, two, three] = drive.session.deck.slides as [SlideRef, SlideRef, SlideRef]
			const target = { slide: one, id: (boxes(drive, one)[0] as ShapeNode).id }

			await run(drive, { family: "shape", kind: "setAction", target, trigger: "click", action: { kind: "slide", slide: two } })

			const copied = await clip(drive.context, { kind: "shapes", slide: one, shapes: [target.id] })

			if (!copied.ok || copied.clip.kind !== "shapes") throw new Error(JSON.stringify(copied))

			const paste = await cutSlide(drive, two)

			await run(drive, pasteShapesOp(copied.clip, { slide: three, boxes: [], sameDeck: true, format }))
			expect((await drive.save()).result).toMatchObject({ kind: "written" })
			await paste()

			const pasted = boxes(drive, three)[1] as ShapeNode

			expect(pasted.actions?.click).toEqual({ kind: "slide", slide: two })
			await run(drive, { family: "text", kind: "setText", target: { slide: three, id: pasted.id }, body: said("Edited") })

			const saved = await drive.save()

			expect(saved.result).toMatchObject({ kind: "written" })

			const back = await open(saved.bytes as Uint8Array, format)
			const at = drive.session.deck.slides
			const read = boxes(back, back.session.deck.slides[at.indexOf(three)] as SlideRef)[1]

			expect(read?.actions?.click).toEqual({ kind: "slide", slide: back.session.deck.slides[at.indexOf(two)] })
			expect(read?.text?.paragraphs[0]?.runs).toMatchObject([{ text: "Edited" }])
		})

		for (const change of ["set", "turned to the next slide"] as const) {
			it(`${format}: a link ${change} on a slide, the slide then copied: the copy is edited and copied`, async () => {
				const drive = await open(file(format), format)
				const [one, two] = drive.session.deck.slides as [SlideRef, SlideRef]
				const target = { slide: one, id: (boxes(drive, one)[0] as ShapeNode).id }
				const action: Action = change === "set" ? { kind: "internal", jump: "first" } : { kind: "slide", slide: two }

				await run(drive, { family: "shape", kind: "setAction", target, trigger: "click", action })

				if (change !== "set") {
					expect((await drive.save()).result).toMatchObject({ kind: "written" })
					await run(drive, { family: "slide", kind: "delete", slides: [two] })
				}

				await run(drive, { family: "text", kind: "setText", target, body: said("Edited") })
				await run(drive, { family: "slide", kind: "duplicate", slide: one })

				const copy = drive.session.deck.slides[1] as SlideRef

				await run(drive, { family: "slide", kind: "duplicate", slide: copy })
				await run(drive, {
					family: "text",
					kind: "setText",
					target: { slide: copy, id: (boxes(drive, copy)[0] as ShapeNode).id },
					body: said("Again")
				})
				expect(boxes(drive, copy)[0]?.lock).toBeUndefined()

				const saved = await drive.save()

				expect(saved.result).toMatchObject({ kind: "written" })

				const back = await open(saved.bytes as Uint8Array, format)

				expect(
					back.session.deck.slides.slice(0, 3).map(ref => {
						const box = boxes(back, ref)[0]

						return [(box?.text?.paragraphs[0]?.runs[0] as { text?: string }).text, box?.actions?.click]
					})
				).toEqual(["Edited", "Again", "Edited"].map(said => [said, change === "set" ? action : next]))
			})
		}
	}

	it("odp: a shape with a link not saved yet, pasted on a slide not edited so far, is edited", async () => {
		const drive = await open(file("odp"), "odp")
		const [one, two, three] = drive.session.deck.slides as [SlideRef, SlideRef, SlideRef]
		const target = { slide: one, id: (boxes(drive, one)[0] as ShapeNode).id }

		await run(drive, { family: "shape", kind: "setAction", target, trigger: "click", action: { kind: "slide", slide: two } })

		const copied = await clip(drive.context, { kind: "shapes", slide: one, shapes: [target.id] })

		if (!copied.ok || copied.clip.kind !== "shapes") throw new Error(JSON.stringify(copied))

		await run(drive, pasteShapesOp(copied.clip, { slide: three, boxes: [], sameDeck: true, format: "odp" }))

		const pasted = boxes(drive, three)[1] as ShapeNode

		await run(drive, { family: "text", kind: "setText", target: { slide: three, id: pasted.id }, body: said("Edited") })
		expect((await drive.save()).result).toMatchObject({ kind: "written" })
	})

	it("odp: a slide named with a percent sign and a space is found by the links to it", async () => {
		const page = (name: string, shapes: string): string =>
			`<draw:page draw:name="${name}" draw:master-page-name="M">${shapes}</draw:page>`
		const drive = await driveSession(
			odpBytes({
				body:
					page("One", RECT) +
					page("50% off", RECT) +
					page("Three", RECT.replace("</draw:rect>", `${LISTENER.replace("#Two", "#50%25 off")}</draw:rect>`))
			})
		)
		const [, sale, three] = drive.session.deck.slides as [SlideRef, SlideRef, SlideRef]

		await run(drive, { family: "slide", kind: "delete", slides: [sale] })
		expect(boxes(drive, three)[0]?.actions?.click).toEqual(next)

		const back = await open((await drive.save()).bytes as Uint8Array, "odp")

		expect(boxes(back, back.session.deck.slides[1] as SlideRef)[0]?.actions?.click).toEqual(next)
	})
})

describe("odp: a link taken off a shape, a copy of it written while the slide the link went to is gone", () => {
	const saves = async (drive: Drive): Promise<Uint8Array> => {
		const saved = await drive.save()

		expect(saved.result.kind).not.toBe("refused")

		return saved.bytes ?? (drive.drive.files.get(drive.drive.current) as Uint8Array)
	}
	// Whether each box of a slide links anywhere, in the session and as the saved file reads.
	const has = (box: ShapeNode, where: "click" | "text"): boolean => linkOf(box, where) !== undefined
	const agree = async (drive: Drive, slide: SlideRef, where: "click" | "text"): Promise<void> => {
		const back = await open(await saves(drive), "odp")
		const at = drive.session.deck.slides.indexOf(slide)

		expect(boxes(back, back.session.deck.slides[at] as SlideRef).map(box => has(box, where))).toEqual(
			boxes(drive, slide).map(box => has(box, where))
		)
	}
	const page = (name: string, shape: string): string => `<draw:page draw:name="${name}" draw:master-page-name="M">${shape}</draw:page>`
	const unlink = (drive: Drive, slide: SlideRef, where: "click" | "text"): Promise<void> => {
		const target = { slide, id: (boxes(drive, slide)[0] as ShapeNode).id }

		return run(
			drive,
			where === "click"
				? { family: "shape", kind: "setAction", target, trigger: "click", action: undefined }
				: { family: "text", kind: "setText", target, body: said("Go") }
		)
	}
	const paste = async (drive: Drive, from: SlideRef, to: SlideRef): Promise<void> => {
		const copied = await clip(drive.context, { kind: "shapes", slide: from, shapes: [(boxes(drive, from)[0] as ShapeNode).id] })

		if (!copied.ok || copied.clip.kind !== "shapes") throw new Error(JSON.stringify(copied))

		await run(drive, pasteShapesOp(copied.clip, { slide: to, boxes: [], sameDeck: true, format: "odp" }))
	}
	const duplicate = (drive: Drive, slide: SlideRef): Promise<void> =>
		run(drive, { family: "shape", kind: "duplicate", slide, shapes: [(boxes(drive, slide)[0] as ShapeNode).id], dx: 360_000, dy: 0 })

	for (const where of ["click", "text"] as const) {
		const linked = HELD[where === "click" ? "a click" : "a text link"]?.markup ?? ""

		for (const place of ["duplicated", "pasted on another slide"] as const) {
			for (const moved of [false, true]) {
				it(`${where}, ${place}${moved ? ", the copy moved once the slide is back" : ""}`, async () => {
					const drive = await open(odpBytes({ body: page("One", linked) + page("Two", RECT) + page("Three", RECT) }), "odp")
					const [one, two, three] = drive.session.deck.slides as [SlideRef, SlideRef, SlideRef]
					const on = place === "duplicated" ? one : three

					await unlink(drive, one, where)
					await (place === "duplicated" ? duplicate(drive, one) : paste(drive, one, three))
					await run(drive, { family: "slide", kind: "delete", slides: [two] })
					await agree(drive, on, where)
					expect(await drive.undo()).toMatchObject({ ok: true })

					if (moved) {
						const copy = boxes(drive, on).at(-1) as ShapeNode

						await run(drive, {
							family: "shape",
							kind: "setXfrm",
							target: { slide: on, id: copy.id },
							xfrm: { ...(copy.xfrm as NonNullable<ShapeNode["xfrm"]>), x: 720_000 }
						})
					}

					await agree(drive, on, where)
					expect(boxes(drive, on).map(box => has(box, where))).toEqual([false, false])
				})
			}
		}
	}

	it("set in the session, saved and undone before the copy", async () => {
		for (const place of ["duplicated", "pasted"] as const) {
			const drive = await open(file("odp"), "odp")
			const [one, two, three] = drive.session.deck.slides as [SlideRef, SlideRef, SlideRef]
			const on = place === "duplicated" ? one : two

			await run(drive, {
				family: "shape",
				kind: "setAction",
				target: { slide: one, id: (boxes(drive, one)[0] as ShapeNode).id },
				trigger: "click",
				action: { kind: "slide", slide: three }
			})
			await saves(drive)
			await drive.undo()
			await (place === "duplicated" ? duplicate(drive, one) : paste(drive, one, two))
			await run(drive, { family: "slide", kind: "delete", slides: [three] })
			await agree(drive, on, "click")

			if (place === "duplicated") {
				await run(drive, {
					family: "text",
					kind: "setText",
					target: { slide: two, id: (boxes(drive, two)[0] as ShapeNode).id },
					body: said("Edited")
				})
				await agree(drive, on, "click")
				await drive.undo()
			}

			await drive.undo()
			await agree(drive, on, "click")
			expect(boxes(drive, on).map(box => has(box, "click"))).toEqual([false, false])
		}
	})

	it("a link to a page the file never had stays on the copy", async () => {
		const dead = RECT.replace("</draw:rect>", `${LISTENER.replace("#Two", "#Nowhere")}</draw:rect>`)
		const drive = await open(odpBytes({ body: page("One", dead) + page("Two", RECT) + page("Three", RECT) }), "odp")
		const [one, two] = drive.session.deck.slides as [SlideRef, SlideRef]

		await duplicate(drive, one)
		await run(drive, { family: "slide", kind: "delete", slides: [two] })

		const content = await contentOf(await saves(drive))

		expect(content.split('xlink:href="#Nowhere"')).toHaveLength(3)
	})
})

describe("pptx: a slide with a shape linked to the slide itself, copied", () => {
	for (const save of [false, true])
		it(`the link ${save ? "saved before" : "not saved yet"}`, async () => {
			const drive = await open(file("pptx"), "pptx")
			const [one] = drive.session.deck.slides as [SlideRef]
			const target = { slide: one, id: (boxes(drive, one)[0] as ShapeNode).id }

			await run(drive, { family: "shape", kind: "setAction", target, trigger: "click", action: { kind: "slide", slide: one } })

			if (save) expect((await drive.save()).result).toMatchObject({ kind: "written" })

			await run(drive, { family: "slide", kind: "duplicate", slide: one })

			const saved = await drive.save()

			expect(saved.result).toMatchObject({ kind: "written" })
			expect(drive.session.deck.slides).toHaveLength(4)

			const back = await open(saved.bytes as Uint8Array, "pptx")
			const slides = back.session.deck.slides

			expect(slides.slice(0, 2).map(ref => boxes(back, ref)[0]?.actions?.click)).toEqual([
				{ kind: "slide", slide: slides[0] },
				{ kind: "slide", slide: slides[0] }
			])
		})
})

describe("pptx: a link given in the session, its slide deleted, the shape edited and saved, then all undone", () => {
	for (const [where, edited] of [
		["shape", "text"],
		["shape", "fill"],
		["text", "text"],
		["text", "fill"]
	] as const)
		it(`leaves no link to a relationship the slide has not: on the ${where}, the ${edited} edited`, async () => {
			const drive = await open(file("pptx"), "pptx")
			const [one, two] = drive.session.deck.slides as [SlideRef, SlideRef]
			const box = (): ShapeNode => boxes(drive, one)[0] as ShapeNode
			const target = { slide: one, id: box().id }
			const action: Action = { kind: "slide", slide: two }

			await run(
				drive,
				where === "shape"
					? { family: "shape", kind: "setAction", target, trigger: "click", action }
					: { family: "text", kind: "setText", target, body: linked(box().text as TextBody, action) }
			)
			expect((await drive.save()).result).toMatchObject({ kind: "written" })
			await run(drive, { family: "slide", kind: "delete", slides: [two] })
			await run(
				drive,
				edited === "text"
					? { family: "text", kind: "setText", target, body: said("Other") }
					: { family: "shape", kind: "setProps", target, props: { fill: "none" } }
			)
			expect((await drive.save()).result).toMatchObject({ kind: "written" })

			for (let k = 0; k < 3; k++) expect((await drive.undo()).ok).toBe(true)

			const saved = await drive.save()
			const entries = await entriesOf(saved.bytes ?? new Uint8Array())
			const markup = decoded(entries.get("ppt/slides/slide1.xml"))
			const rels = decoded(entries.get("ppt/slides/_rels/slide1.xml.rels"))

			expect(saved.result).toMatchObject({ kind: "written" })
			for (const [, id = ""] of markup.matchAll(/ r:id="([^"]*)"/gu)) if (id !== "") expect(rels).toContain(`Id="${id}"`)
			expect(markup).not.toContain("hlinkClick")
		})
})

// Read from the markup the undo holds, such a link names no slide of the file the save starts from.
describe("pptx: a link given in the session, its own slide deleted and saved, then all undone", () => {
	for (const where of ["shape", "text"] as const)
		for (const to of ["its own slide", "a slide deleted with it"] as const)
			it(`goes from the file: on the ${where}, to ${to}`, async () => {
				const drive = await open(file("pptx"), "pptx")
				const [one, two] = drive.session.deck.slides as [SlideRef, SlideRef]
				const box = (): ShapeNode => boxes(drive, one)[0] as ShapeNode
				const target = { slide: one, id: box().id }
				const action: Action = { kind: "slide", slide: to === "its own slide" ? one : two }

				await run(
					drive,
					where === "shape"
						? { family: "shape", kind: "setAction", target, trigger: "click", action }
						: { family: "text", kind: "setText", target, body: linked(box().text as TextBody, action) }
				)
				expect((await drive.save()).result).toMatchObject({ kind: "written" })
				await run(drive, { family: "slide", kind: "delete", slides: to === "its own slide" ? [one] : [one, two] })
				expect((await drive.save()).result).toMatchObject({ kind: "written" })
				expect((await drive.undo()).ok).toBe(true)
				expect((await drive.undo()).ok).toBe(true)

				const saved = await drive.save()

				expect(saved.result).toMatchObject({ kind: "written" })
				expect(decoded((await entriesOf(saved.bytes ?? new Uint8Array())).get("ppt/slides/slide1.xml"))).not.toContain("hlinkClick")

				// Done again, the link is back.
				expect((await drive.redo()).ok).toBe(true)

				const redone = await drive.save()
				const reopened = await open(redone.bytes ?? new Uint8Array(), "pptx")
				const slides = reopened.session.deck.slides

				expect(redone.result).toMatchObject({ kind: "written" })
				expect(linkOf(boxes(reopened, slides[0] as SlideRef)[0], where === "shape" ? "click" : "text")).toEqual({
					kind: "slide",
					slide: slides[to === "its own slide" ? 0 : 1]
				})
			})
})

// An action the deck shows but never runs is written from its source alone: its undo holds that markup.
describe("pptx: a click that runs a macro or program or opens a file, replaced or taken off, saved and undone", () => {
	const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

	for (const [what, click, target] of [
		["macro", `<a:hlinkClick xmlns:r="${R}" r:id="" action="ppaction://macro?name=Run"/>`, undefined],
		["program", `<a:hlinkClick xmlns:r="${R}" r:id="rId7" action="ppaction://program"/>`, "file:///C:/tool.exe"],
		["file", `<a:hlinkClick xmlns:r="${R}" r:id="rId7" tooltip="Open"/>`, "file:///C:/notes.txt"]
	] as const)
		for (const to of ["a link", "nothing"] as const)
			it(`a ${what}, for ${to}`, async () => {
				const shapes = SP.replace(/<p:cNvPr id="2" name="Box"\/>/u, `<p:cNvPr id="2" name="Box">${click}</p:cNvPr>`)
				const drive = await open(
					buildPptx({
						slides: [
							{ shapes, ...(target === undefined ? {} : { rels: [["rId7", "hyperlink", target, "External"]] }) },
							{ shapes: SP }
						]
					}),
					"pptx"
				)
				const one = drive.session.deck.slides[0] as SlideRef
				const box = (): ShapeNode => boxes(drive, one)[0] as ShapeNode
				const written = async (): Promise<string> => {
					const { result, bytes } = await drive.save()

					expect(result).toMatchObject({ kind: "written" })

					const entries = await entriesOf(bytes ?? new Uint8Array())
					const markup = decoded(entries.get("ppt/slides/slide1.xml"))
					const id = / r:id="([^"]+)"/u.exec(markup)?.[1]
					const rels = decoded(entries.get("ppt/slides/_rels/slide1.xml.rels"))

					return `${/<a:hlinkClick[^>]*>/u.exec(markup)?.[0].replace(/ xmlns:r="[^"]*"| r:id="[^"]*"/gu, "") ?? "none"} ${
						id === undefined ? "" : (new RegExp(`Id="${id}"[^>]*Target="([^"]*)"`, "u").exec(rels)?.[1] ?? "missing")
					}`
				}
				const before = `${click.replace(/ xmlns:r="[^"]*"| r:id="[^"]*"/gu, "")} ${target ?? ""}`

				expect(box().actions?.click?.kind).toBe("refused")
				await run(drive, {
					family: "shape",
					kind: "setAction",
					target: { slide: one, id: box().id },
					trigger: "click",
					action: to === "nothing" ? undefined : { kind: "url", href: "https://example.org/" }
				})
				expect((await written()).split(" ").at(-1)).toBe(to === "nothing" ? "" : "https://example.org/")
				expect((await drive.undo()).ok).toBe(true)
				expect(box().actions?.click?.kind).toBe("refused")
				expect(await written()).toBe(before)
				await run(drive, { family: "shape", kind: "setAlt", target: { slide: one, id: box().id }, alt: { descr: "Box" } })
				expect(await written()).toBe(before)
			})
})
