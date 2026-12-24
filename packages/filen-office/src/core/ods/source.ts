import type { OdfPackage } from "../odf/package"
import type { OdfElement } from "../odf/tree"
import type { ZipEntry } from "../opc/zipReader"
import type { Relationship } from "../opc/relationships"
import type { SheetId } from "../sheet/protocol"
import type {
	XlsxColRange,
	XlsxDefinedName,
	XlsxSection,
	XlsxSheetProtection,
	XlsxSheetView,
	XlsxStyleRuns,
	XlsxWorkbookModel,
	XlsxWorkbookProtection
} from "../xlsx/model/types"
import type { OdsIssue } from "./issues"
import type { OdsUnheld } from "./unheld"
import type { OdsSettings } from "./settings"
import type { OdsCellStyles } from "./styles/cell"
import type { OdsChartSource, OdsDrawingSource } from "./charts/read"
import type { LinkedPart } from "../opc/package"

// What a source row element gives its rows, as the writer reads it from the tag again.
export interface OdsSourceRowProps {
	// The style's height in points, NaN for none.
	readonly heightPt: number
	readonly custom: boolean
	readonly pageBreak: boolean
	readonly hidden: boolean
	readonly outline: number
	readonly defaultCellStyle: string | undefined
	// The columns [namedFirst, namedEnd) holding every empty cell that names the very format its column defaults to (the
	// model holds it as the column's alone), 0 and 0 for none.
	readonly namedFirst: number
	readonly namedEnd: number
}

// Rows [first, end) of the source in a group of outline level `level` shown collapsed (table:display="false", ODF 1.3
// Part 3 §19.614).
export interface OdsCollapsedGroup {
	readonly first: number
	readonly end: number
	readonly level: number
}

// The source rows' properties as runs of alike rows: what lets a save tell, before it writes, which rows keep their
// tag and so which row styles it needs.
export class OdsSourceRows {
	private readonly firsts: number[] = []
	private readonly props: OdsSourceRowProps[] = []
	private readonly interned = new Map<string, OdsSourceRowProps>()
	// In the order they end.
	readonly collapsedGroups: OdsCollapsedGroup[] = []

	add(first: number, props: OdsSourceRowProps): void {
		const key = `${String(props.heightPt)}|${String(props.custom)}|${String(props.pageBreak)}|${String(props.hidden)}|${String(props.outline)}|${String(props.namedFirst)}|${String(props.namedEnd)}|${props.defaultCellStyle === undefined ? "" : `=${props.defaultCellStyle}`}`
		let shared = this.interned.get(key)

		if (shared === undefined) {
			shared = props
			this.interned.set(key, props)
		}

		if (this.props[this.props.length - 1] === shared) return

		this.firsts.push(first)
		this.props.push(shared)
	}

	// The properties of source row `row` (undefined before the first element).
	at(row: number): OdsSourceRowProps | undefined {
		return this.props[this.after(row) - 1]
	}

	// How many rows from `row` on have its properties.
	runFrom(row: number): number {
		return (this.firsts[this.after(row)] ?? Number.MAX_SAFE_INTEGER) - row
	}

	// The index of the first run starting after `row`.
	private after(row: number): number {
		let low = 0
		let high = this.firsts.length

		while (low < high) {
			const mid = (low + high) >> 1

			if ((this.firsts[mid] ?? 0) <= row) low = mid + 1
			else high = mid
		}

		return low
	}
}

// What a save needs of the package an OpenDocument workbook was read from, kept beside the model: the archive to
// copy from and stream content.xml out of again, the styles the cells' formats came from, and each table as the
// reader built it, so the writer tells what an edit changed.

export interface OdsTableSource {
	// Its position among content.xml's tables, and the sheet it became.
	readonly index: number
	readonly id: SheetId
	readonly name: string
	readonly styleName: string | undefined
	readonly hidden: boolean
	readonly rightToLeft: boolean
	readonly tabColor: number
	readonly cols: readonly XlsxColRange[]
	readonly merges: Uint32Array
	readonly styleRuns: XlsxStyleRuns | undefined
	readonly sections: readonly XlsxSection[]
	readonly relationships: readonly Relationship[]
	readonly view: XlsxSheetView
	readonly protection: XlsxSheetProtection | null
	readonly defaultRowHeight: number
	readonly defaultColPx: number
	// Content past what is materialised (a repeat beyond the caps): its rows are never rewritten.
	readonly truncated: boolean
	// The rows its row elements give and the columns its column elements declare.
	readonly rows: number
	readonly columns: number
	readonly rowProps: OdsSourceRows
	// The columns starting a printed page (fo:break-before of their style), ascending.
	readonly colBreaks: readonly number[]
	// Its validations' rules (features.ts validationNameKey) to the table:content-validation names they came from.
	readonly validationNames: ReadonlyMap<string, string>
	// Its calcext:conditional-formats as read (moved with the cells and written back as they were otherwise).
	readonly conditionalFormats: readonly OdfElement[]
}

export interface OdsSource {
	readonly odf: OdfPackage
	// office:version of content.xml's root, which the package's other parts are of too.
	readonly version: string | undefined
	// The table:content-validation names content.xml declares, which new ones must not take.
	readonly validationNames: ReadonlySet<string>
	readonly content: ZipEntry
	// The root's namespace declarations (prefix to URI, "" for a default namespace).
	readonly prefixes: ReadonlyMap<string, string>
	readonly styles: OdsCellStyles
	readonly settings: OdsSettings
	// table:calculation-settings table:precision-as-shown as content.xml has it.
	readonly precisionAsShown: boolean
	readonly tables: readonly OdsTableSource[]
	// The features' parts as built from content.xml (notes, charts), by name.
	readonly parts: ReadonlyMap<string, Uint8Array>
	// Which ODF object each chart part came from.
	readonly charts: readonly OdsChartSource[]
	// The pictures and shapes the drawings show, the media parts of the pictures (read from the package), and each
	// table's table:shapes as written and the highest draw:z-index of its objects, by source table index.
	readonly drawings: {
		readonly objects: readonly OdsDrawingSource[]
		readonly media: ReadonlyMap<string, LinkedPart>
		readonly shapes: ReadonlyMap<number, Uint8Array>
		readonly z: ReadonlyMap<number, number>
		// Source table indexes holding an object the drawing leaves out, which a copy of the sheet would not have.
		readonly undrawn: ReadonlySet<number>
	}
	readonly definedNames: readonly XlsxDefinedName[]
	readonly protection: XlsxWorkbookProtection | null
	readonly activeTab: number
	readonly issues: readonly OdsIssue[]
	// A table inside a cell or marked as a sub-table, which the model does not hold.
	readonly subTables: boolean
	// What names cells by address that the model does not carry.
	readonly unheld: OdsUnheld
}

const sources = new WeakMap<XlsxWorkbookModel, OdsSource>()

export function setOdsSource(workbook: XlsxWorkbookModel, source: OdsSource): void {
	sources.set(workbook, source)
}

export function odsSource(workbook: XlsxWorkbookModel): OdsSource | undefined {
	return sources.get(workbook)
}
