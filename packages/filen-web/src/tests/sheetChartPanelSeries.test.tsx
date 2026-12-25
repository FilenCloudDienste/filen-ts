// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import "@/lib/i18n"
import type { ChartInfo, SheetChartEdit } from "@filen/office/react/sheet/charts"
import { ChartPanel } from "@/features/spreadsheet/charts/chartPanel"

// The panel's series fields where a chart's series share an id, and where they read x and y values; its title fields
// where a title has several lines.

afterEach(() => {
	cleanup()
})

type Plot = ChartInfo["plots"][number]
type Series = Plot["series"][number]

function series(index: number, idx: number, name: string): Series {
	return {
		index,
		idx,
		order: idx,
		name,
		nameRef: null,
		categories: "Data!$A$2:$A$4",
		values: "Data!$B$2:$B$4",
		labels: null,
		format: { color: { kind: "auto" }, dash: null, width: null, marker: null, markerSize: null },
		trendlines: [],
		errorBars: []
	}
}

function plot(index: number, element: string, type: Plot["type"], entries: readonly Series[]): Plot {
	return { index, element, type, grouping: null, threeD: false, filled: false, axes: [], labels: null, series: entries }
}

function panel(plots: readonly Plot[], title: string | null = null, answer?: () => Promise<boolean>): SheetChartEdit[] {
	const edits: SheetChartEdit[] = []
	const info: ChartInfo = {
		style: 2,
		title,
		legend: null,
		plots,
		axes: [
			{
				id: 1,
				kind: "cat",
				position: "b",
				visible: true,
				min: null,
				max: null,
				major: null,
				minor: null,
				logBase: null,
				reversed: false,
				format: null,
				title,
				majorGridlines: false
			}
		]
	}

	render(
		<ChartPanel
			sheet={1}
			part="xl/charts/chart1.xml"
			state={{ status: "ready", info, readOnly: false, lookFixed: false }}
			canEdit
			selection={{ startRow: 1, startCol: 3, endRow: 3, endCol: 3 }}
			onEdit={
				answer === undefined
					? edit => {
							edits.push(edit)
						}
					: edit => {
							edits.push(edit)

							return answer()
						}
			}
			onClose={() => undefined}
		/>
	)

	return edits
}

function removeSeries(name: string): void {
	fireEvent.click(within(screen.getByRole("group", { name })).getByRole("button", { name: "Remove series" }))
}

describe("chart editor panel series", () => {
	it("removes each of two series sharing an id once", () => {
		const edits = panel([plot(0, "barChart", "column", [series(0, 0, "Sold")]), plot(1, "lineChart", "line", [series(1, 0, "Kept")])])

		for (const name of ["Sold", "Sold", "Kept", "Kept"]) removeSeries(name)

		// The second takes the first one's place.
		expect(edits).toEqual([
			{ kind: "series.remove", series: 0, id: 0 },
			{ kind: "series.remove", series: 0, id: 0 }
		])
	})

	const shared = (): Plot[] => [
		plot(0, "barChart", "column", [series(0, 0, "First")]),
		plot(1, "lineChart", "line", [series(1, 0, "Second")]),
		plot(2, "areaChart", "area", [series(2, 0, "Third")])
	]

	it("removes a series sharing its id by the place it has once the ones removed before it are gone", () => {
		const forward = panel(shared())

		for (const name of ["First", "Second"]) removeSeries(name)

		expect(forward).toEqual([
			{ kind: "series.remove", series: 0, id: 0 },
			{ kind: "series.remove", series: 0, id: 0 }
		])
		cleanup()

		const backward = panel(shared())

		for (const name of ["Second", "First", "Third"]) removeSeries(name)

		expect(backward).toEqual([
			{ kind: "series.remove", series: 1, id: 0 },
			{ kind: "series.remove", series: 0, id: 0 },
			{ kind: "series.remove", series: 0, id: 0 }
		])
	})

	it("counts a series whose removal was refused as still there", async () => {
		const edits = panel(shared(), null, () => Promise.resolve(false))

		for (const name of ["First", "Second", "First"]) {
			removeSeries(name)
			await act(() => Promise.resolve())
		}

		expect(edits).toEqual([
			{ kind: "series.remove", series: 0, id: 0 },
			{ kind: "series.remove", series: 1, id: 0 },
			{ kind: "series.remove", series: 0, id: 0 }
		])
	})

	it("names a bubble chart's ranges as its x and y values", () => {
		panel([plot(0, "bubbleChart", "other", [series(0, 0, "Sold")])])

		expect(screen.getByLabelText<HTMLInputElement>("X values").value).toBe("Data!$A$2:$A$4")
		expect(screen.getByLabelText<HTMLInputElement>("Y values").value).toBe("Data!$B$2:$B$4")
		expect(screen.queryByLabelText("Categories")).toBeNull()
	})

	it("keeps the lines of the chart's and an axis's title when one of them is corrected", () => {
		const edits = panel([plot(0, "barChart", "column", [series(0, 0, "Sold")])], "Sales\n2025")

		for (const label of ["Chart title", "Axis title"]) {
			const field = screen.getByLabelText<HTMLTextAreaElement>(label)

			expect(field.value).toBe("Sales\n2025")
			fireEvent.change(field, { target: { value: `${field.value}!` } })
			fireEvent.keyDown(field, { key: "Enter" })
		}

		expect(edits).toEqual([
			{ kind: "title", text: "Sales\n2025!" },
			{ kind: "axis", axis: 1, patch: { title: "Sales\n2025!" } }
		])
	})
})
