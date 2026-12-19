import { defineSheetFeature, type SheetChangeSink, type SheetEditStep } from "../../sheet/registry"
import { sliceClock, type SliceClock, type Slicing } from "../../slicing"
import { CellKind } from "../model/types"
import { writeLogged } from "./cells"
import type { XlsxDocument } from "./document"
import { CellLog, type CellState } from "./history"

// When the workbook calculates (calcPr calcMode, ECMA-376 Part 1 §18.2.2): automatically, automatically but for data
// tables (held back until Calculate Now), or under manual calculation only the formulas an edit writes itself, the
// rest held back until Calculate Now (Excel's F9, Shift+F9 for the active sheet alone; LibreOffice's Recalculate).
// Calculate Now is not undoable, as in Excel; the mode is a change of the file, undone as one. Under manual
// calculation with calcPr calcOnSave, a save calculates what waits first. Precision as displayed (calcPr
// fullPrecision="0", §18.2.2; LibreOffice's "Precision as shown") calculates with numbers as their cells show them;
// set, it rounds the numbers the cells hold for good, as Excel does, the whole undone as one.

export type SheetCalcMode = "auto" | "manual" | "autoNoTable"

// What the session's state carries of the workbook's calculation.
export interface SheetCalculation {
	readonly mode: SheetCalcMode
	// Results wait for Calculate Now.
	readonly pending: boolean
	// Numbers are calculated as their cells show them.
	readonly displayedPrecision: boolean
}

declare module "../../sheet/protocol" {
	interface SheetCommandMap {
		// Calculate Now; with `sheet`, that sheet alone (Calculate Sheet).
		"calc.now": { readonly sheet?: SheetId }
		"calc.mode": { readonly mode: SheetCalcMode }
		"calc.precision": { readonly displayed: boolean }
	}
	interface SheetStateExtensionMap {
		readonly calculation?: SheetCalculation
	}
}

export const calculationFeature = defineSheetFeature<XlsxDocument>({
	id: "calculation",
	commands: {
		"calc.now": {
			info: { write: true, anySheet: true },
			run: async (context, command) => {
				await context.engine?.()
				await context.doc.calculateNow(
					command.sheet,
					context.changes,
					context.slicing === undefined ? undefined : sliceClock(context.slicing)
				)

				return null
			}
		},
		"calc.mode": {
			info: { write: true, anySheet: true },
			run: async (context, command) => {
				const doc = context.doc
				const clock = (): SliceClock | undefined => (context.slicing === undefined ? undefined : sliceClock(context.slicing))
				const before = doc.calcMode

				// An OpenDocument file saves whether it calculates automatically alone (AutoCalculate).
				if (command.mode === before || (command.mode === "autoNoTable" && doc.workbook.format === "ods")) return null
				if (command.mode !== "manual") await context.engine?.()

				await doc.setCalcMode(command.mode, context.changes, clock())

				return {
					bytes: 64,
					undo: sink => doc.setCalcMode(before, sink, clock()).then(() => undefined),
					redo: sink => doc.setCalcMode(command.mode, sink, clock()).then(() => undefined)
				}
			}
		},
		"calc.precision": {
			info: { write: true, anySheet: true },
			run: async (context, command) => {
				const doc = context.doc
				const clock = (): SliceClock | undefined => (context.slicing === undefined ? undefined : sliceClock(context.slicing))

				if (command.displayed === doc.displayedPrecision) return null

				// Every sheet's numbers and formulas take the setting.
				await doc.readyAllSheets(context.slicing)
				await context.engine?.()
				await doc.setDisplayedPrecision(command.displayed, context.changes, clock())

				const steps = command.displayed ? await roundNumbers(doc, context.changes, context.slicing) : []

				return {
					bytes: steps.reduce((bytes, step) => bytes + step.bytes, 64),
					undo: async sink => {
						for (const step of [...steps].reverse()) await step.undo(sink)

						await doc.setDisplayedPrecision(!command.displayed, sink, clock())
					},
					redo: async sink => {
						await doc.setDisplayedPrecision(command.displayed, sink, clock())

						for (const step of steps) await step.redo(sink)
					}
				}
			}
		}
	},
	state: {
		// Automatic calculation at full precision is the default: a state without the extension calculates so.
		calculation: context => {
			const doc = context.doc
			const mode = doc.calcMode
			const pending = doc.calcPending

			return mode !== "auto" || pending || doc.displayedPrecision
				? { mode, pending, displayedPrecision: doc.displayedPrecision }
				: undefined
		}
	}
})

// The numbers the cells of every worksheet hold, rounded as their cells show them: a step per sheet that had any.
async function roundNumbers(doc: XlsxDocument, changes: SheetChangeSink, slicing: Slicing | undefined): Promise<SheetEditStep[]> {
	const steps: SheetEditStep[] = []

	for (const entry of doc.worksheets()) {
		const model = entry.model

		if (model === null) continue

		const { numbers } = doc.precisionCells(model)

		if (numbers.length === 0) continue

		const states = numbers.map((cell): CellState => ({
			present: true,
			kind: CellKind.NUMBER,
			value: cell.value,
			style: cell.style,
			formula: -1,
			shown: undefined
		}))

		steps.push(
			await writeLogged(
				doc,
				entry.id,
				numbers.map(cell => cell.row),
				numbers.map(cell => cell.col),
				states,
				new CellLog(),
				changes,
				slicing
			)
		)
	}

	return steps
}
