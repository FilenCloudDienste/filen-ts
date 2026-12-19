import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import type { SheetCommand, SheetFileKind, SheetId } from "@filen/office/core/sheet"
import type { SheetPageSetup, SheetPrintPatch } from "@filen/office/core/sheet/print"
import type { SheetGridModel, SheetGridState } from "@filen/office/react/sheet"
import type { PrintSheetRequest } from "@filen/office/react/sheet/print"
import type { PageRange } from "@filen/office/core/pdfedit/pageRanges"
import type { SheetGridExtension } from "@filen/office/react/sheet"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import type { PrintSheetSettings } from "@/features/spreadsheet/print/print.logic"
import { SheetPrintDialog } from "@/features/spreadsheet/print/printDialog"
import { sheetSettings } from "@/features/spreadsheet/print/printSettings"
import { isTextSheetKind } from "@/features/spreadsheet/lib/sheetKind"
import { useLatestRef } from "@/lib/useLatestRef"
import { pageBreakLines, paintPageBreaks } from "@/features/spreadsheet/print/pageBreaks"
import { SheetPageSetupDialog, type PageSetupTab } from "@/features/spreadsheet/print/pageSetupDialog"
import { usePageSetup } from "@/features/spreadsheet/print/usePageSetup"
import { log } from "@/lib/log"

// What the Page Layout tab runs on the sheet shown.
export interface SheetPageLayoutCommands {
	// Writes page setup choices into the sheet (one undo step).
	readonly apply: (patch: SheetPrintPatch) => void
	// Opens the Page Setup dialog on a tab.
	readonly pageSetup: (tab: PageSetupTab) => void
}

// The page setup is written into OOXML worksheets only.
function writesPageSetup(kind: SheetFileKind): boolean {
	return kind === "xlsx" || kind === "xlsm" || kind === "xltx" || kind === "xltm"
}

export interface SheetPrint {
	readonly extension: SheetBodyExtension
	// Opens the print dialog (the file menu's Print…); undefined while the session cannot print or the file may not be downloaded.
	readonly open: (() => void) | undefined
}

// Printing: Mod+P and the file menu open the print dialog over the sheet on show, its settings read first (an open
// entry committed before), so the dialog opens with the pages as they print. A print is an export: never of a file
// that may not be downloaded, where Mod+P is taken and does nothing. Page layout: the Page Layout tab's commands and
// its Page Setup dialog, and Page Break Preview's lines on the grid (drawn only while on; the setup is read then).
export function useSheetPrint({
	grid,
	model,
	kind,
	name,
	offered,
	canEdit,
	run,
	onSavePdf
}: {
	grid: SheetGridState
	model: SheetGridModel
	kind: SheetFileKind
	name: string
	// The file may be downloaded.
	offered: boolean
	canEdit: boolean
	run: (command: SheetCommand) => void
	// Saves the dialog's pages as a PDF instead (undefined: not offered, nothing may be downloaded); `pages`: those chosen
	// (1-based through the print), undefined for all.
	onSavePdf: ((requests: readonly PrintSheetRequest[], pages: readonly PageRange[] | undefined) => void) | undefined
}): SheetPrint {
	const { t } = useTranslation("preview")
	const [opened, setOpened] = useState<{ readonly active: PrintSheetSettings; readonly count: number } | null>(null)
	const [count, setCount] = useState(0)
	const sheet = grid.sheets.find(entry => entry.id === grid.sheet)
	const text = isTextSheetKind(kind)
	const [breaksShown, setBreaksShown] = useState(false)
	const [setupOpen, setSetupOpen] = useState<{
		// The sheet the dialog was opened on: its changes are written there, whichever sheet is shown by then.
		readonly sheet: SheetId
		readonly sheetName: string
		readonly setup: SheetPageSetup
		readonly tab: PageSetupTab
		readonly count: number
	} | null>(null)
	const breakSetup = usePageSetup(model, grid.sheet, grid.layout, breaksShown && !text)
	const lines =
		breaksShown && !text && breakSetup !== undefined && breakSetup !== null && grid.layout !== null && grid.layout.sheet === grid.sheet
			? pageBreakLines(grid.sheet, grid.layout, breakSetup)
			: null
	// The layer reads the lines laid out last; the grid draws again when they change.
	const linesRef = useLatestRef(lines)
	const [gridExtension] = useState<SheetGridExtension>(() => ({
		id: "pageBreaks",
		layers: [
			{
				id: "pageBreaks",
				stage: "chrome",
				paint: (canvas, scene) => {
					paintPageBreaks(canvas, scene, linesRef.current)
				}
			}
		]
	}))

	useEffect(() => {
		model.repaint()
	}, [lines, model])

	const pageLayout: SheetPageLayoutCommands | undefined =
		!canEdit || text || !writesPageSetup(kind)
			? undefined
			: {
					apply: patch => {
						void model.intent()
						run({ type: "print.setup", sheet: grid.sheet, patch })
					},
					pageSetup: tab => {
						const target = sheet

						if (target === undefined) {
							return
						}

						void model.session.query("print.pageSetup", { sheet: target.id }).then(
							setup => {
								if (setup !== null) {
									setSetupOpen({
										sheet: target.id,
										sheetName: target.name,
										setup,
										tab,
										count: (setupOpen?.count ?? 0) + 1
									})
								}
							},
							(error: unknown) => {
								log.warn("preview", "spreadsheet page setup failed", error)
								toast.error(t("previewSheetPrintFailed"))
							}
						)
					}
				}
	const open =
		!offered || grid.failed !== null || sheet === undefined
			? undefined
			: () => {
					void model
						.commitEditing(null)
						.then(done => (done ? sheetSettings(model, kind, sheet) : undefined))
						.then(
							active => {
								if (active === undefined) {
									return
								}

								if (active === null) {
									toast.error(t("previewSheetPrintNothing"))

									return
								}

								setCount(count + 1)
								setOpened({ active, count: count + 1 })
							},
							(error: unknown) => {
								log.warn("preview", "spreadsheet print settings failed", error)
								toast.error(t("previewSheetPrintFailed"))
							}
						)
				}

	return {
		open,
		extension: {
			id: "print",
			...(!text && { grid: gridExtension }),
			ribbon: {
				...(pageLayout !== undefined && { pageLayout }),
				...(!text && {
					pageBreakPreview: {
						shown: breaksShown,
						toggle: () => {
							setBreaksShown(!breaksShown)
						}
					}
				})
			},
			shortcut: shortcut => {
				if (shortcut !== "print") {
					return false
				}

				open?.()

				return true
			},
			dialogs: (
				<>
					{setupOpen === null || pageLayout === undefined ? null : (
						<SheetPageSetupDialog
							key={setupOpen.count}
							setup={setupOpen.setup}
							sheetName={setupOpen.sheetName}
							tab={setupOpen.tab}
							onApply={patch => {
								void model.intent()
								run({ type: "print.setup", sheet: setupOpen.sheet, patch })
							}}
							onClose={() => {
								setSetupOpen(null)
							}}
						/>
					)}
					{opened === null ? null : (
						<SheetPrintDialog
							key={opened.count}
							active={opened.active}
							grid={grid}
							model={model}
							kind={kind}
							name={name}
							canSave={canEdit}
							run={run}
							onSavePdf={onSavePdf}
							onClose={() => {
								setOpened(null)
							}}
						/>
					)}
				</>
			)
		}
	}
}
