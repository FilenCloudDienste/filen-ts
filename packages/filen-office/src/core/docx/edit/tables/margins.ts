import type { Node } from "prosemirror-model"
import type { StoryPart } from "../../model/index"
import type { CellMarginsProps, ResolvedCellMargins, WidthProps } from "../../props/index"
import { marginTwips, resolveCellMargins } from "../../styles/cellMargins"
import type { DocxEditContext } from "../context"
import { MAIN, dataAttr, type ElementData } from "../copies"
import { baseTableProps, tableOverrides } from "./map"

// A table's cell margins (w:tblCellMar): the left and right ones keep the text of every cell off its borders: what a
// column must leave room for, and what a picture in a cell may not take. Resolved as layout resolves them
// (styles/cellMargins.ts): what a command set, else the table's own, else its style hierarchy's (the document's
// default table style for a table naming none), each side on its own, else the standard's default.

// The w:tcMar a copy of another part's cell carries (its source w:tcPr's).
export function copiedMargins(copy: ElementData | undefined): CellMarginsProps | undefined {
	const holder = copy?.children.find(entry => entry.uri === MAIN && entry.name === "tcMar")

	if (holder === undefined) return undefined

	const out: { top?: WidthProps; start?: WidthProps; bottom?: WidthProps; end?: WidthProps } = {}

	for (const child of holder.children) {
		if (child.uri !== MAIN) continue

		const side =
			child.name === "left" || child.name === "start"
				? "start"
				: child.name === "right" || child.name === "end"
					? "end"
					: child.name === "top" || child.name === "bottom"
						? child.name
						: null
		const type = dataAttr(child, "type")
		const value = Number(dataAttr(child, "w") ?? "0")

		if (side !== null)
			out[side] = {
				value: Number.isFinite(value) ? value : 0,
				type: type === "nil" || type === "pct" || type === "auto" ? type : "dxa"
			}
	}

	return out
}

// A table's cell margins; of a table not made yet when `table` is null (its style `styleId`).
export function tableMargins(part: StoryPart, context: DocxEditContext, table: Node | null, styleId?: string | null): ResolvedCellMargins {
	let style = styleId ?? null
	let own: CellMarginsProps | undefined

	if (table !== null) {
		const set = tableOverrides(table).cellMargins

		own =
			set !== undefined
				? {
						top: { value: set.top, type: "dxa" },
						start: { value: set.left, type: "dxa" },
						bottom: { value: set.bottom, type: "dxa" },
						end: { value: set.right, type: "dxa" }
					}
				: baseTableProps(part, context.store, table).cellMargins
		style = (table.attrs["styleId"] as string | null) ?? null
	}

	// The style hierarchy, its root first.
	const layers: (CellMarginsProps | undefined)[] = [own]

	for (
		let current = context.resolver.tableStyle(style ?? undefined), depth = 0;
		current !== undefined && depth < 64;
		current = context.styles.parent(current), depth++
	)
		layers.unshift(current.table.cellMargins)

	return resolveCellMargins(layers)
}

// A table's left and right cell margins together (twips), which keep the text of every cell off its borders.
export function tableCellMargins(part: StoryPart, context: DocxEditContext, table: Node | null, styleId?: string | null): number {
	const margins = tableMargins(part, context, table, styleId)

	return Math.max(0, Math.round(marginTwips(margins.start))) + Math.max(0, Math.round(marginTwips(margins.end)))
}

// The narrowest a grid column of a table with cell margins `margins` may get: room for the margins, at least a
// twip.
export function minColumn(margins: number): number {
	return Math.max(1, margins)
}
