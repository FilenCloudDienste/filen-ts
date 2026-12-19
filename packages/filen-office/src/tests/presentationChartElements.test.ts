import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import {
	INSERT_CHART_TYPES,
	chartAxisTitleEdit,
	chartAxisVisibleEdit,
	chartEditOp,
	chartGridlinesEdit,
	insertChartOp,
	sampleChartCells
} from "../core/presentation/edit/commands/chart"
import type { ShapeRef, SlideNode, SlideRef } from "../core/presentation/model"
import type { ChartAxisInfo, ChartInfo } from "../core/xlsx/charts/model"
import { chartData } from "../dom/presentation/engine/chart"
import { viewCapability } from "../dom/presentation/engine/view"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"

// The Chart tab's element edits (axes, axis titles, gridlines) and Insert ▸ Chart's layouts, through the engine on
// both formats: each is one op the chart reads back.

const CELLS = sampleChartCells({ categories: ["A", "B", "C", "D"], series: ["North", "South", "West"] })

function deckOf(format: "odp" | "pptx"): Uint8Array {
	return format === "odp"
		? odpBytes({
				body: '<draw:page draw:name="One" draw:master-page-name="M"><draw:frame draw:name="T" svg:x="1cm" svg:y="1cm" svg:width="5cm" svg:height="2cm"><draw:text-box><text:p>Charts</text:p></draw:text-box></draw:frame></draw:page>'
			})
		: buildPptx({
				slides: [{ shapes: sp(2, "TextBox 1", undefined, xfrm(100_000, 100_000, 3_000_000, 500_000), body(para("Charts"))) }]
			})
}

type Drive = Awaited<ReturnType<typeof driveSession>>

interface SavedChart {
	// The saved chart's own markup: the pptx chart part, or the ODP chart object.
	markup: string
	// Each axis of the chart read back from the saved file, in axis order.
	axes: Pick<ChartAxisInfo, "kind" | "title" | "majorGridlines" | "visible">[]
}

function axesOf(info: ChartInfo): SavedChart["axes"] {
	return info.axes.map(({ kind, title, majorGridlines, visible }) => ({ kind, title, majorGridlines, visible }))
}

async function savedChart(d: Drive, format: "odp" | "pptx"): Promise<SavedChart> {
	const out = await d.save()

	if (out.bytes === undefined) throw new Error("no saved file")

	const files = unzipSync(out.bytes)
	const name = Object.keys(files).find(each =>
		format === "pptx" ? /^ppt\/charts\/chart\d+\.xml$/u.test(each) : /^Object \d+\/content\.xml$/u.test(each)
	)
	const reopened = await driveSession(out.bytes, format)
	const slide = reopened.session.deck.slides[0] as SlideRef

	await viewCapability.render(reopened.context, [slide])

	const info = await infoOf(reopened, chartTarget(reopened, slide))

	return { markup: name === undefined ? "" : strFromU8(files[name] as Uint8Array), axes: axesOf(info) }
}

function chartTarget(d: Drive, slide: SlideRef): ShapeRef {
	const shape = (d.session.deck.nodes.get(slide) as SlideNode).shapes.find(each => each.frame?.kind === "chart")

	if (shape === undefined) throw new Error("no chart")

	return { slide, id: shape.id }
}

async function infoOf(d: Drive, target: ShapeRef): Promise<ChartInfo> {
	await viewCapability.render(d.context, [target.slide])

	const info = (await chartData(d.context, target)).info

	if (info === null) throw new Error("chart not read")

	return info
}

for (const format of ["pptx", "odp"] as const) {
	describe(`${format}: chart elements`, () => {
		it("inserts each type in each of its layouts", async () => {
			const d = await driveSession(deckOf(format), format)
			const slide = d.session.deck.slides[0] as SlideRef

			for (const { type, groupings } of INSERT_CHART_TYPES)
				for (const grouping of groupings) {
					expect(await d.command(insertChartOp(d.session.deck, slide, 0, type, CELLS, grouping))).toMatchObject({ ok: true })

					const plot = (await infoOf(d, chartTarget(d, slide))).plots[0]

					expect({ type: plot?.type, grouping: plot?.grouping }).toEqual({ type, grouping })
					expect((await d.undo()).ok).toBe(true)
				}
		})

		it("adds and removes an axis title, gridlines and an axis, each as one undoable op", async () => {
			const d = await driveSession(deckOf(format), format)
			const slide = d.session.deck.slides[0] as SlideRef

			expect(await d.command(insertChartOp(d.session.deck, slide, 0, "column", CELLS))).toMatchObject({ ok: true })

			const target = chartTarget(d, slide)
			const before = await infoOf(d, target)
			const value = before.axes.find(axis => axis.kind === "val")
			const category = before.axes.find(axis => axis.kind === "cat")

			if (value === undefined || category === undefined) throw new Error("no axes")

			expect(value.title).toBeNull()
			expect(value.majorGridlines).toBe(true)

			expect(await d.command(chartEditOp(target, chartAxisTitleEdit(value.id, "Revenue")))).toMatchObject({ ok: true })
			expect(await d.command(chartEditOp(target, chartGridlinesEdit(value.id, false)))).toMatchObject({ ok: true })
			expect(await d.command(chartEditOp(target, chartGridlinesEdit(category.id, true)))).toMatchObject({ ok: true })
			expect(await d.command(chartEditOp(target, chartAxisVisibleEdit(category.id, false)))).toMatchObject({ ok: true })

			const after = await infoOf(d, target)
			const valueAfter = after.axes.find(axis => axis.id === value.id)
			const categoryAfter = after.axes.find(axis => axis.id === category.id)

			expect(valueAfter).toMatchObject({ title: "Revenue", majorGridlines: false })
			expect(categoryAfter).toMatchObject({ majorGridlines: true, visible: false })

			// The saved file carries each edit on its own axis: the category axis first, then the value axis.
			const saved = await savedChart(d, format)

			expect(saved.markup).toContain("Revenue")
			expect(saved.axes).toEqual([
				{ kind: "cat", title: null, majorGridlines: true, visible: false },
				{ kind: "val", title: "Revenue", majorGridlines: false, visible: true }
			])

			expect(await d.command(chartEditOp(target, chartAxisTitleEdit(value.id, null)))).toMatchObject({ ok: true })
			expect((await infoOf(d, target)).axes.find(axis => axis.id === value.id)?.title).toBeNull()

			for (let step = 0; step < 5; step++) expect((await d.undo()).ok).toBe(true)

			expect((await infoOf(d, target)).axes).toEqual(before.axes)
			expect((await savedChart(d, format)).axes).toEqual(axesOf(before))
		})
	})
}
