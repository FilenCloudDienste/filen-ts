import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { beforeAll, describe, expect, it } from "vitest"
import { pasteShapesOp, pasteSlidesOps, type ShapeClip } from "../core/presentation/edit/clip"
import { insertChartOp, sampleChartCells } from "../core/presentation/edit/commands/chart"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { releasedMediaBytes } from "../core/pptx/write/parts"
import { clip } from "../dom/presentation/engine/clip"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text as decoded } from "./odpWriteFixtures"
import { buildPptx, sp, xfrm } from "./pptxFixtures"
import { danglingReferences } from "./pptxWriteFixtures"
import { diagramRenderer } from "./smartartDriveFixtures"

// SmartArt and charts on slides and their copies, deleted, saved, put back and edited again: every save relates what its
// slides name, and each frame shows the diagram or chart it was made with.

type Drive = Awaited<ReturnType<typeof driveSession>>

const BOX: Xfrm = { x: 1_000_000, y: 1_000_000, cx: 6_000_000, cy: 3_000_000, rot: 0, flipH: false, flipV: false }
const NAMES = ["Alpha", "Beta", "Gamma", "Delta"] as const

const slide = (drive: Drive, at: number): SlideRef => drive.session.deck.slides[at] as SlideRef
const node = (drive: Drive, ref: SlideRef): SlideNode => drive.session.deck.nodes.get(ref) as SlideNode
const frames = (shapes: readonly ShapeNode[]): ShapeNode[] => shapes.filter(({ kind }) => kind === "frame")
const frameOn = (drive: Drive, at: number): ShapeNode => frames(node(drive, slide(drive, at)).shapes)[0] as ShapeNode
const render = (drive: Drive): Promise<unknown> => viewCapability.render(drive.context, drive.session.deck.slides)

async function run(drive: Drive, op: DeckOp | string): Promise<void> {
	if (typeof op === "string") throw new Error(op)

	expect(await drive.command(op)).toMatchObject({ ok: true })
}

async function open(bytes: Uint8Array): Promise<Drive> {
	const drive = await driveSession(bytes, "pptx", [], { commitWaitMs: 50 })

	diagramRenderer(drive.session)
	await render(drive)

	return drive
}

// Three slides with a diagram each and one with a chart, each frame named after the text it shows.
let deck: Uint8Array

beforeAll(async () => {
	const drive = await open(
		buildPptx({
			slides: NAMES.map(() => ({
				shapes: sp(
					2,
					"Box",
					undefined,
					`${xfrm(200_000, 200_000, 300_000, 100_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`
				)
			}))
		})
	)

	for (const [at, name] of NAMES.slice(0, 3).entries())
		await run(drive, {
			family: "smartart",
			kind: "insert",
			slide: slide(drive, at),
			shape: { id: 0, name, hidden: false, kind: "frame", xfrm: BOX } as ShapeNode,
			layout: { uniqueId: "urn:filen:smartart:layout:list-basic", source: "gallery" },
			texts: [name]
		} as DeckOp)

	const chart = insertChartOp(
		drive.session.deck,
		slide(drive, 3),
		0,
		"column",
		sampleChartCells({ categories: ["A"], series: ["Delta"] }),
		undefined,
		BOX
	)

	if (chart.family !== "chart" || chart.kind !== "insert") throw new Error("no chart")

	await run(drive, { ...chart, shape: { ...chart.shape, name: "Delta" } })

	// On the first slide the diagram is behind the box, another shape's element next to where an undo puts it.
	const files = unzipSync((await drive.save()).bytes as Uint8Array)
	const first = "ppt/slides/slide1.xml"
	const before = strFromU8(files[first] as Uint8Array)
	const behind = before.replace(/(<p:sp>.*<\/p:sp>)(<p:graphicFrame>.*<\/p:graphicFrame>)/u, "$2$1")

	expect(behind).not.toBe(before)
	files[first] = strToU8(behind)
	deck = zipSync(files)
})

// Per slide, what the parts its frames name show: a diagram's text, a chart's series.
async function shownIn(bytes: Uint8Array): Promise<string[][]> {
	const entries = await entriesOf(bytes)
	const back = await open(bytes)

	return back.session.deck.slides.map(ref => {
		const name = node(back, ref).part.slice(1)
		const rels = decoded(entries.get(name.replace(/[^/]*$/u, "_rels/$&.rels")))

		return [...decoded(entries.get(name)).matchAll(/\sr:dm="([^"]*)"|<c:chart [^>]*r:id="([^"]*)"/gu)].map(([, data, chart]) => {
			const relationship = new RegExp(`<Relationship [^>]*Id="${data ?? chart ?? ""}"[^>]*>`, "u").exec(rels)?.[0] ?? ""
			const part = decoded(entries.get(`ppt/${/Target="\.\.\/([^"]*)"/u.exec(relationship)?.[1] ?? ""}`) ?? new Uint8Array(0))

			return NAMES.find(each => part.includes(`>${each}<`)) ?? "nothing"
		})
	})
}

// The diagram parts no part of the file relates.
async function looseDiagramParts(bytes: Uint8Array | undefined): Promise<string[]> {
	const entries = [...(await entriesOf(bytes ?? new Uint8Array(0)))]
	const related = entries.flatMap(([name, content]) => (name.endsWith(".rels") ? [decoded(content)] : [])).join("")

	return entries.flatMap(([name]) =>
		/^ppt\/diagrams\/[^/]+$/u.test(name) && !related.includes(`${name.slice(name.lastIndexOf("/") + 1)}"`) ? [name] : []
	)
}

async function check(bytes: Uint8Array | undefined, expected: readonly (readonly string[])[]): Promise<void> {
	if (bytes === undefined) throw new Error("not saved")

	expect(await danglingReferences(bytes)).toEqual([])
	expect(await shownIn(bytes)).toEqual(expected)
}

const shown = (drive: Drive): string[][] =>
	drive.session.deck.slides.map(ref => frames(node(drive, ref).shapes).map(({ name }) => name ?? ""))

async function saved(drive: Drive): Promise<void> {
	const expected = shown(drive)
	const { result, bytes } = await drive.save()

	expect(result).toMatchObject({ kind: "written" })
	await check(bytes, expected)
}

// A save whose upload ends only after `edit` ran, then lands.
async function savedDuring(drive: Drive, edit: () => Promise<void>): Promise<void> {
	const release = drive.drive.hold()
	const saving = drive.begin()

	await new Promise(resolve => setTimeout(resolve, 50))
	await edit()
	release()

	const { result, commit } = await saving

	expect(result).toMatchObject({ kind: "written" })
	await commit()
}

const duplicate = (drive: Drive, at: number): Promise<void> => run(drive, { family: "slide", kind: "duplicate", slide: slide(drive, at) })
const remove = (drive: Drive, at: number): Promise<void> => run(drive, { family: "slide", kind: "delete", slides: [slide(drive, at)] })
const take = (drive: Drive, at: number): Promise<void> =>
	run(drive, { family: "shape", kind: "delete", slide: slide(drive, at), shapes: [frameOn(drive, at).id] })
const move = (drive: Drive, at: number): Promise<void> => {
	const { id, xfrm: box } = frameOn(drive, at)

	return run(drive, {
		family: "shape",
		kind: "setXfrm",
		target: { slide: slide(drive, at), id },
		xfrm: { ...(box as Xfrm), x: (box as Xfrm).x + 36_000 }
	})
}

async function undo(drive: Drive, times = 1): Promise<void> {
	for (let k = 0; k < times; k++) expect(await drive.undo()).toMatchObject({ ok: true })
}

async function copied(drive: Drive, at: number): Promise<ShapeClip> {
	const taken = await clip(drive.context, { kind: "shapes", slide: slide(drive, at), shapes: [frameOn(drive, at).id] })

	if (!taken.ok || taken.clip.kind !== "shapes") throw new Error(JSON.stringify(taken))

	return taken.clip
}

const paste = (drive: Drive, taken: ShapeClip, at: number): Promise<void> =>
	run(drive, pasteShapesOp(taken, { slide: slide(drive, at), boxes: [], sameDeck: true, format: "pptx" }))

describe("pptx: a diagram put back on a slide or its copy, the save writing it under other relationships", () => {
	// A diagram on the first slide deleted, saved and put back: its shape reads from held markup.
	const putBack = async (): Promise<Drive> => {
		const drive = await open(deck)

		await take(drive, 0)
		await saved(drive)
		await undo(drive)

		return drive
	}

	it("moved after its copied slide was deleted, saved and put back", async () => {
		const drive = await putBack()

		await duplicate(drive, 0)
		await remove(drive, 1)
		await saved(drive)
		await undo(drive)
		await saved(drive)
		await move(drive, 1)
		await saved(drive)
		await move(drive, 1)
		await saved(drive)
	})

	it("moved and duplicated after its copied slide was cut, saved and pasted", async () => {
		const drive = await putBack()

		await duplicate(drive, 0)

		const cut = await clip(drive.context, { kind: "slides", slides: [slide(drive, 1)], cut: true })

		if (!cut.ok || cut.clip.kind !== "slides") throw new Error(JSON.stringify(cut))

		await remove(drive, 1)
		await saved(drive)

		for (const op of pasteSlidesOps(cut.clip, drive.session.deck.slides, 0, true) as DeckOp[]) await run(drive, op)

		await saved(drive)
		await move(drive, 1)
		await saved(drive)
		await run(drive, { family: "shape", kind: "duplicate", slide: slide(drive, 1), shapes: [frameOn(drive, 1).id], dx: 9, dy: 0 })
		await saved(drive)
	})

	it("moved after its delete on the copy of a saved copy is undone", async () => {
		const drive = await open(deck)
		const taken = await copied(drive, 0)

		await duplicate(drive, 0)
		await saved(drive)
		await duplicate(drive, 1)
		await take(drive, 2)
		await remove(drive, 2)
		await paste(drive, taken, 0)
		await paste(drive, taken, 1)
		await undo(drive)
		await saved(drive)
		await undo(drive, 3)
		await saved(drive)
		await move(drive, 2)
		await saved(drive)
	})
})

describe("pptx: a diagram put back or copied, once a save wrote it", () => {
	const made: Readonly<Record<string, (drive: Drive) => Promise<void>>> = {
		"moved in the file": drive => move(drive, 0),
		"put back": async drive => {
			await take(drive, 0)
			await saved(drive)
			await undo(drive)
		},
		pasted: async drive => paste(drive, await copied(drive, 0), 0),
		duplicated: drive =>
			run(drive, { family: "shape", kind: "duplicate", slide: slide(drive, 0), shapes: [frameOn(drive, 0).id], dx: 9, dy: 0 })
	}

	for (const [what, make] of Object.entries(made))
		it(`${what}, is duplicated and copied in a group`, async () => {
			const drive = await open(deck)

			await make(drive)
			await saved(drive)

			const shapes = node(drive, slide(drive, 0)).shapes
			const members = [shapes.find(({ name }) => name === "Box"), frames(shapes).at(-1)].map(shape => shape?.id ?? 0)

			await run(drive, { family: "shape", kind: "group", slide: slide(drive, 0), shapes: members, name: "Group" })

			const group = node(drive, slide(drive, 0)).shapes.find(({ kind }) => kind === "grpSp")?.id ?? 0

			await run(drive, { family: "shape", kind: "duplicate", slide: slide(drive, 0), shapes: [group], dx: 9, dy: 0 })
			expect(await clip(drive.context, { kind: "shapes", slide: slide(drive, 0), shapes: [group] })).toMatchObject({ ok: true })

			const { result, bytes } = await drive.save()

			expect(result).toMatchObject({ kind: "written" })
			await check(bytes, [
				Array.from({ length: ["moved in the file", "put back"].includes(what) ? 2 : 3 }, () => "Alpha"),
				["Beta"],
				["Gamma"],
				["Delta"]
			])
		})

	it("put back by an undo before the save of its second delete lands", async () => {
		const drive = await open(deck)

		await take(drive, 0)
		await saved(drive)
		await undo(drive)
		await saved(drive)
		await take(drive, 0)

		// Written, the session not yet on the file.
		const { result, commit } = await drive.begin()

		expect(result).toMatchObject({ kind: "written" })
		await undo(drive)
		await commit()
		await saved(drive)
		await move(drive, 0)
		await saved(drive)
		await duplicate(drive, 0)
		await saved(drive)
	})

	it("on the copy of the slide it was pasted on, deleted, and put back before that save lands", async () => {
		const drive = await open(deck)

		await paste(drive, await copied(drive, 0), 0)
		await duplicate(drive, 0)
		await saved(drive)

		const last = async (): Promise<void> =>
			run(drive, {
				family: "shape",
				kind: "delete",
				slide: slide(drive, 1),
				shapes: [frames(node(drive, slide(drive, 1)).shapes).at(-1)?.id ?? 0]
			})

		await last()

		const { result, commit } = await drive.begin()

		expect(result).toMatchObject({ kind: "written" })
		await undo(drive)
		await commit()
		await last()
		expect((await drive.save()).result).toMatchObject({ kind: "unchanged" })
	})

	it("grouped before the save of its delete lands, the group deleted, saved and put back", async () => {
		const drive = await open(deck)
		const shapes = (): readonly ShapeNode[] => node(drive, slide(drive, 0)).shapes

		await paste(drive, await copied(drive, 1), 0)
		await saved(drive)
		await take(drive, 0)

		const { result, commit } = await drive.begin()

		expect(result).toMatchObject({ kind: "written" })
		await undo(drive)
		await run(drive, {
			family: "shape",
			kind: "group",
			slide: slide(drive, 0),
			shapes: frames(shapes()).map(({ id }) => id),
			name: "Group"
		})
		await commit()

		const rest = [["Beta"], ["Gamma"], ["Delta"]]

		await check((await drive.save()).bytes, [["Alpha", "Beta"], ...rest])
		await run(drive, {
			family: "shape",
			kind: "delete",
			slide: slide(drive, 0),
			shapes: [shapes().find(({ kind }) => kind === "grpSp")?.id ?? 0]
		})
		await check((await drive.save()).bytes, [[], ...rest])
		await undo(drive)
		await check((await drive.save()).bytes, [["Alpha", "Beta"], ...rest])
	})
})

describe("pptx: the text of a copied diagram changed, saved and undone", () => {
	const copies: Readonly<Record<string, (drive: Drive) => Promise<void>>> = {
		duplicated: drive =>
			run(drive, { family: "shape", kind: "duplicate", slide: slide(drive, 0), shapes: [frameOn(drive, 0).id], dx: 9, dy: 0 }),
		pasted: async drive => paste(drive, await copied(drive, 0), 0)
	}
	const rest = [["Beta"], ["Gamma"], ["Delta"]]
	const last = (drive: Drive, at = 0): number => frames(node(drive, slide(drive, at)).shapes).at(-1)?.id ?? 0
	const retext = (drive: Drive, at = 0, replacement = "Beta"): Promise<void> =>
		run(drive, {
			family: "smartart",
			kind: "replace",
			target: { slide: slide(drive, at), id: last(drive, at) },
			query: "Alpha",
			replacement
		} as DeckOp)
	const shows = async (drive: Drive, second: string): Promise<void> => {
		const { result, bytes } = await drive.save()

		expect(result).toMatchObject({ kind: "written" })
		await check(bytes, [["Alpha", second], ...rest])
		expect(await looseDiagramParts(bytes)).toEqual([])
	}

	// A file as written here, and one whose diagrams have no drawing.
	const undrawn = (): Uint8Array => {
		const files = unzipSync(deck)

		for (const [name, content] of Object.entries(files)) {
			const drawing = /^ppt\/diagrams\/(?:_rels\/)?drawing/u.test(name)

			if (drawing) delete files[name]
			else if (/\.rels$|^ppt\/diagrams\/data|^\[Content/u.test(name))
				files[name] = strToU8(
					strFromU8(content)
						.replace(/<Relationship [^>]*diagrams\/drawing[^>]*>|<Override [^>]*diagrams\/drawing[^>]*>/gu, "")
						.replace(/<dgm:extLst>.*?<\/dgm:extLst>/gu, "")
				)
		}

		return zipSync(files)
	}

	for (const [what, copy] of Object.entries(copies))
		for (const drawn of [true, false])
			it(`${what}, ${drawn ? "with" : "without"} a drawing`, async () => {
				const bytes = drawn ? deck : undrawn()

				expect([...(await entriesOf(bytes)).keys()].some(name => name.startsWith("ppt/diagrams/drawing"))).toBe(drawn)

				const drive = await open(bytes)

				await copy(drive)
				await retext(drive)
				await shows(drive, "Beta")
				await undo(drive)
				await shows(drive, "Alpha")
				expect(await drive.redo()).toMatchObject({ ok: true })
				await shows(drive, "Beta")
				await move(drive, 0)
				await shows(drive, "Beta")
			})

	// What a session shows of each slide's diagrams, and what the next save writes of them.
	const diagrams = async (drive: Drive, expected: readonly (readonly string[])[]): Promise<void> => {
		const parts = pptxParts(drive.session.deck)
		const names = await Promise.all(
			drive.session.deck.slides.slice(0, expected.length).map(ref =>
				Promise.all(
					frames(node(drive, ref).shapes).map(async ({ frame }) => {
						const part = frame?.kind === "smartart" ? frame.data : ""
						const data = decoded(
							parts?.document(part)?.bytes ??
								releasedMediaBytes(drive.session.deck, part)?.bytes ??
								(await parts?.opc.read(part.slice(1))) ??
								new Uint8Array(0)
						)

						return NAMES.find(name => data.includes(`>${name}<`))
					})
				)
			)
		)

		expect(names).toEqual(expected)

		const { result, bytes } = await drive.save()

		expect(result).toMatchObject({ kind: "written" })
		await check(bytes, [...expected, ...rest])
	}
	const copyLast = (drive: Drive): Promise<void> =>
		run(drive, { family: "shape", kind: "duplicate", slide: slide(drive, 0), shapes: [last(drive)], dx: 9, dy: 0 })

	it("then copied itself: the copy has the text, the undo leaves it there alone", async () => {
		const drive = await open(deck)

		await copyLast(drive)
		await retext(drive)
		await copyLast(drive)
		await diagrams(drive, [["Alpha", "Beta", "Beta"]])
		await undo(drive, 2)
		await diagrams(drive, [["Alpha", "Alpha"]])
	})

	it("with the original deleted, saved and put back", async () => {
		const drive = await open(deck)

		await copyLast(drive)
		await retext(drive)
		await take(drive, 0)
		await diagrams(drive, [["Beta"]])
		await undo(drive)
		await diagrams(drive, [["Alpha", "Beta"]])
	})

	it("on a slide and on its copy, both saved before", async () => {
		const drive = await open(deck)

		await copyLast(drive)
		await duplicate(drive, 0)
		await saved(drive)
		await retext(drive)
		await retext(drive, 1, "Gamma")
		await diagrams(drive, [
			["Alpha", "Beta"],
			["Alpha", "Gamma"]
		])
	})

	it("a copy of an unsaved copy, on a copy of the slide", async () => {
		const drive = await open(deck)

		await copyLast(drive)
		await copyLast(drive)
		await retext(drive)
		await diagrams(drive, [["Alpha", "Alpha", "Beta"]])
		await duplicate(drive, 0)
		await diagrams(drive, [
			["Alpha", "Alpha", "Beta"],
			["Alpha", "Alpha", "Beta"]
		])
	})

	it("in place of the original, on a slide copied, deleted and saved, then all undone", async () => {
		const drive = await open(deck)

		await copyLast(drive)
		await take(drive, 0)
		await retext(drive)
		await duplicate(drive, 0)
		await run(drive, { family: "slide", kind: "delete", slides: [slide(drive, 0)] })
		await diagrams(drive, [["Beta"]])
		await undo(drive, 4)
		await check((await drive.save()).bytes, [["Alpha", "Alpha"], ...rest])
	})

	it("pasted on a copy of the slide, saved, then undone past the save", async () => {
		const drive = await open(deck)
		const taken = await copied(drive, 0)

		await duplicate(drive, 0)
		await paste(drive, taken, 1)
		await retext(drive)
		await retext(drive, 1)
		await diagrams(drive, [["Beta"], ["Alpha", "Beta"]])
		await copyLast(drive)
		await undo(drive, 3)
		await diagrams(drive, [["Alpha"], ["Alpha", "Alpha"]])
	})

	it("on a slide copied while a save uploads", async () => {
		const drive = await open(deck)
		const taken = await copied(drive, 0)

		// The slide's own diagram held as markup, for the slide to be copied while the save is under way.
		await take(drive, 0)
		await paste(drive, taken, 0)
		await paste(drive, taken, 0)

		const { result, commit } = await drive.begin()

		expect(result).toMatchObject({ kind: "written" })
		await duplicate(drive, 0)
		await retext(drive)
		await commit()
		await diagrams(drive, [
			["Alpha", "Beta"],
			["Alpha", "Alpha"]
		])
	})

	it("in a group, grouped with its copy, saved and undone", async () => {
		const drive = await open(deck)
		const shapes = (): readonly ShapeNode[] => node(drive, slide(drive, 0)).shapes
		const group = (): Promise<void> =>
			run(drive, { family: "shape", kind: "group", slide: slide(drive, 0), shapes: shapes().map(({ id }) => id), name: "Group" })

		await group()
		await check((await drive.save()).bytes, [["Alpha"], ...rest])
		await run(drive, { family: "shape", kind: "duplicate", slide: slide(drive, 0), shapes: [shapes()[0]?.id ?? 0], dx: 9, dy: 0 })
		await group()
		await check((await drive.save()).bytes, [["Alpha", "Alpha"], ...rest])
		await undo(drive)
		await check((await drive.save()).bytes, [["Alpha", "Alpha"], ...rest])

		const { id, xfrm: box } = shapes()[0] as ShapeNode

		await run(drive, {
			family: "shape",
			kind: "setXfrm",
			target: { slide: slide(drive, 0), id },
			xfrm: { ...(box as Xfrm), x: (box as Xfrm).x + 36_000 }
		})
		await check((await drive.save()).bytes, [["Alpha", "Alpha"], ...rest])
	})

	it("grouped, the group undone while it uploads", async () => {
		const drive = await open(deck)
		const { id } = frameOn(drive, 0)

		await copies["duplicated"]?.(drive)
		await run(drive, {
			family: "shape",
			kind: "setAction",
			target: { slide: slide(drive, 0), id },
			trigger: "click",
			action: { kind: "slide", slide: slide(drive, 0) }
		})
		await run(drive, { family: "slide", kind: "hide", slides: [slide(drive, 0)], hidden: true })
		await retext(drive)
		await shows(drive, "Beta")
		await undo(drive)
		await run(drive, { family: "shape", kind: "group", slide: slide(drive, 0), shapes: [id, last(drive)], name: "Group" })
		await savedDuring(drive, () => undo(drive))
		await shows(drive, "Alpha")
	})
})

describe("pptx: a slide with a diagram or chart deleted, saved, put back and copied", () => {
	it("leaves no diagram part behind once its copy has its own", async () => {
		const drive = await open(deck)

		await run(drive, { family: "shape", kind: "duplicate", slide: slide(drive, 0), shapes: [frameOn(drive, 0).id], dx: 9, dy: 0 })
		await duplicate(drive, 0)
		await saved(drive)
		await remove(drive, 0)

		const { bytes } = await drive.save()

		await check(bytes, [["Alpha", "Alpha"], ["Beta"], ["Gamma"], ["Delta"]])
		expect(await looseDiagramParts(bytes)).toEqual([])
		await undo(drive)
		await saved(drive)
	})

	for (const at of [0, 3])
		it(NAMES[at] as string, async () => {
			const drive = await open(deck)

			await remove(drive, at)
			await saved(drive)
			await undo(drive)
			await duplicate(drive, at)
			await duplicate(drive, at)
			await saved(drive)
			for (const copy of [at, at + 1, at + 2]) await move(drive, copy)
			await saved(drive)
		})
})

describe("pptx: a chart deleted on a copied slide before the copy is saved", () => {
	it("is put back after the save, moved and duplicated", async () => {
		const drive = await open(deck)

		await duplicate(drive, 3)
		await take(drive, 4)
		await saved(drive)
		await undo(drive)
		await saved(drive)
		await move(drive, 4)
		await saved(drive)
		await run(drive, { family: "shape", kind: "duplicate", slide: slide(drive, 4), shapes: [frameOn(drive, 4).id], dx: 9, dy: 0 })
		await saved(drive)
	})

	it("is put back after the original was deleted with it", async () => {
		const drive = await open(deck)

		await duplicate(drive, 3)
		await take(drive, 4)
		await remove(drive, 3)
		await saved(drive)
		await undo(drive, 2)
		await saved(drive)
	})

	it("is put back with its slide, deleted after the save", async () => {
		const drive = await open(deck)

		await duplicate(drive, 3)
		await take(drive, 4)
		await saved(drive)
		await remove(drive, 4)
		await saved(drive)
		await undo(drive, 2)
		await saved(drive)
	})
})

describe("pptx: a diagram or chart pasted while a save adds parts of its own", () => {
	const uploads: Readonly<Record<string, (drive: Drive) => Promise<void>>> = {
		"a copied slide's": drive => duplicate(drive, 0),
		"two copied slides', the diagram of one deleted": async drive => {
			await duplicate(drive, 0)
			await take(drive, 1)
			await duplicate(drive, 3)
		},
		"a copied chart slide's": drive => duplicate(drive, 3)
	}

	const related: Readonly<Record<string, DeckOp["family"]>> = { "first notes": "notes", "a link to a slide": "shape" }

	for (const [what, family] of Object.entries(related))
		for (const at of [0, 1])
			it(`onto ${at === 0 ? "the slide" : "a copy of the slide"} the save gives ${what}`, async () => {
				const drive = await open(deck)
				const taken = await copied(drive, 0)
				const box = node(drive, slide(drive, 0)).shapes.find(({ name }) => name === "Box")?.id ?? 0

				await run(
					drive,
					family === "notes"
						? {
								family,
								kind: "setNotes",
								slide: slide(drive, 0),
								body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Said", rPr: {} }] }] } as never
							}
						: {
								family: "shape",
								kind: "setAction",
								target: { slide: slide(drive, 0), id: box },
								trigger: "click",
								action: { kind: "slide", slide: slide(drive, 2) }
							}
				)
				if (at === 1) await duplicate(drive, 0)

				await savedDuring(drive, () => paste(drive, taken, at))
				await saved(drive)
				await move(drive, at)
				await saved(drive)
			})

	it("onto a copy made while the slide is given first notes, then copied itself", async () => {
		const drive = await open(deck)
		const taken = await copied(drive, 0)

		// Its own diagram held as markup, for the slide to be copied while the save is under way.
		await take(drive, 0)
		await paste(drive, taken, 0)
		await saved(drive)
		await run(drive, {
			family: "notes",
			kind: "setNotes",
			slide: slide(drive, 0),
			body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Said", rPr: {} }] }] } as never
		})

		// Written, the session not yet on the file.
		const { result, commit } = await drive.begin()

		expect(result).toMatchObject({ kind: "written" })
		await duplicate(drive, 0)
		await paste(drive, taken, 1)
		await commit()

		const pasted = frames(node(drive, slide(drive, 1)).shapes).at(-1)?.id ?? 0

		await run(drive, { family: "shape", kind: "duplicate", slide: slide(drive, 1), shapes: [pasted], dx: 9, dy: 0 })
		expect(await clip(drive.context, { kind: "shapes", slide: slide(drive, 1), shapes: [pasted] })).toMatchObject({ ok: true })
		await saved(drive)
	})

	for (const [what, edit] of Object.entries(uploads))
		for (const at of [1, 3])
			it(`${NAMES[at] as string}, ${what}`, async () => {
				const drive = await open(deck)
				const taken = await copied(drive, at)

				await edit(drive)
				await savedDuring(drive, () => paste(drive, taken, 2))
				await saved(drive)
			})
})
