import { describe, expect, it } from "vitest"
import { pasteShapesOp } from "../core/presentation/edit/clip"
import { odpOpRefusal } from "../core/presentation/edit/odpRefusal"
import type { DeckOp, PastedShape } from "../core/presentation/edit/ops"
import type {
	Action,
	ColorModel,
	Paragraph,
	Run,
	ShapeNode,
	ShapeRef,
	SlideNode,
	SlideRef,
	TextBody,
	Xfrm
} from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { review } from "../dom/presentation/engine/review"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text as decoded } from "./odpWriteFixtures"
import { buildPptx } from "./pptxFixtures"
import { editDeckOptions } from "./presentationEditFixtures"

// A command setting what an ODP save cannot write is refused when it is given, so the deck still saves: accepted, it would
// refuse every save from then on. PowerPoint decks hold each of them.

type Drive = Awaited<ReturnType<typeof driveSession>>
type Command = (deck: Deck) => DeckOp

const BOX =
	'<draw:custom-shape draw:name="Box" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="2cm"><text:p>Alpha</text:p><draw:enhanced-geometry draw:type="rectangle" svg:viewBox="0 0 21600 21600"/></draw:custom-shape>'
const TABLE =
	'<draw:frame draw:name="Table" svg:x="1cm" svg:y="6cm" svg:width="8cm" svg:height="2cm"><table:table><table:table-column/><table:table-row><table:table-cell><text:p>One</text:p></table:table-cell></table:table-row></table:table></draw:frame>'
const NOTES =
	'<presentation:notes><draw:frame presentation:class="notes" svg:x="2cm" svg:y="14cm" svg:width="17cm" svg:height="10cm"><draw:text-box><text:p>Note</text:p></draw:text-box></draw:frame></presentation:notes>'

class Deck {
	readonly drive: Drive
	readonly slide: SlideRef

	constructor(drive: Drive) {
		this.drive = drive
		this.slide = drive.session.deck.slides[0] as SlideRef
	}

	static async odp(box = BOX, automatic = "", tuning?: Parameters<typeof driveSession>[3]): Promise<Deck> {
		const body = `<draw:page draw:name="One" draw:master-page-name="M">${box}${TABLE}${NOTES}</draw:page>`

		return Deck.over(await driveSession(odpBytes({ body, automatic }), "odp", [], tuning))
	}

	static async pptx(): Promise<Deck> {
		return Deck.over(await driveSession(buildPptx(editDeckOptions()), "pptx"))
	}

	static async over(drive: Drive): Promise<Deck> {
		const deck = new Deck(drive)

		await review(drive.context, deck.slide)

		return deck
	}

	private get shapes(): readonly ShapeNode[] {
		return (this.drive.session.deck.nodes.get(this.slide) as SlideNode).shapes
	}

	// The first shape with text.
	get box(): ShapeNode {
		return this.shapes.find(shape => shape.kind === "sp" && (shape.text?.paragraphs[0]?.runs.length ?? 0) > 0) as ShapeNode
	}

	get target(): ShapeRef {
		return { slide: this.slide, id: this.box.id }
	}

	get table(): ShapeRef {
		return { slide: this.slide, id: this.shapes.find(shape => shape.frame?.kind === "table")?.id ?? 0 }
	}

	get cell(): TextBody {
		const frame = this.shapes.find(shape => shape.id === this.table.id)?.frame

		return (frame?.kind === "table" ? frame.table.rows[0]?.cells[0]?.text : undefined) as TextBody
	}
}

function edited(body: TextBody | undefined, edit: (body: TextBody) => void): TextBody {
	const copy = structuredClone(body) as TextBody

	edit(copy)

	return copy
}

const area = (bodyPr: TextBody["bodyPr"]) => (body: TextBody) => {
	Object.assign(body.bodyPr, bodyPr)
}
const paragraph = (pPr: Paragraph["pPr"]) => (body: TextBody) => {
	Object.assign((body.paragraphs[0] as Paragraph).pPr, pPr)
}
const aligned = (algn: "ctr" | "dist"): ((body: TextBody) => void) => paragraph({ algn })
const run = (rPr: object, characters?: string) => (body: TextBody) => {
	const first = body.paragraphs[0]?.runs[0] as { rPr: object; text: string }

	Object.assign(first.rPr, rPr)

	if (characters !== undefined) first.text = characters
}
const field = (type: string) => (body: TextBody) => {
	;(body.paragraphs[0] as { runs: Run[] }).runs.push({ kind: "fld", id: `{${type}}`, type, text: "1", rPr: {} })
}
const text =
	(edit: (body: TextBody) => void): Command =>
	deck => ({ family: "text", kind: "setText", target: deck.target, body: edited(deck.box.text, edit) })
const action =
	(trigger: "click" | "hover", value: Action | undefined): Command =>
	deck => ({ family: "shape", kind: "setAction", target: deck.target, trigger, action: value })
const inserted =
	(over: Partial<ShapeNode>): Command =>
	deck => ({
		family: "shape",
		kind: "insert",
		slide: deck.slide,
		shape: {
			id: 900,
			name: "New",
			hidden: false,
			kind: "sp",
			xfrm: { x: 0, y: 0, cx: 914_400, cy: 914_400, rot: 0, flipH: false, flipV: false },
			props: { geometry: { kind: "preset", preset: "rect", guides: [] } },
			...over
		}
	})
const filled =
	(color: ColorModel): Command =>
	deck => ({
		family: "table",
		kind: "setCellProps",
		target: deck.table,
		range: { row: 0, col: 0, rows: 1, cols: 1 },
		props: { fill: { kind: "solid", color } }
	})

// What a shape of any deck may be given; PowerPoint decks take each.
const SHAPE_COMMANDS: readonly (readonly [string, Command])[] = [
	["distributed text", text(aligned("dist"))],
	["words underlined", text(run({ u: "words" }))],
	["stacked text", text(area({ vertical: "wordArtVert" }))],
	["paragraph spacing in percent", text(paragraph({ spcBef: { pct: 50_000 } }))],
	["a bullet size in points", text(paragraph({ bullet: { kind: "char", char: "•" }, buSz: { pts: 1200 } }))],
	["a bullet in a theme colour", text(paragraph({ bullet: { kind: "char", char: "•" }, buClr: { kind: "scheme", slot: "accent1" } }))],
	["black circled numbers", text(paragraph({ bullet: { kind: "autoNum", scheme: "circleNumWdBlackPlain" } }))],
	["a field of an unknown type", text(field("foo"))],
	["a line end inside a run", text(run({}, "Al\npha"))],
	[
		"a stacked text area",
		deck => ({ family: "shape", kind: "setProps", target: deck.target, props: { bodyPr: { vertical: "wordArtVert" } } })
	],
	["a mouse-over action", action("hover", { kind: "internal", jump: "next" })],
	["a click that plays the object's own medium", action("click", { kind: "media" })],
	["a new shape with distributed text", deck => inserted({ text: edited(deck.box.text, aligned("dist")) })(deck)],
	["a new shape with a mouse-over action", inserted({ actions: { hover: { kind: "internal", jump: "next" } } })],
	["one of them in a batch", deck => ({ family: "batch", kind: "batch", ops: [text(aligned("ctr"))(deck), text(aligned("dist"))(deck)] })]
]

// What only a table, the notes or a deck with custom shows is given.
const OTHER_COMMANDS: readonly (readonly [string, Command])[] = [
	["a click that starts a custom show", action("click", { kind: "customShow", id: 0, returnAfter: false })],
	[
		"distributed text in a cell",
		deck => ({ family: "table", kind: "setCellText", target: deck.table, row: 0, col: 0, body: edited(deck.cell, aligned("dist")) })
	],
	[
		"distributed text in a cell open in the text editor",
		deck => ({
			family: "text",
			kind: "setText",
			target: { ...deck.table, cell: { row: 0, col: 0 } },
			body: edited(deck.cell, aligned("dist"))
		})
	],
	[
		"a cell's body turned",
		deck => ({
			family: "text",
			kind: "setText",
			target: { ...deck.table, cell: { row: 0, col: 0 } },
			body: edited(deck.cell, area({ vertical: "vert" }))
		})
	],
	[
		"stacked text in a cell",
		deck => ({
			family: "table",
			kind: "setCellProps",
			target: deck.table,
			range: { row: 0, col: 0, rows: 1, cols: 1 },
			props: { vert: "wordArtVert" }
		})
	],
	["a cell's fill in a theme colour", filled({ kind: "scheme", slot: "accent1" })],
	[
		"distributed notes",
		deck => ({
			family: "notes",
			kind: "setNotes",
			slide: deck.slide,
			body: { bodyPr: {}, paragraphs: [{ pPr: { algn: "dist" }, runs: [{ kind: "r", text: "Note", rPr: {} }] }] }
		})
	],
	[
		"a pasted shape with a mouse-over action",
		deck => {
			const op = inserted({ actions: { hover: { kind: "internal", jump: "next" } } })(deck) as { readonly shape: ShapeNode }

			return { family: "shape", kind: "paste", slide: deck.slide, shapes: [{ shape: op.shape }], dx: 0, dy: 0 }
		}
	]
]

describe("what an ODP file cannot hold", () => {
	it.each([...SHAPE_COMMANDS, ...OTHER_COMMANDS])("refuses %s when it is set, and the deck saves", async (_, command) => {
		const deck = await Deck.odp()

		expect(await deck.drive.command(command(deck))).toMatchObject({ ok: false, refusal: "unsupported" })
		expect((await deck.drive.command(text(aligned("ctr"))(deck))).ok).toBe(true)
		expect((await deck.drive.save()).result.kind).toBe("written")
	})

	it.each(SHAPE_COMMANDS)("leaves a PowerPoint deck %s", async (_, command) => {
		const deck = await Deck.pptx()

		expect(await deck.drive.command(command(deck))).toMatchObject({ ok: true })
		expect((await deck.drive.save()).result.kind).toBe("written")
	})

	it.each<readonly [string, Command]>([
		["text turned a quarter", text(area({ vertical: "vert" }))],
		["text turned the other way", text(area({ vertical: "vert270" }))],
		...["vert", "eaVert", "mongolianVert", "vert270"].map((vert): readonly [string, Command] => [
			`a cell's direction ${vert}`,
			deck => ({
				family: "table",
				kind: "setCellProps",
				target: deck.table,
				range: { row: 0, col: 0, rows: 1, cols: 1 },
				props: { vert }
			})
		]),
		["an underline", text(run({ u: "sng" }))],
		[
			"a coloured bullet",
			text(paragraph({ bullet: { kind: "char", char: "•" }, buClr: { kind: "srgb", rgb: "FF0000" }, buSz: { pct: 75_000 } }))
		],
		["a numbering", text(paragraph({ bullet: { kind: "autoNum", scheme: "arabicPeriod" } }))],
		["a slide number", text(field("slidenum"))],
		["a click action", action("click", { kind: "internal", jump: "next" })],
		["a mouse-over action taken off", action("hover", undefined)],
		["alt text", deck => ({ family: "shape", kind: "setAlt", target: deck.target, alt: { descr: "A box" } })],
		["a decorative object", deck => ({ family: "shape", kind: "setAlt", target: deck.target, alt: { decorative: true } })],
		["a cell's fill", filled({ kind: "srgb", rgb: "FF0000" })],
		["a cell's half transparent fill", filled({ kind: "srgb", rgb: "FF0000", mods: [{ name: "alpha", value: 50_000 }] })],
		["a new shape", deck => inserted({ text: edited(deck.box.text, aligned("ctr")) })(deck)]
	])("takes %s and saves it", async (_, command) => {
		const deck = await Deck.odp()

		expect(await deck.drive.command(command(deck))).toMatchObject({ ok: true })
		expect((await deck.drive.save()).result.kind).not.toBe("refused")
	})

	it("undoes and redoes an edit made before a refused one", async () => {
		const deck = await Deck.odp()

		expect((await deck.drive.command(text(aligned("ctr"))(deck))).ok).toBe(true)
		expect((await deck.drive.command(text(aligned("dist"))(deck))).ok).toBe(false)
		expect((await deck.drive.undo()).ok).toBe(true)
		expect((await deck.drive.redo()).ok).toBe(true)
		expect(deck.box.text?.paragraphs[0]?.pPr.algn).toBe("ctr")
		expect((await deck.drive.save()).result.kind).toBe("written")
	})
})

describe("a value a body already has", () => {
	it("stays through an edit of the rest, and does not let another in", async () => {
		const deck = await Deck.odp()
		const held = deck.box.text as TextBody

		run({ kern: 1200 })(held)

		expect(odpOpRefusal(deck.drive.session.deck, text(aligned("ctr"))(deck))).toBeUndefined()
		expect(odpOpRefusal(deck.drive.session.deck, text(aligned("dist"))(deck))).toMatchObject({ detail: "alignment dist" })
	})
})

describe("a shape of the file whose click runs a script, in a group not saved yet", () => {
	const SCRIPT =
		'<office:event-listeners><script:event-listener script:language="ooo:script" script:event-name="dom:click" xlink:href="vnd.sun.star.script:Standard.Module1.Main?language=Basic&amp;location=document" xlink:type="simple"/></office:event-listeners>'
	const at = (name: string, x: number): string =>
		`<draw:rect draw:name="${name}" svg:x="${String(x)}cm" svg:y="1cm" svg:width="2cm" svg:height="2cm">${SCRIPT}<text:p>${name}</text:p></draw:rect>`
	const page = (deck: Deck): SlideNode => deck.drive.session.deck.nodes.get(deck.slide) as SlideNode
	const groups = (deck: Deck): readonly ShapeNode[] => page(deck).shapes.filter(shape => shape.kind === "grpSp")
	const grouped = async (nested: boolean) => {
		const deck = await Deck.odp(at("Aaa", 1) + at("Bbb", 5) + at("Ccc", 9))
		const group = async (names: readonly string[]): Promise<void> => {
			const shapes = page(deck).shapes.flatMap(shape => (names.includes(shape.name) ? [shape.id] : []))

			expect(
				await deck.drive.command({ family: "shape", kind: "group", slide: deck.slide, shapes, name: names.join("") })
			).toMatchObject({
				ok: true
			})
		}

		await group(["Aaa", "Bbb"])
		if (nested) await group(["AaaBbb", "Ccc"])

		const copied = await clip(deck.drive.context, { kind: "shapes", slide: deck.slide, shapes: [groups(deck)[0]?.id ?? 0] })

		if (!copied.ok || copied.clip.kind !== "shapes") throw new Error(JSON.stringify(copied))

		const op = pasteShapesOp(copied.clip, { slide: deck.slide, boxes: [], sameDeck: true, format: "odp" })

		if (typeof op === "string") throw new Error(op)

		return { deck, op }
	}
	// The scripts the saved page has.
	const scripts = async (deck: Deck): Promise<number> => {
		const saved = await deck.drive.save()

		expect(saved.result).toMatchObject({ kind: "written" })

		return decoded((await entriesOf(saved.bytes as Uint8Array)).get("content.xml")).split("vnd.sun.star.script").length - 1
	}

	for (const nested of [false, true]) {
		const members = nested ? 3 : 2

		it(`${nested ? "a group in a group" : "a group"} is copied, pasted and saved, and once more after an undo and a redo`, async () => {
			const { deck, op } = await grouped(nested)

			expect(await deck.drive.command(op)).toMatchObject({ ok: true })
			expect(await scripts(deck)).toBe(3 + members)
			expect(await deck.drive.undo()).toMatchObject({ ok: true })
			expect(await scripts(deck)).toBe(3)
			expect(await deck.drive.redo()).toMatchObject({ ok: true })
			expect(await scripts(deck)).toBe(3 + members)
			expect((await deck.drive.save()).result.kind).toBe("unchanged")
		})

		it(`${nested ? "a group in a group" : "a group"} is cut, and pasted after a save`, async () => {
			const { deck, op } = await grouped(nested)

			expect(
				await deck.drive.command({ family: "shape", kind: "delete", slide: deck.slide, shapes: [groups(deck)[0]?.id ?? 0] })
			).toMatchObject({ ok: true })
			expect(await scripts(deck)).toBe(3 - members)
			expect(await deck.drive.command(op)).toMatchObject({ ok: true })
			expect(await scripts(deck)).toBe(3)
		})
	}

	it("one the copy holds no markup of is refused", async () => {
		const { deck, op } = await grouped(false)

		if (op.kind !== "paste") throw new Error(op.kind)

		const typed = ({ shape, members }: PastedShape): PastedShape => ({
			...(shape === undefined ? {} : { shape }),
			...(members === undefined ? {} : { members: members.map(typed) })
		})
		const shapes = op.shapes.map(typed)

		expect(await deck.drive.command({ ...op, shapes })).toMatchObject({ ok: false, refusal: "unsupported" })
	})
})

describe("a click action of the file no command sets", () => {
	const PROGRAM =
		'<office:event-listeners><presentation:event-listener script:event-name="dom:click" presentation:action="execute" xlink:href="/bin/a" xlink:type="simple"><presentation:sound xlink:href="a.wav"/></presentation:event-listener></office:event-listeners>'
	const SCRIPT =
		'<office:event-listeners><script:event-listener script:language="ooo:script" script:event-name="dom:click" xlink:href="vnd.sun.star.script:Standard.Module1.Main?language=Basic&amp;location=document" xlink:type="simple"/></office:event-listeners>'
	const MACRO =
		'<office:event-listeners xmlns:ev="http://www.w3.org/2001/xml-events"><script:event-listener script:language="StarBasic" script:event-name="ev:click" script:macro-name="Main"/></office:event-listeners>'
	const FILE = SCRIPT.replace("script:event-listener script:language", "presentation:event-listener script:language").replace(
		/xlink:href="[^"]*"/u,
		'presentation:action="show" xlink:href="../a.pdf"'
	)
	const VERB =
		'<office:event-listeners><presentation:event-listener script:event-name="dom:click" presentation:action="verb" presentation:verb="1"/></office:event-listeners>'
	const URL =
		'<office:event-listeners><presentation:event-listener script:event-name="dom:click" presentation:action="show" xlink:href="https://filen.io/" xlink:type="simple" xlink:show="embed" xlink:actuate="onRequest"/></office:event-listeners>'
	const rect = (name: string, x: number, listeners = ""): string =>
		`<draw:rect draw:name="${name}" svg:x="${String(x)}cm" svg:y="1cm" svg:width="2cm" svg:height="2cm">${listeners}<text:p>${name}</text:p></draw:rect>`
	const page = (deck: Deck): SlideNode => deck.drive.session.deck.nodes.get(deck.slide) as SlideNode
	const id = (deck: Deck, name: string): number => page(deck).shapes.find(shape => shape.name === name)?.id ?? 0
	const shapesOf = (shapes: readonly ShapeNode[]): readonly ShapeNode[] =>
		shapes.flatMap(shape => [shape, ...shapesOf(shape.children ?? [])])
	const saved = async (deck: Deck): Promise<Uint8Array> => {
		const { result, bytes } = await deck.drive.save()

		expect(result).toMatchObject({ kind: "written" })
		expect((await deck.drive.save()).result.kind).toBe("unchanged")

		return bytes as Uint8Array
	}
	const content = async (bytes: Uint8Array): Promise<string> => decoded((await entriesOf(bytes)).get("content.xml"))

	for (const [what, shape, kept] of [
		["a script", rect("Aaa", 1, SCRIPT), SCRIPT],
		["a macro, its event under a prefix of its own", rect("Aaa", 1, MACRO), 'script:event-name="ev:click" script:macro-name="Main"'],
		["a program and a sound", rect("Aaa", 1, PROGRAM), PROGRAM],
		["a file", rect("Aaa", 1, FILE), 'xlink:href="../a.pdf"'],
		["a file, linked around the shape", `<draw:a xlink:href="../a.pdf" xlink:type="simple">${rect("Aaa", 1)}</draw:a>`, "../a.pdf"]
	] as const) {
		it(`${what} is in the file again once another set in its place and saved is undone`, async () => {
			const deck = await Deck.odp(shape)
			const held = page(deck).shapes[0]?.actions

			expect(held?.click?.kind).toBe("refused")
			expect(await deck.drive.command(action("click", { kind: "internal", jump: "first" })(deck))).toMatchObject({ ok: true })
			expect(await content(await saved(deck))).not.toContain(kept)
			expect(await deck.drive.undo()).toMatchObject({ ok: true })

			const bytes = await saved(deck)

			expect(await content(bytes)).toContain(kept)

			const back = await Deck.over(await driveSession(bytes, "odp"))

			expect(page(back).shapes[0]?.actions).toEqual(held)

			expect(await deck.drive.redo()).toMatchObject({ ok: true })
			expect(await content(await saved(deck))).not.toContain(kept)
		})
	}

	for (const [what, shape, kept] of [
		["a script", rect("Aaa", 1, SCRIPT), SCRIPT],
		["a macro", rect("Aaa", 1, MACRO), 'script:event-name="ev:click" script:macro-name="Main"'],
		["a program and a sound", rect("Aaa", 1, PROGRAM), PROGRAM],
		["an object's verb", rect("Aaa", 1, VERB), VERB],
		["a link that says how it opens", rect("Aaa", 1, URL), URL],
		["a file, linked around the shape", `<draw:a xlink:href="../a.pdf" xlink:type="simple">${rect("Aaa", 1)}</draw:a>`, "../a.pdf"]
	] as const) {
		it.each([
			["removed", undefined],
			["replaced", { kind: "internal", jump: "first" }]
		] as const)(`${what} %s, that undone while its save uploads, is in the file again`, async (_how, value) => {
			for (const place of ["alone", "in a new group", "on a copied slide", "in a group made in between"] as const) {
				// (The edits made while the save uploads keep it from landing at once.)
				const deck = await Deck.odp(shape + rect("Bbb", 5), "", { commitWaitMs: 20 })
				const { drive } = deck
				const copies = place === "on a copied slide" ? 2 : 1
				const run = async (op: DeckOp): Promise<void> => {
					expect(await drive.command(op)).toMatchObject({ ok: true })
				}
				const group = (): Promise<void> =>
					run({ family: "shape", kind: "group", slide: deck.slide, shapes: [id(deck, "Aaa"), id(deck, "Bbb")], name: "G" })

				if (place === "in a new group") await group()
				if (place === "on a copied slide") await run({ family: "slide", kind: "duplicate", slide: deck.slide })

				const slide = drive.session.deck.slides[copies - 1] as SlideRef
				const { shapes } = drive.session.deck.nodes.get(slide) as SlideNode

				await run({
					family: "shape",
					kind: "setAction",
					target: { slide, id: shapesOf(shapes).find(({ name }) => name === "Aaa")?.id ?? 0 },
					trigger: "click",
					action: value
				})

				const begun = await drive.begin()

				expect(begun.result).toMatchObject({ kind: "written" })
				expect(await drive.undo()).toMatchObject({ ok: true })
				if (place === "in a group made in between") await group()
				await begun.commit()
				expect((await content(await saved(deck))).split(kept)).toHaveLength(copies + 1)

				const { xfrm } = page(deck).shapes.find(({ id }) => id === deck.table.id) as ShapeNode

				await run({ family: "shape", kind: "setXfrm", target: deck.table, xfrm: { ...(xfrm as Xfrm), x: 72_000 } })
				expect((await content(await saved(deck))).split(kept)).toHaveLength(copies + 1)
			}
		})
	}

	it("a file, linked around the shape, is in the file again once the shape's delete is saved and undone", async () => {
		const deck = await Deck.odp(`<draw:a xlink:href="../a.pdf" xlink:type="simple">${rect("Aaa", 1)}</draw:a>${rect("Bbb", 5)}`)
		const held = page(deck).shapes[0]?.actions

		expect(await deck.drive.command({ family: "shape", kind: "delete", slide: deck.slide, shapes: [id(deck, "Aaa")] })).toMatchObject({
			ok: true
		})
		expect(await content(await saved(deck))).not.toContain("../a.pdf")
		expect(await deck.drive.undo()).toMatchObject({ ok: true })

		const back = await Deck.over(await driveSession(await saved(deck), "odp"))

		expect(page(back).shapes[0]?.actions).toEqual(held)
	})

	it("a script stays through a group made in the session, grouped again, saved and undone", async () => {
		const deck = await Deck.odp(rect("Aaa", 1, SCRIPT) + rect("Bbb", 5, SCRIPT) + rect("Ccc", 9))
		const group = async (...names: string[]): Promise<void> => {
			expect(
				await deck.drive.command({
					family: "shape",
					kind: "group",
					slide: deck.slide,
					shapes: names.map(name => id(deck, name)),
					name: names.join("")
				})
			).toMatchObject({ ok: true })
		}

		await group("Aaa", "Bbb")
		await group("AaaBbb", "Ccc")

		for (const next of [undefined, () => deck.drive.undo(), () => deck.drive.undo()]) {
			if (next !== undefined) expect(await next()).toMatchObject({ ok: true })

			expect((await content(await saved(deck))).split(SCRIPT)).toHaveLength(3)
		}
	})
})
