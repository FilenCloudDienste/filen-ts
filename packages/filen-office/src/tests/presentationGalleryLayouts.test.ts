import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { SlideRef, Xfrm } from "../core/presentation/model"
import { driveSession } from "./odpWriteDrive"
import { designDeck } from "./presentationDesignFixtures"
import { danglingReferences, openDeck } from "./pptxWriteFixtures"

// The Slide Master view's layout commands on a master a gallery theme made: in the save that adds the master and in a
// later one, the masters' layout lists written as the model has them, and every master and layout id unique in the
// package (ECMA-376 Part 1 §19.2.1.34, §19.3.1.41).

type Drive = Awaited<ReturnType<typeof driveSession>>

async function run(d: Drive, op: DeckOp): Promise<void> {
	const result = await d.command(op)

	if (!result.ok) throw new Error(`refused: ${JSON.stringify(result)}`)
}

async function saved(d: Drive): Promise<Uint8Array> {
	const out = await d.save()

	if (out.result.kind !== "written" || out.bytes === undefined) throw new Error(`save: ${JSON.stringify(out.result)}`)

	return out.bytes
}

async function themed(): Promise<{ readonly d: Drive; readonly gallery: SlideRef }> {
	const d = await driveSession(await designDeck(["title", "obj"]), "pptx")
	const deck = d.session.deck

	await run(d, {
		family: "design",
		kind: "setTheme",
		theme: { kind: "gallery", id: "slate", variant: 0 },
		slides: [deck.slides[0] as SlideRef]
	})

	const gallery = deck.masters[1]

	if (gallery === undefined) throw new Error("no gallery master")

	return { d, gallery }
}

// A layout of `master` no slide uses.
function unused(d: Drive, master: SlideRef): SlideRef {
	const deck = d.session.deck
	const used = new Set(deck.slides.map(ref => deck.nodes.get(ref)?.parent))
	const found = deck.layouts.find(ref => deck.nodes.get(ref)?.parent === master && !used.has(ref))

	if (found === undefined) throw new Error("no unused layout")

	return found
}

// Every p:sldMasterId and p:sldLayoutId id the package lists.
function ids(bytes: Uint8Array): string[] {
	const files = unzipSync(bytes)

	return Object.entries(files)
		.filter(([name]) => name === "ppt/presentation.xml" || /^ppt\/slideMasters\/[^/]+\.xml$/u.test(name))
		.flatMap(([, data]) => [...strFromU8(data).matchAll(/<p:sld(?:Master|Layout)Id id="(\d+)"/gu)].map(match => match[1] ?? ""))
}

function layoutParts(bytes: Uint8Array): string[] {
	return Object.keys(unzipSync(bytes)).filter(name => /^ppt\/slideLayouts\/[^/]+\.xml$/u.test(name))
}

async function reopened(bytes: Uint8Array): Promise<{ readonly layouts: number; readonly names: (string | undefined)[] }> {
	const back = await openDeck(bytes)

	return { layouts: back.deck.layouts.length, names: back.deck.layouts.map(ref => back.deck.nodes.get(ref)?.name) }
}

async function expectWhole(bytes: Uint8Array): Promise<void> {
	const all = ids(bytes)

	expect(new Set(all).size).toBe(all.length)
	expect(await danglingReferences(bytes)).toEqual([])
}

describe("layout commands on a gallery theme's master", () => {
	it("writes a layout added to the master in the save that adds the master", async () => {
		const { d, gallery } = await themed()

		await run(d, { family: "slide", kind: "addLayout", master: gallery, name: "Custom Layout" })
		expect(d.session.deck.layouts).toHaveLength(23)

		const bytes = await saved(d)

		expect(layoutParts(bytes)).toHaveLength(23)
		expect((await reopened(bytes)).names).toContain("Custom Layout")
		expect((await reopened(bytes)).layouts).toBe(23)
		await expectWhole(bytes)
	})

	it("leaves out a layout deleted from the master in the save that adds the master", async () => {
		const { d, gallery } = await themed()

		await run(d, { family: "slide", kind: "deleteLayout", layout: unused(d, gallery) })

		const bytes = await saved(d)

		expect(layoutParts(bytes)).toHaveLength(21)
		expect((await reopened(bytes)).layouts).toBe(21)
		await expectWhole(bytes)
	})

	it("writes a layout added to the master after the save that added it, with a slide moved onto it", async () => {
		const { d, gallery } = await themed()

		await saved(d)
		await run(d, { family: "slide", kind: "addLayout", master: gallery, name: "Custom Layout" })

		const deck = d.session.deck
		const added = deck.layouts.at(-1) as SlideRef

		await run(d, { family: "slide", kind: "setLayout", slide: deck.slides[0] as SlideRef, layout: added })

		const bytes = await saved(d)
		const back = await openDeck(bytes)
		const first = back.deck.nodes.get(back.deck.slides[0] as SlideRef)

		expect(back.deck.layouts).toHaveLength(23)
		expect(first?.parent === undefined ? undefined : back.deck.nodes.get(first.parent)?.name).toBe("Custom Layout")
		await expectWhole(bytes)

		// A save after it still writes.
		await run(d, { family: "slide", kind: "addLayout", master: gallery, name: "Another" })
		await expectWhole(await saved(d))
	})

	it("removes a layout deleted from the master after the save that added it", async () => {
		const { d, gallery } = await themed()

		await saved(d)
		await run(d, { family: "slide", kind: "deleteLayout", layout: unused(d, gallery) })

		const bytes = await saved(d)

		expect(layoutParts(bytes)).toHaveLength(21)
		expect((await reopened(bytes)).layouts).toBe(21)
		await expectWhole(bytes)
	})

	it("gives a layout added to the file's own master after the theme's save an id no other master or layout has", async () => {
		const { d } = await themed()

		await saved(d)
		await run(d, { family: "slide", kind: "addLayout", master: d.session.deck.masters[0] as SlideRef, name: "Mine" })

		const bytes = await saved(d)

		expect((await reopened(bytes)).layouts).toBe(23)
		await expectWhole(bytes)
	})

	it("writes a copy of one of the master's layouts in the save that adds the master", async () => {
		const { d, gallery } = await themed()
		const source = unused(d, gallery)

		await run(d, { family: "slide", kind: "duplicateLayout", layout: source, name: "Copied Layout" })

		const bytes = await saved(d)
		const back = await reopened(bytes)

		expect(back.layouts).toBe(23)
		expect(back.names).toContain("Copied Layout")
		expect(layoutParts(bytes)).toHaveLength(23)
		await expectWhole(bytes)
	})

	it("saves an edit of the master's own shape after the save that added it", async () => {
		const { d, gallery } = await themed()

		await saved(d)

		const shape = d.session.deck.nodes.get(gallery)?.shapes[1]

		await run(d, {
			family: "shape",
			kind: "setXfrm",
			target: { slide: gallery, id: shape?.id ?? 0 },
			xfrm: { x: 555, y: 666, cx: 50, cy: 50, rot: 0, flipH: false, flipV: false }
		})

		const bytes = await saved(d)
		const master = strFromU8(unzipSync(bytes)["ppt/slideMasters/slideMaster2.xml"] ?? new Uint8Array(0))

		expect(master).toContain('<a:off x="555" y="666"/>')
		await expectWhole(bytes)
	})

	it("keeps the master's layout list through a slide size change after it was edited", async () => {
		const { d, gallery } = await themed()

		await saved(d)
		await run(d, { family: "slide", kind: "deleteLayout", layout: unused(d, gallery) })
		await run(d, { family: "slide", kind: "addLayout", master: gallery, name: "Custom Layout" })

		const added = d.session.deck.nodes.get(d.session.deck.layouts.at(-1) as SlideRef)

		await run(d, {
			family: "shape",
			kind: "insert",
			slide: added?.ref ?? (0 as SlideRef),
			shape: {
				id: 60,
				name: "Picture Placeholder 59",
				hidden: false,
				kind: "sp",
				ph: { type: "pic", idx: 13, idxWritten: true },
				xfrm: { x: 1_000_000, y: 1_000_000, cx: 2_000_000, cy: 1_000_000, rot: 0, flipH: false, flipV: false }
			}
		})

		const placed = (): Xfrm | undefined => added?.shapes.find(shape => shape.id === 60)?.xfrm
		const before = placed()

		await run(d, { family: "design", kind: "setSize", cx: 9_144_000, cy: 6_858_000, scale: "ensureFit" })

		// The added layout is the model's, scaled with the slides (the gallery's own are made again at the new size).
		const after = placed()

		expect(after?.cx).toBeLessThan(before?.cx ?? 0)

		const bytes = await saved(d)
		const back = await reopened(bytes)

		expect(back.layouts).toBe(22)
		expect(back.names).toContain("Custom Layout")
		expect(strFromU8(unzipSync(bytes)[added?.part.slice(1) ?? ""] ?? new Uint8Array(0))).toContain(`<a:ext cx="${String(after?.cx)}"`)
		expect(layoutParts(bytes)).toHaveLength(22)
		await expectWhole(bytes)

		// Undone back to the master's eleven layouts at the first size, saved whole.
		for (let step = 0; step < 4; step++) expect(await d.undo()).toMatchObject({ ok: true })

		const undone = await saved(d)

		expect((await reopened(undone)).layouts).toBe(22)
		expect(layoutParts(undone)).toHaveLength(22)
		await expectWhole(undone)
	})
})
