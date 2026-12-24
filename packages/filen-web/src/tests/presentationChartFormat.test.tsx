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

// The Chart tab on a slide: it stays as it was while an edit's new revision is read, and Format chart's fields learn how
// the deck answered their edit.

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

const BOX = { id: 7, xfrm: { x: 0, y: 0, cx: 100, cy: 100, rot: 0, flipH: false, flipV: false } }
const AXES: ChartData = {
	info: {
		style: 2,
		title: "Fruit",
		legend: null,
		plots: [],
		axes: [{ id: "1", kind: "val", position: "l", visible: true, title: null, majorGridlines: false }]
	} as unknown as ChartData["info"],
	data: true
}

// The Chart tab for the chart of `revision`, its data read by `chartData`.
function tabHarness() {
	const selection = createShapeSelection()

	selection.show(ref)
	selection.set([7])

	return (session: PresentationSessionApi, revision: number, id = 7) => {
		if (selection.getSnapshot().ids[0] !== id) selection.set([id])

		const editor: PresentationRibbonEditor = {
			info: { format: "pptx", slides: [{ ref, hidden: false }], editable: true } as unknown as OpenInfo,
			render: {
				ref,
				index: 0,
				revision,
				layers: [{ shape: { slide: ref, id }, role: "chart", drawing: {}, matrix: [1, 0, 0, 1, 0, 0], box: { ...BOX, id } }]
			} as unknown as SlideRender,
			selection,
			session,
			command: () => Promise.resolve({ ok: true } as CommandResult)
		}

		return (
			<>
				{chartGroups({ editable: true, phone: false, selection: new Set(), t: i18n.t.bind(i18n), editor }).map(group => (
					<div key={group.id}>{group.content}</div>
				))}
			</>
		)
	}
}

function sessionOf(chartData: () => Promise<ChartData>): PresentationSessionApi {
	return { chartData } as unknown as PresentationSessionApi
}

const chartButton = (name: string): HTMLButtonElement => screen.getByRole<HTMLButtonElement>("button", { name, hidden: true })

it("keeps the tab and its open menu while a new revision is read, then takes the answer", async () => {
	const answers = [Promise.withResolvers<ChartData>(), Promise.withResolvers<ChartData>(), Promise.withResolvers<ChartData>()]
	let asked = 0
	const session = sessionOf(() => answers[asked++]?.promise ?? Promise.reject(new Error("unexpected")))
	const tab = tabHarness()
	const { rerender } = render(tab(session, 1))

	expect(chartButton("Axes").disabled).toBe(true)
	answers[0]?.resolve(AXES)
	await waitFor(() => {
		expect(chartButton("Axes").disabled).toBe(false)
	})
	fireEvent.click(chartButton("Axes"))

	const items = await screen.findAllByRole("menuitemcheckbox")

	expect(items).toHaveLength(3)
	items[1]?.focus()
	rerender(tab(session, 2))
	expect(asked).toBe(2)
	expect(screen.getAllByRole("menuitemcheckbox")).toEqual(items)
	expect(document.activeElement).toBe(items[1])

	for (const name of ["Axes", "Chart title", "Edit data"]) expect(chartButton(name).disabled).toBe(false)

	answers[1]?.resolve({ ...AXES, info: { ...AXES.info, axes: [] } as unknown as ChartData["info"] })
	await waitFor(() => {
		expect(chartButton("Axes").disabled).toBe(true)
	})
	expect(chartButton("Chart title").disabled).toBe(false)

	// A chart the new revision cannot be read of turns the tab off.
	rerender(tab(session, 3))
	expect(chartButton("Chart title").disabled).toBe(false)
	answers[2]?.reject(new Error("unreadable"))
	await waitFor(() => {
		expect(chartButton("Chart title").disabled).toBe(true)
	})
})

it("shows nothing of another chart or deck while its own is read", async () => {
	const pending = () => new Promise<ChartData>(() => undefined)
	let answer = (): Promise<ChartData> => Promise.resolve(AXES)
	const session = sessionOf(() => answer())
	const tab = tabHarness()
	const { rerender } = render(tab(session, 1))

	await waitFor(() => {
		expect(chartButton("Chart title").disabled).toBe(false)
	})

	rerender(tab(sessionOf(pending), 1))
	expect(chartButton("Chart title").disabled).toBe(true)

	rerender(tab(session, 1))
	await waitFor(() => {
		expect(chartButton("Chart title").disabled).toBe(false)
	})

	answer = pending
	rerender(tab(session, 1, 8))
	expect(chartButton("Chart title").disabled).toBe(true)
})

it("shows the chart's title again when the deck refuses an edit or fails", async () => {
	const selection = createShapeSelection()
	const ops: DeckOp[] = []
	const answers: (() => Promise<CommandResult>)[] = [
		() => Promise.resolve({ ok: false } as CommandResult),
		() => Promise.reject(new Error("worker gone"))
	]

	selection.show(ref)
	selection.set([7])

	const editor: PresentationRibbonEditor = {
		info: { format: "pptx", slides: [{ ref, hidden: false }], editable: true } as unknown as OpenInfo,
		render: {
			ref,
			index: 0,
			revision: 1,
			layers: [{ shape: { slide: ref, id: 7 }, role: "chart", drawing: {}, matrix: [1, 0, 0, 1, 0, 0], box: BOX }]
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
