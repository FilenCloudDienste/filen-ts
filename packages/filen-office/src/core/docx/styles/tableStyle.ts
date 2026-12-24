// Portions derived from SuperDoc 1.46.3 (packages/layout-engine/style-engine/src/ooxml/index.ts:
// determineCellStyleTypes, TABLE_STYLE_PRECEDENCE, DEFAULT_TBL_LOOK), copyright Harbour and the SuperDoc
// contributors, licensed under the GNU Affero General Public License v3.0. Modified for @filen/office.

import type { TableLook } from "../props/types"
import type { TableStyleType } from "./styles"

// Word applies 0x04A0 (first row, first column, no vertical banding) to tables without w:tblLook.
export const DEFAULT_TABLE_LOOK: TableLook = {
	firstRow: true,
	lastRow: false,
	firstColumn: true,
	lastColumn: false,
	noHBand: false,
	noVBand: true
}

// Conditional formats in the order they apply (later wins). Word paints column banding over row banding and
// column edges under row edges, which differs from the order listed in §17.7.6.
export const CONDITION_ORDER: readonly TableStyleType[] = [
	"wholeTable",
	"band1Horz",
	"band2Horz",
	"band1Vert",
	"band2Vert",
	"firstCol",
	"lastCol",
	"firstRow",
	"lastRow",
	"nwCell",
	"neCell",
	"swCell",
	"seCell"
]

// One bit per condition, by its position in CONDITION_ORDER.
export function conditionBit(type: TableStyleType): number {
	return 1 << CONDITION_ORDER.indexOf(type)
}

const BIT_WHOLE = 1 << 0
const BIT_BAND1_HORZ = 1 << 1
const BIT_BAND2_HORZ = 1 << 2
const BIT_BAND1_VERT = 1 << 3
const BIT_BAND2_VERT = 1 << 4
const BIT_FIRST_COL = 1 << 5
const BIT_LAST_COL = 1 << 6
const BIT_FIRST_ROW = 1 << 7
const BIT_LAST_ROW = 1 << 8
const BIT_NW = 1 << 9
const BIT_NE = 1 << 10
const BIT_SW = 1 << 11
const BIT_SE = 1 << 12

// Conditions that describe a whole row (for w:trPr of a table style).
export const ROW_CONDITIONS = BIT_WHOLE | BIT_BAND1_HORZ | BIT_BAND2_HORZ | BIT_FIRST_ROW | BIT_LAST_ROW

// Where a cell sits. Columns are grid columns (w:tblGrid), so spans, merges and w:gridBefore do not shift
// the first/last-column and vertical banding regions. w:cnfStyle is a cache Word recomputes from the position,
// so it plays no part here.
export interface CellPosition {
	readonly rowIndex: number
	readonly rowCount: number
	readonly gridColumn: number
	readonly gridSpan: number
	readonly gridColumnCount: number
	// The leading rows that repeat as header rows (w:tblHeader), 0 when not given: formatted as the first row.
	readonly headerRows?: number
}

const ALL_CONDITIONS = (1 << CONDITION_ORDER.length) - 1

// The conditions applying to one cell as a bit mask over CONDITION_ORDER. `defined`: those the table style (or one it
// is based on) defines. An edge row or column the look turns on but the style does not define is a plain one, banded
// and counted as the others (as Word's own w:cnfStyle has it).
export function cellConditions(
	look: TableLook,
	position: CellPosition,
	rowBandSize: number,
	colBandSize: number,
	defined: number = ALL_CONDITIONS
): number {
	const { rowIndex, rowCount, gridColumn, gridColumnCount } = position
	const top = look.firstRow && rowIndex === 0
	const bottom = look.lastRow && rowCount > 0 && rowIndex === rowCount - 1
	const left = look.firstColumn && gridColumn === 0
	const right = look.lastColumn && gridColumnCount > 0 && gridColumn + Math.max(1, position.gridSpan) >= gridColumnCount
	// The rows and columns banding starts after. A first row or column is no last one (MS-DOC §2.4.6.6).
	const headRows = look.firstRow && (defined & BIT_FIRST_ROW) !== 0 ? Math.max(1, position.headerRows ?? 0) : 0
	const headColumns = look.firstColumn && (defined & BIT_FIRST_COL) !== 0 ? 1 : 0
	const firstRow = rowIndex < headRows
	const firstColumn = gridColumn < headColumns
	const lastRow = bottom && !firstRow && (defined & BIT_LAST_ROW) !== 0
	const lastColumn = right && !firstColumn && (defined & BIT_LAST_COL) !== 0
	let mask = BIT_WHOLE

	// Bands leave out the edge rows and columns; a band size of 0 is no banding (MS-OI29500 §2.1.253).
	if (!look.noHBand && rowBandSize > 0 && !firstRow && !lastRow)
		mask |= Math.floor((rowIndex - headRows) / rowBandSize) % 2 === 0 ? BIT_BAND1_HORZ : BIT_BAND2_HORZ
	if (!look.noVBand && colBandSize > 0 && !firstColumn && !lastColumn)
		mask |= Math.floor((gridColumn - headColumns) / colBandSize) % 2 === 0 ? BIT_BAND1_VERT : BIT_BAND2_VERT

	if (firstRow) mask |= BIT_FIRST_ROW
	if (lastRow) mask |= BIT_LAST_ROW
	if (firstColumn) mask |= BIT_FIRST_COL
	if (lastColumn) mask |= BIT_LAST_COL

	// Corners need both their row and column flags (MS-OI29500); a cell in several takes the first of these.
	if (top && left) mask |= BIT_NW
	else if (top && right) mask |= BIT_NE
	else if (bottom && !firstRow && left) mask |= BIT_SW
	else if (bottom && !firstRow && right) mask |= BIT_SE

	return mask
}
