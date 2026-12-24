// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import i18n from "i18next"
import { slideRef, type DeckOp } from "@filen/office/core/presentation"
import type { ChartData, CommandResult, OpenInfo, PresentationSessionApi, SlideRender } from "@filen/office/dom/presentation"
import { createShapeSelection } from "@filen/office/react/presentation"
import { chartGroups } from "@/features/presentation/components/ribbon/chart"
import { RibbonDialogsHost } from "@/features/presentation/components/ribbon/ribbonDialogs"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import "@/lib/i18n"

// Format chart on a slide: the chart panel's fields learn how the deck answered their edit.

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

afterEach(() => {
	cleanup()
})

const ref = slideRef(256)
const CHART: ChartData = { info: { style: 2, title: "Fruit", legend: null, plots: [], axes: [] }, data: true }

it("shows the chart's title again when the deck refuses an edit or fails", async () => {
	const selection = createShapeSelection()
	const ops: DeckOp[] = []
	const answers: (() => Promise<CommandResult>)[] = [
		() => Promise.resolve({ ok: false } as CommandResult),
		() => Promise.reject(new Error("worker gone"))
	]
	const box = { id: 7, xfrm: { x: 0, y: 0, cx: 100, cy: 100, rot: 0, flipH: false, flipV: false } }

	selection.show(ref)
	selection.set([7])

	const editor: PresentationRibbonEditor = {
		info: { format: "pptx", slides: [{ ref, hidden: false }], editable: true } as unknown as OpenInfo,
		render: {
			ref,
			index: 0,
			revision: 1,
			layers: [{ shape: { slide: ref, id: 7 }, role: "chart", drawing: {}, matrix: [1, 0, 0, 1, 0, 0], box }]
		} as unknown as SlideRender,
		selection,
		session: { chartData: () => Promise.resolve(CHART) } as unknown as PresentationSessionApi,
		command: op => {
			ops.push(op)

			return answers[ops.length - 1]?.() ?? Promise.reject(new Error("unexpected"))
		}
	}
	const groups = chartGroups({ editable: true, phone: false, selection: new Set(), t: i18n.t.bind(i18n), editor })

	render(
		<>
			{groups.map(group => (
				<div key={group.id}>{group.content}</div>
			))}
			<RibbonDialogsHost editor={editor} />
		</>
	)

	const open = screen.getByRole<HTMLButtonElement>("button", { name: i18n.t("previewPptxChartFormat", { ns: "preview" }) })

	await waitFor(() => {
		expect(open.disabled).toBe(false)
	})
	fireEvent.click(open)

	const title = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Chart title" })

	for (const sent of [1, 2]) {
		fireEvent.change(title, { target: { value: "Vegetables" } })
		fireEvent.keyDown(title, { key: "Enter" })
		expect(ops.length).toBe(sent)
		await waitFor(() => {
			expect(title.value).toBe("Fruit")
		})
	}
})
