import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { chartEditOp, insertChartOp, sampleChartCells } from "../core/presentation/edit/commands/chart"
import type { ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { viewCapability } from "../dom/presentation/engine/view"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"

// A slide holding a chart from the file (its object a directory of the package), duplicated and saved before either
// chart is edited: the copy's frame names an object of its own (Object N, a name no package of the session had), so
// editing one chart after a reopen leaves the other as it was.

type Drive = Awaited<ReturnType<typeof driveSession>>

const CELLS = sampleChartCells({ categories: ["A", "B", "C"], series: ["North", "South"] })

async function chartDeck(): Promise<Uint8Array> {
	const d = await driveSession(odpBytes({ body: '<draw:page draw:name="One" draw:master-page-name="M"></draw:page>' }), "odp")

	expect((await d.command(insertChartOp(d.session.deck, d.session.deck.slides[0] as SlideRef, 0, "column", CELLS))).ok).toBe(true)

	return written(d)
}

async function written(d: Drive): Promise<Uint8Array> {
	const outcome = await d.save()

	if (outcome.result.kind !== "written" || outcome.bytes === undefined) throw new Error(JSON.stringify(outcome.result))

	return outcome.bytes
}

async function chartOf(d: Drive, slide: SlideRef): Promise<ShapeNode> {
	await viewCapability.render(d.context, [slide])

	const shape = (d.session.deck.nodes.get(slide) as SlideNode).shapes.find(each => each.frame?.kind === "chart")

	if (shape === undefined) throw new Error("no chart")

	return shape
}

// Each page's chart object directory, as its frame names it.
function objectsOf(bytes: Uint8Array): string[] {
	const content = strFromU8(unzipSync(bytes)["content.xml"] as Uint8Array)

	return [...content.matchAll(/<draw:object [^>]*xlink:href="\.\/([^"]+)"/gu)].map(match => match[1] ?? "")
}

function titleIn(bytes: Uint8Array, object: string): string {
	const xml = strFromU8(unzipSync(bytes)[`${object}/content.xml`] as Uint8Array)

	return xml.includes("Retitled") ? "Retitled" : "base"
}

describe("a file's chart on a duplicated slide, saved before either chart is edited", () => {
	it("writes the copy's frame naming an object of its own, so an edit of one chart after a reopen leaves the other", async () => {
		const source = await chartDeck()
		const d = await driveSession(source, "odp")
		const first = d.session.deck.slides[0] as SlideRef

		await chartOf(d, first)
		expect((await d.command({ family: "slide", kind: "duplicate", slide: first })).ok).toBe(true)

		const saved = await written(d)
		const objects = objectsOf(saved)
		const entries = Object.keys(unzipSync(saved))

		expect(objects).toHaveLength(2)
		expect(new Set(objects).size).toBe(2)
		for (const object of objects) expect(entries).toContain(`${object}/content.xml`)

		const manifest = strFromU8(unzipSync(saved)["META-INF/manifest.xml"] as Uint8Array)

		for (const object of objects) expect(manifest).toContain(`manifest:full-path="${object}/"`)

		const reopened = await driveSession(saved, "odp")
		const slide = reopened.session.deck.slides[0] as SlideRef
		const chart = await chartOf(reopened, slide)

		expect((await reopened.command(chartEditOp({ slide, id: chart.id }, { kind: "title", text: "Retitled" }))).ok).toBe(true)

		const edited = await written(reopened)
		const after = objectsOf(edited)

		expect(after.map(object => titleIn(edited, object))).toEqual(["Retitled", "base"])
	})

	it("writes the same bytes for the duplicate saved again after an undo and a redo", async () => {
		const d = await driveSession(await chartDeck(), "odp")
		const first = d.session.deck.slides[0] as SlideRef

		await chartOf(d, first)
		expect((await d.command({ family: "slide", kind: "duplicate", slide: first })).ok).toBe(true)

		const once = await written(d)

		expect((await d.undo()).ok).toBe(true)
		await written(d)
		expect((await d.redo()).ok).toBe(true)

		const again = await written(d)

		expect(Buffer.from(again).equals(Buffer.from(once))).toBe(true)
	})

	it("writes an object of its own for a copy made while a save uploads", async () => {
		const d = await driveSession(await chartDeck(), "odp")
		const first = d.session.deck.slides[0] as SlideRef

		await chartOf(d, first)
		expect((await d.command({ family: "slide", kind: "hide", slides: [first], hidden: true })).ok).toBe(true)

		const release = d.drive.hold()
		const begun = d.begin()

		await expect.poll(() => d.drive.received).toBeGreaterThan(0)
		expect((await d.command({ family: "slide", kind: "duplicate", slide: first })).ok).toBe(true)
		release()
		await (await begun).commit()

		const saved = await written(d)

		expect(objectsOf(saved)).toHaveLength(2)
		expect(new Set(objectsOf(saved)).size).toBe(2)

		const reopened = await driveSession(saved, "odp")
		const slide = reopened.session.deck.slides[0] as SlideRef
		const chart = await chartOf(reopened, slide)

		expect((await reopened.command(chartEditOp({ slide, id: chart.id }, { kind: "title", text: "Retitled" }))).ok).toBe(true)

		const edited = await written(reopened)

		expect(objectsOf(edited).map(object => titleIn(edited, object))).toEqual(["Retitled", "base"])
		expect((await d.save()).result.kind).toBe("unchanged")
	})

	it("keeps the copy's own chart when a size change made before its first save is undone after it", async () => {
		const d = await driveSession(await chartDeck(), "odp")
		const first = d.session.deck.slides[0] as SlideRef

		await chartOf(d, first)
		expect((await d.command({ family: "slide", kind: "duplicate", slide: first })).ok).toBe(true)

		const second = d.session.deck.slides[1] as SlideRef
		const box = (await chartOf(d, second)).xfrm

		expect((await d.command({ family: "design", kind: "setSize", cx: 9_144_000, cy: 6_858_000, scale: "ensureFit" })).ok).toBe(true)
		expect((await chartOf(d, second)).xfrm).not.toEqual(box)

		const objects = objectsOf(await written(d))

		expect(new Set(objects).size).toBe(2)
		expect((await d.undo()).ok).toBe(true)
		expect((await chartOf(d, second)).xfrm).toEqual(box)
		expect(objectsOf(await written(d))).toEqual(objects)
		expect(
			(await d.command(chartEditOp({ slide: second, id: (await chartOf(d, second)).id }, { kind: "title", text: "Retitled" }))).ok
		).toBe(true)

		const edited = await written(d)

		expect(objectsOf(edited).map(object => titleIn(edited, object))).toEqual(["base", "Retitled"])
	})

	it("saves a slide restored after a save and its copy, each with its chart", async () => {
		const d = await driveSession(await chartDeck(), "odp")
		const first = d.session.deck.slides[0] as SlideRef

		await chartOf(d, first)

		const layout = (d.session.deck.nodes.get(first) as SlideNode).parent as SlideRef

		expect((await d.command({ family: "slide", kind: "add", at: 1, layout })).ok).toBe(true)
		expect((await d.command({ family: "slide", kind: "delete", slides: [first] })).ok).toBe(true)
		await written(d)
		expect((await d.undo()).ok).toBe(true)
		expect((await d.command({ family: "slide", kind: "duplicate", slide: first })).ok).toBe(true)

		const saved = await written(d)
		const reopened = await driveSession(saved, "odp")

		expect(new Set(objectsOf(saved)).size).toBe(2)

		const frames = await Promise.all(
			reopened.session.deck.slides.slice(0, 2).map(async ref => (await chartOf(reopened, ref)).frame?.kind)
		)

		expect(frames).toEqual(["chart", "chart"])
	})
})

// The object an undo brings back is no entry of the package any more: its content.xml is written with the entries added
// again, never as a replacement of one the package lacks.
describe("a file's chart edited, deleted and put back by an undo past a save", () => {
	for (const what of ["shape", "slide"] as const)
		for (const [name, savedFirst, other] of [
			["saved at once", false, false],
			["with another edit before the save", false, true],
			["the title saved first and undone too", true, true]
		] as const)
			it(`its ${what} deleted, ${name}`, async () => {
				const d = await driveSession(await chartDeck(), "odp")
				const slide = d.session.deck.slides[0] as SlideRef
				const chart = await chartOf(d, slide)
				const layout = (d.session.deck.nodes.get(slide) as SlideNode).parent as SlideRef
				const title = async (text: string): Promise<void> => {
					const target = { slide, id: (await chartOf(d, slide)).id }

					expect((await d.command(chartEditOp(target, { kind: "title", text }))).ok).toBe(true)
				}

				expect((await d.command({ family: "slide", kind: "add", at: 1, layout })).ok).toBe(true)
				await title("Retitled")
				if (savedFirst) await written(d)
				expect(
					(
						await d.command(
							what === "shape"
								? { family: "shape", kind: "delete", slide, shapes: [chart.id] }
								: { family: "slide", kind: "delete", slides: [slide] }
						)
					).ok
				).toBe(true)

				const without = await written(d)

				expect(objectsOf(without)).toEqual([])
				expect(Object.keys(unzipSync(without)).filter(entry => entry.startsWith("Object"))).toEqual([])
				expect((await d.undo()).ok).toBe(true)
				if (savedFirst) expect((await d.undo()).ok).toBe(true)

				if (other)
					expect(
						(await d.command({ family: "slide", kind: "hide", slides: [d.session.deck.slides[1] as SlideRef], hidden: true }))
							.ok
					).toBe(true)

				const back = await written(d)
				const [object = ""] = objectsOf(back)

				expect(objectsOf(back)).toHaveLength(1)
				expect(titleIn(back, object)).toBe(savedFirst ? "base" : "Retitled")

				const manifest = strFromU8(unzipSync(back)["META-INF/manifest.xml"] as Uint8Array)

				for (const path of [`${object}/`, `${object}/content.xml`])
					expect(manifest.split(`manifest:full-path="${path}"`), path).toHaveLength(2)

				const reopened = await driveSession(back, "odp")

				expect((await chartOf(reopened, reopened.session.deck.slides[0] as SlideRef)).frame?.kind).toBe("chart")

				// It edits, deletes and comes back again.
				await title("Retitled")

				const again = await written(d)

				expect(objectsOf(again).map(each => titleIn(again, each))).toEqual(["Retitled"])
				expect((await d.command({ family: "shape", kind: "delete", slide, shapes: [chart.id] })).ok).toBe(true)
				expect(objectsOf(await written(d))).toEqual([])
				expect((await d.undo()).ok).toBe(true)
				expect((await d.undo()).ok).toBe(true)

				const last = await written(d)

				expect(objectsOf(last).map(each => titleIn(last, each))).toEqual([savedFirst ? "base" : "Retitled"])
				expect((await d.save()).result.kind).toBe("unchanged")
			})

	it("resized with the slide after it came back, that undone past a save too", async () => {
		const d = await driveSession(await chartDeck(), "odp")
		const slide = d.session.deck.slides[0] as SlideRef
		const chart = await chartOf(d, slide)

		expect((await d.command({ family: "shape", kind: "delete", slide, shapes: [chart.id] })).ok).toBe(true)
		expect(objectsOf(await written(d))).toEqual([])
		expect((await d.undo()).ok).toBe(true)
		expect((await d.command({ family: "design", kind: "setSize", cx: 9_144_000, cy: 6_858_000, scale: "ensureFit" })).ok).toBe(true)
		expect(objectsOf(await written(d))).toHaveLength(1)
		expect((await d.undo()).ok).toBe(true)

		const reopened = await driveSession(await written(d), "odp")
		const { x, y, cx, cy } = (await chartOf(reopened, reopened.session.deck.slides[0] as SlideRef)).xfrm ?? { x: 0, y: 0, cx: 0, cy: 0 }
		const near = (value: number): number => Math.round(value / 1000)

		expect([x, y, cx, cy].map(near)).toEqual(
			[chart.xfrm?.x, chart.xfrm?.y, chart.xfrm?.cx, chart.xfrm?.cy].map(value => near(value ?? 0))
		)
	})
})
