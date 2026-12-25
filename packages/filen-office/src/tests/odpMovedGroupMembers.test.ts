import { describe, expect, it } from "vitest"
import { chartEditOp, insertChartOp, sampleChartCells } from "../core/presentation/edit/commands/chart"
import { insertPictureOp, insertTableOp } from "../core/presentation/edit/commands/insert"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { viewCapability } from "../dom/presentation/engine/view"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { image } from "./presentationObjectsFixtures"

// A picture, table or chart not saved yet (or a chart of the file, edited) grouped and the group then changed: ODF has
// no group transform, so each member is written at the box its group places it at.

type Drive = Awaited<ReturnType<typeof driveSession>>

const BOX: Xfrm = { x: 2_000_000, y: 1_000_000, cx: 3_000_000, cy: 1_500_000, rot: 0, flipH: false, flipV: false }
const RECT = '<draw:rect draw:name="Box" svg:x="1cm" svg:y="1cm" svg:width="2cm" svg:height="2cm"/>'
const CELLS = sampleChartCells({ categories: ["A", "B"], series: ["North"] })

const slide = (d: Drive): SlideRef => d.session.deck.slides[0] as SlideRef
const shapes = (d: Drive): readonly ShapeNode[] => (d.session.deck.nodes.get(slide(d)) as SlideNode).shapes

async function run(d: Drive, op: DeckOp | string | undefined): Promise<void> {
	if (op === undefined || typeof op === "string") throw new Error(op ?? "no op")

	expect(await d.command(op)).toMatchObject({ ok: true })
}

async function open(bytes: Uint8Array): Promise<Drive> {
	const d = await driveSession(bytes, "odp")

	await viewCapability.render(d.context, d.session.deck.slides)

	return d
}

async function reopened(d: Drive): Promise<Drive> {
	const { result, bytes } = await d.save()

	expect(result).toMatchObject({ kind: "written" })

	return open(bytes ?? new Uint8Array())
}

const fresh = (): Promise<Drive> => open(odpBytes({ body: `<draw:page draw:name="One" draw:master-page-name="M">${RECT}</draw:page>` }))
const withChart = async (d: Drive): Promise<Drive> => {
	await run(d, insertChartOp(d.session.deck, slide(d), 0, "column", CELLS, undefined, BOX))

	return d
}

const MEMBERS: Readonly<Record<string, () => Promise<Drive>>> = {
	"a new picture": async () => {
		const d = await fresh()

		await run(d, insertPictureOp(d.session.deck, slide(d), image(40, 20), 0, undefined, BOX))

		return d
	},
	"a new table": async () => {
		const d = await fresh()

		await run(d, insertTableOp(d.session.deck, slide(d), 2, 2, 0))

		return d
	},
	"a new chart": async () => withChart(await fresh()),
	"an edited chart": async () => {
		const d = await reopened(await withChart(await fresh()))
		const chart = shapes(d).find(({ frame }) => frame?.kind === "chart") as ShapeNode

		await run(d, chartEditOp({ slide: slide(d), id: chart.id }, { kind: "title", text: "Retitled" }))

		return d
	}
}

const centre = ({ x, y, cx, cy }: Xfrm): readonly [number, number] => [Math.round((x + cx / 2) / 1000), Math.round((y + cy / 2) / 1000)]

describe("a group with a member not saved yet", () => {
	for (const [what, make] of Object.entries(MEMBERS))
		for (const [how, change, place] of [
			["moved", (box: Xfrm) => ({ ...box, x: box.x + 360_000 }), ([x, y]: readonly [number, number]) => [x + 360, y]],
			[
				"turned half round",
				(box: Xfrm) => ({ ...box, rot: 10_800_000 }),
				([x, y]: readonly [number, number], [cx, cy]: readonly [number, number]) => [2 * cx - x, 2 * cy - y]
			]
		] as const)
			it(`${what}, ${how}`, async () => {
				const d = await make()

				await run(d, { family: "shape", kind: "group", slide: slide(d), shapes: shapes(d).map(({ id }) => id), name: "Group" })

				const group = shapes(d)[0] as ShapeNode
				const box = group.xfrm as Xfrm
				const before = (group.children ?? []).map(({ xfrm }) => centre(xfrm as Xfrm))

				await run(d, { family: "shape", kind: "setXfrm", target: { slide: slide(d), id: group.id }, xfrm: change(box) })

				const read = shapes(await reopened(d))[0] as ShapeNode
				const after = (read.children ?? []).map(({ xfrm }) => centre(xfrm as Xfrm))

				expect(read.children?.map(({ kind, frame }) => [kind, frame?.kind])).toEqual(
					group.children?.map(({ kind, frame }) => [kind, frame?.kind])
				)
				for (const [k, at] of before.entries()) {
					const [x, y] = place(at, centre(box))

					expect(Math.abs((after[k]?.[0] ?? 0) - (x ?? 0))).toBeLessThanOrEqual(2)
					expect(Math.abs((after[k]?.[1] ?? 0) - (y ?? 0))).toBeLessThanOrEqual(2)
				}
			})

	// (A chart of a page is not duplicated.)
	for (const what of ["a new picture", "a new table"])
		for (const [how, change] of [
			["", undefined],
			["turned, ", (box: Xfrm) => ({ ...box, rot: 10_800_000 })],
			["resized, ", (box: Xfrm) => ({ ...box, cx: box.cx * 2, cy: box.cy * 2 })]
		] as const)
			it(`${what}, saved, ${how}duplicated`, async () => {
				const d = await (MEMBERS[what] as () => Promise<Drive>)()

				await run(d, { family: "shape", kind: "group", slide: slide(d), shapes: shapes(d).map(({ id }) => id), name: "Group" })
				expect((await d.save()).result).toMatchObject({ kind: "written" })

				const group = (): ShapeNode => shapes(d)[0] as ShapeNode

				if (change !== undefined)
					await run(d, {
						family: "shape",
						kind: "setXfrm",
						target: { slide: slide(d), id: group().id },
						xfrm: change(group().xfrm as Xfrm)
					})
				await run(d, { family: "shape", kind: "duplicate", slide: slide(d), shapes: [group().id], dx: 360_000, dy: 720_000 })

				const read = shapes(await reopened(d))
				const kinds = (shape: ShapeNode | undefined): unknown => shape?.children?.map(({ kind, frame }) => [kind, frame?.kind])

				expect(read).toHaveLength(2)
				expect(kinds(read[0])).toEqual(kinds(group()))
				expect(kinds(read[1])).toEqual(kinds(group()))

				for (const [k, member] of (read[0]?.children ?? []).entries()) {
					const [x, y] = centre(member.xfrm as Xfrm)
					const [cx, cy] = centre(read[1]?.children?.[k]?.xfrm as Xfrm)

					expect(Math.abs(cx - x - 360)).toBeLessThanOrEqual(2)
					expect(Math.abs(cy - y - 720)).toBeLessThanOrEqual(2)
				}

				await d.undo()
				expect((await d.save()).result).toMatchObject({ kind: "written" })
			})
})
