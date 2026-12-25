import { Fragment, useEffect, useRef, useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import {
	newSheetName,
	type LayerKey,
	type SheetAxis,
	type SheetCommand,
	type SheetFileKind,
	type SheetFormatPatch,
	type SheetId
} from "@filen/office/core/sheet"
import {
	MAX_FIT_INDICES,
	SheetGrid,
	autofitSizes,
	cellsEditable,
	celllessSheet,
	createSheetGrid,
	editingChanged,
	isMacPlatform,
	shortcutOf,
	useSheetGrid,
	type SheetGridHandle,
	type SheetGridSizes,
	wholeAxis,
	type SheetShortcut
} from "@filen/office/react/sheet"
import { fetchFontAssets } from "@filen/office/dom/docx"
import { OFFICE_FONT_URLS } from "virtual:office-fonts"
import { onRibbonEscape, pressedIn } from "@/features/office/components/ribbon/ribbonFocus"
import { paneAfter } from "@/features/spreadsheet/components/sheetPanes"
import { CellStylesPane } from "@/features/spreadsheet/toolbar/cellStyles"
import { setCellStylesPaneOpen, useCellStylesPaneOpen } from "@/features/spreadsheet/toolbar/cellStylesState"
import { useEditorLayerKeys } from "@/lib/keymap/editorLayerKeys"
import "@filen/office/css/sheet.css"
import "@/features/spreadsheet/sheetTheme.css"
import { cn } from "@filen/shared"
import { matchesCombo } from "@filen/shared/keymap"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { PasswordBadge } from "@/features/preview/components/docxToolbar"
import { useSizeLayer } from "@/features/spreadsheet/hooks/useSizeLayer"
import type { SpreadsheetSaveSource, SpreadsheetSnapshot } from "@/features/spreadsheet/save/sheetSave.logic"
import { sayClipboardRefusal, useSheetClipboard } from "@/features/spreadsheet/clipboard/useSheetClipboard"
import { SheetFormulaBar } from "@/features/spreadsheet/components/sheetFormulaBar"
import { SheetReadOnlyNote } from "@/features/spreadsheet/components/sheetReadOnlyNote"
import { openSheetFind, stepSheetFind } from "@/features/spreadsheet/find/findState"
import { SheetAxisDialog, type SheetAxisDialogKind } from "@/features/spreadsheet/components/sheetAxisDialog"
import { PasteSpecialDialog } from "@/features/spreadsheet/clipboard/pasteSpecialDialog"
import { painterEscape, usePainterState, useSheetFormatPainter } from "@/features/spreadsheet/clipboard/sheetFormatPainter"
import { SheetFindBar } from "@/features/spreadsheet/find/sheetFindBar"
import { SheetGridMenu } from "@/features/spreadsheet/components/sheetGridMenu"
import {
	extensionShortcut,
	gridExtensions,
	menuGroups,
	ribbonCommands,
	type SheetBodyExtension
} from "@/features/spreadsheet/components/sheetExtension"
import { selectionSpans, viewOrigin, type FreezeCell, type FreezeTarget } from "@/features/spreadsheet/menus/structure.logic"
import { structureShortcut } from "@/features/spreadsheet/menus/structureShortcuts"
import { useMergeCommands } from "@/features/spreadsheet/menus/useMergeCommands"
import { useMoveReplace } from "@/features/spreadsheet/components/moveReplaceDialog"
import { SheetModifyPassword } from "@/features/spreadsheet/menus/modifyPassword"
import { SheetTabs } from "@/features/spreadsheet/tabs/sheetTabs"
import { insertSheetBefore } from "@/features/spreadsheet/tabs/sheetTabs.logic"
import { SheetStatusBar } from "@/features/spreadsheet/components/sheetStatusBar"
import { CircularWarning } from "@/features/spreadsheet/components/circularWarning"
import type { SheetHandle } from "@/features/spreadsheet/hooks/useSheetSession"
import { sheetDocumentReader, sheetSelectionReader } from "@/features/spreadsheet/lib/sheetDocumentReader"
import { usePublishPreviewDocument } from "@/features/preview/lib/activeDocumentScope"
import { isTextSheetKind } from "@/features/spreadsheet/lib/sheetHosts"
import { isLegacySheetKind } from "@/features/spreadsheet/lib/sheetKind"
import { saveAsXlsxBodyKey } from "@/features/spreadsheet/save/sheetSaveAs"
import { csvRefusalKey, readOnlyNoteKey, refusalKey } from "@/features/spreadsheet/lib/sheetMessages.logic"
import { SheetToolbar, type SheetRibbonActions } from "@/features/spreadsheet/toolbar/sheetToolbar"
import { useRibbonRelay } from "@/features/spreadsheet/toolbar/ribbonRelay"
import { borderShortcut, setFormatCellsOpen } from "@/features/spreadsheet/toolbar/formatCellsState"
import { downloadSheetCsv } from "@/features/spreadsheet/save/sheetCsv"
import { SheetFileMenu } from "@/features/spreadsheet/save/sheetFileMenu"
import { useSheetPdfExport } from "@/features/spreadsheet/save/useSheetPdfExport"
import { formOf, pdfFile, pdfRequest, printRequests } from "@/features/spreadsheet/print/print.logic"
import { sheetSettings } from "@/features/spreadsheet/print/printSettings"
import { browserLanguage, sheetShortcutFormats } from "@/features/spreadsheet/formulaBar/sheetLocale"
import { useRegionalLanguage } from "@/features/office/lib/regionalFormat"
import { assertSealedUpload } from "@/features/office/lib/sealedUpload"
import { PreviewErrorState } from "@/features/preview/components/previewErrorState"
import { sheetBindings } from "@/features/spreadsheet/lib/keymap"
import { freezeEnabled, freezeTo, splitWindow } from "@/features/spreadsheet/menus/structureCommands"
import { requestChart } from "@/features/spreadsheet/charts/chartRequests"
import { requestImage } from "@/features/spreadsheet/objects/insertRequests"
import { objectsEditable } from "@/features/spreadsheet/objects/objects.logic"
import { requestSheetTab, type SheetTabRequest } from "@/features/spreadsheet/tabs/tabRequests"
import { runRibbonKey } from "@/features/spreadsheet/toolbar/ribbonKeys"
import { useBindings } from "@/lib/keymap/registry"
import { usePreviewDownloadable } from "@/features/preview/lib/accessMode"
import { useSheetAutosave } from "@/features/spreadsheet/save/useSheetAutosave"
import { useSheetFill } from "@/features/spreadsheet/fill/useSheetFill"
import { useSheetObjects } from "@/features/spreadsheet/objects/useSheetObjects"
import { useSheetFormControls } from "@/features/spreadsheet/objects/useSheetFormControls"
import { useSheetCharts } from "@/features/spreadsheet/charts/useSheetCharts"
import { useSheetPivots } from "@/features/spreadsheet/pivot/useSheetPivots"
import { useSheetNames } from "@/features/spreadsheet/names/useSheetNames"
import { useSheetFormulaTools } from "@/features/spreadsheet/formulas/useSheetFormulaTools"
import { useSheetSpelling } from "@/features/spreadsheet/spelling/useSheetSpelling"
import { useSheetAnnotations } from "@/features/spreadsheet/comments/useSheetAnnotations"
import { useSheetSortFilter } from "@/features/spreadsheet/data/filterExtension"
import { useSheetDataTools } from "@/features/spreadsheet/data/dataToolsExtension"
import { useSheetWhatIf } from "@/features/spreadsheet/data/whatIfExtension"
import { useSheetExternalLinks } from "@/features/spreadsheet/data/externalLinks"
import { useSheetConditional } from "@/features/spreadsheet/data/cfExtension"
import { useSheetSparklines } from "@/features/spreadsheet/sparklines/useSheetSparklines"
import { useSheetFormula } from "@/features/spreadsheet/formulaBar/useSheetFormula"
import { useSheetTouch } from "@/features/spreadsheet/touch/useSheetTouch"
import { useSheetPrint } from "@/features/spreadsheet/print/useSheetPrint"
import { commitForExport, liveConversion } from "@/features/spreadsheet/save/sheetConvert"
import { resolveTheme, useTheme } from "@/providers/themeProvider"
import { log } from "@/lib/log"
import { refuseOffline } from "@/lib/refuseOffline"
import { loadFormulaBarShown, useFormulaBarShown } from "@/features/spreadsheet/components/formulaBarShown"
import { SaveRefusedError } from "@/features/drive/lib/previewSave.logic"
import { useSheetMacros } from "@/features/spreadsheet/macros/useSheetMacros"

// The view's shortcuts that act on the whole workbook, taken from anywhere in its layer too.
const LAYER_SHORTCUTS: ReadonlySet<SheetShortcut> = new Set<SheetShortcut>([
	"find",
	"replace",
	"findNext",
	"findPrevious",
	"print",
	"newSheet",
	"goTo",
	"save",
	"saveAs",
	"exportCsv",
	"exportPdf",
	"zoomIn",
	"zoomOut",
	"zoomReset"
])
const MAC = isMacPlatform()

// The bundled fonts cell text draws in where the fonts a workbook names are not installed (Carlito for Calibri, …),
// fetched once a sheet first uses one. Nothing is kept here: the page's faces load each file once and hand its bytes
// to the FontFace it registers.
const SHEET_FONTS = fetchFontAssets(OFFICE_FONT_URLS, { cache: false })

// The sheet tabs' commands the keyboard asks for (sheetTabs.tsx takes them).
type TabShortcut =
	| "renameSheet"
	| "deleteSheet"
	| "duplicateSheet"
	| "moveSheetLeft"
	| "moveSheetRight"
	| "hideSheet"
	| "unhideSheet"
	| "protectSheet"

const TAB_REQUESTS: Readonly<Record<TabShortcut, SheetTabRequest>> = {
	renameSheet: "rename",
	deleteSheet: "delete",
	duplicateSheet: "duplicate",
	moveSheetLeft: "moveLeft",
	moveSheetRight: "moveRight",
	hideSheet: "hide",
	unhideSheet: "unhide",
	protectSheet: "protectSheet"
}

export interface SheetBodyProps {
	handle: SheetHandle
	kind: SheetFileKind
	alt: string
	// This user may write the file here (their drive, a writable share).
	editable: boolean
	unnamed: boolean
	renamed: boolean
	readOnlyReason: "renamed" | undefined
	// Nothing will ever edit this file here (a public link): the session lets go of what only a save needs.
	neverEditable: boolean
	onDirtyChange: ((dirty: boolean) => void) | undefined
	saveRef: RefObject<SpreadsheetSaveSource | null> | undefined
	// The author recommends read-only: reopens the file for editing.
	editAnyway: (() => void) | undefined
	// The workbook has a password to modify that was not given: called once it is.
	modifyLocked: (() => void) | undefined
	// Where the sizes kept beside the file live (a text file's, a view-only workbook's).
	layerKey: LayerKey
	// A text file or legacy workbook the user may write beside: saves it as an .xlsx next to it (a text file with its
	// edits). Resolves once done or failed.
	onSaveAsXlsx: (() => Promise<void>) | undefined
	// Idle autosave asks the overlay to save; true when a save started.
	onAutosave: (() => boolean) | undefined
	// A password-protected workbook as stored: its PDF asks for the password and is encrypted with it.
	encryptedFile?: Uint8Array | undefined
	// The file as opened (the preview cache's buffer: read, never transferred): its macros are read from it.
	fileBytes?: Uint8Array | undefined
	// The drive file's uuid a consent to its macros may be remembered under; null or absent for none.
	macroFileUuid?: string | null | undefined
	// A save the user asks for ([Keep changes] after a macro, the save keys in a note's card), resolved with whether it stored the file once it ended.
	requestSave?: (() => Promise<boolean>) | undefined
}

// The features whose menu groups are about a chartsheet's chart (the others' are about cells, which it has none of).
const CHARTSHEET_MENU_GROUPS: ReadonlySet<string> = new Set(["objects", "charts"])

// An open session as a grid, with the formula bar, the formatting toolbar, the sheet tabs and the grid's menu. The
// session holds the cells; the grid's model (react/sheet) holds what is on show and talks to the session.
export function SheetBody({
	handle,
	kind,
	alt,
	editable,
	unnamed,
	renamed,
	readOnlyReason,
	neverEditable,
	onDirtyChange,
	saveRef,
	editAnyway,
	modifyLocked,
	layerKey,
	onSaveAsXlsx,
	onAutosave,
	encryptedFile,
	fileBytes,
	macroFileUuid,
	requestSave
}: SheetBodyProps) {
	const { t } = useTranslation(["preview", "common"])
	const downloadable = usePreviewDownloadable()
	// The grid's keys as the user has them bound (Settings → Keyboard), one object per change.
	const appBindings = useBindings()
	const bindings = sheetBindings(appBindings)
	// The format shortcuts' currency, date and time in the regional format, as typing and the cells follow it.
	const regional = useRegionalLanguage()
	const numberFormats = sheetShortcutFormats(regional)
	const [model] = useState(() => createSheetGrid(handle))
	const grid = useSheetGrid(model)
	const { theme } = useTheme()
	// Sizes beside the file, for a session that cannot hold them (the grid decides when): the layer is kept by sheet
	// index, the grid names sheets by id.
	const sizeLayer = useSizeLayer(layerKey)
	const indexOf = (sheet: SheetId): number => grid.sheets.findIndex(entry => entry.id === sheet)
	const sizes: SheetGridSizes = {
		sizes: sheet => sizeLayer.layer.get(indexOf(sheet)),
		update: (sheet, axis, entries) => {
			const index = indexOf(sheet)

			if (index >= 0) {
				sizeLayer.update(index, axis, entries)
			}
		},
		follow: (sheet, shift) => {
			const index = indexOf(sheet)

			if (index >= 0) {
				sizeLayer.follow(index, shift)
			}
		}
	}
	const gridRef = useRef<SheetGridHandle>(null)
	const containerRef = useRef<HTMLDivElement>(null)
	const [xlsxAsked, setXlsxAsked] = useState(false)
	const [axisAsked, setAxisAsked] = useState<SheetAxisDialogKind | null>(null)
	// Asked with the session's own copy to paste ("own") or text from elsewhere ("other").
	const [pasteSpecialAsked, setPasteSpecialAsked] = useState<"own" | "other" | null>(null)
	const painter = useSheetFormatPainter(model)
	const painting = usePainterState(painter) !== "off"
	const [xlsxSaving, setXlsxSaving] = useState(false)
	const askSaveAsXlsx = (): void => {
		if (!refuseOffline()) {
			setXlsxAsked(true)
		}
	}
	const [circularWarned, setCircularWarned] = useState(false)
	const text = isTextSheetKind(kind)
	const mayEdit = editable && !unnamed && !renamed && !neverEditable
	const canEdit = mayEdit && grid.writability.state !== "viewOnly" && grid.failed === null
	// A workbook that turns out read-only keeps the toolbar, disabled, so the grid never moves as the verdict lands.
	const toolbarShown = canEdit || (mayEdit && !text)
	const noteKey = readOnlyNoteKey({ editable, readOnlyReason, unnamed, renamed, writability: grid.writability, kind })
	const alertKey =
		grid.failed !== null ? "previewSheetFailed" : grid.editing?.invalid === true ? "previewSpreadsheetFormulaInvalid" : null
	const entryChanged = grid.editing !== null && editingChanged(grid.editing)
	// An edit still on its way is as unsaved as one that landed: the session is closed only once asked about.
	const dirty = grid.state.dirty || entryChanged || grid.unsettled
	const shown = grid.sheets.find(sheet => sheet.id === grid.sheet)
	const sheetName = shown?.name ?? ""
	// The sheets a reader may read (a very hidden sheet is the file's machinery, not content the user sees).
	const readable = grid.sheets.filter(sheet => sheet.state !== "veryHidden")

	// The selected cells, read when the selection changes (its size) and when a reader asks (its text).
	const [selection] = useState(() => sheetSelectionReader(handle.session))

	// Each sheet's cells through the session's read-only text query, cut in the worker.
	const selectionChanged = usePublishPreviewDocument({
		kind: "sheet",
		position: { sheet: sheetName, sheets: readable.map(sheet => sheet.name) },
		selection: selection.reader,
		editable: canEdit,
		reader: sheetDocumentReader(handle.session, readable)
	})
	const selectedSheet = grid.sheet
	const selectedRanges = grid.selection.ranges

	useEffect(() => {
		selection.set({ sheet: selectedSheet, ranges: selectedRanges })
		selectionChanged()
	}, [selection, selectedSheet, selectedRanges, selectionChanged])

	// A chartsheet or dialog sheet has no cells; a macro sheet's are shown, not edited (the session refuses both).
	const cellless = celllessSheet(grid)
	const cellsWritable = canEdit && cellsEditable(grid)
	const annotations = useSheetAnnotations({
		grid,
		gridRef,
		handle,
		canEdit: cellsWritable,
		text,
		// The save keys in a card, a dialog of its own that preview.save's listener leaves alone: they save here, a changed
		// note with the rest, and never open the browser's Save Page As.
		onCardKey: event => {
			if (shortcutOf(event, MAC, bindings) !== "save") {
				return
			}

			event.preventDefault()

			// Keys held down ask once, as preview.save does.
			if (!event.repeat && matchesCombo(event, appBindings["preview.save"] ?? "", MAC)) {
				void requestSave?.()
			}
		}
	})
	// Text typed in a note or comment and not sent is lost with the view, as an open entry is.
	const unsaved = dirty || annotations.unsent === true
	const ods = kind === "ods" || kind === "ots"
	// A text file holds no styles; an OpenDocument one keeps no named styles it is given.
	const stylesPaneShown = useCellStylesPaneOpen(model) && !text && !ods

	useEffect(
		() =>
			handle.events.attach(event => {
				// A feature that cannot read its part beside a sheet (a damaged comments part) shows nothing there.
				if (event.type === "featureUnavailable") {
					log.warn("preview", "spreadsheet feature unavailable", event.feature, event.message)
				}

				// A circle an edit made: Excel's warning, once for it.
				if (event.type === "circularReferences" && event.introduced) {
					setCircularWarned(true)
				}

				model.handleEvent(event)
			}),
		[handle, model]
	)

	useEffect(() => {
		model.setReadOnly(!mayEdit)
	}, [model, mayEdit])

	const formulaBarShown = useFormulaBarShown(state => state.shown)
	// Go To asked while the formula bar is off: its name box shows alone until focus leaves it.
	const [goToShown, setGoToShown] = useState(false)

	// The bar shown again holds the box itself.
	if (goToShown && formulaBarShown) {
		setGoToShown(false)
	}

	useEffect(() => {
		void loadFormulaBarShown()
	}, [])

	useEffect(() => {
		// Nothing here will save it: the session lets go of what only a save needs.
		if (neverEditable || unnamed || grid.writability.state === "viewOnly") {
			handle.session.viewOnly()
		}
	}, [handle, neverEditable, unnamed, grid.writability.state])

	const merges = useMergeCommands(grid)
	const askMerge = merges.ask
	const moveReplace = useMoveReplace()

	useEffect(() => {
		model.setRefusalHandler((refusal, command) => {
			// A merge repeated elsewhere (F4) asks about the values it would drop, as the menu's does.
			if (refusal.reason === "mergeLosesValues" && typeof command !== "string" && command.type === "merge.cells") {
				askMerge(command)

				return
			}

			// One toast per reason: edits queued behind a failing proof are all refused alike.
			toast.error(t(refusalKey(refusal, kind)), { id: refusal.reason })
		})

		return () => {
			model.setRefusalHandler(null)
		}
	}, [model, t, kind, askMerge])

	useEffect(() => {
		onDirtyChange?.(unsaved)
	}, [unsaved, onDirtyChange])

	// The workbook's macros: banner, dialogs, the run overlay and the click triggers (only a workbook that has some).
	const macros = useSheetMacros({
		handle,
		model,
		kind,
		fileBytes,
		fileName: alt,
		fileUuid: macroFileUuid ?? null,
		refusalText: refusal => t(refusalKey(refusal, kind)),
		container: containerRef,
		gridRef,
		requestSave,
		dirty,
		readOnly: !mayEdit
	})
	const macroRun = macros.run

	useSheetAutosave({
		version: grid.state.version,
		dirty: grid.state.dirty,
		editing: grid.editing !== null,
		canSave: canEdit && saveRef !== undefined,
		paused: macros.paused,
		// Read at the moment it fires too: a run or an entry that just started holds it before the view knows.
		onAutosave:
			onAutosave === undefined
				? undefined
				: () => (macroRun.paused || model.getSnapshot().editing !== null || model.entryChecking() ? false : onAutosave())
	})

	const clipboard = useSheetClipboard({
		model,
		container: containerRef,
		canEdit,
		onRefused: reason => {
			toast.error(t(reason === "tooLarge" ? "previewSpreadsheetCopyTooLarge" : "previewSpreadsheetEditFailed"))
		}
	})

	function run(command: SheetCommand): void {
		void model.intent()
		void model.command(command)
	}

	// The chrome's handlers read the grid as they run, not from this render: they stay the same while it changes, and
	// the ribbon, the tabs and the File menu are not rendered again for an entry's keystrokes or a selection move.
	function format(patch: SheetFormatPatch): void {
		const { sheet, selection } = model.getSnapshot()

		run({ type: "format.apply", sheet, ranges: selection.ranges, patch })
	}

	// Nothing is saved while a macro runs, and nothing on its own until its changes were kept or undone.
	function refuseForMacros(auto: boolean): void {
		if (macroRun.running) {
			throw new SaveRefusedError("previewSheetMacrosSaveRunning", { silent: auto })
		}

		if (auto && macroRun.paused) {
			throw new SaveRefusedError("previewSheetMacrosSaveRunning", { silent: true })
		}
	}

	// An open entry is committed first, with those still being checked (an autosave leaves both and is refused), and a
	// changed note written (an autosave leaves it in its card); the session saves after every edit already sent. A
	// protected workbook's save comes back sealed, and nothing else leaves it.
	async function save(options?: { readonly auto: boolean; readonly leaving?: boolean }): Promise<SpreadsheetSnapshot> {
		const auto = options?.auto === true
		const leaving = options?.leaving === true

		refuseForMacros(auto)

		// An autosave queued behind a running save meets an entry begun since; it is asked for again once that ends. It
		// waits for no check either: an alert may hold one open.
		if (auto && (model.getSnapshot().editing !== null || model.entryChecking())) {
			// Silent: the message is never shown.
			throw new SaveRefusedError("previewSpreadsheetEditFailed", { silent: true })
		}

		await model.commitEditing(null)
		await model.entriesSent()

		const settled = auto ? undefined : annotations.settle?.()
		const unsent = settled === undefined ? annotations.unsent === true : await settled

		const { state, unsettled } = model.getSnapshot()

		// A comment still being typed (or a note refused) is not in the bytes: with nothing else unsaved there is nothing
		// new to upload, and a view about to be replaced would drop the text.
		if (unsent && (leaving || !(state.dirty || unsettled))) {
			if (!auto) {
				annotations.showUnsent?.()
			}

			throw new SaveRefusedError("previewSheetTextUnsent", { silent: auto })
		}

		const result = await handle.session.save()

		if (!result.ok) {
			throw new Error(`spreadsheet: the save failed (${result.reason}): ${result.message}`)
		}

		// At once: the changes answered from here on came after the version saved.
		const keepSizes = sizeLayer.capture()

		// A run that started while the save was written may be in it.
		refuseForMacros(auto)

		await assertSealedUpload(result.bytes, handle.info.encrypted === undefined ? undefined : ods ? "odf" : "office")

		return {
			bytes: result.bytes,
			commit: () => {
				keepSizes()

				return handle.session.markSaved(result.version).then(
					state => {
						model.apply({ state, patches: [], invalidated: [], layouts: [] })
					},
					() => undefined
				)
			}
		}
	}

	// Excel's "CSV UTF-8": the sheet on show, as each cell shows; a password-protected workbook's cells stay sealed.
	// Neither CSV nor PDF of a file that may not be downloaded.
	// An export stopped by a formula the sheet cannot read says so as the sheet does (one toast, however often asked).
	const sayInvalidEntry = (): void => {
		toast.error(t("previewSpreadsheetFormulaInvalid"), { id: "sheet-entry-invalid" })
	}
	const downloadCsv =
		downloadable && handle.info.encrypted === undefined && grid.failed === null
			? () => {
					const { sheets, sheet: shownId } = model.getSnapshot()
					const sheet = sheets.find(entry => entry.id === shownId)

					if (sheet === undefined) {
						return
					}

					void commitForExport(model, sayInvalidEntry)
						.then(done => (done ? downloadSheetCsv(handle, sheet, sheets.length, alt) : null))
						.then(
							result => {
								if (result !== null && !result.ok) {
									toast.error(t(csvRefusalKey(result.refusal)))
								}
							},
							() => {
								toast.error(t("previewSheetDownloadCsvFailed"))
							}
						)
				}
			: undefined

	// The sheet on show as it prints (its print area and page setup), made in the worker beside the session; a
	// protected workbook's password is asked first.
	const pdf = useSheetPdfExport({
		session: handle.session,
		fileName: alt,
		encryptedFile,
		offered: downloadable && grid.failed === null
	})
	const workbookOf = () => {
		const { sheets, showFormulas } = model.getSnapshot()

		return { kind, sheets, date1904: model.date1904, showFormulas }
	}
	const fileOf = () => pdfFile(alt, handle.info, browserLanguage())
	const startPdf = pdf.start
	const downloadPdf =
		startPdf !== undefined
			? () => {
					const { sheets, sheet: shownId, selection: shownSelection } = model.getSnapshot()
					const sheet = sheets.find(entry => entry.id === shownId)

					if (sheet === undefined) {
						return
					}

					startPdf(async () => {
						if (!(await commitForExport(model, sayInvalidEntry))) {
							return null
						}

						const active = await sheetSettings(model, kind, sheet)

						if (active === null) {
							return null
						}

						const requests = printRequests(formOf(active.setup), active, [active], shownSelection.ranges) ?? []

						return pdfRequest(requests, fileOf(), workbookOf(), regional)
					})
				}
			: undefined

	useEffect(() => {
		if (saveRef === undefined) {
			return undefined
		}

		saveRef.current = canEdit ? save : null

		return () => {
			saveRef.current = null
		}
	})

	const sortFilter = useSheetSortFilter({ grid, gridRef, handle, canEdit: cellsWritable, text, run })
	const dataTools = useSheetDataTools({ grid, kind, canEdit: cellsWritable, text })
	const whatIf = useSheetWhatIf({ grid, kind, canEdit: cellsWritable, text })
	const externalLinks = useSheetExternalLinks({ grid, kind, canEdit: cellsWritable, text })
	const conditional = useSheetConditional({ grid, model, gridRef, session: handle.session, canEdit: cellsWritable, text, run })
	const sparklines = useSheetSparklines({ grid, canEdit: cellsWritable, text, ods })
	const formula = useSheetFormula({ grid, gridRef, handle, canEdit: cellsWritable, run })
	const fill = useSheetFill({ grid, session: handle.session, canEdit: cellsWritable, run })
	const touch = useSheetTouch({ grid, gridRef, canEdit: cellsWritable, clipboard })
	const print = useSheetPrint({
		grid,
		model,
		kind,
		name: alt,
		offered: downloadable,
		canEdit,
		run,
		onSavePdf:
			startPdf === undefined
				? undefined
				: (requests, pages) => {
						startPdf(() =>
							Promise.resolve({
								...pdfRequest(requests, fileOf(), workbookOf(), regional),
								...(pages === undefined ? {} : { pages })
							})
						)
					}
	})
	const charts = useSheetCharts({ grid, gridRef, handle, canEdit, text })
	const pivots = useSheetPivots({ grid, handle, canEdit: cellsWritable, text, ods })
	const names = useSheetNames({ grid, canEdit: cellsWritable, text })
	const formulaTools = useSheetFormulaTools({ grid, gridRef, canEdit: cellsWritable, text })
	const spelling = useSheetSpelling({ grid, gridRef, canEdit: cellsWritable })
	// Pictures, shapes and chart frames: their overlay goes first, under the other features' cards and popovers.
	const objects = useSheetObjects({
		grid,
		gridRef,
		handle,
		canEdit,
		text,
		ods,
		renderChart: charts.renderChart,
		onEditObject: charts.onEditObject,
		bindings,
		onMacroClick: macros.shapeClick
	})
	// Form controls: over the objects, under the other features' cards and popovers.
	const formControls = useSheetFormControls({ grid, gridRef, handle, canEdit, text, ods, bindings, onMacroPress: macros.controlPress })
	// Features' parts of the view (sheetExtension.ts), in this order: their grid layers, overlays, menu groups,
	// dialogs and shortcuts (the first to take a pointer press or a shortcut has it). The touch menu is the last
	// overlay.
	const extensions: readonly SheetBodyExtension[] = [
		objects,
		formControls,
		charts.extension,
		pivots.extension,
		names,
		formulaTools,
		spelling,
		annotations,
		sortFilter,
		dataTools,
		whatIf,
		externalLinks,
		conditional,
		sparklines,
		formula,
		fill,
		{ id: "touch", overlay: touch.overlay },
		print.extension
	]

	// Frozen panes, from the first row and column the grid shows (a view scrolled down freezes from there).
	function freeze(target: FreezeTarget): void {
		freezeTo(grid, target, gridRef.current?.renderer.currentView() ?? null)
	}

	function freezeOrigin(): FreezeCell {
		return viewOrigin(gridRef.current?.renderer.currentView() ?? null)
	}

	// View ▸ Split: the window split at the active cell as the grid shows it, or the split removed.
	function split(): void {
		const renderer = gridRef.current?.renderer

		splitWindow(grid, renderer?.currentView() ?? null, (renderer?.zoomPercent() ?? 100) / 100)
	}

	// Home ▸ Cells ▸ Format ▸ AutoFit: the selection's rows or columns as the grid measures them, as a header's double
	// click fits them.
	function autofit(axis: SheetAxis): void {
		const renderer = gridRef.current?.renderer
		const measurer = renderer?.measurerFor() ?? null

		if (renderer === undefined || measurer === null || !model.canResize()) {
			return
		}

		const sheet = grid.sheet
		const indices: number[] = []

		for (const span of selectionSpans(grid.selection.ranges, axis)) {
			for (let index = span.start; index <= span.end && indices.length < MAX_FIT_INDICES; index++) {
				indices.push(index)
			}
		}

		void autofitSizes(model, sheet, axis, indices, measurer, renderer.themeFont()).then(
			fitted => {
				if (fitted.indices.length > 0) {
					model.resize(sheet, axis, fitted.indices, fitted.sizes).catch(() => undefined)
				}
			},
			() => undefined
		)
	}

	// The clipboard into the selection: its values only (Paste Values), or as it is.
	function pasteClipboard(values: boolean): void {
		void clipboard.paste(values).then(result => {
			sayClipboardRefusal(result, "V", t)
		})
	}

	// The grid's shortcuts only this view can do (react/sheet/keys.ts): Find and Replace (Mod+F, Mod+H, Shift+F4),
	// a new sheet (Shift+F11) and the insert and delete dialogs for cells; the features' own first. The rest the grid
	// does itself.
	function handleShortcut(shortcut: SheetShortcut): boolean {
		if (extensionShortcut(extensions, shortcut)) {
			return true
		}

		switch (shortcut) {
			case "find":
			case "replace":
				openSheetFind(model, shortcut === "replace" && canEdit ? "replace" : "find")

				return true
			case "findNext":
			case "findPrevious":
				stepSheetFind(model, shortcut === "findNext" ? 1 : -1)

				return true
			// Whole rows or columns the grid inserts and deletes itself; on cells, a dialog asks which.
			case "insertCells":
			case "deleteCells":
				if (wholeAxis(grid.selection) !== null) {
					return false
				}

				if (cellsWritable) {
					setAxisAsked(shortcut === "insertCells" ? "insert" : "delete")
				}

				return true
			case "formatCells":
				if (cellsWritable && !text) {
					setFormatCellsOpen(model, true)
				}

				return true
			case "borderOutline":
			case "borderNone":
				if (cellsWritable && !text) {
					run(borderShortcut(shortcut, grid.sheet, grid.selection.ranges))
				}

				return true
			// Shift+F11: Excel's Insert Sheet, a new worksheet in front of the active one, shown.
			case "newSheet":
				if (canEdit && !text) {
					void insertSheetBefore(
						model,
						newSheetName(
							grid.sheets.map(sheet => sheet.name),
							number => t("previewSpreadsheetNewSheetName", { number })
						)
					)
				}

				return true
			// F6 and Shift+F6: the pane after the sheet (the chart editor when open) or before it, as Excel moves between
			// the worksheet and its panes.
			case "nextPane":
			case "previousPane": {
				const root = containerRef.current
				const cells = root?.querySelector(".fo-sheet-scroller") ?? null
				const target = root === null || cells === null ? null : paneAfter(root, cells, shortcut === "nextPane")

				target?.focus()

				return target !== null
			}
			// F5 and Ctrl+G: Excel's Go To is the name box here, focused with its text selected (its onFocus); with the
			// formula bar off, the box shows alone in its strip. Taken on a chartsheet too, where the box is disabled, so
			// the key never reloads the page.
			case "goTo": {
				const box = containerRef.current?.querySelector<HTMLInputElement>("[data-sheet-name-box]") ?? null

				if (box !== null) {
					box.focus()
				} else if (!cellless) {
					setGoToShown(true)
				}

				return true
			}
			// Shift+F10: the grid's menu, at the active cell.
			case "contextMenu": {
				const cells = containerRef.current?.querySelector(".fo-sheet-scroller")
				const active = grid.selection.active

				gridRef.current?.reveal(active)

				const box = gridRef.current?.clientRect(active)

				if (cells === null || cells === undefined || box === null || box === undefined) {
					return false
				}

				cells.dispatchEvent(
					new MouseEvent("contextmenu", {
						bubbles: true,
						cancelable: true,
						clientX: box.left + Math.min(box.width / 2, 16),
						clientY: box.top + Math.min(box.height / 2, 12)
					})
				)

				return true
			}
			// preview.save's keys and Mod+S (lib/keymap.ts sheetBindings), in the cells and in an entry: taken only to keep
			// the browser's Save Page As away, the key reaching the preview's own Save (the one save path, which commits an
			// open entry first) wherever it is bound to it.
			case "save":
				return true
			case "saveAs":
				if (onSaveAsXlsx === undefined) {
					return false
				}

				askSaveAsXlsx()

				return true
			case "exportCsv":
				downloadCsv?.()

				return downloadCsv !== undefined
			case "exportPdf":
				downloadPdf?.()

				return downloadPdf !== undefined
			case "pasteValues":
				pasteClipboard(true)

				return true
			// A text file holds no formats, links or numbers to combine: its paste is the plain one.
			case "pasteSpecial":
				if (cellsWritable && !text && !cellless) {
					setPasteSpecialAsked(model.clipId() === undefined ? "other" : "own")
				}

				return true
			case "clearFormats":
			case "clearAll":
				if (cellsWritable && !text) {
					run({
						type: "cells.clear",
						sheet: grid.sheet,
						ranges: grid.selection.ranges,
						what: shortcut === "clearAll" ? "all" : "formats"
					})
				}

				return true
			case "mergeCenter":
			case "unmerge":
				if (cellsWritable && !text) {
					if (shortcut === "mergeCenter") {
						merges.merge("center")
					} else {
						merges.unmerge()
					}
				}

				return true
			case "autofitRows":
			case "autofitColumns":
				autofit(shortcut === "autofitRows" ? "rows" : "cols")

				return true
			// Excel's Freeze Panes: at the active cell, or unfrozen when the sheet has panes.
			case "freezePanes": {
				const target = (grid.layout?.pane ?? null) === null ? "panes" : "none"

				if (cellsWritable && !text && freezeEnabled(grid, target, freezeOrigin())) {
					freeze(target)
				}

				return true
			}
			case "newComment":
			case "fillSeries":
			case "dataValidation":
				ribbonCommands(extensions)[shortcut]?.()

				return true
			case "toggleNote":
			case "deleteNote": {
				const note = ribbonCommands(extensions).note

				if (note?.exists === true) {
					if (shortcut === "toggleNote") {
						note.toggle()
					} else {
						note.remove()
					}
				}

				return true
			}
			case "altText":
				ribbonCommands(extensions).object?.altText?.()

				return true
			// Excel's Alt+F1: a column chart of the selection.
			case "insertChart":
				if (cellsWritable && !text) {
					requestChart(model, "column")
				}

				return true
			case "insertPicture":
				if (cellsWritable && !text && objectsEditable(grid.layout)) {
					requestImage(model, "file")
				}

				return true
			case "renameSheet":
			case "deleteSheet":
			case "duplicateSheet":
			case "moveSheetLeft":
			case "moveSheetRight":
			case "hideSheet":
			case "unhideSheet":
			case "protectSheet":
				if (canEdit && !text) {
					requestSheetTab(model, TAB_REQUESTS[shortcut])
				}

				return true
			// Hide and unhide rows and columns (Ctrl+9, Ctrl+0, Ctrl+Shift+9, Ctrl+Shift+0); a text file has none. Then the
			// ribbon's own (wrap, alignment, indent, decimals, font size, zoom).
			default:
				return structureShortcut(grid, shortcut, cellsWritable && !text) || runRibbonKey(model, shortcut)
		}
	}

	const focusCells = (): void => {
		gridRef.current?.focus()
	}

	// The same keys pressed elsewhere in the view's layer (focus left on the preview overlay itself after a click, as
	// Safari and macOS Firefox do): the workbook's shortcuts, and F6 into the panes. The cells' own stay theirs.
	useEditorLayerKeys(containerRef, (event, root) => {
		// A run's undo step holds only the macro's edits: no shortcut reaches the workbook while it runs.
		if (macroRun.running) {
			return
		}

		if (event.key === "F6" && !event.ctrlKey && !event.metaKey && !event.altKey) {
			const target = paneAfter(root, root, !event.shiftKey)

			if (target !== null) {
				event.preventDefault()
				target.focus()
			}

			return
		}

		const shortcut = shortcutOf(event, MAC, bindings)

		if (shortcut !== null && LAYER_SHORTCUTS.has(shortcut) && handleShortcut(shortcut)) event.preventDefault()
	})

	const ribbonActions: SheetRibbonActions = {
		copy: cut => {
			void clipboard.copy(cut).then(result => {
				sayClipboardRefusal(result, cut ? "X" : "C", t)
			})
		},
		paste: pasteClipboard,
		pasteSpecial: () => {
			handleShortcut("pasteSpecial")
		},
		shortcut: shortcut => {
			handleShortcut(shortcut)
		},
		insertCells: () => {
			if (cellsWritable) {
				setAxisAsked("insert")
			}
		},
		deleteCells: () => {
			if (cellsWritable) {
				setAxisAsked("delete")
			}
		},
		autofit,
		freeze,
		freezeOrigin,
		split,
		commands: ribbonCommands(extensions)
	}
	const ribbon = useRibbonRelay(ribbonActions)
	const fileMenu = (
		<SheetFileMenu
			text={text}
			onDownloadCsv={downloadCsv}
			onDownloadPdf={downloadPdf}
			pdfProtected={encryptedFile !== undefined}
			liveConversion={liveConversion(handle, kind, alt, () => commitForExport(model, sayInvalidEntry))}
			onPrint={print.open}
			onSaveAsXlsx={onSaveAsXlsx === undefined ? undefined : askSaveAsXlsx}
			autosave={canEdit && onAutosave !== undefined}
		/>
	)
	// The File menu has something to offer (SheetFileMenu shows nothing else).
	const fileOffered =
		downloadCsv !== undefined ||
		downloadPdf !== undefined ||
		print.open !== undefined ||
		onSaveAsXlsx !== undefined ||
		(canEdit && onAutosave !== undefined)

	return (
		<div
			ref={containerRef}
			data-preview-surface
			className="flex size-full flex-col"
			// F6 and Shift+F6 from anywhere in the view (the cells take theirs as shortcuts): the next or previous pane.
			onKeyDownCapture={event => {
				onRibbonEscape(event, event.currentTarget, focusCells, "capture")
			}}
			onKeyDown={event => {
				if (onRibbonEscape(event, event.currentTarget, focusCells, "bubble")) {
					return
				}

				// The save keys in the view's own fields (the name box, the find bar, a dialog's): the browser's Save Page As
				// stays away there too, and preview.save's listener still saves wherever it is bound.
				if (!event.defaultPrevented && shortcutOf(event, MAC, bindings) === "save") {
					event.preventDefault()

					return
				}

				if (event.key !== "F6" || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) {
					return
				}

				// A dialog or menu of the view keeps its own.
				if (!pressedIn(event.currentTarget, event.target)) {
					return
				}

				const target = paneAfter(event.currentTarget, event.target as Element, !event.shiftKey)

				if (target !== null) {
					event.preventDefault()
					target.focus()
				}
			}}
		>
			{toolbarShown || fileOffered ? (
				<div
					data-sheet-pane="toolbar"
					className="contents"
				>
					<SheetToolbar
						model={model}
						disabled={!canEdit}
						formats={!text}
						onFormat={format}
						actions={ribbon}
						{...(!text && { painter })}
						viewOnly={!mayEdit}
						file={fileMenu}
						ods={ods}
						status={
							handle.info.encrypted === undefined ? null : (
								<PasswordBadge
									integrity={handle.info.encrypted}
									saving={canEdit}
								/>
							)
						}
					/>
				</div>
			) : null}
			{macros.banner}
			<SheetFindBar
				model={model}
				gridRef={gridRef}
				canEdit={canEdit}
			/>
			<div
				data-sheet-pane="formula"
				className="contents"
			>
				<SheetFormulaBar
					grid={grid}
					gridRef={gridRef}
					canEdit={cellsWritable}
					formula={formula}
					formulaHelper={!text}
					text={text}
					hidden={!formulaBarShown}
					{...(goToShown &&
						!formulaBarShown && {
							goTo: () => {
								setGoToShown(false)
							}
						})}
				>
					{alertKey !== null || noteKey === null ? null : <SheetReadOnlyNote noteKey={noteKey} />}
					{editAnyway !== undefined && editable && !unnamed && !renamed && !neverEditable ? (
						<Button
							variant="outline"
							size="xs"
							className="shrink-0"
							onClick={editAnyway}
						>
							{t("previewSheetEditAnyway")}
						</Button>
					) : null}
					{modifyLocked !== undefined && editable && !unnamed && !renamed && !neverEditable ? (
						<SheetModifyPassword
							session={handle.session}
							name={alt}
							onUnlock={modifyLocked}
						/>
					) : null}
					{/* The ribbon shows it when there is one. */}
					{handle.info.encrypted === undefined || toolbarShown || fileOffered ? null : (
						<PasswordBadge
							integrity={handle.info.encrypted}
							saving={canEdit}
						/>
					)}
					{/* A legacy workbook is only ever edited as its .xlsx: the way there is in plain sight. */}
					{onSaveAsXlsx === undefined || !isLegacySheetKind(kind) ? null : (
						<Button
							variant="outline"
							size="xs"
							className="shrink-0"
							onClick={askSaveAsXlsx}
						>
							{t("previewSpreadsheetSaveAsXlsx")}
						</Button>
					)}
					{pdf.prompt}
				</SheetFormulaBar>
				{/* In full, on lines of its own, and never a control: focus moved out of an open entry would commit it. An
				    entry's takes no room, as the grid would else move under a press that begins or ends it: it lies over the
				    grid's top, or with the bar off, when only the cell shows the entry, over the ribbon's lower edge. */}
				{alertKey === null ? null : (
					<div className="relative shrink-0">
						<div
							role="alert"
							className={cn(
								"border-b border-border bg-background px-2 py-0.5 text-xs text-destructive",
								grid.failed === null && "pointer-events-none absolute inset-x-0 z-20",
								grid.failed === null && (formulaBarShown ? "top-0" : "bottom-0")
							)}
						>
							{t(alertKey)}
						</div>
					</div>
				)}
			</div>
			{/* The chart editor's side panel takes a column at the right; on a narrow screen it covers the grid's lower part. */}
			{/* The cells' area: a macro run's overlay covers it, and the rest of the view is made inert for the run. */}
			<div
				data-macro-run-host
				className="relative flex min-h-0 flex-1"
			>
				<div className="flex min-h-0 min-w-0 flex-1 flex-col">
					<SheetGridMenu
						grid={grid}
						canEdit={cellsWritable}
						run={run}
						text={text}
						actions={{
							...ribbonActions,
							formatCells: () => {
								setFormatCellsOpen(model, true)
							}
						}}
						items={menuGroups(cellless ? extensions.filter(extension => CHARTSHEET_MENU_GROUPS.has(extension.id)) : extensions)}
						onOpenChange={touch.onGridMenu}
						{...(text && { localPane: layerKey })}
					>
						{/* A finger's long press is the grid's own touch menu, not this menu's. */}
						<div
							data-sheet-pane="grid"
							className="relative flex min-h-0 flex-1 flex-col"
							{...touch.wrapper}
						>
							<SheetGrid
								ref={gridRef}
								grid={model}
								className="min-h-0 flex-1"
								label={sheetName === "" ? alt : `${alt} – ${sheetName}`}
								editorLabel={t("previewSheetCellEditor")}
								sizes={sizes}
								themeKey={resolveTheme(theme)}
								resizeLabel={(axis, px) =>
									t(axis === "cols" ? "previewSpreadsheetWidthPx" : "previewSpreadsheetHeightPx", { size: px })
								}
								describeCell={(cell, value) => (value === "" ? cell : t("previewSheetActiveCell", { cell, text: value }))}
								describeSelection={range => t("previewSheetRangeSelected", { range })}
								onTouchMenu={touch.onTouchMenu}
								onSelectEnd={() => painter.paint()}
								painting={painting}
								onKey={event => painterEscape(painter, event)}
								onConfirmReplace={moveReplace.ask}
								onShortcut={handleShortcut}
								bindings={bindings}
								numberFormats={numberFormats}
								onEditorKey={formula.editorKey}
								extensions={gridExtensions(extensions)}
								fonts={SHEET_FONTS}
							>
								{extensions.map(extension => (
									<Fragment key={extension.id}>{extension.overlay}</Fragment>
								))}
							</SheetGrid>
							{/* A sheet the session could not read, over its blank grid; the other sheets stay a tab away. */}
							{grid.failed === null && grid.sheetError?.sheet === grid.sheet ? (
								<div className="absolute inset-0 z-10 bg-background">
									<PreviewErrorState
										message={t("previewSpreadsheetUnreadable")}
										onRetry={() => {
											model.reloadSheet(grid.sheet)
										}}
									/>
								</div>
							) : null}
						</div>
					</SheetGridMenu>
				</div>
				{charts.panel === null && pivots.panel === null && !stylesPaneShown ? null : (
					<div
						data-sheet-pane="panel"
						className="border-border max-sm:absolute max-sm:inset-x-0 max-sm:bottom-0 max-sm:z-20 max-sm:h-[55%] max-sm:border-t sm:w-80 sm:shrink-0 sm:border-l"
					>
						{/* The chart editor, opened on purpose, goes over the field list, and both over the Styles pane. */}
						{charts.panel ?? pivots.panel ?? (
							<CellStylesPane
								model={model}
								canEdit={cellsWritable}
								onClose={() => {
									setCellStylesPaneOpen(model, false)
								}}
							/>
						)}
					</div>
				)}
				{macros.layer}
			</div>
			{extensions.map(extension => (
				<Fragment key={extension.id}>{extension.dialogs}</Fragment>
			))}
			{macros.dialogs}
			{merges.dialog}
			{moveReplace.dialog}
			<PasteSpecialDialog
				open={pasteSpecialAsked !== null}
				ownCopy={pasteSpecialAsked === "own"}
				onPaste={special => {
					void clipboard.pasteSpecial(special).then(result => {
						sayClipboardRefusal(result, "V", t)
					})
				}}
				onClose={() => {
					setPasteSpecialAsked(null)
				}}
			/>
			<SheetAxisDialog
				kind={axisAsked}
				model={model}
				run={run}
				onClose={() => {
					setAxisAsked(null)
				}}
			/>
			{text ? null : (
				<div
					data-sheet-pane="tabs"
					className="contents"
				>
					<SheetTabs
						model={model}
						canEdit={canEdit}
						run={run}
					/>
				</div>
			)}
			<SheetStatusBar
				model={model}
				session={handle.session}
				cellless={cellless}
			/>
			<CircularWarning
				open={circularWarned}
				gridRef={gridRef}
				onClose={() => {
					setCircularWarned(false)
				}}
			/>
			{onSaveAsXlsx === undefined ? null : (
				<ConfirmDialog
					open={xlsxAsked}
					pending={xlsxSaving}
					title={t("previewSpreadsheetSaveAsXlsxTitle")}
					body={t(saveAsXlsxBodyKey(kind))}
					confirmLabel={t("previewSpreadsheetSaveAsXlsx")}
					cancelLabel={t("common:cancel")}
					onOpenChange={setXlsxAsked}
					onConfirm={() => {
						if (refuseOffline()) {
							setXlsxAsked(false)

							return
						}

						setXlsxSaving(true)
						// A text file's copy holds its edits: an open entry is committed first (one that does not read as
						// an entry stays open, and nothing is saved).
						void model
							.commitEditing(null)
							.then(done => done && model.entriesSent())
							.then(done => (done ? onSaveAsXlsx() : undefined))
							.finally(() => {
								setXlsxSaving(false)
								setXlsxAsked(false)
							})
					}}
				/>
			)}
		</div>
	)
}
