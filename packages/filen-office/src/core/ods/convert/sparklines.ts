import { escapeAttribute } from "../../xml/index"
import { cellRef } from "../../xlsx/write/text"
import type { XlsxColor } from "../../xlsx/model/types"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS } from "../../sheet/protocol"
import type { SparklineData, SparklineGroup } from "../../sheet/sparkline/read"
import { ofSheetName } from "../formula/toOf"
import type { SheetLossyReport } from "./report"

// Sparkline groups ([MS-XLSX] §2.6.85 CT_SparklineGroup) as LibreOffice's calcext:sparkline-groups, a table's child
// after its rows: each group's look, axes and colours, and its sparklines, each a cell address and the range it plots.
// What LibreOffice does not hold is reported: a date axis's range, and a sparkline whose range does not read.

// calcext:id: a GUID of LibreOffice's form ("{…}"), one per group of the document.
function groupId(n: number): string {
	return `{00000000-0000-4000-8000-${n.toString(16).toUpperCase().padStart(12, "0")}}`
}

function hex(rgb: number): string {
	return `#${rgb.toString(16).padStart(6, "0")}`
}

function dataRange(data: SparklineData, sheet: string): string {
	const quoted = ofSheetName(data.sheet ?? sheet)
	const { area } = data
	const startRow = area.kind === "cols" ? 0 : area.startRow
	const endRow = area.kind === "cols" ? SHEET_MAX_ROWS - 1 : area.endRow
	const startCol = area.kind === "rows" ? 0 : area.startCol
	const endCol = area.kind === "rows" ? SHEET_MAX_COLS - 1 : area.endCol

	return `${quoted}.${cellRef(startRow, startCol)}:${quoted}.${cellRef(endRow, endCol)}`
}

export class SparklineWriter {
	private groups = 0
	private readonly color: (color: XlsxColor) => number
	private readonly report: SheetLossyReport

	// `color`: a workbook colour as 0xRRGGBB (theme and tint applied), -1 for none.
	constructor(color: (color: XlsxColor) => number, report: SheetLossyReport) {
		this.color = color
		this.report = report
	}

	// A sheet's groups as calcext:sparkline-groups ("" for none).
	sheet(groups: readonly SparklineGroup[], sheet: string): string {
		const written: string[] = []
		const quoted = ofSheetName(sheet)

		for (const group of groups) {
			const lines: string[] = []

			for (const line of group.sparklines) {
				if (line.data === null) {
					this.report.note("sparkline", sheet)

					continue
				}

				lines.push(
					`<calcext:sparkline calcext:cell-address="${escapeAttribute(`${quoted}.${cellRef(line.row, line.col)}`)}" calcext:data-range="${escapeAttribute(dataRange(line.data, sheet))}"/>`
				)
			}

			if (lines.length === 0) continue
			if (group.dates !== null) this.report.note("sparkline", sheet)

			written.push(
				`<calcext:sparkline-group${this.attributes(group)}><calcext:sparklines>${lines.join("")}</calcext:sparklines></calcext:sparkline-group>`
			)
		}

		return written.length === 0 ? "" : `<calcext:sparkline-groups>${written.join("")}</calcext:sparkline-groups>`
	}

	// Attributes as LibreOffice writes them (each left out at its default).
	private attributes(group: SparklineGroup): string {
		let out = ` calcext:id="${groupId(this.groups++)}"`
		const flag = (name: string, on: boolean): void => {
			if (on) out += ` calcext:${name}="true"`
		}

		if (group.kind !== "line") out += ` calcext:type="${group.kind}"`
		if (group.lineWeight !== 0.75) out += ` calcext:line-width="${String(group.lineWeight)}pt"`
		if (group.blanks !== "zero") out += ` calcext:display-empty-cells-as="${group.blanks}"`

		flag("markers", group.markers)
		flag("high", group.high)
		flag("low", group.low)
		flag("first", group.first)
		flag("last", group.last)
		flag("negative", group.negative)
		flag("display-x-axis", group.displayXAxis)
		flag("display-hidden", group.displayHidden)

		if (group.minAxis !== "individual") out += ` calcext:min-axis-type="${group.minAxis}"`
		if (group.maxAxis !== "individual") out += ` calcext:max-axis-type="${group.maxAxis}"`

		flag("right-to-left", group.rightToLeft)

		if (group.manualMax !== null) out += ` calcext:manual-max="${String(group.manualMax)}"`
		if (group.manualMin !== null) out += ` calcext:manual-min="${String(group.manualMin)}"`

		const colors: readonly [string, XlsxColor | null][] = [
			["color-series", group.colors.series],
			["color-negative", group.colors.negative],
			["color-axis", group.colors.axis],
			["color-markers", group.colors.markers],
			["color-first", group.colors.first],
			["color-last", group.colors.last],
			["color-high", group.colors.high],
			["color-low", group.colors.low]
		]

		for (const [name, color] of colors) {
			const rgb = color === null ? -1 : this.color(color)

			if (rgb >= 0) out += ` calcext:${name}="${hex(rgb)}"`
		}

		return out
	}
}
