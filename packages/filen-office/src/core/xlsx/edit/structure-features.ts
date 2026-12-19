import type { SheetFeature } from "../../sheet/registry"
import type { XlsxDocument } from "./document"
import { freezeFeature } from "./freeze"
import { hideFeature } from "./hide"
import { outlineFeature } from "./outline"
import { mergeFeature } from "./merge"
import { protectionFeature } from "./protection"
import { sheetCopyFeature } from "./sheetCopy"
import { moveCellsFeature } from "./moveCells"
import { shiftCellsFeature } from "./shiftCells"
import { sheetOpsFeature } from "./sheets"
import { showViewFeature } from "./showView"

// The structure features of an xlsx session: sheets deleted, moved, hidden and coloured; rows and columns hidden and grouped;
// frozen panes; gridlines and headings shown; merges; protection; sheets duplicated; cells inserted, deleted and dragged.
export const STRUCTURE_FEATURES: readonly SheetFeature<XlsxDocument>[] = [
	sheetOpsFeature,
	sheetCopyFeature,
	hideFeature,
	outlineFeature,
	freezeFeature,
	showViewFeature,
	mergeFeature,
	protectionFeature,
	shiftCellsFeature,
	moveCellsFeature
]
