// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import "@/lib/i18n"
import type { ChartInfo, SheetChartEdit } from "@filen/office/react/sheet/charts"
import { ChartPanel } from "@/features/spreadsheet/charts/chartPanel"
import {
	axisKey,
	groupingOptions,
	labelPositionOptions,
	numberField,
	selectionReference,
	seriesLook,
	styleColumn,
	styleWithColumn,
	valueErrorBars
} from "@/features/spreadsheet/charts/chartPanel.logic"

// The chart editor panel: what it offers for the chart it shows, and the one edit each change sends (text fields on
// Enter or blur); a chart the editor cannot change shows read-only; Escape closes it.

afterEach(() => {
	cleanup()
})

const LOOK = {
	format: { color: { kind: "auto" }, dash: null, width: null, marker: null, markerSize: null },
	trendlines: [],
	errorBars: []
} as const

const INFO: ChartInfo = {
	style: 2,
	title: "Fruit",
	legend: "r",
	plots: [
		{
			index: 0,
			element: "barChart",
			type: "column",
			grouping: "clustered",
			threeD: false,
			filled: true,
			axes: [111, 222],
			labels: null,
			series: [
				{
					index: 0,
					idx: 0,
					order: 0,
					name: "Sold",
					nameRef: "Data!$B$1",
					categories: "Data!$A$2:$A$4",
					values: "Data!$B$2:$B$4",
					labels: null,
					...LOOK
				},
				{
					index: 1,
					idx: 1,
					order: 1,
					name: "Kept",
					nameRef: null,
					categories: null,
					values: "Data!$C$2:$C$4",
					labels: null,
					...LOOK,
					trendlines: [{ type: "poly", order: 3, period: null, forward: null, backward: null }],
					errorBars: [{ direction: null, type: "both", valueType: "percentage", value: 5, endCap: true }]
				}
			]
		}
	],
	axes: [
		{
			id: 111,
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
			title: null,
			majorGridlines: false
		},
		{
			id: 222,
			kind: "val",
			position: "l",
			visible: true,
			min: 0,
			max: null,
			major: null,
			minor: null,
			logBase: null,
			reversed: false,
			format: null,
			title: "Count",
			majorGridlines: true
		}
	]
}

function panel(readOnly = false, info: ChartInfo = INFO, lookFixed = false) {
	const edits: SheetChartEdit[] = []
	const onClose = vi.fn()

	render(
		<ChartPanel
			sheet={1}
			part="xl/charts/chart1.xml"
			state={{ status: "ready", info, readOnly, lookFixed }}
			canEdit
			selection={{ startRow: 1, startCol: 3, endRow: 3, endCol: 3 }}
			onEdit={edit => {
				edits.push(edit)
			}}
			onClose={onClose}
		/>
	)

	return { edits, onClose }
}

describe("chart editor panel", () => {
	it("applies a text field on Enter, once, and not when it did not change", () => {
		const { edits } = panel()
		const title = screen.getByLabelText("Chart title")

		fireEvent.change(title, { target: { value: "Fruit sold" } })
		fireEvent.keyDown(title, { key: "Enter" })
		fireEvent.blur(title)
		expect(edits).toEqual([{ kind: "title", text: "Fruit sold" }])

		const name = screen.getAllByLabelText("Name")[1]

		if (name === undefined) throw new Error("no name field")

		fireEvent.blur(name)
		expect(edits.length).toBe(1)
	})

	it("sends series edits naming each series by its id: a range, a move, a removal and a series of the selection", () => {
		const { edits } = panel()
		const values = screen.getAllByLabelText("Values")[0]

		if (values === undefined) throw new Error("no values field")

		fireEvent.change(values, { target: { value: "B2:B9" } })
		fireEvent.blur(values)
		fireEvent.click(within(screen.getByRole("group", { name: "Sold" })).getByRole("button", { name: "Move series down" }))
		// Clicked twice before the chart is read again: the series is removed once.
		fireEvent.click(within(screen.getByRole("group", { name: "Kept" })).getByRole("button", { name: "Remove series" }))
		fireEvent.click(within(screen.getByRole("group", { name: "Kept" })).getByRole("button", { name: "Remove series" }))
		fireEvent.click(screen.getByRole("button", { name: "Add series from selection" }))
		expect(edits).toEqual([
			{ kind: "series.set", series: 0, id: 0, values: "B2:B9" },
			{ kind: "series.move", series: 0, id: 0, to: 1 },
			{ kind: "series.remove", series: 1, id: 1 },
			{ kind: "series.add", plot: 0, name: null, categories: null, values: "D2:D4" }
		])
		// The first series can move no earlier.
		expect(screen.getAllByRole<HTMLButtonElement>("button", { name: "Move series up" })[0]?.disabled).toBe(true)
	})

	it("sends axis bounds, an empty bound as automatic, and gridlines", () => {
		const { edits } = panel()
		const minimum = screen.getByLabelText("Minimum")

		fireEvent.change(minimum, { target: { value: "" } })
		fireEvent.blur(minimum)
		fireEvent.change(screen.getByLabelText("Maximum"), { target: { value: "12.5" } })
		fireEvent.blur(screen.getByLabelText("Maximum"))
		expect(edits).toEqual([
			{ kind: "axis", axis: 222, patch: { min: null } },
			{ kind: "axis", axis: 222, patch: { max: 12.5 } }
		])
	})

	it("names each series' group by the series, so its controls say whose they are", () => {
		panel()

		const sold = screen.getByRole("group", { name: "Sold" })
		const kept = screen.getByRole("group", { name: "Kept" })

		expect(within(sold).getByRole("button", { name: "Remove series" })).toBeTruthy()
		expect(within(kept).getByLabelText<HTMLInputElement>("Values").value).toBe("Data!$C$2:$C$4")
		// The axes and the data labels are named groups too.
		expect(screen.getByRole("group", { name: "Vertical axis" })).toBeTruthy()
		expect(screen.getByRole("group", { name: "Data labels" })).toBeTruthy()
	})

	it("shows a chart the editor cannot change read-only", () => {
		panel(true)

		expect(screen.getByText(/can't be changed here/)).toBeTruthy()
		expect(screen.getByLabelText<HTMLInputElement>("Chart title").disabled).toBe(true)
		expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add series from selection" }).disabled).toBe(true)
	})

	it("names the type of a plot it cannot change in one line", () => {
		const [plot] = INFO.plots

		if (plot === undefined) throw new Error("no plot")

		panel(false, { ...INFO, plots: [{ ...plot, type: "other", element: "stockChart" }] })

		expect(screen.getByText("Chart type: Other")).toBeTruthy()
	})

	it("sends a series' colour, line width, trendline order and error amount, naming the series by its id", () => {
		const { edits } = panel()
		const sold = within(screen.getByRole("group", { name: "Sold" }))

		fireEvent.click(sold.getByRole("button", { name: "Format" }))
		fireEvent.click(sold.getByRole("button", { name: "Color" }))
		fireEvent.click(screen.getByRole("button", { name: "Automatic" }))

		const width = sold.getByLabelText("Width (pt)")

		fireEvent.change(width, { target: { value: "2.25" } })
		fireEvent.blur(width)

		const kept = within(screen.getByRole("group", { name: "Kept" }))

		fireEvent.click(kept.getByRole("button", { name: "Format" }))
		expect(kept.getByLabelText<HTMLInputElement>("Order").value).toBe("3")
		fireEvent.change(kept.getByLabelText("Order"), { target: { value: "4" } })
		fireEvent.blur(kept.getByLabelText("Order"))
		fireEvent.change(kept.getByLabelText("Amount"), { target: { value: "10" } })
		fireEvent.blur(kept.getByLabelText("Amount"))
		expect(edits).toEqual([
			{ kind: "series.format", series: 0, id: 0, format: { color: null } },
			{ kind: "series.format", series: 0, id: 0, format: { width: 2.25 } },
			{ kind: "series.trendline", series: 1, id: 1, trendline: { type: "poly", order: 4 } },
			{ kind: "series.errorBars", series: 1, id: 1, errorBars: { type: "both", valueType: "percentage", value: 10, endCap: true } }
		])
	})

	it("offers no colours or series format when the file cannot hold them", () => {
		panel()
		expect(screen.getByText("Colors")).toBeTruthy()
		expect(within(screen.getByRole("group", { name: "Sold" })).getByRole("button", { name: "Format" })).toBeTruthy()
		cleanup()

		panel(false, INFO, true)

		expect(screen.queryByText("Colors")).toBeNull()
		expect(within(screen.getByRole("group", { name: "Sold" })).queryByRole("button", { name: "Format" })).toBeNull()
		expect(screen.getByLabelText("Chart title")).toBeTruthy()
	})

	it("takes focus when it opens, at its heading", () => {
		panel()

		expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Chart" }))
	})

	it("keeps focus in the panel when the series whose button had it is removed", () => {
		const props = {
			sheet: 1,
			part: "xl/charts/chart1.xml",
			canEdit: true,
			selection: undefined,
			onEdit: () => undefined,
			onClose: () => undefined
		}
		const view = render(
			<ChartPanel
				{...props}
				state={{ status: "ready", info: INFO, readOnly: false, lookFixed: false }}
			/>
		)
		const remove = within(screen.getByRole("group", { name: "Sold" })).getByRole("button", { name: "Remove series" })

		remove.focus()

		const plot = INFO.plots[0]

		if (plot === undefined) throw new Error("no plot")

		const kept = { ...plot, series: plot.series.slice(1).map(entry => ({ ...entry, index: 0 })) }

		view.rerender(
			<ChartPanel
				{...props}
				state={{ status: "ready", info: { ...INFO, plots: [kept] }, readOnly: false, lookFixed: false }}
			/>
		)
		expect(screen.queryByRole("group", { name: "Sold" })).toBeNull()
		expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Chart" }))
	})

	it("closes on Escape and with its close button", () => {
		const { onClose } = panel()

		fireEvent.keyDown(screen.getByRole("complementary", { name: "Chart" }), { key: "Escape" })
		fireEvent.click(screen.getByRole("button", { name: "Close chart editor" }))
		expect(onClose).toHaveBeenCalledTimes(2)
	})
})

describe("chart editor choices", () => {
	it("offers the layouts and label positions each type allows", () => {
		expect(groupingOptions("bar").map(option => option.value)).toEqual(["clustered", "stacked", "percentStacked"])
		expect(groupingOptions("pie")).toEqual([])
		expect(labelPositionOptions(INFO.plots).map(option => option.value)).toEqual(["default", "ctr", "inEnd", "inBase", "outEnd"])
		// A line and a column together: only what both allow.
		expect(
			labelPositionOptions([
				...INFO.plots,
				{ ...INFO.plots[0], type: "line", grouping: "standard" } as ChartInfo["plots"][number]
			]).map(option => option.value)
		).toEqual(["default", "ctr"])
	})

	it("names axes by where they sit and reads number fields", () => {
		expect(INFO.axes.map(axis => axisKey(axis, INFO.axes))).toEqual([
			"previewSheetChartAxisHorizontal",
			"previewSheetChartAxisVertical"
		])
		expect(numberField(" 2.5 ")).toBe(2.5)
		expect(numberField("")).toBeNull()
		expect(numberField("ten")).toBeUndefined()
		expect(selectionReference({ startRow: 0, startCol: 0, endRow: 4, endCol: 1 })).toBe("A1:B5")
	})
})

describe("chart series look", () => {
	type Plot = ChartInfo["plots"][number]

	function first<T>(list: readonly T[]): T {
		const [item] = list

		if (item === undefined) throw new Error("empty")

		return item
	}

	const plot = (element: string, grouping: Plot["grouping"] = null, filled = false): Plot => ({
		...first(INFO.plots),
		element,
		grouping,
		filled
	})

	it("offers what each plot's series take: no colour of their own on slices, markers on lines, trendlines unstacked", () => {
		expect(seriesLook(plot("barChart", "clustered", true))).toEqual({
			color: true,
			line: true,
			lined: false,
			trendline: true,
			errorBars: true
		})
		expect(seriesLook(plot("barChart", "stacked", true))).toMatchObject({ trendline: false, errorBars: true })
		expect(seriesLook(plot("pieChart", null, true))).toEqual({
			color: false,
			line: true,
			lined: false,
			trendline: false,
			errorBars: false
		})
		expect(seriesLook(plot("lineChart", "standard"))).toMatchObject({ color: true, lined: true, trendline: true })
		expect(seriesLook(plot("radarChart"))).toMatchObject({ lined: true, trendline: false, errorBars: false })
		// A filled radar's series are areas: a fill colour and a border, no markers.
		expect(seriesLook(plot("radarChart", null, true))).toEqual({
			color: true,
			line: true,
			lined: false,
			trendline: false,
			errorBars: false
		})
		expect(seriesLook(plot("bar3DChart", "clustered", true))).toMatchObject({ trendline: false, errorBars: false })
		expect(seriesLook(plot("stockChart"))).toEqual({ color: false, line: false, lined: false, trendline: false, errorBars: false })
	})

	it("changes the chart style's colour column and keeps its row", () => {
		expect(styleColumn(2)).toBe("1")
		expect(styleColumn(26)).toBe("1")
		expect(styleWithColumn(26, "0")).toBe(25)
		expect(styleWithColumn(2, "7")).toBe(8)
	})

	it("edits the error bars along the value axis: y of a scatter series", () => {
		const series = first(first(INFO.plots).series)
		const x = { direction: "x", type: "both", valueType: "fixedVal", value: 1, endCap: true } as const
		const y = { ...x, direction: "y" } as const

		expect(valueErrorBars({ ...series, errorBars: [x, y] }, plot("scatterChart"))).toBe(y)
		expect(valueErrorBars({ ...series, errorBars: [x] }, plot("scatterChart"))).toBeNull()
		expect(valueErrorBars({ ...series, errorBars: [] }, plot("barChart"))).toBeNull()
	})
})
