import type { SheetRange } from "../protocol"
import { parseSqref } from "../../xlsx/refs/sqref"
import { booleanAttribute, childByLocal, childElements, numberAttribute, readColor } from "../../xlsx/read/styleRecords"
import type { XlsxColor } from "../../xlsx/model/types"
import type { XmlDocument } from "../../xml/index"
import { parseSections } from "../cf/rules"
import { singleReference, type RefArea } from "../refs/formulaRefs"

// A worksheet's sparkline groups ([MS-XLSX] §2.6.85 CT_SparklineGroup, in the extLst extension
// {05C60535-1F16-4fd2-B633-F4F36F0B64E0}): each group's look and axis settings, and its sparklines, each a location
// cell and the range it plots.

export const SPARKLINE_EXT = "{05C60535-1F16-4FD2-B633-F4F36F0B64E0}"

// ST_SparklineType: a line, columns, or win/loss ("stacked").
export type SparklineKind = "line" | "column" | "stacked"

// ST_DispBlanksAs.
export type SparklineBlanks = "gap" | "zero" | "span"

// ST_SparklineAxisMinMax.
export type SparklineAxisType = "individual" | "group" | "custom"

export interface SparklineColors {
	readonly series: XlsxColor | null
	readonly negative: XlsxColor | null
	readonly axis: XlsxColor | null
	readonly markers: XlsxColor | null
	readonly first: XlsxColor | null
	readonly last: XlsxColor | null
	readonly high: XlsxColor | null
	readonly low: XlsxColor | null
}

export interface SparklineData {
	// The sheet the range names, null for the group's own.
	readonly sheet: string | null
	readonly area: RefArea
}

export interface Sparkline {
	readonly row: number
	readonly col: number
	// null: a range that does not read (a name, #REF!): drawn empty.
	readonly data: SparklineData | null
}

export interface SparklineGroup {
	readonly kind: SparklineKind
	readonly blanks: SparklineBlanks
	readonly markers: boolean
	readonly high: boolean
	readonly low: boolean
	readonly first: boolean
	readonly last: boolean
	readonly negative: boolean
	readonly displayXAxis: boolean
	readonly displayHidden: boolean
	readonly rightToLeft: boolean
	// Points (CT_SparklineGroup lineWeight, 0.75 by default).
	readonly lineWeight: number
	readonly minAxis: SparklineAxisType
	readonly maxAxis: SparklineAxisType
	readonly manualMin: number | null
	readonly manualMax: number | null
	// The dates the points are spread by (dateAxis with an xm:f), null for evenly.
	readonly dates: SparklineData | null
	readonly colors: SparklineColors
	readonly sparklines: readonly Sparkline[]
}

const KINDS: ReadonlySet<string> = new Set<SparklineKind>(["line", "column", "stacked"])
const BLANKS: ReadonlySet<string> = new Set<SparklineBlanks>(["gap", "zero", "span"])
const AXES: ReadonlySet<string> = new Set<SparklineAxisType>(["individual", "group", "custom"])

function choice<T extends string>(value: string | undefined, allowed: ReadonlySet<string>, fallback: T): T {
	return value !== undefined && allowed.has(value) ? (value as T) : fallback
}

function colorOf(document: XmlDocument, group: number, local: string): XlsxColor | null {
	const node = childByLocal(document, group, local)

	return node < 0 ? null : readColor(document, node)
}

// A range a sparkline reads (xm:f): one area of cells, rows or columns, on a sheet of this workbook.
export function sparklineData(text: string): SparklineData | null {
	const reference = singleReference(text.trim())

	if (reference === null || reference.area === null || reference.external || reference.lastSheet !== null) return null

	return { sheet: reference.sheet, area: reference.area }
}

function textOf(document: XmlDocument, node: number): string {
	return node < 0 ? "" : document.textContent(node)
}

function readGroup(document: XmlDocument, group: number): SparklineGroup {
	const sparklines: Sparkline[] = []
	const list = childByLocal(document, group, "sparklines")

	for (const line of list < 0 ? [] : childElements(document, list)) {
		if (document.localName(line) !== "sparkline") continue

		const location: SheetRange | undefined = parseSqref(textOf(document, childByLocal(document, line, "sqref")))?.[0]

		if (location === undefined) continue

		sparklines.push({
			row: location.startRow,
			col: location.startCol,
			data: sparklineData(textOf(document, childByLocal(document, line, "f")))
		})
	}

	const dateAxis = booleanAttribute(document, group, "dateAxis", false)
	const dateRange = dateAxis ? childByLocal(document, group, "f") : -1

	return {
		kind: choice(document.attribute(group, "type"), KINDS, "line"),
		blanks: choice(document.attribute(group, "displayEmptyCellsAs"), BLANKS, "zero"),
		markers: booleanAttribute(document, group, "markers", false),
		high: booleanAttribute(document, group, "high", false),
		low: booleanAttribute(document, group, "low", false),
		first: booleanAttribute(document, group, "first", false),
		last: booleanAttribute(document, group, "last", false),
		negative: booleanAttribute(document, group, "negative", false),
		displayXAxis: booleanAttribute(document, group, "displayXAxis", false),
		displayHidden: booleanAttribute(document, group, "displayHidden", false),
		rightToLeft: booleanAttribute(document, group, "rightToLeft", false),
		lineWeight: Math.min(1584, Math.max(0, numberAttribute(document, group, "lineWeight") ?? 0.75)),
		minAxis: choice(document.attribute(group, "minAxisType"), AXES, "individual"),
		maxAxis: choice(document.attribute(group, "maxAxisType"), AXES, "individual"),
		manualMin: numberAttribute(document, group, "manualMin") ?? null,
		manualMax: numberAttribute(document, group, "manualMax") ?? null,
		dates: dateRange < 0 ? null : sparklineData(textOf(document, dateRange)),
		colors: {
			series: colorOf(document, group, "colorSeries"),
			negative: colorOf(document, group, "colorNegative"),
			axis: colorOf(document, group, "colorAxis"),
			markers: colorOf(document, group, "colorMarkers"),
			first: colorOf(document, group, "colorFirst"),
			last: colorOf(document, group, "colorLast"),
			high: colorOf(document, group, "colorHigh"),
			low: colorOf(document, group, "colorLow")
		},
		sparklines
	}
}

// The sparklineGroup elements of an extLst document (parseSections of its markup), in order.
export function groupElements(document: XmlDocument): number[] {
	const out: number[] = []

	for (const list of childElements(document, document.documentElement())) {
		if (document.localName(list) !== "extLst") continue

		for (const ext of childElements(document, list)) {
			if ((document.attribute(ext, "uri") ?? "").toUpperCase() !== SPARKLINE_EXT) continue

			const groups = childByLocal(document, ext, "sparklineGroups")

			for (const group of groups < 0 ? [] : childElements(document, groups))
				if (document.localName(group) === "sparklineGroup") out.push(group)
		}
	}

	return out
}

// A sheet's sparkline groups from its extLst markup; none when it holds none or does not read.
export function readSparklineGroups(extLst: string): SparklineGroup[] {
	if (extLst === "" || !extLst.includes("sparklineGroup")) return []

	const document = parseSections(extLst)

	return document === null ? [] : groupElements(document).map(group => readGroup(document, group))
}
