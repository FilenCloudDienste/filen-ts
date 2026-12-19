// What-If Analysis (Excel's Data > What-If Analysis; Calc's Tools > Goal Seek, Tools > Scenarios and Data > Multiple
// Operations): Goal Seek, data tables and scenarios. Declared here, free of the workbook's modules.

declare module "../protocol" {
	interface SheetRefusalReasons {
		// A what-if analysis cannot run as asked (detail: what is wrong, a WhatIfProblem).
		whatIf: true
	}

	interface SheetQueryMap {
		// Goal Seek: the value the cell `input` takes for the formula cell `formula` (both on `sheet`) to give
		// `target`, found without writing anything; `found` false gives the nearest the search came.
		"whatIf.goalSeek": {
			request: {
				readonly sheet: SheetId
				readonly formula: SheetCellAt
				readonly target: number
				readonly input: SheetCellAt
			}
			result: SheetGoalSeek | { readonly refused: SheetRefusal }
		}
		// The scenarios of a sheet (ECMA-376 Part 1 §18.3.1.77), each value as the session's locale types it.
		"scenario.list": {
			request: { readonly sheet: SheetId }
			result: SheetScenarios | { readonly refused: SheetRefusal }
		}
	}

	interface SheetCommandMap {
		// Goal Seek's answer kept (its OK): `value` written into the cell as the number it is, whatever the cell's format.
		"whatIf.setValue": { readonly sheet: SheetId; readonly at: SheetCellAt; readonly value: number }
		// A data table over `range` (Excel's Data Table…, Calc's Multiple Operations): its top row and left column hold the
		// values and formulas, its other cells take the results. Values down the left column and formulas across the top
		// row take a column input cell alone; values across the top row and formulas down the left column a row input
		// cell alone; with both, the formula at the top-left corner is calculated for each value of the top row (in the
		// row input cell) with each of the left column (in the column input cell). The results' cells are written over.
		"whatIf.dataTable": {
			readonly sheet: SheetId
			readonly range: SheetRange
			readonly rowInput: SheetCellAt | null
			readonly colInput: SheetCellAt | null
		}
		// A scenario added (`index` null) or the one at `index` replaced.
		"scenario.set": { readonly sheet: SheetId; readonly index: number | null; readonly scenario: SheetScenarioInput }
		"scenario.delete": { readonly sheet: SheetId; readonly index: number }
		// The scenario's values written into its changing cells (Show).
		"scenario.show": { readonly sheet: SheetId; readonly index: number }
	}
}

export interface SheetCellAt {
	readonly row: number
	readonly col: number
}

export interface SheetGoalSeek {
	readonly found: boolean
	// The value found for the input cell, and the formula's result with it.
	readonly input: number
	readonly result: number
}

// What a what-if refusal's detail names.
export type WhatIfProblem =
	// Goal Seek: the set cell holds no formula; the changing cell holds a formula or something other than a number.
	| "goalSeekFormula"
	| "goalSeekInput"
	// No value tried gave the formula a number.
	| "goalSeekNone"
	// A data table: smaller than two rows and two columns, or an input cell missing, inside the table or on the
	// table's row or column of values for the wrong kind.
	| "dataTableRange"
	| "dataTableInput"
	// A scenario: its name empty, too long or another's; no changing cells or more than SCENARIO_MAX_CELLS; a
	// changing cell holding a formula; a value for each changing cell missing; a protected scenario changed on a
	// protected sheet; none at the index.
	| "scenarioName"
	| "scenarioCells"
	| "scenarioFormula"
	| "scenarioValues"
	| "scenarioLocked"
	| "scenarioMissing"

export interface SheetScenarioCell {
	readonly row: number
	readonly col: number
	// The value as the session's locale types it.
	readonly value: string
}

export interface SheetScenario {
	readonly name: string
	readonly comment: string
	readonly user: string
	// Prevent changes, and Hide (both apply while the sheet is protected).
	readonly locked: boolean
	readonly hidden: boolean
	readonly cells: readonly SheetScenarioCell[]
}

export interface SheetScenarios {
	readonly scenarios: readonly SheetScenario[]
	// The scenario shown last, -1 for none.
	readonly current: number
	// Sheet protection holds the scenarios' protection (Prevent changes, Hide) to account.
	readonly protected: boolean
}

// A scenario as the dialog gives it: its changing cells in order, each value as typed in the session's locale.
export interface SheetScenarioInput {
	readonly name: string
	readonly comment: string
	readonly locked: boolean
	readonly hidden: boolean
	readonly cells: readonly SheetCellAt[]
	readonly values: readonly string[]
}

// Excel's limits ("Switch between various sets of values by using scenarios", support.microsoft.com): 32 changing
// cells; a name of 255 characters.
export const SCENARIO_MAX_CELLS = 32
export const SCENARIO_MAX_NAME = 255
