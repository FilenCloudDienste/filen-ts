import { describe, expect, it } from "vitest"
import { effectPreset } from "../core/anim/presets/effects/index"
import {
	addEffectsOp,
	effectTimingOp,
	slideEffects,
	type EffectRow,
	type EffectTargetShape
} from "../core/presentation/edit/commands/timing"
import { insertEquationOp, insertShapeOp } from "../core/presentation/edit/commands/insert"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { Paragraph, ShapeNode, SlideNode, SlideRef, SourceRef, TextBody } from "../core/presentation/model"
import type { OdpParts } from "../core/odp/read/document"
import { odpWriteSource } from "../core/odp/write/source"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text } from "./odpWriteFixtures"

// Markup an undo or a copy holds, written with ids the page's timing and connectors name: a shape put back after a save
// is given the id its effects and glued connectors name it by, one that has an id keeps it (another's when the page or
// document gave its id away since), and no other shape of the page takes it.

type Drive = Awaited<ReturnType<typeof driveSession>>

const rect = (name: string, x: number, id?: string): string =>
	`<draw:rect draw:name="${name}"${id === undefined ? "" : ` xml:id="${id}" draw:id="${id}"`} svg:x="${String(x)}cm" svg:y="1cm" svg:width="2cm" svg:height="2cm"><text:p>${name} one</text:p><text:p>${name} two</text:p></draw:rect>`
const LINE =
	'<draw:connector draw:name="Line" draw:type="line" svg:x1="1cm" svg:y1="9cm" svg:x2="5cm" svg:y2="9cm"><text:p/></draw:connector>'
const page = (name: string, shapes: string): string => `<draw:page draw:name="${name}" draw:master-page-name="M">${shapes}</draw:page>`

const PLAIN = odpBytes({
	body:
		page("One", `${rect("Aaa", 1)}${rect("Box", 4)}<draw:g draw:name="Group">${rect("In", 7)}${rect("By", 10)}</draw:g>${LINE}`) +
		page("Two", rect("Far", 1))
})

function find(shapes: readonly ShapeNode[], test: (shape: ShapeNode) => boolean): ShapeNode | undefined {
	for (const shape of shapes) {
		const found = test(shape) ? shape : find(shape.children ?? [], test)

		if (found !== undefined) return found
	}

	return undefined
}

class Deck {
	readonly drive: Drive
	content = ""
	bytes: Uint8Array = new Uint8Array(0)

	constructor(drive: Drive) {
		this.drive = drive
	}

	static async open(bytes: Uint8Array): Promise<Deck> {
		const drive = await driveSession(bytes)

		await odpParts(drive.session.deck)?.parseAll()

		return new Deck(drive)
	}

	ref(at = 0): SlideRef {
		return this.drive.session.deck.slides[at] as SlideRef
	}

	slide(at = 0): SlideNode {
		return this.drive.session.deck.nodes.get(this.ref(at)) as SlideNode
	}

	shape(name: string, at = 0): ShapeNode {
		const found = find(this.slide(at).shapes, shape => shape.name === name)

		if (found === undefined) throw new Error(`no ${name}`)

		return found
	}

	async run(op: DeckOp | undefined): Promise<void> {
		if (op === undefined) throw new Error("no op")

		expect(await this.drive.command(op)).toMatchObject({ ok: true })
	}

	async effect(name: string, at = 0, target: Partial<EffectTargetShape> = {}): Promise<void> {
		const effects = slideEffects(this.slide(at).timing)

		await this.run(
			addEffectsOp(this.ref(at), effects.kind === "effects" ? effects.rows : [], [{ id: this.shape(name, at).id, ...target }], {
				preset: effectPreset("entr", 10) as never,
				aspect: 4 / 3,
				...(target.paragraphs === undefined ? {} : { byParagraph: true })
			})
		)
	}

	remove(name: string, at = 0): Promise<void> {
		return this.run({ family: "shape", kind: "delete", slide: this.ref(at), shapes: [this.shape(name, at).id] })
	}

	removePage(at = 0): Promise<void> {
		return this.run({ family: "slide", kind: "delete", slides: [this.ref(at)] })
	}

	// Glues the line's end to a shape; no shape: lets it go.
	glue(name?: string, at = 0): Promise<void> {
		return this.run({
			family: "shape",
			kind: "setConnection",
			target: { slide: this.ref(at), id: this.shape("Line", at).id },
			connection: name === undefined ? undefined : { end: { id: this.shape(name, at).id, idx: 0 } }
		})
	}

	group(names: readonly string[]): Promise<void> {
		return this.run({
			family: "shape",
			kind: "group",
			slide: this.ref(),
			shapes: names.map(name => this.shape(name).id),
			name: "Made"
		})
	}

	ungroup(name: string): Promise<void> {
		return this.run({ family: "shape", kind: "ungroup", slide: this.ref(), group: this.shape(name).id })
	}

	// Gives a shape's text one more paragraph.
	extend(name: string): Promise<void> {
		const shape = this.shape(name)
		const text = shape.text as TextBody

		return this.run({
			family: "text",
			kind: "setText",
			target: { slide: this.ref(), id: shape.id },
			body: { ...text, paragraphs: [...text.paragraphs, { pPr: {}, runs: [{ kind: "r", text: "new", rPr: {} }] }] }
		})
	}

	// Duplicates a shape; the copy.
	async copy(name: string): Promise<ShapeNode> {
		await this.run({ family: "shape", kind: "duplicate", slide: this.ref(), shapes: [this.shape(name).id], dx: 360_000, dy: 0 })

		return this.slide().shapes.at(-1) as ShapeNode
	}

	rename(shape: ShapeNode, name: string): Promise<void> {
		return this.run({ family: "shape", kind: "setName", target: { slide: this.ref(), id: shape.id }, name })
	}

	paint(name: string, at = 0): Promise<void> {
		return this.run({
			family: "shape",
			kind: "setProps",
			target: { slide: this.ref(at), id: this.shape(name, at).id },
			props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } }
		})
	}

	// Links a shape to a slide; no slide: takes its link away.
	link(name: string, to?: SlideRef): Promise<void> {
		return this.run({
			family: "shape",
			kind: "setAction",
			target: { slide: this.ref(), id: this.shape(name).id },
			trigger: "click",
			action: to === undefined ? undefined : { kind: "slide", slide: to }
		})
	}

	// Runs `edit` while a save of the deck uploads.
	async uploading(edit: () => Promise<void>): Promise<void> {
		const release = this.drive.drive.hold()
		const begun = this.drive.begin()

		await expect.poll(() => this.drive.drive.received).toBeGreaterThan(0)
		await edit()
		release()
		await (await begun).commit()
	}

	async undo(times = 1): Promise<void> {
		for (let k = 0; k < times; k++) expect(await this.drive.undo()).toMatchObject({ ok: true })
	}

	// Saves, and expects every id once in the document, every id named one a shape or paragraph has, and nothing left to
	// write.
	async save(): Promise<void> {
		const saved = await this.drive.save()

		expect(saved.result).toMatchObject({ kind: "written" })
		this.bytes = saved.bytes as Uint8Array
		this.content = text((await entriesOf(this.bytes)).get("content.xml"))

		const ids = [...this.content.matchAll(/<[^>]*\sxml:id="([^"]*)"/gu)].map(match => match[1] ?? "")
		const named = [...this.content.matchAll(/(?:targetElement|start-shape|end-shape)="([^"]*)"/gu)].map(match => match[1] ?? "")

		expect(ids.filter((id, at) => ids.indexOf(id) !== at)).toEqual([])
		expect(named.filter(id => !ids.includes(id))).toEqual([])
		expect((await this.drive.save()).result.kind).toBe("unchanged")
	}

	// What each effect of the saved page animates (its shape's name and paragraph), as the file reads back.
	async animated(at = 0): Promise<string[]> {
		const back = await Deck.open(this.bytes)
		const effects = slideEffects(back.slide(at).timing)

		return effects.kind !== "effects"
			? [effects.kind]
			: effects.rows.map(row => {
					const name = find(back.slide(at).shapes, shape => shape.id === row.shape)?.name ?? "nothing"

					return row.paragraph === undefined ? name : `${name} ${String(row.paragraph)}`
				})
	}

	// The shape the saved line's end is glued to, as the file reads back.
	async glued(at = 0): Promise<string | undefined> {
		const back = await Deck.open(this.bytes)
		const id = back.shape("Line", at).connection?.end?.id

		return id === undefined ? undefined : find(back.slide(at).shapes, shape => shape.id === id)?.name
	}
}

describe("an ODP shape put back after a save, named by an effect", () => {
	for (const [name, gone] of [
		["Box", "Box"],
		["In", "In"],
		["In", "Group"]
	] as const) {
		it(`an effect on ${name}, then ${gone} deleted: the undo saves the effect with its shape`, async () => {
			const deck = await Deck.open(PLAIN)

			await deck.effect(name)
			await deck.remove(gone)
			await deck.save()
			await deck.undo()
			await deck.save()

			expect(await deck.animated()).toEqual([name])
		})

		it(`${gone} deleted, saved and put back, then an effect added to ${name}`, async () => {
			const deck = await Deck.open(PLAIN)

			await deck.remove(gone)
			await deck.save()
			await deck.undo()
			await deck.effect(name)
			await deck.save()

			expect(await deck.animated()).toEqual([name])
		})
	}

	it("an effect by paragraph: the undo saves each paragraph's", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.effect("Box", 0, { paragraphs: 2 })
		await deck.remove("Box")
		await deck.save()
		await deck.undo()
		await deck.save()

		expect(await deck.animated()).toEqual(["Box 0", "Box 1"])
	})

	it("a shape and then its slide deleted, a save after each: the two undone give the effect back to its shape", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.effect("Box")
		await deck.remove("Box")
		await deck.save()
		await deck.removePage()
		await deck.save()
		await deck.undo(2)
		await deck.save()

		expect(await deck.animated()).toEqual(["Box"])
	})

	it("a slide whose shape the file names by an id of its own: an effect saved, the slide deleted and put back", async () => {
		const deck = await Deck.open(odpBytes({ body: page("One", rect("Aaa", 1) + rect("Box", 4, "own")) + page("Two", rect("Far", 1)) }))

		await deck.effect("Box")
		await deck.save()
		await deck.removePage()
		await deck.save()
		await deck.undo()
		await deck.save()

		expect(deck.content).toContain('smil:targetElement="own"')
		expect(await deck.animated()).toEqual(["Box"])
	})

	it("two slides animating a shape of the same number: the second deleted and put back", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.run({ family: "slide", kind: "duplicate", slide: deck.ref() })
		await deck.effect("Box")
		await deck.effect("Box", 1)
		await deck.save()
		await deck.removePage(1)
		await deck.save()
		await deck.undo()
		await deck.save()

		expect([await deck.animated(0), await deck.animated(1)]).toEqual([["Box"], ["Box"]])
	})
})

describe("ODP effects named by what the page has now", () => {
	it("a copy of a slide animated by paragraph, deleted and put back: its effects are its own", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.effect("Box", 0, { paragraphs: 2 })
		await deck.run({ family: "slide", kind: "duplicate", slide: deck.ref() })
		await deck.save()
		await deck.removePage(1)
		await deck.save()
		await deck.undo()
		await deck.save()

		expect([await deck.animated(0), await deck.animated(1)]).toEqual([
			["Box 0", "Box 1"],
			["Box 0", "Box 1"]
		])
	})

	describe("a body the file animates by paragraph, edited, saved and undone", () => {
		const edit = (deck: Deck, said: string): Promise<void> => {
			const box = deck.shape("Box")
			const body = box.text as TextBody
			const [first, ...rest] = body.paragraphs as [Paragraph, ...Paragraph[]]

			return deck.run({
				family: "text",
				kind: "setText",
				target: { slide: deck.ref(), id: box.id },
				body: { ...body, paragraphs: [{ ...first, runs: [{ kind: "r", text: said, rPr: {} }] }, ...rest] }
			})
		}
		const cases: Readonly<Record<string, (deck: Deck) => Promise<void>>> = {
			"its slide deleted, saved and put back": async deck => {
				await deck.undo()
				await deck.removePage()
				await deck.save()
				await deck.undo()
			},
			"then edited again": async deck => {
				await deck.undo()
				await edit(deck, "Again")
			},
			"with an edit made after the save, both redone": async deck => {
				await edit(deck, "Again")
				await deck.undo(2)
				expect(await deck.drive.redo()).toMatchObject({ ok: true })
				expect(await deck.drive.redo()).toMatchObject({ ok: true })
			}
		}

		it.each(Object.entries(cases))("%s: the effects are kept", async (_, after) => {
			const made = await Deck.open(PLAIN)

			await made.effect("Box", 0, { paragraphs: 2 })
			await made.save()

			const deck = await Deck.open(made.bytes)

			await edit(deck, "Edited")
			await deck.save()
			await after(deck)
			await deck.save()

			expect(await deck.animated()).toEqual(["Box 0", "Box 1"])
		})
	})

	it("an animated group taken apart: no other shape takes its effect", async () => {
		const at = page(
			"One",
			`${rect("Aaa", 1)}<draw:g draw:name="Group">${rect("In", 7)}${rect("By", 10)}</draw:g>${rect("Box", 4, "own")}`
		)
		const id = (await Deck.open(odpBytes({ body: at }))).shape("Group").id
		const deck = await Deck.open(odpBytes({ body: at.replaceAll('"own"', `"id${String(id)}"`) }))

		await deck.effect("Group")
		await deck.ungroup("Group")

		const saved = await deck.drive.save()

		expect(saved.result).toMatchObject({ kind: "written" })
		deck.bytes = saved.bytes as Uint8Array
		expect(await deck.animated()).not.toContain("Box")
	})

	for (const paragraphs of [undefined, 2] as const) {
		it(`effects of the file ${paragraphs === undefined ? "on a shape" : "by paragraph"}: a group of it made and taken apart, saved and undone`, async () => {
			const made = await Deck.open(PLAIN)

			await made.effect("Box", 0, paragraphs === undefined ? {} : { paragraphs })
			await made.save()

			const deck = await Deck.open(made.bytes)

			await deck.group(["Box", "Aaa"])
			await deck.ungroup("Made")
			await deck.ungroup("Group")
			await deck.save()
			await deck.undo(2)
			await deck.save()

			expect(await deck.animated()).toEqual(paragraphs === undefined ? ["Box"] : ["Box 0", "Box 1"])
		})
	}

	it("two animated shapes deleted, a save after each: the two undone give each its effect", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.effect("Aaa")
		await deck.effect("Box")
		await deck.remove("Aaa")
		await deck.save()
		await deck.remove("Box")
		await deck.save()
		await deck.undo(2)
		await deck.save()

		expect(await deck.animated()).toEqual(["Aaa", "Box"])
	})

	it("a shape given a second effect after a save, deleted, saved and put back: both are written", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.effect("Aaa")
		await deck.save()
		await deck.effect("Aaa")
		await deck.remove("Aaa")
		await deck.save()
		await deck.undo()
		await deck.save()

		expect(await deck.animated()).toEqual(["Aaa", "Aaa"])
	})
})

describe("an ODP shape put back after a save, glued to a connector", () => {
	it("glued in the session: the undo saves the glue", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.glue("Box")
		await deck.remove("Box")
		await deck.save()
		await deck.undo()
		await deck.save()

		expect(await deck.glued()).toBe("Box")
	})

	it("glued in the file: the undo saves the glue by the shape's own id", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.glue("Box")
		await deck.save()

		const reopened = await Deck.open(
			odpBytes({
				body: deck.content
					.slice(deck.content.indexOf("<draw:page"), deck.content.indexOf("</office:presentation>"))
					.replaceAll(/"id\d+"/gu, '"box9"')
			})
		)

		expect(reopened.shape("Line").connection?.end).toBeDefined()
		await reopened.remove("Box")
		await reopened.save()
		await reopened.undo()
		await reopened.save()

		expect(reopened.content).toContain('draw:end-shape="box9"')
		expect(await reopened.glued()).toBe("Box")
	})
})

describe("an ODP connector and the shape it is glued to written apart", () => {
	it("the shape given another fill, saved and undone: the glue names the id it has now", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.glue("Aaa")
		await deck.paint("Aaa")
		await deck.save()
		await deck.undo()
		await deck.save()

		expect(await deck.glued()).toBe("Aaa")
	})

	it("the shape deleted while a save uploads and put back", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.glue("Box")
		await deck.uploading(() => deck.remove("Box"))
		await deck.undo()
		await deck.paint("Aaa")
		await deck.save()

		expect(await deck.glued()).toBe("Box")
	})

	it("the shape deleted from a copy of the slide while a save uploads and put back", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.glue("Box")
		await deck.run({ family: "slide", kind: "duplicate", slide: deck.ref() })
		await deck.uploading(() => deck.remove("Box", 1))
		await deck.undo()
		await deck.paint("Aaa", 1)
		await deck.save()

		expect([await deck.glued(0), await deck.glued(1)]).toEqual(["Box", "Box"])
	})

	const NEW: Readonly<Record<string, (deck: Deck) => DeckOp>> = {
		"a shape": deck => insertShapeOp(deck.drive.session.deck, deck.ref(), "rect", 0),
		"an equation": deck =>
			insertEquationOp(deck.drive.session.deck, deck.ref(), 0, {
				kind: "math",
				omml: '<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:r><m:t>x</m:t></m:r></m:oMath>',
				text: "x",
				rPr: {}
			})
	}

	for (const [what, insert] of Object.entries(NEW))
		for (const when of ["after the save", "while it uploads"])
			it(`${what} made in the session, another shape edited ${when}: the connector stays glued to it`, async () => {
				const deck = await Deck.open(PLAIN)

				await deck.run(insert(deck))
				await deck.rename(deck.slide().shapes.at(-1) as ShapeNode, "Made")
				await deck.glue("Made")

				if (when === "after the save") {
					await deck.save()
					await deck.paint("Aaa")
				} else await deck.uploading(() => deck.paint("Aaa"))

				await deck.save()

				expect(await deck.glued()).toBe("Made")

				await deck.paint("Box")
				await deck.save()

				expect(await deck.glued()).toBe("Made")
			})

	it("a group's member recoloured, saved and undone, then the group taken apart", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.glue("In")
		await deck.paint("In")
		await deck.save()
		await deck.undo()
		await deck.ungroup("Group")
		await deck.save()

		expect(await deck.glued()).toBe("In")
	})

	it("both in a group, the shape given another fill, saved and undone", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.glue("Aaa")
		await deck.group(["Aaa", "Line"])
		await deck.save()
		await deck.paint("Aaa")
		await deck.save()
		await deck.undo()
		await deck.save()

		expect(await deck.glued()).toBe("Aaa")
	})

	for (const [what, letGo] of [
		["the shape deleted", (deck: Deck) => deck.remove("Box")],
		["the connector let go", (deck: Deck) => deck.glue()]
	] as const) {
		it(`the slide put back after a save, then ${what}: the connector is glued to nothing`, async () => {
			const deck = await Deck.open(PLAIN)

			await deck.glue("Box")
			await deck.save()
			await deck.removePage()
			await deck.save()
			await deck.undo()
			await letGo(deck)
			await deck.save()

			expect(deck.content).not.toContain("draw:end-")
			expect(await deck.glued()).toBeUndefined()
		})

		it(`the connector put back after a save, then ${what}: it is glued to nothing`, async () => {
			const deck = await Deck.open(PLAIN)

			await deck.glue("Box")
			await deck.save()
			await deck.remove("Line")
			await deck.save()
			await deck.undo()
			await letGo(deck)
			await deck.save()

			expect(deck.content).not.toContain("draw:end-")
			expect(await deck.glued()).toBeUndefined()
		})
	}

	it("the connector put back after a save: it is glued as it was", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.glue("Box")
		await deck.save()

		const before = deck.content

		await deck.remove("Line")
		await deck.save()
		await deck.undo()
		await deck.save()

		expect(deck.content).toBe(before)
	})
})

describe("an ODP slide put back after a save, with a shape its markup links to the slide itself", () => {
	const NAMED = '"#One"'

	for (const name of ["Aaa", "In"]) {
		it(`${name}: a link taken away before the delete stays away`, async () => {
			const deck = await Deck.open(PLAIN)

			await deck.link(name, deck.ref())
			await deck.save()
			expect(deck.content).toContain(NAMED)
			await deck.link(name)
			await deck.removePage()
			await deck.save()
			await deck.undo()
			await deck.save()

			expect(deck.content).not.toContain(NAMED)
		})

		it(`${name}: a link undone after a save stays away`, async () => {
			const deck = await Deck.open(PLAIN)

			await deck.link(name, deck.ref())
			await deck.save()
			await deck.removePage()
			await deck.save()
			await deck.undo(2)
			await deck.save()

			expect(deck.content).not.toContain(NAMED)
		})

		it(`${name}: a link sent to another slide before the delete goes there`, async () => {
			const deck = await Deck.open(PLAIN)

			await deck.link(name, deck.ref())
			await deck.save()
			await deck.link(name, deck.ref(1))
			await deck.removePage()
			await deck.save()
			await deck.undo()
			await deck.save()

			expect(deck.content).not.toContain(NAMED)
			expect(deck.content).toContain('"#Two"')
		})
	}

	it("a link kept: the slide is written as it was", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.link("Aaa", deck.ref())
		await deck.save()

		const before = deck.content

		await deck.removePage()
		await deck.save()
		await deck.undo()
		await deck.save()

		expect(deck.content).toBe(before)
	})
})

describe("ODP shapes put into a new group with what names them", () => {
	it("an effect", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.effect("Aaa")
		await deck.group(["Aaa", "Box"])
		await deck.save()

		expect(await deck.animated()).toEqual(["Aaa"])
	})

	it("an effect by paragraph", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.effect("Aaa", 0, { paragraphs: 2 })
		await deck.group(["Aaa", "Box"])
		await deck.save()

		expect(await deck.animated()).toEqual(["Aaa 0", "Aaa 1"])
	})

	it("an effect on a member of a group put into another", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.effect("In")
		await deck.group(["Group", "Box"])
		await deck.save()

		expect(await deck.animated()).toEqual(["In"])
	})

	it("a glued connector", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.glue("Aaa")
		await deck.group(["Aaa", "Box"])
		await deck.save()

		expect(await deck.glued()).toBe("Aaa")
	})
})

describe("ids of held ODP markup another element was given since", () => {
	// Box's id is the one a save gives Aaa (its model id).
	const taken = async (body: (id: string) => string): Promise<Deck> => {
		const id = (await Deck.open(odpBytes({ body: body("other") }))).shape("Aaa").id

		return Deck.open(odpBytes({ body: body(`id${String(id)}`) }))
	}

	it("on the same page: the shape put back takes another, its effect with it", async () => {
		const deck = await taken(id => page("One", rect("Aaa", 1) + rect("Box", 4, id)))

		await deck.effect("Box")
		await deck.remove("Box")
		await deck.save()
		await deck.effect("Aaa")
		await deck.save()
		await deck.undo(2)
		await deck.save()

		expect(await deck.animated()).toEqual(["Box"])
	})

	it("on the same page: the shape put back takes another, the effect a click on it starts with it", async () => {
		const deck = await taken(id => page("One", rect("Aaa", 1) + rect("Box", 4, id) + rect("Zzz", 7)))
		const effects = (from: Deck): readonly EffectRow[] => {
			const found = slideEffects(from.slide().timing)

			return found.kind === "effects" ? found.rows : []
		}

		await deck.effect("Zzz")
		await deck.run(
			effectTimingOp(
				deck.ref(),
				effects(deck).map(row => row.id),
				{ trigger: { kind: "shapeClick", shape: deck.shape("Box").id } }
			)
		)
		await deck.save()
		await deck.remove("Box")
		await deck.save()
		await deck.effect("Aaa")
		await deck.save()
		await deck.undo(2)
		await deck.save()

		const back = await Deck.open(deck.bytes)

		expect(effects(back).map(row => [row.shape, row.trigger])).toEqual([[back.shape("Zzz").id, back.shape("Box").id]])
	})

	it("on another page: the shape put back takes another, its effect with it", async () => {
		const deck = await taken(id => page("Two", rect("Aaa", 1)) + page("One", rect("Zzz", 1) + rect("Box", 4, id)))

		await deck.effect("Box", 1)
		await deck.remove("Box", 1)
		await deck.save()
		await deck.effect("Aaa")
		await deck.save()
		await deck.undo(2)
		await deck.save()

		expect(await deck.animated(1)).toEqual(["Box"])
	})

	it("on another page: the slide put back takes others, its effects with them", async () => {
		const deck = await taken(id => page("Two", rect("Aaa", 1)) + page("One", rect("Zzz", 1) + rect("Box", 4, id)))

		await deck.effect("Box", 1)
		await deck.save()
		await deck.removePage(1)
		await deck.save()
		await deck.effect("Aaa")
		await deck.save()
		await deck.undo(2)
		await deck.save()

		expect(await deck.animated(1)).toEqual(["Box"])
	})

	it("a copy of an animated shape on its page: it has an id of its own", async () => {
		const deck = await Deck.open(odpBytes({ body: page("One", rect("Box", 4, "own") + rect("Zzz", 1)) }))

		await deck.effect("Box")
		await deck.run({ family: "shape", kind: "duplicate", slide: deck.ref(), shapes: [deck.shape("Box").id], dx: 360_000, dy: 0 })
		await deck.save()

		expect(deck.content).toContain('draw:name="Box" xml:id="own"')
		expect(await deck.animated()).toEqual(["Box"])
	})

	for (const order of ["before", "after"] as const) {
		it(`a copy of a shape given text ${order} its effects by paragraph were saved: each has its own`, async () => {
			const deck = await Deck.open(PLAIN)

			if (order === "before") await deck.extend("Box")

			await deck.effect("Box", 0, { paragraphs: 2 })
			await deck.save()

			if (order === "after") await deck.extend("Box")

			const own = ["Box 0", "Box 1", ...(order === "after" ? ["Box 2"] : [])]
			const copy = await deck.copy("Box")

			await deck.rename(copy, "Copy")
			await deck.run({ family: "shape", kind: "zOrder", slide: deck.ref(), shapes: [copy.id], to: "back" })
			await deck.save()
			expect(await deck.animated()).toEqual(own)

			await deck.effect("Copy", 0, { paragraphs: 2 })
			await deck.save()
			expect(await deck.animated()).toEqual([...own, "Copy 0", "Copy 1"])
		})

		it(`a shape given text ${order} a save, deleted, saved and put back: it has its effects by paragraph`, async () => {
			const deck = await Deck.open(PLAIN)

			await deck.effect("Box", 0, { paragraphs: 2 })
			await deck.save()
			await deck.extend("Box")

			if (order === "before") await deck.save()

			await deck.remove("Box")
			await deck.save()
			await deck.undo()
			await deck.save()

			expect(await deck.animated()).toEqual(["Box 0", "Box 1", "Box 2"])
		})
	}

	for (const id of [undefined, "own"])
		it(`a copy of a shape ${id === undefined ? "without" : "with"} an id, given effects by paragraph before any save: they are on its text`, async () => {
			const deck = await Deck.open(odpBytes({ body: page("One", rect("Aaa", 1) + rect("Box", 4, id)) }))
			const copy = await deck.copy("Box")

			await deck.rename(copy, "Copy")
			await deck.effect("Copy", 0, { paragraphs: 2 })
			await deck.save()

			expect(await deck.animated()).toEqual(["Copy 0", "Copy 1"])
		})

	it("a copy of a group made in the session: its members have ids of their own", async () => {
		const deck = await Deck.open(odpBytes({ body: page("One", rect("Aaa", 1, "a1") + rect("Box", 4, "own")) }))

		await deck.effect("Box")
		await deck.group(["Aaa", "Box"])

		const copy = await deck.copy("Made")

		await deck.rename(copy.children?.find(shape => shape.name === "Box") as ShapeNode, "Copy")
		await deck.run({ family: "shape", kind: "zOrder", slide: deck.ref(), shapes: [copy.id], to: "back" })
		await deck.save()

		expect(await deck.animated()).toEqual(["Box"])
	})

	it("a copy of a group whose inner group was taken apart: its members have ids of their own", async () => {
		const inner = `<draw:g draw:name="Inner">${rect("Aaa", 1, "a1")}${rect("Box", 4, "own")}</draw:g>`
		const deck = await Deck.open(odpBytes({ body: page("One", `<draw:g draw:name="Outer">${inner}${rect("By", 10)}</draw:g>`) }))

		await deck.effect("Box")
		await deck.ungroup("Inner")

		const copy = await deck.copy("Outer")

		await deck.rename(copy.children?.find(shape => shape.name === "Box") as ShapeNode, "Copy")
		await deck.run({ family: "shape", kind: "zOrder", slide: deck.ref(), shapes: [copy.id], to: "back" })
		await deck.save()

		expect(await deck.animated()).toEqual(["Box"])
	})

	it("a shape pasted on a slide made since, and animated there: it has an id of its own", async () => {
		const deck = await Deck.open(odpBytes({ body: page("One", rect("Box", 4, "own") + rect("Zzz", 1)) }))
		const { deck: model } = deck.drive.session
		const raw = odpWriteSource(odpParts(model) as OdpParts).sourceBytes(deck.shape("Box").src as SourceRef)

		if (!(raw instanceof Uint8Array)) throw new Error("no markup")

		await deck.run({ family: "slide", kind: "add", at: 1, layout: deck.slide().parent as SlideRef })
		await deck.run({ family: "shape", kind: "paste", slide: deck.ref(1), shapes: [{ raw: raw.slice() }], dx: 0, dy: 0 })
		await deck.effect("Box")
		await deck.effect("Box", 1)
		await deck.save()

		expect(deck.content).toContain('draw:name="Box" xml:id="own"')
		expect([await deck.animated(0), await deck.animated(1)]).toEqual([["Box"], ["Box"]])
	})

	it("a shape animated by paragraph and the slide's first notes, saved together: the notes take none of its ids", async () => {
		const deck = await Deck.open(PLAIN)

		await deck.effect("Box", 0, { paragraphs: 2 })
		await deck.run({
			family: "notes",
			kind: "setNotes",
			slide: deck.ref(),
			body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Said", rPr: {} }] }] }
		})

		const notes = deck.drive.session.deck.nodes.get(deck.slide().notes as SlideRef)

		expect(notes?.shapes.map(shape => shape.id)).toContain(deck.shape("Box").id)
		await deck.save()
		expect(await deck.animated()).toEqual(["Box 0", "Box 1"])
	})

	it("a shape deleted and put back before a save keeps its markup", async () => {
		const deck = await Deck.open(odpBytes({ body: page("One", rect("Aaa", 1) + rect("Box", 4, "own")) }))

		await deck.remove("Box")
		await deck.undo()
		await deck.run({
			family: "shape",
			kind: "setAlt",
			target: { slide: deck.ref(), id: deck.shape("Aaa").id },
			alt: { descr: "First" }
		})
		await deck.save()

		expect(deck.content).toContain(rect("Box", 4, "own"))
	})
})
