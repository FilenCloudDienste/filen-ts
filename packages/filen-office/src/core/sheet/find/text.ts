import type { SheetRange } from "../protocol"
import { defineSheetFeature, type SheetReadContext } from "../registry"
import { TEXT_SHEET, textFeature, type TextSheetDocument } from "../text"
import { findCells, findFormat, replaceCells, type FindDocument, type FindSheet } from "./find"
import { changeSpelling, spellingCells } from "./spelling"

// Find and Replace over a text file's one sheet: what a cell shows is what was typed.

class TextFindSheet implements FindSheet {
	private readonly document: TextSheetDocument

	constructor(document: TextSheetDocument) {
		this.document = document
	}

	scan(range: SheetRange, visit: (row: number, col: number) => boolean): boolean {
		const rows = this.document.rows
		const last = Math.min(range.endRow, rows.length - 1)

		for (let row = range.startRow; row <= last; row++) {
			const values = rows[row]

			if (values === undefined) continue

			const end = Math.min(range.endCol, values.length - 1)

			for (let col = range.startCol; col <= end; col++) if ((values[col] ?? "") !== "" && visit(row, col)) return true
		}

		return false
	}

	shown(row: number, col: number): string {
		return this.document.text(row, col)
	}

	typed(row: number, col: number): string {
		return this.document.text(row, col)
	}

	filled(): boolean {
		return false
	}

	text(row: number, col: number): string | null {
		const text = this.document.text(row, col)

		return text === "" ? null : text
	}

	// A text file's cells have no formats of their own.
	format(): string {
		return ""
	}

	annotations(): Promise<null> {
		return Promise.resolve(null)
	}
}

function findDocument(context: SheetReadContext<TextSheetDocument>): FindDocument {
	const cells = new TextFindSheet(context.doc)

	return {
		searched: () => [TEXT_SHEET],
		sheet: sheet => Promise.resolve(sheet === TEXT_SHEET ? cells : null),
		write: (sheet, entries, changes) =>
			textFeature.commands?.["cells.set"]?.run({ ...context, changes }, { type: "cells.set", sheet, cells: entries }) ?? {
				refused: { reason: "unsupported" }
			},
		// A text file's cells hold what is typed, never read as a value.
		splice: (sheet, cell, changes) => {
			const text = context.doc.text(cell.row, cell.col)
			const next = text.slice(0, cell.from) + cell.replacement + text.slice(cell.to)

			return sheet !== TEXT_SHEET || next === text
				? null
				: (textFeature.commands?.["cells.set"]?.run(
						{ ...context, changes },
						{
							type: "cells.set",
							sheet,
							cells: { rows: Uint32Array.of(cell.row), cols: Uint16Array.of(cell.col), inputs: [next] }
						}
					) ?? { refused: { reason: "unsupported" } })
		}
	}
}

export const textFindFeature = defineSheetFeature<TextSheetDocument>({
	id: "find",
	commands: {
		"find.replace": {
			info: { write: true },
			run: (context, command) => replaceCells(findDocument(context), command, context)
		},
		"spelling.change": {
			info: { write: true },
			run: (context, command) => changeSpelling(findDocument(context), command, context)
		}
	},
	queries: {
		find: { run: (context, request) => findCells(findDocument(context), request, context) },
		"find.format": { run: (context, request) => findFormat(findDocument(context), request, context) },
		"spelling.cells": { run: (context, request) => spellingCells(findDocument(context), request, context) }
	}
})
