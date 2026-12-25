import { CellFlag, type SheetRenderStyle } from "../../core/sheet/protocol"
import type { SheetGridModel } from "./model"
import { CF_ICON_DECORATOR } from "./overlays/cf"
import { TEXT_PADDING, textRuns } from "./paint/cells"
import { indentWidth, layoutText, lineHeight, textFont, type TextMeasurer } from "./paint/text"
import { entryText, type GridTile } from "./tiles"

// The height a row needs for a wrapped cell, as the grid draws it: one measure for the fit after an edit (rowFit)
// and the explicit autofit (autofit), so neither shrinks a row the other grew.

// The row's padding beyond its lines.
export const ROW_PADDING = 2

// What a conditional format's icon takes of the width of a held tile's entry, at 100 %.
export function iconInset(tile: GridTile, entry: number): number {
	return ((tile.flags[entry] ?? 0) & CF_ICON_DECORATOR.mask) === 0 ? 0 : (CF_ICON_DECORATOR.inset ?? 0)
}

// The height at 100 % of a held tile's wrapped entry in a column `colWidth` px wide at 100 %: its rich runs, its
// indent and its icon included, each line as tall as its largest run. A number breaks only where its format does.
export function wrappedCellHeight(
	model: SheetGridModel,
	tile: GridTile,
	entry: number,
	style: SheetRenderStyle,
	colWidth: number,
	measurer: TextMeasurer,
	base: SheetRenderStyle,
	fallback: string
): number {
	const indent = indentWidth(measurer, style, textFont(style, base, fallback, 1, measurer.faces).css)
	const number = ((tile.flags[entry] ?? 0) & CellFlag.NUMBER) !== 0
	const width = number ? Number.POSITIVE_INFINITY : Math.max(1, colWidth - iconInset(tile, entry) - 2 * TEXT_PADDING - 1 - indent)
	const lines = layoutText(measurer, entryText(tile, entry), textRuns(model, tile, entry), style, {
		wrap: true,
		width,
		base,
		fallback,
		scale: 1
	})

	return lines.reduce((sum, line) => sum + lineHeight(line.px), 0) + ROW_PADDING
}
