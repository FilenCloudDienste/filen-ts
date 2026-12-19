import { useEffect, useRef, useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import type { SheetTraceArea } from "@filen/office/core/sheet"
import type { SheetGridHandle, SheetGridState, SheetShortcut } from "@filen/office/react/sheet"
import { useRegionalLanguage } from "@/features/office/lib/regionalFormat"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import { sheetLocaleOf } from "@/features/spreadsheet/formulaBar/sheetLocale"
import { registerInsertFunction, requestInsertFunction } from "@/features/spreadsheet/formulas/insertFunction.logic"
import { InsertFunctionDialog, type InsertFunctionState } from "@/features/spreadsheet/formulas/insertFunctionDialog"
import {
	cellKey,
	mergeArrows,
	traceLayer,
	traceLevel,
	type SheetCellAt,
	type TraceArrow
} from "@/features/spreadsheet/formulas/traceArrows"

// The Formulas tab's tools beside the formula bar: Insert Function (the dialog, from fx, the ribbon or Ctrl+F2), and
// Formula Auditing: Trace Precedents and Dependents (each click one level further, as in Excel), Remove Arrows and
// Error Checking (the next cell holding an error). Arrows go at the next edit, undo or redo, as they would go stale.

export interface SheetFormulaToolsOptions {
	grid: SheetGridState
	gridRef: RefObject<SheetGridHandle | null>
	canEdit: boolean
	// A text file: it calculates nothing to trace.
	text: boolean
}

interface TraceWalk {
	// The cell the trace started at, and the workbook's version then: another active cell or an edit starts again.
	readonly start: string
	readonly traced: Set<string>
	frontier: SheetCellAt[]
}

export function useSheetFormulaTools({ grid, gridRef, canEdit, text }: SheetFormulaToolsOptions): SheetBodyExtension {
	const { t } = useTranslation("preview")
	const locale = sheetLocaleOf(useRegionalLanguage())
	const { model } = grid
	const [dialog, setDialog] = useState<InsertFunctionState | null>(null)
	// The arrows drawn, with the edit count (SheetGridSnapshot.edits) they were traced at: an edit, undo or redo leaves
	// them behind.
	const [drawn, setDrawn] = useState<{ readonly edits: number; readonly arrows: readonly TraceArrow[] }>({ edits: -1, arrows: [] })
	const walks = useRef<{ precedents: TraceWalk | null; dependents: TraceWalk | null }>({ precedents: null, dependents: null })
	const arrows = drawn.edits === grid.edits ? drawn.arrows : []

	useEffect(() => {
		if (!canEdit) {
			return undefined
		}

		// An open entry stays open behind the dialog (held before the dialog takes focus from its editor): Insert adds
		// the call to it, Cancel leaves it as it was.
		const unregister = registerInsertFunction(model, name => {
			const typed = model.getSnapshot().editing?.text ?? null
			const entry = typed?.startsWith("=") === true ? typed : null

			model.holdEntry(typed !== null)
			setDialog(name === null ? { step: "pick", chosen: null, entry } : { step: "arguments", name, fromPick: false, entry })
		})

		return () => {
			unregister()
			model.holdEntry(false)
		}
	}, [model, canEdit])

	function dialogChanged(state: InsertFunctionState | null): void {
		if (state === null) {
			model.holdEntry(false)
		}

		setDialog(state)
	}

	async function trace(direction: "precedents" | "dependents"): Promise<void> {
		const { sheet, selection } = model.getSnapshot()
		const active = { sheet, row: selection.active.row, col: selection.active.col }
		const at = model.getSnapshot().edits
		const start = `${String(at)}@${cellKey(active)}`
		let walk = walks.current[direction]

		if (walk?.start !== start) {
			walk = { start, traced: new Set(), frontier: [active] }
			walks.current[direction] = walk
		}

		const asked = walk.frontier

		if (asked.length === 0) {
			return
		}

		const answers: { cell: SheetCellAt; areas: readonly SheetTraceArea[] }[] = []

		for (const cell of asked) {
			walk.traced.add(cellKey(cell))

			const result = await model.session.query("audit.trace", { ...cell, direction }).catch(() => null)

			if (result === null || "refused" in result) {
				continue
			}

			answers.push({ cell, areas: result.areas })
		}

		const level = traceLevel(direction, answers, walk.traced)

		walk.frontier = level.next

		if (level.arrows.length === 0 && arrows.length === 0) {
			toast.info(t(direction === "precedents" ? "previewSheetTraceNoPrecedents" : "previewSheetTraceNoDependents"), {
				id: "sheetTrace"
			})

			return
		}

		setDrawn(current => ({ edits: at, arrows: mergeArrows(current.edits === at ? current.arrows : [], level.arrows) }))
	}

	function removeArrows(): void {
		setDrawn({ edits: -1, arrows: [] })
		walks.current = { precedents: null, dependents: null }
	}

	async function errorChecking(): Promise<void> {
		const { sheet, selection } = model.getSnapshot()
		const found = await model.session
			.query("audit.nextError", { sheet, row: selection.active.row, col: selection.active.col })
			.catch(() => null)

		if (found === null) {
			toast.info(t("previewSheetErrorCheckingNone"), { id: "sheetErrorChecking" })

			return
		}

		gridRef.current?.goTo(found)
	}

	function insertFunction(): void {
		requestInsertFunction(model)
	}

	const tools = {
		insertFunction: canEdit ? insertFunction : undefined,
		tracePrecedents: text
			? undefined
			: () => {
					void trace("precedents")
				},
		traceDependents: text
			? undefined
			: () => {
					void trace("dependents")
				},
		removeArrows: arrows.length > 0 ? removeArrows : undefined,
		errorChecking: text
			? undefined
			: () => {
					void errorChecking()
				}
	}

	return {
		id: "formulaTools",
		...(arrows.length > 0 && { grid: { id: "formulaTools", layers: [traceLayer(arrows, grid.sheet)] } }),
		dialogs: (
			<InsertFunctionDialog
				model={model}
				locale={locale}
				state={dialog}
				onStateChange={dialogChanged}
			/>
		),
		shortcut: (shortcut: SheetShortcut) => {
			const run =
				shortcut === "insertFunction"
					? tools.insertFunction
					: shortcut === "tracePrecedents"
						? tools.tracePrecedents
						: shortcut === "traceDependents"
							? tools.traceDependents
							: shortcut === "removeArrows"
								? tools.removeArrows
								: shortcut === "errorChecking"
									? tools.errorChecking
									: undefined

			if (run === undefined) {
				return false
			}

			run()

			return true
		},
		ribbon: { formulaTools: { ...tools, arrowsShown: arrows.length > 0 } }
	}
}
