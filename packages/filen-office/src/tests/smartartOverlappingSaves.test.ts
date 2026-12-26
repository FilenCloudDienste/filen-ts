import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { review } from "../dom/presentation/engine/review"
import { smartartCapability } from "../dom/presentation/engine/smartart"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { danglingReferences, partsOf, text as decoded } from "./pptxWriteFixtures"
import { diagramRenderer, frameIn, written } from "./smartartDriveFixtures"

// A diagram edited around two saves of a package too large to keep, the first one committed while the second uploads:
// each save's landing binds what that save wrote, so the last text stays in the file.

type Drive = Awaited<ReturnType<typeof driveSession>>

const BOX: Xfrm = { x: 1_000_000, y: 1_000_000, cx: 6_000_000, cy: 3_000_000, rot: 0, flipH: false, flipV: false }
const DECK = buildPptx({
	slides: [{ shapes: sp(2, "Box", undefined, xfrm(100_000, 100_000, 3_000_000, 500_000), body(para("P"))) }]
})

async function opened(bytes: Uint8Array): Promise<{ readonly d: Drive; readonly slide: SlideRef }> {
	const d = await driveSession(bytes, "pptx", [], { commitWaitMs: 20, inMemoryLimit: 0 })
	const slide = d.session.deck.slides[0] as SlideRef

	diagramRenderer(d.session)
	await review(d.context, slide)

	return { d, slide }
}

const shapesOf = (d: Drive, slide: SlideRef): readonly ShapeNode[] => (d.session.deck.nodes.get(slide) as SlideNode).shapes

async function run(d: Drive, op: DeckOp): Promise<void> {
	expect(await d.command(op)).toMatchObject({ ok: true })
}

const insert = (d: Drive, slide: SlideRef): Promise<void> =>
	run(d, {
		family: "smartart",
		kind: "insert",
		slide,
		shape: { id: 0, name: "Diagram", hidden: false, kind: "frame", xfrm: BOX },
		layout: { uniqueId: "urn:filen:smartart:layout:list-basic", source: "gallery" },
		texts: ["Alpha", "Beta"]
	})

async function move(d: Drive, slide: SlideRef): Promise<void> {
	const box = shapesOf(d, slide).find(({ name }) => name === "Box") as ShapeNode

	await run(d, {
		family: "shape",
		kind: "setXfrm",
		target: { slide, id: box.id },
		xfrm: { ...(box.xfrm as Xfrm), x: (box.xfrm as Xfrm).x + 12_700 }
	})
}

// The first node of the slide's diagram: its frame and the node's id.
async function firstNode(d: Drive, slide: SlideRef): Promise<{ readonly target: { slide: SlideRef; id: number }; readonly node: string }> {
	const target = { slide, id: (frameIn(shapesOf(d, slide)) as ShapeNode).id }

	return { target, node: (await smartartCapability.info(d.session, target)).nodes[0]?.id as string }
}

const retext = async (d: Drive, slide: SlideRef, text: string): Promise<void> =>
	run(d, { family: "smartart", kind: "setNodeText", ...(await firstNode(d, slide)), text })

async function add(d: Drive, slide: SlideRef, text: string): Promise<void> {
	const { target, node } = await firstNode(d, slide)

	await run(d, { family: "smartart", kind: "addNode", target, relativeTo: node, position: "after", text })
}

// The words of each diagram's data in a file, every reference in it resolving.
async function wordsIn(bytes: Uint8Array): Promise<string[][]> {
	expect(await danglingReferences(bytes)).toEqual([])

	return [...(await partsOf(bytes))]
		.filter(([name]) => /^ppt\/diagrams\/data\d*\.xml$/u.test(name))
		.map(([, data]) => [...decoded(data).matchAll(/<a:t>([^<]+)<\/a:t>/gu)].map(([, word]) => word ?? ""))
}

async function overlapped(d: Drive, between: () => Promise<unknown>, uploading: () => Promise<unknown>): Promise<Uint8Array> {
	const name = d.drive.current
	const file = d.drive.files.get(name) as Uint8Array
	const first = await d.begin()

	expect(first.result.kind).toBe("written")
	// The drive keeps the file the second save still reads.
	d.drive.files.set(name, file)
	await between()

	const release = d.drive.hold()
	const saving = d.begin()

	await new Promise(resolve => setTimeout(resolve, 200))
	await first.commit()
	await uploading()
	release()

	const second = await saving

	expect(second.result.kind).toBe("written")
	await second.commit()

	return second.bytes ?? new Uint8Array()
}

const nothing = (): Promise<void> => Promise.resolve()

describe("a diagram edited around two saves, the first committed while the second uploads", () => {
	const CASES: readonly (readonly [
		what: string,
		before: (d: Drive, slide: SlideRef) => Promise<void>,
		between: (d: Drive, slide: SlideRef) => Promise<void>,
		words: readonly string[]
	])[] = [
		["a node's text between them", move, (d, slide) => retext(d, slide, "Second"), ["Second", "Beta"]],
		["a node added between them", move, (d, slide) => add(d, slide, "Added"), ["Alpha", "Added", "Beta"]],
		["its text before each", (d, slide) => retext(d, slide, "First"), (d, slide) => retext(d, slide, "Second"), ["Second", "Beta"]],
		["its text before the first", (d, slide) => retext(d, slide, "First"), move, ["First", "Beta"]]
	]

	for (const [what, before, between, words] of CASES)
		it(`keeps the last text: ${what}`, async () => {
			const made = await opened(DECK)

			await insert(made.d, made.slide)

			const { d, slide } = await opened(await written(made.d))

			await before(d, slide)
			expect((await wordsIn(await overlapped(d, () => between(d, slide), nothing)))[0]?.toSorted()).toEqual([...words].sort())
			await move(d, slide)
			expect((await wordsIn(await written(d))).map(each => each.toSorted())).toEqual([[...words].sort()])
			await retext(d, slide, "Last")
			await written(d)
			expect(await d.undo()).toMatchObject({ ok: true })
			expect((await wordsIn(await written(d))).map(each => each.toSorted())).toEqual([[...words].sort()])
		})

	it("keeps the text of an edit undone while the second uploads", async () => {
		const made = await opened(DECK)

		await insert(made.d, made.slide)

		const { d, slide } = await opened(await written(made.d))

		await retext(d, slide, "First")
		await overlapped(
			d,
			() => retext(d, slide, "Second"),
			() => d.undo()
		)
		expect((await wordsIn(await written(d))).map(each => each.toSorted())).toEqual([["Beta", "First"]])
	})

	for (const edited of [false, true])
		it(`keeps one inserted before the first${edited ? " and edited between them" : ""} once, with its text`, async () => {
			const { d, slide } = await opened(DECK)

			await insert(d, slide)
			await overlapped(d, () => (edited ? retext(d, slide, "Second") : move(d, slide)), nothing)
			await move(d, slide)
			expect((await wordsIn(await written(d))).map(each => each.toSorted())).toEqual([
				edited ? ["Beta", "Second"] : ["Alpha", "Beta"]
			])
			await retext(d, slide, "Last")
			expect((await wordsIn(await written(d))).map(each => each.toSorted())).toEqual([["Beta", "Last"]])
		})
})
