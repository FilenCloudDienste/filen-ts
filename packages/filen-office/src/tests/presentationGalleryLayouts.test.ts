import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { Deck, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { FILEN_THEMES } from "../core/templates/themes/catalog"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { driveSession } from "./odpWriteDrive"
import { designDeck } from "./presentationDesignFixtures"
import { image } from "./presentationObjectsFixtures"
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

function box(x: number, y: number): Xfrm {
	return { x, y, cx: 1_200_000, cy: 600_000, rot: 0, flipH: false, flipV: false }
}

// What the Slide Master view does to a master or a layout: a rectangle and a picture inserted, a placeholder moved, one
// deleted and one typed in.
function editsOf(node: SlideNode): DeckOp[] {
	const holding = (type: string): number => node.shapes.find(shape => shape.ph?.type === type)?.id ?? 0
	const moved = node.shapes.find(shape => shape.ph !== undefined)?.id ?? 0

	return [
		{
			family: "shape",
			kind: "insert",
			slide: node.ref,
			shape: {
				id: 90,
				name: "Badge",
				hidden: false,
				kind: "sp",
				xfrm: box(300_000, 200_000),
				props: {
					geometry: { kind: "preset", preset: "rect", guides: [] },
					fill: { kind: "solid", color: { kind: "srgb", rgb: "C00000" } }
				}
			}
		},
		{
			family: "picture",
			kind: "insert",
			slide: node.ref,
			shape: { id: 91, name: "Logo", hidden: false, kind: "pic", xfrm: box(9_000_000, 400_000) },
			image: image()
		},
		{ family: "shape", kind: "setXfrm", target: { slide: node.ref, id: moved }, xfrm: box(1_111_000, 2_222_000) },
		{ family: "shape", kind: "delete", slide: node.ref, shapes: [holding("dt")] },
		{
			family: "text",
			kind: "setText",
			target: { slide: node.ref, id: holding("ftr") },
			body: {
				bodyPr: {},
				paragraphs: [{ pPr: { algn: "ctr" }, runs: [{ kind: "r", text: "Confidential", rPr: { sz: 1400 } }] }]
			}
		}
	]
}

// A master's or a layout's content, without what only the session has (refs, revisions, source places).
function contentOf(node: SlideNode | undefined): unknown {
	return {
		name: node?.name,
		shapes: node?.shapes.map(shape => ({
			id: shape.id,
			name: shape.name,
			kind: shape.kind,
			xfrm: shape.xfrm,
			sizes: shape.text?.paragraphs.flatMap(each =>
				each.runs.map(run => ("rPr" in run ? [run.kind, "text" in run ? run.text : "", run.rPr?.sz] : [run.kind]))
			)
		})),
		title: node?.txStyles?.title.levels[0]?.defRPr?.sz
	}
}

function deckContent(deck: Deck): unknown {
	return {
		size: { cx: deck.size.cx, cy: deck.size.cy },
		masters: deck.masters.map(ref => contentOf(deck.nodes.get(ref))),
		layouts: deck.layouts.map(ref => contentOf(deck.nodes.get(ref))),
		slides: deck.slides.map(ref => deck.nodes.get(deck.nodes.get(ref)?.parent as SlideRef)?.name)
	}
}

describe("edits of a gallery theme's master and layouts", () => {
	const SIZE: DeckOp = { family: "design", kind: "setSize", cx: 9_144_000, cy: 6_858_000, scale: "ensureFit" }
	const CHANGES: readonly (readonly [string, (d: Drive, gallery: SlideRef) => DeckOp])[] = [
		["a scaled slide size", () => SIZE],
		["an unscaled slide size", () => ({ ...SIZE, scale: "none" }) as DeckOp],
		[
			"another theme",
			d => ({
				family: "design",
				kind: "setTheme",
				theme: { kind: "gallery", id: "ember", variant: 1 },
				slides: [...d.session.deck.slides]
			})
		],
		["another variant", (_, gallery) => ({ family: "design", kind: "setVariant", master: gallery, variant: 2 })],
		[
			"the file's own theme",
			d => ({
				family: "design",
				kind: "setTheme",
				theme: { kind: "deck", part: d.session.deck.nodes.get(d.session.deck.masters[0] as SlideRef)?.part ?? "" },
				slides: [...d.session.deck.slides]
			})
		]
	]
	const EDITED: readonly (readonly [string, (d: Drive, gallery: SlideRef) => readonly DeckOp[]])[] = [
		["the shapes of the master", (d, gallery) => editsOf(d.session.deck.nodes.get(gallery) as SlideNode)],
		["the shapes of a layout", (d, gallery) => editsOf(d.session.deck.nodes.get(unused(d, gallery)) as SlideNode)],
		["a deleted layout", (d, gallery) => [{ family: "slide", kind: "deleteLayout", layout: unused(d, gallery) }]],
		[
			"a layout edited and then deleted",
			(d, gallery) => {
				const layout = unused(d, gallery)

				return [...editsOf(d.session.deck.nodes.get(layout) as SlideNode), { family: "slide", kind: "deleteLayout", layout }]
			}
		],
		["an added layout", (_, gallery) => [{ family: "slide", kind: "addLayout", master: gallery, name: "Custom Layout" }]]
	]

	// The file the last save made holds what the model does.
	async function expectSaved(d: Drive): Promise<void> {
		const out = await d.save()

		if (out.result.kind !== "unchanged") expect(out.result).toMatchObject({ kind: "written" })

		const bytes = d.drive.files.get(d.drive.current) as Uint8Array
		const back = await openDeck(bytes)

		expect(deckContent(back.deck)).toEqual(deckContent(d.session.deck))
		await expectWhole(bytes)

		// The picture's part is there while a node shows it (without one, a redo may still name it).
		const media = Object.keys(unzipSync(bytes)).filter(name => name.startsWith("ppt/media/"))

		if ([...d.session.deck.nodes.values()].some(node => node.shapes.some(shape => shape.name === "Logo"))) expect(media).toHaveLength(1)
	}

	for (const [kind, edited] of EDITED)
		for (const [name, change] of CHANGES)
			for (const saves of [false, true])
				it(`keeps ${kind} through ${name}, undone and redone${saves ? ", saved at each step" : ""}`, async () => {
					const { d, gallery } = await themed()
					const deck = d.session.deck
					const states = [deckContent(deck)]

					if (saves) await expectSaved(d)

					// The master's shapes and its layouts' by name: what the edits left there.
					const own = (): unknown =>
						[...deck.masters, ...deck.layouts]
							.map(ref => deck.nodes.get(ref))
							.filter(node => node?.ref === gallery || node?.parent === gallery)
							.map(node => [node?.name, node?.shapes.map(shape => shape.name)])
					let edits: unknown

					for (const op of [...edited(d, gallery), change(d, gallery)]) {
						edits = own()
						await run(d, op)
						states.push(deckContent(deck))

						if (saves) await expectSaved(d)
					}

					expect(own()).toEqual(edits)

					if (!saves) await expectSaved(d)

					for (let step = states.length - 2; step >= 0; step--) {
						expect(await d.undo()).toMatchObject({ ok: true })
						expect(deckContent(deck)).toEqual(states[step])

						if (saves) await expectSaved(d)
					}

					if (!saves) await expectSaved(d)

					for (const state of states.slice(1)) {
						expect(await d.redo()).toMatchObject({ ok: true })
						expect(deckContent(deck)).toEqual(state)

						if (saves) await expectSaved(d)
					}

					await expectSaved(d)
				})

	for (const [on, target] of [
		["master", (_: Drive, gallery: SlideRef) => gallery],
		["layout", unused]
	] as const)
		for (const [name, edit] of [
			["a deleted placeholder", node => editsOf(node)[3]],
			["a typed-in placeholder", node => editsOf(node)[4]],
			[
				"a placeholder given a box of its own",
				node => ({
					family: "shape",
					kind: "setXfrm",
					target: { slide: node.ref, id: node.shapes.findLast(shape => shape.ph !== undefined)?.id ?? 0 },
					xfrm: box(1_111_000, 2_222_000)
				})
			]
		] as readonly (readonly [string, (node: SlideNode) => DeckOp])[])
			it(`saves after a redo of the theme undone past ${name} a save wrote on its ${on}`, async () => {
				const { d, gallery } = await themed()
				const deck = d.session.deck
				const themeOnly = deckContent(deck)

				await run(d, edit(deck.nodes.get(target(d, gallery)) as SlideNode))

				const edited = deckContent(deck)

				await expectSaved(d)
				expect(await d.undo()).toMatchObject({ ok: true })
				expect(await d.undo()).toMatchObject({ ok: true })
				expect(await d.redo()).toMatchObject({ ok: true })
				expect(deckContent(deck)).toEqual(themeOnly)
				await expectSaved(d)
				expect(await d.redo()).toMatchObject({ ok: true })
				expect(deckContent(deck)).toEqual(edited)
				await expectSaved(d)

				// With the theme's removal saved in between, its parts are made again.
				for (let step = 0; step < 2; step++) expect(await d.undo()).toMatchObject({ ok: true })
				await expectSaved(d)
				for (let step = 0; step < 2; step++) expect(await d.redo()).toMatchObject({ ok: true })
				expect(deckContent(deck)).toEqual(edited)
				await expectSaved(d)
			})

	const steps = async (d: Drive, step: "undo" | "redo", times = 1): Promise<void> => {
		for (let at = 0; at < times; at++) expect(await d[step]()).toMatchObject({ ok: true })
	}
	const CHANGED = CHANGES.filter(([name]) => name.startsWith("another"))

	it("writes a layout whose delete is undone while the save without it is on its way", async () => {
		for (const own of [true, false]) {
			const { d, gallery } = await themed()
			const deck = d.session.deck
			const layout = unused(d, own ? (deck.masters[0] as SlideRef) : gallery)

			await expectSaved(d)
			await run(d, { family: "slide", kind: "deleteLayout", layout })

			const release = d.drive.hold()
			const saving = d.save()

			while (d.drive.received === 0) await new Promise(resolve => setTimeout(resolve, 1))

			await steps(d, "undo")
			release()
			expect((await saving).result).toMatchObject({ kind: "written" })
			await expectSaved(d)
			await run(d, { family: "slide", kind: "renameLayout", node: layout, name: "Back again" })
			await expectSaved(d)
		}
	})

	it("brings a slide back whose layout left the package since it was deleted", async () => {
		const theme = (d: Drive, id: string): DeckOp => ({
			family: "design",
			kind: "setTheme",
			theme: { kind: "gallery", id, variant: 0 },
			slides: [...d.session.deck.slides]
		})

		// Its layout's master replaced by another, or the layout itself deleted.
		for (const replaced of [true, false]) {
			const d = await driveSession(await designDeck(["title", "obj"]), "pptx")
			const deck = d.session.deck
			const slide = deck.slides[1] as SlideRef

			await run(d, theme(d, "slate"))
			await expectSaved(d)

			if (replaced) await run(d, theme(d, "ember"))

			const layout = deck.nodes.get(slide)?.parent as SlideRef

			await run(d, { family: "slide", kind: "delete", slides: [slide] })
			await expectSaved(d)

			if (!replaced) {
				await run(d, { family: "slide", kind: "deleteLayout", layout })
				await expectSaved(d)
				await steps(d, "undo")
				await expectSaved(d)
			}

			for (let round = 0; round < 2; round++) {
				await steps(d, "undo")
				expect(deck.nodes.get(slide)?.parent).toBe(layout)
				await expectSaved(d)

				if (round === 0) {
					await steps(d, "redo", replaced ? 1 : 2)
					await expectSaved(d)
					if (!replaced) await steps(d, "undo")
				}
			}
		}
	})

	it("writes a layout deleted before its theme was saved, put back while the save without it is on its way", async () => {
		const { d, gallery } = await themed()
		const deck = d.session.deck
		const used = new Set(deck.slides.map(ref => deck.nodes.get(ref)?.parent))
		const entries = pptxParts(deck)?.opc
		// One whose part name the file does not have either.
		const layout = deck.layouts.find(ref => {
			const node = deck.nodes.get(ref)

			return node?.parent === gallery && !used.has(ref) && entries?.has(node.part) === false
		})

		if (layout === undefined) throw new Error("no layout")

		await run(d, { family: "slide", kind: "deleteLayout", layout })

		const release = d.drive.hold()
		const saving = d.save()

		while (d.drive.received === 0) await new Promise(resolve => setTimeout(resolve, 1))

		await steps(d, "undo")
		release()
		expect((await saving).result).toMatchObject({ kind: "written" })
		await expectSaved(d)
		await run(d, { family: "slide", kind: "renameLayout", node: layout, name: "Back again" })
		await expectSaved(d)
	})

	it.each(["a copied layout", "an edited layout", "an edited master"])(
		"saves %s of a theme that came back while the save of the next one was on its way",
		async change => {
			for (const between of [0, 1, 2]) {
				const { d, gallery } = await themed()
				const deck = d.session.deck

				await expectSaved(d)
				await run(d, {
					family: "design",
					kind: "setTheme",
					theme: { kind: "gallery", id: "ember", variant: 0 },
					slides: [...deck.slides]
				})

				const release = d.drive.hold()
				const saving = d.save()

				while (d.drive.received === 0) await new Promise(resolve => setTimeout(resolve, 1))

				await steps(d, "undo")
				release()
				expect((await saving).result).toMatchObject({ kind: "written" })

				for (let at = 0; at < between; at++) {
					if (at > 0)
						await run(d, {
							family: "shape",
							kind: "setName",
							target: {
								slide: deck.slides[0] as SlideRef,
								id: deck.nodes.get(deck.slides[0] as SlideRef)?.shapes[0]?.id ?? 0
							},
							name: "Named"
						})

					await expectSaved(d)
				}

				const node = change === "an edited master" ? gallery : unused(d, gallery)

				for (const op of change === "a copied layout"
					? [{ family: "slide", kind: "duplicateLayout", layout: node, name: "Copied Layout" } as const]
					: editsOf(deck.nodes.get(node) as SlideNode))
					await run(d, op)

				await expectSaved(d)
				await run(d, { family: "slide", kind: "renameLayout", node: unused(d, gallery), name: "Named" })
				await expectSaved(d)
				await steps(d, "undo", 2)
				await expectSaved(d)
			}
		}
	)

	// A layout deleted, saved without and brought back by an undo reads from the markup its delete held.
	it("saves after a redo of the theme undone past a layout deleted from it in a save", async () => {
		const { d, gallery } = await themed()

		await expectSaved(d)
		await run(d, { family: "slide", kind: "deleteLayout", layout: unused(d, gallery) })
		await expectSaved(d)
		await steps(d, "undo", 2)
		await steps(d, "redo")
		await expectSaved(d)
		await steps(d, "redo")
		await expectSaved(d)
	})

	for (const [name, change] of CHANGED)
		for (const between of [false, true])
			it(`saves after ${name} over a layout's delete undone, itself undone${between ? " after a save" : ""}`, async () => {
				const { d, gallery } = await themed()
				const deck = d.session.deck
				const themeOnly = deckContent(deck)

				await expectSaved(d)
				await run(d, { family: "slide", kind: "deleteLayout", layout: unused(d, gallery) })
				await expectSaved(d)
				await steps(d, "undo")
				await run(d, change(d, gallery))

				const changed = deckContent(deck)

				expect(deck.masters).not.toContain(gallery)
				if (between) await expectSaved(d)
				await steps(d, "undo")
				expect(deckContent(deck)).toEqual(themeOnly)
				await expectSaved(d)
				await steps(d, "redo")
				expect(deckContent(deck)).toEqual(changed)
				await expectSaved(d)
			})

	it("drops an unused master whose edits a save wrote are undone, and again in a redo", async () => {
		for (const between of [false, true]) {
			const { d, gallery } = await themed()
			const deck = d.session.deck
			const themeOnly = deckContent(deck)

			await expectSaved(d)
			await run(d, editsOf(deck.nodes.get(gallery) as SlideNode)[3] as DeckOp)
			await expectSaved(d)
			await steps(d, "undo")
			if (between) await expectSaved(d)
			await run(d, CHANGES[2]?.[1](d, gallery) as DeckOp)

			const changed = deckContent(deck)

			expect(deck.masters).toHaveLength(2)
			expect(deck.masters).not.toContain(gallery)
			await steps(d, "undo")
			expect(deckContent(deck)).toEqual(themeOnly)
			await expectSaved(d)
			await steps(d, "redo")
			expect(deckContent(deck)).toEqual(changed)
			await expectSaved(d)
		}
	})

	// The copy reads from its source's markup, which the save that adds the master has no part for.
	for (const [name, changes] of [
		["", []],
		...CHANGED.map(([name, change]) => [` and ${name}`, [change]] as const),
		[" and a size change", [() => SIZE]]
	] as const)
		it(`writes the copies of a layout deleted before any save${name}`, async () => {
			const { d, gallery } = await themed()
			const deck = d.session.deck
			const layout = unused(d, gallery)

			await run(d, editsOf(deck.nodes.get(layout) as SlideNode)[2] as DeckOp)
			await run(d, { family: "slide", kind: "duplicateLayout", layout, name: "First Copy" })
			await run(d, { family: "slide", kind: "duplicateLayout", layout, name: "Second Copy" })
			await run(d, editsOf(deck.nodes.get(deck.layouts[deck.layouts.indexOf(layout) + 1] as SlideRef) as SlideNode)[3] as DeckOp)
			await run(d, { family: "slide", kind: "deleteLayout", layout })
			for (const change of changes) await run(d, change(d, gallery))
			await expectSaved(d)

			const names = deck.layouts.map(ref => deck.nodes.get(ref)?.name)

			expect(names).toContain("First Copy")
			expect(names).toContain("Second Copy")
			expect(layoutParts(d.drive.files.get(d.drive.current) as Uint8Array)).toHaveLength(deck.layouts.length)

			// They are read from their own parts now.
			const copy = deck.layouts[names.indexOf("Second Copy")] as SlideRef

			await run(d, editsOf(deck.nodes.get(copy) as SlideNode)[4] as DeckOp)
			await expectSaved(d)
		})

	it("scales the edited layout alone: the master and its other layouts take the boxes the theme has at the new size", async () => {
		const fresh = await themed()

		await run(fresh.d, SIZE)

		const { d, gallery } = await themed()
		const deck = d.session.deck
		const layout = unused(d, gallery)
		const title = deck.nodes.get(layout)?.shapes.find(shape => shape.ph !== undefined)

		await run(d, {
			family: "shape",
			kind: "setXfrm",
			target: { slide: layout, id: title?.id ?? 0 },
			xfrm: { x: 1_000_000, y: 2_000_000, cx: 4_000_000, cy: 1_000_000, rot: 0, flipH: false, flipV: false }
		})
		await run(d, SIZE)

		expect(title?.xfrm).toMatchObject({ x: 750_000, y: 2_357_250, cx: 3_000_000, cy: 750_000 })

		const boxes = (of: Deck): unknown[] =>
			[...of.masters, ...of.layouts].flatMap(ref => (ref === layout ? [] : [of.nodes.get(ref)?.shapes.map(shape => shape.xfrm)]))

		expect(boxes(deck)).toEqual(boxes(fresh.d.session.deck))
	})

	it("follows the size as the theme makes it again once every edit is undone, and drops an unused master again", async () => {
		const fresh = await themed()

		await run(fresh.d, SIZE)

		const { d, gallery } = await themed()
		const deck = d.session.deck

		for (const op of editsOf(deck.nodes.get(gallery) as SlideNode)) await run(d, op)
		for (let step = 0; step < 5; step++) expect(await d.undo()).toMatchObject({ ok: true })

		await run(d, SIZE)
		expect(contentOf(deck.nodes.get(gallery))).toEqual(contentOf(fresh.d.session.deck.nodes.get(gallery)))

		await run(d, { family: "design", kind: "setTheme", theme: { kind: "gallery", id: "ember", variant: 0 }, slides: [...deck.slides] })
		expect(deck.masters).toHaveLength(2)
		expect(deck.masters).not.toContain(gallery)
	})

	it("writes an edit made after a size change of a saved gallery master", async () => {
		const { d, gallery } = await themed()

		await expectSaved(d)
		await run(d, SIZE)

		for (const op of editsOf(d.session.deck.nodes.get(gallery) as SlideNode)) await run(d, op)

		await expectSaved(d)
	})

	for (const theme of FILEN_THEMES)
		it(`moves every shape of the ${theme.id} theme with the size and back`, async () => {
			const d = await driveSession(await designDeck(["title"]), "pptx")
			const deck = d.session.deck

			await run(d, {
				family: "design",
				kind: "setTheme",
				theme: { kind: "gallery", id: theme.id, variant: 0 },
				slides: [...deck.slides]
			})

			const before = deckContent(deck)

			await run(d, SIZE)
			await expectSaved(d)
			expect(await d.undo()).toMatchObject({ ok: true })
			expect(deckContent(deck)).toEqual(before)
			await expectSaved(d)
		})
})
