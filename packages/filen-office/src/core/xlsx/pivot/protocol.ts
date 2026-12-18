import type { PivotFunction } from "../../sheet/pivot/compute"
import type { SheetRange, SheetRefusal } from "../../sheet/protocol"

// The pivot tables feature's commands, queries, layout and refusals (feature.ts handles them).

// A pivot table's areas as the field list edits them: fields by their index in the source's columns.
export interface SheetPivotLayout {
	readonly rows: readonly number[]
	readonly cols: readonly number[]
	// Report filters, top to bottom.
	readonly filters: readonly number[]
	// Data fields; `name` the caption ("Sum of Sales" when absent).
	readonly values: readonly { readonly field: number; readonly fn: PivotFunction; readonly name?: string }[]
	// Items a field's filter leaves out, by their keys (SheetPivotItem.key).
	readonly hidden: readonly { readonly field: number; readonly keys: readonly string[] }[]
	// Compact form (Excel's default) or tabular form; the table's own when absent.
	readonly compact?: boolean
}

export interface SheetPivotItem {
	readonly key: string
	readonly label: string
}

export interface SheetPivotField {
	readonly name: string
	// Its items in ascending order, at most PIVOT_LIST_ITEMS of them.
	readonly items: readonly SheetPivotItem[]
	// More items than listed.
	readonly more: boolean
	// Every item that is not blank is a number: checked in the field list, it goes to Values (Excel's rule).
	readonly numeric: boolean
}

export interface SheetPivotInfo {
	readonly name: string
	// The source as a reference ("Data!$A$1:$D$20") or a table's name.
	readonly source: string
	readonly fields: readonly SheetPivotField[]
	readonly layout: Required<SheetPivotLayout>
	// Why its layout cannot be changed here, null when it can.
	readonly rewriteRefusal: SheetRefusal | null
	// Why it cannot be refreshed here, null when it can.
	readonly refreshRefusal: SheetRefusal | null
}

// A pivot table on a sheet: its part, its body (location) and everything it covers (its report filters too).
export interface SheetPivotArea {
	readonly part: string
	readonly name: string
	readonly range: SheetRange
	readonly area: SheetRange
}

export const PIVOT_LIST_ITEMS = 1000

declare module "../../sheet/protocol" {
	interface SheetCommandMap {
		// A pivot table of `range` on `sheet` (its first row names the fields): on a new sheet before it when `target` is
		// null, else with its top-left cell at `target`. Empty (Excel's placeholder) without a layout.
		"pivot.create": {
			readonly sheet: SheetId
			readonly range: SheetRange
			readonly target: { readonly sheet: SheetId; readonly row: number; readonly col: number } | null
			readonly layout?: SheetPivotLayout
		}
		// The table `part` on `sheet` laid out again (and read from `source`, a reference such as "Data!A1:D20", when
		// given): its cache and cells written again from the source as it now is.
		"pivot.update": { readonly sheet: SheetId; readonly part: string; readonly layout: SheetPivotLayout; readonly source?: string }
		// The table's cells calculated again from its source as it now is.
		"pivot.refresh": { readonly sheet: SheetId; readonly part: string }
	}
	interface SheetQueryMap {
		// A pivot table as the field list shows it; null when `part` is no pivot table of `sheet`.
		"pivot.get": {
			request: { readonly sheet: SheetId; readonly part: string }
			result: SheetPivotInfo | null
		}
	}
	interface SheetLayoutExtensionMap {
		// The sheet's pivot tables.
		pivots: readonly SheetPivotArea[]
	}
	interface SheetRefusalReasons {
		// The pivot table holds what this app cannot calculate or would lose by writing it again (detail: what).
		pivotUnsupported: true
		// The table would cover cells that hold something, another pivot table, a table or merged cells.
		pivotOverlap: true
		// A source column has no name in its first row (detail: the column), or the source cannot be read.
		pivotSource: true
	}
}
