import { orderedAxisSpans, moveAxisSpans } from "../../sheet/axisSpans"
import { callsSubtotal, rowSpans, subtotalFormula, subtotalPlan, subtotalRefusal, subtotalRuns } from "../../sheet/data/subtotal"
import { inGrid } from "../../sheet/data/tools"
import { OUTLINE_MAX_LEVEL } from "../../sheet/outlineGroups"
import { SHEET_MAX_ROWS, type SheetCommandOf, type SheetId, type SheetRange, type SheetRefusal } from "../../sheet/protocol"
import { defineSheetFeature, type SheetChangeSink, type SheetHandled } from "../../sheet/registry"
import type { Slicing } from "../../slicing"
import type { SheetStore } from "../model/store"
import { setCells } from "./cells"
import type { XlsxDocument } from "./document"
import { applyFormat } from "./format"
import { outlineAxis } from "./outline"
import { moveAxis } from "./structure-basic"
import { Steps } from "./tables"

// Subtotal and Remove All over a workbook, each one undo step: the rows inserted (or deleted) as axis.insert and
// axis.delete move them, so references elsewhere follow; the SUBTOTAL formulas and labels written as typed en-US
// entries, the labels bold; the outline grouped as Group does it.

// The rows of `range` after its header holding a SUBTOTAL formula in its columns.
function subtotalRows(document: XlsxDocument, sheet: SheetId, range: SheetRange): number[] {
	const model = document.model(sheet)

	if (model === null) return []

	const store = model.store as SheetStore
	const rows: number[] = []

	for (const block of store.blocks) {
		const formulas = block.formulas

		if (formulas === null) continue

		for (let i = 0; i < block.rowCount; i++) {
			const row = block.firstRow + (block.rows[i] ?? 0)

			if (row <= range.startRow || row > range.endRow) continue

			for (let k = block.rowStarts[i] ?? 0, end = block.rowStarts[i + 1] ?? 0; k < end; k++) {
				const col = block.cols[k] ?? 0
				const formula = formulas[k] ?? -1

				if (col < range.startCol || col > range.endCol || formula < 0) continue

				if (callsSubtotal(document.formulaText(model, formula, row, col))) {
					rows.push(row)

					break
				}
			}
		}
	}

	return rows
}

// Every outline level over the rows taken off: null, or why it was refused (what `steps` held undone).
async function ungroupRows(
	document: XlsxDocument,
	sheet: SheetId,
	start: number,
	end: number,
	steps: Steps,
	changes: SheetChangeSink
): Promise<SheetRefusal | null> {
	for (let level = 0; level < OUTLINE_MAX_LEVEL; level++) {
		const handled = await outlineAxis(document, sheet, "rows", { op: "ungroup", spans: [{ start, end }] }, changes)

		if (handled === null) return null

		const refusal = await steps.add(handled, changes)

		if (refusal !== null) return refusal
	}

	return null
}

// The list's subtotal rows deleted and its outline taken off: the list's rows after, or why it was refused.
async function removeSubtotals(
	document: XlsxDocument,
	sheet: SheetId,
	range: SheetRange,
	steps: Steps,
	changes: SheetChangeSink,
	slicing: Slicing | undefined
): Promise<{ readonly range: SheetRange } | { readonly refused: SheetRefusal }> {
	const rows = subtotalRows(document, sheet, range)
	const spans = rowSpans(rows)

	if (spans.length > 0) {
		const deleted = await moveAxisSpans(orderedAxisSpans(spans, SHEET_MAX_ROWS), changes, span =>
			moveAxis(document, sheet, "rows", "delete", span.at, span.count, changes, slicing)
		)
		const refusal = await steps.add(deleted, changes)

		if (refusal !== null) return { refused: refusal }
	}

	const after = { ...range, endRow: range.endRow - rows.length }
	const refusal = await ungroupRows(document, sheet, after.startRow + 1, Math.max(after.startRow + 1, after.endRow), steps, changes)

	return refusal === null ? { range: after } : { refused: refusal }
}

export async function subtotal(
	document: XlsxDocument,
	command: SheetCommandOf<"data.subtotal">,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const { sheet, groupBy, fn, columns, labels } = command
	const refusal = subtotalRefusal(command.range, groupBy, fn, columns)

	if (refusal !== null) return { refused: refusal }

	await document.ready(sheet, slicing)

	const steps = new Steps()
	let range = command.range

	if (command.replace) {
		const removed = await removeSubtotals(document, sheet, range, steps, changes, slicing)

		if ("refused" in removed) return removed

		range = removed.range
	}

	if (range.endRow <= range.startRow) {
		await steps.rollback(changes)

		return { refused: { reason: "unsupported", detail: "subtotalRange" } }
	}

	const key = (row: number): string => document.cellView(sheet, row, groupBy).text.toLowerCase()
	const runs = subtotalRuns(range.startRow + 1, range.endRow, key)
	const labelOf = runs.map(run => document.cellView(sheet, run.start, groupBy).text)
	const plan = subtotalPlan(runs)

	if (plan === null || plan.grand >= SHEET_MAX_ROWS) {
		await steps.rollback(changes)

		return { refused: { reason: "tooLarge" } }
	}

	const inserted = await moveAxisSpans(orderedAxisSpans(plan.inserts, SHEET_MAX_ROWS), changes, span =>
		moveAxis(document, sheet, "rows", "insert", span.at, span.count, changes, slicing)
	)
	const failed = await steps.add(inserted, changes)

	if (failed !== null) return { refused: failed }

	const rows: number[] = []
	const cols: number[] = []
	const inputs: string[] = []
	const write = (row: number, col: number, input: string): void => {
		rows.push(row)
		cols.push(col)
		inputs.push(input)
	}
	const labelled = !columns.includes(groupBy)
	// A label is text whatever it reads as.
	const label = (text: string): string => `'${text}`

	plan.groups.forEach((group, g) => {
		if (labelled) write(group.total, groupBy, label(labels.group.replace("{value}", () => labelOf[g] ?? "")))

		for (const col of columns) write(group.total, col, subtotalFormula(fn, col, group.start, group.end))
	})

	if (labelled) write(plan.grand, groupBy, label(labels.grand))

	for (const col of columns) write(plan.grand, col, subtotalFormula(fn, col, plan.first, plan.last))

	const writes: [() => Promise<SheetHandled>, ...(() => Promise<SheetHandled>)[]] = [
		() =>
			setCells(
				document,
				sheet,
				{ rows: Uint32Array.from(rows), cols: Uint16Array.from(cols), inputs, canonical: new Uint8Array(inputs.length).fill(1) },
				changes,
				undefined,
				slicing
			)
	]

	if (labelled) {
		const bold: SheetRange[] = [...plan.groups.map(group => group.total), plan.grand].map(row => ({
			startRow: row,
			endRow: row,
			startCol: groupBy,
			endCol: groupBy
		}))

		writes.push(() => applyFormat(document, sheet, bold, { bold: true }, changes, slicing))
	}

	writes.push(
		() => outlineAxis(document, sheet, "rows", { op: "group", spans: [{ start: plan.first, end: plan.last }] }, changes),
		() =>
			outlineAxis(
				document,
				sheet,
				"rows",
				{ op: "group", spans: plan.groups.map(group => ({ start: group.start, end: group.end })) },
				changes
			)
	)

	for (const run of writes) {
		const stepRefusal = await steps.add(await run(), changes)

		if (stepRefusal !== null) return { refused: stepRefusal }
	}

	changes.select(sheet, {
		activeRow: range.startRow,
		activeCol: range.startCol,
		ranges: [{ ...range, endRow: plan.grand }]
	})

	return steps.step()
}

async function removeAll(
	document: XlsxDocument,
	command: SheetCommandOf<"data.removeSubtotals">,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	if (!inGrid(command.range)) return { refused: { reason: "tooLarge" } }

	await document.ready(command.sheet, slicing)

	const steps = new Steps()
	const removed = await removeSubtotals(document, command.sheet, command.range, steps, changes, slicing)

	return "refused" in removed ? removed : steps.step()
}

export const subtotalFeature = defineSheetFeature<XlsxDocument>({
	id: "subtotal",
	commands: {
		"data.subtotal": {
			info: { write: true },
			run: (context, command) => subtotal(context.doc, command, context.changes, context.slicing)
		},
		"data.removeSubtotals": {
			info: { write: true },
			run: (context, command) => removeAll(context.doc, command, context.changes, context.slicing)
		}
	}
})
