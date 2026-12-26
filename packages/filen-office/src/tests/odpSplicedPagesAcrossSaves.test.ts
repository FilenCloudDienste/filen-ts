import { describe, expect, it } from "vitest"
import { effectPreset } from "../core/anim/presets/effects/index"
import { pasteShapesOp } from "../core/presentation/edit/clip"
import { insertChartOp } from "../core/presentation/edit/commands/chart"
import { addEffectsOp, slideEffects } from "../core/presentation/edit/commands/timing"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef, Xfrm } from "../core/presentation/model"
import { chartData } from "../dom/presentation/engine/chart"
import { clip } from "../dom/presentation/engine/clip"
import { review } from "../dom/presentation/engine/review"
import { viewCapability } from "../dom/presentation/engine/view"
import { modelVsFile } from "./modelVsFile"
import { odpBytes, page } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text } from "./odpWriteFixtures"
import { image, png } from "./presentationObjectsFixtures"

// Pages of an OpenDocument file spliced by one save after another, edits undone and made in between and while a save
// uploads: each file is what the session shows, and one put back is the source's.

const rect = (name: string, x: number, attributes = "", inner = `<text:p>${name}</text:p>`): string =>
	`<draw:rect draw:name="${name}"${attributes} svg:x="${String(x)}cm" svg:y="1cm" svg:width="4cm" svg:height="3cm">${inner}</draw:rect>`
const BOX: Xfrm = { x: 360_000, y: 3_600_000, cx: 1_800_000, cy: 1_080_000, rot: 0, flipH: false, flipV: false }

function find(shapes: readonly ShapeNode[], test: (shape: ShapeNode) => boolean): ShapeNode | undefined {
	for (const shape of shapes) {
		const found = test(shape) ? shape : find(shape.children ?? [], test)

		if (found !== undefined) return found
	}

	return undefined
}

async function start(bytes: Uint8Array) {
	const d = await driveSession(bytes, "odp")
	const { deck } = d.session
	const slide = deck.slides[0] as SlideRef
	let content = text((await entriesOf(bytes)).get("content.xml"))

	for (const each of deck.slides) await review(d.context, each)

	const shapes = (): readonly ShapeNode[] => deck.nodes.get(slide)?.shapes ?? []
	const id = (name: string): number => find(shapes(), shape => shape.name === name)?.id ?? -1
	const run = async (op: DeckOp | undefined): Promise<void> => {
		expect(await d.command(op as DeckOp)).toMatchObject({ ok: true })
	}

	return {
		d,
		deck,
		slide,
		shapes,
		id,
		run,
		content: () => content,
		undo: async (): Promise<void> => expect(await d.undo()).toMatchObject({ ok: true }),
		redo: async (): Promise<void> => expect(await d.redo()).toMatchObject({ ok: true }),
		remove: (name: string) => run({ family: "shape", kind: "delete", slide, shapes: [id(name)] }),
		copy: (name: string) => run({ family: "shape", kind: "duplicate", slide, shapes: [id(name)], dx: 360_000, dy: 360_000 }),
		group: (name: string, members: readonly string[]) => run({ family: "shape", kind: "group", slide, shapes: members.map(id), name }),
		move: (name: string) => {
			const { xfrm } = find(shapes(), shape => shape.name === name) as ShapeNode & { readonly xfrm: Xfrm }

			return run({
				family: "shape",
				kind: "setXfrms",
				slide,
				xfrms: [{ id: id(name), xfrm: { ...xfrm, x: xfrm.x + 360_000, y: xfrm.y + 720_000 } }]
			})
		},
		// Runs `edit` while a save of the deck uploads.
		uploading: async (edit: () => Promise<void>): Promise<void> => {
			const release = d.drive.hold()
			const begun = d.begin()

			await expect.poll(() => d.drive.received).toBeGreaterThan(0)
			await edit()
			release()

			const saved = await begun

			expect(saved.result.kind).toBe("written")
			await saved.commit()
		},
		// Saves: the file reads as the session shows it, and no two of its elements have one id.
		save: async (): Promise<void> => {
			const { result, bytes } = await d.save()

			expect(result.kind).toBe("written")
			expect(await modelVsFile(d, bytes as Uint8Array, "odp")).toBe("")
			content = text((await entriesOf(bytes as Uint8Array)).get("content.xml"))

			const ids = [...content.matchAll(/\sxml:id="([^"]*)"/gu)].map(match => match[1] ?? "")

			expect(ids.filter((each, at) => ids.indexOf(each) !== at)).toEqual([])
		}
	}
}

describe("an animated ODP shape saved, then copied on its page", () => {
	const animated = async () => {
		const s = await start(odpBytes({ body: page(rect("Box", 1) + rect("Other", 8, ' xml:id="own" draw:id="own"')) }))

		for (const name of ["Box", "Other"]) {
			const rows = slideEffects(s.deck.nodes.get(s.slide)?.timing)

			await s.run(
				addEffectsOp(s.slide, rows.kind === "effects" ? rows.rows : [], [{ id: s.id(name) }], {
					preset: effectPreset("entr", 10) as never,
					aspect: 4 / 3
				})
			)
		}

		await s.save()

		return s
	}
	// The place on the page of each shape an effect targets, as the file reads back.
	const targets = async (s: Awaited<ReturnType<typeof start>>): Promise<number[]> => {
		const back = await start(s.d.drive.files.get(s.d.drive.current) as Uint8Array)
		const rows = slideEffects(back.deck.nodes.get(back.slide)?.timing)

		return rows.kind === "effects" ? rows.rows.map(row => back.shapes().findIndex(shape => shape.id === row.shape)) : []
	}

	it("duplicated, the copy has an id of its own and the effects stay the originals'", async () => {
		const s = await animated()

		for (const name of ["Box", "Other", "Box"]) {
			await s.copy(name)
			await s.save()
		}

		expect(s.shapes()).toHaveLength(5)
		expect((await targets(s)).slice(0, 2)).toEqual([0, 1])
		expect(s.content()).toContain(' xml:id="own" draw:id="own"')
	})

	it("pasted likewise", async () => {
		const s = await animated()
		const copy = await clip(s.d.context, { kind: "shapes", slide: s.slide, shapes: [s.id("Box"), s.id("Other")] })

		if (!copy.ok || copy.clip.kind !== "shapes") throw new Error(JSON.stringify(copy))

		for (let k = 0; k < 2; k++) {
			await s.run(
				pasteShapesOp(structuredClone(copy.clip), { slide: s.slide, boxes: [], sameDeck: true, format: "odp" }) as unknown as DeckOp
			)
			await s.save()
		}

		expect(s.shapes()).toHaveLength(6)
		expect((await targets(s)).slice(0, 2)).toEqual([0, 1])
	})
})

it("a list continuing one of another member of a copied ODP group continues the copy's, its original gone", async () => {
	const list = (words: string, attributes: string): string =>
		`<text:list ${attributes} text:style-name="L1"><text:list-item><text:p>${words}</text:p></text:list-item></text:list>`
	const s = await start(
		odpBytes({
			automatic:
				'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."/></text:list-style>',
			body: page(
				`<draw:g draw:name="G">${rect("A", 1, "", list("a", 'xml:id="l1"'))}${rect("B", 8, "", list("b", 'xml:id="l2" text:continue-list="l1"'))}</draw:g>`
			)
		})
	)
	const lists = (): string[] =>
		[...s.content().matchAll(/<text:list xml:id="([^"]*)"(?: text:continue-list="([^"]*)")?/gu)].map(
			([, id, continued]) => `${id ?? ""} ${continued ?? "-"}`
		)

	await s.copy("G")
	await s.save()

	const [first, second, third = "", fourth = ""] = lists()

	expect([first, second]).toEqual(["l1 -", "l2 l1"])
	expect(fourth.split(" ")[1]).toBe(third.split(" ")[0])
	await s.remove("G")
	await s.save()
	expect(lists()).toEqual([third, fourth])

	// Copied again from the file saved.
	const back = await start(s.d.drive.files.get(s.d.drive.current) as Uint8Array)

	expect(find(back.shapes(), shape => shape.name === "B")?.text?.paragraphs[0]).toBeDefined()
	await back.copy("G")
	await back.save()
})

describe("a moved ODP group with a picture, grouped again", () => {
	const source = (): Uint8Array =>
		odpBytes({
			body: page(
				`<draw:frame draw:name="Cat" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="3cm"><draw:image xlink:href="Pictures/cat.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"><text:p/></draw:image></draw:frame>${rect("A", 6)}${rect("B", 11)}`
			),
			extra: [{ name: "Pictures/cat.png", data: png(20, 10), mediaType: "image/png" }]
		})

	it.each([
		["the file's", "Cat", false, false],
		["the file's, saved in between", "Cat", true, false],
		["a new one", "New", false, false],
		["a new one, saved in between", "New", true, false],
		["a new one, the steps undone while a save uploads", "New", true, true]
	] as const)("is saved as each undo leaves it (%s)", async (_what, picture, saved, uploading) => {
		const s = await start(source())

		await s.run({
			family: "picture",
			kind: "insert",
			slide: s.slide,
			shape: { id: 0, name: "New", hidden: false, kind: "pic", xfrm: BOX },
			image: image(9, 9)
		})

		const states: string[] = []
		const steps = [
			() => s.group("Inner", [picture, "A"]),
			() => s.move("Inner"),
			() => s.group("Outer", ["Inner", "B"]),
			() => s.move("Outer")
		]

		for (const step of steps) {
			if (saved) {
				await s.save()
				states.push(s.content())
			}

			await step()
		}

		if (uploading) await s.uploading(s.undo)
		else {
			await s.save()
			await s.undo()
		}

		await s.save()
		if (saved) expect(s.content()).toBe(states[3])

		for (const at of [2, 1, 0]) {
			await s.undo()
			await s.save()
			if (saved) expect(s.content()).toBe(states[at])
		}
	})
})

it("a gallery theme picked while a move uploads is saved after it, and undone", async () => {
	const s = await start(odpBytes({ body: page(rect("A", 1)) + '<draw:page draw:name="Two" draw:master-page-name="M"/>' }))

	await s.move("A")
	await s.uploading(() =>
		s.run({
			family: "design",
			kind: "setTheme",
			theme: { kind: "gallery", id: "ember", variant: 0 }
		})
	)
	await s.save()
	expect(s.content()).not.toContain('draw:master-page-name="M"')
	await s.move("A")
	await s.save()
	await s.undo()
	await s.undo()
	await s.save()
	expect(s.content().match(/draw:master-page-name="M"/gu)).toHaveLength(2)
	await s.undo()
	await s.save()
})

it("an ODP chart put back after its delete was saved is drawn and read as before, also after the next save", async () => {
	const made = await start(odpBytes({ body: page(rect("A", 1)) }))

	await made.run(
		insertChartOp(made.deck, made.slide, 0, "column", [
			["", "North", "South"],
			["Q1", 4, 5],
			["Q2", 6, 7]
		]) as DeckOp
	)
	await made.save()

	const s = await start(made.d.drive.files.get(made.d.drive.current) as Uint8Array)
	const chart = s.shapes().find(({ frame }) => frame?.kind === "chart")?.id ?? -1
	const shown = async (): Promise<string> => {
		const [render] = await viewCapability.render(s.d.context, [s.slide])

		return JSON.stringify([
			render?.layers.map(({ role, drawing }) => [role, drawing]),
			(await chartData(s.d.context, { slide: s.slide, id: chart })).info
		])
	}
	const before = await shown()

	expect(before).toContain("North")
	await s.run({ family: "shape", kind: "delete", slide: s.slide, shapes: [chart] })
	await s.save()
	await s.undo()
	expect(await shown()).toBe(before)
	await s.save()
	expect(await shown()).toBe(before)
})

describe("a scaled size change of an ODP with a glued connector, undone", () => {
	const source = odpBytes({
		body: page(
			`${rect("A", 1, ' xml:id="a" draw:id="a"')}${rect("B", 12, ' xml:id="b" draw:id="b"')}<draw:connector draw:name="K" svg:x1="5cm" svg:y1="2.5cm" svg:x2="12cm" svg:y2="2.5cm" draw:start-shape="a" draw:end-shape="b"><text:p/></draw:connector>`
		)
	})
	const size = (s: Awaited<ReturnType<typeof start>>): DeckOp => ({
		family: "design",
		kind: "setSize",
		scale: "ensureFit",
		cx: s.deck.size.cx * 2,
		cy: s.deck.size.cy
	})

	it.each(["after its save", "while it uploads"])("%s writes the source again, no sides fixed", async when => {
		const s = await start(source)
		const before = s.content()

		await s.run(size(s))

		if (when === "while it uploads") await s.uploading(s.undo)
		else {
			await s.save()
			await s.undo()
		}

		await s.save()
		expect(s.content()).not.toContain("glue-point")
		expect(s.content()).toBe(before)
		await s.redo()
		await s.save()
		await s.undo()
		await s.save()
		expect(s.content()).toBe(before)
	})
})

describe("an ODP table whose columns state no width, resized", () => {
	const cell = (value: string): string => `<table:table-cell><text:p>${value}</text:p></table:table-cell>`
	const table = (columns: string): string =>
		`<draw:frame draw:name="T" svg:x="1cm" svg:y="6cm" svg:width="8cm" svg:height="2cm"><table:table>${columns}<table:table-row>${cell("One")}${cell("Two")}</table:table-row></table:table></draw:frame>`
	const automatic =
		'<style:style style:name="co3" style:family="table-column"><style:table-column-properties style:column-width="3cm"/></style:style>'
	const open = (columns: string) => start(odpBytes({ automatic, body: page(rect("A", 1) + table(columns)) }))
	const grid = (s: Awaited<ReturnType<typeof start>>, name = "T"): readonly number[] => {
		const frame = find(s.shapes(), shape => shape.name === name)?.frame

		return frame?.kind === "table" ? frame.table.grid : []
	}
	const widen = (s: Awaited<ReturnType<typeof start>>, name: string): Promise<void> => {
		const { id, xfrm } = find(s.shapes(), shape => shape.name === name) as ShapeNode & { readonly xfrm: Xfrm }

		return s.run({ family: "shape", kind: "setXfrms", slide: s.slide, xfrms: [{ id, xfrm: { ...xfrm, cx: xfrm.cx * 1.5 } }] })
	}
	const NONE = "<table:table-column/><table:table-column/>"

	it.each([
		["none of them", NONE],
		["repeated", '<table:table-column table:number-columns-repeated="2"/>'],
		["one of them", '<table:table-column table:style-name="co3"/><table:table-column/>']
	])("(%s) keeps the columns it shows, moved on and undone", async (_, columns) => {
		const s = await open(columns)
		const widths = [...grid(s)]

		await widen(s, "T")
		await s.save()
		expect(grid(s)).toEqual(widths)
		await s.move("T")
		await s.save()
		await s.undo()
		await s.undo()
		await s.save()
		expect(grid(s)).toEqual(widths)
		expect(s.content()).toContain('svg:width="8cm"')
		await s.redo()
		await s.uploading(s.undo)
		await s.save()
		expect(grid(s)).toEqual(widths)
		expect(s.content()).toContain('svg:width="8cm"')
	})

	it("in a group resized, or as a copy", async () => {
		const s = await open(NONE)

		await s.copy("T")
		await widen(s, "T")
		await s.save()
		await s.group("G", ["A", "T"])
		await s.save()
		await widen(s, "G")
		await s.save()
		await s.undo()
		await s.save()

		const grouped = await open(NONE)

		await grouped.group("G", ["A", "T"])
		await widen(grouped, "G")
		await grouped.save()
		await grouped.undo()
		await grouped.save()
	})

	const MASTER =
		'<style:master-page style:name="M" style:page-layout-name="PM1" draw:style-name="Mdp"><draw:frame presentation:class="table" svg:x="2cm" svg:y="5cm" svg:width="20cm" svg:height="8cm"><draw:text-box/></draw:frame></style:master-page>'
	const placedElsewhere = [
		["its master's, its own box not used", 'presentation:class="table" presentation:user-transformed="false" svg:x="1cm" svg:y="6cm" '],
		["its master's, no box of its own", 'presentation:class="table" '],
		["scaled", 'draw:transform="scale (1.5 1.5) translate (1cm 6cm)" ']
	] as const
	const elsewhere = (attributes: string) =>
		start(
			odpBytes({
				masters: MASTER,
				body: page(
					rect("A", 1) +
						table(NONE).replace(
							/svg:x="1cm".*?svg:height="2cm"/u,
							attributes + (attributes.endsWith('"table" ') ? "" : 'svg:width="8cm" svg:height="2cm"')
						)
				)
			})
		)

	it.each(placedElsewhere)("in a box other than its frame states (%s) stays as it is beside an edited shape", async (_, attributes) => {
		const s = await elsewhere(attributes)
		const before = s.content()
		const frame = (): string | undefined => /<draw:frame draw:name="T".*?<\/draw:frame>/su.exec(s.content())?.[0]
		const source = frame()

		expect(source).toContain(attributes.trim())
		await s.move("A")
		await s.save()
		expect(frame()).toBe(source)
		await s.undo()
		await s.save()
		expect(s.content()).toBe(before)
		await s.group("G", ["A", "T"])
		await s.save()
		expect(frame()).toBe(source)
	})

	it.each(placedElsewhere.filter(([, attributes]) => !attributes.endsWith('"table" ')))(
		"in a box other than its frame states (%s) keeps the columns it shows, moved, resized and undone",
		async (_, attributes) => {
			const s = await elsewhere(attributes)
			const widths = [...grid(s)]

			await s.move("T")
			await s.save()
			await widen(s, "T")
			await s.save()
			await s.undo()
			await s.undo()
			await s.save()
			expect(grid(s)).toEqual(widths)
		}
	)

	it("one that states them all is written as it was, but for its box", async () => {
		const columns = '<table:table-column table:style-name="co3"/><table:table-column table:style-name="co3"/>'
		const s = await open(columns)
		const before = s.content()

		await widen(s, "T")
		await s.save()
		expect(s.content()).toBe(before.replace('svg:width="8cm"', 'svg:width="12cm"'))
	})
})
